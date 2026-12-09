//! Connecting a silo to somewhere its backup can live. Backup is opt-in,
//! so every command here tolerates an absent config rather than treating
//! it as an error. The UI sends whichever fields its chosen backend needs
//! and everything else is identical, because the layers below talk to
//! `ObjectStore` and do not know which one they got.

use tauri::{AppHandle, Emitter, Manager};

/// What the UI sends when saving, and what it may see of the stored
/// settings. Core's: a blank secret keeps the stored one only for the same
/// server and account, and an SFTP server answering with another key needs
/// the password again.
pub use silentsilo_app::{StoreConfigInput, StoreConfigView};

/// A target described by the UI, and the store to check it with. A cloud
/// target being set up opens with the sign-in the app holds: nothing is
/// stored under it until it is saved.
pub(crate) struct Described {
    pub config: silentsilo_store::StoreConfig,
    pub store: Box<dyn silentsilo_store::ObjectStore>,
    sign_in: Option<uuid::Uuid>,
}

pub(crate) fn describe(
    input: StoreConfigInput,
    existing: Option<silentsilo_store::StoreConfig>,
) -> Result<Described, String> {
    let sign_in = input.sign_in();
    let config = input.into_config(existing)?;
    let store = match sign_in {
        Some(id) => silentsilo_vault::open_with_sign_in(id, &config),
        None => config.open(),
    }
    .map_err(|e| e.to_string())?;
    Ok(Described {
        config,
        store,
        sign_in,
    })
}

impl Described {
    /// A cloud sign-in made for this save, which changes the account.
    pub(crate) fn has_new_sign_in(&self) -> bool {
        self.sign_in.is_some()
    }

    /// Once the target is saved: its sign-in is stored under it.
    pub(crate) async fn adopt(&self) -> Result<(), String> {
        match self.sign_in {
            Some(id) => silentsilo_vault::adopt_cloud_sign_in(id, &self.config)
                .await
                .map_err(|e| e.to_string()),
            None => Ok(()),
        }
    }
}

/// The attach-time gate: a place that already holds a different silo is
/// refused before anything is saved. The first pass against it would
/// overwrite the other vault's manifest and key envelopes, killing that
/// backup, and then choke forever on records this silo's key cannot open.
fn vault_id_of(app: &AppHandle, silo: &silentsilo_vault::SiloEntry) -> Result<uuid::Uuid, String> {
    let state = app.state::<crate::state::AppState>();
    let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
    sessions
        .get(&silo.id)
        .map(|s| s.vault_id)
        .ok_or_else(|| crate::err::coded!("err.silo_locked", "The silo is locked.").to_string())
}

/// What a destination's new connection may point at: the place this silo
/// is already in (a server that moved, a new password). An empty place is
/// a new destination, filled before the old one goes; another silo's is
/// never this one.
fn place_for_this_silo(found: Option<uuid::Uuid>, vault_id: uuid::Uuid) -> Result<(), String> {
    match found {
        Some(id) if id == vault_id => Ok(()),
        Some(_) => Err(crate::err::coded!(
            "err.destination_other_silo",
            "That place holds a different silo."
        )
        .to_string()),
        None => Err(crate::err::coded!(
            "err.destination_move_empty",
            "That place does not hold this silo yet. Add it as a new destination, let it fill, then remove the old one."
        )
        .to_string()),
    }
}

async fn refuse_foreign_vault(
    app: &AppHandle,
    silo: &silentsilo_vault::SiloEntry,
    store: &dyn silentsilo_store::ObjectStore,
) -> Result<(), String> {
    let vault_id = {
        let state = app.state::<crate::state::AppState>();
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        sessions
            .get(&silo.id)
            .ok_or_else(|| {
                crate::err::coded!("err.silo_locked", "The silo is locked.").to_string()
            })?
            .vault_id
    };
    silentsilo_sync::refuse_foreign_vault(store, vault_id)
        .await
        .map_err(|e| e.to_string())
}

/// Asks a server for its host key so the user can confirm it.
///
/// Separate from saving on purpose: this is the step where a person decides
/// whether the server answering on that address is theirs. Nothing is stored
/// and no credentials are sent, the key is offered before authentication.
#[tauri::command]
pub async fn sftp_probe_host_key(host: String, port: u16) -> Result<String, String> {
    silentsilo_store::probe_host_key(host.trim(), port)
        .await
        .map_err(|e| e.to_string())
}

// ── More than one target ────────────────────────────────────────────

