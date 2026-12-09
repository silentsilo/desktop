//! The unlock password on this computer: set, changed and removed, unlocked
//! and joined with, and typed again where a key would be touched on a
//! computer that has none.
//!
//! The rules are core's (`silentsilo_app::flows`, `confirmation_for`); this
//! is the command layer and the window's part of the ceremony. The password
//! arrives as a `String` over IPC and goes into `Zeroizing` at once; it is
//! never logged, cloned into state or kept past the call.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use silentsilo_app::flows;
use silentsilo_store::ObjectStore;
use silentsilo_vault::password::{PasswordStrength, assess_password, load_password_envelope};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::commands::fido::run_blocking;
use crate::commands::vault::Presence;
use crate::state::{AppState, PasswordAsk, vault_dir};

/// Whether one of the silo's keys is proven on this computer: enrolled or
/// unlocked with here. A key taken in from storage and never used here does
/// not count, so a computer that joined with the password is asked for the
/// password, not for a key it may never have seen.
pub(crate) fn usable_key_here(root: &std::path::Path) -> bool {
    silentsilo_vault::load_fido_keys(root).is_ok_and(|keys| keys.usable().any(|k| !k.unconfirmed))
}

/// What this computer can confirm an action with, for core's
/// `confirmation_for`. On a silo without a password any keys file counts,
/// as before passwords: the key check then asks for a usable key, and
/// refuses when none is left or the file cannot be read, rather than the
/// change going through with nothing asked.
pub(crate) fn device_means(root: &std::path::Path) -> silentsilo_app::DeviceMeans {
    let password = flows::has_password(root);
    let usable_key =
        usable_key_here(root) || (!password && silentsilo_vault::is_fido_enrolled(root));
    silentsilo_app::DeviceMeans {
        usable_key,
        password,
    }
}

/// Whether a confirmation on this computer is the password typed again.
pub(crate) fn confirms_with_password(root: &std::path::Path) -> bool {
    let means = device_means(root);
    !means.usable_key && means.password
}

/// How long a silo's first password, typed while the silo is being made,
/// counts for the changes that follow it (its recovery code, its first
/// copy). Nowhere else: an unlock or a confirmation starts no such window.
pub(crate) const PASSWORD_GRACE: Duration = Duration::from_secs(120);

/// One password check at a time, unlock, join and confirmation alike: two
/// at once would both pass the wait before either counted.
static CHECKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const ASK_BUSY: &str = crate::err::coded!(
    "err.password_ask_busy",
    "SilentSilo is already asking for the password. Answer that first."
);

static NEXT_ASK: AtomicU64 = AtomicU64::new(1);

/// How long the window has to answer before the action is dropped.
const ASK_FOR: Duration = Duration::from_secs(180);
/// Wrong answers to one question before the action is refused.
const ASK_TRIES: u32 = 3;

const ASK_CANCELLED: &str = crate::err::coded!(
    "err.password_ask_cancelled",
    "The password was not given, so nothing changed."
);

