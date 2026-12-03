//! Pre-commit check for likely secrets (plan §6.6, §9.3).
//!
//! Looks only at lines being added in the staged diff, plus whole-file checks
//! for files that should never be committed. Findings are shown to the user,
//! who can still commit deliberately; nothing is blocked silently.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub path: String,
    pub line: Option<u32>,
    pub rule: String,
    /// The match with most characters hidden.
    pub excerpt: String,
}

struct Rule {
    name: &'static str,
    re: Regex,
}

static RULES: LazyLock<Vec<Rule>> = LazyLock::new(|| {
    let r = |name, pattern: &str| Rule {
        name,
        re: Regex::new(pattern).expect("valid pattern"),
    };
    vec![
        r(
            "Private key",
            r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY",
        ),
        r("AWS access key ID", r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"),
        r(
            "GitHub token",
            r"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b",
        ),
        r("GitLab token", r"\bglpat-[A-Za-z0-9_\-]{20,}\b"),
        r("Slack token", r"\bxox[abposr]-[A-Za-z0-9-]{10,}\b"),
        r("Google API key", r"\bAIza[0-9A-Za-z_\-]{35}\b"),
        r("Stripe secret key", r"\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b"),
        r(
            "JSON Web Token",
            r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}",
        ),
        // This app's files: credentials typed into auth fields instead of {{variables}}.
        r(
            "Credential typed into an auth field",
            r#""(?:password|clientSecret|token)"\s*:\s*"([^"{]|\{[^{])[^"]*""#,
        ),
        r(
            "Literal Authorization value",
            r#""value"\s*:\s*"(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=\-]{8,}""#,
        ),
    ]
});

/// Shows the first 4 characters of a match and hides the rest.
fn mask(s: &str) -> String {
    let visible: String = s.chars().take(4).collect();
    format!("{visible}{}", "•".repeat(8))
}

/// Scans added lines of a `git diff --cached -U0` output.
pub fn scan_diff(diff: &str) -> Vec<Finding> {
    let mut findings = vec![];
    let mut path = String::new();
    let mut line_no: u32 = 0;
    for line in diff.lines() {
        if let Some(p) = line.strip_prefix("+++ ") {
            path = p.strip_prefix("b/").unwrap_or(p).to_string();
            continue;
        }
        if line.starts_with("@@") {
            // @@ -a,b +c,d @@
            line_no = line
                .split_whitespace()
                .find_map(|t| t.strip_prefix('+'))
                .and_then(|t| t.split(',').next()?.parse().ok())
                .unwrap_or(0);
            continue;
        }
        let Some(added) = line.strip_prefix('+') else {
            continue;
        };
        for rule in RULES.iter() {
            if let Some(m) = rule.re.find(added) {
                findings.push(Finding {
                    path: path.clone(),
                    line: Some(line_no),
                    rule: rule.name.to_string(),
                    excerpt: mask(m.as_str()),
                });
            }
        }
        line_no += 1;
    }
    findings
}

/// Whether `scan_file` looks at this file's content (environment files).
pub fn reads_content(path: &str) -> bool {
    path.split('/').rev().nth(1) == Some("environments") && path.ends_with(".json")
}

/// Whole-file checks on staged paths and (for environment files) their
/// staged content.
pub fn scan_file(path: &str, staged_content: Option<&str>) -> Vec<Finding> {
    let mut findings = vec![];
    let name = path.rsplit('/').next().unwrap_or(path);
    if name.ends_with(".local.json") {
        findings.push(Finding {
            path: path.into(),
            line: None,
            rule: "Personal override file (meant to stay local and gitignored)".into(),
            excerpt: String::new(),
        });
    }
    if reads_content(path)
        && let Some(text) = staged_content
        && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text)
        && let Some(vars) = map.get("variables").and_then(Value::as_array)
    {
        for v in vars {
            let secret = v.get("secret").and_then(Value::as_bool).unwrap_or(false);
            let value = v.get("value").and_then(Value::as_str).unwrap_or("");
            if secret && !value.is_empty() {
                findings.push(Finding {
                    path: path.into(),
                    line: None,
                    rule: format!(
                        "Value of secret variable \"{}\"",
                        v.get("name").and_then(Value::as_str).unwrap_or("?")
                    ),
                    excerpt: mask(value),
                });
            }
        }
    }
    findings
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_common_tokens_in_added_lines_only() {
        let diff = "diff --git a/x b/x\n--- a/x\n+++ b/collections/A/r.request.json\n@@ -1,0 +10,3 @@\n\
+  \"token\": \"ghp_abcdefghijklmnopqrstuvwxyz0123456789\",\n\
+  \"password\": \"{{password}}\",\n\
+  \"value\": \"Bearer abcdefgh12345\"\n\
@@ -20 +30 @@\n\
-  \"clientSecret\": \"old-literal\"\n\
+  \"clientSecret\": \"new-literal\"\n";
        let f = scan_diff(diff);
        let rules: Vec<(&str, Option<u32>)> = f.iter().map(|x| (x.rule.as_str(), x.line)).collect();
        assert_eq!(
            rules,
            [
                ("GitHub token", Some(10)),
                ("Credential typed into an auth field", Some(10)),
                ("Literal Authorization value", Some(12)),
                ("Credential typed into an auth field", Some(30)),
            ]
        );
        assert!(f.iter().all(|x| x.path == "collections/A/r.request.json"));
        assert!(
            !f[0].excerpt.contains("abcdefghijklmnop"),
            "excerpts are masked"
        );
    }

    #[test]
    fn variables_are_not_findings() {
        let diff = "+++ b/r.json\n@@ -0,0 +1,3 @@\n+\"token\": \"{{token}}\"\n+\"password\": \"\"\n+\"value\": \"Bearer {{token}}\"\n";
        assert!(scan_diff(diff).is_empty());
    }

    #[test]
    fn other_formats() {
        for (text, rule) in [
            ("-----BEGIN OPENSSH PRIVATE KEY-----", "Private key"),
            ("key = AKIAIOSFODNN7EXAMPLE", "AWS access key ID"),
            (
                "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
                "JSON Web Token",
            ),
            ("AIzaSyA-1234567890abcdefghijklmnopqrstu", "Google API key"),
        ] {
            let diff = format!("+++ b/f\n@@ -0,0 +1 @@\n+{text}\n");
            assert_eq!(scan_diff(&diff)[0].rule, rule, "{text}");
        }
    }

    #[test]
    fn file_level_checks() {
        assert_eq!(scan_file("ws/environments/Dev.local.json", None).len(), 1);
        let env = r#"{ "variables": [ { "name": "token", "value": "leak", "secret": true }, { "name": "ok", "secret": true }, { "name": "url", "value": "x" } ] }"#;
        let f = scan_file("ws/environments/Dev.json", Some(env));
        assert_eq!(f.len(), 1);
        assert!(f[0].rule.contains("\"token\""));
        assert!(scan_file("collections/environments.json", Some(env)).is_empty());
    }
}