/// One configured target, as the UI lists it.
#[derive(serde::Serialize)]
pub struct BackupTargetView {
    /// Stable name of the place it points at, used as the row key and to
    /// match a target against what the last sync pass said about it.
    pub id: String,
    pub label: String,
    pub config: StoreConfigView,
    /// Unix seconds of the last pass this target accepted everything, 0 if
    /// it never has. A copy is not a light that is on or off, it has an age,
    /// and the age is what tells someone whether to go and find the disk.
    pub last_success: i64,
    /// Changes this target has not received. Per target, because a disk in a
    /// drawer being twelve changes behind says nothing about the bucket.
    pub ops_behind: usize,
    /// Files this target does not have yet. Counted apart from changes: a
    /// pass can deliver every change and still leave a file behind, and a
    /// copy that said "Up to date" then was missing the file itself.
    pub blobs_behind: usize,
    /// Seconds until sync tries this target again, 0 when it is due now.
    pub retry_in: i64,
    /// True when the app never sends this target a delete. It grows for
    /// ever by design, and the panel says so rather than letting the bill
    /// arrive as a surprise.
    pub archive: bool,
}

/// Every place this silo backs up to, with how each one is doing.
///
/// Reads local state only. Asking the targets themselves would make opening
/// the screen a network round trip per copy, and the answer would still be
/// about this moment rather than about the backlog, which is what the user
/// is actually asking.
/// On the blocking pool: reading the saved list is a keyring round trip per
/// target, and the numbers come from the database behind the sessions mutex,
/// which a sync pass holds. The panel refreshes on every pass, so this is
/// asked most often at exactly the moment the lock is busiest.
#[tauri::command]
pub async fn backup_targets_list(app: AppHandle) -> Result<Vec<BackupTargetView>, String> {
    crate::commands::fido::run_blocking(move || backup_targets_list_impl(&app)).await
}

/// One copy, as far as this computer knows whether it holds a file.
#[derive(serde::Serialize)]
pub struct FileCopy {
    id: String,
    /// `None` when the content is not on this computer: what is only in
    /// backup storage was put there by another device, and which copies
    /// hold it this one has not seen.
    held: Option<bool>,
}

/// Which copies of the focused silo hold one file's content. A copy this
/// computer sent it to, or fetched it from, holds it; any other is still
/// owed it. Read from the content ledger beside the silo.
#[tauri::command]
pub async fn file_copies(app: AppHandle, blob_id: String) -> Result<Vec<FileCopy>, String> {
    crate::commands::fido::run_blocking(move || {
        let blob = uuid::Uuid::parse_str(&blob_id).map_err(|e| e.to_string())?;
        let silo = crate::state::active_silo(&app)?;
        let open = app
            .state::<crate::state::AppState>()
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .contains_key(&silo.id);
        if !open {
            return Err(silentsilo_core::CoreError::VaultLocked.to_string());
        }
        let here = silo
            .path
            .join("blobs")
            .join(format!("{blob}.sslo"))
            .is_file();
        Ok(silentsilo_vault::load_targets(silo.id)
            .into_iter()
            .map(|target| {
                let id = target.config.target_id();
                FileCopy {
                    id: id.to_string(),
                    held: here.then(|| {
                        !silentsilo_vault::list_undelivered_blob_ids(&silo.path, id).contains(&blob)
                    }),
                }
            })
            .collect())
    })
    .await
}

fn backup_targets_list_impl(app: &AppHandle) -> Result<Vec<BackupTargetView>, String> {
    let silo = crate::state::active_silo(app)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    // The settings first. Reading them means decrypting a stored secret per
    // target, which has nothing to ask the open silo, so the keyring work is
    // done before the lock; the roles take it only for a quick read.
    let targets = silentsilo_app::destination::with_roles(
        &app.state::<crate::state::AppState>().core,
        silo.id,
        silentsilo_vault::load_targets(silo.id),
    );

    // Then one short locked section for the numbers, three cheap queries per
    // target and nothing else in it.
    //
    // A locked silo still lists its targets: the question "where does this
    // back up to" is worth answering without a password. What cannot be
    // answered is how far behind each one is, and 0 is the honest stand-in
    // for "not known right now".
    let (numbers, unlocked): (Vec<(i64, usize, i64, usize)>, bool) = {
        let state = app.state::<crate::state::AppState>();
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        match sessions.get(&silo.id) {
            Some(s) => (
                targets
                    .iter()
                    .map(|target| {
                        let id = target.config.target_id();
                        (
                            silentsilo_vfs::target_last_success(&s.conn, id).unwrap_or(0),
                            silentsilo_vfs::pending_count_for(&s.conn, id).unwrap_or(0),
                            silentsilo_vfs::target_retry_in(&s.conn, id, now).unwrap_or(0),
                            // Content its last sweep found missing there: a
                            // copy added after this computer let go of it
                            // is not complete while this is above 0.
                            silentsilo_vfs::snapshot::copy_missing(&s.conn, id),
                        )
                    })
                    .collect(),
                true,
            ),
            None => (vec![(0, 0, 0, 0); targets.len()], false),
        }
    };

    // The content ledger is a database of its own beside the silo, so this
    // needs no session lock. Same stand-in as above while locked.
    let blobs: Vec<usize> = targets
        .iter()
        .zip(&numbers)
        .map(|(target, n)| {
            if unlocked {
                silentsilo_vault::list_undelivered_blob_ids(&silo.path, target.config.target_id())
                    .len()
                    .max(n.3)
            } else {
                0
            }
        })
        .collect();

    Ok(targets
        .into_iter()
        .zip(numbers)
        .zip(blobs)
        .map(
            |((target, (last_success, ops_behind, retry_in, _)), blobs_behind)| BackupTargetView {
                id: target.config.target_id().to_string(),
                label: target.label,
                config: StoreConfigView::from(&target.config),
                last_success,
                ops_behind,
                blobs_behind,
                retry_in,
                archive: !target.role.allows_delete(),
            },
        )
        .collect())
}

