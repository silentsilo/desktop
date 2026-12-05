//! Creating, listing, opening and forgetting silos.
//!
//! A silo is a folder the user chose the location of, holding everything
//! that silo needs: the encrypted index, the blobs, the key envelopes, the
//! credentials. The app keeps only an index of where they are, so a silo can
//! sit on an external drive or a synced folder and still be the same silo.

use std::path::PathBuf;

use silentsilo_vault::{
    LocalVaultAuth, SiloEntry, VaultPaths, VaultSession, available_path, clear_credentials,
    clear_s3_config, load_registry, save_registry,
};
use silentsilo_vfs::Vfs;
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

use crate::state::{AppState, active_silo, app_data_dir, default_silo_parent, mark_silo_opened};

/// A silo as the picker needs to see it.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SiloView {
    pub id: String,
    pub name: String,
    pub path: String,
    pub last_opened: i64,
    /// False when the folder isn't reachable, an external drive that isn't
    /// plugged in, or one the user moved. Shown as unavailable rather than
    /// offered as a silo that fails to open for invisible reasons.
    pub present: bool,
    /// Whether this silo is unlocked right now, so the picker can show
    /// which ones open without a security key.
    #[serde(default)]
    pub unlocked: bool,
}

impl From<&SiloEntry> for SiloView {
    fn from(entry: &SiloEntry) -> Self {
        Self {
            id: entry.id.to_string(),
            name: entry.name.clone(),
            path: entry.path.to_string_lossy().to_string(),
            last_opened: entry.last_opened,
            present: entry.is_present(),
            // Whether a silo is open is state, not registry data, so the
            // conversion cannot know it, callers that care fill it in.
            unlocked: false,
        }
    }
}

/// What adding a folder back needs from this machine.
///
/// The condition this replaces asked whether a `credentials.json` sat in the
/// folder, which is close to the opposite of the right question: credentials
/// live in the OS keyring and that file is deleted the moment the keyring
/// accepts them, so the folders it rejected were the ones in good order.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum AddPlan {
    /// This machine already has what it needs.
    Ready,
    /// Openable with a security key or the unlock password, so a fresh
    /// device secret restores access: the unlock path takes one and ignores
    /// it, unwrapping the DEK with the key or the password instead.
    MintSecret,
    /// No key enrolled, no password and no secret: the secret *was* the only
    /// way in, and a new one unwraps nothing. Only the backup storage has
    /// this silo now.
    Refuse,
}

impl AddPlan {
    /// `opens_without_secret`: a key is enrolled or the silo has a password.
    pub(crate) fn decide(has_credentials: bool, opens_without_secret: bool) -> Self {
        match (has_credentials, opens_without_secret) {
            (true, _) => Self::Ready,
            (false, true) => Self::MintSecret,
            (false, false) => Self::Refuse,
        }
    }
}

/// Every silo this machine knows about, most recently used first.
#[tauri::command(async)]
pub fn silo_list(app: AppHandle, state: State<'_, AppState>) -> Result<Vec<SiloView>, String> {
    let registry = load_registry(&app_data_dir(&app)?);
    let open = state.open_silo_ids();
    let mut silos: Vec<SiloView> = registry
        .silos
        .iter()
        .map(|entry| SiloView {
            unlocked: open.contains(&entry.id),
            ..SiloView::from(entry)
        })
        .collect();
    silos.sort_by_key(|s| std::cmp::Reverse(s.last_opened));
    Ok(silos)
}

/// The consumer sync service a location belongs to, if any. Advisory: a
/// silo in a synced folder is a fine single-computer backup, since
/// everything there is ciphertext, but not a second computer's copy, since
/// two machines rewriting one snapshot file produce a conflict copy rather
/// than a merge. That is what the operation log in a bucket is for.
#[tauri::command(async)]
pub fn silo_sync_provider_at(path: String) -> Option<String> {
    silentsilo_vault::detect_sync_provider(&PathBuf::from(path)).map(str::to_string)
}

/// Where a new silo would go unless the user says otherwise.
#[tauri::command(async)]
pub fn silo_default_location(app: AppHandle, name: String) -> Result<String, String> {
    Ok(available_path(&default_silo_parent(&app), &name)
        .to_string_lossy()
        .to_string())
}

/// Turns a bare access-denied into something the user can act on.
///
/// Deliberately does not name one culprit. Security software denies a
/// specific application, often without a notification of its own; folder
/// protection denies a specific directory; and an account may simply not
/// own the place it was pointed at. Asserting the wrong one of those sends
/// someone to check a setting that was never involved.
fn explain_denied_write(err: &str, path: &std::path::Path) -> String {
    let lower = err.to_lowercase();
    let denied = lower.contains("os error 5")
        || lower.contains("access is denied")
        || lower.contains("permission denied")
        || lower.contains("operation not permitted");
    if !denied {
        return err.to_string();
    }
    // Worded per platform: ransomware protection is a Windows thing, and
    // naming Windows on a Mac tells the user the app does not know where it is.
    const DENIED: &str = if cfg!(windows) {
        concat!(
            "Windows refused SilentSilo permission to write in {path}. This is usually ",
            "security software or ransomware protection blocking the app, sometimes ",
            "without a notification. Allow SilentSilo in your security software, or ",
            "choose a different folder."
        )
    } else if cfg!(target_os = "macos") {
        concat!(
            "macOS refused SilentSilo permission to write in {path}. Allow SilentSilo ",
            "under System Settings, Privacy & Security, Files and Folders, or choose a ",
            "different folder."
        )
    } else {
        concat!(
            "SilentSilo is not allowed to write in {path}. Check who owns that folder ",
            "and its permissions, or choose a different folder."
        )
    };
    DENIED.replace("{path}", &path.display().to_string())
}

