//! Request authentication (plan §6.3).
//!
//! Stored as `authentication` in request, `_collection.json` and
//! `_folder.json` files. Requests and folders inherit by default; a
//! collection that inherits means "no auth". Values may contain
//! `{{variables}}`, which is how secrets stay out of Git: put the secret in a
//! secret environment variable and reference it here.

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{AppError, AppResult};
use crate::model::yes;
use crate::vars::Resolver;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApiKeyLocation {
    #[default]
    Header,
    Query,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GrantType {
    #[default]
    AuthorizationCode,
    ClientCredentials,
}

/// How the client authenticates to the token endpoint.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClientAuth {
    /// `client_id` / `client_secret` in the form body.
    #[default]
    Body,
    /// HTTP Basic with the client ID and secret.
    Basic,
}

fn is_empty(s: &str) -> bool {
    s.is_empty()
}
fn is_default<T: Default + PartialEq>(v: &T) -> bool {
    *v == T::default()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuth2Config {
    #[serde(default)]
    pub grant_type: GrantType,
    #[serde(default, skip_serializing_if = "is_empty")]
    pub auth_url: String,
    #[serde(default)]
    pub token_url: String,
    #[serde(default)]
    pub client_id: String,
    #[serde(default, skip_serializing_if = "is_empty")]
    pub client_secret: String,
    #[serde(default, skip_serializing_if = "is_empty")]
    pub scope: String,
    #[serde(default, skip_serializing_if = "is_empty")]
    pub audience: String,
    #[serde(default = "yes")]
    pub use_pkce: bool,
    /// Empty: a loopback address with a free port is chosen automatically.
    #[serde(default, skip_serializing_if = "is_empty")]
    pub redirect_uri: String,
    #[serde(default, skip_serializing_if = "is_default")]
    pub client_auth: ClientAuth,
    /// Empty means "Bearer".
    #[serde(default, skip_serializing_if = "is_empty")]
    pub token_prefix: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Auth {
    #[default]
    Inherit,
    None,
    Basic {
        #[serde(default)]
        username: String,
        #[serde(default)]
        password: String,
    },
    Bearer {
        #[serde(default)]
        token: String,
        /// Empty means "Bearer".
        #[serde(default, skip_serializing_if = "is_empty")]
        prefix: String,
    },
    ApiKey {
        #[serde(default)]
        key: String,
        #[serde(default)]
        value: String,
        #[serde(default, rename = "in")]
        location: ApiKeyLocation,
    },
    #[serde(rename = "oauth2")]
    OAuth2(OAuth2Config),
}

/// Reads the `authentication` field; missing means inherit.
pub fn from_disk(value: Option<&Value>) -> AppResult<Auth> {
    match value {
        None | Some(Value::Null) => Ok(Auth::Inherit),
        Some(v) => serde_json::from_value(v.clone()).map_err(|e| {
            let kind = v.get("type").and_then(Value::as_str).unwrap_or("?");
            AppError::InvalidInput(format!(
                "Authentication type \"{kind}\" is not supported by this version, so it can't be edited here ({e})."
            ))
        }),
    }
}

/// The `authentication` value to write, or None to omit it (inherit).
pub fn to_disk(auth: &Auth) -> AppResult<Option<Value>> {
    match auth {
        Auth::Inherit => Ok(None),
        other => crate::fsutil::to_json(other).map(Some),
    }
}

/// The auth that applies to a request, and where it is defined.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveAuth {
    /// Never `Inherit`.
    pub auth: Auth,
    /// "Request", "Collection: Orders", "Folder: Admin" or "Default".
    pub source: String,
}

/// Picks the request's own auth, else the nearest container's (`containers`
/// is ordered outermost first), else no auth.
pub fn effective(request: &Auth, containers: &[(String, Auth)]) -> EffectiveAuth {
    if *request != Auth::Inherit {
        return EffectiveAuth {
            auth: request.clone(),
            source: "Request".into(),
        };
    }
    containers
        .iter()
        .rev()
        .find(|(_, a)| *a != Auth::Inherit)
        .map(|(label, a)| EffectiveAuth {
            auth: a.clone(),
            source: label.clone(),
        })
        .unwrap_or(EffectiveAuth {
            auth: Auth::None,
            source: "Default".into(),
        })
}

/// Headers and query parameters produced by auth, already resolved. The
/// engine adds them verbatim (no second variable pass).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AuthOutput {
    pub headers: Vec<(String, String)>,
    pub query: Vec<(String, String)>,
}

fn resolve_all(vars: &mut Resolver, values: &[&str]) -> Vec<String> {
    values.iter().map(|v| vars.resolve(v)).collect()
}

/// Applies Basic, Bearer and API-key auth. OAuth 2.0 is handled by `oauth.rs`
/// (it needs a token). Returns an error naming any unresolved variables.
pub fn apply_static(auth: &Auth, vars: &mut Resolver) -> AppResult<AuthOutput> {
    let mut out = AuthOutput::default();
    match auth {
        Auth::Inherit | Auth::None | Auth::OAuth2(_) => {}
        Auth::Basic { username, password } => {
            let v = resolve_all(vars, &[username, password]);
            let encoded = STANDARD.encode(format!("{}:{}", v[0], v[1]));
            out.headers
                .push(("Authorization".into(), format!("Basic {encoded}")));
        }
        Auth::Bearer { token, prefix } => {
            let v = resolve_all(vars, &[token, prefix]);
            if v[0].trim().is_empty() {
                return Err(AppError::InvalidInput("The bearer token is empty.".into()));
            }
            out.headers
                .push(("Authorization".into(), with_prefix(&v[1], &v[0])));
        }
        Auth::ApiKey {
            key,
            value,
            location,
        } => {
            let v = resolve_all(vars, &[key, value]);
            if v[0].trim().is_empty() {
                return Err(AppError::InvalidInput("The API key name is empty.".into()));
            }
            let pair = (v[0].trim().to_string(), v[1].clone());
            match location {
                ApiKeyLocation::Header => out.headers.push(pair),
                ApiKeyLocation::Query => out.query.push(pair),
            }
        }
    }
    Ok(out)
}

