//! `{{variable}}` substitution (plan §6.4).
//!
//! Scopes are passed lowest precedence first; a later scope overrides an
//! earlier one. M2 sends no scopes (environments arrive in M3), so any
//! `{{name}}` in a request is reported as unresolved instead of being sent
//! literally.

use std::collections::{BTreeSet, HashMap};

pub type Scope = HashMap<String, String>;

/// Collects unresolved variable names across several substitutions so the
/// user sees all of them at once.
#[derive(Default)]
pub struct Resolver<'a> {
    scopes: &'a [Scope],
    unresolved: BTreeSet<String>,
}

impl<'a> Resolver<'a> {
    pub fn new(scopes: &'a [Scope]) -> Self {
        Self {
            scopes,
            unresolved: BTreeSet::new(),
        }
    }

    fn lookup(&self, name: &str) -> Option<&'a str> {
        self.scopes
            .iter()
            .rev()
            .find_map(|scope| scope.get(name).map(String::as_str))
    }

    /// Replaces every `{{name}}` in `text`. Values are inserted verbatim and
    /// not resolved again, so a value can never expand into another variable.
    /// Unknown names are left in place and recorded.
    pub fn resolve(&mut self, text: &str) -> String {
        let mut out = String::with_capacity(text.len());
        let mut rest = text;
        while let Some(start) = rest.find("{{") {
            out.push_str(&rest[..start]);
            let after = &rest[start + 2..];
            let Some(end) = after.find("}}") else {
                // Unterminated: keep the remainder as literal text.
                out.push_str(&rest[start..]);
                return out;
            };
            let raw = &after[..end];
            let name = raw.trim();
            match (name.is_empty(), self.lookup(name)) {
                (false, Some(value)) => out.push_str(value),
                _ => {
                    if !name.is_empty() {
                        self.unresolved.insert(name.to_string());
                    }
                    out.push_str("{{");
                    out.push_str(raw);
                    out.push_str("}}");
                }
            }
            rest = &after[end + 2..];
        }
        out.push_str(rest);
        out
    }

    /// Names that could not be resolved, sorted and deduplicated.
    pub fn into_unresolved(self) -> Vec<String> {
        self.unresolved.into_iter().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope(pairs: &[(&str, &str)]) -> Scope {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn later_scopes_win() {
        let scopes = [
            scope(&[("host", "global"), ("v", "1")]),
            scope(&[("host", "env")]),
        ];
        let mut r = Resolver::new(&scopes);
        assert_eq!(r.resolve("https://{{host}}/v{{ v }}/x"), "https://env/v1/x");
        assert!(r.into_unresolved().is_empty());
    }

    #[test]
    fn unresolved_are_kept_and_reported_once() {
        let mut r = Resolver::new(&[]);
        assert_eq!(r.resolve("{{base_url}}/a/{{id}}"), "{{base_url}}/a/{{id}}");
        r.resolve("{{base_url}}");
        assert_eq!(r.into_unresolved(), ["base_url", "id"]);
    }

    #[test]
    fn values_are_not_re_expanded() {
        let scopes = [scope(&[("a", "{{b}}"), ("b", "x")])];
        let mut r = Resolver::new(&scopes);
        assert_eq!(r.resolve("{{a}}"), "{{b}}");
    }

    #[test]
    fn edge_cases_are_literal() {
        let mut r = Resolver::new(&[]);
        assert_eq!(r.resolve("no vars"), "no vars");
        assert_eq!(r.resolve("open {{ only"), "open {{ only");
        assert_eq!(r.resolve("empty {{}} braces"), "empty {{}} braces");
        assert_eq!(
            r.resolve("json {\"a\":{\"b\":1}}"),
            "json {\"a\":{\"b\":1}}"
        );
        assert!(r.into_unresolved().is_empty());
    }
}
