//! Everything a request inherits from where it lives: variables from every
//! scope and headers from its collection and folders (plan §6.4).
//!
//! Variable precedence, lowest to highest:
//!   workspace < collection < environment < folders (outer to inner) < request
//! The runner's data row and runtime variables set by scripts are layered on
//! top by `exec.rs`.
//!
//! Inherited headers: the collection's, then each folder's, with a deeper
//! level replacing a header of the same name. A request's own enabled header
//! replaces any inherited one with the same name.

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::containers::{read_container_dir, read_workspace};
use crate::env;
use crate::error::AppResult;
use crate::model::{KeyValue, Variable};
use crate::paths::{ItemKind, ancestor_containers, resolve_container};
use crate::secrets::SecretStore;
use crate::vars::Scope;

/// Shown instead of secret values anywhere in the UI.
pub const MASK: &str = "••••••";

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestContext {
    /// Workspace-relative path of the request file; None for scratch requests.
    pub request_path: Option<String>,
    /// Workspace-relative path of the selected environment.
    pub environment_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VariableInfo {
    pub name: String,
    /// The effective value, or [`MASK`] for secrets.
    pub value: String,
    /// Where the effective value comes from, e.g. "Environment: Dev".
    pub source: String,
    pub secret: bool,
    /// The scope that defines the effective value, so the UI can edit it.
    pub owner: VarOwner,
}

/// Which scope a variable's effective value comes from. Paths are
/// workspace-relative.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum VarOwner {
    Workspace,
    Collection {
        path: String,
    },
    Folder {
        path: String,
    },
    Environment {
        path: String,
    },
    Request,
    /// The runner's data row.
    Data,
    /// Set by scripts.
    Runtime,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InheritedHeader {
    pub key: String,
    pub value: String,
    pub source: String,
}

#[derive(Debug, Clone)]
pub struct Resolution {
    /// Lowest precedence first.
    pub scopes: Vec<Scope>,
    pub variables: Vec<VariableInfo>,
    pub inherited_headers: Vec<InheritedHeader>,
    pub auth: crate::auth::EffectiveAuth,
}

fn scope_of(vars: &[Variable]) -> Scope {
    vars.iter()
        .filter(|v| v.enabled && !v.name.trim().is_empty())
        .map(|v| (v.name.trim().to_string(), v.value.clone()))
        .collect()
}

pub fn resolve(
    workspace: &Path,
    secrets: &SecretStore,
    ctx: &RequestContext,
    request_variables: &[Variable],
    request_auth: &crate::auth::Auth,
) -> AppResult<Resolution> {
    // (scope, label, secret names, owner)
    let mut layers: Vec<(Scope, String, Vec<String>, VarOwner)> = vec![];
    let mut headers: Vec<InheritedHeader> = vec![];

    layers.push((
        scope_of(&read_workspace(workspace)?.variables),
        "Workspace".into(),
        vec![],
        VarOwner::Workspace,
    ));

    // Containers that still exist on disk (a tab may outlive a deleted folder).
    let containers: Vec<(String, ItemKind, crate::containers::ContainerDoc)> = ctx
        .request_path
        .as_deref()
        .map(ancestor_containers)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|rel| {
            let (dir, kind) = resolve_container(workspace, &rel).ok()?;
            Some(read_container_dir(&dir, kind).map(|doc| (rel, kind, doc)))
        })
        .collect::<AppResult<_>>()?;

    let mut folder_layers = vec![];
    let mut container_auth = vec![];
    for (rel, kind, doc) in &containers {
        let (label, owner) = match kind {
            ItemKind::Collection => (
                format!("Collection: {}", doc.name),
                VarOwner::Collection { path: rel.clone() },
            ),
            _ => (
                format!("Folder: {}", doc.name),
                VarOwner::Folder { path: rel.clone() },
            ),
        };
        for h in doc
            .headers
            .iter()
            .filter(|h| h.enabled && !h.key.trim().is_empty())
        {
            headers.retain(|e| !e.key.eq_ignore_ascii_case(h.key.trim()));
            headers.push(InheritedHeader {
                key: h.key.trim().to_string(),
                value: h.value.clone(),
                source: label.clone(),
            });
        }
        container_auth.push((label.clone(), doc.auth.clone()));
        let layer = (scope_of(&doc.variables), label, vec![], owner);
        if *kind == ItemKind::Collection {
            layers.push(layer);
        } else {
            folder_layers.push(layer);
        }
    }

    if let Some(env_path) = &ctx.environment_path {
        let (env_name, values) = env::effective_values(workspace, secrets, env_path)?;
        let secret_names = values
            .iter()
            .filter(|v| v.secret)
            .map(|v| v.name.clone())
            .collect();
        let scope = values.into_iter().map(|v| (v.name, v.value)).collect();
        layers.push((
            scope,
            format!("Environment: {env_name}"),
            secret_names,
            VarOwner::Environment {
                path: env_path.clone(),
            },
        ));
    }
    layers.extend(folder_layers);
    layers.push((
        scope_of(request_variables),
        "Request".into(),
        vec![],
        VarOwner::Request,
    ));

    let mut effective: BTreeMap<String, VariableInfo> = BTreeMap::new();
    for (scope, label, secret_names, owner) in &layers {
        for (name, value) in scope {
            let secret = secret_names.contains(name);
            effective.insert(
                name.clone(),
                VariableInfo {
                    name: name.clone(),
                    value: if secret { MASK.into() } else { value.clone() },
                    source: label.clone(),
                    secret,
                    owner: owner.clone(),
                },
            );
        }
    }

    Ok(Resolution {
        scopes: layers.into_iter().map(|(s, ..)| s).collect(),
        variables: effective.into_values().collect(),
        inherited_headers: headers,
        auth: crate::auth::effective(request_auth, &container_auth),
    })
}