/// Everything creating a silo decides before it writes anything: whether
/// the name is usable, and where the folder goes.
///
/// Separated from the writing half so the rules can be checked without a
/// running app. A creation that fails half way leaves a folder behind, so
/// every answer that can be known in advance is settled first.
fn plan_new_silo(
    name: &str,
    location: Option<&str>,
    registry: &silentsilo_vault::SiloRegistry,
    default_parent: &std::path::Path,
) -> Result<PathBuf, String> {
    if name.is_empty() {
        return Err(crate::err::coded!("err.silo_name_needed", "Give the silo a name.").into());
    }
    if registry.name_taken(name, None) {
        return Err(crate::err::coded_with(
            "err.silo_name_taken",
            format!("You already have a silo called “{name}”."),
            &[("name", &name)],
        ));
    }

    let path = match location {
        Some(chosen) => PathBuf::from(chosen),
        None => available_path(default_parent, name),
    };
    refuse_unusable_folder(&path, location.is_some())?;
    Ok(path)
}

/// The rule every new silo folder answers to, made here or joined.
fn refuse_unusable_folder(path: &std::path::Path, chosen: bool) -> Result<(), String> {
    // A folder that already holds a silo is never written into:
    // provisioning would refuse anyway, and by then the marker and the
    // credentials would already have been replaced.
    if VaultPaths::new(path.to_path_buf()).exists() {
        return Err(format!(
            "{} already holds a silo. Pick an empty folder.",
            path.display()
        ));
    }
    // A folder that holds anything else is refused too. The silo would share
    // it, and removing the silo with its files later would take everything
    // else in there with it.
    if chosen && std::fs::read_dir(path).is_ok_and(|mut entries| entries.next().is_some()) {
        return Err(format!(
            "{} is not empty. Pick an empty folder.",
            path.display()
        ));
    }
    Ok(())
}

/// What SilentSilo writes at the top of a silo folder. Removing a silo with
/// its files removes these and nothing else: a silo made before empty
/// folders were required may share its folder with the user's own files.
fn is_silo_entry(name: &str) -> bool {
    matches!(name, "blobs" | "keys" | "silo.json" | "vault.salt")
        || name.starts_with("vault.db.enc")
        || name.starts_with("master.dek.enc")
        || name.starts_with("content.kek.enc")
}

/// Deletes a silo's own files from `root`, then `root` itself if that left
/// it empty.
fn remove_silo_files(root: &std::path::Path) -> std::io::Result<()> {
    remove_silo_entries(root)?;
    if std::fs::read_dir(root)?.next().is_none() {
        std::fs::remove_dir(root)?;
    }
    Ok(())
}

