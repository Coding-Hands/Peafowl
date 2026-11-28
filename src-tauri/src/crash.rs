//! Local crash reports (plan §14.2): a panic writes a report file to the
//! app's log folder. Nothing is ever sent anywhere; users can open the folder
//! and attach a report to an issue if they choose.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

pub const DIR: &str = "crash-reports";
/// Older reports are deleted beyond this many.
const KEEP: usize = 20;

/// Report text for a panic. Contains no request data or variable values.
pub fn report(version: &str, message: &str, location: &str, backtrace: &str) -> String {
    format!(
        "CHAPI Client crash report\n\
         Version: {version}\n\
         OS: {} {}\n\
         Time (Unix ms): {}\n\
         \n\
         Panic: {message}\n\
         Location: {location}\n\
         \n\
         Backtrace:\n{backtrace}\n",
        std::env::consts::OS,
        std::env::consts::ARCH,
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0),
    )
}

/// Writes a report and prunes old ones. Errors are ignored: this runs while
/// the app is crashing.
pub fn write(dir: &Path, text: &str) -> Option<PathBuf> {
    fs::create_dir_all(dir).ok()?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("crash-{stamp}.txt"));
    fs::write(&path, text).ok()?;
    let mut reports = list(dir);
    while reports.len() > KEEP {
        let _ = fs::remove_file(reports.remove(0));
    }
    Some(path)
}

/// Report files, oldest first.
pub fn list(dir: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(Result::ok)
                .map(|e| e.path())
                .filter(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("crash-") && n.ends_with(".txt"))
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort();
    out
}

/// Installs a panic hook that writes a report, then runs the default hook.
pub fn install_hook(dir: PathBuf, version: String) {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let message = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "unknown".into());
        let location = info
            .location()
            .map(|l| format!("{}:{}", l.file(), l.line()))
            .unwrap_or_default();
        let backtrace = std::backtrace::Backtrace::force_capture().to_string();
        write(&dir, &report(&version, &message, &location, &backtrace));
        previous(info);
    }));
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashInfo {
    pub count: usize,
    pub dir: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_and_prunes_reports() {
        let dir = tempfile::tempdir().unwrap();
        let text = report("1.2.3", "boom", "src/x.rs:1", "frames");
        assert!(text.contains("Version: 1.2.3") && text.contains("Panic: boom"));
        for _ in 0..KEEP + 3 {
            write(dir.path(), &text).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        std::fs::write(dir.path().join("other.txt"), "x").unwrap();
        assert_eq!(list(dir.path()).len(), KEEP);
        assert!(list(&dir.path().join("missing")).is_empty());
    }
}