/// Asks the window for the unlock password and checks it against the open
/// silo, for `purpose`. The counterpart of a key touch on a computer with
/// no key: the window shows a dialog while this waits.
pub(crate) async fn ask_password(app: &AppHandle, purpose: &Presence) -> Result<(), String> {
    let state = app.state::<AppState>();
    let silo = crate::state::focused_id(&state)?;
    let root = vault_dir(app)?;
    let done = |app: &AppHandle, id: u64| {
        let _ = app.emit("password-confirm-done", id);
    };
    for attempt in 0..ASK_TRIES {
        // The wrong answers count with the unlock's, and wait as it does.
        let left = wait_left(&load_tries(app, silo));
        if left > 0 {
            return Err(waiting_error(left));
        }
        let id = NEXT_ASK.fetch_add(1, Ordering::Relaxed);
        let (answer, waiting) = tokio::sync::oneshot::channel();
        {
            // A second question while one is open is refused: a program that
            // clicks Fill must not swap the question the person is answering.
            let mut slot = crate::state::lock_recovering(&state.password_ask);
            if slot.as_ref().is_some_and(|ask| !ask.answer.is_closed()) {
                return Err(ASK_BUSY.into());
            }
            *slot = Some(PasswordAsk { id, silo, answer });
        }
        let _ = app.emit(
            "password-confirm",
            serde_json::json!({
                "id": id,
                "prompt": purpose.password_prompt().into_json(),
                "retry": attempt > 0,
            }),
        );
        let password = match tokio::time::timeout(ASK_FOR, waiting).await {
            Ok(Ok(Some(password))) => password,
            _ => {
                let mut slot = crate::state::lock_recovering(&state.password_ask);
                if slot.as_ref().is_some_and(|ask| ask.id == id) {
                    *slot = None;
                }
                drop(slot);
                done(app, id);
                return Err(ASK_CANCELLED.into());
            }
        };
        // The keys are read once the answer is in: a silo locked meanwhile
        // has none, and the answer counts for nothing.
        let Some((dek, kek)) = session_keys(&state, silo) else {
            done(app, id);
            return Err(silentsilo_core::CoreError::VaultLocked.to_string());
        };
        let checked = {
            let _one = CHECKING.lock().await;
            let root = root.clone();
            run_blocking(move || flows::check_password(&root, &password, &kek, &dek)).await
        };
        match checked {
            Ok(()) => {
                done(app, id);
                save_tries(app, silo, &Tries::default());
                // The answer was for the silo on screen when it was asked,
                // and that silo is still open.
                if crate::state::focused_id(&state)? != silo {
                    return Err(crate::commands::vault::FOCUS_CHANGED.into());
                }
                if session_keys(&state, silo).is_none() {
                    return Err(silentsilo_core::CoreError::VaultLocked.to_string());
                }
                return Ok(());
            }
            Err(e) if flows::is_wrong_password(&e) => {
                note_wrong(app, silo);
                if attempt + 1 < ASK_TRIES {
                    continue;
                }
                done(app, id);
                return Err(e);
            }
            Err(e) => {
                done(app, id);
                return Err(e);
            }
        }
    }
    Err(ASK_CANCELLED.into())
}

/// The open silo's keys, or `None` once it is locked.
fn session_keys(
    state: &AppState,
    silo: Uuid,
) -> Option<(silentsilo_crypto::MasterDek, silentsilo_crypto::ContentKek)> {
    let sessions = crate::state::lock_recovering(&state.sessions);
    sessions
        .get(&silo)
        .map(|session| (session.dek.clone(), session.kek.clone()))
}

/// The window's answer to a `password-confirm`: the password, or `None` for
/// cancel. An answer to a question no longer open is ignored.
#[tauri::command]
pub fn password_confirm_answer(state: State<AppState>, id: u64, password: Option<String>) {
    let password = password.map(Zeroizing::new);
    let mut slot = crate::state::lock_recovering(&state.password_ask);
    if slot.as_ref().is_some_and(|ask| ask.id == id)
        && let Some(ask) = slot.take()
    {
        let _ = ask.answer.send(password);
    }
}

const LAST_WAY_IN: &str = crate::err::coded!(
    "err.password_last_way_in",
    "The password is this silo's only way in besides the recovery code. Add a key first."
);

pub(crate) const NEEDS_RECOVERY: &str = crate::err::coded!(
    "err.password_needs_recovery",
    "Create a recovery code first. It is the way back if the password is forgotten."
);

#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct PasswordStatus {
    /// The silo has an unlock password on this computer.
    pub set: bool,
    /// Unix seconds.
    pub created_at: Option<i64>,
    /// Removing it is allowed: a key opens the silo here.
    pub removable: bool,
    /// A confirmation here is the password typed again, not a key.
    pub confirms_with_password: bool,
    /// An organisation administers the silo: a password needs its key.
    pub organisation: bool,
}