fn remove_silo_entries(root: &std::path::Path) -> std::io::Result<()> {
    for entry in std::fs::read_dir(root)? {
        let entry = entry?;
        if !is_silo_entry(&entry.file_name().to_string_lossy()) {
            continue;
        }
        if entry.file_type()?.is_dir() {
            std::fs::remove_dir_all(entry.path())?;
        } else {
            std::fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

/// Undoes a join that stopped part way, so trying again starts clean
/// instead of being refused over a half-made silo.
///
/// Armed from the moment the folder is registered. Each step it undoes is
/// marked as it happens, so a failure early on never clears secrets this
/// join did not write. Call [`JoinCleanup::done`] once the silo is whole.
pub(crate) struct JoinCleanup {
    app: AppHandle,
    entry: SiloEntry,
    /// Whether the join made the folder, rather than being given an empty one.
    made_folder: bool,
    credentials: bool,
    storage: bool,
    armed: bool,
}

impl JoinCleanup {
    pub(crate) fn new(app: &AppHandle, joined: &JoinedFolder) -> Self {
        Self {
            app: app.clone(),
            entry: joined.entry.clone(),
            made_folder: joined.made_folder,
            credentials: false,
            storage: false,
            armed: true,
        }
    }

    pub(crate) fn wrote_credentials(&mut self) {
        self.credentials = true;
    }

    pub(crate) fn wrote_storage(&mut self) {
        self.storage = true;
    }

    pub(crate) fn done(mut self) {
        self.armed = false;
    }
}

impl Drop for JoinCleanup {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let id = self.entry.id;
        if let Ok(app_data) = app_data_dir(&self.app) {
            let mut registry = load_registry(&app_data);
            if registry.get(id).is_some() {
                registry.remove(id);
                let _ = save_registry(&app_data, &registry);
            }
        }
        if let Ok(mut active) = self.app.state::<AppState>().active_silo.lock()
            && active.as_ref().is_some_and(|s| s.id == id)
        {
            *active = None;
        }
        if self.credentials {
            clear_credentials(id);
        }
        if self.storage {
            clear_s3_config(id);
        }
        silentsilo_vault::wipe_machine_state(&self.entry.path);
        let removed = if self.made_folder {
            remove_silo_files(&self.entry.path)
        } else {
            remove_silo_entries(&self.entry.path)
        };
        if let Err(e) = removed {
            crate::diagnostics::warn("join", format_args!("a failed join left files: {e}"));
        }
    }
}

/// Creates a silo and makes it the open one.
///
/// The vault id and the bootstrap secret are generated here (there is no
/// server to issue them), and a security key still has to be enrolled
/// before the silo can be locked and reopened.
#[tauri::command]
pub async fn silo_create(
    app: AppHandle,
    name: String,
    location: Option<String>,
) -> Result<SiloView, String> {
    // Provisioning is disk work end to end, and the shell-queue drain at the
    // bottom can be an import of whole files: blocking pool, not an async
    // worker.
    crate::commands::fido::run_blocking(move || silo_create_impl(&app, name, location)).await
}

fn silo_create_impl(
    app: &AppHandle,
    name: String,
    location: Option<String>,
) -> Result<SiloView, String> {
    let app = app.clone();
    let state = app.state::<AppState>();
    let name = name.trim().to_string();

    let app_data = app_data_dir(&app)?;
    let mut registry = load_registry(&app_data);
    let path = plan_new_silo(
        &name,
        location.as_deref(),
        &registry,
        &default_silo_parent(&app),
    )?;

    let vault_id = Uuid::new_v4();
    // 32 bytes of OS randomness: this feeds key derivation, so it needs full
    // entropy rather than being a readable identifier.
    let device_secret = {
        use rand::RngCore;
        let mut bytes = [0u8; 32];
        rand::rng().fill_bytes(&mut bytes);
        hex::encode(bytes)
    };

    std::fs::create_dir_all(&path).map_err(|e| explain_denied_write(&e.to_string(), &path))?;
    silentsilo_vault::write_marker(&path, vault_id)
        .map_err(|e| explain_denied_write(&e.to_string(), &path))?;
    silentsilo_vault::save_credentials(&LocalVaultAuth {
        vault_id,
        device_secret: device_secret.clone(),
    })
    .map_err(|e| explain_denied_write(&e.to_string(), &path))?;

    let _opening = crate::state::opening(&app, &path);
    let session = VaultSession::provision(path.clone(), vault_id, &device_secret)
        .map_err(|e| explain_denied_write(&e.to_string(), &path))?;
    let vfs = Vfs::new(&session);
    vfs.ensure_initialized().map_err(|e| e.to_string())?;
    // `provision` snapshots before any schema exists, so without this the
    // next open would decrypt that empty snapshot back over the initialised
    // database and the silo would read as "not found".
    session
        .backup_locally()
        .map_err(|e| explain_denied_write(&e.to_string(), &path))?;

    let entry = SiloEntry {
        id: vault_id,
        name,
        path,
        last_opened: 0,
        auto_lock_minutes: None,
    };
    registry.upsert(entry.clone());
    registry.active = Some(entry.id);
    save_registry(&app_data, &registry)
        .map_err(|e| explain_denied_write(&e.to_string(), &app_data))?;
    mark_silo_opened(&app, &entry)?;

    *state.active_silo.lock().map_err(|e| e.to_string())? = Some(entry.clone());
    crate::state::open_focused_session(&app, session)?;
    // Anything the Explorer verbs queued while no silo was open lands here,
    // rather than being dropped because there was nowhere to put it. What
    // fails goes back in the queue and is reported (`shell-upload-failed`).
    let _ = crate::commands::vault::process_shell_upload_queue(&app);
    Ok(SiloView::from(&entry))
}

/// Points the app at a silo. It still has to be unlocked afterwards.
#[tauri::command]
pub async fn silo_open(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<SiloView, String> {
    let id = Uuid::parse_str(&id).map_err(|e| e.to_string())?;
    let registry = load_registry(&app_data_dir(&app)?);
    let entry = registry.get(id).cloned().ok_or_else(|| {
        crate::err::coded!("err.silo_gone", "That silo is no longer in the list.").to_string()
    })?;

    if !entry.is_present() {
        return Err(format!(
            "Nothing at {}. If it is on a removable drive, plug it in first.",
            entry.path.display()
        ));
    }

    // Whatever was open stays open. Pointing at a silo is not the same act
    // as unlocking it: if this one is already unlocked, focusing it is all
    // that happens and the user is not asked for a key they have already
    // presented.
    mark_silo_opened(&app, &entry)?;
    *state.active_silo.lock().map_err(|e| e.to_string())? = Some(entry.clone());
    state.bump_epoch();
    crate::state::touch_if_open(&state, entry.id);
    Ok(SiloView::from(&entry))
}

/// Which silos are unlocked right now.
///
/// The switcher needs this to know which ones it can move to without asking
/// for a key, and the Explorer verbs need it to know whether to ask where
/// something should go.
#[tauri::command(async)]
pub fn silo_open_list(app: AppHandle, state: State<'_, AppState>) -> Result<Vec<SiloView>, String> {
    let registry = load_registry(&app_data_dir(&app)?);
    let mut open: Vec<SiloView> = state
        .open_silo_ids()
        .into_iter()
        .filter_map(|id| {
            registry.get(id).map(|entry| SiloView {
                unlocked: true,
                ..SiloView::from(entry)
            })
        })
        .collect();
    open.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(open)
}

/// How long each open silo has gone unused, against its own timeout.
///
/// The frontend runs the clock, it is the side that knows about pointers
/// and keystrokes, but the elapsed time is measured here, where the work
/// actually happens, so a silo being driven by the Explorer verbs while the
/// window sits untouched still counts as in use.
#[derive(serde::Serialize)]
pub struct SiloIdleView {
    pub id: String,
    pub idle_seconds: u64,
    /// The silo's own setting, or `None` to follow the app-wide default.
    pub auto_lock_minutes: Option<u32>,
}

#[tauri::command(async)]
pub fn silo_idle_status(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<SiloIdleView>, String> {
    let registry = load_registry(&app_data_dir(&app)?);
    Ok(crate::state::idle_seconds(&state)
        .into_iter()
        .map(|(id, idle_seconds)| SiloIdleView {
            id: id.to_string(),
            idle_seconds,
            auto_lock_minutes: registry.get(id).and_then(|e| e.auto_lock_minutes),
        })
        .collect())
}

/// Marks the focused silo as being used right now. Commands cover real
/// work but not reading: someone scrolling a folder for ten minutes issues
/// none and would be locked out mid-read. Only the silo on screen counts;
/// the others go on counting down.
#[tauri::command(async)]
pub fn silo_touch(state: State<'_, AppState>) -> Result<(), String> {
    crate::state::touch_if_open(&state, crate::state::focused_id(&state)?);
    Ok(())
}

/// A system notification. It names a silo at most, never anything in it.
pub fn notify(app: &AppHandle, title: &str, text: &str) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title(title)
        .body(text)
        .show()
        .map_err(|e| e.to_string())
}

/// Sets how long a silo may sit unused before it locks itself.
#[tauri::command(async)]
pub fn silo_set_auto_lock(app: AppHandle, id: String, minutes: Option<u32>) -> Result<(), String> {
    let id = Uuid::parse_str(&id).map_err(|e| e.to_string())?;
    let app_data = app_data_dir(&app)?;
    let mut registry = load_registry(&app_data);
    let mut entry = registry.get(id).cloned().ok_or_else(|| {
        crate::err::coded!("err.silo_gone", "That silo is no longer in the list.").to_string()
    })?;
    entry.auto_lock_minutes = minutes
        .filter(|m| *m > 0)
        .map(crate::state::auto_lock_minutes);
    registry.upsert(entry);
    save_registry(&app_data, &registry).map_err(|e| e.to_string())
}

/// The app-wide auto-lock the window holds, for the idle backstop.
#[tauri::command(async)]
pub fn app_set_auto_lock_default(state: State<'_, AppState>, minutes: u32) {
    state.auto_lock_default_minutes.store(
        crate::state::auto_lock_minutes(minutes),
        std::sync::atomic::Ordering::Relaxed,
    );
}

/// Steps back to the picker without locking anything.
///
/// The counterpart to keeping silos open: leaving the one on screen is not
/// a decision to lock it, or switching between two silos would cost a key
/// tap in each direction. Locking is what the Lock button and each silo's
/// own timeout are for.
#[tauri::command(async)]
pub fn silo_blur(state: State<'_, AppState>) -> Result<(), String> {
    *state.active_silo.lock().map_err(|e| e.to_string())? = None;
    state.bump_epoch();
    Ok(())
}

#[tauri::command(async)]
pub fn silo_rename(app: AppHandle, id: String, name: String) -> Result<(), String> {
    let id = Uuid::parse_str(&id).map_err(|e| e.to_string())?;
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err(crate::err::coded!("err.silo_name_needed", "Give the silo a name.").into());
    }

    let app_data = app_data_dir(&app)?;
    let mut registry = load_registry(&app_data);
    if registry.name_taken(&name, Some(id)) {
        return Err(crate::err::coded_with(
            "err.silo_name_taken",
            format!("You already have a silo called “{name}”."),
            &[("name", &name)],
        ));
    }
    let mut entry = registry.get(id).cloned().ok_or_else(|| {
        crate::err::coded!("err.silo_gone", "That silo is no longer in the list.").to_string()
    })?;
    // The folder keeps its original name. Renaming it would break the path
    // every backup and shortcut already points at, to fix nothing.
    entry.name = name;
    registry.upsert(entry.clone());
    save_registry(&app_data, &registry).map_err(|e| e.to_string())?;

    if let Ok(mut guard) = app.state::<AppState>().active_silo.lock()
        && guard.as_ref().is_some_and(|s| s.id == id)
    {
        *guard = Some(entry);
    }
    Ok(())
}

/// Removes a silo from the list, and optionally deletes its files.
///
/// Forgetting is the safe default and is reversible, the folder is still
/// there and can be added back. Deleting is neither, which is why it is a
/// separate flag rather than a consequence.
#[tauri::command]
pub async fn silo_forget(app: AppHandle, id: String, delete_files: bool) -> Result<(), String> {
    // Deleting a silo's folder removes every blob it holds, which for a
    // large silo is minutes of filesystem work: blocking pool.
    crate::commands::fido::run_blocking(move || silo_forget_impl(&app, id, delete_files)).await
}

fn silo_forget_impl(app: &AppHandle, id: String, delete_files: bool) -> Result<(), String> {
    let app = app.clone();
    let state = app.state::<AppState>();
    let id = Uuid::parse_str(&id).map_err(|e| e.to_string())?;
    let app_data = app_data_dir(&app)?;
    let mut registry = load_registry(&app_data);
    let entry = registry.get(id).cloned().ok_or_else(|| {
        crate::err::coded!("err.silo_gone", "That silo is no longer in the list.").to_string()
    })?;

    // Deleting the files takes the silo away for good, so it is done only
    // from a silo that is unlocked here, never from the list alone.
    if delete_files && !crate::state::session_is_open(&state, id) {
        return Err(crate::err::coded!(
            "err.unlock_to_delete",
            "Unlock this silo before deleting its files. Removing it from the list works while it is locked."
        )
        .into());
    }

    // Closed first: deleting the files of a silo whose database is open
    // would fail on Windows and corrupt it everywhere else.
    //
    // This silo, whether or not it is the one in focus. Silos stay unlocked
    // when the user steps back to the picker, and the picker is the screen
    // this is reached from, so the common case is precisely a silo that is
    // open and not focused. Skipping it there left a live SQLite connection
    // on the plaintext working copy, which Windows then refused to delete,
    // so a "remove and delete the files" walked away leaving the decrypted
    // index behind and a session still trying to sync a folder that no
    // longer exists.
    state.close_session(id)?;
    crate::commands::cloud::forget_sign_ins_when_all_locked(&app);
    if active_silo(&app).is_ok_and(|s| s.id == id) {
        *state.active_silo.lock().map_err(|e| e.to_string())? = None;
    }

    registry.remove(id);
    save_registry(&app_data, &registry).map_err(|e| e.to_string())?;

    // The working copy goes only with the files. It is ciphered, and while
    // the folder stays it can hold the only record of recent changes: the
    // snapshot above fails quietly on a drive that was pulled, and a copy a
    // crash left unmarked is newer than `vault.db.enc`. Wiping it on a plain
    // "remove from list" lost those changes for good on a silo with no
    // backup. A different silo later in the same folder is not at risk:
    // core only reuses a working copy that belongs to the silo it opens.
    // Plaintext scratch went with `close_session` above either way.
    if delete_files {
        silentsilo_vault::wipe_work_dir(&entry.path);
    }

    // Secrets go only when the files do. Removing a silo from the list while
    // keeping its folder says "not on this list", not "not mine", and
    // taking this machine's way into a folder the user deliberately kept is
    // a surprise in the one direction that costs them something.
    if delete_files {
        clear_credentials(entry.id);
        clear_s3_config(entry.id);
        // The blob bookkeeping describes a silo that is about to stop
        // existing. Kept when the folder is kept, because re-adding the same
        // silo should not have to re-check every blob against the bucket.
        silentsilo_vault::wipe_cache_dir(&entry.path);
    }

    if delete_files && entry.path.exists() {
        remove_silo_files(&entry.path).map_err(|e| {
            format!("Removed from the list, but the files could not be deleted: {e}")
        })?;
    }
    Ok(())
}

/// Whether two paths name the same folder, the way Windows compares them:
/// without regard to case or a trailing separator.
fn same_folder(a: &std::path::Path, b: &std::path::Path) -> bool {
    let norm = |p: &std::path::Path| {
        let s = p.to_string_lossy();
        let s = s.trim_end_matches(['/', '\\']);
        if cfg!(windows) {
            s.to_lowercase()
        } else {
            s.to_string()
        }
    };
    norm(a) == norm(b)
}

/// Adds a silo folder that this machine has forgotten, or that came from
/// somewhere else.
///
/// The credentials travel inside the folder, so a silo copied from another
/// machine or restored from a backup can be picked up as-is.
#[tauri::command(async)]
pub fn silo_add_existing(
    app: AppHandle,
    path: String,
    name: Option<String>,
) -> Result<SiloView, String> {
    let path = PathBuf::from(path);
    if !VaultPaths::new(path.clone()).exists() {
        return Err(crate::err::coded_with(
            "err.not_a_silo",
            format!("{} does not look like a silo.", path.display()),
            &[("path", &path.display())],
        ));
    }

    let app_data = app_data_dir(&app)?;
    let mut registry = load_registry(&app_data);
    if let Some(existing) = registry.silos.iter().find(|s| same_folder(&s.path, &path)) {
        return Ok(SiloView::from(existing));
    }

    // The id comes from the silo itself. Inventing one here would file this
    // machine's secrets under a key that nothing in the folder refers to.
    //
    // This used to demand a `credentials.json` beside it, which rejected the
    // normal case: credentials live in the OS keyring and that file is
    // deleted as soon as the keyring accepts them, so the folders failing
    // the check were the healthy ones.
    let id = silentsilo_vault::read_marker(&path)
        .map_err(|e| format!("Could not identify that silo: {e}"))?
        .vault_id;

    // The list is keyed by silo, so a second folder of the same silo would
    // take the first one's place: its name, its settings and the folder the
    // next unlock opens. A backup copy added this way became the silo in
    // use, and the two drifted apart. A folder that moved is different: the
    // old path is gone, and the entry follows it with everything else kept.
    if let Some(existing) = registry.get(id).cloned() {
        if existing.path.exists() {
            return Err(format!(
                "That folder is the same silo as \u{201c}{}\u{201d}, which is already in the list \
                 at {}. Open that one, or remove it from the list first.",
                existing.name,
                existing.path.display()
            ));
        }
        let moved = SiloEntry { path, ..existing };
        registry.upsert(moved.clone());
        save_registry(&app_data, &registry).map_err(|e| e.to_string())?;
        return Ok(SiloView::from(&moved));
    }

    // This machine may hold no credentials for it, the folder came from
    // another computer, or this one forgot the silo and cleared them.
    let plan = AddPlan::decide(
        silentsilo_vault::load_credentials(id).is_ok(),
        silentsilo_vault::is_fido_enrolled(&path) || silentsilo_app::flows::has_password(&path),
    );
    if plan == AddPlan::Refuse {
        return Err(
            "That silo has no security key or unlock password set up, and this computer no \
             longer has the secret it was opened with. Set it up again from its backup \
             storage instead."
                .into(),
        );
    }
    if plan == AddPlan::MintSecret {
        let device_secret = {
            use rand::RngCore;
            let mut bytes = [0u8; 32];
            rand::rng().fill_bytes(&mut bytes);
            hex::encode(bytes)
        };
        silentsilo_vault::save_credentials(&LocalVaultAuth {
            vault_id: id,
            device_secret,
        })
        .map_err(|e| format!("Could not record this computer's access to that silo: {e}"))?;
    }
    let name = name
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| {
            path.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("Silo")
                .to_string()
        });
    let name = if registry.name_taken(&name, None) {
        format!("{name} (added)")
    } else {
        name
    };

    let entry = SiloEntry {
        id,
        name,
        path,
        last_opened: 0,
        auto_lock_minutes: None,
    };
    registry.upsert(entry.clone());
    save_registry(&app_data, &registry).map_err(|e| e.to_string())?;
    Ok(SiloView::from(&entry))
}

/// A folder a join just set up, and whether the join made it.
pub(crate) struct JoinedFolder {
    pub entry: SiloEntry,
    pub made_folder: bool,
}

/// Registers a silo for a vault that already exists elsewhere.
///
/// Used by both join paths. The id is not ours to choose, it comes from the
/// bucket's manifest, and inventing one here would produce a silo that never
/// recognises anything already in storage.
pub(crate) fn register_joined_silo(
    app: &AppHandle,
    vault_id: Uuid,
    name: &str,
    location: Option<String>,
) -> Result<JoinedFolder, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(crate::err::coded!("err.silo_name_needed", "Give the silo a name.").into());
    }

    let app_data = app_data_dir(app)?;
    let registry = load_registry(&app_data);
    if registry.silos.iter().any(|s| s.id == vault_id) {
        return Err(crate::err::coded!(
            "err.silo_already_here",
            "That silo is already on this computer."
        )
        .into());
    }
    if registry.name_taken(name, None) {
        return Err(crate::err::coded_with(
            "err.silo_name_taken",
            format!("You already have a silo called “{name}”."),
            &[("name", &name)],
        ));
    }

    let chosen = location.is_some();
    let path = match location {
        Some(chosen) => PathBuf::from(chosen),
        None => available_path(&default_silo_parent(app), name),
    };
    // The same rule as creating one: a join into a folder holding other
    // files would share it, and the cleanup of a failed join must never
    // touch anything it did not write.
    refuse_unusable_folder(&path, chosen)?;
    let made_folder = !path.exists();
    std::fs::create_dir_all(&path).map_err(|e| {
        crate::err::coded_with(
            "err.create_folder_failed",
            format!("Could not create {}: {e}", path.display()),
            &[("path", &path.display()), ("detail", &e)],
        )
    })?;
    let joined = JoinedFolder {
        entry: SiloEntry {
            id: vault_id,
            name: name.to_string(),
            path,
            last_opened: 0,
            auto_lock_minutes: None,
        },
        made_folder,
    };
    if let Err(e) = silentsilo_vault::write_marker(&joined.entry.path, vault_id) {
        drop(JoinCleanup::new(app, &joined));
        return Err(e.to_string());
    }
    Ok(joined)
}

