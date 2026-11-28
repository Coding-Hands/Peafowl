//! Secret values (plan §8.3, §9.5).
//!
//! Secrets are stored in the operating system's credential store: Windows
//! Credential Manager, macOS Keychain, or the Secret Service on Linux. If no
//! store is available, secrets are kept in memory for this session only and
//! the UI says so. They are never written to a plain-text file.
//!
//! Windows limits a credential to 2,560 bytes, which long tokens can exceed,
//! so values are split into chunks across several entries.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;

use crate::error::{AppError, AppResult};

const SERVICE: &str = "CHAPI Client";
/// UTF-16 code units per chunk: 1,000 units is at most 2,000 bytes on Windows.
const CHUNK_UNITS: usize = 1000;
/// Prefixes that make the stored format self-describing.
const DIRECT: &str = "v1:";
const CHUNKED: &str = "v1c:";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StorageMode {
    /// The OS credential store.
    Os,
    /// In memory, lost when the app quits.
    Session,
}

/// A raw key-value credential backend.
pub trait Backend: Send + Sync {
    fn set(&self, key: &str, value: &str) -> Result<(), String>;
    fn get(&self, key: &str) -> Result<Option<String>, String>;
    fn delete(&self, key: &str) -> Result<(), String>;
}

struct OsBackend;

impl OsBackend {
    fn entry(key: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE, key).map_err(|e| e.to_string())
    }

    /// True if the store initialized and answers a lookup.
    fn probe() -> bool {
        if keyring::Entry::store_status().is_err() {
            return false;
        }
        match keyring::Entry::new(SERVICE, "availability-probe") {
            Ok(e) => matches!(e.get_password(), Ok(_) | Err(keyring::Error::NoEntry)),
            Err(_) => false,
        }
    }
}

impl Backend for OsBackend {
    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        Self::entry(key)?
            .set_password(value)
            .map_err(|e| e.to_string())
    }
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        match Self::entry(key)?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    fn delete(&self, key: &str) -> Result<(), String> {
        match Self::entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[derive(Default)]
pub struct MemoryBackend {
    values: Mutex<HashMap<String, String>>,
}

impl Backend for MemoryBackend {
    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        self.values.lock().unwrap().insert(key.into(), value.into());
        Ok(())
    }
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        Ok(self.values.lock().unwrap().get(key).cloned())
    }
    fn delete(&self, key: &str) -> Result<(), String> {
        self.values.lock().unwrap().remove(key);
        Ok(())
    }
}

pub struct SecretStore {
    backend: Box<dyn Backend>,
    mode: StorageMode,
    chunk_units: usize,
}

/// Identifies one secret: an environment variable in a workspace.
pub fn env_key(workspace_id: &str, env_id: &str, name: &str) -> String {
    format!("{workspace_id}/env/{env_id}/{name}")
}

impl SecretStore {
    /// Uses the OS credential store if it works, otherwise session memory.
    pub fn detect() -> Self {
        if OsBackend::probe() {
            Self::with_backend(Box::new(OsBackend), StorageMode::Os)
        } else {
            eprintln!("No OS credential store available; secrets are kept for this session only.");
            Self::with_backend(Box::new(MemoryBackend::default()), StorageMode::Session)
        }
    }

    pub fn with_backend(backend: Box<dyn Backend>, mode: StorageMode) -> Self {
        Self {
            backend,
            mode,
            chunk_units: CHUNK_UNITS,
        }
    }

    pub fn mode(&self) -> StorageMode {
        self.mode
    }

    fn err(e: String) -> AppError {
        AppError::Http(format!("Credential store error: {e}"))
    }

    pub fn set(&self, key: &str, value: &str) -> AppResult<()> {
        // Remove any previous chunks first so a shorter value leaves nothing behind.
        self.delete(key)?;
        let units: Vec<u16> = value.encode_utf16().collect();
        if units.len() <= self.chunk_units {
            return self
                .backend
                .set(key, &format!("{DIRECT}{value}"))
                .map_err(Self::err);
        }
        let chunks = split_utf16(&units, self.chunk_units);
        for (i, chunk) in chunks.iter().enumerate() {
            self.backend
                .set(&format!("{key}#{}", i + 1), chunk)
                .map_err(Self::err)?;
        }
        self.backend
            .set(key, &format!("{CHUNKED}{}", chunks.len()))
            .map_err(Self::err)
    }

