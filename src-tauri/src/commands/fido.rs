use std::time::Duration;

use silentsilo_fido::Authenticator;
use silentsilo_sync as sync;
use silentsilo_vault::{
    StoredFidoCredential, StoredFidoKeys, VaultSession, is_fido_enrolled, load_fido_keys,
    save_fido_keys, wrap_dek_bytes,
};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::state::{AppState, vault_dir};
use hex::encode as hex_encode;

/// The instruction has to name the right gesture, or the user waits for a
/// prompt that never comes.
///
/// No step count: how many ceremonies an enrolment needs is not known until
/// the first one answers. Windows Hello hands back the wrap key with the
/// credential, and then there is only this one.
/// What this build's built-in authenticator is called on screen. The
/// frontend has the same table in `platformStrings.ts`; these are the only
/// strings that originate on the Rust side.
/// Linux has no built-in authenticator at all, and
/// `platform_authenticator_available` answers `false` there, so nothing
/// offers one. The generic name is for the sentences that mention it
/// anyway: a silo carrying a key enrolled with another computer's built-in
/// authenticator, which this machine can see and cannot use.
pub(crate) const BUILT_IN: &str = if cfg!(target_os = "macos") {
    "Touch ID"
} else if cfg!(target_os = "linux") {
    "the built-in key"
} else {
    "Windows Hello"
};

/// The `kind` and `derivation` a new envelope records, from what made it.
/// Windows Hello is a FIDO2 credential like any removable key; Touch ID is
/// a Secure Enclave key with its own agreement, and a client that does not
/// know the kind carries the envelope without offering it. Touch ID is
/// enrolled with v2, which core's enclave backend always derives now: the
/// agreement and a secret kept on this Mac, so storage alone gives nothing.
fn kind_and_derivation(authenticator: Authenticator) -> (&'static str, &'static str) {
    if cfg!(target_os = "macos") && authenticator == Authenticator::ThisDevice {
        (
            silentsilo_vault::KIND_SECURE_ENCLAVE,
            silentsilo_vault::DERIVATION_ECDH_P256_V2,
        )
    } else {
        (
            silentsilo_vault::KIND_FIDO2,
            silentsilo_vault::DERIVATION_HMAC_V1,
        )
    }
}

/// A live instruction during a key ceremony. The frontend shows it in the
/// user's language by `code`; `text` is the English, for a code it does not
/// know.
pub struct Prompt {
    code: &'static str,
    params: Vec<(&'static str, String)>,
    text: String,
}

impl Prompt {
    pub fn new(code: &'static str, text: impl Into<String>) -> Self {
        Prompt {
            code,
            params: Vec::new(),
            text: text.into(),
        }
    }

    pub fn with(mut self, name: &'static str, value: impl Into<String>) -> Self {
        self.params.push((name, value.into()));
        self
    }