#[tauri::command(async)]
pub fn password_status(app: AppHandle) -> Result<PasswordStatus, String> {
    let root = vault_dir(&app)?;
    let envelope = load_password_envelope(&root).ok();
    let keys = silentsilo_vault::load_fido_keys(&root).ok();
    Ok(PasswordStatus {
        set: envelope.is_some(),
        created_at: envelope.map(|e| e.created_at),
        removable: usable_key_here(&root) && flows::key_opens_here(&root),
        confirms_with_password: confirms_with_password(&root),
        organisation: keys.is_some_and(|k| k.is_org_controlled()),
    })
}

/// The words a new password is checked against: the silo's name, its keys'
/// labels and this computer's name.
fn context_for(root: &std::path::Path, silo_name: &str) -> Vec<String> {
    let computer = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_default();
    flows::password_context(root, silo_name, &[&computer])
}

#[derive(serde::Serialize)]
pub struct Assessment {
    /// `refused`, `weak` (accepted after the warning is confirmed) or `strong`.
    pub strength: &'static str,
    pub guesses_log10: f64,
    /// zxcvbn's own words, in English. The window shows its own text first.
    pub warning: Option<String>,
    pub suggestions: Vec<String>,
    /// Empty, too long, a space at either end or a control character.
    pub malformed: bool,
}

/// The live meter: what the floor says about `password`, as it is typed.
/// The same check `password_set` enforces.
#[tauri::command(async)]
pub fn password_assess(app: AppHandle, password: String) -> Result<Assessment, String> {
    let password = Zeroizing::new(password);
    let silo = crate::state::active_silo(&app)?;
    let context = context_for(&silo.path, &silo.name);
    let inputs: Vec<&str> = context.iter().map(String::as_str).collect();
    let malformed = silentsilo_vault::password::check_password_shape(&password).is_err();
    let assessed = assess_password(&password, &inputs);
    Ok(Assessment {
        strength: match assessed.strength {
            PasswordStrength::Refused => "refused",
            PasswordStrength::Weak => "weak",
            PasswordStrength::Strong => "strong",
        },
        guesses_log10: assessed.guesses_log10,
        warning: assessed.warning,
        suggestions: assessed.suggestions,
        malformed,
    })
}

/// Sets the unlock password, or changes it. `confirmed_weak` is the tick on
/// the warning a password in the middle tier shows.
///
/// A change is a lasting one, asked for as core's matrix says: a key touch
/// on a computer with a key, the current password typed again on one
/// without. The first password on a silo just created, with nothing to
/// confirm with yet, asks for nothing. On an organisation's silo, one of its
/// keys is the check.
#[tauri::command]
pub async fn password_set(
    app: AppHandle,
    password: String,
    confirmed_weak: bool,
) -> Result<(), String> {
    let password = Zeroizing::new(password);
    let _sync = crate::commands::sync::hold_sync(&app).await?;
    // A silo just created has its session only after this.
    crate::commands::fido::ensure_session_for_first_way_in(&app).await?;
    let silo = crate::state::unlocked_silo(&app)?;
    let root = silo.path.clone();
    let was_set = flows::has_password(&root);
    let fresh = app.state::<AppState>().unlocked(silo.id) == silentsilo_app::Unlocked::Fresh;
    // A first password needs the recovery code beside it, asked before
    // anything is touched. A silo being made gets its code in the next step.
    if !was_set && !fresh && !silentsilo_vault::has_recovery_code(&root) {
        return Err(NEEDS_RECOVERY.into());
    }
    let keys = silentsilo_vault::load_fido_keys(&root).ok();
    let proof = match keys.as_ref() {
        Some(keys) if keys.is_org_controlled() => Some(
            crate::commands::fido::prove_organisation_key(&app, keys, "unlock password").await?,
        ),
        _ => {
            crate::commands::vault::confirm_lasting_change(&app, Presence::PasswordChange).await?;
            None
        }
    };

    let (dek, kek) = {
        let state = app.state::<AppState>();
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        let session = sessions
            .get(&silo.id)
            .ok_or_else(|| silentsilo_core::CoreError::VaultLocked.to_string())?;
        (session.dek.clone(), session.kek.clone())
    };
    let targets = crate::state::targets_for(silo.id);
    let stores: Vec<&dyn ObjectStore> = targets.iter().map(|t| &*t.store).collect();
    let context = context_for(&root, &silo.name);
    let authority = match proof.as_ref() {
        Some(proof) => silentsilo_vault::Authority::Organisation(proof),
        None => silentsilo_vault::Authority::Machine,
    };
    // Recorded first, as a key change is: a change the log could not take is
    // not made.
    crate::audit::record_off_thread(
        &app,
        silo.id,
        crate::audit::event(crate::audit::codes::PASSWORD_SET)
            .with("now", if was_set { "changed" } else { "set" }),
    )
    .await?;
    flows::set_unlock_password(
        flows::OpenSilo {
            root: &root,
            vault_id: silo.id,
            dek: &dek,
            kek: &kek,
        },
        &stores,
        &password,
        &context,
        confirmed_weak,
        authority,
    )
    .await?;
    // A silo just made, opened with nothing: typing its first password is
    // the owner proving they are here, as an unlock with it would be.
    if fresh && !was_set {
        let state = app.state::<AppState>();
        state.set_unlocked(silo.id, silentsilo_app::Unlocked::Password);
        crate::state::lock_recovering(&state.first_password_at)
            .insert(silo.id, std::time::Instant::now());
    }
    // Published by the next pass, at once rather than at the next tick.
    app.state::<AppState>().sync_kick.notify_one();
    Ok(())
}

