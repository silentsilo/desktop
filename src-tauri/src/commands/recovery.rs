//! The written-down code that opens the vault when every key is gone.
//!
//! A generated code is a hundred and sixty bits and cannot be guessed,
//! whatever the storage provider does with the envelope. The optional
//! unlock password (`commands::password`) can be; that is why a silo with
//! one keeps its code for good.

use silentsilo_store::ObjectStore;
use silentsilo_sync as sync;
use silentsilo_vault::{
    StoredFidoKeys, VaultSession, clear_recovery_envelope, create_recovery_envelope,
    has_recovery_code, load_fido_keys, load_recovery_envelope, save_recovery_envelope,
    unwrap_with_code,
};
use silentsilo_vfs::Vfs;
use tauri::{AppHandle, Emitter, Manager, State};
use zeroize::Zeroizing;

use crate::state::{AppState, vault_dir};

#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct RecoveryStatus {
    pub enabled: bool,
    /// Unix seconds, so the UI can say how old the written-down code is.
    pub created_at: Option<i64>,
    /// The code may not be turned off: no key would be left that outlives
    /// this computer. False when there is no code.
    pub required: bool,
}

/// Whether the silo still has a way in that outlives one computer once the
/// code is gone: a removable key this build can unlock with. Windows Hello
/// and Touch ID go with the machine. A key taken in from storage and never
/// used here does not count either, since a bucket writer could have
/// planted it.
fn has_portable_key(keys: Option<&StoredFidoKeys>) -> bool {
    keys.is_some_and(|keys| keys.usable().any(|k| !k.platform && !k.unconfirmed))
}

/// [`has_portable_key`] for the silo at `root`. Keys that will not load
/// count as none: refusing is recoverable, a silo with no way in is not.
/// A silo with an unlock password keeps its code whatever keys it has: a
/// forgotten password, or one a rotation by an older release dropped, has
/// only the code behind it.
fn code_required(root: &std::path::Path) -> bool {
    silentsilo_app::flows::has_password(root)
        || !has_portable_key(load_fido_keys(root).ok().as_ref())
}

/// A silo already in the state the two guards now refuse: only keys tied to
/// one computer, and no recovery code. Earlier releases allowed it, so the
/// unlock says so, while the silo is open and something can still be done.
pub(crate) fn without_a_way_back(root: &std::path::Path) -> bool {
    code_required(root) && !silentsilo_vault::has_recovery_code(root)
}

/// Tells the window when the silo just opened has no way back, and why:
/// `password` when it is the password that needs the code.
pub(crate) fn warn_if_without_a_way_back(app: &AppHandle, root: &std::path::Path) {
    if without_a_way_back(root) {
        let _ = tauri::Emitter::emit(
            app,
            "silo-without-way-back",
            silentsilo_app::flows::has_password(root),
        );
    }
}

const CODE_REQUIRED_PASSWORD: &str = crate::err::coded!(
    "err.recovery_needed_password",
    "This silo has an unlock password, so it keeps its recovery code: the code is the way back if the password is forgotten."
);

const CODE_REQUIRED: &str = crate::err::coded!(
    "err.recovery_needed_platform_only",
    "Every key on this silo is tied to one computer, so the recovery code is the only way back if that computer is lost. Add a key that is not tied to one computer, such as a security key, before turning the code off."
);

fn silo_id_of(app: &AppHandle) -> Result<uuid::Uuid, String> {
    crate::state::active_silo(app).map(|silo| silo.id)
}

/// Takes an organisation key in hand before an operation that would otherwise
/// cut that organisation out of a silo it provisioned.
///
/// Silent on every ordinary silo, which is the case that must not change: a
/// silo nobody marked as organisational has no managed keys, so this returns
/// `Ok(false)` without asking for anything. `Ok(true)` when a key was asked.
async fn require_org_key_if_controlled(app: &AppHandle, what: &str) -> Result<bool, String> {
    let root = vault_dir(app)?;
    if !silentsilo_vault::is_fido_enrolled(&root) {
        return Ok(false);
    }
    let Ok(keys) = silentsilo_vault::load_fido_keys(&root) else {
        return Ok(false);
    };
    if !keys.is_org_controlled() {
        return Ok(false);
    }
    // The proof is discarded rather than carried: the recovery envelope is a
    // separate file with its own guard here, and nothing below writes the
    // enrolled keys. What matters is that the ceremony happened at all.
    crate::commands::fido::prove_organisation_key(app, &keys, what)
        .await
        .map(|_| true)
}