/// Adds a backup destination.
///
/// Checked before it is saved, like the first one: a target that cannot be
/// written to is not a copy, and finding that out on the next sync pass means
/// believing you have two for however long that takes.
///
/// Only while unlocked, and with a key first: a copy is every record of the
/// silo sent somewhere new, for as long as it stays on the list.
#[tauri::command]
pub async fn backup_target_add(
    app: AppHandle,
    config: StoreConfigInput,
    label: String,
    archive: bool,
) -> Result<(), String> {
    let silo = crate::state::unlocked_silo(&app)?;
    crate::commands::vault::confirm_lasting_change(&app, crate::commands::vault::Presence::AddCopy)
        .await?;
    let described = describe(config, None)?;
    let config = described.config.clone();
    let config_id = config.target_id();
    described.store.check().await.map_err(|e| e.to_string())?;

    refuse_foreign_vault(&app, &silo, &*described.store).await?;
    let mut targets = silentsilo_vault::load_targets(silo.id);
    // The same place twice is not a second copy, however it was typed.
    if targets
        .iter()
        .any(|t| t.config.target_id() == config.target_id())
    {
        return Err(
            crate::err::coded!("err.copy_exists", "This silo already backs up there.").into(),
        );
    }
    targets.push(silentsilo_vault::BackupTarget {
        config,
        label: label.trim().to_string(),
        role: if archive {
            silentsilo_vault::TargetRole::Archive
        } else {
            silentsilo_vault::TargetRole::Working
        },
    });
    silentsilo_vault::save_targets(silo.id, &targets).map_err(|e| e.to_string())?;
    described.adopt().await?;
    if archive {
        // Every device of this release follows it from here.
        set_shared_role(&app, &silo, config_id, true)
            .await
            .map_err(|_| ROLE_NOT_WRITTEN.to_string())?;
    }
    Ok(())
}

/// Writes a copy's role for every device (core's `destination::set_role`).
async fn set_shared_role(
    app: &AppHandle,
    silo: &silentsilo_vault::SiloEntry,
    target: uuid::Uuid,
    never_delete: bool,
) -> Result<(), String> {
    let state = app.state::<crate::state::AppState>();
    let host = crate::commands::sync::DesktopHost { app };
    silentsilo_app::destination::set_role(&state.core, &host, silo, target, never_delete).await
}