/// Final header list: inherited headers not overridden by the request, then
/// the request's own headers (disabled ones are dropped by the engine).
pub fn merge_headers(inherited: &[InheritedHeader], own: &[KeyValue]) -> Vec<KeyValue> {
    let overridden = |key: &str| {
        own.iter()
            .any(|h| h.enabled && h.key.trim().eq_ignore_ascii_case(key))
    };
    inherited
        .iter()
        .filter(|h| !overridden(&h.key))
        .map(|h| KeyValue {
            key: h.key.clone(),
            value: h.value.clone(),
            enabled: true,
        })
        .chain(own.iter().cloned())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::{EnvVariableSave, SecretUpdate};
    use crate::secrets::{MemoryBackend, StorageMode};
    use crate::vars::Resolver;
    use std::fs;

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn v(name: &str, value: &str) -> Variable {
        Variable {
            name: name.into(),
            value: value.into(),
            enabled: true,
        }
    }

    #[test]
    fn precedence_inheritance_and_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let w = dir.path();
        write(
            &w.join("api-client.json"),
            r#"{ "id": "ws", "name": "W", "variables": [
            { "name": "a", "value": "workspace" }, { "name": "b", "value": "workspace" },
            { "name": "c", "value": "workspace" }, { "name": "d", "value": "workspace" },
            { "name": "only_ws", "value": "1" } ] }"#,
        );
        write(
            &w.join("collections/C/_collection.json"),
            r#"{ "name": "Coll",
            "headers": [ { "key": "X-Team", "value": "core" }, { "key": "Accept", "value": "a/b" } ],
            "variables": [ { "name": "b", "value": "collection" }, { "name": "c", "value": "collection" }, { "name": "d", "value": "collection" } ] }"#,
        );
        write(
            &w.join("collections/C/F/_folder.json"),
            r#"{ "name": "Fold",
            "headers": [ { "key": "x-team", "value": "folder" }, { "key": "X-Off", "value": "1", "enabled": false } ],
            "variables": [ { "name": "d", "value": "folder" } ] }"#,
        );
        write(&w.join("collections/C/F/r.request.json"), "{}");

        let secrets =
            SecretStore::with_backend(Box::new(MemoryBackend::default()), StorageMode::Session);
        let env_rel = env::create(w, "Dev").unwrap();
        env::save(
            w,
            &secrets,
            &env_rel,
            "Dev",
            &[
                EnvVariableSave {
                    name: "c".into(),
                    original_name: None,
                    value: "env".into(),
                    local_value: None,
                    secret: false,
                    enabled: true,
                    secret_value: SecretUpdate::Keep,
                },
                EnvVariableSave {
                    name: "d".into(),
                    original_name: None,
                    value: "env".into(),
                    local_value: None,
                    secret: false,
                    enabled: true,
                    secret_value: SecretUpdate::Keep,
                },
                EnvVariableSave {
                    name: "token".into(),
                    original_name: None,
                    value: String::new(),
                    local_value: None,
                    secret: true,
                    enabled: true,
                    secret_value: SecretUpdate::Set {
                        value: "tok".into(),
                    },
                },
            ],
        )
        .unwrap();

        let ctx = RequestContext {
            request_path: Some("collections/C/F/r.request.json".into()),
            environment_path: Some(env_rel),
        };
        let res = resolve(
            w,
            &secrets,
            &ctx,
            &[v("a", "request")],
            &crate::auth::Auth::Inherit,
        )
        .unwrap();

        let mut r = Resolver::new(&res.scopes);
        assert_eq!(
            r.resolve("{{a}} {{b}} {{c}} {{d}} {{only_ws}} {{token}}"),
            "request collection env folder 1 tok"
        );

        let info = |n: &str| res.variables.iter().find(|x| x.name == n).unwrap().clone();
        assert_eq!(info("d").source, "Folder: Fold");
        assert_eq!(info("c").source, "Environment: Dev");
        assert_eq!(
            info("d").owner,
            VarOwner::Folder {
                path: "collections/C/F".into()
            }
        );
        assert_eq!(
            info("b").owner,
            VarOwner::Collection {
                path: "collections/C".into()
            }
        );
        assert_eq!(
            info("c").owner,
            VarOwner::Environment {
                path: ctx.environment_path.clone().unwrap()
            }
        );
        assert_eq!(info("a").owner, VarOwner::Request);
        assert_eq!(info("only_ws").owner, VarOwner::Workspace);
        assert_eq!(info("token").value, MASK);
        assert!(info("token").secret);

        assert_eq!(
            res.inherited_headers,
            [
                InheritedHeader {
                    key: "Accept".into(),
                    value: "a/b".into(),
                    source: "Collection: Coll".into()
                },
                InheritedHeader {
                    key: "x-team".into(),
                    value: "folder".into(),
                    source: "Folder: Fold".into()
                },
            ]
        );
        let merged = merge_headers(
            &res.inherited_headers,
            &[KeyValue {
                key: "ACCEPT".into(),
                value: "mine".into(),
                enabled: true,
            }],
        );
        assert_eq!(
            merged.iter().map(|h| h.key.as_str()).collect::<Vec<_>>(),
            ["x-team", "ACCEPT"]
        );
    }

    #[test]
    fn scratch_requests_get_workspace_and_environment_only() {
        let dir = tempfile::tempdir().unwrap();
        write(
            &dir.path().join("api-client.json"),
            r#"{ "id": "ws", "name": "W", "variables": [ { "name": "x", "value": "1", "enabled": false } ] }"#,
        );
        let secrets =
            SecretStore::with_backend(Box::new(MemoryBackend::default()), StorageMode::Session);
        let res = resolve(
            dir.path(),
            &secrets,
            &RequestContext::default(),
            &[],
            &crate::auth::Auth::Inherit,
        )
        .unwrap();
        assert!(res.inherited_headers.is_empty());
        assert!(res.variables.is_empty(), "disabled variables are ignored");
    }
}