    #[cfg(test)]
    pub(crate) fn param(&self, name: &str) -> Option<&str> {
        self.params
            .iter()
            .find(|(n, _)| *n == name)
            .map(|(_, v)| v.as_str())
    }
}

/// `adding`: the silo already has keys, and one of them has just confirmed.
fn step_one_message(authenticator: Authenticator, adding: bool) -> Prompt {
    match authenticator {
        // The second QR code of an addition, after one for a phone already
        // on the silo: said to be the new phone's, by name.
        Authenticator::Phone if adding => Prompt::new(
            "enrol_phone_new",
            "Now the new phone: Windows shows a new QR code. Scan it with the new phone and confirm on it.",
        ),
        // Linux never offers this authenticator, so BUILT_IN's generic name
        // does not reach this sentence.
        Authenticator::ThisDevice => Prompt::new(
            "enrol_built_in",
            format!("Confirm with {BUILT_IN} to secure the silo."),
        ),
        Authenticator::SecurityKey => {
            Prompt::new("enrol_key", "Touch your security key to enrol it.")
        }
        Authenticator::Phone => Prompt::new(
            "enrol_phone",
            "Scan the QR code with your phone's camera and confirm on the phone.",
        ),
    }
}

/// Only emitted when the first ceremony did not produce the wrap key.
fn step_two_message(authenticator: Authenticator, adding: bool) -> Prompt {
    match authenticator {
        Authenticator::Phone if adding => Prompt::new(
            "enrol_phone_new_again",
            "Once more on the new phone, to secure the silo's encryption key.",
        ),
        Authenticator::ThisDevice => Prompt::new(
            "enrol_built_in_again",
            "Confirm once more to secure the silo's encryption key.",
        ),
        Authenticator::SecurityKey => Prompt::new(
            "enrol_key_again",
            "Touch the SAME key again to secure the silo's encryption key.",
        ),
        Authenticator::Phone => Prompt::new(
            "enrol_phone_again",
            "Confirm on the same phone once more to secure the silo's encryption key.",
        ),
    }
}

pub fn emit_fido_progress(app: &AppHandle, prompt: Prompt) {
    let _ = app.emit("fido-progress", prompt.into_json());
}

impl Prompt {
    /// As the window reads it: `code`, `params` and the English `text`.
    pub fn into_json(self) -> serde_json::Value {
        let params: serde_json::Map<String, serde_json::Value> = self
            .params
            .into_iter()
            .map(|(k, v)| (k.to_string(), serde_json::Value::String(v)))
            .collect();
        serde_json::json!({ "code": self.code, "params": params, "text": self.text })
    }
}

fn org_confirm_prompt() -> Prompt {
    Prompt::new(
        "org_confirm_change",
        "Touch the organisation's security key to confirm this change.",
    )
}

/// Which kind of authenticator to ask Windows for when unlocking.
///
/// Left unset, Windows offers the whole passkey menu: security key, phone,
/// this device. That is the right question only when the silo genuinely has
/// both kinds enrolled. A silo whose only key is Windows Hello should go
/// straight to Hello, and one with only removable keys should not be
/// offered a phone. Mixed silos keep the menu, because there the choice is
/// real.
pub(crate) fn preferred_authenticator(keys: &StoredFidoKeys) -> Option<Authenticator> {
    let mut platform = false;
    let mut portable = false;
    for key in keys.usable() {
        if key.platform {
            platform = true;
        } else {
            portable = true;
        }
    }
    match (platform, portable) {
        (true, false) => Some(Authenticator::ThisDevice),
        (false, true) => Some(Authenticator::SecurityKey),
        _ => None,
    }
}

/// The kind of one named credential, for a ceremony that already knows
/// which key it wants. Same reasoning as `preferred_authenticator`: asking
/// for "any" puts the whole passkey menu in front of someone who has one
/// specific key to present.
pub(crate) fn authenticator_of(
    keys: &StoredFidoKeys,
    credential_id: &str,
) -> Option<Authenticator> {
    keys.usable()
        .find(|k| k.credential_id == credential_id)
        .map(|k| {
            if k.platform {
                Authenticator::ThisDevice
            } else {
                Authenticator::SecurityKey
            }
        })
}

pub async fn run_fido<T, F>(app: &AppHandle, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, silentsilo_fido::FidoError> + Send + 'static,
{
    bind_fido_parent_hwnd(app);
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

async fn sleep_ms(ms: u64) {
    let _ =
        tauri::async_runtime::spawn_blocking(move || std::thread::sleep(Duration::from_millis(ms)))
            .await;
}

/// Waited out between ceremonies when an enrolment needs two, which is
/// every enrolment except Windows Hello's single-ceremony path. Windows runs
/// one WebAuthn ceremony at a time, and starting the second too early makes
/// it fail *inside its own prompt*, where the retry below cannot reach: the
/// person has to press Try again themselves, during setup. So the wait goes
/// in front of the second ceremony, and waits for the platform rather than
/// for a number, the backend watching for the dialog to actually close. The
/// cap only applies if it never does.
async fn settle_between_ceremonies() {
    let _ = tauri::async_runtime::spawn_blocking(|| {
        silentsilo_fido::wait_for_ceremony_teardown(4_000);
    })
    .await;
}

/// Like `run_fido`, but retries a ceremony that failed for a reason the
/// user did not choose, backing off further each time. Never after a
/// cancellation or a timeout: re-opening the dialog of someone who just
/// pressed Cancel, or let it run out, is worse than the error was.
async fn run_fido_settling<T, F>(app: &AppHandle, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: Fn() -> Result<T, silentsilo_fido::FidoError> + Send + Clone + 'static,
{
    let mut last = match run_fido(app, f.clone()).await {
        Ok(value) => return Ok(value),
        Err(e) => e,
    };

    for delay in [800, 1800] {
        if ended_by_user(&last) || settled_answer(&last) {
            break;
        }
        sleep_ms(delay).await;
        match run_fido(app, f.clone()).await {
            Ok(value) => return Ok(value),
            Err(e) => last = e,
        }
    }

    Err(last)
}

/// Whether a ceremony ended because the person cancelled it or let it time
/// out, the two failures a retry must not answer with another prompt.
fn ended_by_user(error: &str) -> bool {
    let lower = error.to_lowercase();
    ["cancel", "timeout", "timed out", "time out"]
        .iter()
        .any(|word| lower.contains(word))
}

/// Whether a ceremony failed for a reason a second try cannot change: the
/// key has no PIN, or this Windows cannot take a key's secret at all.
fn settled_answer(error: &str) -> bool {
    [
        "err.key_needs_pin",
        "err.windows_update_for_keys",
        "err.pin_blocked",
        "err.key_unsupported",
        "err.key_not_of_silo",
        "err.key_not_of_silo_here",
    ]
    .iter()
    .any(|code| error.contains(code))
}

/// The longest key name the app accepts, when adding a key or renaming one.
const MAX_KEY_LABEL: usize = 64;

/// Runs blocking work (filesystem walks, encryption over large files) on a
/// dedicated thread rather than the async task the Tauri command runs in,
/// so a long operation can't stall the runtime.
pub async fn run_blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

pub fn bind_fido_parent_hwnd(app: &AppHandle) {
    #[cfg(windows)]
    {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        if let Some(window) = app.get_webview_window("main")
            && let Ok(handle) = window.window_handle()
            && let RawWindowHandle::Win32(win) = handle.as_raw()
        {
            silentsilo_fido::set_parent_hwnd(win.hwnd.get());
        }
    }
    #[cfg(not(windows))]
    {
        let _ = app;
    }
}

/// Proves that whoever is asking holds one of this silo's organisation keys.
///
/// The escrow rules all reduce to this question, and it is asked at the moment
/// of the change rather than remembered from the unlock: an employee's silo is
/// unlocked all day, and "somebody proved something earlier" is not the same
/// claim as "the company's key is in this machine now".
///
/// Verified rather than assumed from a successful ceremony: the derived key has
/// to actually unwrap that organisation key's DEK envelope, which is what makes
/// this proof of the enrolled credential rather than of any credential the
/// platform was willing to offer.
pub(crate) async fn prove_organisation_key(
    app: &AppHandle,
    keys: &silentsilo_vault::StoredFidoKeys,
    what: &str,
) -> Result<silentsilo_vault::OrgProof, String> {
    touch_organisation_key(app, keys, what, org_confirm_prompt())
        .await
        .map(|(proof, _)| proof)
}

/// [`prove_organisation_key`], keeping what the touch gave: the activity log
/// of an organisation's silo is wrapped and read with it.
pub(crate) async fn touch_organisation_key(
    app: &AppHandle,
    keys: &silentsilo_vault::StoredFidoKeys,
    what: &str,
    prompt: Prompt,
) -> Result<
    (
        silentsilo_vault::OrgProof,
        silentsilo_app::audit_admin::OrgKeyTouch,
    ),
    String,
> {
    let cred_ids = keys.managed_credential_ids_bytes();
    if cred_ids.is_empty() {
        return Err(format!(
            "This silo's organisation keys cannot be used on this computer, so the {what} \
             cannot be changed here."
        ));
    }
    let vault_id = crate::state::silo_credentials(app)?.vault_id.to_string();

    emit_fido_progress(app, prompt);
    let check = crate::commands::vault::envelope_check(&keys.keys);
    let unlock = run_fido(app, move || {
        silentsilo_fido::derive_unlock_material_opening(&cred_ids, &vault_id, None, Some(&check))
    })
    .await?;

    // The secret that opens the key's envelope: an organisation key added
    // before it had a PIN still holds the silo, and the log's key, under the
    // one it gave then.
    let secret = keys
        .find_by_credential_id(&unlock.credential_id)
        .and_then(|k| crate::commands::vault::secret_that_opens(&unlock, &k.wrapped_dek))
        .map(|(key, _)| key)
        .unwrap_or_else(|| zeroize::Zeroizing::new(unlock.wrap_key));

    // Both halves of the question, membership and material, are asked by the
    // proof's own constructor, so this and the write path cannot drift apart
    // about what counts as proof.
    let proof = silentsilo_vault::OrgProof::verify(
        keys,
        &unlock.credential_id,
        &secret,
        &crate::commands::vault::session_dek(app)?,
    )
    .map_err(|_| {
        crate::err::coded!(
            "err.not_org_key",
            "That is not one of this silo's organisation keys."
        )
        .to_string()
    })?;
    Ok((proof, org_touch(&unlock.credential_id, secret)))
}

/// Whether removing `credential_id` would leave a silo with no recovery code
/// and only keys tied to one computer (Windows Hello, Touch ID): lose that
/// computer, or its TPM or Secure Enclave key, and nothing opens the silo.
/// Keys taken in from storage and never used here do not count, as for the
/// last-key rule: one could have been planted in the bucket.
fn leaves_no_way_back(
    keys: &silentsilo_vault::StoredFidoKeys,
    credential_id: &str,
    has_code: bool,
) -> bool {
    let portable = |k: &&silentsilo_vault::StoredFidoCredential| !k.platform && !k.unconfirmed;
    let removing_portable = keys
        .usable()
        .filter(portable)
        .any(|k| k.credential_id == credential_id);
    let others = keys
        .usable()
        .filter(portable)
        .filter(|k| k.credential_id != credential_id)
        .count();
    !has_code && removing_portable && others == 0
}

/// What the log needs of a key's touch.
fn org_touch(
    credential_id: &[u8],
    secret: zeroize::Zeroizing<[u8; 32]>,
) -> silentsilo_app::audit_admin::OrgKeyTouch {
    silentsilo_app::audit_admin::OrgKeyTouch {
        credential_id: hex_encode(credential_id),
        wrap_key: secret,
    }
}

/// The authority a command writes under, having asked for a key if the silo
/// needs one.
///
/// Returns the proof rather than a flag so the caller hands the write path
/// evidence instead of an assertion. On an ordinary silo it asks for nothing
/// and answers `None`, which is what keeps every personal silo working exactly
/// as before.
async fn organisation_proof_if_needed(
    app: &AppHandle,
    keys: &silentsilo_vault::StoredFidoKeys,
    what: &str,
) -> Result<Option<silentsilo_vault::OrgProof>, String> {
    if !keys.is_org_controlled() {
        return Ok(None);
    }
    let proof = prove_organisation_key(app, keys, what).await?;
    settle_between_ceremonies().await;
    Ok(Some(proof))
}

/// Turns the optional proof into the authority the write path wants.
fn authority(proof: Option<&silentsilo_vault::OrgProof>) -> silentsilo_vault::Authority<'_> {
    match proof {
        Some(proof) => silentsilo_vault::Authority::Organisation(proof),
        None => silentsilo_vault::Authority::Machine,
    }
}

/// Opens a silo just created, which has neither a key nor a password yet,
/// with this computer's secret, so its first way in can be set. A silo that
/// has one is unlocked the ordinary way first.
pub(crate) async fn ensure_session_for_first_way_in(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    if state.focused_session()?.is_some() {
        return Ok(());
    }
    let root = vault_dir(app)?;
    if is_fido_enrolled(&root) || silentsilo_app::flows::has_password(&root) {
        return Err(crate::err::coded!("err.unlock_first", "Unlock the silo first.").into());
    }
    ensure_session_for_enrollment(app, &state).await
}

/// The silo's key list, or an empty one where it has none yet: no keys
/// file, or the empty one a rotation of a password-only silo wrote before
/// core 1.12.0-beta.2. Anything else unreadable stays an error.
pub(crate) fn keys_or_empty(root: &std::path::Path) -> Result<StoredFidoKeys, String> {
    if !is_fido_enrolled(root) {
        return Ok(StoredFidoKeys { keys: Vec::new() });
    }
    match load_fido_keys(root) {
        Ok(keys) => Ok(keys),
        Err(silentsilo_vault::VaultError::InvalidCredentials)
            if silentsilo_app::flows::has_password(root) =>
        {
            Ok(StoredFidoKeys { keys: Vec::new() })
        }
        Err(e) => Err(e.to_string()),
    }
}

/// Whether the silo has a key on record, a removed one's tombstone included.
fn has_keys_on_record(root: &std::path::Path) -> bool {
    keys_or_empty(root).map_or(true, |k| !k.keys.is_empty())
}

async fn ensure_session_for_enrollment(
    app: &AppHandle,
    state: &State<'_, AppState>,
) -> Result<(), String> {
    if state.focused_session()?.is_some() {
        return Ok(());
    }
    let creds = crate::state::silo_credentials(app)?;
    let root = vault_dir(app)?;
    if has_keys_on_record(&root) {
        return Err(crate::err::coded!(
            "err.key_already_enrolled_silo",
            "A key is already enrolled on this silo."
        )
        .into());
    }
    // A silo with a password opens with it, never with the device secret
    // here, even one a guard that stopped half way left working.
    if silentsilo_app::flows::has_password(&root) {
        return Err(silentsilo_core::CoreError::VaultLocked.to_string());
    }
    // The device secret goes through Argon2id: blocking pool.
    let app = app.clone();
    run_blocking(move || {
        let _opening = crate::state::opening(&app, &root);
        let session = VaultSession::open_with_device_secret(root.clone(), &creds.device_secret)
            .map_err(|e| e.to_string())?;
        crate::state::open_focused_session(&app, session)
    })
    .await
}

/// What a key is called when nobody names it: what kind of key it is,
/// "Windows Hello" or "Touch ID" for the one built in and "Security key" for
/// one that travels. Never the computer's name: labels travel with the key
/// envelopes in storage, readable there, and a computer is often named after
/// its owner. A second of the same name gets a number, so the list never
/// shows two alike.
fn default_key_label(authenticator: Authenticator, taken: &[String]) -> String {
    let base = match authenticator {
        Authenticator::ThisDevice if cfg!(windows) => "Windows Hello".to_string(),
        Authenticator::ThisDevice if cfg!(target_os = "macos") => "Touch ID".to_string(),
        Authenticator::ThisDevice => "This computer".to_string(),
        Authenticator::Phone => "Phone".to_string(),
        Authenticator::SecurityKey => "Security key".to_string(),
    };
    if !taken.iter().any(|l| l == &base) {
        return base;
    }
    (2..)
        .map(|n| format!("{base} {n}"))
        .find(|name| !taken.iter().any(|l| l == name))
        .unwrap_or(base)
}

/// Whether the phone flow can find a phone: asked before Windows shows the
/// QR code, so a computer without Bluetooth, or with it off, hears why.
#[tauri::command]
pub async fn bluetooth_state() -> Result<silentsilo_shell::bluetooth::BluetoothState, String> {
    run_blocking(|| Ok(silentsilo_shell::bluetooth::state())).await
}

/// Enrols the silo's first key.
///
/// `organisation` marks it as escrow: a company provisioning a silo for an
/// employee sets this, and from then on the employee cannot retire the key or
/// change the recovery code without it. Only available here, at the first
/// enrolment, and that is deliberate: a key nobody can remove must be part of
/// what the silo was set up as, never something added to a silo somebody is
/// already using.
#[tauri::command]
pub async fn fido_enroll_primary(
    app: AppHandle,
    state: State<'_, AppState>,
    authenticator: Option<Authenticator>,
    organisation: Option<bool>,
) -> Result<(), String> {
    let _sync = crate::commands::sync::hold_sync(&app).await?;
    let authenticator = authenticator.unwrap_or(Authenticator::SecurityKey);
    let policy = if organisation.unwrap_or(false) {
        // The company's way back in has to work from any machine, and Hello
        // is sealed to this one. An organisation whose escrow key dies with
        // one motherboard was never holding escrow at all.
        if authenticator == Authenticator::ThisDevice {
            return Err(format!(
                "{BUILT_IN} works only on this computer, and an organisation key has to \
                     open the silo from anywhere. Use a removable security key."
            ));
        }
        // A phone's passkey syncs to its owner's own account, which is not
        // the organisation's to hold.
        if authenticator == Authenticator::Phone {
            return Err(crate::err::coded!(
                "err.org_key_not_phone",
                "An organisation key has to be a security key the organisation holds. A phone's passkey belongs to its owner's account."
            )
            .into());
        }
        // Only for a silo being set up. One with a password is in use:
        // whoever held the key would become the organisation over it.
        if silentsilo_app::flows::has_password(&vault_dir(&app)?) {
            return Err(crate::err::coded!(
                "err.org_only_new_silo",
                "An organisation key can only be the first key of a new silo."
            )
            .into());
        }
        silentsilo_vault::POLICY_ORG.to_string()
    } else {
        String::new()
    };
    silentsilo_fido::require_fido_ready().map_err(|e| e.to_string())?;

    let root = vault_dir(&app)?;
    if has_keys_on_record(&root) {
        return Err(crate::err::coded!(
            "err.key_already_enrolled_silo",
            "A key is already enrolled on this silo."
        )
        .into());
    }

    ensure_session_for_enrollment(&app, &state).await?;
    // On a silo that opens with the password, the first key is a lasting
    // change like any other: the password is typed again.
    if silentsilo_app::flows::has_password(&root) {
        crate::commands::vault::confirm_lasting_change(
            &app,
            crate::commands::vault::Presence::AddKey {
                phone: authenticator == Authenticator::Phone,
                built_in: authenticator == Authenticator::ThisDevice,
            },
        )
        .await?;
    }

    let (vault_id, dek) = {
        let session_guard = state.focused_session()?;
        let session = session_guard.as_ref().ok_or_else(|| {
            crate::err::coded!(
                "err.open_silo_first_enrol",
                "Open a silo first, then enrol a key."
            )
            .to_string()
        })?;
        (session.vault_id.to_string(), session.dek.clone())
    };

    let challenge = silentsilo_fido::begin_enrollment(&vault_id, 0, authenticator)
        .map_err(|e| e.to_string())?;

    emit_fido_progress(&app, step_one_message(authenticator, false));
    let enrolled = run_fido(&app, move || {
        silentsilo_fido::complete_enrollment(&challenge)
    })
    .await?;
    let cred = enrolled.credential;

    let unlock = match enrolled.unlock {
        // The platform evaluated the PRF while creating the credential, so
        // the wrap key is already here. Asking for a second ceremony would
        // only be a second prompt and a race to lose.
        Some(unlock) => unlock,
        None => {
            emit_fido_progress(&app, step_two_message(authenticator, false));
            settle_between_ceremonies().await;
            let vault_id2 = vault_id.clone();
            let cred_ids = vec![cred.credential_id.clone()];
            run_fido_settling(&app, move || {
                silentsilo_fido::derive_enrolment_material(&cred_ids, &vault_id2, authenticator)
            })
            .await?
        }
    };

    // Compute the FIDO-wrapped DEK purely in memory first, nothing local is
    // mutated yet, so a failure part-way leaves the vault untouched and still
    // openable with the device secret rather than half-enrolled.
    let envelope_bytes = wrap_dek_bytes(&dek, &unlock.wrap_key).map_err(|e| e.to_string())?;

    // The key is recorded first, the device-secret envelope replaced second.
    // Once `fido.json` exists, unlock reads the key's own envelope from it
    // and never looks at `master.dek.enc`, so a crash between the two leaves
    // a silo that opens with the new key (and, on this computer, with the
    // old device secret until the next enrolment). The other order left an
    // envelope nothing opened and no key recorded: locked out.
    let (kind, derivation) = kind_and_derivation(authenticator);
    save_fido_keys(
        &root,
        &StoredFidoKeys {
            keys: vec![StoredFidoCredential {
                kind: kind.to_string(),
                derivation: derivation.to_string(),
                // Set only here, at the first enrolment. A silo that starts as
                // somebody's own must never acquire keys they cannot retire.
                policy,
                credential_id: hex_encode(&cred.credential_id),
                public_key: hex_encode(&cred.public_key),
                key_slot: cred.key_slot,
                rp_id: cred.rp_id.clone(),
                label: default_key_label(authenticator, &[]),
                wrapped_dek: hex::encode(&envelope_bytes),
                platform: authenticator == Authenticator::ThisDevice,
                revoked: false,
                unconfirmed: false,
                followed: false,
            }],
        },
        // The silo is being created, so there is nothing to take away.
        silentsilo_vault::Authority::Machine,
    )
    .map_err(|e| e.to_string())?;
    // From here the vault is key-only: the device secret alone no longer
    // decrypts it. Replaced whole or not at all.
    silentsilo_vault::save_wrapped_dek_bytes(&root, &envelope_bytes).map_err(|e| e.to_string())?;
    // The device secret opened the silo until now and opens nothing from
    // here, so it goes. Best effort: unlock retires it too.
    if let Ok(id) = uuid::Uuid::parse_str(&vault_id)
        && let Err(e) = silentsilo_vault::retire_device_secret(id)
    {
        crate::diagnostics::warn("enrol", format_args!("device secret kept for now: {e}"));
    }

    // An organisation's silo keeps its activity log from the start, read
    // with this key. A failure is said and left to Settings, Activity, where
    // the organisation can start it: the silo itself is enrolled.
    if organisation.unwrap_or(false) {
        let touch = org_touch(
            &unlock.credential_id,
            zeroize::Zeroizing::new(unlock.wrap_key),
        );
        let started = crate::state::focused_id(&state)
            .and_then(|id| state.start_org_audit_log(id, &touch, Some(DEFAULT_ORG_RETENTION_DAYS)));
        if let Err(e) = started {
            crate::diagnostics::warn("audit", format_args!("organisation log not started: {e}"));
        }
    }

    // Bring the encrypted snapshot up to date, but keep the session. The silo
    // had to be open to enrol at all, and the assertion above already proved
    // this credential derives the key that unlocks it, so closing here only
    // buys a third PIN prompt in a row. A failed snapshot is worth saying out
    // loud and no reason to fail the command: the vault is already committed
    // to FIDO by this point, and reporting the enrolment as failed would be
    // the one answer that is certainly wrong. Sealing the snapshot is disk
    // and cipher work, so it runs on the blocking pool.
    run_blocking(move || {
        let state = app.state::<AppState>();
        let session_guard = state.focused_session()?;
        if let Some(session) = session_guard.as_ref()
            && let Err(e) = session.backup_locally()
        {
            crate::diagnostics::warn("enroll", format_args!("local snapshot failed: {e}"));
        }
        Ok(())
    })
    .await
}

/// How long an organisation's log keeps its records unless it says otherwise.
pub(crate) const DEFAULT_ORG_RETENTION_DAYS: u32 = 365;

/// Add another FIDO2 security key (any vendor). Vault must be unlocked.
///
/// `organisation` adds a second escrow key, which is what keeps a company from
/// depending on a single one it could lose. Two rules make that safe: the silo
/// has to have been created as organisation-administered, so a personal silo
/// can never acquire escrow it did not start with, and an existing
/// organisation key has to be present to authorise the new one.
#[tauri::command]
pub async fn fido_add_key(
    app: AppHandle,
    state: State<'_, AppState>,
    label: Option<String>,
    authenticator: Option<Authenticator>,
    organisation: Option<bool>,
) -> Result<StoredFidoCredential, String> {
    // Before any prompt: renaming refuses a longer name, and so does this.
    let label = label
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if label
        .as_ref()
        .is_some_and(|l| l.chars().count() > MAX_KEY_LABEL)
    {
        return Err(crate::err::coded!("err.name_too_long", "That name is too long.").into());
    }
    let _sync = crate::commands::sync::hold_sync(&app).await?;
    let authenticator = authenticator.unwrap_or(Authenticator::SecurityKey);
    silentsilo_fido::require_fido_ready().map_err(|e| e.to_string())?;

    let root = vault_dir(&app)?;
    let silo_id = crate::state::focused_id(&state)?;
    // A silo that opens with only its password has no key file yet: its
    // first key is added here, after the password is typed again.
    let mut keys = if silentsilo_app::flows::has_password(&root) {
        keys_or_empty(&root)?
    } else if is_fido_enrolled(&root) {
        load_fido_keys(&root).map_err(|e| e.to_string())?
    } else {
        return Err(crate::err::coded!(
            "err.enrol_first_key",
            "Enrol the first key before adding more."
        )
        .into());
    };
    let slot = keys.next_slot();
    // The organisation key that authorised this one, when it is one.
    let mut org_reader: Option<silentsilo_app::audit_admin::OrgKeyTouch> = None;

    // Asked before the new key is touched, so somebody who is about to be
    // refused is not first walked through a ceremony for nothing.
    let policy = if organisation.unwrap_or(false) {
        if authenticator == Authenticator::ThisDevice {
            return Err(format!(
                "{BUILT_IN} works only on this computer, and an organisation key has to \
                     open the silo from anywhere. Use a removable security key."
            ));
        }
        // A phone's passkey syncs to its owner's own account, which is not
        // the organisation's to hold.
        if authenticator == Authenticator::Phone {
            return Err(crate::err::coded!(
                "err.org_key_not_phone",
                "An organisation key has to be a security key the organisation holds. A phone's passkey belongs to its owner's account."
            )
            .into());
        }
        if !keys.is_org_controlled() {
            return Err(
                "This silo was not set up as organisation-administered, so it cannot \
                        take an organisation key. Create a new silo for that."
                    .into(),
            );
        }
        let (_, by) =
            touch_organisation_key(&app, &keys, "organisation keys", org_confirm_prompt()).await?;
        settle_between_ceremonies().await;
        org_reader = Some(by);
        silentsilo_vault::POLICY_ORG.to_string()
    } else {
        String::new()
    };
    // The silo whose keys were read above, not whichever is focused after
    // the organisation key's touch.
    let (vault_id, dek) = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        let session = sessions.get(&silo_id).ok_or_else(|| {
            crate::err::coded!(
                "err.unlock_before_add_key",
                "Unlock the silo first to add a key."
            )
            .to_string()
        })?;
        (session.vault_id.to_string(), session.dek.clone())
    };

    // Whoever adds a key shows they hold one already, or the open window
    // alone would be enough to give a stranger's key a way in. An
    // organisation key asked above is that proof.
    if org_reader.is_none()
        && crate::commands::vault::confirm_lasting_change(
            &app,
            crate::commands::vault::Presence::AddKey {
                phone: authenticator == Authenticator::Phone,
                built_in: authenticator == Authenticator::ThisDevice,
            },
        )
        .await?
    {
        settle_between_ceremonies().await;
    }

    let challenge = silentsilo_fido::begin_enrollment(&vault_id, slot, authenticator)
        .map_err(|e| e.to_string())?;

    emit_fido_progress(&app, step_one_message(authenticator, true));
    let enrolled = run_fido(&app, move || {
        silentsilo_fido::complete_enrollment(&challenge)
    })
    .await?;
    let cred = enrolled.credential;

    let new_id_hex = hex_encode(&cred.credential_id);
    if keys.active().any(|k| k.credential_id == new_id_hex) {
        return Err(crate::err::coded!(
            "err.key_already_enrolled",
            "This key is already enrolled."
        )
        .into());
    }
    // Re-enrolling a key that was removed while offline: drop the tombstone,
    // or the pass that publishes the new envelope would delete it again in
    // the same breath.
    keys.keys.retain(|k| k.credential_id != new_id_hex);

    let unlock = match enrolled.unlock {
        // Already derived while the credential was created; see the primary
        // enrolment for why that is worth taking.
        Some(unlock) => unlock,
        None => {
            emit_fido_progress(&app, step_two_message(authenticator, true));
            settle_between_ceremonies().await;
            let vault_id2 = vault_id.clone();
            let cred_ids = vec![cred.credential_id.clone()];
            run_fido_settling(&app, move || {
                silentsilo_fido::derive_enrolment_material(&cred_ids, &vault_id2, authenticator)
            })
            .await?
        }
    };

    let envelope_bytes = wrap_dek_bytes(&dek, &unlock.wrap_key).map_err(|e| e.to_string())?;
    let taken: Vec<String> = keys.active().map(|k| k.label.clone()).collect();
    let label = label
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .unwrap_or_else(|| default_key_label(authenticator, &taken));

    let (kind, derivation) = kind_and_derivation(authenticator);
    let stored = StoredFidoCredential {
        kind: kind.to_string(),
        derivation: derivation.to_string(),
        policy,
        credential_id: hex_encode(&cred.credential_id),
        public_key: hex_encode(&cred.public_key),
        key_slot: slot,
        rp_id: cred.rp_id.clone(),
        label,
        wrapped_dek: hex::encode(&envelope_bytes),
        platform: authenticator == Authenticator::ThisDevice,
        revoked: false,
        unconfirmed: false,
        followed: false,
    };

    crate::audit::record_off_thread(
        &app,
        silo_id,
        crate::audit::event(crate::audit::codes::KEY_ADDED)
            .on(stored.credential_id.clone(), stored.label.clone())
            .with("kind", stored.kind.clone()),
    )
    .await?;
    // The first key that opens the silo here takes the local key envelope
    // over, as a first enrolment does: on a silo the password opened, it was
    // the password's, and stayed so after the password went.
    let first_here = !keys.opens_here();
    keys.keys.push(stored.clone());
    // Adding never takes anything away, including when the key being added is
    // itself an organisation one: that already asked for an existing key above.
    save_fido_keys(&root, &keys, silentsilo_vault::Authority::Machine)
        .map_err(|e| e.to_string())?;
    if first_here {
        silentsilo_vault::save_wrapped_dek_bytes(&root, &envelope_bytes)
            .map_err(|e| e.to_string())?;
        let _ = silentsilo_vault::retire_device_secret(silo_id);
    }

    // A new organisation key reads the organisation's log too. A silo whose
    // log was never started starts it now, with both keys.
    if let Some(by) = org_reader {
        let new = org_touch(
            &unlock.credential_id,
            zeroize::Zeroizing::new(unlock.wrap_key),
        );
        let state = app.state::<AppState>();
        let added = match state.add_org_audit_reader(silo_id, &by, &new) {
            Err(_) if !state.audit_is_mandatory(silo_id) => state
                .start_org_audit_log(silo_id, &by, Some(DEFAULT_ORG_RETENTION_DAYS))
                .and_then(|()| state.add_org_audit_reader(silo_id, &by, &new)),
            other => other,
        };
        if let Err(e) = added {
            crate::diagnostics::warn(
                "audit",
                format_args!("new organisation key not added to the log: {e}"),
            );
        }
    }

    Ok(stored)
}

/// One enrolled key as the interface lists it.
#[derive(serde::Serialize)]
pub struct ListedKey {
    #[serde(flatten)]
    key: StoredFidoCredential,
    /// Whether a ceremony on this computer can end with the silo open, by
    /// core's rule (kind, derivation and id shape), so the interface never
    /// keeps a second, weaker copy of it.
    usable: bool,
    /// A Touch ID or Face ID key enrolled before core 1.13, whose wrap key a
    /// copy of storage would give a quantum computer. Still opens; the Mac or
    /// iPhone holding it is asked to add a new one and remove this.
    superseded: bool,
}

#[tauri::command(async)]
pub fn fido_list_keys(app: AppHandle) -> Result<Vec<ListedKey>, String> {
    let root = vault_dir(&app)?;
    let keys = keys_or_empty(&root)?;
    let usable: std::collections::HashSet<&str> =
        keys.usable().map(|k| k.credential_id.as_str()).collect();
    // Tombstones are bookkeeping, not keys: showing a removed key in the list
    // would read as the removal having failed.
    Ok(keys
        .active()
        .map(|k| ListedKey {
            usable: usable.contains(k.credential_id.as_str()),
            superseded: k.derivation_superseded(),
            key: k.clone(),
        })
        .collect())
}

/// Renames one enrolled key.
///
/// The label is the only way to tell two keys apart at a glance: the list
/// otherwise offers a slot number and twelve hex characters. Local only,
/// as far as this command goes; the next sync pass republishes the key
/// envelopes, and the label rides along with them.
#[tauri::command(async)]
pub fn fido_rename_key(app: AppHandle, credential_id: String, label: String) -> Result<(), String> {
    let root = crate::state::unlocked_silo(&app)?.path;
    let mut keys = load_fido_keys(&root).map_err(|e| e.to_string())?;
    let label = label.trim();
    if label.is_empty() {
        return Err(crate::err::coded!("err.key_name_needed", "Give the key a name.").into());
    }
    if label.chars().count() > MAX_KEY_LABEL {
        return Err(crate::err::coded!("err.name_too_long", "That name is too long.").into());
    }

    let key = keys
        .keys
        .iter_mut()
        .find(|k| k.credential_id == credential_id.trim())
        .ok_or_else(|| {
            crate::err::coded!("err.key_not_found", "That key was not found.").to_string()
        })?;
    key.label = label.to_string();
    // A label, so the set of keys that open the silo is unchanged.
    save_fido_keys(&root, &keys, silentsilo_vault::Authority::Machine)
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Whether the removal is finished, or still owed to storage.
///
/// The difference matters to the person doing it: until the envelope is gone
/// from the bucket, the key they just removed still opens the vault from any
/// other machine, and telling them it is done would be false.
#[derive(serde::Serialize)]
pub struct RemoveKeyOutcome {
    pub published: bool,
    /// Targets the envelope was left on because they are append-only. The
    /// key still opens the vault from anything that can read them, and the
    /// only real revocation there is rotating the vault key. Named rather
    /// than counted, so the user knows which storage to think about.
    pub withheld: Vec<String>,
}

#[tauri::command]
pub async fn fido_remove_key(
    app: AppHandle,
    credential_id: String,
) -> Result<RemoveKeyOutcome, String> {
    let _sync = crate::commands::sync::hold_sync(&app).await?;
    let silo = crate::state::unlocked_silo(&app)?;
    let root = silo.path.clone();
    let mut keys = load_fido_keys(&root).map_err(|e| e.to_string())?;
    let credential_id = credential_id.trim().to_string();

    // "Do not leave this machine without a way in", narrower than "do not
    // leave the silo with one key": revoking a lost laptop's Touch ID key
    // must stay possible from here. The count is of *usable* keys, or an
    // unusable one would stand in for the key this machine needs.
    // Only keys this machine has enrolled or unlocked with count: one taken
    // in from storage could have been planted there.
    let confirmed = || keys.usable().filter(|k| !k.unconfirmed);
    let removing_usable = confirmed().any(|k| k.credential_id == credential_id);
    // The unlock password is a way in on every computer, so with one the
    // last key may go: the silo then opens with the password and the code.
    let has_password = silentsilo_app::flows::has_password(&root);
    if removing_usable && confirmed().count() <= 1 && !has_password {
        return Err(
            crate::err::coded!("err.keep_one_key", "Keep at least one key enrolled.").into(),
        );
    }
    // With the password as the only way left, the recovery code has to be
    // there beside it, as it is for a first password.
    if removing_usable
        && confirmed().count() <= 1
        && has_password
        && !silentsilo_vault::has_recovery_code(&root)
    {
        return Err(crate::commands::password::NEEDS_RECOVERY.into());
    }
    // The other door to what turning the code off refuses: with no recovery
    // code, the last key that is not tied to one computer stays.
    if !has_password
        && leaves_no_way_back(
            &keys,
            &credential_id,
            silentsilo_vault::has_recovery_code(&root),
        )
    {
        return Err(crate::err::coded!(
            "err.keep_portable_key",
            "This silo has no recovery code, and this is its last key that is not tied to one computer. Make a new recovery code or add another key that is not tied to one computer before removing it."
        )
        .into());
    }

    // An organisation's key is the company's way back into a silo it
    // provisioned, so retiring one takes another organisation key in hand.
    // Enforced here rather than hidden in the UI: this command is reachable
    // from anything that can call the backend. The key being retired counts as
    // proof of itself, which is what lets a company rotate its own key and
    // what lets it hand a silo over by retiring the last one.
    let proof = if keys
        .active()
        .any(|k| k.credential_id == credential_id && k.managed())
    {
        Some(prove_organisation_key(&app, &keys, "organisation key").await?)
    } else {
        // Taking a key away is asked for with a key too, any enrolled one,
        // the key going included.
        crate::commands::vault::confirm_lasting_change(
            &app,
            crate::commands::vault::Presence::RemoveKey,
        )
        .await?;
        None
    };

    let label = keys
        .active()
        .find(|k| k.credential_id == credential_id)
        .map(|k| k.label.clone())
        .unwrap_or_default();
    crate::audit::record_off_thread(
        &app,
        silo.id,
        crate::audit::event(crate::audit::codes::KEY_REMOVED).on(credential_id.clone(), label),
    )
    .await?;
    let Some(key) = keys
        .keys
        .iter_mut()
        .find(|k| !k.revoked && k.credential_id == credential_id)
    else {
        return Err(crate::err::coded!("err.key_not_found", "That key was not found.").into());
    };

    // Marked rather than dropped, so a delete that never reaches storage is
    // retried by every later sync pass instead of being forgotten. The key
    // stops opening this silo on this machine either way: `active()` is what
    // unlock consults.
    let was_confirmed = !key.unconfirmed;
    key.revoked = true;
    save_fido_keys(&root, &keys, authority(proof.as_ref())).map_err(|e| e.to_string())?;
    // The last key gone, the local key envelope goes under the password: left
    // under the removed key, that key would still open it.
    if !keys.active().any(|k| !k.wrapped_dek.is_empty())
        && let Ok(envelope) = silentsilo_vault::password::load_password_envelope(&root)
        && let Err(e) = silentsilo_app::flows::guard_with_password(&root, silo.id, &envelope)
    {
        crate::diagnostics::warn(
            "revoke",
            format_args!("the local key envelope is still under the removed key: {e}"),
        );
    }

    // A Touch ID key is this Mac's own: once it opens nothing, it goes from
    // the keychain too. Any other key is left to whoever holds it. Only one
    // this silo enrolled or unlocked with here, and only when no other silo
    // on this Mac still uses it: an id taken in from storage could name
    // another silo's key.
    let elsewhere = silentsilo_vault::load_registry(&crate::state::app_data_dir(&app)?)
        .silos
        .iter()
        .filter(|other| other.id != silo.id)
        .filter_map(|other| load_fido_keys(&other.path).ok())
        .any(|other| other.active().any(|k| k.credential_id == credential_id));
    if was_confirmed
        && !elsewhere
        && let Ok(raw) = hex::decode(&credential_id)
        && let Err(e) = silentsilo_fido::forget_platform_key(&raw)
    {
        crate::diagnostics::warn(
            "revoke",
            format_args!("the Touch ID key is still in the keychain: {e}"),
        );
    }

    // Removing it locally is not revocation once envelopes are shared: the
    // copy in the bucket would still let anyone holding the physical key
    // unlock the vault from another device.
    // Every target, not just the first: an envelope left on the second one
    // is a key that still unlocks the vault from any device that can read
    // it, which is precisely what removing it was meant to stop. This silo's
    // copies, not the focused one's: focus can move during the key check.
    let targets = crate::state::targets_for(silo.id);
    if targets.is_empty() {
        return Ok(RemoveKeyOutcome {
            published: false,
            withheld: Vec::new(),
        });
    }

    let mut withheld = Vec::new();
    for target in &targets {
        // An append-only target is not asked. Trying and being refused would
        // read as a transient failure and be retried for ever, and the
        // outcome is the same either way: the envelope stays readable there.
        if !target.role.allows_delete() {
            withheld.push(target.label.clone());
            continue;
        }
        if let Err(e) = silentsilo_sync::revoke_key_envelope(&*target.store, &credential_id).await {
            crate::diagnostics::warn(
                "revoke",
                format_args!("the key envelope is still in storage: {e}"),
            );
            return Ok(RemoveKeyOutcome {
                published: false,
                withheld,
            });
        }
    }

    // The tombstone stays. Deleting the envelope is half of revocation; the
    // other half is the sealed marker in `keys/revoked/`, which tells every
    // other device to stop trusting the key, and only the sync pass writes
    // it. Dropping the tombstone here, as this used to, meant no marker was
    // ever written: a device that still had the key published it again, and
    // the next pass here added it back. The pass drops the tombstone once
    // storage holds the marker.
    Ok(RemoveKeyOutcome {
        published: true,
        withheld,
    })
}

/// What a rotation did, and what it cost.
#[derive(serde::Serialize)]
pub struct RotateOutcome {
    /// Objects re-sealed across every target that accepts writes.
    pub resealed: usize,
    /// Damaged objects that opened under no key before the change either,
    /// left as they were.
    pub unreadable: usize,
    /// Security keys that still open the silo. Everything else enrolled
    /// before now does not.
    pub kept: Vec<String>,
    /// Keys that stopped working, by label, so the screen can name them
    /// rather than say "some".
    pub retired: Vec<String>,
    /// The new recovery code, shown once. The old one stopped working the
    /// moment the key changed, and leaving a silo with fewer keys and no
    /// recovery code is the wrong direction to fail in.
    pub recovery_code: String,
    /// Targets the app never deletes from, so their old objects could not be
    /// re-sealed and stay readable with the old key.
    pub unchanged_targets: Vec<String>,
}

/// Everything but the recovery code.
impl std::fmt::Debug for RotateOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RotateOutcome")
            .field("resealed", &self.resealed)
            .field("unreadable", &self.unreadable)
            .field("kept", &self.kept)
            .field("retired", &self.retired)
            .field("unchanged_targets", &self.unchanged_targets)
            .finish_non_exhaustive()
    }
}

/// Puts a rotation's new key in force, together with the snapshot under it.
///
/// The two have to move as one. Without its working copy `vault.db.enc` is
/// all a silo has, and a silo whose key says one thing and whose snapshot
/// says another opens exactly never.
/// Ordered so that the only gap a crash can land in is recoverable: the
/// staged snapshot is written first, the keys commit, then the staged file
/// is renamed into place. Dying between the last two leaves the new key in
/// force beside a snapshot under the old one, which is what
/// `VaultPaths::db_enc_staged_path` exists for and what unlock now finishes.
///
/// The re-wrapped keys and the new recovery envelope commit with the key,
/// in core, so no crash can leave the new key in force and nothing that
/// opens it. Past the commit the session holds a key the silo no longer
/// uses, so an error there locks.
#[allow(clippy::too_many_arguments)]
fn commit_keys_and_snapshot(
    app: &AppHandle,
    silo: &silentsilo_vault::SiloEntry,
    root: &std::path::Path,
    new_dek: &silentsilo_crypto::MasterDek,
    keys: &silentsilo_vault::StoredFidoKeys,
    authority: silentsilo_vault::Authority<'_>,
    recovery: &silentsilo_vault::RecoveryEnvelope,
    password: &PasswordAfter,
) -> Result<(), String> {
    let paths = silentsilo_vault::VaultPaths::new(root.to_path_buf());
    let staged_db = paths.db_enc_staged_path();
    {
        let state = app.state::<AppState>();
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        let session = sessions.get(&silo.id).ok_or_else(|| {
            "The silo closed part way through replacing the encryption key.".to_string()
        })?;
        session
            .stage_local_backup(new_dek, &staged_db)
            .map_err(|e| e.to_string())?;
    }

    match password {
        PasswordAfter::Untouched => {
            silentsilo_vault::rotation::commit_rotation_with(root, keys, authority, Some(recovery))
        }
        PasswordAfter::Sealed(envelope) => {
            silentsilo_vault::rotation::commit_rotation_with_password(
                root,
                keys,
                authority,
                Some(recovery),
                Some(envelope),
            )
        }
        PasswordAfter::Dropped => silentsilo_vault::rotation::commit_rotation_with_password(
            root,
            keys,
            authority,
            Some(recovery),
            None,
        ),
    }
    .map_err(|e| e.to_string())?;
    // Past the commit nothing may return an error: the caller would drop the
    // new recovery code, and the old one no longer works. Unlock adopts the
    // staged snapshot, so a rename refused here is finished there.
    if let Err(e) = silentsilo_core::rename_with_retry(&staged_db, &paths.db_enc_path()) {
        crate::diagnostics::warn(
            "rotation",
            format_args!("snapshot left staged, adopted on the next unlock: {e}"),
        );
        crate::commands::vault::lock_all_silos(app);
        return Ok(());
    }
    // The spare copy as well, or the fallback path opens the old one and
    // reports the database as corrupt. The next lock writes it again.
    let _ = std::fs::copy(paths.db_enc_path(), paths.db_enc_backup_path());
    Ok(())
}

/// [`commit_keys_and_snapshot`] on the blocking pool: it exports and seals
/// the whole index, which held an async worker for as long as that took.
#[allow(clippy::too_many_arguments)]
async fn commit_blocking(
    app: &AppHandle,
    silo: &silentsilo_vault::SiloEntry,
    root: &std::path::Path,
    new_dek: &silentsilo_crypto::MasterDek,
    keys: &silentsilo_vault::StoredFidoKeys,
    org_proof: Option<silentsilo_vault::OrgProof>,
    recovery: &silentsilo_vault::RecoveryEnvelope,
    password: PasswordAfter,
) -> Result<(), String> {
    let (app, silo, root, new_dek, keys, recovery) = (
        app.clone(),
        silo.clone(),
        root.to_path_buf(),
        new_dek.clone(),
        keys.clone(),
        recovery.clone(),
    );
    run_blocking(move || {
        commit_keys_and_snapshot(
            &app,
            &silo,
            &root,
            &new_dek,
            &keys,
            authority(org_proof.as_ref()),
            &recovery,
            &password,
        )
    })
    .await
}

/// What a key change does with the unlock password.
#[derive(Clone)]
pub(crate) enum PasswordAfter {
    /// The silo has none, and gets none.
    Untouched,
    /// Sealed under the new key: the password typed for the change.
    Sealed(silentsilo_vault::password::PasswordEnvelope),
    /// The silo had one and the change drops it.
    Dropped,
}

/// The password a key change keeps, sealed under the new key. Only the
/// current one: a new password is set in Settings, where it is typed twice
/// and measured. A typo here would otherwise become the password on every
/// device without anyone knowing.
async fn seal_for_rotation(
    root: &std::path::Path,
    silo: &silentsilo_vault::SiloEntry,
    old_dek: &silentsilo_crypto::MasterDek,
    new_dek: &silentsilo_crypto::MasterDek,
    kek: &silentsilo_crypto::ContentKek,
    password: Option<zeroize::Zeroizing<String>>,
) -> Result<PasswordAfter, String> {
    let had = silentsilo_app::flows::has_password(root);
    let Some(password) = password else {
        return Ok(if had {
            PasswordAfter::Dropped
        } else {
            PasswordAfter::Untouched
        });
    };
    let context = silentsilo_app::flows::password_context(root, &silo.name, &[]);
    let earliest = silentsilo_vault::password::load_password_envelope(root)
        .map(|e| {
            e.created_at
                .saturating_add(1)
                .min(silentsilo_sync::unlock_password::date_ceiling())
        })
        .unwrap_or(0);
    let (old_dek, new_dek, kek, root) = (
        old_dek.clone(),
        new_dek.clone(),
        kek.clone(),
        root.to_path_buf(),
    );
    run_blocking(move || {
        if !had {
            return Err(crate::err::coded!(
                "err.rotate_no_password",
                "This silo has no unlock password to keep. Set one under Unlocking after the change."
            )
            .into());
        }
        silentsilo_app::flows::check_password(&root, &password, &kek, &old_dek)?;
        let inputs: Vec<&str> = context.iter().map(String::as_str).collect();
        // Accepted when it was set, so its warning is not asked again.
        let mut envelope = silentsilo_vault::password::seal_under_password(
            &new_dek, &kek, &password, &inputs, true,
        )
        .map_err(|e| e.to_string())?;
        envelope.date_after(earliest, &kek, &new_dek);
        Ok(PasswordAfter::Sealed(envelope))
    })
    .await
}

/// After a key change: the password sealed under the new key goes to every
/// copy, or a dropped one is removed from them, so no copy keeps an envelope
/// under the retired key. Best effort, as the recovery envelope's.
async fn publish_password_after(
    silo_id: uuid::Uuid,
    root: &std::path::Path,
    kek: &silentsilo_crypto::ContentKek,
    new_dek: &silentsilo_crypto::MasterDek,
    password: &PasswordAfter,
) {
    let targets = crate::state::targets_for(silo_id);
    match password {
        PasswordAfter::Untouched => {}
        PasswordAfter::Sealed(envelope) => {
            for target in &targets {
                if let Err(e) = silentsilo_sync::unlock_password::ensure_password_envelope(
                    &*target.store,
                    envelope,
                    kek,
                    new_dek,
                )
                .await
                {
                    crate::diagnostics::warn(
                        "rotation",
                        format_args!("the password did not reach {}: {e}", target.label),
                    );
                }
            }
        }
        PasswordAfter::Dropped => {
            // This device's own roles, as for every key change: the shared
            // role keeps content, not a credential that was dropped.
            let pairs: Vec<(&dyn silentsilo_store::ObjectStore, bool)> = targets
                .iter()
                .map(|t| (&*t.store, t.role.allows_delete()))
                .collect();
            if let Err(e) =
                silentsilo_sync::unlock_password::remove_password_by(&pairs, kek, new_dek, root)
                    .await
            {
                crate::diagnostics::warn(
                    "rotation",
                    format_args!("the dropped password is still in storage: {e}"),
                );
            }
        }
    }
}

/// A new recovery code and its envelope. Argon2id, so on the blocking pool.
async fn recovery_envelope_blocking(
    dek: &silentsilo_crypto::MasterDek,
    kek: &silentsilo_crypto::ContentKek,
) -> Result<(String, silentsilo_vault::RecoveryEnvelope), String> {
    let (dek, kek) = (dek.clone(), kek.clone());
    run_blocking(move || {
        silentsilo_vault::create_recovery_envelope(&dek, &kek).map_err(|e| e.to_string())
    })
    .await
}

/// Locks every silo from async code: each close seals a snapshot.
async fn lock_all_blocking(app: &AppHandle) {
    let app = app.clone();
    let _ = run_blocking(move || {
        crate::commands::vault::lock_all_silos(&app);
        Ok(())
    })
    .await;
}

/// Whether the key a ceremony produced opens the envelope this silo keeps
/// for that credential, to the key the silo uses now. Asked before a key
/// change touches anything: a wrap key that does not would leave the new key
/// wrapped under something that never opened the silo.
fn opens_current_key(
    keys: &StoredFidoKeys,
    credential_id: &str,
    label: &str,
    wrap_keys: &[&[u8; 32]],
    current: &silentsilo_crypto::MasterDek,
) -> Result<(), String> {
    let opened = keys
        .active()
        .find(|k| k.credential_id == credential_id)
        .and_then(|k| {
            wrap_keys
                .iter()
                .find_map(|key| silentsilo_vault::unwrap_dek_hex(&k.wrapped_dek, key).ok())
        });
    match opened {
        Some(dek) if dek.as_bytes() == current.as_bytes() => Ok(()),
        _ => Err(format!(
            "\u{201c}{label}\u{201d} does not open this silo's current encryption key, so nothing \
             was changed. Try again with that key."
        )),
    }
}

/// The secrets a ceremony brought back, verified first.
fn candidates(unlock: &silentsilo_fido::UnlockMaterial) -> Vec<&[u8; 32]> {
    std::iter::once(&unlock.wrap_key)
        .chain(unlock.unverified_wrap_key.as_ref())
        .collect()
}

/// What to say when a rotation stops after storage has been touched.
///
/// The key is staged, some objects have moved to it, and going back is not
/// possible: only the staged key opens what has already been re-sealed. So
/// the message names the state and points at the one action that leads out
/// of it, rather than describing a failure that left nothing behind.
/// The touches are done and storage is being converted, which on a large
/// silo takes minutes: the touch instruction is replaced by what runs.
fn reseal_started(app: &AppHandle) {
    emit_fido_progress(
        app,
        Prompt::new(
            "rotating",
            "Replacing the encryption key. Keep the app open until it finishes.",
        ),
    );
}

/// Each object moved to the new key on `target`, a few times a second.
fn reseal_reporter<'a>(
    app: &'a AppHandle,
    target: &'a str,
) -> impl FnMut(usize, usize) + Send + 'a {
    let mut last: Option<std::time::Instant> = None;
    move |done, total| {
        if done < total && last.is_some_and(|t| t.elapsed() < std::time::Duration::from_millis(250))
        {
            return;
        }
        last = Some(std::time::Instant::now());
        emit_fido_progress(
            app,
            Prompt::new(
                "rotating_count",
                format!("Moving the files on {target} to the new key: {done} of {total}"),
            )
            .with("target", target)
            .with("done", done.to_string())
            .with("total", total.to_string()),
        );
    }
}