/// Changes one destination: its name, its connection details, its place or
/// whether it is never-delete.
///
/// A blank secret keeps the stored one for the same server and account, as
/// adding does. A new place is checked like a new destination (a key first,
/// a test write, never another silo's place, never one already on the
/// list). Turning never-delete off lets the app delete there again, so it
/// asks for a key too, and it is written to the copy first: if that fails,
/// nothing changes here, and every device keeps treating it as never-delete.
#[tauri::command]
pub async fn backup_target_update(
    app: AppHandle,
    id: String,
    config: StoreConfigInput,
    label: String,
    archive: bool,
) -> Result<(), String> {
    let silo = crate::state::unlocked_silo(&app)?;
    let targets = silentsilo_vault::load_targets(silo.id);
    let at = targets
        .iter()
        .position(|t| t.config.target_id().to_string() == id)
        .ok_or_else(|| COPY_NOT_FOUND.to_string())?;
    let existing = targets[at].clone();
    let described = describe(config, Some(existing.config.clone()))?;
    let config = described.config.clone();
    let new_id = config.target_id();
    let moved = new_id != existing.config.target_id();
    // What this device acts on: never-delete where it or the destination
    // itself says so, as the list shows it.
    let was_archive = !silentsilo_app::destination::with_roles(
        &app.state::<crate::state::AppState>().core,
        silo.id,
        vec![existing.clone()],
    )[0]
    .role
    .allows_delete();
    let changed = serde_json::to_value(&config).ok() != serde_json::to_value(&existing.config).ok()
        || described.has_new_sign_in();
    let plan = update_plan(moved, changed, was_archive, archive);
    if moved && targets.iter().any(|t| t.config.target_id() == new_id) {
        return Err(
            crate::err::coded!("err.copy_exists", "This silo already backs up there.").into(),
        );
    }
    if plan.ask_key {
        crate::commands::vault::confirm_lasting_change(
            &app,
            crate::commands::vault::Presence::ChangeCopy,
        )
        .await?;
    }
    if plan.check_store {
        described.store.check().await.map_err(|e| e.to_string())?;
        // Not only when the place moved: another account on the same server
        // and path (an SFTP folder relative to the user's home) is another
        // place too. It has to hold this silo already: pointed at an empty
        // place, the old one reads as replaced while only this computer's
        // content went across, and deleting it loses the rest.
        let found = silentsilo_sync::read_manifest(&*described.store)
            .await
            .map_err(|e| e.to_string())?
            .map(|m| m.vault_id);
        place_for_this_silo(found, vault_id_of(&app, &silo)?)?;
    }
    // Read again after the waits above (a key touch, the network): an add
    // or a removal made meanwhile stays.
    let mut targets = silentsilo_vault::load_targets(silo.id);
    let at = targets
        .iter()
        .position(|t| t.config.target_id() == existing.config.target_id())
        .ok_or_else(|| COPY_NOT_FOUND.to_string())?;
    if moved && targets.iter().any(|t| t.config.target_id() == new_id) {
        return Err(
            crate::err::coded!("err.copy_exists", "This silo already backs up there.").into(),
        );
    }
    if plan.role_off_first {
        set_shared_role(&app, &silo, new_id, false).await?;
    }
    targets[at] = silentsilo_vault::BackupTarget {
        config,
        label: label.trim().to_string(),
        role: if archive {
            silentsilo_vault::TargetRole::Archive
        } else {
            silentsilo_vault::TargetRole::Working
        },
    };
    silentsilo_vault::save_targets(silo.id, &targets).map_err(|e| e.to_string())?;
    described.adopt().await?;
    // The old place's cloud sign-in goes with it, as when it is removed.
    if moved && existing.config.cloud().is_some() {
        end_cloud_sign_ins(std::slice::from_ref(&existing)).await;
    }
    if plan.role_on_after {
        set_shared_role(&app, &silo, new_id, true)
            .await
            .map_err(|_| ROLE_NOT_WRITTEN.to_string())?;
    }
    Ok(())
}

const ROLE_NOT_WRITTEN: &str = crate::err::coded!(
    "err.destination_role_not_written",
    "Saved here, but the destination could not be told it is never-delete, so other devices may still delete there. Sync, then save it again."
);

/// What changing one destination involves, decided from what changes.
#[derive(Debug, PartialEq, Eq)]
struct UpdatePlan {
    /// A key first: the silo goes somewhere new (a new place, or new sign-in
    /// details that may reach another one), or deletes are let back in.
    ask_key: bool,
    /// A test write: the place or its sign-in changed. A name or a role
    /// alone does not need the destination online.
    check_store: bool,
    /// Never-delete off, written to the destination before anything here.
    role_off_first: bool,
    /// Never-delete on, written to the destination after the list is saved.
    role_on_after: bool,
}

fn update_plan(moved: bool, changed: bool, was_archive: bool, archive: bool) -> UpdatePlan {
    UpdatePlan {
        ask_key: moved || changed || (was_archive && !archive),
        check_store: moved || changed,
        role_off_first: was_archive && !archive && !moved,
        role_on_after: archive && (moved || !was_archive),
    }
}

#[cfg(test)]
mod update_plan_tests {
    use super::{UpdatePlan, place_for_this_silo, update_plan};

    #[test]
    fn a_new_name_or_role_needs_the_destination_only_to_write_the_role() {
        // Renamed only: nothing asked, nothing written there.
        assert_eq!(
            update_plan(false, false, false, false),
            UpdatePlan {
                ask_key: false,
                check_store: false,
                role_off_first: false,
                role_on_after: false
            }
        );
        // Never-delete on: no key, no test write, the role written after.
        let on = update_plan(false, false, false, true);
        assert!(!on.ask_key && !on.check_store && on.role_on_after && !on.role_off_first);
    }

    #[test]
    fn turning_never_delete_off_asks_for_a_key_and_writes_first() {
        let off = update_plan(false, false, true, false);
        assert!(off.ask_key && off.role_off_first && !off.role_on_after && !off.check_store);
        // Kept on: nothing to do about the role.
        let kept = update_plan(false, false, true, true);
        assert!(!kept.ask_key && !kept.role_off_first && !kept.role_on_after);
    }

