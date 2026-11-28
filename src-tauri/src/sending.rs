//! Turns a request's effective auth into headers or query parameters, and
//! reports auth status for the editor.

use std::path::Path;

use serde::Serialize;

use crate::auth::{self, Auth, EffectiveAuth};
use crate::context::Resolution;
use crate::env;
use crate::error::{AppError, AppResult};
use crate::oauth::{self, OAuthManager, TokenStatus};
use crate::secrets::SecretStore;
use crate::vars::Resolver;

/// Auth details for the editor. Never contains secret values.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthInspection {
    pub effective: EffectiveAuth,
    /// OAuth 2.0 only: the stored token's state.
    pub token: Option<TokenStatus>,
    /// Why the auth can't be applied yet (e.g. undefined variables).
    pub problem: Option<String>,
}

/// The credential-store key for the effective OAuth config, plus the
/// resolved config. Errors if the config uses undefined variables.
pub fn oauth_target(
    workspace: &Path,
    environment_path: Option<&str>,
    res: &Resolution,
) -> AppResult<Option<(String, oauth::Resolved)>> {
    let Auth::OAuth2(cfg) = &res.auth.auth else {
        return Ok(None);
    };
    let mut vars = Resolver::new(&res.scopes);
    let resolved = oauth::resolve(cfg, &mut vars);
    let unresolved = vars.into_unresolved();
    if !unresolved.is_empty() {
        return Err(AppError::UnresolvedVariables(unresolved));
    }
    let ws_id = env::workspace_id(workspace)?;
    let env_id = match environment_path {
        Some(p) => env::id_of(workspace, p)?,
        None => None,
    };
    let key = oauth::token_key(&ws_id, env_id.as_deref(), &resolved);
    Ok(Some((key, resolved)))
}

/// Headers and query parameters to add for the request's auth.
pub async fn auth_output(
    workspace: &Path,
    environment_path: Option<&str>,
    secrets: &SecretStore,
    oauth: &OAuthManager,
    res: &Resolution,
) -> AppResult<auth::AuthOutput> {
    if let Some((key, resolved)) = oauth_target(workspace, environment_path, res)? {
        let header = oauth.authorization_header(secrets, &key, &resolved).await?;
        return Ok(auth::AuthOutput {
            headers: vec![("Authorization".into(), header)],
            query: vec![],
        });
    }
    let mut vars = Resolver::new(&res.scopes);
    let out = auth::apply_static(&res.auth.auth, &mut vars)?;
    let unresolved = vars.into_unresolved();
    if !unresolved.is_empty() {
        return Err(AppError::UnresolvedVariables(unresolved));
    }
    Ok(out)
}

pub fn inspect(
    workspace: &Path,
    environment_path: Option<&str>,
    secrets: &SecretStore,
    res: &Resolution,
) -> AuthInspection {
    let (token, problem) = match oauth_target(workspace, environment_path, res) {
        Ok(Some((key, _))) => match oauth::status(secrets, &key) {
            Ok(status) => (Some(status), None),
            Err(e) => (None, Some(e.to_string())),
        },
        Ok(None) => {
            // Static auth: only report undefined variables.
            let mut vars = Resolver::new(&res.scopes);
            let _ = auth::apply_static(&res.auth.auth, &mut vars);
            let unresolved = vars.into_unresolved();
            (
                None,
                (!unresolved.is_empty())
                    .then(|| AppError::UnresolvedVariables(unresolved).to_string()),
            )
        }
        Err(e) => (None, Some(e.to_string())),
    };
    AuthInspection {
        effective: res.auth.clone(),
        token,
        problem,
    }
}