fn unfinished(target: &str, why: &str) -> String {
    format!(
        "Replacing the encryption key stopped part way through {target} ({why}). Nothing is lost: \
         the new key is saved and what was already converted opens with it. Finish replacing \
         the encryption key under Settings, Advanced, with any enrolled key. Do not start again."
    )
}

/// Changes the key everything in this silo is encrypted under. Removing a
/// security key is not always enough: on storage that keeps what it is
/// asked to delete, the envelope stays readable and the key keeps working,
/// and rotating is the only real revocation there.
///
/// `keep` names the credentials that should still open the silo, and every
/// one has to be touched during this call, because re-wrapping needs the
/// key itself. Anything not named stops working, which is the point.
/// Content is never re-encrypted: only the content KEK is re-wrapped, so a
/// terabyte rotates as fast as a megabyte.
#[tauri::command]
pub async fn vault_rotate_key(
    app: AppHandle,
    keep: Vec<String>,
    password: Option<String>,
) -> Result<RotateOutcome, String> {
    let password = password.map(zeroize::Zeroizing::new);
    if keep.is_empty() && password.is_none() {
        return Err(crate::err::coded!(
            "err.keep_one_key_choose",
            "Choose at least one key to keep, or nothing would open this silo."
        )
        .into());
    }
    let _sync = crate::commands::sync::hold_sync(&app).await?;

    let (old_dek, kek, root, vault_id, silo) = {
        let silo = crate::state::active_silo(&app)?;
        let state = app.state::<AppState>();
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        let session = sessions.get(&silo.id).ok_or_else(|| {
            crate::err::coded!(
                "err.unlock_before_rotate",
                "Unlock the silo before replacing the encryption key."
            )
            .to_string()
        })?;
        (
            session.dek.clone(),
            session.kek.clone(),
            session.paths.root.clone(),
            session.vault_id.to_string(),
            silo,
        )
    };
    // Held open for the length of it: resealing a long history on slow
    // storage outlasted the auto-lock, which stopped it part way.
    let _open = crate::state::hold_open(&app, silo.id);

    // A rotation that stopped part way is finished, never started again.
    // Staging a second key writes over the first, and the objects the first
    // attempt already re-sealed then open under neither: not the old key,
    // which they have moved past, and not the second staged key, which never
    // saw them. That is unrecoverable, so the only way past this point is
    // `vault_rotate_resume`.
    if silentsilo_vault::rotation::rotation_pending(&root) {
        return Err(
            "Replacing the encryption key of this silo was started and never finished. Finish \
             that first under Settings, Advanced: starting again would make what was already \
             converted unreadable."
                .into(),
        );
    }

    // A silo that opens with only the password has no key file.
    let mut keys = keys_or_empty(&root)?;
    let labelled: std::collections::HashMap<String, String> = keys
        .active()
        .map(|k| (k.credential_id.clone(), k.label.clone()))
        .collect();
    for id in &keep {
        if !labelled.contains_key(id) {
            return Err(format!("{id} is not a key enrolled on this silo."));
        }
    }
    // A key from another device cannot be touched here, so keeping it would
    // fail at its ceremony. Said now, by name, before any prompt.
    for id in &keep {
        if !keys.usable().any(|k| &k.credential_id == id) {
            let label = labelled.get(id).filter(|l| !l.is_empty());
            return Err(format!(
                "“{}” is a key from another device, so this computer cannot keep it. Leave it \
                 unticked: it stops opening the silo, and can be added again from its own device.",
                label.map(String::as_str).unwrap_or("That key")
            ));
        }
    }

    // Rotation is retirement and a fresh recovery code in one operation, so
    // on an administered silo it answers to the same rule as each of them
    // alone. Without this, keeping only your own key was a one-screen way
    // around every other guard: the organisation's keys cannot be in the
    // keep list of someone who cannot touch them.
    let org_proof = organisation_proof_if_needed(&app, &keys, "encryption key").await?;
    // No key to touch: the change is confirmed as any lasting one is, with
    // the password typed again.
    if keep.is_empty() {
        crate::commands::vault::confirm_lasting_change(
            &app,
            crate::commands::vault::Presence::Rotate,
        )
        .await?;
    }
    crate::audit::record_off_thread(
        &app,
        silo.id,
        crate::audit::event(crate::audit::codes::SILO_KEY_ROTATED).with("kept", keep.len()),
    )
    .await?;

    // Every target has to be reached, so one that will not open stops this
    // before any touch: skipped, it would keep the old key readable.
    let every_target = crate::state::every_target_for(silo.id)?;

    // Every touch first, before anything on disk or in storage changes. A key
    // the user cannot produce is a rotation that should not have started, and
    // finding that out half way through is how a silo ends up with a new key
    // nobody holds.
    let mut wrap_keys: Vec<(String, [u8; 32])> = Vec::new();
    for (nth, id) in keep.iter().enumerate() {
        let label = labelled.get(id).cloned().unwrap_or_default();
        emit_fido_progress(
            &app,
            Prompt::new("keep_key", format!("Use “{label}” to keep it working"))
                .with("label", &label),
        );
        // Same platform constraint as enrolment: one ceremony at a time, and
        // the next one has to wait for the last to be torn down. Rotating two
        // keys is two ceremonies back to back, so every touch after the first
        // gets the same pause.
        if nth > 0 {
            settle_between_ceremonies().await;
        }
        let raw = hex::decode(id).map_err(|_| "That key id is not readable.".to_string())?;
        let vault = vault_id.clone();
        let wanted = authenticator_of(&keys, id);
        let check = crate::commands::vault::envelope_check(&keys.keys);
        let unlock = run_fido_settling(&app, move || {
            silentsilo_fido::derive_unlock_material_opening(
                std::slice::from_ref(&raw),
                &vault,
                wanted,
                Some(&check),
            )
        })
        .await?;
        // A key added before it had a PIN proves itself with the secret it
        // gave then, and is re-sealed under the one it gives now: after the
        // rotation it opens the silo on Windows too.
        opens_current_key(&keys, id, &label, &candidates(&unlock), &old_dek)?;
        wrap_keys.push((id.clone(), unlock.wrap_key));
    }

    // From here the silo changes. The new key is written beside the old one
    // rather than over it, so a crash before the commit below leaves the silo
    // opening exactly as it did.
    let new_dek = silentsilo_crypto::generate_dek();
    // Sealed before anything is staged: a password the floor refuses stops
    // the change here, with nothing touched.
    let password_after =
        seal_for_rotation(&root, &silo, &old_dek, &new_dek, &kek, password).await?;
    silentsilo_vault::rotation::stage_rotation(&root, &new_dek, &kek, &old_dek)
        .map_err(|e| e.to_string())?;

    // Storage second, and only now, because the staged key is on disk: an
    // object re-sealed under a key that exists only in memory is one no
    // surviving key opens.
    reseal_started(&app);
    let mut resealed = 0;
    let mut unreadable = 0;
    let mut unchanged_targets = Vec::new();
    for target in every_target {
        if !target.role.allows_delete() {
            // Append-only, so its objects cannot be overwritten. Named rather
            // than skipped quietly: what is there stays readable with the old
            // key, which is the one thing rotation is meant to stop.
            unchanged_targets.push(target.label);
            continue;
        }
        // Errors here leave a rotation staged and storage part-way through
        // it, which is exactly the state `vault_rotate_resume` exists for.
        // The message says so rather than claiming nothing happened: it once
        // said "the key was left unchanged", which sent people back to start
        // a second rotation over the objects the first had already moved.
        let outcome = sync::reseal_under_new_key(
            &*target.store,
            &old_dek,
            &new_dek,
            &mut reseal_reporter(&app, &target.label),
        )
        .await
        .map_err(|e| unfinished(&target.label, &e.to_string()))?;
        if !outcome.failed.is_empty() {
            return Err(unfinished(
                &target.label,
                &format!(
                    "{} files would not move to the new key. The first was {}: {}",
                    outcome.failed.len(),
                    outcome.failed[0].0,
                    outcome.failed[0].1
                ),
            ));
        }
        resealed += outcome.resealed;
        unreadable += outcome.unreadable.len();
    }

    let mut retired: Vec<String> = Vec::new();
    for credential in keys.keys.iter_mut() {
        match wrap_keys
            .iter()
            .find(|(id, _)| *id == credential.credential_id)
        {
            Some((_, wrap_key)) => {
                credential.wrapped_dek = hex::encode(
                    silentsilo_vault::wrap_dek_bytes(&new_dek, wrap_key)
                        .map_err(|e| e.to_string())?,
                );
            }
            // Not offered, so it no longer opens anything. The record is kept
            // and marked rather than deleted, so its published envelope goes
            // the same way an ordinary removal's does.
            None => {
                if !credential.revoked {
                    retired.push(credential.label.clone());
                }
                credential.revoked = true;
            }
        }
    }

    // A new recovery code, because the old one unwraps the old key and would
    // fail at the worst moment. Generated rather than offered: the silo has
    // just lost keys, so leaving it without a way back is the wrong
    // direction to fail in.
    // The content KEK is the one key a rotation leaves alone, so the tag on
    // the new envelope is the same one every other device verifies.
    let (recovery_code, envelope) = recovery_envelope_blocking(&new_dek, &kek).await?;

    // The switch. Everything above can be repeated and none of it is
    // visible to the next unlock until this runs.
    commit_blocking(
        &app,
        &silo,
        &root,
        &new_dek,
        &keys,
        org_proof,
        &envelope,
        password_after.clone(),
    )
    .await?;
    publish_recovery_envelope(silo.id, &envelope).await;
    publish_key_envelopes_now(silo.id, &root).await;
    publish_password_after(silo.id, &root, &kek, &new_dek, &password_after).await;

    // Locked rather than kept open. The session in memory holds the old key,
    // and every read it makes from here would be against a silo that has
    // moved on.
    lock_all_blocking(&app).await;

    Ok(RotateOutcome {
        resealed,
        unreadable,
        kept: keep,
        retired,
        recovery_code,
        unchanged_targets,
    })
}