    #[test]
    fn a_connection_changed_only_to_where_this_silo_already_is() {
        let (this, other) = (uuid::Uuid::new_v4(), uuid::Uuid::new_v4());
        assert!(place_for_this_silo(Some(this), this).is_ok());
        let empty = place_for_this_silo(None, this).unwrap_err();
        assert!(empty.contains("err.destination_move_empty"), "{empty}");
        let foreign = place_for_this_silo(Some(other), this).unwrap_err();
        assert!(foreign.contains("err.destination_other_silo"), "{foreign}");
    }

    #[test]
    fn a_new_place_is_checked_and_asks_for_a_key() {
        let moved = update_plan(true, true, false, false);
        assert!(moved.ask_key && moved.check_store);
        // A never-delete one moved stays never-delete in its new place.
        let moved_archive = update_plan(true, true, true, true);
        assert!(moved_archive.role_on_after && !moved_archive.role_off_first);
        // New details for the same place: a test write and a key, since
        // another account may reach another folder.
        let details = update_plan(false, true, false, false);
        assert!(details.check_store && details.ask_key);
    }
}

/// One device of the silo, and the destinations it was seen on.
#[derive(serde::Serialize)]
pub struct IslandDevice {
    pub name: String,
    pub this_device: bool,
    /// Ids of the destinations on this list it writes to.
    pub copies: Vec<String>,
}

/// Devices that share no destination with all the others, as far as this
/// computer can tell, or would once `without` is removed. `None` when one
/// destination has them all. Only devices that left a mark count, so an
/// older release on another device is not reported.
#[tauri::command]
pub async fn backup_islands(
    app: AppHandle,
    without: Option<String>,
) -> Result<Option<Vec<IslandDevice>>, String> {
    let silo = crate::state::unlocked_silo(&app)?;
    let without = without.and_then(|id| uuid::Uuid::parse_str(&id).ok());
    let state = app.state::<crate::state::AppState>();
    let host = crate::commands::sync::DesktopHost { app: &app };
    let Some(found) = silentsilo_app::destination::islands(&state.core, &host, silo.id, without)
    else {
        return Ok(None);
    };
    let devices = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        let session = sessions
            .get(&silo.id)
            .ok_or_else(|| silentsilo_core::CoreError::VaultLocked.to_string())?;
        silentsilo_vfs::Vfs::new(session)
            .list_devices()
            .unwrap_or_default()
    };
    Ok(Some(
        found
            .devices
            .into_iter()
            .map(|(id, copies)| {
                let known = devices.iter().find(|d| d.id == id);
                IslandDevice {
                    name: known
                        .and_then(|d| d.label.clone().or_else(|| d.system_name.clone()))
                        .unwrap_or_default(),
                    this_device: known.is_some_and(|d| d.is_this_device),
                    copies: copies.iter().map(|c| c.to_string()).collect(),
                }
            })
            .collect(),
    ))
}