/// A new code or none is a new way into the silo, or one taken away, so a
/// key is asked first. An organisation's key, when the silo needs one, is
/// that check.
async fn confirm_code_change(
    app: &AppHandle,
    purpose: crate::commands::vault::Presence,
) -> Result<(), String> {
    if require_org_key_if_controlled(app, "recovery code").await? {
        return Ok(());
    }
    crate::commands::vault::confirm_lasting_change(app, purpose)
        .await
        .map(|_| ())
}

#[tauri::command(async)]
pub fn recovery_status(app: AppHandle) -> Result<RecoveryStatus, String> {
    let root = vault_dir(&app)?;
    if !has_recovery_code(&root) {
        return Ok(RecoveryStatus::default());
    }
    let created_at = load_recovery_envelope(&root).ok().map(|e| e.created_at);
    Ok(RecoveryStatus {
        enabled: true,
        created_at,
        required: code_required(&root),
    })
}

/// What generating a code produced, and where it did not reach.
///
/// The code is the whole point and is shown once, so this is a struct rather
/// than a bare string: a publish that fails must not be allowed to take the
/// code down with it. It used to, by returning `Err` after the local
/// envelope had already been replaced, which left the silo reporting a
/// recovery code that the user had never seen and the paper copy no longer
/// matching anything.
#[derive(serde::Serialize)]
pub struct GeneratedRecovery {
    pub code: String,
    /// Targets still carrying an older envelope: append-only ones, which are
    /// never asked, and any the publish could not reach. The written code
    /// opens what is on those until they are written again.
    pub unchanged_targets: Vec<String>,
}

/// Without the code.
impl std::fmt::Debug for GeneratedRecovery {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GeneratedRecovery")
            .field("unchanged_targets", &self.unchanged_targets)
            .finish_non_exhaustive()
    }
}

/// Generates a code and returns it, the only time it exists in readable
/// form.
///
/// Nothing derived from it is kept except the envelope, so if the UI fails
/// to show it to the user it is gone, and regenerating is the only remedy.
/// Replacing an existing code is fine and invalidates the old one, which is
/// what someone who thinks their paper copy was seen would want.
#[tauri::command]
pub async fn recovery_generate(app: AppHandle) -> Result<GeneratedRecovery, String> {
    // The second door into an organisation's silo, and the one easy to miss:
    // a new code invalidates the old one, so an employee could regenerate it
    // and cut off the copy in the company safe. Guarding the organisation key
    // against removal while leaving this open would protect nothing.
    let silo = crate::state::unlocked_silo(&app)?;
    confirm_code_change(&app, crate::commands::vault::Presence::RecoveryCode).await?;

    // The silo asked about, not whichever is focused now: a switch during
    // the key check replaced the other silo's code.
    let (dek, kek, root, silo_id) = {
        let state = app.state::<AppState>();
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        let session = sessions.get(&silo.id).ok_or_else(|| {
            crate::err::coded!(
                "err.unlock_before_code",
                "Unlock the silo before creating a recovery code."
            )
            .to_string()
        })?;
        (
            session.dek.clone(),
            session.kek.clone(),
            session.paths.root.clone(),
            session.vault_id,
        )
    };
    // Tagged under the content KEK, which storage never sees: that tag is
    // what lets the other devices tell this envelope from one a bucket
    // writer put there. Argon2id, so on the blocking pool and with no lock.
    let (envelope_kek, envelope_dek) = (kek.clone(), dek.clone());
    let (code, mut envelope) = crate::commands::fido::run_blocking(move || {
        create_recovery_envelope(&envelope_dek, &envelope_kek).map_err(|e| e.to_string())
    })
    .await?;
    // Pinned from here on: the loop below talks to storage, and a silo switch
    // meanwhile would have sent this silo's envelope to the next one's.
    //
    // Dated after any earlier "turned off" and after every code before it,
    // even on a device whose clock is behind the one that made them: the
    // passes drop every code made at or before a "turned off", and keep the
    // newer of two codes. The date is inside the envelope's tags, which
    // `date_after` stamps again; moved by hand, the other devices refused it.
    let mut earliest = load_recovery_envelope(&root)
        .ok()
        .and_then(|e| code_dated_after(&e, &kek, &dek))
        .unwrap_or(0);
    for target in crate::state::targets_for(silo_id) {
        if let Ok(Some(off)) =
            sync::revoked_at(&*target.store, &kek, sync::RECOVERY_MARKER_ID).await
        {
            earliest = earliest.max(off.saturating_add(1));
        }
        // Not one this silo cannot vouch for: a date storage made up would
        // push every code after it into the future.
        if let Ok(Some(stored)) = sync::fetch_recovery_envelope(&*target.store).await
            && let Some(after) = code_dated_after(&stored, &kek, &dek)
        {
            earliest = earliest.max(after);
        }
    }
    envelope.date_after(earliest, &kek, &dek);
    crate::audit::record_off_thread(
        &app,
        silo_id,
        crate::audit::event(crate::audit::codes::RECOVERY_CODE_CHANGED).with("now", "new code"),
    )
    .await?;
    save_recovery_envelope(&root, &envelope).map_err(|e| e.to_string())?;

    // Published to every target that takes writes, because the situation
    // this exists for is a machine that has never seen the vault, and a copy
    // that does not carry the envelope is a copy the code cannot open. Best
    // effort: the code in hand is the thing that must survive, and the next
    // sync pass republishes.
    let unchanged_targets =
        crate::commands::fido::publish_recovery_envelope(silo_id, &envelope).await;
    Ok(GeneratedRecovery {
        code,
        unchanged_targets,
    })
}