/// Records a freshly joined silo and makes it the open one.
pub(crate) fn adopt_joined_silo(
    app: &AppHandle,
    state: &State<'_, AppState>,
    entry: SiloEntry,
) -> Result<(), String> {
    let app_data = app_data_dir(app)?;
    let mut registry = load_registry(&app_data);
    registry.upsert(entry.clone());
    registry.active = Some(entry.id);
    save_registry(&app_data, &registry)
        .map_err(|e| explain_denied_write(&e.to_string(), &app_data))?;
    mark_silo_opened(app, &entry)?;
    *state.active_silo.lock().map_err(|e| e.to_string())? = Some(entry);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_same_folder_typed_differently_is_the_same_folder() {
        let a = std::path::Path::new("C:\\Silos\\Personal");
        assert!(same_folder(
            a,
            std::path::Path::new("C:\\Silos\\Personal\\")
        ));
        assert!(!same_folder(a, std::path::Path::new("C:\\Silos\\Work")));
        if cfg!(windows) {
            assert!(same_folder(a, std::path::Path::new("c:\\silos\\personal")));
        }
    }

    #[test]
    fn a_folder_this_machine_already_has_credentials_for_is_simply_added() {
        assert_eq!(AddPlan::decide(true, true), AddPlan::Ready);
        // Credentials present is enough on its own; enrolment is the silo's
        // business, not this machine's.
        assert_eq!(AddPlan::decide(true, false), AddPlan::Ready);
    }

    #[test]
    fn a_folder_with_a_key_enrolled_is_added_even_with_no_credentials_here() {
        // The case hit after removing a silo from the list while keeping its
        // files, and the one the old check got backwards: holding no
        // credentials is the normal state of a silo whose secrets live in
        // the keyring, not a reason to refuse the folder.
        assert_eq!(AddPlan::decide(false, true), AddPlan::MintSecret);
    }

    #[test]
    fn a_folder_that_opens_with_only_its_password_is_added() {
        // A password-only silo on an external drive, as the emergency kit
        // describes: added, then opened with the password or the code.
        let dir = tempfile::tempdir().unwrap();
        assert!(!silentsilo_vault::is_fido_enrolled(dir.path()));
        std::fs::create_dir_all(dir.path().join("keys")).unwrap();
        let (dek, kek) = (
            silentsilo_crypto::generate_dek(),
            silentsilo_crypto::generate_content_kek(),
        );
        let envelope = silentsilo_vault::password::seal_under_password(
            &dek,
            &kek,
            "lantern-gravel-oxidize-tuba",
            &[],
            false,
        )
        .unwrap();
        silentsilo_vault::password::save_password_envelope(dir.path(), &envelope).unwrap();
        let opens = silentsilo_vault::is_fido_enrolled(dir.path())
            || silentsilo_app::flows::has_password(dir.path());
        assert_eq!(AddPlan::decide(false, opens), AddPlan::MintSecret);
    }

    #[test]
    fn a_folder_with_no_key_and_no_credentials_cannot_be_recovered_here() {
        // Minting a secret here would produce a silo that looks added and
        // then fails to open, which is worse than saying so now.
        assert_eq!(AddPlan::decide(false, false), AddPlan::Refuse);
    }
}