/// Fills one target from another, so a large silo can be copied over a
/// cable instead of a home connection. Both targets must already be
/// configured: seeding an unconfigured place would be a copy the app then
/// forgets. Decrypts no content; the vault key only decides which records
/// are current. Interrupting is safe and running it again carries on.
#[tauri::command]
pub async fn backup_target_seed(app: AppHandle, from: String, to: String) -> Result<usize, String> {
    if from == to {
        return Err(crate::err::coded!("err.copies_same", "Choose two different copies.").into());
    }
    // Only for the silo on screen, unlocked: this rewrites a copy's records
    // and key files, which is not something a locked silo should be doing.
    let silo = crate::state::unlocked_silo(&app)?;
    // No pass alongside: one pushing into the copy being filled would
    // interleave its writes with the seed's.
    let sync_off = crate::commands::sync::hold_silo_sync(&app, silo.id).await?;
    let _open = crate::state::hold_open(&app, silo.id);
    let seeding = Seeding::start(&app, silo.id);
    let targets = silentsilo_vault::load_targets(silo.id);
    let find = |id: &str| {
        targets
            .iter()
            .find(|t| t.config.target_id().to_string() == id)
            .ok_or_else(|| {
                crate::err::coded!(
                    "err.copy_not_found",
                    "That backup destination is not set up for this silo."
                )
                .to_string()
            })
    };
    let source = find(&from)?.config.open().map_err(|e| e.to_string())?;
    let dest = find(&to)?.config.open().map_err(|e| e.to_string())?;
    // The key decides what may be written over: a copy that missed a
    // rotation must not put the old key back on the other one.
    let dek = {
        let state = app.state::<crate::state::AppState>();
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        sessions
            .get(&silo.id)
            .map(|s| s.dek.clone())
            .ok_or_else(|| {
                crate::err::coded!("err.unlock_first", "Unlock the silo first.").to_string()
            })?
    };

    // Progress goes out as an event rather than a return value: this runs for
    // hours on the volumes it exists for, and a spinner with no number on it
    // is what makes people pull the cable.
    let handle = app.clone();
    let state = app.state::<crate::state::AppState>();
    state
        .seed_cancelled
        .store(false, std::sync::atomic::Ordering::Relaxed);
    // Only the envelopes of keys still in use go across: a never-delete copy
    // keeps those of removed keys, and nothing would delete them again.
    // A list that is not there, or holds no key, is a silo with none yet.
    // One that cannot be read now is not: the copy would hold no envelope,
    // so it is not made.
    let keys = match silentsilo_vault::load_fido_keys(&silo.path) {
        Ok(keys) => keys,
        Err(silentsilo_vault::VaultError::InvalidCredentials) => {
            silentsilo_vault::StoredFidoKeys { keys: Vec::new() }
        }
        Err(silentsilo_vault::VaultError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {
            silentsilo_vault::StoredFidoKeys { keys: Vec::new() }
        }
        Err(e) => {
            return Err(format!(
                "This silo's list of keys could not be read, so the copy was not made: {e}. Try again."
            ));
        }
    };
    let outcome = silentsilo_sync::seed_target_checked(
        &*source,
        &*dest,
        &dek,
        &keys,
        // Passed on whole: the object count stands still for the length of
        // one large blob, and the bytes are what moves while it does. Core
        // paces these at four a second, so there is no throttling to do
        // here.
        &mut move |progress: silentsilo_sync::SeedProgress| {
            let _ = handle.emit("seed-progress", progress);
        },
        &|| {
            state
                .seed_cancelled
                .load(std::sync::atomic::Ordering::Relaxed)
        },
    )
    .await
    .map_err(|e| match e {
        silentsilo_sync::SyncError::Cancelled => "cancelled".to_string(),
        other => other.to_string(),
    })?;

    if !outcome.failed.is_empty() {
        return Err(format!(
            "Copied {} of {}, and {} would not copy. The first was {}: {}",
            outcome.copied,
            outcome.copied + outcome.failed.len(),
            outcome.failed.len(),
            outcome.failed[0].0,
            outcome.failed[0].1
        ));
    }

    // A seed is a successful write to that target, so it counts as one. Without
    // this the Copies panel keeps saying "not written to yet" about a place
    // that was just filled, which is the panel contradicting the thing the
    // user watched happen.
    if let Ok(id) = uuid::Uuid::parse_str(&to) {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let state = app.state::<crate::state::AppState>();
        if let Ok(sessions) = state.sessions.lock()
            && let Some(session) = sessions.get(&silo.id)
        {
            let _ = silentsilo_vfs::record_target_success(&session.conn, id, now);
        }
    }

    // The records are on that target now, but the local bookkeeping still
    // thinks it owes them, so the panel would report a backlog that is
    // already there. A pass settles it the ordinary way: `push_ops` asks
    // before writing, finds everything present and marks it delivered.
    // Reconciling by hand here would be a second implementation of that,
    // free to disagree with the first. Released first, or the pass would
    // find the flag taken and stand down without doing it. In the
    // background: asking a slow provider about every object takes minutes,
    // and the fill is done; its report refreshes the panel when it lands.
    drop(seeding);
    drop(sync_off);
    let pass_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::commands::sync::run_sync_pass(&pass_app, &silo).await;
    });

    Ok(outcome.copied)
}

/// Marks a fill for one silo as running for as long as it lives.
struct Seeding(AppHandle, uuid::Uuid);

impl Seeding {
    fn start(app: &AppHandle, silo: uuid::Uuid) -> Self {
        if let Ok(mut seeding) = app.state::<crate::state::AppState>().seeding.lock() {
            seeding.insert(silo);
        }
        Self(app.clone(), silo)
    }
}

impl Drop for Seeding {
    fn drop(&mut self) {
        if let Ok(mut seeding) = self.0.state::<crate::state::AppState>().seeding.lock() {
            seeding.remove(&self.1);
        }
    }
}

/// Stops a running seed.
///
/// Core asks this flag between objects and again on every progress report,
/// so the stop lands inside a large object rather than after it. Safe by
/// construction: what already landed stays landed, and the next run skips it
/// and carries on. The flag is reset by `backup_target_seed` itself at the
/// start of each run.
#[tauri::command(async)]
pub fn cancel_seed(state: tauri::State<crate::state::AppState>) {
    state
        .seed_cancelled
        .store(true, std::sync::atomic::Ordering::Relaxed);
}