/// The date a new code has to come after, from an envelope already made:
/// none when that envelope's date is not one this silo can vouch for.
/// Storage can strip the tags and write any date, and a device before 1.13
/// kept such an envelope on disk too: dated after it, every later code sat
/// at the end of time.
fn code_dated_after(
    envelope: &silentsilo_vault::RecoveryEnvelope,
    kek: &silentsilo_crypto::ContentKek,
    dek: &silentsilo_crypto::MasterDek,
) -> Option<i64> {
    envelope
        .date_is_believable(kek, dek)
        .then(|| envelope.created_at.saturating_add(1))
}

/// Turns recovery off, locally and in the bucket.
///
/// Deleting only the local copy would leave the written-down code working
/// from any other device, the opposite of what someone asking for this
/// wants.
/// Targets the envelope was left on, because they are append-only. Empty is
/// the ordinary answer and means the code is genuinely gone.
#[tauri::command]
pub async fn recovery_disable(app: AppHandle) -> Result<Vec<String>, String> {
    // Pinned: storage is reached below, and the local envelope cleared after
    // it has to be this silo's, not whichever is focused by then.
    let (silo, kek) = crate::state::unlocked_silo_with_kek(&app)?;
    // Enforced here, not only in the UI: without a portable key the code is
    // all that survives losing this computer or its TPM or Secure Enclave.
    if silentsilo_app::flows::has_password(&silo.path) {
        return Err(CODE_REQUIRED_PASSWORD.into());
    }
    if code_required(&silo.path) {
        return Err(CODE_REQUIRED.into());
    }
    // Same reasoning as regenerating: turning recovery off entirely is the
    // blunter version of the same lockout.
    confirm_code_change(&app, crate::commands::vault::Presence::RecoveryOff).await?;
    crate::audit::record_off_thread(
        &app,
        silo.id,
        crate::audit::event(crate::audit::codes::RECOVERY_CODE_CHANGED).with("now", "off"),
    )
    .await?;

    // Storage first, disk second. A recovery envelope in a bucket is what
    // makes the written-down code work from a machine that has never seen
    // the silo, so it is the copy that actually has to go. Clearing the
    // local one first and then failing here reported an error while leaving
    // the code working everywhere it mattered, and `recovery_status` then
    // said recovery was off.
    //
    // Every target: an envelope left on the second one is a written-down
    // code that still opens the silo, which is the opposite of what was just
    // asked for.
    //
    // A marker first, on every copy: a device that still holds the envelope
    // would otherwise publish it again on its next pass. It covers every
    // envelope made up to now. Best effort on an append-only copy, which may
    // refuse to overwrite an earlier marker.
    //
    // After the code held here, but at most half a day ahead: the other
    // devices ignore a marker dated further past their clocks.
    let off_at = sync::recovery_off_date(
        load_recovery_envelope(&silo.path)
            .ok()
            .map(|r| r.created_at),
    );
    let dek = {
        let state = app.state::<AppState>();
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        sessions
            .get(&silo.id)
            .map(|s| s.dek.clone())
            .ok_or_else(|| silentsilo_core::CoreError::VaultLocked.to_string())?
    };
    let mut withheld = Vec::new();
    for target in crate::state::targets_for(silo.id) {
        if let Err(e) = sync::mark_recovery_disabled_by(&*target.store, &kek, &dek, off_at).await
            && target.role.allows_delete()
        {
            return Err(e.to_string());
        }
        if !target.role.allows_delete() {
            withheld.push(target.label);
            continue;
        }
        sync::revoke_recovery_envelope(&*target.store)
            .await
            .map_err(|e| e.to_string())?;
    }
    clear_recovery_envelope(&silo.path);
    Ok(withheld)
}