/// Whether a key change was started on this silo and never finished.
///
/// Cheap and local: the presence of a staged key is the whole answer. The UI
/// asks on unlock, because a silo in this state syncs against storage that is
/// part-way converted and every pass will look broken until it is finished.
#[tauri::command(async)]
pub fn vault_rotation_pending(app: AppHandle) -> Result<bool, String> {
    Ok(silentsilo_vault::rotation::rotation_pending(&vault_dir(
        &app,
    )?))
}

/// What finishing an interrupted key change produced.
///
/// The recovery code is the reason this is a struct rather than a count.
/// Resuming mints a new one, because the old code unwraps the key that just
/// stopped being current; a resume that generated it and threw it away left
/// the silo reporting a recovery code nobody had ever seen.
#[derive(serde::Serialize)]
pub struct ResumeOutcome {
    pub resealed: usize,
    /// As in [`RotateOutcome`].
    pub unreadable: usize,
    /// Shown once, exactly as a rotation started here shows it.
    pub recovery_code: String,
    /// Targets the app never deletes from, so their copy of the old
    /// recovery envelope stays readable with the old code.
    pub unchanged_targets: Vec<String>,
}

/// Everything but the recovery code.
impl std::fmt::Debug for ResumeOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResumeOutcome")
            .field("resealed", &self.resealed)
            .field("unreadable", &self.unreadable)
            .field("unchanged_targets", &self.unchanged_targets)
            .finish_non_exhaustive()
    }
}