/// What a place would do about deletion, asked before it is trusted to.
///
/// Separate from adding it, so the screen can say what it found while the
/// user is still choosing a role. Nothing is saved: this is a question, not
/// a change.
#[tauri::command]
pub async fn backup_target_protection(
    config: StoreConfigInput,
) -> Result<silentsilo_store::Protection, String> {
    Ok(describe(config, None)?.store.protection().await)
}

/// Stops backing up to one target. What is already there is left alone: it is
/// the user's storage, and deleting their copy because they stopped writing
/// to it would be the wrong default.
#[tauri::command]
pub async fn backup_target_remove(app: AppHandle, id: String) -> Result<(), String> {
    let silo = crate::state::unlocked_silo(&app)?;
    if !silentsilo_vault::load_targets(silo.id)
        .iter()
        .any(|t| t.config.target_id().to_string() == id)
    {
        return Err(COPY_NOT_FOUND.into());
    }
    // As for adding or changing one: whoever removes the last place a silo
    // backs up to leaves it on this disk alone.
    crate::commands::vault::confirm_lasting_change(
        &app,
        crate::commands::vault::Presence::ChangeCopy,
    )
    .await?;
    // Read after the key touch: a change made meanwhile stays.
    let all = silentsilo_vault::load_targets(silo.id);
    let removed: Vec<_> = all
        .iter()
        .filter(|t| t.config.target_id().to_string() == id)
        .cloned()
        .collect();
    if removed.is_empty() {
        return Err(COPY_NOT_FOUND.into());
    }
    let targets = without_target(all, &id);
    silentsilo_vault::save_targets(silo.id, &targets).map_err(|e| e.to_string())?;
    end_cloud_sign_ins(&removed).await;
    Ok(())
}

const COPY_NOT_FOUND: &str = crate::err::coded!(
    "err.copy_not_found",
    "That backup destination is not set up for this silo."
);

/// Ends the sign-ins of cloud targets being dropped, at the provider where
/// that touches nothing else. Saving the shorter list forgets them here
/// either way.
async fn end_cloud_sign_ins(targets: &[silentsilo_vault::BackupTarget]) {
    for target in targets.iter().filter(|t| t.config.cloud().is_some()) {
        silentsilo_vault::end_cloud_sign_in(&target.config).await;
    }
}

/// The list with one target removed. The order of the rest is kept;
/// `save_targets` puts ordinary copies ahead of never-delete ones.
fn without_target(
    targets: Vec<silentsilo_vault::BackupTarget>,
    id: &str,
) -> Vec<silentsilo_vault::BackupTarget> {
    targets
        .into_iter()
        .filter(|t| t.config.target_id().to_string() != id)
        .collect()
}

#[cfg(test)]
mod removal_tests {
    use super::without_target;
    use silentsilo_store::StoreConfig;
    use silentsilo_vault::{BackupTarget, TargetRole};

    fn target(path: &str, role: TargetRole) -> BackupTarget {
        BackupTarget {
            config: StoreConfig::Folder { path: path.into() },
            label: path.into(),
            role,
        }
    }

    fn id(t: &BackupTarget) -> String {
        t.config.target_id().to_string()
    }

    #[test]
    fn removing_the_first_leaves_the_rest_in_order() {
        let list = vec![
            target("/main", TargetRole::Working),
            target("/archive", TargetRole::Archive),
            target("/second", TargetRole::Working),
        ];
        let main = id(&list[0]);
        let left = without_target(list, &main);
        assert_eq!(left[0].label, "/archive");
        assert_eq!(left[1].label, "/second");
        assert!(!left[0].role.allows_delete());
    }

    #[test]
    fn removing_another_copy_leaves_the_order_alone() {
        let list = vec![
            target("/archive", TargetRole::Archive),
            target("/second", TargetRole::Working),
            target("/third", TargetRole::Working),
        ];
        let third = id(&list[2]);
        let left = without_target(list, &third);
        assert_eq!(left[0].label, "/archive");
        assert_eq!(left[1].label, "/second");
    }
}

#[cfg(test)]
mod deserialisation_tests {
    use super::*;
    use silentsilo_store::{SftpAuth, StoreConfig};