const WRONG_CODE: &str = crate::err::coded!(
    "err.code_wrong",
    "That recovery code does not match this silo."
);
const NEEDS_UPDATE: &str = crate::err::coded!(
    "err.code_needs_update",
    "This recovery code was set up with a newer version of SilentSilo. Update SilentSilo, then try again."
);

/// Why a code did not open an envelope.
enum CodeRefused {
    Wrong,
    /// A newer app made the envelope. Said as such: reported as a wrong code,
    /// it sent people to doubt the paper they wrote down.
    NeedsUpdate,
}

fn open_envelope(
    envelope: &silentsilo_vault::RecoveryEnvelope,
    code: &str,
) -> Result<silentsilo_crypto::MasterDek, CodeRefused> {
    unwrap_with_code(envelope, code).map_err(|e| match e {
        silentsilo_vault::VaultError::Corrupted(message)
            if message.contains("newer SilentSilo") =>
        {
            CodeRefused::NeedsUpdate
        }
        _ => CodeRefused::Wrong,
    })
}

/// [`open_envelope`] on the blocking pool: the code goes through Argon2id,
/// which would otherwise hold an async worker for the length of it.
async fn open_envelope_blocking(
    envelope: silentsilo_vault::RecoveryEnvelope,
    code: Zeroizing<String>,
) -> Result<Result<silentsilo_crypto::MasterDek, CodeRefused>, String> {
    crate::commands::fido::run_blocking(move || Ok(open_envelope(&envelope, &code))).await
}

/// Opens this device's vault with the code instead of a security key.
///
/// For the case where the vault is still on this machine but the key that
/// unlocks it is not.
#[tauri::command]
pub async fn vault_unlock_with_recovery(
    app: AppHandle,
    _state: State<'_, AppState>,
    code: String,
) -> Result<silentsilo_core::VaultMeta, String> {
    let code = Zeroizing::new(code);
    let root = vault_dir(&app)?;
    // This device's copy first. When it is missing (a device that joined
    // after the code was made) or does not take the code (the code was
    // replaced on another device and this one has not synced since), the
    // copy in storage is tried: that one is current.
    let local = if has_recovery_code(&root) {
        let envelope = load_recovery_envelope(&root).map_err(|e| e.to_string())?;
        Some(open_envelope_blocking(envelope, code.clone()).await?)
    } else {
        None
    };
    let dek = match local {
        Some(Ok(dek)) => dek,
        Some(Err(CodeRefused::NeedsUpdate)) => return Err(NEEDS_UPDATE.into()),
        Some(Err(CodeRefused::Wrong)) | None => {
            // Every copy, ordinary ones first: the code may have been made on
            // a device that writes to other copies than the first. A code a
            // marker on any copy turned off is refused even where its
            // envelope still opens: a never-delete copy keeps that envelope.
            let targets = crate::state::targets_for(silo_id_of(&app)?);
            let stores: Vec<&dyn ObjectStore> = targets.iter().map(|t| &*t.store).collect();
            let stored = sync::stored_recovery_envelopes(&stores).await;
            if stored.is_empty() {
                return Err(if local.is_some() {
                    WRONG_CODE.into()
                } else {
                    crate::err::coded!(
                        "err.no_recovery_code",
                        "No recovery code is set up for this silo."
                    )
                    .into()
                });
            }
            let mut opened = None;
            for envelope in stored {
                let made = envelope.created_at;
                match open_envelope_blocking(envelope, code.clone()).await? {
                    Ok(dek) => {
                        opened = Some((dek, made));
                        break;
                    }
                    Err(CodeRefused::NeedsUpdate) => return Err(NEEDS_UPDATE.into()),
                    Err(CodeRefused::Wrong) => {}
                }
            }
            let Some((dek, made)) = opened else {
                return Err(WRONG_CODE.into());
            };
            let kek = silentsilo_vault::load_kek(&root, &dek).map_err(|e| e.to_string())?;
            if sync::recovery_turned_off_since(&stores, &kek, &dek, made).await {
                return Err(crate::err::coded!(
                    "err.code_turned_off",
                    "That recovery code was turned off. Use a key, or the code made after it."
                )
                .into());
            }
            dek
        }
    };

    // Disk work, the working copy may be restored from its snapshot, so
    // it runs on the blocking pool rather than an async worker.
    crate::commands::fido::run_blocking(move || {
        let creds = crate::state::silo_credentials(&app)?;
        let _opening = crate::state::opening(&app, &root);
        let session = VaultSession::open_with_dek(root, dek).map_err(|e| e.to_string())?;
        if session.vault_id != creds.vault_id {
            return Err(crate::err::coded!(
                "err.code_other_silo",
                "That recovery code opens a different silo."
            )
            .into());
        }

        let vfs = Vfs::new(&session);
        vfs.ensure_initialized().map_err(|e| e.to_string())?;
        let meta = vfs.meta().map_err(|e| e.to_string())?;
        // As every other unlock does: plaintext a crash left behind goes now.
        crate::commands::vault::wipe_open_scratch(&session.paths.root);
        let silo_id = session.vault_id;
        crate::state::open_focused_session(&app, session)?;
        crate::audit::set_unlocked_with_code(&app, silo_id);
        crate::audit::record_in(
            &app,
            silo_id,
            crate::audit::event(crate::audit::codes::RECOVERY_CODE_USED),
        )?;
        crate::audit::record_in(
            &app,
            silo_id,
            crate::audit::event(crate::audit::codes::UNLOCKED)
                .with("by", crate::audit::VIA_RECOVERY_CODE),
        )?;
        Ok(meta)
    })
    .await
}

