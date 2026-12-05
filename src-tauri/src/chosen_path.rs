//! Paths the person chose in a save dialog the app opened itself. A command
//! that writes a file where the window says takes one of these first, once:
//! a script in the window could otherwise write anything anywhere, a startup
//! folder included, and on a new silo with no key nothing is asked first.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use crate::state::AppState;

/// How long a chosen path waits for the write it was chosen for: long
/// enough for a password to be typed and a large file to come down first.
const CHOSEN_FOR: Duration = Duration::from_secs(15 * 60);

#[derive(Default)]
pub struct ChosenPaths(Mutex<Vec<(String, Instant)>>);

impl ChosenPaths {
    fn remember_at(&self, path: String, at: Instant) {
        let mut held = crate::state::lock_recovering(&self.0);
        held.retain(|(_, when)| when.elapsed() < CHOSEN_FOR);
        held.push((path, at));
    }

    pub fn remember(&self, path: String) {
        self.remember_at(path, Instant::now());
    }

    /// The path, if it was chosen in the last [`CHOSEN_FOR`]; used up.
    pub fn take(&self, path: &str) -> Result<PathBuf, String> {
        let mut held = crate::state::lock_recovering(&self.0);
        held.retain(|(_, when)| when.elapsed() < CHOSEN_FOR);
        match held.iter().position(|(chosen, _)| chosen == path) {
            Some(at) => {
                held.remove(at);
                Ok(PathBuf::from(path))
            }
            None => Err(crate::err::coded!(
                "err.save_path_not_chosen",
                "Choose where to save the file again."
            )
            .into()),
        }
    }

    /// Whether a path is waiting for its write.
    pub fn any(&self) -> bool {
        crate::state::lock_recovering(&self.0)
            .iter()
            .any(|(_, when)| when.elapsed() < CHOSEN_FOR)
    }

    /// Forgotten when the silo locks or another one is focused.
    pub fn forget(&self) {
        crate::state::lock_recovering(&self.0).clear();
    }
}

/// Takes a path the person chose in [`pick_save_path`].
pub fn take(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    app.state::<AppState>().chosen_paths.take(path)
}

#[derive(serde::Deserialize)]
pub struct SaveFilter {
    name: String,
    extensions: Vec<String>,
}

#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SaveOptions {
    title: Option<String>,
    default_path: Option<String>,
    #[serde(default)]
    filters: Vec<SaveFilter>,
}

/// The save dialog, opened here so the path it returns is one the person
/// chose. `None` when they cancel, which also drops an export's key check:
/// it was asked for this file.
#[tauri::command]
pub async fn pick_save_path(
    app: AppHandle,
    window: tauri::Window,
    options: Option<SaveOptions>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let options = options.unwrap_or_default();
    #[allow(unused_mut)]
    let mut dialog = app.dialog().file();
    #[cfg(desktop)]
    {
        dialog = dialog.set_parent(&window);
    }
    #[cfg(not(desktop))]
    let _ = window;
    if let Some(title) = options.title {
        dialog = dialog.set_title(title);
    }
    if let Some(default) = options.default_path {
        let default = PathBuf::from(default);
        if default.is_dir() {
            dialog = dialog.set_directory(default);
        } else {
            if let Some(parent) = default.parent().filter(|p| !p.as_os_str().is_empty()) {
                dialog = dialog.set_directory(parent);
            }
            if let Some(name) = default.file_name() {
                dialog = dialog.set_file_name(name.to_string_lossy());
            }
        }
    }
    for filter in &options.filters {
        let extensions: Vec<&str> = filter.extensions.iter().map(String::as_str).collect();
        dialog = dialog.add_filter(&filter.name, &extensions);
    }

    let chosen = answer_for_test()
        .map(Some)
        .unwrap_or_else(|| dialog.blocking_save_file().and_then(|p| p.into_path().ok()));
    let state = app.state::<AppState>();
    let Some(path) = chosen else {
        *crate::state::lock_recovering(&state.export_confirmed) = None;
        return Ok(None);
    };
    let path = path.to_string_lossy().into_owned();
    state.chosen_paths.remember(path.clone());
    Ok(Some(path))
}

/// An e2e build answers the dialog from `SILENTSILO_E2E_SAVE_AS`, since a
/// runner cannot press a native one. Other builds always open it.
fn answer_for_test() -> Option<PathBuf> {
    #[cfg(feature = "e2e")]
    return std::env::var_os("SILENTSILO_E2E_SAVE_AS")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from);
    #[cfg(not(feature = "e2e"))]
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chosen_path_is_taken_once() {
        let chosen = ChosenPaths::default();
        chosen.remember("C:/out/a.csv".into());
        assert!(chosen.any());
        assert_eq!(
            chosen.take("C:/out/a.csv").unwrap(),
            PathBuf::from("C:/out/a.csv")
        );
        assert!(chosen.take("C:/out/a.csv").is_err(), "used up");
        assert!(!chosen.any());
    }

    #[test]
    fn a_path_the_window_made_up_is_refused() {
        let chosen = ChosenPaths::default();
        chosen.remember("C:/out/a.csv".into());
        assert!(chosen.take("C:/Users/me/Startup/run.bat").is_err());
        assert!(chosen.take("C:/out/A.csv").is_err(), "exactly as returned");
        assert!(
            chosen.take("C:/out/a.csv").is_ok(),
            "the chosen one is still there"
        );
    }

    #[test]
    fn a_path_chosen_long_ago_is_refused() {
        let chosen = ChosenPaths::default();
        let Some(long_ago) = Instant::now().checked_sub(CHOSEN_FOR + Duration::from_secs(1)) else {
            return; // A clock this young cannot go back that far.
        };
        chosen.remember_at("C:/out/a.csv".into(), long_ago);
        assert!(!chosen.any());
        assert!(chosen.take("C:/out/a.csv").is_err());
    }

    #[test]
    fn a_lock_forgets_every_chosen_path() {
        let chosen = ChosenPaths::default();
        chosen.remember("C:/out/a.csv".into());
        chosen.forget();
        assert!(chosen.take("C:/out/a.csv").is_err());
    }
}