/// Carries an interrupted key change through to the end, always forward:
/// once an object in storage is re-sealed, only the staged key opens it.
/// Resuming needs one key touched, and any enrolled key will do, including
/// one that did not start the rotation, because the staged key is wrapped
/// under the old vault key that every unlock produces.
#[tauri::command]
pub async fn vault_rotate_resume(
    app: AppHandle,
    credential: Option<String>,
    password: Option<String>,
    drop_password: Option<bool>,
) -> Result<ResumeOutcome, String> {
    let password = password.map(zeroize::Zeroizing::new);
    let credential = credential.filter(|c| !c.is_empty());
    let _sync = crate::commands::sync::hold_sync(&app).await?;
    let (old_dek, kek, root, vault_id, silo) = {
        let silo = crate::state::active_silo(&app)?;
        let state = app.state::<AppState>();
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        let session = sessions.get(&silo.id).ok_or_else(|| {
            "Unlock the silo first, then finish replacing the encryption key.".to_string()
        })?;
        (
            session.dek.clone(),
            session.kek.clone(),
            session.paths.root.clone(),
            session.vault_id.to_string(),
            silo,
        )
    };
    // Held open for the length of it: resealing a long history on slow
    // storage outlasted the auto-lock, which stopped it part way.
    let _open = crate::state::hold_open(&app, silo.id);

    if !silentsilo_vault::rotation::rotation_pending(&root) {
        return Err(crate::err::coded!(
            "err.rotation_nothing_to_finish",
            "There is nothing to finish: the encryption key is not being replaced."
        )
        .into());
    }
    let new_dek = silentsilo_vault::rotation::load_staged_dek(&root, &old_dek).map_err(|_| {
        "The new encryption key cannot be read with this silo's current key.".to_string()
    })?;

    let mut keys = keys_or_empty(&root)?;
    // Finished with a key, or, on a silo that has the password, with the
    // password typed again and sealed under the new key.
    let Some(credential) = credential else {
        if password.is_none() || !silentsilo_app::flows::has_password(&root) {
            return Err(crate::err::coded!(
                "err.key_not_enrolled",
                "That key is not enrolled on this silo."
            )
            .into());
        }
        return resume_with_password(app, silo, root, old_dek, new_dek, kek, keys, password).await;
    };
    // Finished with a key and the field left empty, the password would stop
    // working on every device: only when that was chosen.
    if password.is_none()
        && silentsilo_app::flows::has_password(&root)
        && drop_password != Some(true)
    {
        return Err(crate::err::coded!(
            "err.rotate_password_needed",
            "Type the unlock password too, so it keeps working after the change."
        )
        .into());
    }
    let label = keys
        .active()
        .find(|k| k.credential_id == credential)
        .map(|k| k.label.clone())
        .ok_or_else(|| {
            crate::err::coded!(
                "err.key_not_enrolled",
                "That key is not enrolled on this silo."
            )
            .to_string()
        })?;

    // Finishing drops every key but the chosen one, so on an administered
    // silo it is the same operation as starting and answers to the same
    // rule. An interrupted company rotation must not become an employee's
    // way to finish it with only their own key.
    let org_proof = organisation_proof_if_needed(&app, &keys, "encryption key").await?;
    let every_target = crate::state::every_target_for(silo.id)?;

    // The touch first, as when starting: a key nobody can produce leaves this
    // exactly where it was rather than half further along.
    emit_fido_progress(
        &app,
        Prompt::new(
            "finish_with_key",
            format!("Use “{label}” to finish replacing the encryption key"),
        )
        .with("label", &label),
    );
    let raw = hex::decode(&credential).map_err(|_| "That key id is not readable.".to_string())?;
    let wanted = authenticator_of(&keys, &credential);
    let check = crate::commands::vault::envelope_check(&keys.keys);
    let unlock = run_fido(&app, move || {
        silentsilo_fido::derive_unlock_material_opening(
            std::slice::from_ref(&raw),
            &vault_id,
            wanted,
            Some(&check),
        )
    })
    .await?;
    // Before storage is touched: a key that does not open the current one
    // would be the only key left after this, opening nothing.
    opens_current_key(&keys, &credential, &label, &candidates(&unlock), &old_dek)?;

    // Staged by core 1.9 or earlier, with the new key in the silo folder.
    // Anyone who held the old key and could write the folder could have put
    // their own key there, so it is finished and then replaced at once.
    let from_folder = silentsilo_vault::rotation::staged_by_earlier_release(&root);

    // Idempotent, so whatever the interrupted pass managed is kept and only
    // the rest is done.
    reseal_started(&app);
    let (mut resealed, mut unreadable) =
        reseal_every_target(&app, &every_target, &old_dek, &new_dek).await?;

    // Only this key is known to work now. The others were never re-wrapped,
    // and there is no way to tell from here whether the interrupted pass
    // meant to keep them, so they are marked rather than guessed about.
    rewrap_only(&mut keys, &credential, &new_dek, &unlock.wrap_key)?;

    let (new_dek, org_proof) = if from_folder {
        // The folder's key goes in force first, with a recovery code nobody
        // sees: it is replaced in this same call. Then a rotation like any
        // other, staged on this machine.
        let (_, recovery) = recovery_envelope_blocking(&new_dek, &kek).await?;
        commit_blocking(
            &app,
            &silo,
            &root,
            &new_dek,
            &keys,
            org_proof,
            &recovery,
            PasswordAfter::Untouched,
        )
        .await?;
        let fresh = silentsilo_crypto::generate_dek();
        silentsilo_vault::rotation::stage_rotation(&root, &fresh, &kek, &new_dek)
            .map_err(|e| e.to_string())?;
        (resealed, unreadable) = reseal_every_target(&app, &every_target, &new_dek, &fresh).await?;
        rewrap_only(&mut keys, &credential, &fresh, &unlock.wrap_key)?;
        // The key set is the same, so no proof is needed this time.
        (fresh, None)
    } else {
        (new_dek, org_proof)
    };

    // A new code, and one somebody actually gets to write down. The old code
    // unwraps the key that just stopped being current, so a resume that kept
    // the code to itself left the silo reporting a recovery it had no way
    // back through. Published as well as saved, for the same reason
    // `recovery_generate` publishes: the case this exists for is a machine
    // that has never seen the silo.
    let (recovery_code, recovery) = recovery_envelope_blocking(&new_dek, &kek).await?;
    let password_after =
        seal_for_rotation(&root, &silo, &old_dek, &new_dek, &kek, password).await?;
    commit_blocking(
        &app,
        &silo,
        &root,
        &new_dek,
        &keys,
        org_proof,
        &recovery,
        password_after.clone(),
    )
    .await?;
    let unchanged_targets = publish_recovery_envelope(silo.id, &recovery).await;
    publish_key_envelopes_now(silo.id, &root).await;
    publish_password_after(silo.id, &root, &kek, &new_dek, &password_after).await;

    lock_all_blocking(&app).await;
    Ok(ResumeOutcome {
        resealed,
        unreadable,
        recovery_code,
        unchanged_targets,
    })
}

