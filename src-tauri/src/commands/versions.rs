//! Earlier versions of a file: the list beside a file, saving one out,
//! restoring one, and the silo's age limit. Core does the work
//! (`silentsilo_app::versions`); this layer guards and names things.

use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use crate::state::AppState;

/// One version as the window shows it.
#[derive(Debug, Clone, serde::Serialize)]
pub struct FileVersionView {
    pub blob_id: String,
    /// When it was written, by the writing device's clock, in seconds.
    pub at: i64,
    /// The device that wrote it, by the name the device list shows.
    pub device: Option<String>,
    pub is_this_device: bool,
    pub size_bytes: i64,
    pub current: bool,
    /// Its bytes are on this computer or on a copy it can reach.
    pub available: bool,
}

fn parse(id: &str) -> Result<Uuid, String> {
    Uuid::parse_str(id).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn file_versions(
    app: AppHandle,
    file_id: String,
) -> Result<Vec<FileVersionView>, String> {
    let file_id = parse(&file_id)?;
    let silo = crate::state::unlocked_silo(&app)?;
    let state = app.state::<AppState>();
    let versions = silentsilo_app::versions::list_versions(&state.core, &silo, file_id)?;
    let devices = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        let session = sessions
            .get(&silo.id)
            .ok_or_else(|| silentsilo_core::CoreError::VaultLocked.to_string())?;
        silentsilo_vfs::Vfs::new(session)
            .list_devices()
            .unwrap_or_default()
    };
    let host = crate::commands::sync::DesktopHost { app: &app };
    let available = silentsilo_app::versions::available_versions(&host, &silo, &versions).await;
    let mut out = Vec::with_capacity(versions.len());
    for version in versions {
        let device = devices.iter().find(|d| d.id == version.device_id);
        out.push(FileVersionView {
            blob_id: version.blob_id.to_string(),
            at: version.at,
            device: device.and_then(|d| d.label.clone().or_else(|| d.system_name.clone())),
            is_this_device: device.is_some_and(|d| d.is_this_device),
            size_bytes: version.size_bytes,
            current: version.current,
            available: available.contains(&version.blob_id),
        });
    }
    Ok(out)
}

/// Saves one version of a file to `dest_path`, as an export does.
#[tauri::command]
pub async fn file_version_save(
    app: AppHandle,
    file_id: String,
    blob_id: String,
    dest_path: String,
) -> Result<(), String> {
    let (file_id, blob_id) = (parse(&file_id)?, parse(&blob_id)?);
    crate::commands::vault::require_way_in(&app)?;
    let silo = crate::state::unlocked_silo(&app)?;
    let dest = std::path::PathBuf::from(&dest_path);
    let state = app.state::<AppState>();
    let name = file_name(&app, silo.id, file_id)?;
    crate::audit::record_in(
        &app,
        silo.id,
        crate::audit::event(crate::audit::codes::FILE_SAVED_OUTSIDE).on(file_id.to_string(), name),
    )?;
    let host = crate::commands::sync::DesktopHost { app: &app };
    silentsilo_app::versions::save_version_to(&state.core, &host, &silo, file_id, blob_id, &dest)
        .await?;
    // As an exported file is: whoever could write to the silo chose it.
    silentsilo_shell::mark_from_elsewhere(&dest);
    Ok(())
}

fn file_name(app: &AppHandle, silo: Uuid, file_id: Uuid) -> Result<String, String> {
    let state = app.state::<AppState>();
    let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = sessions
        .get(&silo)
        .ok_or_else(|| silentsilo_core::CoreError::VaultLocked.to_string())?;
    Ok(silentsilo_vfs::Vfs::new(session)
        .get_file(file_id)
        .map_err(|e| e.to_string())?
        .name)
}

/// Makes an earlier version the file's content again. Logged first, like
/// every change inside the silo.
#[tauri::command]
pub async fn file_version_restore(
    app: AppHandle,
    file_id: String,
    blob_id: String,
) -> Result<(), String> {
    let (file_id, blob_id) = (parse(&file_id)?, parse(&blob_id)?);
    let silo = crate::state::unlocked_silo(&app)?;
    let name = file_name(&app, silo.id, file_id)?;
    crate::audit::record_in(
        &app,
        silo.id,
        crate::audit::event(crate::audit::codes::FILE_VERSION_RESTORED)
            .on(file_id.to_string(), name),
    )?;
    let state = app.state::<AppState>();
    let host = crate::commands::sync::DesktopHost { app: &app };
    silentsilo_app::versions::restore_version(&state.core, &host, &silo, file_id, blob_id).await?;
    let _ = app.emit("vault-changed", ());
    Ok(())
}

/// The silo's age limit for earlier versions and what they take per copy.
#[derive(Debug, Clone, serde::Serialize)]
pub struct VersionsSettings {
    /// Days; `None` keeps them for good.
    pub max_age_days: Option<u32>,
    pub kept: usize,
    /// Bytes per copy, from each copy's last daily check: the copy's label
    /// and its total.
    pub bytes_per_copy: Vec<(String, u64)>,
}

#[tauri::command]
pub async fn versions_settings(app: AppHandle) -> Result<VersionsSettings, String> {
    let silo = crate::state::unlocked_silo(&app)?;
    let state = app.state::<AppState>();
    let max_age_days = silentsilo_app::versions::policy_max_age_days(&state.core, &silo)?;
    let kept = silentsilo_app::versions::policy_keep(&state.core, &silo)?;
    let held = silentsilo_app::versions::bytes_held(&state.core, &silo)?;
    let targets = silentsilo_vault::load_targets(silo.id);
    let bytes_per_copy = held
        .into_iter()
        .filter_map(|(id, bytes)| {
            targets
                .iter()
                .find(|t| t.config.target_id() == id)
                // A destination named by nobody (the first one, one joined
                // from) is called what it points at.
                .map(|t| {
                    let name = if t.label.is_empty() {
                        t.config
                            .open()
                            .map(|store| store.describe())
                            .unwrap_or_default()
                    } else {
                        t.label.clone()
                    };
                    (name, bytes)
                })
        })
        .collect();
    Ok(VersionsSettings {
        max_age_days,
        kept,
        bytes_per_copy,
    })
}

#[tauri::command]
pub async fn versions_set_max_age(app: AppHandle, max_age_days: Option<u32>) -> Result<(), String> {
    let silo = crate::state::unlocked_silo(&app)?;
    if max_age_days == Some(0) {
        return Err("an age limit is at least one day".into());
    }
    crate::audit::record_in(
        &app,
        silo.id,
        crate::audit::event(crate::audit::codes::VERSIONS_POLICY_CHANGED)
            .with("days", max_age_days.unwrap_or(0)),
    )?;
    let state = app.state::<AppState>();
    silentsilo_app::versions::set_policy_max_age_days(&state.core, &silo, max_age_days)
}

#[tauri::command]
pub async fn versions_set_kept(app: AppHandle, kept: usize) -> Result<(), String> {
    let silo = crate::state::unlocked_silo(&app)?;
    if !silentsilo_vfs::versions::VERSIONS_KEPT_CHOICES.contains(&kept) {
        return Err(format!(
            "keep one of {:?} versions",
            silentsilo_vfs::versions::VERSIONS_KEPT_CHOICES
        ));
    }
    crate::audit::record_in(
        &app,
        silo.id,
        crate::audit::event(crate::audit::codes::VERSIONS_POLICY_CHANGED).with("kept", kept),
    )?;
    let state = app.state::<AppState>();
    silentsilo_app::versions::set_policy_keep(&state.core, &silo, kept)
}