    /// The exact JSON `storeDraftPayload` produces, for every kind.
    ///
    /// This is the seam where a rename on either side goes unnoticed until a
    /// user tries to save: the command still compiles, the form still
    /// submits, and the only symptom is an error naming a field the UI has
    /// never heard of.
    #[test]
    fn every_shape_the_ui_sends_is_a_shape_this_reads() {
        let payloads = [
            serde_json::json!({
                "kind": "s3",
                "endpoint": "http://127.0.0.1:9000",
                "region": "us-east-1",
                "bucket": "vault",
                "prefix": "",
                "accessKeyId": "silentsilo",
                "secretAccessKey": "silentsilo123",
                "pathStyle": true
            }),
            serde_json::json!({ "kind": "folder", "path": "/srv/backups/silo" }),
            serde_json::json!({
                "kind": "web-dav",
                "url": "https://cloud.example.com/remote.php/dav/files/me/silo",
                "username": "me",
                "password": "app-password"
            }),
            serde_json::json!({
                "kind": "sftp",
                "host": "nas.example.com",
                "port": 22,
                "username": "alex",
                "path": "backups/silo",
                "auth": { "method": "password", "password": "hunter2" },
                "hostFingerprint": "SHA256:abc"
            }),
            serde_json::json!({
                "kind": "sftp",
                "host": "nas.example.com",
                "port": 22,
                "username": "alex",
                "path": "backups/silo",
                "auth": {
                    "method": "key",
                    "privateKey": "-----BEGIN OPENSSH PRIVATE KEY-----",
                    "passphrase": null
                },
                "hostFingerprint": "SHA256:abc"
            }),
            serde_json::json!({
                "kind": "onedrive",
                "signIn": "6f1c2c7e-3a0b-4d7e-9a53-3b1f2d9c0e11",
                "folder": "Silo"
            }),
            serde_json::json!({ "kind": "dropbox", "signIn": null, "folder": "Silo" }),
            serde_json::json!({ "kind": "google-drive", "signIn": null, "folder": "Silo 2" }),
        ];

        for payload in payloads {
            let kind = payload["kind"].clone();
            serde_json::from_value::<StoreConfigInput>(payload)
                .unwrap_or_else(|e| panic!("the UI payload for {kind} must deserialise: {e}"));
        }
    }

    #[test]
    fn an_sftp_server_whose_fingerprint_was_never_confirmed_is_refused() {
        let json = serde_json::json!({
            "kind": "sftp",
            "host": "nas.example.com",
            "port": 22,
            "username": "alex",
            "path": "backups/silo",
            "auth": { "method": "password", "password": "hunter2" },
            "hostFingerprint": null
        });
        let input: StoreConfigInput = serde_json::from_value(json).unwrap();

        let Err(err) = input.into_config(None) else {
            panic!("a server nobody has vouched for must not be saved");
        };
        assert!(err.contains("fingerprint"), "got: {err}");
    }

    #[test]
    fn editing_an_sftp_connection_keeps_the_password_and_the_fingerprint() {
        // Blank secrets mean "unchanged", the same rule the other backends
        // follow, otherwise changing the directory would mean pasting a
        // private key back in.
        let stored = StoreConfig::Sftp(silentsilo_store::SftpConfig {
            host: "nas.example.com".into(),
            port: 22,
            username: "alex".into(),
            auth: SftpAuth::Password {
                password: "hunter2".into(),
            },
            path: "backups/silo".into(),
            host_fingerprint: Some("SHA256:abc".into()),
        });
        let json = serde_json::json!({
            "kind": "sftp",
            "host": "nas.example.com",
            "port": 22,
            "username": "alex",
            "path": "backups/silo-2",
            "auth": { "method": "password", "password": null },
            "hostFingerprint": null
        });
        let input: StoreConfigInput = serde_json::from_value(json).unwrap();

        let StoreConfig::Sftp(config) = input.into_config(Some(stored)).unwrap() else {
            panic!("kind changed");
        };
        assert_eq!(config.path, "backups/silo-2");
        assert_eq!(config.host_fingerprint.as_deref(), Some("SHA256:abc"));
        assert!(matches!(
            config.auth,
            SftpAuth::Password { password } if password == "hunter2"
        ));
    }

    #[test]
    fn switching_backends_does_not_inherit_the_other_ones_secret() {
        // A stored bucket secret must not stand in for a missing SFTP
        // password: the two are unrelated credentials that happen to sit in
        // the same slot.
        let stored = StoreConfig::S3(silentsilo_core::S3Config {
            endpoint: "http://127.0.0.1:9000".into(),
            region: "us-east-1".into(),
            bucket: "vault".into(),
            prefix: String::new(),
            access_key_id: "silentsilo".into(),
            secret_access_key: "silentsilo123".into(),
            path_style: true,
        });
        let json = serde_json::json!({
            "kind": "sftp",
            "host": "nas.example.com",
            "port": 22,
            "username": "alex",
            "path": "backups/silo",
            "auth": { "method": "password", "password": null },
            "hostFingerprint": "SHA256:abc"
        });
        let input: StoreConfigInput = serde_json::from_value(json).unwrap();

        assert!(input.into_config(Some(stored)).is_err());
    }
}
