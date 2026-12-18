//! Preferences are renderer-owned except for the legacy trust mirror.
use super::{display_path, AppState};
use crate::{
    error::{AppError, Result},
    model::PersistedState,
};
use std::path::{Path, PathBuf};

pub(super) fn load(directory: &Path, warnings: &mut Vec<String>) -> (PathBuf, PersistedState) {
    let state_file = directory.join("state.json");
    let loaded = match std::fs::metadata(&state_file) {
        Ok(metadata) if metadata.len() > 4 * 1024 * 1024 => Err(AppError::new(
            "STATE",
            "Stored preferences exceed 4 MiB and were not loaded.",
        )),
        Ok(_) => std::fs::read(&state_file)
            .map_err(AppError::io)
            .and_then(|bytes| {
                serde_json::from_slice::<PersistedState>(&bytes).map_err(AppError::io)
            }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(PersistedState::default()),
        Err(error) => Err(AppError::io(error)),
    };
    let (persisted, config_failed) = match loaded.and_then(crate::settings::migrate) {
        Ok(state) => (state, false),
        Err(error) => {
            warnings.push(format!("Preferences were not loaded: {error}. The original state file has not been overwritten."));
            (
                crate::settings::migrate(PersistedState::default()).expect("built-in settings"),
                true,
            )
        }
    };
    if config_failed && state_file.is_file() {
        let backup = directory.join(format!(
            "state-unreadable-{}.json",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
        ));
        match std::fs::copy(&state_file, &backup) {
            Ok(_) => warnings.push(format!(
                "Unreadable preferences were preserved at {} before creating a new state.",
                display_path(&backup)
            )),
            Err(error) => warnings.push(format!(
                "Could not preserve unreadable preferences: {error}. Back up {} before saving.",
                display_path(&state_file)
            )),
        }
    }
    (state_file, persisted)
}

impl AppState {
    pub fn persist(&self) -> Result<()> {
        let _write = self.persistence_lock.lock().unwrap();
        let state = self.persisted.lock().unwrap().clone();
        let bytes = serde_json::to_vec_pretty(&state).map_err(AppError::io)?;
        self.state_file
            .parent()
            .ok_or_else(|| AppError::new("STATE", "Invalid application state directory."))?;
        crate::settings::write_native_json(&self.state_file, &bytes)
    }

    pub fn save(&self, mut next: PersistedState) -> Result<()> {
        next = crate::settings::migrate(next)?;
        let git_path = next
            .settings
            .get("gitPath")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if let Err(error) = self.git.set_git_path(git_path) {
            if !git_path.is_empty() {
                return Err(error);
            }
            let mut warnings = self.warnings.lock().unwrap();
            if !warnings
                .iter()
                .any(|warning| warning.contains("Git is not installed"))
            {
                warnings.push("Git is not installed or discoverable. Preferences can be saved; install Git before opening repositories.".into());
            }
        }
        let previous = {
            let mut persisted = self.persisted.lock().unwrap();
            next.trusted = persisted.trusted.clone();
            let previous = persisted.clone();
            *persisted = next;
            previous
        };
        if let Err(error) = self.persist() {
            let mut persisted = self.persisted.lock().unwrap();
            let trusted = persisted.trusted.clone();
            *persisted = previous;
            persisted.trusted = trusted;
            return Err(error);
        }
        Ok(())
    }
}

pub(super) fn test_home(directory: &Path, warnings: &mut Vec<String>) -> Option<PathBuf> {
    let manifest_path = directory.join("test-manifest.json");
    if !manifest_path.is_file() {
        return None;
    }
    let result = (|| -> Result<PathBuf> {
        let metadata = std::fs::metadata(&manifest_path).map_err(AppError::io)?;
        if metadata.len() > 64 * 1024 {
            return Err(AppError::new("PROFILE", "Test manifest exceeds 64 KiB."));
        }
        let value: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&manifest_path).map_err(AppError::io)?)
                .map_err(AppError::io)?;
        if value.get("schemaVersion").and_then(|v| v.as_u64()) != Some(1) {
            return Err(AppError::new("PROFILE", "Unsupported test manifest."));
        }
        let profile = std::fs::canonicalize(directory).map_err(AppError::io)?;
        let run = profile
            .parent()
            .ok_or_else(|| AppError::new("PROFILE", "Invalid test run directory."))?;
        let advertised = value
            .get("profileDirectory")
            .and_then(|v| v.as_str())
            .ok_or_else(|| AppError::new("PROFILE", "Missing profile directory."))?;
        if std::fs::canonicalize(advertised).map_err(AppError::io)? != profile {
            return Err(AppError::new(
                "PROFILE",
                "Test manifest profile does not match this application profile.",
            ));
        }
        let home = value
            .get("git")
            .and_then(|v| v.get("homeDirectory"))
            .and_then(|v| v.as_str())
            .ok_or_else(|| AppError::new("PROFILE", "Missing isolated Git home."))?;
        let home = std::fs::canonicalize(home).map_err(AppError::io)?;
        if !home.starts_with(run) {
            return Err(AppError::new(
                "PROFILE",
                "Test Git home must be inside its run directory.",
            ));
        }
        for key in [
            "xdgConfigDirectory",
            "globalConfig",
            "systemConfig",
            "templateDirectory",
            "hooksDirectory",
        ] {
            let path = value
                .get("git")
                .and_then(|v| v.get(key))
                .and_then(|v| v.as_str())
                .ok_or_else(|| AppError::new("PROFILE", format!("Missing isolated Git {key}.")))?;
            if !std::fs::canonicalize(path)
                .map_err(AppError::io)?
                .starts_with(run)
            {
                return Err(AppError::new(
                    "PROFILE",
                    "Test environment path escapes its run directory.",
                ));
            }
        }
        Ok(PathBuf::from(display_path(&home)))
    })();
    match result {
        Ok(home) => Some(home),
        Err(error) => {
            warnings.push(error.to_string());
            None
        }
    }
}