/// [`vault_rotate_resume`] on a silo finished with the password: every key
/// is marked retired, and the password typed is sealed under the new key.
#[allow(clippy::too_many_arguments)]
async fn resume_with_password(
    app: AppHandle,
    silo: silentsilo_vault::SiloEntry,
    root: std::path::PathBuf,
    old_dek: silentsilo_crypto::MasterDek,
    new_dek: silentsilo_crypto::MasterDek,
    kek: silentsilo_crypto::ContentKek,
    mut keys: StoredFidoKeys,
    password: Option<zeroize::Zeroizing<String>>,
) -> Result<ResumeOutcome, String> {
    if password.is_none() {
        return Err(crate::err::coded!(
            "err.password_ask_cancelled",
            "The password was not given, so nothing changed."
        )
        .into());
    }
    let org_proof = organisation_proof_if_needed(&app, &keys, "encryption key").await?;
    crate::commands::vault::confirm_lasting_change(&app, crate::commands::vault::Presence::Rotate)
        .await?;
    if silentsilo_vault::rotation::staged_by_earlier_release(&root) {
        return Err(crate::err::coded!(
            "err.rotation_needs_key",
            "This key change was started by an older version. Finish it with one of the silo's keys."
        )
        .into());
    }
    let every_target = crate::state::every_target_for(silo.id)?;
    reseal_started(&app);
    let (resealed, unreadable) =
        reseal_every_target(&app, &every_target, &old_dek, &new_dek).await?;
    for key in keys.keys.iter_mut() {
        key.revoked = true;
    }
    let (recovery_code, recovery) = recovery_envelope_blocking(&new_dek, &kek).await?;
    let password_after =
        seal_for_rotation(&root, &silo, &old_dek, &new_dek, &kek, password).await?;
    commit_blocking(
        &app,
        &silo,
        &root,
        &new_dek,
        &keys,
        org_proof,
        &recovery,
        password_after.clone(),
    )
    .await?;
    let unchanged_targets = publish_recovery_envelope(silo.id, &recovery).await;
    publish_key_envelopes_now(silo.id, &root).await;
    publish_password_after(silo.id, &root, &kek, &new_dek, &password_after).await;
    lock_all_blocking(&app).await;
    Ok(ResumeOutcome {
        resealed,
        unreadable,
        recovery_code,
        unchanged_targets,
    })
}