/// Removes the unlock password from every copy and from this computer.
/// Refused while no key opens the silo here: a silo keeps a key or a
/// password on top of the recovery code. Returns the copies the envelope
/// stays on because they are append-only.
#[tauri::command]
pub async fn password_remove(app: AppHandle) -> Result<Vec<String>, String> {
    let _sync = crate::commands::sync::hold_sync(&app).await?;
    let (silo, kek) = crate::state::unlocked_silo_with_kek(&app)?;
    if !flows::has_password(&silo.path) {
        return Ok(Vec::new());
    }
    // Asked before anything is typed: without a key it can use here, this
    // computer would be left with only the recovery code.
    let key_here = usable_key_here(&silo.path) && flows::key_opens_here(&silo.path);
    if !key_here {
        return Err(LAST_WAY_IN.into());
    }
    crate::commands::vault::confirm_lasting_change(&app, Presence::PasswordRemove).await?;
    let targets = crate::state::every_target_for(silo.id)?;
    let pairs: Vec<(&dyn ObjectStore, bool)> = targets
        .iter()
        .map(|t| (&*t.store, t.role.allows_delete()))
        .collect();
    crate::audit::record_off_thread(
        &app,
        silo.id,
        crate::audit::event(crate::audit::codes::PASSWORD_REMOVED),
    )
    .await?;
    let dek = {
        let state = app.state::<AppState>();
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        sessions
            .get(&silo.id)
            .map(|s| s.dek.clone())
            .ok_or_else(|| silentsilo_core::CoreError::VaultLocked.to_string())?
    };
    flows::remove_unlock_password_by(&silo.path, &kek, &dek, &pairs, key_here).await?;
    Ok(targets
        .iter()
        .filter(|t| !t.role.allows_delete())
        .map(|t| t.label.clone())
        .collect())
}

/// Wrong passwords in a row before the next try waits, and how long.
const FREE_TRIES: u32 = 5;
const WAITS: [i64; 3] = [30, 60, 300];

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct Tries {
    wrong: u32,
    /// Unix seconds.
    until: i64,
}

fn tries_path(app: &AppHandle, silo: Uuid) -> Result<std::path::PathBuf, String> {
    Ok(crate::state::app_data_dir(app)?
        .join("unlock-tries")
        .join(format!("{silo}.json")))
}