/// Rebuilds this device's copy of a silo from its storage, in place: the
/// answer when both encrypted snapshots of the local database are damaged
/// and unlock has nothing left to open. The blobs on disk are ciphertext
/// keyed from the records, so they stay; everything derived is replaced,
/// and the device comes back with a fresh identity, as any rebuild does.
/// Unpushed local changes do not survive, which the caller warns about.
/// The session is not opened here: the caller unlocks normally afterwards,
/// through the same path as any other unlock.
#[tauri::command]
pub async fn vault_repair_from_storage(
    app: AppHandle,
    state: State<'_, AppState>,
    silo_id: String,
    code: String,
    allow_retired: Option<bool>,
) -> Result<(), String> {
    let code = Zeroizing::new(code);
    let silo_id = uuid::Uuid::parse_str(&silo_id).map_err(|e| e.to_string())?;
    let silo = crate::state::silo_by_id(&app, silo_id)?;
    let root = silo.path.clone();

    // A half-open session would hold the files about to be replaced.
    let _ = state.close_session(silo.id);

    // The first copy that answers with a manifest decides. Nothing local is
    // trusted: this runs precisely because the local state will not open.
    let targets = crate::state::targets_for(silo.id);
    let mut store = None;
    for target in &targets {
        if let Ok(Some(manifest)) = sync::read_manifest(&*target.store).await {
            if manifest.vault_id != silo.id {
                return Err(crate::err::coded!(
                    "err.storage_other_silo",
                    "That backup storage holds a different silo."
                )
                .into());
            }
            store = Some(&*target.store);
            break;
        }
    }
    let Some(store) = store else {
        return Err(crate::err::coded!(
            "err.no_storage_reached",
            "No backup storage for this silo could be reached."
        )
        .into());
    };

    // The code has to open the silo before anything local is touched.
    let join = silentsilo_app::flows::recovery_join_begin(store, &code).await?;
    crate::commands::sync::stop_if_retired(&join, allow_retired)?;
    let _opening = crate::state::opening(&app, &root);

    // And the local copy has to be really unreadable. Asked with the key the
    // code just produced: a copy that opens is one to unlock, not to throw
    // away with whatever it holds that storage does not.
    {
        let root = root.clone();
        let dek = join.dek().clone();
        let opens = crate::commands::fido::run_blocking(move || {
            let Ok(session) = VaultSession::open_with_dek(root, dek) else {
                return Ok(false);
            };
            if let Err(e) = session.seal_for_lock() {
                crate::diagnostics::warn("repair", format_args!("local snapshot failed: {e}"));
            }
            let paths = session.paths.clone();
            drop(session);
            silentsilo_vault::wipe_plaintext_working_copy(&paths);
            Ok(true)
        })
        .await?;
        if opens {
            return Err(
                "This silo's copy on this computer still opens, so nothing was replaced. \
                 Unlock it with the recovery code instead."
                    .into(),
            );
        }
    }

    // From here local state is replaced. Blobs and the silo folder stay.
    let device_secret = {
        use rand::RngCore;
        let mut bytes = [0u8; 32];
        rand::rng().fill_bytes(&mut bytes);
        hex::encode(bytes)
    };
    // The damaged snapshots go first: what follows writes new ones in their
    // place, and a leftover one would be the file unlock tries next time.
    {
        let root = root.clone();
        crate::commands::fido::run_blocking(move || {
            let paths = silentsilo_vault::VaultPaths::new(root);
            let _ = std::fs::remove_file(paths.db_enc_path());
            let _ = std::fs::remove_file(paths.db_enc_backup_path());
            let _ = std::fs::remove_file(paths.db_enc_staged_path());
            Ok(())
        })
        .await?
    };
    // Saved before the rebuild, as the joins do: the rebuild retires the
    // secret once a published key opens this copy, and a save after it put
    // the secret back.
    silentsilo_vault::save_credentials(&silentsilo_vault::LocalVaultAuth {
        vault_id: silo.id,
        device_secret: device_secret.clone(),
    })
    .map_err(|e| e.to_string())?;
    // The rebuild is the same one a join does, through the same function:
    // the content key, the published key envelopes with nothing trusted that
    // storage could have planted, and the recovery envelope.
    let session =
        crate::commands::sync::provision_joined_silo(store, &join, root.clone(), &device_secret)
            .await?;

    // The same plan a join follows: snapshot plus tail on a compacted silo,
    // the whole log otherwise.
    let handle = app.clone();
    let plan = sync::fetch_join_plan_reporting(store, join.dek(), &mut move |done, total| {
        let _ = handle.emit(
            "join-progress",
            crate::commands::sync::JoinProgress {
                fetched: done,
                total,
                building: false,
            },
        );
    })
    .await
    .map_err(|e| e.to_string())?;
    let _ = app.emit(
        "join-progress",
        crate::commands::sync::JoinProgress::building(),
    );

    crate::commands::fido::run_blocking(move || {
        let mut session = session;
        plan.apply(&mut session.conn).map_err(|e| e.to_string())?;
        session.seal_for_lock().map_err(|e| e.to_string())?;
        // Left locked: the caller unlocks normally next, and until then no
        // plaintext may outlive this call.
        let paths = session.paths.clone();
        drop(session);
        silentsilo_vault::wipe_plaintext_working_copy(&paths);
        Ok(())
    })
    .await
}