/// Carries every target that accepts deletes from `old` to `new`. Idempotent:
/// what an earlier pass moved is left. Returns how many objects moved and
/// how many open under neither key.
async fn reseal_every_target(
    app: &AppHandle,
    targets: &[crate::state::TargetHandle],
    old: &silentsilo_crypto::MasterDek,
    new: &silentsilo_crypto::MasterDek,
) -> Result<(usize, usize), String> {
    let mut resealed = 0;
    let mut unreadable = 0;
    for target in targets {
        if !target.role.allows_delete() {
            continue;
        }
        let outcome = sync::reseal_under_new_key(
            &*target.store,
            old,
            new,
            &mut reseal_reporter(app, &target.label),
        )
        .await
        .map_err(|e| e.to_string())?;
        if !outcome.failed.is_empty() {
            return Err(format!(
                "{} files on {} still cannot move to the new key, so replacing the encryption \
                 key is unfinished. The first was {}: {}",
                outcome.failed.len(),
                target.label,
                outcome.failed[0].0,
                outcome.failed[0].1
            ));
        }
        resealed += outcome.resealed;
        unreadable += outcome.unreadable.len();
    }
    Ok((resealed, unreadable))
}

/// Wraps `dek` for `credential` alone and marks every other key revoked.
fn rewrap_only(
    keys: &mut StoredFidoKeys,
    credential: &str,
    dek: &silentsilo_crypto::MasterDek,
    wrap_key: &[u8; 32],
) -> Result<(), String> {
    let envelope = silentsilo_vault::wrap_dek_bytes(dek, wrap_key).map_err(|e| e.to_string())?;
    for key in keys.keys.iter_mut() {
        if key.credential_id != credential {
            key.revoked = true;
        } else {
            key.wrapped_dek = hex::encode(&envelope);
        }
    }
    Ok(())
}