fn load_tries(app: &AppHandle, silo: Uuid) -> Tries {
    tries_path(app, silo)
        .ok()
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_tries(app: &AppHandle, silo: Uuid, tries: &Tries) {
    if let Ok(path) = tries_path(app, silo) {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(bytes) = serde_json::to_vec(tries) {
            let _ = std::fs::write(path, bytes);
        }
    }
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Seconds left to wait, never more than the longest wait: a clock moved
/// back after a wrong try must not lock the password out for hours.
fn wait_left(tries: &Tries) -> i64 {
    (tries.until - now()).clamp(0, WAITS[WAITS.len() - 1])
}

/// One more wrong password on `silo`.
fn note_wrong(app: &AppHandle, silo: Uuid) {
    let wrong = load_tries(app, silo).wrong.saturating_add(1);
    save_tries(
        app,
        silo,
        &Tries {
            wrong,
            until: now() + wait_after(wrong),
        },
    );
}

/// How long to wait after `wrong` wrong passwords in a row.
fn wait_after(wrong: u32) -> i64 {
    if wrong < FREE_TRIES {
        return 0;
    }
    let step = (wrong - FREE_TRIES) as usize;
    WAITS[step.min(WAITS.len() - 1)]
}

fn waiting_error(seconds: i64) -> String {
    crate::err::coded_with(
        "err.password_wait",
        format!("Too many wrong passwords. Wait {seconds} s, then try again."),
        &[("seconds", &seconds)],
    )
}

/// Unlocks the focused silo with the unlock password.
///
/// After five wrong passwords each try waits, longer each time (30 seconds,
/// a minute, five minutes), and the count survives a restart. That stops
/// someone at the keyboard, nobody who copied the envelope: the floor and
/// Argon2id are what stand against that.
#[tauri::command]
pub async fn vault_unlock_with_password(
    app: AppHandle,
    password: String,
) -> Result<silentsilo_core::VaultMeta, String> {
    let password = Zeroizing::new(password);
    let silo = crate::state::active_silo(&app)?;
    let root = silo.path.clone();
    let _one = CHECKING.lock().await;
    let left = wait_left(&load_tries(&app, silo.id));
    if left > 0 {
        return Err(waiting_error(left));
    }

    let opened = {
        let (root, password) = (root.clone(), password.clone());
        let app = app.clone();
        run_blocking(move || {
            let _opening = crate::state::opening(&app, &root);
            Ok(flows::open_with_password(root, &password, silo.id))
        })
        .await?
    };
    // Changed on another computer since this one last synced: the copy in
    // storage is the current one.
    let opened = match opened {
        Err(e) if flows::is_wrong_password(&e) => match stored_envelope(&app).await {
            Some((envelope, marker)) => {
                let (root, password) = (root.clone(), password.clone());
                let app = app.clone();
                run_blocking(move || {
                    let _opening = crate::state::opening(&app, &root);
                    Ok(flows::open_with_stored_password(
                        root,
                        &envelope,
                        &password,
                        silo.id,
                        marker.as_deref(),
                    ))
                })
                .await?
                .map_err(|_| e)
            }
            None => Err(e),
        },
        other => other,
    };
    let (session, meta) = match opened {
        Ok(opened) => opened,
        Err(e) => {
            if flows::is_wrong_password(&e) {
                note_wrong(&app, silo.id);
            }
            return Err(e);
        }
    };
    save_tries(&app, silo.id, &Tries::default());

    run_blocking(move || {
        let silo_id = session.vault_id;
        crate::state::open_focused_session(&app, session)?;
        crate::audit::set_unlocked_with_password(&app, silo_id);
        crate::audit::record_in(
            &app,
            silo_id,
            crate::audit::event(crate::audit::codes::UNLOCKED)
                .with("by", crate::audit::VIA_PASSWORD),
        )?;
        crate::commands::recovery::warn_if_without_a_way_back(&app, &root);
        Ok(meta)
    })
    .await
}

/// The envelope the focused silo's storage holds, when one is there, with
/// that store's removal marker.
async fn stored_envelope(
    app: &AppHandle,
) -> Option<(
    silentsilo_vault::password::PasswordEnvelope,
    Option<Vec<u8>>,
)> {
    use silentsilo_sync::unlock_password::{
        StoredPassword, fetch_password_envelope, removal_marker_bytes,
    };
    // Every copy, ordinary ones first: the password may have been changed
    // on a device that writes to other copies. The newest envelope, with
    // the removal marker of its own copy, or else the first found on any:
    // markers are passed between copies, so one found anywhere counts.
    let mut newest: Option<(
        silentsilo_vault::password::PasswordEnvelope,
        Option<Vec<u8>>,
    )> = None;
    let mut any_marker: Option<Vec<u8>> = None;
    for target in crate::state::targets_for(crate::state::active_silo(app).ok()?.id) {
        // A copy whose marker cannot be read (down, unplugged) is passed
        // over: its envelope is not tried, and the others still are.
        let Ok(marker) = removal_marker_bytes(&*target.store).await else {
            continue;
        };
        if any_marker.is_none() {
            any_marker.clone_from(&marker);
        }
        if let Ok(StoredPassword::Envelope(envelope)) =
            fetch_password_envelope(&*target.store).await
            && newest
                .as_ref()
                .is_none_or(|(held, _)| envelope.created_at > held.created_at)
        {
            newest = Some((envelope, marker));
        }
    }
    let (envelope, marker) = newest?;
    Some((envelope, marker.or(any_marker)))
}

/// Sets this computer up with a silo from its storage, opened with the
/// unlock password. The tags on the envelope are checked before anything
/// local is made.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn vault_join_with_password(
    app: AppHandle,
    state: State<'_, AppState>,
    config: crate::commands::storage::StoreConfigInput,
    password: String,
    name: String,
    location: Option<String>,
    allow_retired: Option<bool>,
) -> Result<silentsilo_core::VaultMeta, String> {
    let password = Zeroizing::new(password);
    let described = crate::commands::storage::describe(config, None)?;
    // Counted against the silo the storage holds, so a join is no way around
    // the unlock's wait.
    let vault_id = silentsilo_sync::read_manifest(&*described.store)
        .await
        .ok()
        .flatten()
        .map(|m| m.vault_id);
    let _one = CHECKING.lock().await;
    if let Some(id) = vault_id {
        let left = wait_left(&load_tries(&app, id));
        if left > 0 {
            return Err(waiting_error(left));
        }
    }
    let join = match flows::password_join_begin(&*described.store, &password).await {
        Ok(join) => join,
        Err(e) => {
            if let Some(id) = vault_id
                && flows::is_wrong_password(&e)
            {
                note_wrong(&app, id);
            }
            return Err(e);
        }
    };
    if let Some(id) = vault_id {
        save_tries(&app, id, &Tries::default());
    }
    crate::commands::sync::stop_if_retired(&join, allow_retired)?;
    crate::commands::recovery::finish_join(
        app,
        state,
        described,
        join,
        name,
        location,
        crate::commands::recovery::JoinedWith::Password,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(id: &str, unconfirmed: bool) -> silentsilo_vault::StoredFidoCredential {
        let mut key: silentsilo_vault::StoredFidoCredential =
            serde_json::from_value(serde_json::json!({
                "credential_id": id, "public_key": "", "key_slot": 1,
                "rp_id": "silentsilo.com", "wrapped_dek": "ef"
            }))
            .unwrap();
        key.unconfirmed = unconfirmed;
        key
    }

    #[test]
    fn a_key_that_came_with_a_join_is_asked_for_on_a_silo_without_a_password() {
        // Before passwords every usable key was asked for; a key a join
        // brought down is not proven here, but there is nothing else to ask.
        let dir = tempfile::tempdir().unwrap();
        let keys = silentsilo_vault::StoredFidoKeys {
            keys: vec![key("aa11", true)],
        };
        silentsilo_vault::save_fido_keys(dir.path(), &keys, silentsilo_vault::Authority::Machine)
            .unwrap();
        let means = device_means(dir.path());
        assert!(means.usable_key);
        assert!(!means.password);
        assert!(!usable_key_here(dir.path()));

        // With a password, an unproven key is not this computer's: the
        // password is what is asked.
        let envelope = silentsilo_vault::password::seal_under_password(
            &silentsilo_crypto::generate_dek(),
            &silentsilo_crypto::generate_content_kek(),
            "lantern-gravel-oxidize-tuba",
            &[],
            false,
        )
        .unwrap();
        silentsilo_vault::password::save_password_envelope(dir.path(), &envelope).unwrap();
        let means = device_means(dir.path());
        assert!(!means.usable_key);
        assert!(means.password);
        assert!(confirms_with_password(dir.path()));

        // Proven here, the key is asked for again.
        silentsilo_vault::confirm_key(dir.path(), "aa11").unwrap();
        assert!(device_means(dir.path()).usable_key);
    }

    #[test]
    fn five_wrong_passwords_are_free_and_then_each_waits_longer() {
        for wrong in 0..5 {
            assert_eq!(wait_after(wrong), 0);
        }
        assert_eq!(wait_after(5), 30);
        assert_eq!(wait_after(6), 60);
        assert_eq!(wait_after(7), 300);
        assert_eq!(wait_after(50), 300);
    }

    #[test]
    fn the_wait_is_a_coded_error_the_window_can_read() {
        let e = waiting_error(30);
        assert!(e.contains("err.password_wait"));
        assert!(e.contains("\"seconds\":\"30\""));
    }

    #[test]
    fn a_key_only_seen_in_storage_does_not_make_the_password_the_wrong_check() {
        let dir = tempfile::tempdir().unwrap();
        let mut key = silentsilo_vault::StoredFidoCredential {
            kind: silentsilo_vault::KIND_FIDO2.into(),
            derivation: silentsilo_vault::DERIVATION_HMAC_V1.into(),
            policy: String::new(),
            credential_id: "aa".into(),
            public_key: String::new(),
            key_slot: 0,
            rp_id: "silentsilo.com".into(),
            label: String::new(),
            wrapped_dek: "00".into(),
            platform: false,
            revoked: false,
            unconfirmed: true,
            followed: false,
        };
        let save = |key: &silentsilo_vault::StoredFidoCredential| {
            silentsilo_vault::save_fido_keys(
                dir.path(),
                &silentsilo_vault::StoredFidoKeys {
                    keys: vec![key.clone()],
                },
                silentsilo_vault::Authority::Machine,
            )
            .unwrap();
        };
        save(&key);
        assert!(!usable_key_here(dir.path()));
        key.unconfirmed = false;
        save(&key);
        assert!(usable_key_here(dir.path()));
    }

    #[test]
    fn a_keys_file_that_opens_nothing_here_still_asks_and_so_refuses() {
        // Only a removed key left, or a file that no longer reads: the key
        // check runs and refuses, as in 1.6.0, rather than nothing asked.
        let dir = tempfile::tempdir().unwrap();
        let mut gone = key("aa11", false);
        gone.revoked = true;
        silentsilo_vault::save_fido_keys(
            dir.path(),
            &silentsilo_vault::StoredFidoKeys { keys: vec![gone] },
            silentsilo_vault::Authority::Machine,
        )
        .unwrap();
        assert!(device_means(dir.path()).usable_key);
        std::fs::write(dir.path().join("keys").join("fido.json"), b"not json").unwrap();
        assert!(device_means(dir.path()).usable_key);
        // No keys file at all: nothing to ask, as before.
        let empty = tempfile::tempdir().unwrap();
        assert!(!device_means(empty.path()).usable_key);
    }

    #[test]
    fn the_wait_is_never_longer_than_the_longest_step() {
        // A clock moved back after a wrong try leaves `until` far ahead.
        let far = Tries {
            wrong: 9,
            until: now() + 86_400,
        };
        assert_eq!(wait_left(&far), WAITS[WAITS.len() - 1]);
        assert_eq!(wait_left(&Tries::default()), 0);
        assert_eq!(wait_after(FREE_TRIES - 1), 0);
        assert_eq!(wait_after(FREE_TRIES), WAITS[0]);
        assert_eq!(wait_after(u32::MAX), WAITS[WAITS.len() - 1]);
    }
}
