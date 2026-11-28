use std::fs;
use std::io::Write;
use std::path::Path;

use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::error::{AppError, AppResult};

/// Serializes `value` as pretty JSON with a trailing newline.
///
/// Field order follows the struct definition, so output is deterministic and
/// diffs cleanly in Git (plan §8).
pub fn to_pretty_json<T: Serialize>(value: &T) -> AppResult<String> {
    let mut out = serde_json::to_string_pretty(value).map_err(|source| AppError::Json {
        path: "<memory>".into(),
        source,
    })?;
    out.push('\n');
    Ok(out)
}

/// Writes `contents` to `path` atomically: write a sibling temp file, flush it,
/// then rename over the target. A crash mid-write leaves the old file intact.
pub fn write_atomic(path: &Path, contents: &str) -> AppResult<()> {
    let dir = path.parent().ok_or_else(|| {
        AppError::InvalidInput(format!("No parent directory for {}", path.display()))
    })?;
    fs::create_dir_all(dir)?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| AppError::InvalidInput(format!("Invalid file name: {}", path.display())))?;
    let tmp = dir.join(format!(".{file_name}.tmp"));
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(contents.as_bytes())?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> AppResult<T> {
    let text = fs::read_to_string(path)?;
    serde_json::from_str(&text).map_err(|source| AppError::Json {
        path: path.display().to_string(),
        source,
    })
}