/// Puts a fresh recovery envelope on every target that accepts a delete,
/// and names the ones that do not.
///
/// Best effort by design: the code is already in the caller's hand and is
/// about to be shown, so failing here must not swallow it. An append-only
/// target keeps whatever envelope it already has, which the caller says out
/// loud rather than leaving the user to find out.
pub(crate) async fn publish_recovery_envelope(
    silo_id: uuid::Uuid,
    envelope: &silentsilo_vault::RecoveryEnvelope,
) -> Vec<String> {
    let mut unchanged = Vec::new();
    for target in crate::state::targets_for(silo_id) {
        if !target.role.allows_delete() {
            unchanged.push(target.label);
            continue;
        }
        if let Err(e) = sync::push_recovery_envelope(&*target.store, envelope).await {
            crate::diagnostics::warn(
                "recovery",
                format_args!("the new envelope did not reach {}: {e}", target.label),
            );
            unchanged.push(target.label);
        }
    }
    unchanged
}

/// Puts the key envelopes a key change just wrote on every target, as the
/// recovery envelope is. Left to the next sync pass, a key kept through the
/// change was refused on any other device until this one was unlocked and
/// synced again, which after the lock that follows may be never.
///
/// Best effort, as the recovery envelope: the change is done, and the next
/// pass publishes them anyway.
pub(crate) async fn publish_key_envelopes_now(silo_id: uuid::Uuid, root: &std::path::Path) {
    let keys = match load_fido_keys(root) {
        Ok(keys) => keys,
        Err(e) => {
            crate::diagnostics::warn("rotate", format_args!("the keys could not be read: {e}"));
            return;
        }
    };
    for target in crate::state::targets_for(silo_id) {
        if let Err(e) =
            sync::publish_key_envelopes(&*target.store, &keys, target.role.allows_delete()).await
        {
            crate::diagnostics::warn(
                "rotate",
                format_args!("the new key envelopes did not reach {}: {e}", target.label),
            );
        }
    }
}

#[cfg(test)]
mod authenticator_choice_tests {
    #[test]
    fn an_unnamed_security_key_gets_a_name_no_other_key_has() {
        let taken = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        assert_eq!(
            super::default_key_label(super::Authenticator::SecurityKey, &[]),
            "Security key"
        );
        assert_eq!(
            super::default_key_label(
                super::Authenticator::SecurityKey,
                &taken(&["Security key", "Security key 2"])
            ),
            "Security key 3"
        );
    }

    #[test]
    fn an_unnamed_built_in_key_is_named_for_its_kind_not_the_computer() {
        let built_in = super::default_key_label(super::Authenticator::ThisDevice, &[]);
        let expected = if cfg!(windows) {
            "Windows Hello"
        } else if cfg!(target_os = "macos") {
            "Touch ID"
        } else {
            "This computer"
        };
        assert_eq!(built_in, expected);
        assert_eq!(
            super::default_key_label(super::Authenticator::ThisDevice, &[expected.to_string()]),
            format!("{expected} 2")
        );
    }

    use super::{leaves_no_way_back, preferred_authenticator};
    use silentsilo_fido::Authenticator;
    use silentsilo_vault::{StoredFidoCredential, StoredFidoKeys};

    /// A usable key of the given kind: `usable()` insists on the fido2 kind
    /// and the hmac derivation, so anything else would be filtered out and
    /// the test would pass for the wrong reason.
    fn key(platform: bool) -> StoredFidoCredential {
        StoredFidoCredential {
            kind: "fido2".into(),
            derivation: "hmac-secret-v1".into(),
            policy: String::new(),
            credential_id: "aa11".into(),
            public_key: "3059".into(),
            key_slot: 0,
            rp_id: "silentsilo.com".into(),
            label: "a key".into(),
            wrapped_dek: "ff".into(),
            platform,
            revoked: false,
            unconfirmed: false,
            followed: false,
        }
    }

    #[test]
    fn without_a_code_the_last_portable_key_stays() {
        let mut portable = key(false);
        portable.credential_id = "bb22".into();
        let mut hello = key(true);
        hello.credential_id = "cc33".into();
        let keys = StoredFidoKeys {
            keys: vec![portable.clone(), hello.clone()],
        };
        assert!(leaves_no_way_back(&keys, "bb22", false));
        // A code is a way back; so is another portable key.
        assert!(!leaves_no_way_back(&keys, "bb22", true));
        let mut second = portable.clone();
        second.credential_id = "dd44".into();
        let with_two = StoredFidoKeys {
            keys: vec![portable.clone(), second, hello.clone()],
        };
        assert!(!leaves_no_way_back(&with_two, "bb22", false));
        // Removing a platform key is never this case.
        assert!(!leaves_no_way_back(&keys, "cc33", false));
        // A portable key taken in from storage and never used here is no way back.
        let mut planted = portable.clone();
        planted.credential_id = "ee55".into();
        planted.unconfirmed = true;
        let with_planted = StoredFidoKeys {
            keys: vec![portable, planted, hello],
        };
        assert!(leaves_no_way_back(&with_planted, "bb22", false));
    }

    #[test]
    fn a_silo_that_only_has_windows_hello_asks_for_windows_hello() {
        // Left unset, Windows offers the whole passkey menu, and someone who
        // enrolled Hello is asked to find a security key they never had.
        let keys = StoredFidoKeys {
            keys: vec![key(true)],
        };
        assert_eq!(
            preferred_authenticator(&keys),
            Some(Authenticator::ThisDevice)
        );
    }

    #[test]
    fn a_silo_with_only_removable_keys_asks_for_one() {
        let keys = StoredFidoKeys {
            keys: vec![key(false)],
        };
        assert_eq!(
            preferred_authenticator(&keys),
            Some(Authenticator::SecurityKey)
        );
    }

    #[test]
    fn a_silo_with_both_keeps_the_choice() {
        let keys = StoredFidoKeys {
            keys: vec![key(true), key(false)],
        };
        assert_eq!(preferred_authenticator(&keys), None);
    }

    #[test]
    fn a_named_key_is_asked_for_by_its_own_kind() {
        // Rotation touches one key at a time and knows which: asking for
        // "any" would put the passkey menu in front of someone who has that
        // exact key in hand.
        let mut hello = key(true);
        // Hex, like every real credential id: core skips one that is not.
        hello.credential_id = "11aa".into();
        let mut stick = key(false);
        stick.credential_id = "22bb".into();
        let keys = StoredFidoKeys {
            keys: vec![hello, stick],
        };

        assert_eq!(
            super::authenticator_of(&keys, "11aa"),
            Some(Authenticator::ThisDevice)
        );
        assert_eq!(
            super::authenticator_of(&keys, "22bb"),
            Some(Authenticator::SecurityKey)
        );
        // A key this silo does not have decides nothing.
        assert_eq!(super::authenticator_of(&keys, "33cc"), None);
    }

    #[test]
    fn a_listed_key_keeps_its_fields_flat_and_says_whether_it_is_usable() {
        // The interface reads the key's own fields at the top level, as
        // before `usable` existed.
        let json = serde_json::to_value(super::ListedKey {
            key: key(false),
            usable: false,
            superseded: false,
        })
        .unwrap();
        assert_eq!(json["credential_id"], "aa11");
        assert_eq!(json["kind"], "fido2");
        assert_eq!(json["usable"], false);
        assert_eq!(json["superseded"], false);
    }

    #[test]
    fn touch_id_is_enrolled_with_the_v2_derivation_and_a_v1_key_is_superseded() {
        let (kind, derivation) = super::kind_and_derivation(Authenticator::ThisDevice);
        if cfg!(target_os = "macos") {
            assert_eq!(kind, silentsilo_vault::KIND_SECURE_ENCLAVE);
            assert_eq!(derivation, silentsilo_vault::DERIVATION_ECDH_P256_V2);
        } else {
            assert_eq!(kind, silentsilo_vault::KIND_FIDO2);
        }
        let mut old = key(true);
        old.kind = silentsilo_vault::KIND_SECURE_ENCLAVE.into();
        old.derivation = silentsilo_vault::DERIVATION_ECDH_P256_V1.into();
        assert!(old.derivation_superseded());
        old.derivation = silentsilo_vault::DERIVATION_ECDH_P256_V2.into();
        assert!(!old.derivation_superseded());
    }

    #[test]
    fn a_prompt_the_person_ended_is_not_opened_again() {
        assert!(super::ended_by_user(
            "unlock failed: Security key operation cancelled"
        ));
        assert!(super::ended_by_user(
            "enrollment failed: the request timed out"
        ));
        assert!(super::ended_by_user("unlock failed: TimeoutError"));
        assert!(!super::ended_by_user("unlock failed: InvalidStateError"));
    }

    #[test]
    fn a_failure_a_second_try_cannot_change_is_not_retried() {
        for settled in [
            "This key has no PIN.\u{1f}err.key_needs_pin",
            "Update Windows to use security keys.\u{1f}err.windows_update_for_keys",
        ] {
            assert!(super::settled_answer(settled), "{settled}");
            assert!(!super::ended_by_user(settled), "{settled}");
        }
        // An ordinary failure is tried again.
        for transient in [
            "unlock failed: InvalidStateError",
            "enrollment failed: the device is busy",
        ] {
            assert!(!super::settled_answer(transient), "{transient}");
            assert!(!super::ended_by_user(transient), "{transient}");
        }
    }

    #[test]
    fn the_verified_secret_is_tried_before_the_one_given_without_a_pin() {
        let unlock = silentsilo_fido::UnlockMaterial {
            wrap_key: [1; 32],
            credential_id: vec![0xaa, 0x11],
            verified: true,
            unverified_wrap_key: Some([2; 32]),
        };
        assert_eq!(super::candidates(&unlock), vec![&[1u8; 32], &[2u8; 32]]);
        let windows = silentsilo_fido::UnlockMaterial {
            wrap_key: [1; 32],
            credential_id: vec![0xaa, 0x11],
            verified: true,
            unverified_wrap_key: None,
        };
        assert_eq!(super::candidates(&windows), vec![&[1u8; 32]]);
    }

    #[test]
    fn a_key_change_needs_a_key_that_opens_the_current_key() {
        let current = silentsilo_crypto::generate_dek();
        let wrap = [7u8; 32];
        let mut held = key(false);
        held.wrapped_dek = hex::encode(silentsilo_vault::wrap_dek_bytes(&current, &wrap).unwrap());
        let keys = StoredFidoKeys { keys: vec![held] };

        assert!(super::opens_current_key(&keys, "aa11", "Blue", &[&wrap], &current).is_ok());
        let wrong = super::opens_current_key(&keys, "aa11", "Blue", &[&[8u8; 32]], &current);
        assert!(wrong.unwrap_err().contains("nothing was changed"));
        // Opens, but to a key the silo no longer uses.
        let older = silentsilo_crypto::generate_dek();
        assert!(super::opens_current_key(&keys, "aa11", "Blue", &[&wrap], &older).is_err());
        // A key added before its PIN: the second secret is the one that opens.
        assert!(
            super::opens_current_key(&keys, "aa11", "Blue", &[&[8u8; 32], &wrap], &current).is_ok()
        );
    }

    #[test]
    fn a_revoked_key_does_not_decide_anything() {
        let mut revoked = key(false);
        revoked.revoked = true;
        let keys = StoredFidoKeys {
            keys: vec![key(true), revoked],
        };
        assert_eq!(
            preferred_authenticator(&keys),
            Some(Authenticator::ThisDevice)
        );
    }
}