/// Rebuilds the vault on a machine that has never seen it, using only the
/// code and the bucket.
///
/// This is what the recovery code is really for. Unlocking a vault that is
/// still on this disk is the mild case; the one people actually hit is a
/// dead laptop and a lost key, where nothing survives except what is in
/// storage and what was written on paper.
#[tauri::command]
pub async fn vault_join_with_recovery(
    app: AppHandle,
    state: State<'_, AppState>,
    config: crate::commands::storage::StoreConfigInput,
    code: String,
    name: String,
    location: Option<String>,
    allow_retired: Option<bool>,
) -> Result<silentsilo_core::VaultMeta, String> {
    let code = Zeroizing::new(code);
    let described = crate::commands::storage::describe(config, None)?;
    let store = &described.store;

    // Nothing local is touched yet: the bucket has to hold a silo, that silo
    // has to have a published code, and the code has to open it.
    let join = silentsilo_app::flows::recovery_join_begin(&**store, &code).await?;
    crate::commands::sync::stop_if_retired(&join, allow_retired)?;
    finish_join(
        app,
        state,
        described,
        join,
        name,
        location,
        JoinedWith::Code,
    )
    .await
}

/// What opened a join made with something typed: the recovery code or the
/// unlock password.
pub(crate) enum JoinedWith {
    Code,
    Password,
}