#[cfg(test)]
mod denied_write_tests {
    use super::explain_denied_write;
    use std::path::Path;

    #[test]
    fn an_access_denied_names_the_antivirus_and_the_way_out() {
        let msg = explain_denied_write(
            "io error: Access is denied. (os error 5)",
            Path::new("C:/Users/x/Documents/SilentSilo/Personal"),
        );
        if cfg!(windows) {
            assert!(msg.contains("security software"), "{msg}");
        } else {
            assert!(!msg.contains("Windows"), "{msg}");
        }
        assert!(msg.contains("different folder"), "{msg}");
        // One line: a message with newlines and source indentation in it
        // reaches the user exactly as written.
        assert!(!msg.contains(char::is_control), "{msg}");
        assert!(msg.contains("Personal"), "{msg}");
    }

    #[test]
    fn any_other_error_passes_through_untouched() {
        let msg = explain_denied_write("io error: disk full (os error 112)", Path::new("C:/x"));
        assert_eq!(msg, "io error: disk full (os error 112)");
    }
}

#[cfg(test)]
mod creation_plan_tests {
    use super::{AddPlan, plan_new_silo};
    use silentsilo_vault::{SiloEntry, SiloRegistry};
    use std::path::{Path, PathBuf};
    use uuid::Uuid;