    pub fn get(&self, key: &str) -> AppResult<Option<String>> {
        let Some(head) = self.backend.get(key).map_err(Self::err)? else {
            return Ok(None);
        };
        if let Some(v) = head.strip_prefix(DIRECT) {
            return Ok(Some(v.to_string()));
        }
        if let Some(n) = head
            .strip_prefix(CHUNKED)
            .and_then(|n| n.parse::<usize>().ok())
        {
            let mut out = String::new();
            for i in 1..=n {
                match self.backend.get(&format!("{key}#{i}")).map_err(Self::err)? {
                    Some(part) => out.push_str(&part),
                    None => return Err(Self::err(format!("secret {key} is incomplete"))),
                }
            }
            return Ok(Some(out));
        }
        // Written by something else: return as-is.
        Ok(Some(head))
    }

    pub fn has(&self, key: &str) -> AppResult<bool> {
        Ok(self.backend.get(key).map_err(Self::err)?.is_some())
    }

    pub fn delete(&self, key: &str) -> AppResult<()> {
        if let Some(head) = self.backend.get(key).map_err(Self::err)?
            && let Some(n) = head
                .strip_prefix(CHUNKED)
                .and_then(|n| n.parse::<usize>().ok())
        {
            for i in 1..=n {
                self.backend
                    .delete(&format!("{key}#{i}"))
                    .map_err(Self::err)?;
            }
        }
        self.backend.delete(key).map_err(Self::err)
    }
}

/// Splits UTF-16 units into strings of at most `max` units without cutting a
/// surrogate pair in half.
fn split_utf16(units: &[u16], max: usize) -> Vec<String> {
    let mut out = vec![];
    let mut start = 0;
    while start < units.len() {
        let mut end = (start + max).min(units.len());
        // Don't end on a high surrogate: its pair would land in the next chunk.
        if end < units.len() && (0xD800..0xDC00).contains(&units[end - 1]) {
            end -= 1;
            if end == start {
                end = start + 2; // max < 2: keep the pair together anyway
            }
        }
        out.push(String::from_utf16(&units[start..end]).expect("valid UTF-16 boundaries"));
        start = end;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store(chunk: usize) -> SecretStore {
        let mut s =
            SecretStore::with_backend(Box::new(MemoryBackend::default()), StorageMode::Session);
        s.chunk_units = chunk;
        s
    }

    #[test]
    fn round_trips_short_and_long_values() {
        let s = store(4);
        s.set("k", "abc").unwrap();
        assert_eq!(s.get("k").unwrap().as_deref(), Some("abc"));

        let long = "0123456789-😀-ünïcode-".repeat(3);
        s.set("k", &long).unwrap();
        assert_eq!(s.get("k").unwrap().as_deref(), Some(long.as_str()));

        // Shrinking removes old chunks.
        s.set("k", "x").unwrap();
        assert_eq!(s.get("k").unwrap().as_deref(), Some("x"));
        assert!(s.backend.get("k#1").unwrap().is_none());
    }

    #[test]
    fn delete_removes_all_chunks() {
        let s = store(3);
        s.set("b", "long value").unwrap();
        assert_eq!(s.get("b").unwrap().as_deref(), Some("long value"));
        s.delete("b").unwrap();
        assert!(!s.has("b").unwrap());
        assert!(s.backend.get("b#1").unwrap().is_none());
        s.delete("missing").unwrap();
    }

    #[test]
    fn chunks_never_split_surrogate_pairs() {
        let units: Vec<u16> = "a😀b😀".encode_utf16().collect();
        for max in 2..6 {
            let joined: String = split_utf16(&units, max).concat();
            assert_eq!(joined, "a😀b😀");
        }
    }
}