/// Everything a join with the code or the password does once the credential
/// opened the silo in storage: the same steps, so the two cannot drift.
pub(crate) async fn finish_join(
    app: AppHandle,
    state: State<'_, AppState>,
    described: crate::commands::storage::Described,
    join: silentsilo_app::flows::RecoveryJoin,
    name: String,
    location: Option<String>,
    with: JoinedWith,
) -> Result<silentsilo_core::VaultMeta, String> {
    let s3_config = described.config.clone();
    let store = &described.store;

    // Local state starts here. Everything above could fail without leaving
    // anything behind, and everything below is undone if it fails, so the
    // retry is not refused over a half-made silo.
    let joined = crate::commands::silo::register_joined_silo(&app, join.vault_id, &name, location)?;
    let mut cleanup = crate::commands::silo::JoinCleanup::new(&app, &joined);
    let entry = joined.entry;
    let root = entry.path.clone();
    let _opening = crate::state::opening(&app, &root);

    let device_secret = {
        use rand::RngCore;
        let mut bytes = [0u8; 32];
        rand::rng().fill_bytes(&mut bytes);
        hex::encode(bytes)
    };
    silentsilo_vault::save_credentials(&silentsilo_vault::LocalVaultAuth {
        vault_id: join.vault_id,
        device_secret: device_secret.clone(),
    })
    .map_err(|e| e.to_string())?;
    cleanup.wrote_credentials();
    silentsilo_vault::save_s3_config(join.vault_id, &s3_config).map_err(|e| e.to_string())?;
    cleanup.wrote_storage();
    described.adopt().await?;

    // The published key envelopes come down with it, so the security keys
    // still in the user's possession keep working on this machine. No key
    // was touched here, so none of them proved anything: every `policy` they
    // claim is cleared. See `provision_joined_silo`.
    let session =
        crate::commands::sync::provision_joined_silo(&**store, &join, root.clone(), &device_secret)
            .await?;
    crate::commands::silo::adopt_joined_silo(&app, &state, entry)?;

    // The same plan the key-based join follows, through the same function,
    // so the two cannot drift: a compacted silo starts from its snapshot,
    // because replaying what is left of the log onto an empty tree rebuilds
    // the tail of the history and nothing before it. Recovery is the path
    // where a silently partial result is worst, since there is nothing left
    // to compare it against.
    let handle = app.clone();
    let plan = sync::fetch_join_plan_reporting(&**store, join.dek(), &mut move |done, total| {
        let _ = handle.emit(
            "join-progress",
            crate::commands::sync::JoinProgress {
                fetched: done,
                total,
                building: false,
            },
        );
    })
    .await
    .map_err(|e| e.to_string())?;
    let _ = app.emit(
        "join-progress",
        crate::commands::sync::JoinProgress::building(),
    );

    // Replayed while the session is still owned here, before it enters the
    // shared map. It used to be inserted first and re-borrowed for the
    // replay, which held the sessions mutex for the whole restore and let
    // the background sync see a half-replayed silo. On the blocking pool,
    // because replaying a long history is sustained database work.
    let session = crate::commands::fido::run_blocking(move || {
        let mut session = session;
        plan.apply(&mut session.conn).map_err(|e| e.to_string())?;
        session.backup_locally().map_err(|e| e.to_string())?;
        Ok(session)
    })
    .await?;
    // Whole and saved: from here a failure leaves a silo that opens.
    cleanup.done();
    crate::commands::fido::run_blocking(move || {
        let meta = Vfs::new(&session).meta().map_err(|e| e.to_string())?;
        let silo_id = session.vault_id;
        crate::state::open_focused_session(&app, session)?;
        match with {
            // Opened by the code, as an unlock with it is: the keys that came
            // down with the join may be the ones that were lost.
            JoinedWith::Code => crate::audit::set_unlocked_with_code(&app, silo_id),
            JoinedWith::Password => crate::audit::set_unlocked_with_password(&app, silo_id),
        }
        Ok(meta)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use silentsilo_vault::StoredFidoCredential;

    fn key(id: &str, platform: bool) -> StoredFidoCredential {
        StoredFidoCredential {
            kind: silentsilo_vault::KIND_FIDO2.into(),
            derivation: silentsilo_vault::DERIVATION_HMAC_V1.into(),
            policy: String::new(),
            credential_id: id.into(),
            public_key: "3059".into(),
            key_slot: 0,
            rp_id: "silentsilo.com".into(),
            label: String::new(),
            wrapped_dek: "00".into(),
            platform,
            revoked: false,
            unconfirmed: false,
            followed: false,
        }
    }

    fn keys(keys: Vec<StoredFidoCredential>) -> StoredFidoKeys {
        StoredFidoKeys { keys }
    }

    fn now() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64
    }

    /// An envelope of a silo with these keys, dated as asked and tagged.
    fn envelope(
        kek: &silentsilo_crypto::ContentKek,
        dek: &silentsilo_crypto::MasterDek,
        created_at: i64,
    ) -> silentsilo_vault::RecoveryEnvelope {
        let (_, mut envelope) = create_recovery_envelope(dek, kek).unwrap();
        envelope.created_at = created_at;
        envelope.authenticate(kek, dek);
        envelope
    }

    #[test]
    fn a_code_of_this_silo_dates_the_next_one() {
        let (kek, dek) = (
            silentsilo_crypto::generate_content_kek(),
            silentsilo_crypto::generate_dek(),
        );
        let at = now();
        assert_eq!(
            code_dated_after(&envelope(&kek, &dek, at), &kek, &dek),
            Some(at + 1)
        );
    }

    #[test]
    fn an_untagged_envelope_dated_at_the_end_of_time_does_not_date_the_next_code() {
        let (kek, dek) = (
            silentsilo_crypto::generate_content_kek(),
            silentsilo_crypto::generate_dek(),
        );
        let mut planted = envelope(&kek, &dek, i64::MAX);
        planted.auth = None;
        planted.auth_dek = None;
        assert_eq!(code_dated_after(&planted, &kek, &dek), None);
    }

    #[test]
    fn a_tagged_envelope_dated_months_ahead_does_not_date_the_next_code() {
        let (kek, dek) = (
            silentsilo_crypto::generate_content_kek(),
            silentsilo_crypto::generate_dek(),
        );
        let ahead = envelope(&kek, &dek, now() + 90 * 86_400);
        assert_eq!(code_dated_after(&ahead, &kek, &dek), None);
    }

    #[test]
    fn a_silo_opened_only_by_windows_hello_keeps_its_code() {
        let hello = keys(vec![key("aa", true), key("bb", true)]);
        assert!(!has_portable_key(Some(&hello)));
    }

    #[test]
    fn a_portable_key_lets_the_code_go() {
        let mixed = keys(vec![key("aa", true), key("bb", false)]);
        assert!(has_portable_key(Some(&mixed)));
        assert!(has_portable_key(Some(&keys(vec![key("cc", false)]))));
    }

    #[test]
    fn a_retired_portable_key_does_not_count() {
        let mut stick = key("bb", false);
        stick.revoked = true;
        assert!(!has_portable_key(Some(&keys(vec![key("aa", true), stick]))));
    }

    #[test]
    fn a_portable_key_taken_in_from_storage_and_never_used_does_not_count() {
        let mut planted = key("bb", false);
        planted.unconfirmed = true;
        assert!(!has_portable_key(Some(&keys(vec![
            key("aa", true),
            planted
        ]))));
    }

    #[test]
    fn a_portable_key_this_build_cannot_unlock_with_does_not_count() {
        // A kind no build knows: not usable here, whatever it claims.
        let mut unknown = key("bb", false);
        unknown.kind = "some-future-kind".into();
        assert!(!has_portable_key(Some(&keys(vec![
            key("aa", true),
            unknown
        ]))));
    }

    #[test]
    fn keys_that_will_not_load_keep_the_code() {
        assert!(!has_portable_key(None));
        let dir = tempfile::tempdir().unwrap();
        assert!(code_required(dir.path()));
    }

    #[test]
    fn a_hello_only_silo_without_a_code_is_warned_about_until_it_has_one() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let hello = keys(vec![key("aa", true)]);
        silentsilo_vault::save_fido_keys(root, &hello, silentsilo_vault::Authority::Machine)
            .unwrap();
        assert!(without_a_way_back(root));

        let code = root.join("keys").join("recovery.json");
        std::fs::write(&code, b"{}").unwrap();
        assert!(!without_a_way_back(root));

        std::fs::remove_file(&code).unwrap();
        let mixed = keys(vec![key("aa", true), key("bb", false)]);
        silentsilo_vault::save_fido_keys(root, &mixed, silentsilo_vault::Authority::Machine)
            .unwrap();
        assert!(!without_a_way_back(root));
    }
}