    fn registry_holding(name: &str) -> SiloRegistry {
        SiloRegistry {
            silos: vec![SiloEntry {
                id: Uuid::new_v4(),
                name: name.into(),
                path: PathBuf::from("D:/wherever"),
                last_opened: 0,
                auto_lock_minutes: None,
            }],
            active: None,
        }
    }

    #[test]
    fn a_nameless_silo_is_refused_before_anything_is_written() {
        let plan = plan_new_silo("", None, &SiloRegistry::default(), Path::new("D:/silos"));
        assert!(plan.unwrap_err().contains("name"));
    }

    #[test]
    fn a_name_this_machine_already_uses_is_refused() {
        // Two silos with one name would be indistinguishable in the picker,
        // which is where someone chooses what to unlock.
        let plan = plan_new_silo(
            "Personal",
            None,
            &registry_holding("Personal"),
            Path::new("D:/silos"),
        );
        assert!(plan.unwrap_err().contains("Personal"));
    }

    #[test]
    fn a_chosen_location_is_taken_as_given_and_a_default_is_derived() {
        let chosen = plan_new_silo(
            "Work",
            Some("D:/elsewhere/Work"),
            &SiloRegistry::default(),
            Path::new("D:/silos"),
        )
        .unwrap();
        assert_eq!(chosen, PathBuf::from("D:/elsewhere/Work"));

        let derived = plan_new_silo(
            "Work",
            None,
            &SiloRegistry::default(),
            Path::new("D:/silos"),
        )
        .unwrap();
        assert!(derived.starts_with("D:/silos"), "{derived:?}");
    }

