//! In-app updates (plan §14.1): signed update artifacts and a manifest on
//! GitHub Releases, checked with the Tauri updater. The app asks before
//! installing, and checks can be turned off. Builds without an updater
//! public key and endpoint (development builds) report "not configured";
//! Linux DEB/RPM installs are updated by the system package manager.

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Runtime};
use tauri_plugin_updater::UpdaterExt;

use crate::error::{AppError, AppResult};

#[derive(Debug, Serialize)]
// rename_all renames variants; rename_all_fields renames the fields inside them.
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "status"
)]
pub enum UpdateCheck {
    /// This build can't update itself (reason given).
    Unavailable {
        reason: String,
    },
    UpToDate {
        current_version: String,
    },
    Available {
        current_version: String,
        version: String,
        /// Release notes.
        notes: Option<String>,
        /// RFC 3339.
        date: Option<String>,
    },
}

/// Why this build can't update itself, if it can't.
pub fn unavailable_reason(config: &Value) -> Option<String> {
    let updater = config.get("updater");
    let pubkey = updater
        .and_then(|u| u.get("pubkey"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let endpoints = updater
        .and_then(|u| u.get("endpoints"))
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    if pubkey.trim().is_empty() || endpoints == 0 {
        return Some("Updates aren't configured for this build (development builds don't update themselves).".into());
    }
    if cfg!(target_os = "linux") && std::env::var_os("APPIMAGE").is_none() {
        return Some(
            "This installation is managed by your system's package manager; update it there."
                .into(),
        );
    }
    None
}

fn plugin_config<R: Runtime>(app: &AppHandle<R>) -> Value {
    serde_json::to_value(&app.config().plugins).unwrap_or(Value::Null)
}

/// Whether to register the updater plugin at all.
pub fn configured<R: Runtime>(app: &AppHandle<R>) -> bool {
    unavailable_reason(&plugin_config(app)).is_none()
}

fn err(e: tauri_plugin_updater::Error) -> AppError {
    AppError::Http(format!("Update check failed: {e}"))
}

pub async fn check<R: Runtime>(app: &AppHandle<R>) -> AppResult<UpdateCheck> {
    if let Some(reason) = unavailable_reason(&plugin_config(app)) {
        return Ok(UpdateCheck::Unavailable { reason });
    }
    let current_version = app.package_info().version.to_string();
    match app.updater().map_err(err)?.check().await.map_err(err)? {
        None => Ok(UpdateCheck::UpToDate { current_version }),
        Some(u) => Ok(UpdateCheck::Available {
            // The app's own version (the updater's field can be empty).
            current_version,
            version: u.version.clone(),
            notes: u.body.clone(),
            date: u.date.and_then(|d| {
                d.format(&time::format_description::well_known::Rfc3339)
                    .ok()
            }),
        }),
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    downloaded: u64,
    total: Option<u64>,
}

/// Downloads, verifies and installs the update, then restarts the app.
/// Progress is reported as `update-progress` events.
pub async fn install<R: Runtime>(app: &AppHandle<R>) -> AppResult<()> {
    if let Some(reason) = unavailable_reason(&plugin_config(app)) {
        return Err(AppError::InvalidInput(reason));
    }
    let update = app
        .updater()
        .map_err(err)?
        .check()
        .await
        .map_err(err)?
        .ok_or_else(|| AppError::InvalidInput("There's no update to install.".into()))?;
    let mut downloaded = 0u64;
    let handle = app.clone();
    update
        .download_and_install(
            move |chunk, total| {
                downloaded += chunk as u64;
                let _ = handle.emit("update-progress", Progress { downloaded, total });
            },
            || {},
        )
        .await
        .map_err(|e| AppError::Http(format!("The update couldn't be installed: {e}")))?;
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn checks_serialize_with_camel_case_fields() {
        let v = serde_json::to_value(UpdateCheck::Available {
            current_version: "0.1.0".into(),
            version: "0.2.0".into(),
            notes: None,
            date: None,
        })
        .unwrap();
        assert_eq!(v["status"], "available");
        assert_eq!(v["currentVersion"], "0.1.0");
    }

    #[test]
    fn unconfigured_builds_dont_update() {
        assert!(
            unavailable_reason(&json!({}))
                .unwrap()
                .contains("aren't configured")
        );
        assert!(
            unavailable_reason(
                &json!({ "updater": { "pubkey": "", "endpoints": ["https://x/latest.json"] } })
            )
            .is_some()
        );
        assert!(
            unavailable_reason(&json!({ "updater": { "pubkey": "abc", "endpoints": [] } }))
                .is_some()
        );
        let configured =
            json!({ "updater": { "pubkey": "abc", "endpoints": ["https://x/latest.json"] } });
        if cfg!(target_os = "linux") && std::env::var_os("APPIMAGE").is_none() {
            assert!(
                unavailable_reason(&configured)
                    .unwrap()
                    .contains("package manager")
            );
        } else {
            assert_eq!(unavailable_reason(&configured), None);
        }
    }
}