/// "Bearer abc", "<prefix> abc" with a custom prefix, or just "abc" when the
/// prefix is "-" (for APIs that want the raw token).
pub fn with_prefix(prefix: &str, token: &str) -> String {
    match prefix.trim() {
        "" => format!("Bearer {token}"),
        "-" => token.to_string(),
        p => format!("{p} {token}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vars::Scope;

    fn scope(pairs: &[(&str, &str)]) -> Vec<Scope> {
        vec![
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        ]
    }

    #[test]
    fn disk_round_trip_and_inherit_default() {
        assert_eq!(from_disk(None).unwrap(), Auth::Inherit);
        assert_eq!(to_disk(&Auth::Inherit).unwrap(), None);
        for auth in [
            Auth::None,
            Auth::Basic {
                username: "u".into(),
                password: "{{pw}}".into(),
            },
            Auth::Bearer {
                token: "{{token}}".into(),
                prefix: String::new(),
            },
            Auth::ApiKey {
                key: "X-Key".into(),
                value: "{{k}}".into(),
                location: ApiKeyLocation::Query,
            },
            Auth::OAuth2(OAuth2Config {
                grant_type: GrantType::ClientCredentials,
                auth_url: String::new(),
                token_url: "https://idp/token".into(),
                client_id: "app".into(),
                client_secret: "{{secret}}".into(),
                scope: "read".into(),
                audience: String::new(),
                use_pkce: true,
                redirect_uri: String::new(),
                client_auth: ClientAuth::Basic,
                token_prefix: String::new(),
            }),
        ] {
            let disk = to_disk(&auth).unwrap().unwrap();
            assert_eq!(from_disk(Some(&disk)).unwrap(), auth);
        }
        let v = to_disk(&Auth::OAuth2(OAuth2Config {
            grant_type: GrantType::AuthorizationCode,
            auth_url: "https://idp/auth".into(),
            token_url: "https://idp/token".into(),
            client_id: "app".into(),
            client_secret: String::new(),
            scope: String::new(),
            audience: String::new(),
            use_pkce: true,
            redirect_uri: String::new(),
            client_auth: ClientAuth::Body,
            token_prefix: String::new(),
        }))
        .unwrap()
        .unwrap();
        assert_eq!(v["type"], "oauth2");
        assert!(
            v.get("clientSecret").is_none(),
            "empty optional fields are omitted"
        );
        assert!(from_disk(Some(&serde_json::json!({ "type": "kerberos" }))).is_err());
    }

    #[test]
    fn inheritance_picks_nearest() {
        let bearer = Auth::Bearer {
            token: "t".into(),
            prefix: String::new(),
        };
        let containers = vec![
            ("Collection: C".to_string(), bearer.clone()),
            ("Folder: F".to_string(), Auth::Inherit),
        ];
        assert_eq!(
            effective(&Auth::Inherit, &containers).source,
            "Collection: C"
        );
        let none_folder = vec![containers[0].clone(), ("Folder: F".to_string(), Auth::None)];
        assert_eq!(effective(&Auth::Inherit, &none_folder).auth, Auth::None);
        assert_eq!(effective(&Auth::Inherit, &[]).source, "Default");
        assert_eq!(effective(&bearer, &none_folder).source, "Request");
    }

    #[test]
    fn static_auth_resolves_and_encodes() {
        let scopes = scope(&[
            ("pw", "p@ss:word"),
            ("tok", "abc"),
            ("k", "key{{not-a-var}}"),
        ]);
        let mut r = Resolver::new(&scopes);
        let basic = apply_static(
            &Auth::Basic {
                username: "user".into(),
                password: "{{pw}}".into(),
            },
            &mut r,
        )
        .unwrap();
        assert_eq!(
            basic.headers,
            [(
                "Authorization".to_string(),
                format!("Basic {}", STANDARD.encode("user:p@ss:word"))
            )]
        );

        let bearer = apply_static(
            &Auth::Bearer {
                token: "{{tok}}".into(),
                prefix: "Token".into(),
            },
            &mut r,
        )
        .unwrap();
        assert_eq!(bearer.headers[0].1, "Token abc");

        let q = apply_static(
            &Auth::ApiKey {
                key: "api_key".into(),
                value: "{{k}}".into(),
                location: ApiKeyLocation::Query,
            },
            &mut r,
        )
        .unwrap();
        // Resolved once: a value that itself looks like a variable is kept as-is.
        assert_eq!(
            q.query,
            [("api_key".to_string(), "key{{not-a-var}}".to_string())]
        );
        assert!(r.into_unresolved().is_empty());

        let mut r = Resolver::new(&[]);
        apply_static(
            &Auth::Bearer {
                token: "{{missing}}".into(),
                prefix: String::new(),
            },
            &mut r,
        )
        .unwrap();
        assert_eq!(r.into_unresolved(), ["missing"]);
    }

    #[test]
    fn prefixes() {
        assert_eq!(with_prefix("", "t"), "Bearer t");
        assert_eq!(with_prefix("-", "t"), "t");
        assert_eq!(with_prefix("Token", "t"), "Token t");
    }
}