    #[test]
    fn a_chosen_folder_with_anything_in_it_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("thesis.docx"), b"mine").unwrap();
        let plan = plan_new_silo(
            "Work",
            Some(dir.path().to_str().unwrap()),
            &SiloRegistry::default(),
            Path::new("D:/silos"),
        );
        assert!(plan.unwrap_err().contains("not empty"));
    }

    #[test]
    fn a_join_answers_to_the_same_folder_rule_as_creating() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("thesis.docx"), b"mine").unwrap();
        let err = super::refuse_unusable_folder(dir.path(), true).unwrap_err();
        assert!(err.contains("not empty"), "{err}");

        let empty = tempfile::tempdir().unwrap();
        assert!(super::refuse_unusable_folder(empty.path(), true).is_ok());
    }

    #[test]
    fn undoing_a_join_in_a_folder_it_was_given_keeps_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("Chosen");
        std::fs::create_dir_all(root.join("blobs")).unwrap();
        std::fs::write(root.join("silo.json"), b"x").unwrap();
        super::remove_silo_entries(&root).unwrap();
        assert!(root.is_dir(), "the folder the user picked stays");
        assert!(std::fs::read_dir(&root).unwrap().next().is_none());
    }

    #[test]
    fn removing_a_silo_with_its_files_leaves_what_else_shares_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("Documents");
        std::fs::create_dir_all(root.join("blobs")).unwrap();
        std::fs::create_dir_all(root.join("keys")).unwrap();
        for name in [
            "vault.db.enc",
            "vault.db.enc.bak",
            "vault.salt",
            "silo.json",
            "master.dek.enc",
        ] {
            std::fs::write(root.join(name), b"x").unwrap();
        }
        std::fs::write(root.join("thesis.docx"), b"mine").unwrap();

        super::remove_silo_files(&root).unwrap();
        let left: Vec<String> = std::fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(left, vec!["thesis.docx".to_string()]);

        std::fs::remove_file(root.join("thesis.docx")).unwrap();
        std::fs::write(root.join("vault.salt"), b"x").unwrap();
        super::remove_silo_files(&root).unwrap();
        assert!(!root.exists(), "an emptied folder goes too");
    }

    #[test]
    fn a_folder_that_already_holds_a_silo_is_refused() {
        // Writing into it would replace the marker and the credentials of a
        // silo that is still someone's.
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("Taken");
        std::fs::create_dir_all(&existing).unwrap();
        std::fs::write(existing.join("vault.db.enc"), b"ciphertext").unwrap();

        let plan = plan_new_silo(
            "Taken",
            Some(existing.to_str().unwrap()),
            &SiloRegistry::default(),
            dir.path(),
        );
        assert!(plan.unwrap_err().contains("already holds a silo"));
    }

    /// Adding a folder back is the one place a wrong answer locks someone
    /// out of their own archive, so each combination is pinned.
    #[test]
    fn adding_a_folder_back_needs_a_secret_or_a_key() {
        assert_eq!(AddPlan::decide(true, false), AddPlan::Ready);
        assert_eq!(AddPlan::decide(true, true), AddPlan::Ready);
        // No secret but a key: the key unwraps the DEK, so a fresh secret
        // costs nothing.
        assert_eq!(AddPlan::decide(false, true), AddPlan::MintSecret);
        // Neither: the secret was the only way in, and a new one unwraps
        // nothing. Only the backup still has this silo.
        assert_eq!(AddPlan::decide(false, false), AddPlan::Refuse);
    }
}
