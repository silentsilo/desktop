use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use silentsilo_core::{
    CoreError, DeviceInfo, FileEntry, FolderEntry, SearchHit, TrashItem, VaultEntry, VaultMeta,
};
use silentsilo_crypto::{decrypt_blob, encrypt_file};
use silentsilo_vault::{
    VaultSession, has_backup_key, is_fido_enrolled, list_local_blob_ids, touch_blob_access,
};
use silentsilo_vfs::Vfs;
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

use crate::commands::fido::{Prompt, emit_fido_progress, run_blocking, run_fido};
use crate::state::{AppState, vault_dir, with_vfs};

#[derive(serde::Serialize)]
pub struct AppBootstrap {
    provisioned: bool,
    locked: bool,
    fido_available: bool,
    fido_key_present: bool,
    fido_enrolled: bool,
    fido_backup_enrolled: bool,
    /// Whether this machine can enrol its built-in authenticator, so the UI
    /// only offers Windows Hello where it would actually work.
    platform_authenticator: bool,
    /// Why it cannot, when it cannot, so the screen says what to do: set up
    /// Hello, no TPM, update Windows, Touch ID locked or absent.
    platform_status: silentsilo_fido::PlatformStatus,
    /// Whether a phone can be the key here: Windows 11 22H2 and later,
    /// where Windows shows the QR code and reaches the phone itself.
    phone_available: bool,
    /// Whether any enrolled key is a removable one. The unlock screen words
    /// its instruction around what is actually enrolled: telling a Windows
    /// Hello household to insert a key sends them looking for hardware they
    /// do not own.
    portable_enrolled: bool,
    /// The silo has an unlock password on this computer.
    password_set: bool,
    /// The silo has a recovery code on this computer.
    recovery_set: bool,
    /// This computer still holds the silo's device secret: a silo with no
    /// key and no password opens with it. Retired once a key or the password
    /// takes over.
    device_secret: bool,
    /// One of the silo's keys is proven on this computer. Without one, the
    /// password is the way in here, and what a change asks for.
    key_usable_here: bool,
    /// Whether any enrolled key is the machine's built-in authenticator.
    platform_enrolled: bool,
    /// The silo currently open, if any. `None` means show the picker.
    silo: Option<crate::commands::silo::SiloView>,
    /// Which platform's words the window uses: "windows", "linux" or
    /// "macos". Without it the window took every build for Windows.
    os: &'static str,
}

/// Whether a built-in key of `kind` is the kind this computer's own
/// authenticator makes: Windows Hello is a FIDO2 credential, Touch ID a
/// Secure Enclave key, and Linux has none.
fn built_in_here(kind: &str) -> bool {
    if cfg!(windows) {
        kind == silentsilo_vault::KIND_FIDO2
    } else if cfg!(target_os = "macos") {
        kind == silentsilo_vault::KIND_SECURE_ENCLAVE
    } else {
        false
    }
}

/// Whether the silo holds a usable removable key, and a usable built-in key
/// of this computer's own kind.
fn enrolled_kinds(keys: &silentsilo_vault::StoredFidoKeys) -> (bool, bool) {
    let mut portable = false;
    let mut platform = false;
    for key in keys.usable() {
        if !key.platform {
            portable = true;
        } else if built_in_here(&key.kind) {
            platform = true;
        }
        // Another kind of computer's built-in key (Windows Hello on a Mac or
        // on Linux) is neither: telling this person to confirm with a
        // built-in key sends them after one this computer does not have.
    }
    (portable, platform)
}

/// The platform this build is for, in the window's terms.
fn os_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "windows"
    }
}

/// Asks the authenticators what they can do, which walks the USB bus and can
/// take seconds with a key that is slow to answer. On the blocking pool, not
/// the async workers: a sync pass is often in flight while the picker loads.
#[tauri::command]
pub async fn app_bootstrap(app: AppHandle) -> Result<AppBootstrap, String> {
    run_blocking(move || app_bootstrap_impl(&app)).await
}

fn app_bootstrap_impl(app: &AppHandle) -> Result<AppBootstrap, String> {
    let state = app.state::<AppState>();
    // "Provisioned" is now per-silo: the app can know about several and have
    // none of them open, which is the state the picker exists for.
    let silo = crate::state::active_silo(app).ok();
    let provisioned = silo
        .as_ref()
        .is_some_and(|s| silentsilo_vault::is_provisioned(s.id));
    let locked = state.focused_session()?.is_none();
    let fido_enrolled = silo.as_ref().is_some_and(|s| is_fido_enrolled(&s.path));
    // Which kinds of key are enrolled, not just whether any is. Tombstones
    // count as no key at all, the same as everywhere else, and so does a key
    // whose kind this build cannot unlock with: both drive what the enrolment
    // screens offer, and offering nothing because another machine's Touch ID
    // is on the silo would leave this one with no way in.
    let (portable_enrolled, platform_enrolled) = silo
        .as_ref()
        .and_then(|s| silentsilo_vault::load_fido_keys(&s.path).ok())
        .map(|keys| enrolled_kinds(&keys))
        .unwrap_or((false, false));
    let fido = silentsilo_fido::status();
    let platform_status = silentsilo_fido::platform_status();
    Ok(AppBootstrap {
        provisioned,
        locked,
        fido_available: fido.fido_accessible,
        fido_key_present: fido.key_present,
        fido_enrolled,
        fido_backup_enrolled: fido_enrolled
            && silo.as_ref().is_some_and(|s| has_backup_key(&s.path)),
        platform_authenticator: platform_status == silentsilo_fido::PlatformStatus::Ready,
        platform_status,
        phone_available: silentsilo_fido::phone_available(),
        portable_enrolled,
        password_set: silo
            .as_ref()
            .is_some_and(|s| silentsilo_app::flows::has_password(&s.path)),
        recovery_set: silo
            .as_ref()
            .is_some_and(|s| silentsilo_vault::has_recovery_code(&s.path)),
        device_secret: silo.as_ref().is_some_and(|s| {
            silentsilo_vault::load_credentials(s.id).is_ok_and(|c| !c.device_secret.is_empty())
        }),
        key_usable_here: silo
            .as_ref()
            .is_some_and(|s| crate::commands::password::usable_key_here(&s.path)),
        platform_enrolled,
        silo: silo.as_ref().map(crate::commands::silo::SiloView::from),
        os: os_name(),
    })
}

/// The long half of an import: one file sealed into the blob store. Needs
/// only the keys and the root, so it runs without the sessions lock;
/// encrypting a large file while holding it froze the window.
struct EncryptedImport {
    file_name: String,
    blob_id: Uuid,
    /// Plaintext length, which is what the row records; the encrypted length
    /// went to the blob cache bookkeeping already.
    size_bytes: i64,
    hash_hex: String,
    mime: Option<String>,
    blob_key: String,
}

fn encrypt_import(
    app: &AppHandle,
    root: &Path,
    kek: &silentsilo_crypto::ContentKek,
    source: &Path,
    stop: Option<&std::sync::atomic::AtomicBool>,
) -> Result<EncryptedImport, String> {
    if !source.is_file() {
        return Err(crate::err::coded_with(
            "err.not_a_file_path",
            format!("Not a file: {}", source.display()),
            &[("path", &source.display())],
        ));
    }

    let file_name = source
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| {
            crate::err::coded!("err.file_name_unreadable", "That file name cannot be read.")
                .to_string()
        })?
        .to_string();

    let file_id = Uuid::now_v7();
    let blob_id = Uuid::new_v4();
    let blob_path = silentsilo_vault::VaultPaths::new(root.to_path_buf()).blob_path(blob_id);

    // A key for this blob alone, wrapped under the vault DEK and stored in
    // the record rather than in the file. That is what lets a later key
    // rotation leave every byte of content where it is.
    let content_key = silentsilo_crypto::generate_content_key();
    let blob_key =
        silentsilo_crypto::wrap_content_key(&content_key, kek).map_err(|e| e.to_string())?;
    let _watch = ImportBytes::start(app, source, &file_name, &blob_path);
    // Read through the stop flag, so Stop lands inside a large file rather
    // than after it: a 2 GB video went on to the end. The half-written blob
    // is removed by the encryption itself.
    let mut reader = Stoppable {
        file: std::fs::File::open(source).map_err(|e| e.to_string())?,
        stop,
    };
    let result =
        silentsilo_crypto::encrypt_stream(&mut reader, &blob_path, &content_key, file_id, blob_id)
            .map_err(|e| {
                if stop.is_some_and(|s| s.load(Ordering::Relaxed)) {
                    IMPORT_CANCELLED.to_string()
                } else {
                    e.to_string()
                }
            })?;
    let _ = silentsilo_vault::record_blob_present(root, blob_id, result.size_bytes as i64, false);

    Ok(EncryptedImport {
        file_name,
        blob_id,
        // Counted during encryption, so the row matches the sealed bytes
        // even when the source changed while it was being read.
        size_bytes: result.plain_bytes as i64,
        hash_hex: hex::encode(result.header.content_hash),
        mime: silentsilo_vfs::guess_mime(source),
        blob_key,
    })
}

/// A source file that stops being readable once the import is stopped.
struct Stoppable<'a> {
    file: std::fs::File,
    stop: Option<&'a std::sync::atomic::AtomicBool>,
}

impl std::io::Read for Stoppable<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.stop.is_some_and(|s| s.load(Ordering::Relaxed)) {
            return Err(std::io::Error::other(IMPORT_CANCELLED));
        }
        self.file.read(buf)
    }
}

/// A large file's encryption, reported by the size of the `.part` it is
/// written to: one file of several gigabytes sat on "1 of 1" for minutes.
/// Only above 32 MB, where it takes long enough to matter. Stops when dropped.
struct ImportBytes(Option<std::sync::Arc<std::sync::atomic::AtomicBool>>);

#[derive(Clone, serde::Serialize)]
struct ImportBytesEvent {
    name: String,
    done: u64,
    total: u64,
}

impl ImportBytes {
    fn start(app: &AppHandle, source: &Path, name: &str, blob_path: &Path) -> Self {
        let total = std::fs::metadata(source).map(|m| m.len()).unwrap_or(0);
        if total < 32 * 1024 * 1024 {
            return Self(None);
        }
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let watching = stop.clone();
        let (app, name, part) = (app.clone(), name.to_string(), part_path(blob_path));
        std::thread::spawn(move || {
            while !watching.load(Ordering::Relaxed) {
                let done = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
                let _ = app.emit(
                    "import-bytes",
                    ImportBytesEvent {
                        name: name.clone(),
                        done: done.min(total),
                        total,
                    },
                );
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
        });
        Self(Some(stop))
    }
}

impl Drop for ImportBytes {
    fn drop(&mut self) {
        if let Some(stop) = &self.0 {
            stop.store(true, Ordering::Relaxed);
        }
    }
}

/// The short half: the row naming what was just sealed. Runs under the
/// sessions lock, which it holds for one insert.
fn commit_import(
    vfs: &Vfs,
    folder_id: Uuid,
    encrypted: &EncryptedImport,
) -> silentsilo_core::CoreResult<FileEntry> {
    vfs.add_file(
        folder_id,
        &encrypted.file_name,
        encrypted.blob_id,
        encrypted.size_bytes,
        &encrypted.hash_hex,
        encrypted.mime.as_deref(),
        &encrypted.blob_key,
    )
}

/// Both halves, against a pinned silo: encrypt with no lock held, then a
/// short lock for the row. The pin is what keeps a batch import writing
/// into the silo it started on if the user switches silos part-way.
/// `stop` is the flag Stop sets, for the imports that have one; the queue
/// from Explorer and the auto-import folders run to their end.
fn import_one(
    app: &AppHandle,
    snapshot: &crate::state::SessionSnapshot,
    folder_id: Uuid,
    source: &Path,
    stop: Option<&std::sync::atomic::AtomicBool>,
) -> Result<FileEntry, String> {
    import_one_as(app, snapshot, folder_id, source, stop, false)
}

/// [`import_one`]; `fresh` for a file whose name an earlier file of the same
/// batch already took (two `report.pdf` dropped from search results): it
/// gets a name of its own instead of becoming that file's next version.
fn import_one_as(
    app: &AppHandle,
    snapshot: &crate::state::SessionSnapshot,
    folder_id: Uuid,
    source: &Path,
    stop: Option<&std::sync::atomic::AtomicBool>,
    fresh: bool,
) -> Result<FileEntry, String> {
    let mut encrypted = encrypt_import(app, &snapshot.root, &snapshot.kek, source, stop)?;
    let blob_id = encrypted.blob_id;
    let committed =
        crate::state::with_session_id(&app.state::<AppState>(), snapshot.id, |_session, vfs| {
            if fresh {
                encrypted.file_name = vfs.free_file_name(folder_id, &encrypted.file_name)?;
            }
            commit_import(vfs, folder_id, &encrypted)
        });
    // Sealed but named by no record (the silo locked, a folder took the
    // name): it would go to every copy as an orphan and wait out a grace.
    if committed.is_err() {
        let _ = silentsilo_vault::remove_blob_from_cache(&snapshot.root, blob_id);
    }
    committed
}

/// Whether `name` was already taken by an earlier file of this batch, as
/// the silo compares names.
fn taken_in_batch(seen: &mut std::collections::HashSet<String>, name: &str) -> bool {
    !seen.insert(silentsilo_vfs::names::fold(name))
}

#[derive(Clone, serde::Serialize)]
struct ImportProgress {
    phase: String,
    current: u32,
    total: u32,
    name: String,
    /// Files and folders that could not be read or imported so far. Final
    /// on the "done" report.
    skipped: u32,
}

/// Where a folder import has got to: files attempted, files found by the
/// scan, and what could not be read or imported.
#[derive(Default)]
struct ImportCounters {
    done: u32,
    total: u32,
    skipped: u32,
    /// Files now in the silo, for the activity log.
    added: u32,
}

fn emit_import_progress(app: &AppHandle, progress: ImportProgress) {
    let _ = app.emit("import-progress", progress);
}

#[tauri::command(async)]
pub fn cancel_import(state: State<AppState>) {
    state.import_cancelled.store(true, Ordering::Relaxed);
}

/// Clears any previous cancellation before starting a new cancellable batch
/// (folder import, paste). Separate from `cancel_import` so nested calls,
/// e.g. `vault_paste_paths` importing a folder as one of its items, don't
/// clobber a cancellation the outer call is still checking for.
#[tauri::command(async)]
pub fn reset_import_cancel(state: State<AppState>) {
    state.import_cancelled.store(false, Ordering::Relaxed);
}

/// Count files under a directory (no symlink follow / cycle-safe).
fn count_importable_files(root: &std::path::Path) -> u32 {
    let mut total = 0u32;
    let mut visited = HashSet::new();
    let mut stack = vec![root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        let Ok(canon) = std::fs::canonicalize(&dir) else {
            continue;
        };
        if !visited.insert(canon) {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_file() {
                total = total.saturating_add(1);
            } else if meta.is_dir() {
                stack.push(path);
            }
        }
    }
    total
}

/// Returned by `import_folder_recursive` when cancelled partway through, so
/// callers can tell "stopped on request" apart from a real I/O failure.
const IMPORT_CANCELLED: &str = "cancelled";

/// Returned when the silo closed while an import was running.
///
/// Distinct from a per-file failure on purpose. A file that will not open is
/// skipped and the walk carries on, which is right for a file another program
/// has locked; a silo that has gone away fails every remaining file for the
/// same reason, and carrying on produced a half-imported folder that the app
/// then reported as "Folder imported." Locking the workstation mid-import is
/// an ordinary thing to do, so this was an ordinary way to lose half a
/// folder without being told.
const SILO_CLOSED: &str = crate::err::coded!(
    "err.locked_during_import",
    "The silo was locked before the import finished."
);

fn import_folder_recursive(
    app: &AppHandle,
    snapshot: &crate::state::SessionSnapshot,
    parent_folder_id: Uuid,
    source_dir: &std::path::Path,
    visited: &mut HashSet<std::path::PathBuf>,
    counters: &mut ImportCounters,
    cancelled: &std::sync::atomic::AtomicBool,
) -> Result<(), String> {
    let canonical = std::fs::canonicalize(source_dir).unwrap_or_else(|_| source_dir.to_path_buf());
    if !visited.insert(canonical) {
        return Ok(());
    }

    // A subfolder that will not open is skipped and counted, like a file
    // that will not: it used to stop the whole import half way.
    let entries = match std::fs::read_dir(source_dir) {
        Ok(entries) => entries,
        Err(e) => {
            counters.skipped = counters.skipped.saturating_add(1);
            crate::diagnostics::warn("import", format_args!("skipped a folder: {e}"));
            return Ok(());
        }
    };

    for entry in entries {
        if cancelled.load(Ordering::Relaxed) {
            return Err(IMPORT_CANCELLED.to_string());
        }
        if !crate::state::session_is_open(&app.state::<AppState>(), snapshot.id) {
            return Err(SILO_CLOSED.to_string());
        }
        let Ok(entry) = entry else {
            counters.skipped = counters.skipped.saturating_add(1);
            continue;
        };
        let path = entry.path();

        let meta = match std::fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => {
                counters.skipped = counters.skipped.saturating_add(1);
                continue;
            }
        };
        // Skip symlinks / junctions, following them can recurse forever on Windows.
        if meta.file_type().is_symlink() {
            continue;
        }

        let display_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("…")
            .to_string();

        if meta.is_file() {
            counters.done = counters.done.saturating_add(1);
            emit_import_progress(
                app,
                ImportProgress {
                    phase: "encrypting".into(),
                    current: counters.done,
                    total: counters.total,
                    name: display_name,
                    skipped: counters.skipped,
                },
            );
            // Keep going if a single file fails (locked/system files, etc.).
            match import_one(app, snapshot, parent_folder_id, &path, Some(cancelled)) {
                Ok(_) => counters.added = counters.added.saturating_add(1),
                Err(e) if e == IMPORT_CANCELLED => return Err(e),
                Err(e) => {
                    counters.skipped = counters.skipped.saturating_add(1);
                    // Without the path: where a file came from stays off the
                    // log. The English only, since the values repeat it.
                    let english = e.split(crate::err::SEP).next().unwrap_or_default();
                    let e = english.replace(&path.display().to_string(), "…");
                    crate::diagnostics::warn("import", format_args!("skipped a file: {e}"));
                }
            }
        } else if meta.is_dir() {
            let Some(dir_name) = path.file_name().and_then(|n| n.to_str()) else {
                counters.skipped = counters.skipped.saturating_add(1);
                continue;
            };
            emit_import_progress(
                app,
                ImportProgress {
                    phase: "folders".into(),
                    current: counters.done,
                    total: counters.total,
                    name: display_name,
                    skipped: counters.skipped,
                },
            );
            // A short lock for the row; the descent itself holds nothing.
            let created =
                crate::state::with_session_id(&app.state::<AppState>(), snapshot.id, |_s, vfs| {
                    vfs.create_or_get_folder(parent_folder_id, dir_name)
                });
            match created {
                Ok(subfolder) => {
                    import_folder_recursive(
                        app,
                        snapshot,
                        subfolder.id,
                        &path,
                        visited,
                        counters,
                        cancelled,
                    )?;
                }
                Err(e) => {
                    counters.skipped = counters.skipped.saturating_add(1);
                    crate::diagnostics::warn("import", format_args!("skipped a folder: {e}"));
                }
            }
        }
    }
    Ok(())
}

/// The synchronous body of a folder import, shared with the paste path.
///
/// Runs on the blocking pool, never on the main thread: the walk and the
/// per-file encryption are the longest work in the app. The sessions lock
/// is taken per row, not for the duration, so the rest of the app keeps
/// answering while a large folder comes in.
///
/// Returns how many files and folders could not be read or imported.
/// `silo`: the silo it goes into, pinned by the caller. Read from the focus
/// here, each folder of a paste followed a silo switch made during it.
fn import_folder_impl(
    app: &AppHandle,
    silo: Uuid,
    folder_id: Uuid,
    source: &Path,
) -> Result<u32, String> {
    if !source.is_dir() {
        return Err(crate::err::coded_with(
            "err.not_a_folder_path",
            format!("Not a folder: {}", source.display()),
            &[("path", &source.display())],
        ));
    }

    let total_files = count_importable_files(source);
    emit_import_progress(
        app,
        ImportProgress {
            phase: "scanning".into(),
            current: 0,
            total: total_files,
            name: source
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("folder")
                .to_string(),
            skipped: 0,
        },
    );

    let state = app.state::<AppState>();
    let snapshot = crate::state::snapshot_session(&state, silo)?;

    let dir_name = source.file_name().and_then(|n| n.to_str()).ok_or_else(|| {
        crate::err::coded!(
            "err.folder_name_unreadable",
            "That folder name cannot be read."
        )
        .to_string()
    })?;

    // Merged into a folder already carrying the name, as a drop onto an
    // existing tree means; uploading the same folder twice used to fail
    // outright on the name conflict.
    let top_folder = crate::state::with_session_id(&state, snapshot.id, |_s, vfs| {
        vfs.create_or_get_folder(folder_id, dir_name)
    })?;

    let mut visited = HashSet::new();
    let mut counters = ImportCounters {
        total: total_files,
        ..ImportCounters::default()
    };
    let walked = import_folder_recursive(
        app,
        &snapshot,
        top_folder.id,
        source,
        &mut visited,
        &mut counters,
        &state.import_cancelled,
    );
    // Cancelled or not, what landed is in the silo.
    log_added(app, snapshot.id, top_folder.id, &[], counters.added);
    walked?;

    emit_import_progress(
        app,
        ImportProgress {
            phase: "done".into(),
            current: counters.done,
            total: total_files,
            name: dir_name.to_string(),
            skipped: counters.skipped,
        },
    );
    Ok(counters.skipped)
}

/// Returns how many files and folders were skipped because they could not be
/// read or imported; the "done" progress report carries the same number.
#[tauri::command]
pub async fn vault_import_folder(
    app: AppHandle,
    folder_id: String,
    source_path: String,
) -> Result<u32, String> {
    let folder_id = Uuid::parse_str(&folder_id).map_err(|e| e.to_string())?;
    let source = PathBuf::from(&source_path);
    run_blocking(move || {
        let silo = crate::state::focused_id(&app.state::<AppState>())?;
        import_folder_impl(&app, silo, folder_id, &source)
    })
    .await
}

/// Imports what the Explorer verbs queued into Inbox.
///
/// Nothing is dropped. What would not import goes back in the queue, so the
/// next unlock offers it again, and the window hears about it through
/// `shell-upload-failed` (a list of "name: why"). A queue that cannot be
/// read into the silo at all goes back whole.
pub(crate) fn process_shell_upload_queue(app: &AppHandle) -> Result<u32, String> {
    let paths = silentsilo_shell::drain_upload_queue().map_err(|e| e.to_string())?;
    if paths.is_empty() {
        return Ok(0);
    }

    let state = app.state::<AppState>();
    let target = crate::state::snapshot_focused_session(&state).and_then(|snapshot| {
        crate::state::with_session_id(&state, snapshot.id, |_s, vfs| {
            vfs.inbox_folder().map(|f| f.id)
        })
        .map(|inbox| (snapshot, inbox))
    });
    let (snapshot, inbox_id) = match target {
        Ok(target) => target,
        Err(e) => {
            requeue_uploads(&paths);
            return Err(e);
        }
    };

    let mut imported = 0u32;
    let mut added = Vec::new();
    let mut failed = Vec::new();
    let mut requeue = Vec::new();
    for path in paths {
        let source = PathBuf::from(&path);
        match import_one(app, &snapshot, inbox_id, &source, None) {
            Ok(file) => {
                imported += 1;
                added.push(file);
            }
            Err(e) => {
                let name = source
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&path)
                    .to_string();
                failed.push(format!("{name}: {e}"));
                requeue.push(path);
            }
        }
    }
    if !failed.is_empty() {
        requeue_uploads(&requeue);
        let _ = app.emit("shell-upload-failed", &failed);
    }
    log_added(app, snapshot.id, inbox_id, &added, imported);
    Ok(imported)
}

fn requeue_uploads(paths: &[String]) {
    for path in paths {
        if let Err(e) = silentsilo_shell::queue_upload(path) {
            crate::diagnostics::warn("import", format_args!("a queued file was lost: {e}"));
        }
    }
}

/// The DEK envelope to open the silo with, given the credential that
/// answered the prompt.
///
/// The credential is matched first, because only its own envelope unwraps
/// under the key that ceremony produced. Falling back to the first enrolled
/// key covers the silo whose envelopes were published by another device and
/// carry ids this one has not seen; it fails a moment later with a clearer
/// message than "no matching key" would give here.
/// What a ceremony is given to tell whether a secret opens the envelope of
/// the credential it came from. Only when the verified secret opens nothing
/// does a CTAP2 ceremony ask the key for the one it gives without its PIN
/// (`derive_unlock_material_opening`), so an ordinary unlock is one
/// assertion. Owns copies of the envelopes: the ceremony runs on a thread of
/// its own.
pub(crate) fn envelope_check(
    keys: &[silentsilo_vault::StoredFidoCredential],
) -> impl Fn(&[u8], &[u8; 32]) -> bool + Send + Sync + Clone + 'static {
    let envelopes: Vec<(String, String)> = keys
        .iter()
        .map(|k| (k.credential_id.clone(), k.wrapped_dek.clone()))
        .collect();
    move |credential_id, secret| {
        let id = hex::encode(credential_id);
        envelopes.iter().any(|(known, wrapped)| {
            *known == id && silentsilo_vault::unwrap_dek_hex(wrapped, secret).is_ok()
        })
    }
}

/// The key's secret that opens `wrapped`, and whether it was the one the key
/// gave without its PIN: a security key enrolled before it had a PIN holds
/// the silo under that one, and a CTAP2 ceremony (Linux, macOS) brings it
/// back beside the verified one. Every check that a key opens the silo goes
/// through here, or a key that unlocks would fail the confirmation right
/// after.
pub(crate) fn secret_that_opens(
    unlock: &silentsilo_fido::UnlockMaterial,
    wrapped: &str,
) -> Option<(zeroize::Zeroizing<[u8; 32]>, bool)> {
    let opens = |key: &[u8; 32]| silentsilo_vault::unwrap_dek_hex(wrapped, key).is_ok();
    if opens(&unlock.wrap_key) {
        return Some((zeroize::Zeroizing::new(unlock.wrap_key), false));
    }
    unlock
        .unverified_wrap_key
        .as_ref()
        .filter(|old| opens(old))
        .map(|old| (zeroize::Zeroizing::new(*old), true))
}

/// [`secret_that_opens`] for the unlock. Windows verifies every ceremony on a
/// key with a PIN and cannot ask for the other secret, so there a security
/// key of this silo that answers with its PIN and opens nothing was added
/// before it had one: said, rather than met with a decryption error.
pub(crate) fn opening_wrap_key(
    unlock: &silentsilo_fido::UnlockMaterial,
    wrapped: &str,
    enrolled: Option<&silentsilo_vault::StoredFidoCredential>,
) -> Result<(zeroize::Zeroizing<[u8; 32]>, bool), String> {
    if let Some(found) = secret_that_opens(unlock, wrapped) {
        return Ok(found);
    }
    if cfg!(windows) && unlock.verified && enrolled.is_some_and(|k| !k.platform) {
        return Err(crate::err::coded!(
            "err.key_added_without_pin",
            "This key was added to the silo before it had a PIN, and with a PIN it gives a different secret. Open the silo with another of its keys or your recovery code, then add this key again under Settings, Unlocking and remove its old entry. On Linux or a Mac it still opens the silo."
        )
        .into());
    }
    // Not this case: the open fails as it always did, and says why.
    Ok((zeroize::Zeroizing::new(unlock.wrap_key), false))
}

/// The DEK envelope to open the silo with, for the credential the ceremony
/// answered with.
fn wrapped_dek_for(
    keys: &silentsilo_vault::StoredFidoKeys,
    credential_id: &[u8],
) -> Result<String, String> {
    keys.find_by_credential_id(credential_id)
        .or_else(|| keys.primary())
        .map(|key| key.wrapped_dek.clone())
        .filter(|wrapped| !wrapped.is_empty())
        .ok_or_else(|| {
            crate::err::coded!(
                "err.key_not_enrolled",
                "That key is not enrolled on this silo."
            )
            .to_string()
        })
}

/// What to tell the user to do, matching what was actually asked of the
/// platform: naming a security key to a Hello-only silo sends its owner
/// looking for hardware they do not have.
fn unlock_prompt(wanted: Option<silentsilo_fido::Authenticator>) -> Prompt {
    let built_in = crate::commands::fido::BUILT_IN;
    match wanted {
        Some(silentsilo_fido::Authenticator::ThisDevice) => Prompt::new(
            "unlock_built_in",
            format!("Confirm with {built_in} to unlock the silo."),
        ),
        // A phone is stored as a security key, so where one can be used the
        // prompt names both.
        Some(
            silentsilo_fido::Authenticator::SecurityKey | silentsilo_fido::Authenticator::Phone,
        ) if silentsilo_fido::phone_available() => Prompt::new(
            "unlock_key_or_phone",
            "Touch your security key, or confirm on your phone, to unlock the silo.",
        ),
        Some(
            silentsilo_fido::Authenticator::SecurityKey | silentsilo_fido::Authenticator::Phone,
        ) => Prompt::new("unlock_key", "Touch your security key to unlock the silo."),
        // Hello and removable keys; where a phone can be one of those, say so.
        None if silentsilo_fido::phone_available() => Prompt::new(
            "unlock_any_or_phone",
            format!(
                "Touch an enrolled security key, or confirm on your phone or with {built_in}, to unlock."
            ),
        ),
        None => Prompt::new(
            "unlock_any",
            format!("Touch an enrolled security key, or confirm with {built_in}, to unlock."),
        ),
    }
}

/// What a presence check is for, said in the prompt that asks for it.
pub(crate) enum Presence {
    ShowEntry,
    ChangeEntries,
    ExportLogins,
    RecoveryCode,
    RecoveryOff,
    LogOff,
    /// `phone`: what is being added is a phone, so the window says which
    /// phone answers which QR code. `built_in`: it is Windows Hello or Touch
    /// ID, which comes after this check, not in it.
    AddKey {
        phone: bool,
        built_in: bool,
    },
    RemoveKey,
    /// Setting or changing the unlock password.
    PasswordChange,
    /// Removing the unlock password.
    PasswordRemove,
    /// Replacing the silo's encryption key with no key to keep.
    Rotate,
    AddCopy,
    /// Pointing a destination at another place, or letting the app delete
    /// on one that was never-delete.
    ChangeCopy,
    FillLogin {
        label: String,
        site: String,
    },
    FillAny,
    SshSign {
        key: String,
    },
    AutoType {
        label: String,
        program: String,
    },
}

impl Presence {
    /// Whether what this confirms gives a secret to another program: the
    /// browser, an SSH client, the window auto-type writes into.
    pub(crate) fn hands_out_a_secret(&self) -> bool {
        matches!(
            self,
            Self::FillLogin { .. } | Self::FillAny | Self::SshSign { .. } | Self::AutoType { .. }
        )
    }

    /// `built_in`: only the built-in authenticator is on the silo. `mixed`:
    /// it and removable keys both are, so Windows offers the whole menu.
    fn prompt(&self, built_in: bool, mixed: bool) -> Prompt {
        let (code, purpose) = self.purpose();
        self.prompt_for(code, purpose, built_in, mixed)
    }

    /// What the window asks for on a device with no key to touch: the
    /// unlock password, typed again, for the same purpose.
    pub(crate) fn password_prompt(&self) -> Prompt {
        let (code, purpose) = self.purpose();
        let prompt = Prompt::new(
            "verify_password",
            format!("Type the unlock password to {purpose}."),
        )
        .with("purpose", code);
        self.with_details(prompt)
    }

    fn with_details(&self, prompt: Prompt) -> Prompt {
        match self {
            Presence::FillLogin { label, site } => prompt.with("label", label).with("site", site),
            Presence::SshSign { key } => prompt.with("key", key),
            Presence::AutoType { label, program } => {
                prompt.with("label", label).with("program", program)
            }
            _ => prompt,
        }
    }

    /// The prompt's code and, in English, what it is for.
    fn purpose(&self) -> (&'static str, String) {
        match self {
            Presence::ShowEntry => ("show_entry", "show this entry".to_string()),
            Presence::ChangeEntries => ("change", "change protected entries".to_string()),
            Presence::ExportLogins => ("export", "export your logins".to_string()),
            Presence::RecoveryCode => ("recovery_new", "create a new recovery code".to_string()),
            Presence::RecoveryOff => ("recovery_off", "turn off the recovery code".to_string()),
            Presence::LogOff => ("log_off", "turn off the activity log".to_string()),
            Presence::AddKey { .. } => ("key_add", "add a key to this silo".to_string()),
            Presence::RemoveKey => ("key_remove", "remove a key from this silo".to_string()),
            Presence::PasswordChange => {
                ("password_change", "change the unlock password".to_string())
            }
            Presence::PasswordRemove => {
                ("password_remove", "remove the unlock password".to_string())
            }
            Presence::Rotate => ("rotate", "replace the silo's encryption key".to_string()),
            Presence::AddCopy => ("copy_add", "add a backup destination".to_string()),
            Presence::ChangeCopy => ("copy_change", "change a backup destination".to_string()),
            Presence::FillLogin { label, site } => {
                ("fill", format!("fill your {label} login on {site}"))
            }
            Presence::FillAny => ("fill_any", "fill a login in your browser".to_string()),
            Presence::SshSign { key } => ("ssh", format!("sign with your {key} SSH key")),
            Presence::AutoType { label, program } => (
                "autotype",
                format!("type your {label} login into {program}"),
            ),
        }
    }

    fn prompt_for(
        &self,
        code: &'static str,
        purpose: String,
        built_in: bool,
        mixed: bool,
    ) -> Prompt {
        let prompt = if built_in {
            Prompt::new(
                "verify_built_in",
                format!(
                    "Confirm with {} to {purpose}.",
                    crate::commands::fido::BUILT_IN
                ),
            )
        } else {
            Prompt::new(
                "verify_key",
                format!("Touch your security key to {purpose}."),
            )
        };
        let prompt = prompt.with("purpose", code);
        // A phone is stored as a security key. Where one can be used, the
        // window adds which phone: the one already on the silo, never a
        // new one, which has no passkey to offer yet.
        let prompt = if !built_in && silentsilo_fido::phone_available() {
            prompt.with("phone", "1")
        } else {
            prompt
        };
        // Adding a phone: a key the silo already has answers first, then the
        // new phone. With a phone already on the silo that first answer is a
        // QR code too, which is the one people get wrong, so the window is
        // told what the silo holds: Hello, removable keys (a security key or
        // a phone, which look the same here), or both.
        let prompt = match self {
            Presence::AddKey { phone: true, .. } => prompt.with(
                "adding_phone",
                if built_in {
                    "builtin"
                } else if mixed {
                    "any"
                } else {
                    "key"
                },
            ),
            // Adding Windows Hello or Touch ID: the dialog in front asks for a
            // key the silo already has, and people took it for the new one.
            Presence::AddKey { built_in: true, .. } if !built_in => {
                prompt.with("adding_builtin", "1")
            }
            _ => prompt,
        };
        self.with_details(prompt)
    }
}

#[tauri::command]
pub async fn vault_unlock(
    app: AppHandle,
    _state: State<'_, AppState>,
) -> Result<VaultMeta, String> {
    let creds = crate::state::silo_credentials(&app)?;
    let root = vault_dir(&app)?;

    if !is_fido_enrolled(&root) {
        return Err(
            crate::err::coded!("err.enrol_before_unlock", "Enrol a key before unlocking.").into(),
        );
    }

    let keys = silentsilo_vault::load_fido_keys(&root).map_err(|e| e.to_string())?;
    let cred_ids = keys.credential_ids_bytes().map_err(|e| e.to_string())?;
    let vault_id = creds.vault_id.to_string();

    // Asked for by kind, so a silo whose only key is Windows Hello opens
    // with Hello rather than through the whole passkey menu.
    let wanted = crate::commands::fido::preferred_authenticator(&keys);
    emit_fido_progress(&app, unlock_prompt(wanted));
    let check = envelope_check(&keys.keys);
    let unlock = run_fido(&app, move || {
        silentsilo_fido::derive_unlock_material_opening(&cred_ids, &vault_id, wanted, Some(&check))
    })
    .await?;

    let wrapped_dek = wrapped_dek_for(&keys, &unlock.credential_id)?;
    let enrolled = keys.find_by_credential_id(&unlock.credential_id);
    let superseded = enrolled.is_some_and(|k| k.derivation_superseded());
    let (wrap_key, added_without_pin) = opening_wrap_key(&unlock, &wrapped_dek, enrolled)?;
    // The touch is done. Opening can take a while (after an update the
    // tree is rebuilt from the history), and the touch line must not stay.
    emit_fido_progress(
        &app,
        Prompt::new(
            "opening",
            "Opening the silo. Right after an update a large one takes a minute.",
        ),
    );

    // Opening the session adopts a working copy a crash left behind, or
    // restores one from the encrypted snapshot: real disk work on a large
    // silo, so blocking-pool territory rather than an async worker.
    run_blocking(move || {
        // Kept by the scratch sweep another silo's lock runs meanwhile.
        let _opening = crate::state::opening(&app, &root);
        let session = VaultSession::open_with_fido_wrapped(root.clone(), &wrap_key, &wrapped_dek)
            .map_err(|e| e.to_string())?;

        if session.vault_id != creds.vault_id {
            return Err(crate::err::coded!(
                "err.key_other_silo",
                "This key opens a different silo."
            )
            .into());
        }

        let vfs = Vfs::new(&session);
        vfs.ensure_initialized().map_err(|e| e.to_string())?;
        let meta = vfs.meta().map_err(|e| e.to_string())?;

        // A crash between opening a file and locking would have left plaintext
        // behind; this is the first moment it is safe to clear it.
        wipe_open_scratch(&session.paths.root);

        // It opened the silo here, so it is one of this machine's keys now.
        let _ = silentsilo_vault::confirm_key(&root, &hex::encode(&unlock.credential_id));
        crate::state::open_focused_session(&app, session)?;
        let label = keys
            .find_by_credential_id(&unlock.credential_id)
            .map(crate::audit::key_name)
            .unwrap_or_default();
        crate::audit::set_unlocked_with_key(
            &app,
            creds.vault_id,
            hex::encode(&unlock.credential_id),
            label.clone(),
        );
        crate::audit::record(
            &app,
            crate::audit::event(crate::audit::codes::UNLOCKED).with("key", label),
        )?;
        if added_without_pin {
            use tauri::Emitter;
            let _ = app.emit("key-added-without-pin", ());
        }
        // Opened with a Touch ID key from before core 1.13: worth replacing
        // while the Mac is at hand.
        if superseded {
            use tauri::Emitter;
            let _ = app.emit("touch-id-superseded", ());
        }
        crate::commands::recovery::warn_if_without_a_way_back(&app, &root);
        // Any shell-upload paths queued while locked are left in the queue for
        // the frontend to fetch (via shell_upload_queue_pending) and offer a
        // destination-folder picker, instead of silently landing in Inbox.
        Ok(meta)
    })
    .await
}

/// Locks one silo, or every open one when no id is given.
///
/// Both are real actions rather than one being a convenience: the idle timer
/// locks a single silo whose own timeout expired, while leaving the machine
/// or pressing Lock is a statement about all of them.
#[tauri::command]
pub async fn vault_lock(app: AppHandle, id: Option<String>) -> Result<(), String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let all = id.is_none();
        let ids = match id {
            Some(id) => {
                let id = Uuid::parse_str(&id).map_err(|e| e.to_string())?;
                // Only a silo that is open has anything to give back.
                state
                    .open_silo_ids()
                    .into_iter()
                    .filter(|open| *open == id)
                    .collect()
            }
            None => state.open_silo_ids(),
        };
        take_back_clipboard(&app, if all { None } else { Some(&ids) });
        // Only ciphertext should remain on disk for each of these once this
        // returns; `close_session` snapshots, drops the connection and then
        // clears the working copy, in that order.
        for id in ids {
            state.close_session(id)?;
        }
        tell_if_scratch_survived(&app, state.sweep_scratch());
        crate::commands::cloud::forget_sign_ins_when_all_locked(&app);
        // Every silo closing is news to the screen, which the caller may not
        // own (the tray, the user leaving the computer): without it, the
        // window went on showing a silo that no longer answered.
        if all {
            let _ = app.emit("silos-locked", ());
        }
        Ok(())
    })
    .await
}

/// A file opened from a silo is still held by another application, so its
/// decrypted copy could not be deleted. Every later lock and the next start
/// try again; the user is the one who can close it now.
fn tell_if_scratch_survived(app: &AppHandle, left: usize) {
    if left > 0 {
        let _ = app.emit("scratch-still-open", left);
    }
}

/// Locks every open silo, used when the workstation locks or suspends:
/// whoever walks up next should find nothing open. Failures are swallowed;
/// a silo that cannot close right now is closed by its idle timer soon
/// after.
pub fn lock_all_silos(app: &AppHandle) {
    take_back_clipboard(app, None);
    let state = app.state::<AppState>();
    for id in state.open_silo_ids() {
        let _ = state.close_session(id);
    }
    tell_if_scratch_survived(app, state.sweep_scratch());
    crate::commands::cloud::forget_sign_ins_when_all_locked(app);
    let _ = app.emit("silos-locked", ());
}

/// How far past its limit an idle silo is locked from here rather than by
/// the window. The window's own sweep locks first, every 5 seconds; this
/// is for a window that has crashed or hung, which left the silo open until
/// the app quit, and for one throttled while hidden.
const IDLE_BACKSTOP_MARGIN_SECS: u64 = 120;
/// Short enough for the minute's warning below to come close to a minute.
const IDLE_BACKSTOP_TICK: std::time::Duration = std::time::Duration::from_secs(10);
/// How long before a silo locks the system notification comes.
const LOCK_NOTICE_SECS: u64 = 60;

/// A silo's idle limit in seconds: its own if it has one, else the
/// app-wide one, within what the window offers. Every silo locks by itself:
/// a 0 or a huge number sent from the window turned the backstop off.
fn idle_limit_secs(own: Option<u32>, default_minutes: u32) -> Option<u64> {
    let limit = own.filter(|m| *m > 0).unwrap_or(default_minutes);
    Some(u64::from(crate::state::auto_lock_minutes(limit)) * 60)
}

/// Whether a silo idle for `idle_secs` is past the backstop: its limit plus
/// the margin.
fn past_idle_backstop(idle_secs: u64, own: Option<u32>, default_minutes: u32) -> bool {
    idle_limit_secs(own, default_minutes)
        .is_some_and(|limit| idle_secs >= limit + IDLE_BACKSTOP_MARGIN_SECS)
}

/// Whether a silo idle for `idle_secs` locks within the notice's minute.
fn locks_within_notice(idle_secs: u64, own: Option<u32>, default_minutes: u32) -> bool {
    idle_limit_secs(own, default_minutes)
        .is_some_and(|limit| idle_secs < limit && limit - idle_secs <= LOCK_NOTICE_SECS)
}

/// The notification's words, set by the window in the language in use:
/// a title and a body where `{name}` is the silo's. `None` when the user
/// turned the notice off, and until the window has said.
static LOCK_NOTICE: std::sync::Mutex<Option<(String, String)>> = std::sync::Mutex::new(None);
/// Silos already told about, so a minute's countdown is one notification.
static LOCK_NOTICED: std::sync::Mutex<Vec<Uuid>> = std::sync::Mutex::new(Vec::new());

#[tauri::command(async)]
pub fn app_set_lock_notice(title: Option<String>, body: Option<String>) {
    if let Ok(mut notice) = LOCK_NOTICE.lock() {
        *notice = title.zip(body);
    }
}

/// A minute before the silo on screen locks, says so in a system
/// notification, but only when the window is not in front: there the window
/// counts down itself. The window cannot do this part: hidden in the tray,
/// its timers run late.
fn notify_before_lock(app: &AppHandle, registry: &silentsilo_vault::SiloRegistry) {
    let state = app.state::<AppState>();
    let Ok(focused) = crate::state::focused_id(&state) else {
        return;
    };
    let default_minutes = state.auto_lock_default_minutes.load(Ordering::Relaxed);
    let soon = crate::state::idle_seconds(&state)
        .into_iter()
        .any(|(id, idle)| {
            id == focused
                && locks_within_notice(
                    idle,
                    registry.get(id).and_then(|e| e.auto_lock_minutes),
                    default_minutes,
                )
        });
    let Ok(mut noticed) = LOCK_NOTICED.lock() else {
        return;
    };
    if !soon {
        noticed.retain(|id| *id != focused);
        return;
    }
    if noticed.contains(&focused) {
        return;
    }
    noticed.push(focused);
    let in_front = app.get_webview_window("main").is_some_and(|w| {
        w.is_visible().unwrap_or(false)
            && !w.is_minimized().unwrap_or(false)
            && w.is_focused().unwrap_or(false)
    });
    let notice = LOCK_NOTICE.lock().ok().and_then(|n| n.clone());
    if let (false, Some((title, body))) = (in_front, notice) {
        let name = registry
            .get(focused)
            .map(|e| e.name.clone())
            .unwrap_or_default();
        let _ = crate::commands::silo::notify(app, &title, &body.replace("{name}", &name));
    }
}

/// Locks `silo` after a sync pass learned that the key its session was
/// opened with was removed on another device (core's `opened_key_removed`).
/// Blocking: the lock writes the snapshot.
pub(crate) fn lock_for_removed_key(app: &AppHandle, silo: &silentsilo_vault::SiloEntry) {
    let state = app.state::<AppState>();
    take_back_clipboard(app, Some(&[silo.id]));
    if state.close_session(silo.id).is_ok() {
        let _ = app.emit(
            "silo-key-removed-locked",
            serde_json::json!({ "id": silo.id.to_string(), "name": silo.name }),
        );
    }
    tell_if_scratch_survived(app, state.sweep_scratch());
    crate::commands::cloud::forget_sign_ins_when_all_locked(app);
}

/// Locks idle silos from Rust, for as long as the app runs. On its own task
/// rather than the sync loop's: a pass uploading for an hour holds that one.
pub fn spawn_idle_backstop(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(IDLE_BACKSTOP_TICK).await;
            let handle = app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || lock_idle_silos(&handle)).await;
        }
    });
}

fn lock_idle_silos(app: &AppHandle) {
    let Ok(app_data) = crate::state::app_data_dir(app) else {
        return;
    };
    let registry = silentsilo_vault::load_registry(&app_data);
    notify_before_lock(app, &registry);
    let state = app.state::<AppState>();
    let default_minutes = state.auto_lock_default_minutes.load(Ordering::Relaxed);
    let due: Vec<Uuid> = crate::state::idle_seconds(&state)
        .into_iter()
        .filter(|(id, idle)| {
            let own = registry.get(*id).and_then(|e| e.auto_lock_minutes);
            past_idle_backstop(*idle, own, default_minutes)
        })
        .map(|(id, _)| id)
        .collect();
    if due.is_empty() {
        return;
    }
    take_back_clipboard(app, Some(&due));
    for id in due {
        if state.close_session(id).is_ok() {
            let _ = app.emit("silo-idle-locked", id.to_string());
        }
    }
    tell_if_scratch_survived(app, state.sweep_scratch());
    crate::commands::cloud::forget_sign_ins_when_all_locked(app);
}

/// The focused silo's metadata, for a silo that is already unlocked, so
/// switching to it does not ask again for a key already presented.
#[tauri::command(async)]
pub fn vault_meta(state: State<AppState>) -> Result<VaultMeta, String> {
    with_vfs(&state, |_session, vfs| vfs.meta())
}

#[tauri::command(async)]
pub fn vault_list_folder(
    folder_id: String,
    state: State<AppState>,
) -> Result<Vec<VaultEntry>, String> {
    let folder_id = Uuid::parse_str(&folder_id).map_err(|e| e.to_string())?;
    crate::state::with_vfs_untouched(&state, |_session, vfs| vfs.list_folder(folder_id))
        .map(|entries| entries.into_iter().map(for_screen).collect())
}

/// An entry as the window shows it: its name without direction overrides,
/// which made `invoice<U+202E>fdp.exe` read as `invoiceexe.pdf`. Replay
/// keeps them, as every release did, so this is done where names are shown
/// and where they reach the disk ([`safe_join`]), not in the silo.
fn for_screen(mut entry: VaultEntry) -> VaultEntry {
    match &mut entry {
        VaultEntry::Folder(folder) => {
            folder.name = silentsilo_vfs::without_reordering(&folder.name)
        }
        VaultEntry::File(file) => file.name = silentsilo_vfs::without_reordering(&file.name),
    }
    entry
}

#[tauri::command(async)]
pub fn vault_root_folder(state: State<AppState>) -> Result<FolderEntry, String> {
    with_vfs(&state, |_session, vfs| {
        let id = vfs.root_folder_id()?;
        vfs.get_folder(id)
    })
}

#[tauri::command(async)]
pub fn vault_get_folder(folder_id: String, state: State<AppState>) -> Result<FolderEntry, String> {
    let folder_id = Uuid::parse_str(&folder_id).map_err(|e| e.to_string())?;
    with_vfs(&state, |_session, vfs| vfs.get_folder(folder_id))
}

#[tauri::command(async)]
pub fn vault_folder_by_path(path: String, state: State<AppState>) -> Result<FolderEntry, String> {
    with_vfs(&state, |_session, vfs| vfs.folder_by_path(&path))
}

/// Names only, across the whole vault.
///
/// Capped rather than paginated: nobody scrolls past fifty results, and a
/// query matching thousands means the user should type more, not that the
/// UI should render them all.
#[tauri::command(async)]
pub fn vault_search(query: String, state: State<AppState>) -> Result<Vec<SearchHit>, String> {
    with_vfs(&state, |_, vfs| vfs.search_entries(&query, 50)).map(|hits| {
        hits.into_iter()
            .map(|mut hit| {
                hit.entry = for_screen(hit.entry);
                hit
            })
            .collect()
    })
}

#[tauri::command(async)]
pub fn vault_list_all_folders(state: State<AppState>) -> Result<Vec<FolderEntry>, String> {
    with_vfs(&state, |_session, vfs| vfs.list_all_folders())
}

/// Stars or unstars one entry. `kind` is what the explorer already knows
/// about the row, rather than something to be guessed by looking the id up
/// in both tables.
#[tauri::command(async)]
pub fn vault_set_favorite(
    id: String,
    kind: String,
    favorite: bool,
    state: State<AppState>,
) -> Result<(), String> {
    let id = Uuid::parse_str(&id).map_err(|e| e.to_string())?;
    with_vfs(&state, |_session, vfs| match kind.as_str() {
        "folder" => vfs.set_folder_favorite(id, favorite).map(|_| ()),
        "file" => vfs.set_file_favorite(id, favorite).map(|_| ()),
        _ => Err(silentsilo_core::CoreError::InvalidPath(kind.clone())),
    })
}

#[tauri::command(async)]
pub fn vault_list_favorites(state: State<AppState>) -> Result<Vec<SearchHit>, String> {
    with_vfs(&state, |_session, vfs| vfs.list_favorites()).map(|hits| {
        hits.into_iter()
            .map(|mut hit| {
                hit.entry = for_screen(hit.entry);
                hit
            })
            .collect()
    })
}

#[tauri::command(async)]
pub fn vault_list_devices(state: State<AppState>) -> Result<Vec<DeviceInfo>, String> {
    with_vfs(&state, |_session, vfs| vfs.list_devices())
}

/// What has happened to this silo, newest first.
///
/// Read straight from the local operation log, so it costs one query and
/// nothing is stored for it. See `silentsilo_vfs::activity` for what this is
/// and, more importantly, what it is not.
#[tauri::command(async)]
pub fn vault_activity(
    query: silentsilo_vfs::activity::ActivityQuery,
    state: State<AppState>,
) -> Result<silentsilo_vfs::ActivityPage, String> {
    let session_guard = state.focused_session()?;
    let session = session_guard
        .as_ref()
        .ok_or_else(|| CoreError::VaultLocked.to_string())?;
    // The page size is clamped inside `page` rather than trusted from here:
    // this is a window onto a log that can hold hundreds of thousands of
    // records.
    silentsilo_vfs::activity::page(&session.conn, &query).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn vault_set_device_label(
    device_id: String,
    label: String,
    state: State<AppState>,
) -> Result<(), String> {
    let device_id = Uuid::parse_str(&device_id).map_err(|e| e.to_string())?;
    with_vfs(&state, |_session, vfs| {
        vfs.set_device_label(device_id, &label)
    })
}

#[tauri::command]
pub async fn vault_import_files_to_folder(
    app: AppHandle,
    folder_id: String,
    paths: Vec<String>,
) -> Result<Vec<FileEntry>, String> {
    let folder_id = Uuid::parse_str(&folder_id).map_err(|e| e.to_string())?;

    run_blocking(move || {
        let state = app.state::<AppState>();
        let snapshot = crate::state::snapshot_focused_session(&state)?;
        let mut imported = Vec::with_capacity(paths.len());
        for path in paths {
            if state.import_cancelled.load(Ordering::Relaxed) {
                break;
            }
            if !crate::state::session_is_open(&state, snapshot.id) {
                return Err(SILO_CLOSED.to_string());
            }
            let source = PathBuf::from(&path);
            match import_one(
                &app,
                &snapshot,
                folder_id,
                &source,
                Some(&state.import_cancelled),
            ) {
                Ok(file) => imported.push(file),
                Err(e) if e == IMPORT_CANCELLED => break,
                Err(e) => {
                    log_added(
                        &app,
                        snapshot.id,
                        folder_id,
                        &imported,
                        imported.len() as u32,
                    );
                    return Err(e);
                }
            }
        }
        log_added(
            &app,
            snapshot.id,
            folder_id,
            &imported,
            imported.len() as u32,
        );
        Ok(imported)
    })
    .await
}

#[derive(Clone, serde::Serialize)]
pub struct PasteResult {
    imported_files: u32,
    imported_folders: u32,
    failed: Vec<String>,
}

/// Imports whatever the OS clipboard held (Ctrl+C in Explorer, Ctrl+V here),
/// a mix of files and folders is fine; each folder is imported the same way
/// as "Upload folder" (recursively, with its own progress events), each file
/// the same way as a regular file upload. Per-item failures are collected
/// rather than aborting the whole paste, since one bad item (e.g. something
/// deleted after it was copied) shouldn't sink the rest of the batch.
#[tauri::command]
pub async fn vault_paste_paths(
    app: AppHandle,
    folder_id: String,
    paths: Vec<String>,
    keep_both: Option<bool>,
) -> Result<PasteResult, String> {
    // Asked before (`vault_import_clashes`): a file whose name the folder
    // already has becomes a file of its own rather than the next version.
    let keep_both = keep_both.unwrap_or(false);
    let folder_uuid = Uuid::parse_str(&folder_id).map_err(|e| e.to_string())?;

    run_blocking(move || {
        let state = app.state::<AppState>();
        let snapshot = crate::state::snapshot_focused_session(&state)?;
        let mut result = PasteResult {
            imported_files: 0,
            imported_folders: 0,
            failed: Vec::new(),
        };
        let mut pasted = Vec::new();
        let mut names_in_batch = std::collections::HashSet::new();

        for path in paths {
            if state.import_cancelled.load(Ordering::Relaxed) {
                break;
            }
            let source = PathBuf::from(&path);
            let name = source
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&path)
                .to_string();

            if !crate::state::session_is_open(&state, snapshot.id) {
                return Err(SILO_CLOSED.to_string());
            }
            if source.is_dir() {
                match import_folder_impl(&app, snapshot.id, folder_uuid, &source) {
                    Ok(0) => result.imported_folders += 1,
                    // Imported, minus what could not be read; said rather
                    // than counted as a clean folder.
                    Ok(skipped) => {
                        result.imported_folders += 1;
                        result
                            .failed
                            .push(format!("{name}: {skipped} items could not be read"));
                    }
                    // A cancelled sub-folder import means cancellation was
                    // requested, stop the whole paste rather than recording the
                    // folder as a failure.
                    Err(e) if e == IMPORT_CANCELLED => break,
                    // The silo went away. Every remaining item would fail for
                    // the same reason, and counting this folder as imported
                    // would report work that did not happen.
                    Err(e) if e == SILO_CLOSED => return Err(e),
                    Err(e) => result.failed.push(format!("{name}: {e}")),
                }
            } else if source.is_file() {
                let fresh = taken_in_batch(&mut names_in_batch, &name) || keep_both;
                match import_one_as(
                    &app,
                    &snapshot,
                    folder_uuid,
                    &source,
                    Some(&state.import_cancelled),
                    fresh,
                ) {
                    Ok(file) => {
                        result.imported_files += 1;
                        pasted.push(file);
                    }
                    Err(e) if e == IMPORT_CANCELLED => break,
                    Err(e) => result.failed.push(format!("{name}: {e}")),
                }
            }
            // Neither a file nor a directory anymore (e.g. moved/deleted since
            // it was copied), silently skipped, same as a no-op paste of it.
        }

        log_added(
            &app,
            snapshot.id,
            folder_uuid,
            &pasted,
            result.imported_files,
        );
        Ok(result)
    })
    .await
}

#[tauri::command(async)]
pub fn vault_create_folder(
    app: AppHandle,
    parent_id: String,
    name: String,
    state: State<AppState>,
) -> Result<FolderEntry, String> {
    let parent_id = Uuid::parse_str(&parent_id).map_err(|e| e.to_string())?;
    let folder = with_vfs(&state, |_session, vfs| vfs.create_folder(parent_id, &name))?;
    let _ = crate::audit::record(
        &app,
        crate::audit::event(crate::audit::codes::FOLDER_CREATED)
            .on(folder.id.to_string(), folder.path.clone()),
    );
    Ok(folder)
}

#[tauri::command(async)]
pub fn vault_rename_file(
    app: AppHandle,
    file_id: String,
    new_name: String,
    state: State<AppState>,
) -> Result<FileEntry, String> {
    let file_id = Uuid::parse_str(&file_id).map_err(|e| e.to_string())?;
    let old = with_vfs(&state, |_session, vfs| {
        vfs.get_file(file_id).map(|f| f.name)
    })?;
    if old != new_name {
        crate::audit::record(
            &app,
            crate::audit::event(crate::audit::codes::FILE_RENAMED)
                .on(file_id.to_string(), new_name.clone())
                .with("from", old),
        )?;
    }
    with_vfs(&state, |_session, vfs| vfs.rename_file(file_id, &new_name))
}

#[tauri::command(async)]
pub fn vault_rename_folder(
    app: AppHandle,
    folder_id: String,
    new_name: String,
    state: State<AppState>,
) -> Result<FolderEntry, String> {
    let folder_id = Uuid::parse_str(&folder_id).map_err(|e| e.to_string())?;
    let old = with_vfs(&state, |_session, vfs| {
        vfs.get_folder(folder_id).map(|f| f.name)
    })?;
    if old != new_name {
        crate::audit::record(
            &app,
            crate::audit::event(crate::audit::codes::FILE_RENAMED)
                .on(folder_id.to_string(), new_name.clone())
                .with("from", old)
                .with("folder", true),
        )?;
    }
    with_vfs(&state, |_session, vfs| {
        vfs.rename_folder(folder_id, &new_name)
    })
}

#[tauri::command(async)]
pub fn vault_trash_file(
    app: AppHandle,
    file_id: String,
    state: State<AppState>,
) -> Result<(), String> {
    let file_id = Uuid::parse_str(&file_id).map_err(|e| e.to_string())?;
    let name = with_vfs(&state, |_session, vfs| {
        vfs.get_file(file_id).map(|f| f.name)
    })?;
    crate::audit::record(
        &app,
        crate::audit::event(crate::audit::codes::FILE_TRASHED).on(file_id.to_string(), name),
    )?;
    with_vfs(&state, |_session, vfs| vfs.trash_file(file_id))
}

#[tauri::command(async)]
pub fn vault_trash_folder(
    app: AppHandle,
    folder_id: String,
    state: State<AppState>,
) -> Result<(), String> {
    let folder_id = Uuid::parse_str(&folder_id).map_err(|e| e.to_string())?;
    let path = with_vfs(&state, |_session, vfs| {
        vfs.get_folder(folder_id).map(|f| f.path)
    })?;
    crate::audit::record(
        &app,
        crate::audit::event(crate::audit::codes::FILE_TRASHED).on(folder_id.to_string(), path),
    )?;
    with_vfs(&state, |_session, vfs| vfs.trash_folder(folder_id))
}

#[tauri::command(async)]
pub fn vault_list_trash(state: State<AppState>) -> Result<Vec<TrashItem>, String> {
    with_vfs(&state, |_session, vfs| vfs.list_trash()).map(|items| {
        items
            .into_iter()
            .map(|mut item| {
                item.entry = for_screen(item.entry);
                item
            })
            .collect()
    })
}

#[tauri::command(async)]
pub fn vault_restore_file(
    app: AppHandle,
    file_id: String,
    state: State<AppState>,
) -> Result<FileEntry, String> {
    let file_id = Uuid::parse_str(&file_id).map_err(|e| e.to_string())?;
    let file = with_vfs(&state, |_session, vfs| vfs.restore_file(file_id))?;
    let _ = crate::audit::record(
        &app,
        crate::audit::event(crate::audit::codes::FILE_RESTORED)
            .on(file.id.to_string(), file.name.clone()),
    );
    Ok(file)
}

#[tauri::command(async)]
pub fn vault_restore_folder(
    app: AppHandle,
    folder_id: String,
    state: State<AppState>,
) -> Result<FolderEntry, String> {
    let folder_id = Uuid::parse_str(&folder_id).map_err(|e| e.to_string())?;
    let folder = with_vfs(&state, |_session, vfs| vfs.restore_folder(folder_id))?;
    let _ = crate::audit::record(
        &app,
        crate::audit::event(crate::audit::codes::FILE_RESTORED)
            .on(folder.id.to_string(), folder.path.clone()),
    );
    Ok(folder)
}

/// Permanently removes trashed items from the local index, and their blobs
/// from the local cache once a copy holds them. The bucket copies are left to the orphan sweep: it
/// deletes only what stayed unreferenced across two passes, so a restore or
/// an edit made concurrently on another device cannot lose content it still
/// points at. The blob ids come back already filtered against what the
/// surviving rows still reference, because a conflict copy is a second row
/// carrying the same blob id.
#[tauri::command]
pub async fn vault_empty_trash(app: AppHandle, shown: Option<Vec<String>>) -> Result<u64, String> {
    // The items the confirmation listed: what another device trashed while
    // it was open stays for the user to see.
    let shown: Option<Vec<Uuid>> = shown
        .map(|ids| ids.iter().map(|id| Uuid::parse_str(id)).collect())
        .transpose()
        .map_err(|e| e.to_string())?;
    // Pinned: the log write can wait behind a sync pass, and a silo switch
    // meanwhile emptied the next silo's trash.
    let silo_id = crate::state::focused_id(&app.state::<AppState>())?;
    log_purge(
        &app,
        silo_id,
        crate::audit::event(crate::audit::codes::FILE_PURGED).with("what", "trash"),
    )
    .await?;
    let app2 = app.clone();
    let (removed, blob_ids, root) = run_blocking(move || {
        let state = app2.state::<AppState>();
        crate::state::with_session_id(&state, silo_id, |session, vfs| {
            let (removed, blob_ids) = match &shown {
                Some(ids) => vfs.empty_trash_shown(ids)?,
                None => vfs.empty_trash()?,
            };
            Ok((removed, blob_ids, session.paths.root.clone()))
        })
    })
    .await?;

    let _ = run_blocking(move || {
        crate::commands::sync::release_purged_blobs(&app, silo_id, &root, &blob_ids);
        Ok(())
    })
    .await;

    Ok(removed)
}

/// Permanently deletes the named trashed entries, and the content they
/// were the last reference to.
///
/// The same purge the trash-emptying path runs, aimed at a selection: the
/// operation carries explicit ids either way, so a device replaying it
/// removes exactly these and nothing that happened to be in its own trash.
/// Bucket copies are left to the orphan sweep, as when emptying the trash.
#[tauri::command]
pub async fn vault_purge_items(app: AppHandle, ids: Vec<String>) -> Result<u64, String> {
    let ids: Vec<Uuid> = ids
        .iter()
        .map(|id| Uuid::parse_str(id).map_err(|e| e.to_string()))
        .collect::<Result<_, _>>()?;
    // Named while they still exist: once purged there is nothing to ask.
    // Pinned, as emptying the trash is.
    let silo_id = crate::state::focused_id(&app.state::<AppState>())?;
    let names: Vec<String> =
        crate::state::with_session_id(&app.state::<AppState>(), silo_id, |_session, vfs| {
            Ok(ids
                .iter()
                .take(LOGGED_NAMES)
                .filter_map(|id| {
                    vfs.get_file(*id)
                        .map(|f| f.name)
                        .or_else(|_| vfs.get_folder(*id).map(|f| f.name))
                        .ok()
                })
                .collect())
        })
        .unwrap_or_default();
    let mut event = crate::audit::event(crate::audit::codes::FILE_PURGED);
    event = match (ids.len(), names.as_slice()) {
        (1, [one]) => event.on(ids[0].to_string(), one.clone()),
        _ => event.with("count", ids.len()).with("names", names),
    };
    log_purge(&app, silo_id, event).await?;

    let app2 = app.clone();
    let (removed, blob_ids, root) = run_blocking(move || {
        let state = app2.state::<AppState>();
        crate::state::with_session_id(&state, silo_id, |session, vfs| {
            let (removed, blob_ids) = vfs.purge_items(&ids)?;
            Ok((removed, blob_ids, session.paths.root.clone()))
        })
    })
    .await?;

    let _ = run_blocking(move || {
        crate::commands::sync::release_purged_blobs(&app, silo_id, &root, &blob_ids);
        Ok(())
    })
    .await;

    Ok(removed)
}

#[tauri::command]
pub async fn vault_import_file(
    app: AppHandle,
    folder_id: String,
    source_path: String,
    silo_id: Option<String>,
    keep_both: Option<bool>,
) -> Result<FileEntry, String> {
    let keep_both = keep_both.unwrap_or(false);
    let folder_id = Uuid::parse_str(&folder_id).map_err(|e| e.to_string())?;
    let source = PathBuf::from(&source_path);
    // The silo the batch started in, named by the window: one call per file,
    // and following the focus sent the rest of a batch into another silo
    // when the user switched part way.
    let silo_id = silo_id
        .map(|id| Uuid::parse_str(&id))
        .transpose()
        .map_err(|e| e.to_string())?;

    run_blocking(move || {
        let state = app.state::<AppState>();
        let snapshot = match silo_id {
            Some(id) => crate::state::snapshot_session(&state, id)?,
            None => crate::state::snapshot_focused_session(&state)?,
        };
        let state = app.state::<AppState>();
        let file = import_one_as(
            &app,
            &snapshot,
            folder_id,
            &source,
            Some(&state.import_cancelled),
            keep_both,
        )?;
        log_added(&app, snapshot.id, folder_id, std::slice::from_ref(&file), 1);
        Ok(file)
    })
    .await
}

/// Whether an import replaced the content of a file already there rather
/// than adding one. `add_file` keeps the file's id and creation time when the
/// name was taken, so a creation time older than the change is a
/// replacement. One made in the same millisecond reads as added.
fn replaced(file: &FileEntry) -> bool {
    file.created_at < file.updated_at
}

/// How many names an event about several files carries.
const LOGGED_NAMES: usize = 10;

/// Files added, logged once per import rather than once per file: by name
/// when it is one, otherwise the count and the first names, with the folder
/// they went into. After the fact and never refused: the files are already
/// in the silo.
fn log_added(app: &AppHandle, silo_id: Uuid, folder_id: Uuid, files: &[FileEntry], count: u32) {
    if count == 0 {
        return;
    }
    let mut event = crate::audit::event(crate::audit::codes::FILE_ADDED);
    match files {
        [one] if count == 1 => {
            event = event.on(one.id.to_string(), one.name.clone());
            if replaced(one) {
                event = event.with("replaced", true);
            }
        }
        _ => {
            event = event.with("count", count);
            let over = files.iter().filter(|f| replaced(f)).count();
            if over > 0 {
                event = event.with("replaced", over);
            }
            let names: Vec<String> = files
                .iter()
                .take(LOGGED_NAMES)
                .map(|f| f.name.clone())
                .collect();
            if !names.is_empty() {
                event = event.with("names", names);
            }
        }
    }
    if let Ok(folder) =
        crate::state::with_session_id(&app.state::<AppState>(), silo_id, |_session, vfs| {
            vfs.get_folder(folder_id).map(|f| f.path)
        })
    {
        event = event.with("folder", folder);
    }
    let _ = crate::audit::record_in(app, silo_id, event);
}

/// A purge about to happen, in the focused silo's log.
async fn log_purge(
    app: &AppHandle,
    silo_id: Uuid,
    event: silentsilo_audit::Event,
) -> Result<(), String> {
    crate::audit::record_off_thread(app, silo_id, event).await
}

/// Downloads any of `blob_ids` this device doesn't hold.
///
/// Export is the one place a missing blob is fatal rather than cosmetic: the
/// user asked for the bytes, and there is no partial answer. A vault with no
/// storage connected gets a message about *that*, not a decryption failure.
/// Every copy is tried: the first target being unreachable must not fail an
/// export the second could serve.
pub(crate) async fn ensure_blobs_local(app: &AppHandle, blob_ids: &[Uuid]) -> Result<(), String> {
    ensure_blobs_local_watched(app, blob_ids, None).await
}

/// A download shown on the progress card of `item` (a file or a folder) and
/// stopped when that item is cancelled. `sizes` gives each blob's size, so
/// the card counts bytes across all of them.
struct Watched<'a> {
    item: Uuid,
    sizes: &'a std::collections::HashMap<Uuid, u64>,
}

async fn ensure_blobs_local_watched(
    app: &AppHandle,
    blob_ids: &[Uuid],
    watched: Option<Watched<'_>>,
) -> Result<(), String> {
    // Pinned: the downloads take a while, and the delivery rows settled at
    // the end belong to this silo, not to whichever is focused by then.
    let silo = crate::state::active_silo(app)?;
    let root = silo.path.clone();
    let missing: Vec<Uuid> = blob_ids
        .iter()
        .copied()
        .filter(|id| !root.join("blobs").join(format!("{id}.sslo")).is_file())
        .collect();
    if missing.is_empty() {
        return Ok(());
    }

    let targets = crate::state::targets_for(silo.id);
    if targets.is_empty() {
        return Err(
            "Some of these files are not on this computer, and no backup storage is connected."
                .into(),
        );
    }
    let stores: Vec<(Uuid, &dyn silentsilo_store::ObjectStore)> =
        targets.iter().map(|t| (t.id, &*t.store)).collect();
    let every_copy = silentsilo_vault::load_targets(silo.id).len() == targets.len();
    let size = |id: &Uuid| {
        watched
            .as_ref()
            .and_then(|w| w.sizes.get(id).copied())
            .unwrap_or(0)
    };
    let total: u64 = missing.iter().map(size).sum();
    let mut base = 0u64;
    let mut outcome = Ok(());
    for id in missing {
        let fetch = silentsilo_sync::fetch_blob_from_targets(&stores, &root, id, every_copy);
        let fetched = match &watched {
            None => Some(fetch.await),
            Some(w) => {
                let watch = ProgressWatch::start_from(
                    app,
                    w.item,
                    "downloading",
                    root.join("blobs").join(format!("{id}.sslo.part")),
                    base,
                    total,
                );
                let fetched = until_cancelled(app, w.item, fetch).await;
                watch.stop();
                fetched
            }
        };
        base += size(&id);
        match fetched {
            Some(Ok(_)) => {}
            Some(Err(e)) => {
                outcome = Err(crate::err::coded_with(
                    "err.download_failed",
                    format!("Could not download the file: {e}"),
                    &[("detail", &e)],
                ));
                break;
            }
            None => {
                outcome = Err(OPEN_CANCELLED.to_string());
                break;
            }
        }
    }
    // On the copy it came from, so no longer waiting to back up there. Also
    // after a stop: what came down before it stays.
    let every_target: Vec<Uuid> = silentsilo_vault::load_targets(silo.id)
        .iter()
        .map(|t| t.config.target_id())
        .collect();
    let _ = silentsilo_vault::settle_blob_delivery(&root, &every_target);
    outcome
}

/// `work`, or `None` once `item` is cancelled.
async fn until_cancelled<T>(
    app: &AppHandle,
    item: Uuid,
    work: impl std::future::Future<Output = T>,
) -> Option<T> {
    tokio::pin!(work);
    loop {
        tokio::select! {
            done = &mut work => return Some(done),
            _ = tokio::time::sleep(std::time::Duration::from_millis(150)) => {
                if is_cancelled(app, item) {
                    return None;
                }
            }
        }
    }
}

fn is_cancelled(app: &AppHandle, item: Uuid) -> bool {
    crate::state::lock_recovering(&app.state::<AppState>().open_cancelled).contains(&item)
}

#[tauri::command]
pub async fn vault_export_file(
    app: AppHandle,
    file_id: String,
    dest_path: String,
) -> Result<(), String> {
    let file_id = Uuid::parse_str(&file_id).map_err(|e| e.to_string())?;
    // A path from the window: several files go into a folder chosen once,
    // and the Explorer's "save here" names its own. The guard is the key.
    require_way_in(&app)?;
    let dest = PathBuf::from(&dest_path);
    crate::state::lock_recovering(&app.state::<AppState>().open_cancelled).remove(&file_id);

    // The row and its wrapped key under one short lock, before the network
    // and before the decrypt: neither of those may hold the sessions mutex,
    // or every small command in the app queues behind a large file.
    // Pinned with the row: the download below takes a while, and the log
    // entry and the key belong to this silo, not to the one focused after.
    let silo_id = crate::state::focused_id(&app.state::<AppState>())?;
    let (blob_id, name, size, wrapped_key, recorded_hash) = {
        let state = app.state::<AppState>();
        let session_guard = state.focused_session()?;
        let session = session_guard
            .as_ref()
            .ok_or_else(|| CoreError::VaultLocked.to_string())?;
        let vfs = Vfs::new(session);
        let file = vfs.get_file(file_id).map_err(|e| e.to_string())?;
        let wrapped = vfs.blob_key(file_id).map_err(|e| e.to_string())?;
        (
            file.blob_id,
            file.name,
            file.size_bytes.max(0) as u64,
            wrapped,
            file.content_hash.unwrap_or_default(),
        )
    };
    fits_on_drive(&dest, size)?;
    // On the same card as opening a file, Cancel included.
    let sizes = std::collections::HashMap::from([(blob_id, size)]);
    let watched = Watched {
        item: file_id,
        sizes: &sizes,
    };
    ensure_blobs_local_watched(&app, &[blob_id], Some(watched)).await?;
    if is_cancelled(&app, file_id) {
        return Err(OPEN_CANCELLED.into());
    }

    let watch = ProgressWatch::start(
        &app,
        file_id,
        "decrypting",
        silentsilo_crypto::decrypt_temp_path(&dest),
        size,
    );
    let written = run_blocking(move || {
        let snapshot = crate::state::snapshot_session(&app.state::<AppState>(), silo_id)?;
        crate::audit::record_in(
            &app,
            snapshot.id,
            crate::audit::event(crate::audit::codes::FILE_SAVED_OUTSIDE)
                .on(file_id.to_string(), name),
        )?;
        let key = unwrap_export_key(&wrapped_key, &snapshot.kek)?;
        let blob_path = silentsilo_vault::VaultPaths::new(snapshot.root.clone()).blob_path(blob_id);
        silentsilo_crypto::decrypt_file(&blob_path, &dest, &key, blob_id, &recorded_hash)
            .map_err(|e| e.to_string())?;
        // As an opened copy is: whoever could write to the silo chose it.
        silentsilo_shell::mark_from_elsewhere(&dest);
        let _ = touch_blob_access(&snapshot.root, blob_id);
        Ok(())
    })
    .await;
    watch.stop();
    written
}

/// Refuses before anything is downloaded or decrypted when the largest file
/// cannot go on the drive under `dest`. Windows reports a write past FAT32's
/// 4 GB as a full disk, after the 4 GB were written.
fn fits_on_drive(dest: &std::path::Path, largest: u64) -> Result<(), String> {
    match silentsilo_shell::disk_space::file_size_limit(dest) {
        Some(limit) if largest > limit => Err(crate::err::coded!(
            "err.file_too_large_for_drive",
            "This file is too large for the drive it goes to. Drives formatted FAT32, as many USB sticks are, take files up to 4 GB; use one formatted exFAT, NTFS or APFS."
        )
        .into()),
        _ => Ok(()),
    }
}

/// The key a file's content is encrypted under, unwrapped for use.
///
/// Refused rather than guessed when the row carries no key: handing the
/// wrong key to a decrypt produces an authentication failure that reads as
/// corrupted content, and sends someone looking for a damaged disk. Takes
/// the wrapped key rather than a session, because its callers carry the key
/// out of the lock and unwrap where no lock is held.
fn unwrap_export_key(
    wrapped: &str,
    kek: &silentsilo_crypto::ContentKek,
) -> Result<silentsilo_crypto::ContentKey, String> {
    if wrapped.is_empty() {
        return Err(crate::err::coded!(
            "err.file_no_key",
            "This file has no key recorded, so it cannot be opened."
        )
        .into());
    }
    silentsilo_crypto::unwrap_content_key(wrapped, kek).map_err(|_| {
        crate::err::coded!(
            "err.file_key_unreadable",
            "This file's key could not be read, so it cannot be opened."
        )
        .to_string()
    })
}

/// The files among `paths` whose name a file in `folder_id` already has,
/// as the silo compares names: what an import there would record as their
/// next version. Asked once per import, before the first byte is sealed,
/// so the person chooses between replacing and keeping both. Folders merge
/// into a folder of the same name and are not counted.
#[tauri::command(async)]
pub fn vault_import_clashes(
    app: AppHandle,
    folder_id: String,
    paths: Vec<String>,
) -> Result<Vec<String>, String> {
    let folder_id = Uuid::parse_str(&folder_id).map_err(|e| e.to_string())?;
    let state = app.state::<AppState>();
    let session_guard = state.focused_session()?;
    let session = session_guard
        .as_ref()
        .ok_or_else(|| CoreError::VaultLocked.to_string())?;
    let held: std::collections::HashSet<String> = Vfs::new(session)
        .list_folder(folder_id)
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter_map(|entry| match entry {
            silentsilo_core::VaultEntry::File(f) => Some(silentsilo_vfs::names::fold(&f.name)),
            _ => None,
        })
        .collect();
    Ok(import_clashes(&held, &paths))
}

fn import_clashes(held: &std::collections::HashSet<String>, paths: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for path in paths {
        let source = PathBuf::from(path);
        if !source.is_file() {
            continue;
        }
        let Some(name) = source.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if held.contains(&silentsilo_vfs::names::fold(name)) && !out.iter().any(|n| n == name) {
            out.push(name.to_string());
        }
    }
    out
}

/// Which of `names` are already in `dest_dir`.
///
/// Saving a single file goes through the system's save dialog, which asks
/// about an existing name itself. Saving several does not, and used to
/// replace whatever had the same name without a word. Asked once, before
/// the first write: answering per file mid-run would put a dialog between
/// the user and a save they already started.
///
/// A name the export would refuse anyway (`safe_join`) fails here too,
/// rather than being reported as clash-free and then rejected.
#[tauri::command(async)]
pub fn export_clashes(dest_dir: String, names: Vec<String>) -> Result<Vec<String>, String> {
    let dest = PathBuf::from(&dest_dir);
    let mut clashes = Vec::new();
    for name in names {
        if safe_join(&dest, &name)?.try_exists().unwrap_or(false) {
            clashes.push(name);
        }
    }
    Ok(clashes)
}

/// The files a folder export would write over, relative to `dest_dir`.
///
/// The whole subtree, because the export merges into a directory of the
/// same name rather than replacing it: only the files that collide are at
/// risk, and naming the directory alone would overstate what is lost.
#[tauri::command(async)]
pub fn vault_export_folder_clashes(
    app: AppHandle,
    folder_id: String,
    dest_dir: String,
) -> Result<Vec<String>, String> {
    let folder_id = Uuid::parse_str(&folder_id).map_err(|e| e.to_string())?;
    let root = PathBuf::from(&dest_dir);
    let state = app.state::<AppState>();
    let session_guard = state.focused_session()?;
    let session = session_guard
        .as_ref()
        .ok_or_else(|| CoreError::VaultLocked.to_string())?;
    let vfs = Vfs::new(session);
    let folder = vfs.get_folder(folder_id).map_err(|e| e.to_string())?;
    let dest_base = safe_join(&root, &folder.name)?;
    let mut plan = Vec::new();
    plan_export(&vfs, folder_id, &dest_base, &mut plan)?;
    Ok(plan
        .iter()
        .filter_map(|item| match item {
            ExportItem::File { dest, .. } => Some(dest),
            ExportItem::Dir(_) => None,
        })
        .filter(|dest| dest.try_exists().unwrap_or(false))
        .map(|dest| {
            dest.strip_prefix(&root)
                .unwrap_or(dest)
                .to_string_lossy()
                .to_string()
        })
        .collect())
}

/// Recursively decrypt a folder (and all its subfolders/files) into
/// `dest_dir`, downloading any cloud-only blobs on demand. The folder
/// itself is recreated as a subdirectory of `dest_dir` (matching normal
/// "download folder" behavior, you pick a destination, not the final
/// path). Returns the number of files exported.
///
/// `skip_existing` is the answer to the question `vault_export_folder_clashes`
/// fed: files already on disk are left as they are, and the count that comes
/// back counts what was actually written.
#[tauri::command]
pub async fn vault_export_folder(
    app: AppHandle,
    folder_id: String,
    dest_dir: String,
    skip_existing: bool,
) -> Result<u32, String> {
    let folder_id = Uuid::parse_str(&folder_id).map_err(|e| e.to_string())?;
    require_way_in(&app)?;
    crate::state::lock_recovering(&app.state::<AppState>().open_cancelled).remove(&folder_id);

    // The whole subtree as a plan, destination paths, blob ids, wrapped
    // keys, read under one short lock at database speed. The download and
    // the decrypts run against the plan, holding nothing, so listing a
    // folder while a large export runs stays instant.
    // Pinned with the plan, as for one file.
    let silo_id = crate::state::focused_id(&app.state::<AppState>())?;
    let (plan, folder_path) = {
        let state = app.state::<AppState>();
        let session_guard = state.focused_session()?;
        let session = session_guard
            .as_ref()
            .ok_or_else(|| CoreError::VaultLocked.to_string())?;
        let vfs = Vfs::new(session);

        let folder = vfs.get_folder(folder_id).map_err(|e| e.to_string())?;
        let dest_base = safe_join(&PathBuf::from(&dest_dir), &folder.name)?;
        let mut plan = vec![ExportItem::Dir(dest_base.clone())];
        plan_export(&vfs, folder_id, &dest_base, &mut plan)?;
        (plan, folder.path)
    };

    let sizes: std::collections::HashMap<Uuid, u64> = plan
        .iter()
        .filter_map(|item| match item {
            ExportItem::File { blob_id, size, .. } => Some((*blob_id, *size)),
            ExportItem::Dir(_) => None,
        })
        .collect();
    fits_on_drive(
        std::path::Path::new(&dest_dir),
        sizes.values().copied().max().unwrap_or(0),
    )?;
    let blob_ids: Vec<Uuid> = sizes.keys().copied().collect();
    let file_count = plan
        .iter()
        .filter(|item| matches!(item, ExportItem::File { .. }))
        .count() as u64;
    let watched = Watched {
        item: folder_id,
        sizes: &sizes,
    };
    ensure_blobs_local_watched(&app, &blob_ids, Some(watched)).await?;

    run_blocking(move || {
        let snapshot = crate::state::snapshot_session(&app.state::<AppState>(), silo_id)?;
        crate::audit::record_in(
            &app,
            snapshot.id,
            crate::audit::event(crate::audit::codes::FILE_SAVED_OUTSIDE)
                .on(folder_id.to_string(), folder_path)
                .with("files", blob_ids.len()),
        )?;
        let paths = silentsilo_vault::VaultPaths::new(snapshot.root.clone());
        let mut exported = 0u32;
        for item in &plan {
            match item {
                ExportItem::Dir(dir) => {
                    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
                }
                ExportItem::File {
                    dest,
                    blob_id,
                    wrapped_key,
                    recorded_hash,
                    ..
                } => {
                    if is_cancelled(&app, folder_id) {
                        return Err(OPEN_CANCELLED.to_string());
                    }
                    if skip_existing && dest.try_exists().unwrap_or(false) {
                        continue;
                    }
                    // Stops with the silo. The files already written were
                    // asked for; the rest were not decrypted after a lock.
                    if !crate::state::session_is_open(&app.state::<AppState>(), snapshot.id) {
                        return Err(CoreError::VaultLocked.to_string());
                    }
                    let key = unwrap_export_key(wrapped_key, &snapshot.kek)?;
                    silentsilo_crypto::decrypt_file(
                        &paths.blob_path(*blob_id),
                        dest,
                        &key,
                        *blob_id,
                        recorded_hash,
                    )
                    .map_err(|e| e.to_string())?;
                    silentsilo_shell::mark_from_elsewhere(dest);
                    let _ = touch_blob_access(&snapshot.root, *blob_id);
                    exported += 1;
                    open_progress(&app, folder_id, "decrypting", exported.into(), file_count);
                }
            }
        }
        Ok(exported)
    })
    .await
}

/// One step of a folder export, resolved while the session was in hand.
enum ExportItem {
    Dir(PathBuf),
    File {
        dest: PathBuf,
        blob_id: Uuid,
        size: u64,
        wrapped_key: String,
        /// The content hash the file's record holds.
        recorded_hash: String,
    },
}

/// Folders deeper than this are not exported. Far past any real tree and
/// any path Windows can write; a silo written by someone else could nest
/// without end.
const MAX_EXPORT_DEPTH: usize = 512;

/// Walks the subtree under the lock, producing the plan the lock-free half
/// executes. Parents land before their children, so the create-then-write
/// order takes care of itself. A loop, not recursion, and each folder once:
/// a deep or circular tree stops with an error instead of the stack.
fn plan_export(
    vfs: &Vfs,
    folder_id: Uuid,
    dest: &Path,
    plan: &mut Vec<ExportItem>,
) -> Result<(), String> {
    let mut seen = std::collections::HashSet::from([folder_id]);
    let mut queue = std::collections::VecDeque::from([(folder_id, dest.to_path_buf(), 0usize)]);
    while let Some((folder, dest, depth)) = queue.pop_front() {
        for entry in vfs.list_folder(folder).map_err(|e| e.to_string())? {
            match entry {
                VaultEntry::Folder(sub) => {
                    if !seen.insert(sub.id) {
                        return Err(crate::err::coded!(
                            "err.folder_contains_itself",
                            "This folder contains itself, so it cannot be exported."
                        )
                        .into());
                    }
                    if depth + 1 > MAX_EXPORT_DEPTH {
                        return Err(format!(
                            "Folders more than {MAX_EXPORT_DEPTH} levels deep cannot be exported."
                        ));
                    }
                    let sub_dest = safe_join(&dest, &sub.name)?;
                    plan.push(ExportItem::Dir(sub_dest.clone()));
                    queue.push_back((sub.id, sub_dest, depth + 1));
                }
                VaultEntry::File(file) => {
                    plan.push(ExportItem::File {
                        dest: safe_join(&dest, &file.name)?,
                        blob_id: file.blob_id,
                        size: file.size_bytes.max(0) as u64,
                        wrapped_key: vfs.blob_key(file.id).map_err(|e| e.to_string())?,
                        recorded_hash: file.content_hash.clone().unwrap_or_default(),
                    });
                }
            }
        }
    }
    Ok(())
}

/// Defense-in-depth against a traversal-shaped name (`..`, a path
/// separator) reaching this point despite `silentsilo-vfs`'s own
/// validation at creation/rename time, e.g. a vault.db written by an
/// older client version, or one tampered with outside the normal app.
/// `Path::join` does not sanitize `..` components, so without this check
/// a bad name could write outside the directory the user chose to export
/// into.
fn safe_join(dest: &Path, name: &str) -> Result<PathBuf, String> {
    // A colon belongs here with the separators: on Windows `C:evil` is a
    // drive-relative path, and `Path::join` lets it replace the destination
    // outright rather than landing inside it.
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains(['/', '\\', ':'])
        || name.chars().any(char::is_control)
    {
        return Err(crate::err::coded_with(
            "err.name_not_a_file_name",
            format!("This name cannot be used as a file name: {name:?}"),
            &[("name", &name)],
        ));
    }
    Ok(dest.join(silentsilo_vfs::without_reordering(name)))
}

pub use silentsilo_app::{open_scratch_dir, wipe_open_scratch};

/// Opens a file in whatever application the OS associates with it.
///
/// The copy is written read-only on purpose. Editing and saving would go to
/// a scratch file that gets wiped at lock, and the user would lose the work
/// with nothing on screen to warn them, an application complaining that it
/// cannot save is a far better outcome than silence.
///
/// Each step reports to the window (`open-progress`), since a large file
/// takes seconds to fetch and decrypt, and can be cancelled. A copy left as
/// it was written is opened again without decrypting it again.
#[tauri::command]
pub async fn vault_open_file(app: AppHandle, file_id: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    let file_id = Uuid::parse_str(&file_id).map_err(|e| e.to_string())?;
    let state = app.state::<AppState>();
    crate::state::lock_recovering(&state.open_cancelled).remove(&file_id);
    let cancelled = || {
        crate::state::lock_recovering(&app.state::<AppState>().open_cancelled).contains(&file_id)
    };

    // Pinned with the row, as for an export.
    let silo_id = crate::state::focused_id(&state)?;
    let (blob_id, name, size, wrapped_key, recorded_hash) = {
        let session_guard = state.focused_session()?;
        let session = session_guard
            .as_ref()
            .ok_or_else(|| CoreError::VaultLocked.to_string())?;
        let vfs = Vfs::new(session);
        let file = vfs.get_file(file_id).map_err(|e| e.to_string())?;
        // Read here, while the session is in hand, because the decrypt below
        // runs on the blocking pool with only what it was given.
        let wrapped = vfs.blob_key(file_id).map_err(|e| e.to_string())?;
        (
            file.blob_id,
            file.name,
            file.size_bytes.max(0) as u64,
            wrapped,
            file.content_hash.unwrap_or_default(),
        )
    };
    let root = vault_dir(&app)?;
    open_progress(&app, file_id, "preparing", 0, 0);

    // Fetched first when only backup storage has it, watched by the size of
    // the file it streams into, and given up on when the person cancels.
    let sizes = std::collections::HashMap::from([(blob_id, size)]);
    let watched = Watched {
        item: file_id,
        sizes: &sizes,
    };
    ensure_blobs_local_watched(&app, &[blob_id], Some(watched)).await?;

    // A random name with the original extension, so the OS still picks the
    // right application and the real name never reaches the disk
    // (`opened_file_name`). The folder is EFS-encrypted where Windows can.
    let dir = open_scratch_dir(&root);
    silentsilo_vault::create_private_dir(&dir).map_err(|e| e.to_string())?;
    silentsilo_vault::encrypt_scratch_dir(&dir);
    crate::audit::record_off_thread(
        &app,
        silo_id,
        crate::audit::event(crate::audit::codes::FILE_OPENED).on(file_id.to_string(), &name),
    )
    .await?;

    // Decrypted already in this unlock and left as it was written: opened
    // again as it is. Anything else, changed or gone, is decrypted afresh.
    let kept = crate::state::lock_recovering(&state.opened_copies)
        .get(&file_id)
        .cloned();
    let reusable = kept.as_ref().is_some_and(|kept| {
        kept.blob == blob_id && copy_of(&kept.path, blob_id).as_ref() == Some(kept)
    });
    let dest = match kept {
        Some(kept) if reusable => kept.path,
        Some(stale) => {
            remove_opened(&stale.path);
            dir.join(silentsilo_vault::opened_file_name(&name))
        }
        None => dir.join(silentsilo_vault::opened_file_name(&name)),
    };
    if !reusable {
        let watch = ProgressWatch::start(
            &app,
            file_id,
            "decrypting",
            silentsilo_crypto::decrypt_temp_path(&dest),
            size,
        );
        let app2 = app.clone();
        let target = dest.clone();
        let written = run_blocking(move || {
            // The keys under a lock held for the copy; the decrypt of an
            // arbitrarily large file holds nothing, so the rest of the app
            // keeps answering while it runs.
            let snapshot = crate::state::snapshot_session(&app2.state::<AppState>(), silo_id)?;
            remove_opened(&target);
            let key = silentsilo_crypto::unwrap_content_key(&wrapped_key, &snapshot.kek).map_err(
                |_| {
                    crate::err::coded!(
                        "err.file_key_unreadable",
                        "This file's key could not be read, so it cannot be opened."
                    )
                    .to_string()
                },
            )?;
            let blob_path =
                silentsilo_vault::VaultPaths::new(snapshot.root.clone()).blob_path(blob_id);
            silentsilo_crypto::decrypt_file(&blob_path, &target, &key, blob_id, &recorded_hash)
                .map_err(|e| e.to_string())?;
            crate::state::discard_if_locked(&app2.state::<AppState>(), snapshot.id, &target)?;
            // Whoever can write to the silo chose these bytes: Windows warns
            // before running them, as it does for a download.
            silentsilo_shell::mark_from_elsewhere(&target);
            silentsilo_vault::seal_readonly(&target);
            let _ = touch_blob_access(&snapshot.root, blob_id);
            Ok(())
        })
        .await;
        watch.stop();
        written?;
        // Cancelled while it decrypted: the decrypt cannot be stopped half
        // way, so what it wrote goes now, and nothing opens.
        if cancelled() {
            remove_opened(&dest);
            return Err(OPEN_CANCELLED.into());
        }
        if let Some(copy) = copy_of(&dest, blob_id) {
            crate::state::lock_recovering(&state.opened_copies).insert(file_id, copy);
        }
    }

    open_progress(&app, file_id, "opening", size, size);
    app.opener()
        .open_path(dest.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| e.to_string())?;
    shred_when_released(&app, Some(file_id), dest);
    Ok(())
}

/// Shreds an opened copy as soon as the application that held it lets go,
/// rather than at the next lock. Only where "held" can be asked
/// (`silentsilo_vault::holders`, Windows): an application that reads the
/// file and closes it at once never holds it, and its copy waits for the
/// lock. Ends when the file is gone, whoever removed it.
fn shred_when_released(app: &AppHandle, file_id: Option<Uuid>, path: PathBuf) {
    if silentsilo_vault::holders(&path).is_none() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut seen_held = false;
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            if !path.exists() {
                return;
            }
            match silentsilo_vault::holders(&path) {
                Some(apps) if !apps.is_empty() => seen_held = true,
                Some(_) if seen_held => break,
                _ => {}
            }
        }
        if let Some(id) = file_id {
            let state = app.state::<AppState>();
            let mut copies = crate::state::lock_recovering(&state.opened_copies);
            if copies.get(&id).is_some_and(|copy| copy.path == path) {
                copies.remove(&id);
            }
        }
        let _ = tauri::async_runtime::spawn_blocking(move || remove_opened(&path)).await;
    });
}

/// What a cancelled opening answers with; the window shows nothing for it.
const OPEN_CANCELLED: &str = "Cancelled.";

/// Stops a file being made ready to open: a download is given up at once, a
/// decrypt is thrown away when it ends.
#[tauri::command(async)]
pub fn vault_open_cancel(app: AppHandle, file_id: String) {
    if let Ok(id) = Uuid::parse_str(&file_id) {
        crate::state::lock_recovering(&app.state::<AppState>().open_cancelled).insert(id);
    }
}

#[derive(Clone, serde::Serialize)]
struct OpenProgress {
    file_id: String,
    phase: &'static str,
    done: u64,
    total: u64,
}

fn open_progress(app: &AppHandle, file_id: Uuid, phase: &'static str, done: u64, total: u64) {
    let _ = app.emit(
        "open-progress",
        OpenProgress {
            file_id: file_id.to_string(),
            phase,
            done,
            total,
        },
    );
}

/// Reports a step by the size of the file it is writing, a few times a
/// second, until stopped. A download and a decrypt both write to a `.part`
/// beside their result, so neither needs to report on its own.
struct ProgressWatch(std::sync::Arc<std::sync::atomic::AtomicBool>);

impl ProgressWatch {
    fn start(
        app: &AppHandle,
        file_id: Uuid,
        phase: &'static str,
        path: PathBuf,
        total: u64,
    ) -> Self {
        Self::start_from(app, file_id, phase, path, 0, total)
    }

    /// `base` bytes done before this file, for a step over several.
    fn start_from(
        app: &AppHandle,
        file_id: Uuid,
        phase: &'static str,
        path: PathBuf,
        base: u64,
        total: u64,
    ) -> Self {
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let watching = stop.clone();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            while !watching.load(Ordering::Relaxed) {
                let done = base + std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                open_progress(&app, file_id, phase, done.min(total), total);
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
        });
        Self(stop)
    }

    fn stop(&self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

/// `path.part`, where `encrypt_stream` writes a blob before it renames.
fn part_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".part");
    PathBuf::from(name)
}

/// The copy at `path` as it is now, to compare with how it was left.
fn copy_of(path: &Path, blob: Uuid) -> Option<crate::state::OpenedCopy> {
    let meta = std::fs::metadata(path).ok()?;
    Some(crate::state::OpenedCopy {
        path: path.to_path_buf(),
        blob,
        len: meta.len(),
        modified: meta.modified().ok(),
    })
}

/// Shreds a decrypted copy: overwritten, then deleted, read-only or not
/// (`silentsilo_vault::shred_file`). A copy another application still holds
/// stays, for the lock or the next start.
fn remove_opened(path: &Path) {
    let _ = silentsilo_vault::shred_file(path);
}

/// Every password entry, as a JSON array.
///
/// Entries live as rows in the encrypted index rather than as a file in the
/// tree. Nothing decrypted touches the disk on this path: the rows come
/// straight out of the open database.
///
/// An entry marked "ask again before revealing" comes without its secrets
/// (see [`withheld`]) unless a key check let it through a moment ago
/// (`fido_reverify`). The check is made here, so a script in the window
/// cannot skip it. A silo with no key keeps its entries whole: it has
/// nothing to ask.
#[tauri::command(async)]
pub fn vault_read_passwords(app: AppHandle, state: State<AppState>) -> Result<String, String> {
    let entries = {
        let session_guard = state.focused_session()?;
        let session = session_guard
            .as_ref()
            .ok_or_else(|| CoreError::VaultLocked.to_string())?;
        Vfs::new(session)
            .list_passwords()
            .map_err(|e| e.to_string())?
    };
    let entries: Vec<String> = if presence_check_enrolled(&app) {
        let revealed: HashSet<Uuid> = crate::state::lock_recovering(&state.revealed)
            .iter()
            .filter(|(_, at)| at.elapsed() < REVEAL_FOR)
            .map(|(id, _)| *id)
            .collect();
        entries
            .into_iter()
            .map(|mut row| {
                if row_id(&row).is_some_and(|id| revealed.contains(&id)) {
                    return row;
                }
                match withheld(&row) {
                    Some(shown) => {
                        zeroize::Zeroize::zeroize(&mut row);
                        shown
                    }
                    None => row,
                }
            })
            .collect()
    } else {
        entries
    };

    // Each row is already JSON, so the array is assembled rather than
    // re-serialised through a struct this layer would have to know.
    Ok(format!("[{}]", entries.join(",")))
}

/// What a save was, for the activity log. The window knows: whether the
/// entry existed, and whether this save restores or clears its history.
#[derive(serde::Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum EntryChange {
    Created,
    Edited,
    Restored,
    HistoryCleared,
    /// One of many in an import, logged once for the whole import.
    Imported,
    /// Starred, unstarred or moved to another category: what it says did
    /// not change, so nothing is logged.
    Arranged,
}

impl EntryChange {
    fn code(self) -> Option<u16> {
        use crate::audit::codes;
        match self {
            EntryChange::Created => Some(codes::ENTRY_CREATED),
            EntryChange::Edited => Some(codes::ENTRY_EDITED),
            EntryChange::Restored => Some(codes::ENTRY_RESTORED),
            EntryChange::HistoryCleared => Some(codes::HISTORY_CLEARED),
            EntryChange::Imported | EntryChange::Arranged => None,
        }
    }
}

/// The name an entry is shown under, for the log.
fn entry_label(parsed: &serde_json::Value) -> String {
    parsed
        .get("service")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string()
}

/// Creates or replaces one entry, keyed by the id the panel generated.
#[tauri::command(async)]
pub fn vault_upsert_password(
    app: AppHandle,
    id: String,
    json: String,
    change: Option<EntryChange>,
    state: State<AppState>,
) -> Result<(), String> {
    let id = Uuid::parse_str(&id).map_err(|e| format!("That entry id is not valid: {e}"))?;

    // Parsed to reject anything that would not survive a round trip, and to
    // make sure the id in the record matches the one being written. A row
    // whose body disagrees with its key is the kind of thing that only
    // surfaces on another device, months later.
    let parsed: serde_json::Value =
        serde_json::from_str(&json).map_err(|e| format!("The entry could not be read: {e}"))?;
    match parsed.get("id").and_then(|v| v.as_str()) {
        Some(inner) if inner == id.to_string() => {}
        Some(_) => return Err("The entry id does not match the entry.".into()),
        None => return Err("The entry has no id.".into()),
    }
    // Saved whole, it would replace the secrets with the blanks it carries.
    if parsed.get("withheld").is_some() {
        return Err(WITHHELD_SAVE.into());
    }
    // A protected entry is replaced only within its key check, as it is
    // deleted: the window's word that it was checked is not enough.
    if held_back(&app, &state, id)? {
        return Err(SAVE_NEEDS_KEY.into());
    }

    // The category list is a row of its own, not an entry anyone edited.
    let is_entry = !parsed
        .get("type")
        .and_then(|v| v.as_str())
        .is_some_and(|t| t.starts_with("meta:"));
    if let Some(code) = change.unwrap_or(EntryChange::Edited).code()
        && is_entry
    {
        crate::audit::record(
            &app,
            crate::audit::event(code).on(id.to_string(), entry_label(&parsed)),
        )?;
    }

    let session_guard = state.focused_session()?;
    let session = session_guard
        .as_ref()
        .ok_or_else(|| CoreError::VaultLocked.to_string())?;
    Vfs::new(session)
        .upsert_password(id, &json)
        .map_err(|e| e.to_string())
}

const WITHHELD_SAVE: &str = crate::err::coded!(
    "err.entry_withheld",
    "Show this entry first, then save it again."
);

/// The window asks for the key on this answer and saves again.
const SAVE_NEEDS_KEY: &str = crate::err::coded!(
    "err.entry_save_needs_key",
    "Confirm with your key first, then save it again."
);

/// Where an entry is filed and whether it is starred, changed on the entry
/// as it is stored now. A move or a star sent the window's whole copy back,
/// which undid a change another device made since the list was read, and a
/// protected entry the window holds without its secrets cannot be sent whole.
#[tauri::command(async)]
pub fn vault_arrange_password(
    id: String,
    category: Option<String>,
    favorite: Option<bool>,
    state: State<AppState>,
) -> Result<(), String> {
    let id = Uuid::parse_str(&id).map_err(|e| format!("That entry id is not valid: {e}"))?;
    with_vfs(&state, |_, vfs| {
        let rows = vfs.list_passwords()?;
        let Some(mut row) = rows.into_iter().find(|row| row_id(row) == Some(id)) else {
            return Err(CoreError::NotFound(id.to_string()));
        };
        let arranged = arranged(&row, category.as_deref(), favorite);
        zeroize::Zeroize::zeroize(&mut row);
        let Some(mut arranged) = arranged else {
            return Ok(());
        };
        let saved = vfs.upsert_password(id, &arranged);
        zeroize::Zeroize::zeroize(&mut arranged);
        saved
    })
}

/// `row` with its category or star changed, or `None` when neither changes.
fn arranged(row: &str, category: Option<&str>, favorite: Option<bool>) -> Option<String> {
    let mut value: serde_json::Value = serde_json::from_str(row).ok()?;
    let fields = value.as_object_mut()?;
    let mut changed = false;
    if let Some(category) = category
        && fields.get("category").and_then(serde_json::Value::as_str) != Some(category)
    {
        fields.insert("category".into(), category.into());
        changed = true;
    }
    if let Some(favorite) = favorite {
        let now = fields.get("favorite").and_then(serde_json::Value::as_bool) == Some(true);
        if now != favorite {
            // Absent means no, as every entry written before stars said.
            if favorite {
                fields.insert("favorite".into(), true.into());
            } else {
                fields.remove("favorite");
            }
            changed = true;
        }
    }
    let out = changed.then(|| value.to_string());
    wipe_json(&mut value);
    out
}

/// Overwrites every string in `value`: an entry in clear.
fn wipe_json(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::String(s) => zeroize::Zeroize::zeroize(s),
        serde_json::Value::Array(items) => items.iter_mut().for_each(wipe_json),
        serde_json::Value::Object(fields) => fields.values_mut().for_each(wipe_json),
        _ => {}
    }
}

/// Copies a secret to the clipboard, kept out of Windows Clipboard History
/// and cloud sync, and cleared shortly afterwards. The webview's own
/// clipboard API is the wrong tool: what it writes is retained by
/// Clipboard History, which persists to disk, and by Cloud Clipboard,
/// which syncs it to the user's other machines.
///
/// On the blocking pool because taking the clipboard means waiting for
/// whoever holds it, which `silentsilo-shell` does by sleeping between
/// retries for up to a fifth of a second.
///
/// `audit` says what the secret was, for the silo's activity log; it is
/// written before the clipboard holds anything. The recovery code on its
/// way to paper is the one copy without it.
#[tauri::command]
pub async fn copy_secret_to_clipboard(
    app: AppHandle,
    text: String,
    audit: Option<crate::audit::CopiedSecret>,
) -> Result<(), String> {
    let text = zeroize::Zeroizing::new(text);
    let owner = crate::state::focused_id(&app.state::<AppState>()).ok();
    if let (Some(audit), Some(owner)) = (audit, owner) {
        let app = app.clone();
        run_blocking(move || crate::audit::record_in(&app, owner, audit.event())).await?;
    }
    // The timer below holds the copy's number; the secret itself is wiped
    // here, and the shell keeps the one copy a lock takes back.
    let copy = run_blocking(move || silentsilo_shell::set_secret_clipboard(&text)).await?;
    if let Ok(mut held) = CLIPBOARD_OWNER.lock() {
        *held = owner;
    }

    // Cleared only if it is still ours: by the time this fires the user has
    // often copied something else, and wiping that would be the app reaching
    // into something that stopped being its business.
    //
    // On the async runtime rather than an OS thread of its own. Every copy
    // arms one of these and each sleeps for the best part of a minute, so a
    // few minutes of ordinary use spawned dozens of threads whose whole job
    // was to wait.
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(
            silentsilo_shell::SECRET_CLIPBOARD_TTL_SECS,
        ))
        .await;
        if silentsilo_shell::clear_expired_secret(copy) {
            let _ = app.emit("clipboard-cleared", ());
        }
    });
    Ok(())
}

/// Copies text from the silo that is not a secret (a user name, an email,
/// a public key, the silo report) the way a secret goes, kept out of
/// Windows Clipboard History and cloud sync, but not cleared after: taking
/// back a user name would be theatre. Through the webview's clipboard API
/// these landed in the history on disk, for good.
#[tauri::command]
pub async fn copy_private_to_clipboard(text: String) -> Result<(), String> {
    run_blocking(move || silentsilo_shell::set_private_clipboard(&text)).await
}

/// The silo the secret on the clipboard came from, if one was focused.
static CLIPBOARD_OWNER: std::sync::Mutex<Option<Uuid>> = std::sync::Mutex::new(None);

/// Takes back a copied secret when a silo closes: a password copied a
/// moment before the lock would otherwise stay readable for the rest of
/// its forty-five seconds.
///
/// `closing` names the silos going away, `None` meaning all of them. A
/// secret another silo copied stays; one whose silo is not known goes.
pub(crate) fn take_back_clipboard(app: &AppHandle, closing: Option<&[Uuid]>) {
    let owner = CLIPBOARD_OWNER.lock().map(|o| *o).unwrap_or(None);
    if !clipboard_goes(owner, closing) {
        return;
    }
    if silentsilo_shell::clear_secret_clipboard_now() {
        let _ = app.emit("clipboard-cleared", ());
    }
}

fn clipboard_goes(owner: Option<Uuid>, closing: Option<&[Uuid]>) -> bool {
    match (owner, closing) {
        (_, None) => true,
        // Nothing is closing, so nothing is taken back.
        (_, Some([])) => false,
        (None, Some(_)) => true,
        (Some(owner), Some(closing)) => closing.contains(&owner),
    }
}

/// Removes one entry. It waits in the password trash for 30 days
/// ([`vault_password_trash`]). `label` is the name it had, for the activity
/// log. A protected entry goes only after a key check let it through
/// ([`fido_reverify`]), checked here and not only in the window.
#[tauri::command(async)]
pub fn vault_delete_password(
    app: AppHandle,
    id: String,
    label: Option<String>,
    state: State<AppState>,
) -> Result<(), String> {
    let id = Uuid::parse_str(&id).map_err(|e| format!("That entry id is not valid: {e}"))?;
    if held_back(&app, &state, id)? {
        return Err(crate::err::coded!(
            "err.entry_needs_key",
            "Confirm with your key first, then delete it again."
        )
        .into());
    }
    crate::audit::record(
        &app,
        crate::audit::event(crate::audit::codes::ENTRY_DELETED)
            .on(id.to_string(), label.unwrap_or_default()),
    )?;
    let session_guard = state.focused_session()?;
    let session = session_guard
        .as_ref()
        .ok_or_else(|| CoreError::VaultLocked.to_string())?;
    Vfs::new(session)
        .delete_password(id)
        .map_err(|e| e.to_string())
}

/// The password trash, newest delete first: for each entry only what the
/// list shows (name, username, kind, site) and when it was deleted. The
/// secrets stay in the silo; a restore puts the entry back whole.
#[tauri::command(async)]
pub fn vault_password_trash(state: State<AppState>) -> Result<Vec<TrashedEntry>, String> {
    let trash = with_vfs(&state, |_, vfs| vfs.list_password_trash())?;
    Ok(trash
        .into_iter()
        .filter_map(|mut item| {
            let parsed: Option<serde_json::Value> = serde_json::from_str(&item.data).ok();
            zeroize::Zeroize::zeroize(&mut item.data);
            let parsed = parsed?;
            let field = |name: &str| {
                parsed
                    .get(name)
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string()
            };
            let kind = field("type");
            // The category list is stored as a row; it is no one's entry.
            if kind.starts_with("meta:") {
                return None;
            }
            Some(TrashedEntry {
                id: item.id.to_string(),
                deleted_at: item.deleted_at,
                service: field("service"),
                username: field("username"),
                url: field("url"),
                kind,
            })
        })
        .collect())
}

#[derive(serde::Serialize)]
pub struct TrashedEntry {
    id: String,
    deleted_at: i64,
    service: String,
    username: String,
    url: String,
    kind: String,
}

/// Puts an entry from the password trash back, as it was when deleted.
#[tauri::command(async)]
pub fn vault_restore_password(
    app: AppHandle,
    id: String,
    label: Option<String>,
    state: State<AppState>,
) -> Result<(), String> {
    let id = Uuid::parse_str(&id).map_err(|e| format!("That entry id is not valid: {e}"))?;
    crate::audit::record(
        &app,
        crate::audit::event(crate::audit::codes::ENTRY_UNDELETED)
            .on(id.to_string(), label.unwrap_or_default()),
    )?;
    with_vfs(&state, |_, vfs| vfs.restore_password(id)).map_err(|e| {
        if e.contains("no longer in the trash") {
            NOT_IN_TRASH.to_string()
        } else {
            e
        }
    })
}

const NOT_IN_TRASH: &str = crate::err::coded!(
    "err.entry_not_in_trash",
    "This entry is no longer in Recently deleted."
);

/// Proves the user is still at the keyboard, without touching the open
/// session. The touch only counts if the key it produces actually unwraps
/// this silo's DEK; a bare presence check would accept any FIDO key in the
/// drawer. Used by entries marked "ask again before revealing". `purpose`
/// picks the prompt's wording from a fixed list, never free text.
///
/// `entries` are the protected entries the touch is for. They are let
/// through for [`REVEAL_FOR`] and come back whole, as JSON: the list the
/// window reads holds them without their secrets. "export" asks for the
/// export that follows, which takes the confirmation when it writes.
#[tauri::command]
pub async fn fido_reverify(
    app: AppHandle,
    purpose: Option<String>,
    entries: Option<Vec<String>>,
) -> Result<Vec<String>, String> {
    let why = match purpose.as_deref() {
        Some("export") => {
            confirm_export(&app).await?;
            return Ok(Vec::new());
        }
        Some("change") => Presence::ChangeEntries,
        _ => Presence::ShowEntry,
    };
    let ids = entries
        .unwrap_or_default()
        .iter()
        .map(|id| Uuid::parse_str(id).map_err(|e| e.to_string()))
        .collect::<Result<Vec<_>, _>>()?;
    let silo = crate::state::focused_id(&app.state::<AppState>())?;
    verify_presence(&app, why).await?;
    let state = app.state::<AppState>();
    // The touch was for the silo on screen when it was asked.
    if crate::state::focused_id(&state)? != silo {
        return Err(crate::err::coded!(
            "err.focus_changed",
            "The silo on screen changed while this one was opening. Open it again."
        )
        .into());
    }
    let now = std::time::Instant::now();
    {
        let mut revealed = crate::state::lock_recovering(&state.revealed);
        for id in &ids {
            revealed.insert(*id, now);
        }
    }
    let wanted: HashSet<Uuid> = ids.into_iter().collect();
    run_blocking(move || stored_entries(&app, &wanted)).await
}

/// The stored JSON of the entries `wanted` names, whole.
pub(crate) fn stored_entries(
    app: &AppHandle,
    wanted: &HashSet<Uuid>,
) -> Result<Vec<String>, String> {
    let rows = with_vfs(&app.state::<AppState>(), |_, vfs| vfs.list_passwords())?;
    Ok(rows
        .into_iter()
        .filter(|row| row_id(row).is_some_and(|id| wanted.contains(&id)))
        .collect())
}

/// How long a key check lets a protected entry through: as long as the
/// window lets one touch cover copying its username, password and code.
pub(crate) const REVEAL_FOR: std::time::Duration = std::time::Duration::from_secs(180);
/// How long a confirmed export waits for its file to be chosen and written.
const EXPORT_FOR: std::time::Duration = std::time::Duration::from_secs(300);

/// What a protected entry shows before a key check: who and where, never
/// what. Anything else, a field a newer version added included, stays out.
const SHOWN_WHEN_WITHHELD: &[&str] = &[
    "id",
    "service",
    "username",
    "url",
    "category",
    "created_at",
    "updated_at",
    "type",
    "favorite",
    "require_reauth",
    "card_holder",
    "card_brand",
    "card_exp_month",
    "card_exp_year",
    "id_full_name",
    "id_company",
    "id_email",
    "id_phone",
    "id_address",
    "id_city",
    "id_state",
    "id_zip",
    "id_country",
    "ssh_public_key",
    "ssh_fingerprint",
    "ssh_agent",
];

/// Whether entry `id` is protected and no key check let it through lately.
/// A silo with no key holds nothing back.
fn held_back(app: &AppHandle, state: &State<AppState>, id: Uuid) -> Result<bool, String> {
    if !presence_check_enrolled(app) {
        return Ok(false);
    }
    let let_through = crate::state::lock_recovering(&state.revealed)
        .get(&id)
        .is_some_and(|at| at.elapsed() < REVEAL_FOR);
    if let_through {
        return Ok(false);
    }
    // This entry alone: an import checks each of its entries, and opening
    // every other one each time made that quadratic.
    let row = with_vfs(state, |_, vfs| vfs.get_password(id))?;
    Ok(row
        .map(zeroize::Zeroizing::new)
        .is_some_and(|row| requires_reauth(&row)))
}

/// Whether an entry is marked "ask again before revealing". Anything but a
/// plain `true` is not.
fn requires_reauth(row: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(row)
        .ok()
        .and_then(|v| v.get("require_reauth").and_then(serde_json::Value::as_bool))
        == Some(true)
}

/// The id an entry's JSON names.
fn row_id(row: &str) -> Option<Uuid> {
    let value: serde_json::Value = serde_json::from_str(row).ok()?;
    Uuid::parse_str(value.get("id")?.as_str()?).ok()
}

/// A protected entry without its secrets, marked `withheld`, or `None` for
/// an entry that is not protected.
fn withheld(row: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(row).ok()?;
    if value
        .get("require_reauth")
        .and_then(serde_json::Value::as_bool)
        != Some(true)
    {
        return None;
    }
    let fields = value.as_object()?;
    let mut kept = serde_json::Map::new();
    for key in SHOWN_WHEN_WITHHELD {
        if let Some(v) = fields.get(*key) {
            kept.insert((*key).to_string(), v.clone());
        }
    }
    // Every reader expects these two as strings.
    kept.insert("password".into(), "".into());
    kept.insert("notes".into(), "".into());
    kept.insert("withheld".into(), true.into());
    Some(serde_json::Value::Object(kept).to_string())
}

/// Asks for a key before a change that gives or takes lasting access: a
/// recovery code made or turned off, a key added or removed, a new backup
/// copy, an export. A silo with no key has nothing to ask. Nor does one the
/// recovery code opened in this session: that is the way in when the keys
/// are lost, and the code was just typed.
///
/// `Ok(true)` when a key was asked.
pub(crate) async fn confirm_lasting_change(
    app: &AppHandle,
    purpose: Presence,
) -> Result<bool, String> {
    let state = app.state::<AppState>();
    let silo = crate::state::focused_id(&state)?;
    let root = vault_dir(app)?;
    // Core's matrix: a key where this computer has one, the password typed
    // again where it has only that, nothing in a session the recovery code
    // opened or on a silo with neither yet.
    // A silo being made asks for its first password, then for its code and
    // its first copy: the password typed a moment ago counts for those, and
    // for nothing after. An unlock or a confirmation starts no such window,
    // so a session left open does not stop asking. A key is asked every
    // time, as before.
    let means = crate::commands::password::device_means(&root);
    let just_made = crate::state::lock_recovering(&state.first_password_at)
        .get(&silo)
        .copied();
    if !means.usable_key
        && means.password
        && silentsilo_app::within_grace(
            just_made,
            std::time::Instant::now(),
            crate::commands::password::PASSWORD_GRACE,
        )
    {
        return Ok(false);
    }
    let needed = state.confirmation_needed(
        silo,
        silentsilo_app::Action::KeyChange,
        means,
        std::time::Duration::ZERO,
    );
    if needed == silentsilo_app::Confirmation::None {
        return Ok(false);
    }
    verify_presence(app, purpose).await?;
    // The touch was for the silo on screen when it was asked. Every caller
    // reads the focused silo after this, and a switch during the touch let
    // one silo's key confirm a change to another.
    if crate::state::focused_id(&app.state::<AppState>())? != silo {
        return Err(FOCUS_CHANGED.into());
    }
    Ok(true)
}

pub(crate) const FOCUS_CHANGED: &str = crate::err::coded!(
    "err.switched_during_check",
    "You switched silos while the key was asked. Nothing changed; try again."
);

/// Confirms an export, for the export command that follows.
async fn confirm_export(app: &AppHandle) -> Result<(), String> {
    crate::state::unlocked_silo(app)?;
    confirm_lasting_change(app, Presence::ExportLogins).await?;
    *crate::state::lock_recovering(&app.state::<AppState>().export_confirmed) =
        Some(std::time::Instant::now());
    Ok(())
}

/// Whether an export was confirmed a moment ago, without using it up.
fn export_confirmed(app: &AppHandle) -> bool {
    crate::state::lock_recovering(&app.state::<AppState>().export_confirmed)
        .is_some_and(|at| at.elapsed() < EXPORT_FOR)
}

/// Takes the confirmation an export needs: the one asked for before the
/// file was chosen, or a key check now. Each export asks once.
pub(crate) async fn take_export_confirmation(app: &AppHandle) -> Result<(), String> {
    let confirmed = crate::state::lock_recovering(&app.state::<AppState>().export_confirmed)
        .take()
        .is_some_and(|at| at.elapsed() < EXPORT_FOR);
    if confirmed {
        return Ok(());
    }
    confirm_lasting_change(app, Presence::ExportLogins)
        .await
        .map(|_| ())
}

/// The entries an export writes, whole, once the export was confirmed.
/// `ids` names them; the confirmation stays for the write.
#[tauri::command]
pub async fn passwords_for_export(app: AppHandle, ids: Vec<String>) -> Result<String, String> {
    // Only on the way to a file just chosen: a confirmation left by a
    // cancelled dialog does not hand the entries to the window.
    if !export_confirmed(&app) || !app.state::<AppState>().chosen_paths.any() {
        confirm_export(&app).await?;
    }
    let wanted: HashSet<Uuid> = ids
        .iter()
        .map(|id| Uuid::parse_str(id).map_err(|e| e.to_string()))
        .collect::<Result<_, _>>()?;
    run_blocking(move || {
        let rows = stored_entries(&app, &wanted)?;
        Ok(format!("[{}]", rows.join(",")))
    })
    .await
}

/// Whether the focused silo has something [`verify_presence`] can ask for:
/// a security key, Windows Hello, or the unlock password.
pub(crate) fn presence_check_enrolled(app: &AppHandle) -> bool {
    vault_dir(app).is_ok_and(|root| has_way_in(&root))
}

/// A key or an unlock password, which is what the window asks for before
/// it shows a silo at all.
fn has_way_in(root: &Path) -> bool {
    is_fido_enrolled(root) || silentsilo_app::flows::has_password(root)
}

/// Refuses an export from a silo with neither a key nor an unlock password.
/// The window never offers one there (it shows the enrolment screen), and
/// such a silo asks for nothing first: a script in the window could make a
/// new silo, with the app locked, and write what it liked where it liked.
pub(crate) fn require_way_in(app: &AppHandle) -> Result<(), String> {
    if presence_check_enrolled(app) {
        return Ok(());
    }
    Err(crate::err::coded!(
        "err.export_needs_way_in",
        "Add a key or an unlock password to this silo before saving anything out of it."
    )
    .into())
}

/// The ceremony behind `fido_reverify`, shared with the browser fill so both
/// ask the same thing before a secret leaves the app. `purpose` completes
/// "Confirm with Windows Hello to …".
pub(crate) async fn verify_presence(app: &AppHandle, purpose: Presence) -> Result<(), String> {
    let root = vault_dir(app)?;
    // No key proven here, a password: that is what is asked, in a dialog
    // of the window's. Not in a session the recovery code opened: that is
    // how someone who forgot the password gets in, and core's matrix asks
    // nothing more of it. A secret handed to another program still needs
    // it, or a program clicking Fill would get one with no one there.
    if crate::commands::password::confirms_with_password(&root) {
        let state = app.state::<AppState>();
        let silo = crate::state::focused_id(&state)?;
        if state.unlocked(silo) == silentsilo_app::Unlocked::RecoveryCode
            && !purpose.hands_out_a_secret()
        {
            return Ok(());
        }
        return crate::commands::password::ask_password(app, &purpose).await;
    }
    let creds = crate::state::silo_credentials(app)?;
    let current = session_dek(app)?;

    if !is_fido_enrolled(&root) {
        return Err(
            crate::err::coded!("err.no_key_enrolled", "No key is enrolled on this silo.").into(),
        );
    }

    let keys = silentsilo_vault::load_fido_keys(&root).map_err(|e| e.to_string())?;
    let cred_ids = keys.credential_ids_bytes().map_err(|e| e.to_string())?;
    let vault_id = creds.vault_id.to_string();

    let wanted = crate::commands::fido::preferred_authenticator(&keys);
    emit_fido_progress(
        app,
        purpose.prompt(
            matches!(wanted, Some(silentsilo_fido::Authenticator::ThisDevice)),
            wanted.is_none(),
        ),
    );
    let check = envelope_check(&keys.keys);
    let unlock = run_fido(app, move || {
        silentsilo_fido::derive_unlock_material_opening(&cred_ids, &vault_id, wanted, Some(&check))
    })
    .await?;

    let stored = keys
        .find_by_credential_id(&unlock.credential_id)
        .or_else(|| keys.primary())
        .ok_or_else(|| {
            crate::err::coded!(
                "err.key_not_enrolled",
                "That key is not enrolled on this silo."
            )
            .to_string()
        })?;

    // The envelope must open to the open silo's key. One planted in storage
    // opens under the planter's own key to something else.
    if let Some((secret, _)) = secret_that_opens(&unlock, &stored.wrapped_dek) {
        let opened = silentsilo_vault::unwrap_dek_hex(&stored.wrapped_dek, &secret)
            .map_err(|e| e.to_string())?;
        if opened.as_bytes() == current.as_bytes() {
            return Ok(());
        }
        return Err(crate::err::coded!(
            "err.key_cannot_verify",
            "That key answered, but what it gave back does not open this silo. Use another of its keys."
        )
        .to_string());
    }
    // A key added before its PIN, on Windows: said, as at unlock.
    opening_wrap_key(&unlock, &stored.wrapped_dek, Some(stored))?;
    Err(crate::err::coded!(
        "err.key_cannot_verify",
        "That key answered, but what it gave back does not open this silo. Use another of its keys."
    )
    .to_string())
}

/// The open silo's key, which an envelope a key opens must match.
pub(crate) fn session_dek(app: &AppHandle) -> Result<silentsilo_crypto::MasterDek, String> {
    let silo = crate::state::active_silo(app)?;
    let state = app.state::<AppState>();
    let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
    sessions
        .get(&silo.id)
        .map(|session| session.dek.clone())
        .ok_or_else(|| CoreError::VaultLocked.to_string())
}

#[derive(serde::Serialize)]
pub struct SshKeypair {
    private_key: String,
    public_key: String,
    fingerprint: String,
}

/// Generates an ed25519 keypair in OpenSSH format for an SSH-key entry. In
/// Rust because WebCrypto has no OpenSSH serialisation and the ssh-key
/// crate is already in the tree. Ed25519 only.
#[tauri::command(async)]
pub fn ssh_generate_keypair() -> Result<SshKeypair, String> {
    use ssh_key::private::{Ed25519Keypair, KeypairData};
    use ssh_key::{HashAlg, LineEnding, PrivateKey};

    // Seeded from the app's own RNG rather than ssh-key's generic
    // constructor, whose rand_core bound tracks a different release train
    // than the rand already in this tree.
    let seed: [u8; 32] = rand::random();
    let key = PrivateKey::new(KeypairData::Ed25519(Ed25519Keypair::from_seed(&seed)), "")
        .map_err(|e| e.to_string())?;
    Ok(SshKeypair {
        private_key: key
            .to_openssh(LineEnding::LF)
            .map_err(|e| e.to_string())?
            .to_string(),
        public_key: key.public_key().to_openssh().map_err(|e| e.to_string())?,
        fingerprint: key.public_key().fingerprint(HashAlg::Sha256).to_string(),
    })
}

/// One file kept with a password entry, as the panel stores it inside the
/// entry's JSON. The blob is real; the file row is deliberately absent.
#[derive(serde::Serialize)]
pub struct PasswordAttachment {
    blob_id: String,
    name: String,
    size_bytes: i64,
    /// This attachment's content key, wrapped under the vault DEK.
    ///
    /// Kept in the entry rather than in a table because an attachment has no
    /// row anywhere: the sealed entry is its only reference. The entry is
    /// sealed under the vault key before it is stored, so this is never at
    /// rest in the clear.
    blob_key: String,
}

impl PasswordAttachment {
    pub(crate) fn blob_id(&self) -> &str {
        &self.blob_id
    }
}

/// Encrypts a picked file into the blob store for a password entry:
/// everything an import does except the index row, so the attachment
/// appears exactly where the password does and nowhere else. The cache
/// bookkeeping is what gets the blob uploaded by the next sync pass.
#[tauri::command]
pub async fn password_attach_file(
    app: AppHandle,
    path: String,
) -> Result<PasswordAttachment, String> {
    let source = PathBuf::from(&path);
    if !source.is_file() {
        return Err(crate::err::coded!("err.not_a_file", "Not a file.").into());
    }

    // The keys under a lock held for the copy; the encryption of an
    // arbitrarily large attachment holds nothing at all. Nothing lands in
    // the database here: the attachment lives in the entry's own JSON, so
    // there is no commit half.
    run_blocking(move || {
        let snapshot = crate::state::snapshot_focused_session(&app.state::<AppState>())?;

        let name = source
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| {
                crate::err::coded!("err.file_name_unreadable", "That file name cannot be read.")
                    .to_string()
            })?
            .to_string();

        let blob_id = Uuid::new_v4();
        let content_key = silentsilo_crypto::generate_content_key();
        let blob_key = silentsilo_crypto::wrap_content_key(&content_key, &snapshot.kek)
            .map_err(|e| e.to_string())?;
        let blob_path = silentsilo_vault::VaultPaths::new(snapshot.root.clone()).blob_path(blob_id);
        let result = encrypt_file(&source, &blob_path, &content_key, Uuid::now_v7(), blob_id)
            .map_err(|e| e.to_string())?;
        let _ = silentsilo_vault::record_blob_present(
            &snapshot.root,
            blob_id,
            result.size_bytes as i64,
            false,
        );

        Ok(PasswordAttachment {
            blob_id: blob_id.to_string(),
            name,
            size_bytes: result.plain_bytes as i64,
            blob_key,
        })
    })
    .await
}

/// An attachment made from bytes already in memory, as an import has them:
/// encrypted straight into the silo, never written in clear.
pub(crate) fn encrypt_attachment_bytes(
    snapshot: &crate::state::SessionSnapshot,
    name: &str,
    bytes: &[u8],
) -> Result<PasswordAttachment, String> {
    let blob_id = Uuid::new_v4();
    let content_key = silentsilo_crypto::generate_content_key();
    let blob_key = silentsilo_crypto::wrap_content_key(&content_key, &snapshot.kek)
        .map_err(|e| e.to_string())?;
    let blob_path = silentsilo_vault::VaultPaths::new(snapshot.root.clone()).blob_path(blob_id);
    let result = silentsilo_crypto::encrypt_stream(
        &mut std::io::Cursor::new(bytes),
        &blob_path,
        &content_key,
        Uuid::now_v7(),
        blob_id,
    )
    .map_err(|e| e.to_string())?;
    let _ = silentsilo_vault::record_blob_present(
        &snapshot.root,
        blob_id,
        result.size_bytes as i64,
        false,
    );
    Ok(PasswordAttachment {
        blob_id: blob_id.to_string(),
        name: name.to_string(),
        size_bytes: result.plain_bytes as i64,
        blob_key,
    })
}

/// Whether an attachment decrypted to the length its entry recorded. A blob
/// cut down to its header has no chunk tag to fail, so it decrypts to
/// nothing: the entry, sealed under the silo's key, is what says how much
/// there was. Every release has recorded it; an entry without it is not
/// checked.
pub(crate) fn attachment_whole(decrypted: u64, recorded: Option<i64>) -> Result<(), String> {
    match recorded {
        Some(size) if u64::try_from(size).ok() != Some(decrypted) => Err(crate::err::coded!(
            "err.attachment_incomplete",
            "An attached file is not what was attached: it may have been damaged in storage."
        )
        .into()),
        _ => Ok(()),
    }
}

/// An attachment's content, for an export that writes it into another file.
/// Decrypted in memory, never on disk. `attachment` is as the entry holds it.
pub(crate) fn decrypt_attachment_bytes(
    snapshot: &crate::state::SessionSnapshot,
    attachment: &serde_json::Value,
) -> Result<zeroize::Zeroizing<Vec<u8>>, String> {
    let field = |key: &str| attachment.get(key).and_then(|v| v.as_str()).unwrap_or("");
    let (blob_id, blob_key) = (field("blob_id"), field("blob_key"));
    let blob_id = Uuid::parse_str(blob_id).map_err(|e| e.to_string())?;
    let key = silentsilo_crypto::unwrap_content_key(blob_key, &snapshot.kek).map_err(|_| {
        crate::err::coded!(
            "err.attachment_key_unreadable",
            "An attached file's key could not be read."
        )
        .to_string()
    })?;
    // In memory: a lock wiping the scratch folder must not reach it halfway.
    let blob_path = silentsilo_vault::VaultPaths::new(snapshot.root.clone()).blob_path(blob_id);
    let bytes = silentsilo_crypto::decrypt_blob_to_vec(&blob_path, &key, blob_id)
        .map_err(|e| e.to_string())?;
    attachment_whole(
        bytes.len() as u64,
        attachment.get("size_bytes").and_then(|v| v.as_i64()),
    )?;
    Ok(bytes)
}

/// Opens an attachment the way a vault file opens: decrypted into the
/// scratch directory, read-only, handed to the OS. Fetches the blob from
/// backup first when this device does not hold it.
#[tauri::command]
pub async fn password_open_attachment(
    app: AppHandle,
    blob_id: String,
    name: String,
    blob_key: String,
    entry_label: Option<String>,
    size_bytes: Option<i64>,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    let blob_id = Uuid::parse_str(&blob_id).map_err(|e| e.to_string())?;
    // Pinned before the download, as for a vault file.
    let silo_id = crate::state::focused_id(&app.state::<AppState>())?;
    ensure_blobs_local(&app, &[blob_id]).await?;

    let app2 = app.clone();
    let path = run_blocking(move || {
        // Same shape as opening a vault file: keys under a short lock, the
        // decrypt itself under none.
        let snapshot = crate::state::snapshot_session(&app2.state::<AppState>(), silo_id)?;

        let dir = open_scratch_dir(&snapshot.root);
        silentsilo_vault::create_private_dir(&dir).map_err(|e| e.to_string())?;
        silentsilo_vault::encrypt_scratch_dir(&dir);
        // A random name with the attachment's extension, as for a vault
        // file. The name comes out of entry JSON, which an import fills from
        // a file someone else made, so only a plain extension is carried and
        // the join goes through the same guard as every export.
        let dest = safe_join(
            &dir,
            &silentsilo_vault::opened_file_name(&silentsilo_vfs::sanitize_name(&name)),
        )?;
        crate::audit::record_in(
            &app2,
            snapshot.id,
            crate::audit::event(crate::audit::codes::FILE_OPENED)
                .on(blob_id.to_string(), &name)
                .with("entry", entry_label.unwrap_or_default()),
        )?;

        let key =
            silentsilo_crypto::unwrap_content_key(&blob_key, &snapshot.kek).map_err(|_| {
                crate::err::coded!(
                    "err.file_key_unreadable",
                    "This file's key could not be read, so it cannot be opened."
                )
                .to_string()
            })?;
        let blob_path = silentsilo_vault::VaultPaths::new(snapshot.root.clone()).blob_path(blob_id);
        decrypt_blob(&blob_path, &dest, &key, blob_id).map_err(|e| e.to_string())?;
        let decrypted = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
        if let Err(e) = attachment_whole(decrypted, size_bytes) {
            let _ = std::fs::remove_file(&dest);
            return Err(e);
        }
        crate::state::discard_if_locked(&app2.state::<AppState>(), snapshot.id, &dest)?;

        silentsilo_shell::mark_from_elsewhere(&dest);
        silentsilo_vault::seal_readonly(&dest);
        let _ = touch_blob_access(&snapshot.root, blob_id);
        Ok(dest)
    })
    .await?;

    app.opener()
        .open_path(path.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| e.to_string())?;
    shred_when_released(&app, None, path);
    Ok(())
}

/// Removes an attachment's local content. The backup copy is left to the
/// orphan sweep: it only deletes what no entry has referenced across two
/// passes, so an edit the user then cancels, or a concurrent edit from
/// another device, cannot lose an attachment that is still referenced.
#[tauri::command]
pub async fn password_delete_attachment(app: AppHandle, blob_id: String) -> Result<(), String> {
    let blob_id = Uuid::parse_str(&blob_id).map_err(|e| e.to_string())?;
    let root = crate::state::unlocked_silo(&app)?.path;
    silentsilo_vault::remove_blob_from_cache(&root, blob_id).map_err(|e| e.to_string())
}

/// Upper bound on a password CSV the importer will read. A real export from
/// any manager is far under this; the cap exists so a mistakenly-picked
/// multi-gigabyte file fails fast instead of being slurped into memory and
/// handed to the webview.
const MAX_IMPORT_CSV_BYTES: u64 = 32 * 1024 * 1024;

/// Reads a user-chosen CSV for the password importer.
///
/// Deliberately narrow rather than a general "read any file" command: it
/// only ever returns UTF-8 text, refuses anything but a regular file, and is
/// size-capped. Requires an unlocked vault so it can't be driven while the
/// app is locked.
#[tauri::command]
pub async fn passwords_read_import_csv(app: AppHandle, path: String) -> Result<String, String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let session_guard = state.focused_session()?;
        session_guard
            .as_ref()
            .ok_or_else(|| CoreError::VaultLocked.to_string())?;
        drop(session_guard);

        let path = PathBuf::from(path);
        let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
        if !meta.is_file() {
            return Err(crate::err::coded!("err.not_a_file", "Not a file.").into());
        }
        if meta.len() > MAX_IMPORT_CSV_BYTES {
            return Err(crate::err::coded!(
                "err.export_file_too_large",
                "That file is too large to be a password export."
            )
            .into());
        }

        std::fs::read_to_string(&path).map_err(|_| {
            "Could not read that file as text. Choose a CSV or a Bitwarden JSON export.".to_string()
        })
    })
    .await
}

/// Writes the plaintext password export to a user-chosen path.
///
/// The plaintext is the point, every other manager's importer expects an
/// unencrypted CSV, and a vault you can't leave is a trap. The UI warns
/// before calling this. The file is this user's alone (`write_owner_only`)
/// for the time between writing it and the user moving or deleting it.
/// Every export asks for the key, here or just before the file was chosen.
#[tauri::command]
pub async fn passwords_write_export_csv(
    app: AppHandle,
    path: String,
    contents: String,
    count: Option<u32>,
) -> Result<(), String> {
    let contents = zeroize::Zeroizing::new(contents);
    crate::state::unlocked_silo(&app)?;
    require_way_in(&app)?;
    let path = crate::chosen_path::take(&app, &path)?;
    take_export_confirmation(&app).await?;
    run_blocking(move || {
        let state = app.state::<AppState>();
        let session_guard = state.focused_session()?;
        session_guard
            .as_ref()
            .ok_or_else(|| CoreError::VaultLocked.to_string())?;
        drop(session_guard);
        let mut event =
            crate::audit::event(crate::audit::codes::PASSWORDS_EXPORTED).with("format", "csv");
        if let Some(count) = count {
            event = event.with("count", count);
        }
        crate::audit::record(&app, event)?;

        write_owner_only(&path, contents.as_bytes())
    })
    .await
}

/// What the explorer needs to label a file: which blobs are on this disk,
/// which have not reached the backup yet, and how much room they take. One
/// command rather than three, so they cannot disagree on screen.
#[derive(serde::Serialize)]
pub struct BlobStatus {
    local: Vec<String>,
    unsynced: Vec<String>,
    /// Content the silo has that this disk does not. Answered from the
    /// index and the blobs directory, never the network: the index already
    /// names every blob the silo holds.
    missing: Vec<String>,
    missing_bytes: i64,
    /// Content the silo lists that no backup holds either: asked for and
    /// not found. Kept out of `missing`, which a download could still fix.
    absent: Vec<String>,
    usage: silentsilo_vault::CacheUsage,
}

#[tauri::command]
pub async fn vault_blob_status(app: AppHandle) -> Result<BlobStatus, String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        // The database's half under a short lock; the blobs directory,
        // thousands of entries on a full-copy silo, and this command runs on
        // a 20-second timer, is walked with no lock held at all.
        let (root, sizes, attachments) = {
            let session_guard = state.focused_session()?;
            let session = session_guard
                .as_ref()
                .ok_or_else(|| CoreError::VaultLocked.to_string())?;
            (
                session.paths.root.clone(),
                Vfs::new(session)
                    .list_blob_sizes()
                    .map_err(|e| e.to_string())?,
                attachment_sizes(session),
            )
        };

        let local = list_local_blob_ids(&root);
        let absent_ids: HashSet<Uuid> = silentsilo_vault::list_absent_blob_ids(&root)
            .into_iter()
            .collect();
        let mut absent = Vec::new();
        let here: HashSet<Uuid> = local.iter().copied().collect();

        let mut missing = Vec::new();
        let mut missing_bytes = 0i64;
        // Every blob already counted, so an attachment sharing one is not
        // counted twice. A set: a Vec lookup per attachment was quadratic.
        let mut counted: HashSet<Uuid> = HashSet::new();
        for (blob_id, size) in sizes {
            if here.contains(&blob_id) || !counted.insert(blob_id) {
                continue;
            }
            if absent_ids.contains(&blob_id) {
                absent.push(blob_id.to_string());
            } else {
                missing.push(blob_id.to_string());
                missing_bytes += size;
            }
        }

        // Password attachments hold blobs the file tree never references, so
        // a recovery that only counted the tree would leave them behind.
        for (blob_id, size_bytes) in attachments {
            if here.contains(&blob_id) || !counted.insert(blob_id) {
                continue;
            }
            let id = blob_id.to_string();
            if absent_ids.contains(&blob_id) {
                absent.push(id);
            } else {
                missing.push(id);
                missing_bytes += size_bytes;
            }
        }

        Ok(BlobStatus {
            local: local.into_iter().map(|id| id.to_string()).collect(),
            unsynced: silentsilo_vault::list_unsynced_blob_ids(&root)
                .into_iter()
                .map(|id| id.to_string())
                .collect(),
            missing,
            missing_bytes,
            absent,
            usage: silentsilo_vault::cache_usage(&root),
        })
    })
    .await
}

/// Password attachments by silo, with a fingerprint of the sealed rows they
/// were read from.
type AttachmentCache = Option<(Uuid, u64, Vec<(Uuid, i64)>)>;
static ATTACHMENTS: std::sync::Mutex<AttachmentCache> = std::sync::Mutex::new(None);

/// Every attachment's blob and size, those of entries in the password trash
/// included. Finding them means opening every password entry, secrets
/// included, and the explorer asks every twenty seconds, so the answer is
/// kept until a sealed row changes. An entry leaving the trash after its 30
/// days changes no row, so its attachments drop out at the next change. Sealing uses
/// a fresh nonce, so any edit changes the ciphertext the fingerprint reads.
fn attachment_sizes(session: &VaultSession) -> Vec<(Uuid, i64)> {
    let fingerprint = sealed_passwords_fingerprint(session);
    if let (Some(fingerprint), Ok(cache)) = (fingerprint, ATTACHMENTS.lock())
        && let Some((silo, seen, sizes)) = cache.as_ref()
        && *silo == session.vault_id
        && *seen == fingerprint
    {
        return sizes.clone();
    }
    let sizes: Vec<(Uuid, i64)> = Vfs::new(session)
        .attachment_blobs()
        .unwrap_or_default()
        .into_iter()
        .map(|a| (a.blob_id, a.size_bytes))
        .collect();
    if let (Some(fingerprint), Ok(mut cache)) = (fingerprint, ATTACHMENTS.lock()) {
        *cache = Some((session.vault_id, fingerprint, sizes.clone()));
    }
    sizes
}

/// A hash of the sealed password rows as stored, without opening any.
/// `None` when the table cannot be read, which means no caching.
fn sealed_passwords_fingerprint(session: &VaultSession) -> Option<u64> {
    use std::hash::{Hash, Hasher};
    let mut stmt = session
        .conn
        .prepare("SELECT id, data FROM passwords ORDER BY id")
        .ok()?;
    let mut rows = stmt.query([]).ok()?;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    while let Some(row) = rows.next().ok()? {
        row.get::<_, String>(0).ok()?.hash(&mut hasher);
        row.get::<_, String>(1).ok()?.hash(&mut hasher);
    }
    Some(hasher.finish())
}

// ── Protected folders ───────────────────────────────────────────────

/// How far a scan is: files done of those found, 0 of 0 while walking.
#[derive(Clone, serde::Serialize)]
struct ScanProgress {
    done: usize,
    total: usize,
}

/// What one scan managed.
#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct ProtectedScanReport {
    pub imported: usize,
    /// Files that could not be read or encrypted. Counted rather than
    /// aborted: a locked file in the middle of a folder should not cost the
    /// user the other nine hundred.
    pub skipped: usize,
}

/// The list and the ledger are sealed under the content KEK, so reading
/// either needs the silo open. An unlocked-only command rather than one that
/// answers with an empty list: a list that reads as empty while locked is the
/// app telling the user they protect nothing.
#[tauri::command(async)]
pub fn protected_folders_list(app: AppHandle) -> Result<Vec<ProtectedFolderView>, String> {
    let (silo, kek) = crate::state::unlocked_silo_with_kek(&app)?;
    Ok(silentsilo_vault::load_protected(&silo.path, &kek)
        .map_err(|e| e.to_string())?
        .folders
        .into_iter()
        .map(|f| ProtectedFolderView {
            path: f.path.to_string_lossy().to_string(),
            target: f.target,
        })
        .collect())
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ProtectedFolderView {
    pub path: String,
    pub target: String,
}

/// Starts keeping a copy of a folder.
///
/// The target inside the silo is decided here rather than by the caller, so
/// two folders with the same name on different drives cannot land on top of
/// each other.
#[tauri::command(async)]
pub fn protected_folders_add(app: AppHandle, path: String) -> Result<(), String> {
    let (silo, kek) = crate::state::unlocked_silo_with_kek(&app)?;
    let source = PathBuf::from(&path);
    if !source.is_dir() {
        return Err(crate::err::coded!(
            "err.not_a_folder_here",
            "That is not a folder on this computer."
        )
        .into());
    }

    let mut list = silentsilo_vault::load_protected(&silo.path, &kek).map_err(|e| e.to_string())?;
    if list.folders.iter().any(|f| f.path == source) {
        return Ok(());
    }

    let name = source
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Folder")
        .to_string();
    let mut target = format!("/{name}");
    let mut attempt = 2;
    while list.folders.iter().any(|f| f.target == target) {
        target = format!("/{name} ({attempt})");
        attempt += 1;
    }

    list.folders.push(silentsilo_vault::ProtectedFolder {
        path: source,
        target,
    });
    silentsilo_vault::save_protected(&silo.path, &kek, &list).map_err(|e| e.to_string())
}

/// Stops keeping a copy. What was already imported stays: this is an archive,
/// and removing a folder from the list is not a request to delete anything.
#[tauri::command(async)]
pub fn protected_folders_remove(app: AppHandle, path: String) -> Result<(), String> {
    let (silo, kek) = crate::state::unlocked_silo_with_kek(&app)?;
    let mut list = silentsilo_vault::load_protected(&silo.path, &kek).map_err(|e| e.to_string())?;
    let removing = Path::new(&path);
    list.folders.retain(|f| f.path != removing);
    silentsilo_vault::save_protected(&silo.path, &kek, &list).map_err(|e| e.to_string())
}

/// Walks every protected folder and imports what has changed.
///
/// Run on demand and after unlocking. Each file is marked as taken only once
/// it is in the silo, so an interrupted scan keeps what it managed and
/// retries the rest next time.
#[tauri::command]
pub async fn protected_folders_scan(app: AppHandle) -> Result<ProtectedScanReport, String> {
    // One scan at a time. Each reads the ledger of what it already took when
    // it starts, so a second scan started while the first was still walking
    // (the one unlock starts, then "Check now") imported the same files again.
    // The second waits for the first, then finds only what is left.
    static SCAN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _scanning = SCAN.lock().await;

    run_blocking(move || {
        let (silo, kek) = crate::state::unlocked_silo_with_kek(&app)?;
        let list = silentsilo_vault::load_protected(&silo.path, &kek).map_err(|e| e.to_string())?;
        if list.folders.is_empty() {
            return Ok(ProtectedScanReport::default());
        }

        let seen =
            silentsilo_vault::protected::load_seen(&silo.path, &kek).map_err(|e| e.to_string())?;
        let state = app.state::<AppState>();
        // The silo whose list and ledger were read above.
        let snapshot = crate::state::snapshot_session(&state, silo.id)?;

        let mut report = ProtectedScanReport::default();
        // Counted on the settings page: a first scan of a large folder takes
        // minutes. Every folder is walked first, so the count has an end.
        let progress = |done: usize, total: usize| {
            let _ = app.emit("protected-scan-progress", ScanProgress { done, total });
        };
        progress(0, 0);
        let mut pending = Vec::new();
        for folder in &list.folders {
            // The walk itself reads the user's folders, never the silo, so
            // it holds no lock; only resolving a target path and committing
            // a row do, briefly, per file.
            pending.extend(
                silentsilo_vault::plan_scan(&folder.path, &folder.target, &seen)
                    .map_err(|e| e.to_string())?,
            );
        }
        let total = pending.len();
        for (done, item) in pending.into_iter().enumerate() {
            // Locked mid-scan: nothing more is sealed with the key the lock
            // was meant to put away. The next unlock scans again.
            if !crate::state::session_is_open(&state, snapshot.id) {
                break;
            }
            progress(done, total);
            let target = crate::state::with_session_id(&state, snapshot.id, |_s, vfs| {
                ensure_vault_path(vfs, &item.target_folder).map_err(CoreError::InvalidPath)
            });
            let Ok(target) = target else {
                report.skipped += 1;
                continue;
            };
            match import_one(&app, &snapshot, target, &item.source, None) {
                Ok(_) => {
                    // Marked after the import, never before: the other order
                    // would skip a file that never arrived and leave it
                    // missing until someone touched it again.
                    let _ = silentsilo_vault::protected::mark_seen(
                        &silo.path,
                        &kek,
                        &item.source,
                        item.stat,
                    );
                    report.imported += 1;
                }
                Err(_) => report.skipped += 1,
            }
        }

        if report.imported > 0 {
            let _ = app.emit("vault-changed", ());
        }
        Ok(report)
    })
    .await
}

/// Resolves a vault path, creating the folders that are missing.
///
/// A protected folder's tree has to exist inside the silo before its files
/// can land in it, and the first scan finds none of it there.
fn ensure_vault_path(vfs: &Vfs, path: &str) -> Result<Uuid, String> {
    if let Ok(folder) = vfs.folder_by_path(path) {
        return Ok(folder.id);
    }
    let mut current = vfs.root_folder_id().map_err(|e| e.to_string())?;
    let mut walked = String::new();
    for segment in path.split('/').filter(|s| !s.is_empty()) {
        walked.push('/');
        walked.push_str(segment);
        current = match vfs.folder_by_path(&walked) {
            Ok(folder) => folder.id,
            Err(_) => {
                vfs.create_folder(current, segment)
                    .map_err(|e| e.to_string())?
                    .id
            }
        };
    }
    Ok(current)
}

// ── Room on the disk ────────────────────────────────────────────────

/// What the silo's disk has left, and whether a given write would fit.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SpaceReport {
    /// `None` when the disk cannot be asked: an unplugged drive, or a
    /// platform this build does not query. Treated everywhere as "no
    /// warning", because inventing a reassuring number would be worse and
    /// inventing an alarming one would cry wolf.
    pub available_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    /// "fine", "tight" or "insufficient", against `wanted_bytes`.
    pub verdict: String,
    pub wanted_bytes: u64,
    /// What the app insists on leaving free beyond the write itself, so the
    /// interface can explain the number rather than assert it.
    pub headroom_bytes: u64,
}

/// Measures a proposed write against the free space where the silo lives.
///
/// `paths` is what is about to be imported, if anything: their sizes on disk
/// are close enough to what the encrypted copies will weigh, since encryption
/// adds a header and a tag per chunk rather than a multiple. Called with an
/// empty list this is simply "how full is the disk", which is what the Health
/// page asks.
#[tauri::command]
pub async fn vault_disk_space(app: AppHandle, paths: Vec<String>) -> Result<SpaceReport, String> {
    // `measure` walks whatever is about to be imported, which for a large
    // folder is a full directory-tree traversal: blocking-pool work, asked
    // for at exactly the moment the user is watching the window.
    run_blocking(move || {
        let silo = crate::state::active_silo(&app)?;
        let wanted: u64 = paths.iter().map(|p| measure(std::path::Path::new(p))).sum();

        let space = silentsilo_shell::disk_space::space_at(&silo.path);
        let verdict = match space {
            Some(space) => match silentsilo_shell::disk_space::verdict(space, wanted) {
                silentsilo_shell::disk_space::SpaceVerdict::Fine => "fine",
                silentsilo_shell::disk_space::SpaceVerdict::Tight => "tight",
                silentsilo_shell::disk_space::SpaceVerdict::Insufficient => "insufficient",
            },
            None => "unknown",
        };

        Ok(SpaceReport {
            available_bytes: space.map(|s| s.available),
            total_bytes: space.map(|s| s.total),
            verdict: verdict.into(),
            wanted_bytes: wanted,
            headroom_bytes: silentsilo_shell::disk_space::HEADROOM_BYTES,
        })
    })
    .await
}

/// Bytes a path would add, walking a folder rather than guessing at it.
///
/// Anything unreadable counts as nothing: this is an estimate used to warn,
/// and refusing to answer because one file in a tree could not be stat'ed
/// would replace a useful warning with none at all.
fn measure(path: &std::path::Path) -> u64 {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return 0;
    };
    if meta.file_type().is_symlink() {
        return 0;
    }
    if meta.is_file() {
        return meta.len();
    }
    if !meta.is_dir() {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    entries
        .flatten()
        .map(|entry| measure(&entry.path()))
        .sum::<u64>()
}

// ── Keeping a full copy on this device ──────────────────────────────

/// Whether this device is meant to hold every blob, and how far off it is.
#[derive(Debug, Clone, serde::Serialize)]
pub struct FullCopyStatus {
    pub enabled: bool,
    /// Blobs the index references that are not on this disk. Zero with the
    /// setting on means this device really is a complete copy.
    pub missing: usize,
    pub missing_bytes: i64,
}

/// On the blocking pool: the blob directory is walked whole, which on a silo
/// of any size is thousands of directory entries, and the listing it compares
/// against is read under the sessions lock.
#[tauri::command]
pub async fn full_copy_status(app: AppHandle) -> Result<FullCopyStatus, String> {
    run_blocking(move || full_copy_status_impl(&app)).await
}

fn full_copy_status_impl(app: &AppHandle) -> Result<FullCopyStatus, String> {
    let silo = crate::state::active_silo(app)?;
    // The walk first, with no lock held: it is the long half, and it asks the
    // filesystem rather than the silo.
    let here: HashSet<Uuid> = list_local_blob_ids(&silo.path).into_iter().collect();
    let sizes = {
        let state = app.state::<AppState>();
        let session_guard = state.focused_session()?;
        let session = session_guard
            .as_ref()
            .ok_or_else(|| CoreError::VaultLocked.to_string())?;
        Vfs::new(session)
            .list_blob_sizes()
            .map_err(|e| e.to_string())?
    };

    let mut missing = 0usize;
    let mut missing_bytes = 0i64;
    for (blob_id, size) in sizes {
        if !here.contains(&blob_id) {
            missing += 1;
            missing_bytes += size;
        }
    }

    Ok(FullCopyStatus {
        enabled: silentsilo_vault::keep_full_copy(&silo.path),
        missing,
        missing_bytes,
    })
}

/// A key the window names set-aside Health findings with, so what it keeps
/// in its own storage says nothing without the silo: which entries share a
/// password, which are weak. Derived from the silo's content key, so it is
/// the same at every unlock and on every device, and differs between silos.
#[tauri::command(async)]
pub fn health_ignore_key(state: State<AppState>) -> Result<String, String> {
    let snapshot = crate::state::snapshot_focused_session(&state)?;
    Ok(hex::encode(blake3::derive_key(
        "SilentSilo desktop 2026-10 health findings set aside",
        snapshot.kek.as_bytes(),
    )))
}

/// Turns the full copy on or off for this device.
///
/// Turning it off keeps whatever is already here. It stops promising, it does
/// not start deleting: a setting that emptied the disk when switched would be
/// a trap, and the space is reclaimed by the cache limit in its own time.
#[tauri::command(async)]
pub fn set_full_copy(app: AppHandle, enabled: bool) -> Result<(), String> {
    // A setting of the open silo, like everything under its Settings.
    let silo = crate::state::unlocked_silo(&app)?;
    silentsilo_vault::set_keep_full_copy(&silo.path, enabled).map_err(|e| e.to_string())
}

#[cfg(test)]
mod export_path_tests {
    use super::{fits_on_drive, for_screen, safe_join, unwrap_export_key};
    use std::path::Path;

    #[test]
    fn a_drive_without_a_file_limit_takes_any_size() {
        // The temporary folder sits on NTFS, APFS or ext4 wherever tests run.
        assert!(fits_on_drive(&std::env::temp_dir(), u64::MAX).is_ok());
    }

    /// Names come out of the vault index, which this guard treats as data
    /// rather than as something the app controls: a row written by another
    /// build, or by something hostile, must not be able to walk out of the
    /// folder the user chose.
    #[test]
    fn a_name_that_walks_out_of_the_destination_is_refused() {
        let dest = Path::new("C:/Users/sam/Exports");
        for bad in [
            "..",
            ".",
            "",
            "../secrets",
            "sub/dir",
            "sub\\dir",
            // Drive-relative on Windows: `join` would drop the destination.
            "C:evil",
            "C:/Windows/System32/evil.dll",
            "name\u{0}with-nul",
        ] {
            assert!(
                safe_join(dest, bad).is_err(),
                "{bad:?} should have been refused"
            );
        }
    }

    #[test]
    fn an_ordinary_name_lands_inside_the_destination() {
        let dest = Path::new("C:/Users/sam/Exports");
        for good in ["report.pdf", ".gitignore", "Ștampilă 2026.pdf", "a b c"] {
            let joined = safe_join(dest, good).expect("an ordinary name is fine");
            assert!(joined.starts_with(dest), "{good:?} landed at {joined:?}");
            assert!(joined.ends_with(good));
        }
    }

    #[test]
    fn a_direction_override_reaches_neither_the_disk_nor_the_screen() {
        let dest = Path::new("C:/Users/sam/Exports");
        let joined = safe_join(dest, "invoice\u{202E}fdp.exe").unwrap();
        assert!(joined.ends_with("invoice_fdp.exe"), "{joined:?}");

        let entry = silentsilo_core::VaultEntry::File(silentsilo_core::FileEntry {
            name: "invoice\u{202E}fdp.exe".into(),
            ..serde_json::from_value(serde_json::json!({
                "id": "00000000-0000-0000-0000-000000000001",
                "folder_id": "00000000-0000-0000-0000-000000000002",
                "name": "x",
                "blob_id": "00000000-0000-0000-0000-000000000003",
                "size_bytes": 1,
                "created_at": 0,
                "updated_at": 0,
                "favorite": false
            }))
            .unwrap()
        });
        let silentsilo_core::VaultEntry::File(file) = for_screen(entry) else {
            unreachable!()
        };
        assert_eq!(file.name, "invoice_fdp.exe");
    }

    /// A loop with a ceiling: a tree past it stops with an error, and one
    /// that fits comes out parents first.
    #[test]
    fn a_tree_too_deep_to_export_is_refused_and_one_that_fits_is_planned() {
        let dir = tempfile::tempdir().unwrap();
        let session = silentsilo_vault::VaultSession::provision(
            dir.path().join("silo"),
            uuid::Uuid::new_v4(),
            "secret",
        )
        .unwrap();
        let vfs = silentsilo_vfs::Vfs::new(&session);
        vfs.ensure_initialized().unwrap();
        let top = vfs
            .create_folder(vfs.root_folder_id().unwrap(), "top")
            .unwrap()
            .id;
        let mut deepest = top;
        for n in 0..=super::MAX_EXPORT_DEPTH {
            deepest = vfs.create_folder(deepest, &format!("{n}")).unwrap().id;
        }
        let dest = Path::new("C:/x");

        let mut plan = Vec::new();
        let refused = super::plan_export(&vfs, top, dest, &mut plan).unwrap_err();
        assert!(refused.contains("levels deep"), "{refused}");

        let mut plan = Vec::new();
        let middle = vfs.list_folder(top).unwrap();
        let super::VaultEntry::Folder(first) = &middle[0] else {
            panic!("a folder")
        };
        super::plan_export(&vfs, first.id, dest, &mut plan).unwrap();
        assert_eq!(plan.len(), super::MAX_EXPORT_DEPTH);
        let dirs: Vec<_> = plan
            .iter()
            .map(|item| match item {
                super::ExportItem::Dir(path) => path.components().count(),
                super::ExportItem::File { .. } => panic!("no files here"),
            })
            .collect();
        assert!(dirs.windows(2).all(|w| w[0] < w[1]), "parents first");
    }

    /// Guessing a key produces an authentication failure that reads as
    /// damaged content, which sends someone looking for a broken disk.
    #[test]
    fn a_row_with_no_content_key_is_refused_rather_than_guessed() {
        let kek = silentsilo_crypto::generate_content_kek();
        let err = unwrap_export_key("", &kek).map(|_| ()).unwrap_err();
        assert!(err.contains("no key recorded"), "{err}");
    }
}

#[cfg(test)]
mod clipboard_and_status_tests {
    use super::{attachment_sizes, clipboard_goes, sealed_passwords_fingerprint};
    use silentsilo_vault::VaultSession;
    use silentsilo_vfs::Vfs;
    use uuid::Uuid;

    #[test]
    fn a_lock_takes_back_only_its_own_silos_secret() {
        let (a, b) = (Uuid::from_bytes([1; 16]), Uuid::from_bytes([2; 16]));
        assert!(clipboard_goes(Some(a), Some(&[a])));
        assert!(
            !clipboard_goes(Some(a), Some(&[b])),
            "another silo's copy stays"
        );
        assert!(
            !clipboard_goes(None, Some(&[])),
            "closing nothing clears nothing"
        );
        assert!(
            clipboard_goes(Some(a), None),
            "locking everything clears it"
        );
        assert!(clipboard_goes(None, Some(&[a])), "an unknown owner goes");
    }

    #[test]
    fn attachments_are_read_again_only_when_an_entry_changes() {
        let dir = tempfile::tempdir().unwrap();
        let session =
            VaultSession::provision(dir.path().join("silo"), Uuid::new_v4(), "s").unwrap();
        let vfs = Vfs::new(&session);
        vfs.ensure_initialized().unwrap();
        let before = sealed_passwords_fingerprint(&session).expect("the table reads");

        let id = Uuid::new_v4();
        let blob = Uuid::new_v4();
        let entry = serde_json::json!({
            "id": id.to_string(), "service": "Bank", "username": "a", "password": "p",
            "attachments": [{ "blob_id": blob.to_string(), "name": "x.pdf",
                "size_bytes": 7, "blob_key": "k" }],
        });
        vfs.upsert_password(id, &entry.to_string()).unwrap();
        let after = sealed_passwords_fingerprint(&session).unwrap();
        assert_ne!(before, after, "a new entry changes the fingerprint");
        assert_eq!(attachment_sizes(&session), vec![(blob, 7)]);

        // A deleted entry waits in the password trash, and its attachments
        // with it: they are still the silo's to keep.
        vfs.delete_password(id).unwrap();
        assert_eq!(attachment_sizes(&session), vec![(blob, 7)]);

        // Read again once a row changes: an entry saved after the delete.
        let other = Uuid::new_v4();
        let blob2 = Uuid::new_v4();
        let entry2 = serde_json::json!({
            "id": other.to_string(), "service": "Mail", "username": "b", "password": "q",
            "attachments": [{ "blob_id": blob2.to_string(), "name": "y.pdf",
                "size_bytes": 9, "blob_key": "k" }],
        });
        vfs.upsert_password(other, &entry2.to_string()).unwrap();
        let mut sizes = attachment_sizes(&session);
        sizes.sort();
        let mut expected = vec![(blob, 7), (blob2, 9)];
        expected.sort();
        assert_eq!(
            sizes, expected,
            "a changed row is not served from the cache"
        );
    }
}

#[cfg(test)]
mod attachment_tests {
    use super::{decrypt_attachment_bytes, encrypt_attachment_bytes};

    fn silo() -> (tempfile::TempDir, crate::state::SessionSnapshot) {
        let dir = tempfile::tempdir().unwrap();
        let snapshot = crate::state::SessionSnapshot {
            id: uuid::Uuid::new_v4(),
            root: dir.path().to_path_buf(),
            kek: silentsilo_crypto::generate_content_kek(),
        };
        std::fs::create_dir_all(
            silentsilo_vault::VaultPaths::new(snapshot.root.clone()).blobs_dir(),
        )
        .unwrap();
        (dir, snapshot)
    }

    /// Storage swaps the blob for a header with no chunks and the hash of
    /// nothing: no tag to fail, so it decrypts to zero bytes.
    fn emptied(snapshot: &crate::state::SessionSnapshot, attachment: &serde_json::Value) {
        let id = uuid::Uuid::parse_str(attachment["blob_id"].as_str().unwrap()).unwrap();
        let key = silentsilo_crypto::unwrap_content_key(
            attachment["blob_key"].as_str().unwrap(),
            &snapshot.kek,
        )
        .unwrap();
        let path = silentsilo_vault::VaultPaths::new(snapshot.root.clone()).blob_path(id);
        silentsilo_crypto::encrypt_stream(
            &mut std::io::Cursor::new(Vec::new()),
            &path,
            &key,
            uuid::Uuid::now_v7(),
            id,
        )
        .unwrap();
    }

    #[test]
    fn an_attachment_emptied_in_storage_is_not_handed_out() {
        let (_dir, snapshot) = silo();
        let made = encrypt_attachment_bytes(&snapshot, "codes.txt", b"123456").unwrap();
        let attachment = serde_json::to_value(&made).unwrap();
        assert_eq!(
            &decrypt_attachment_bytes(&snapshot, &attachment).unwrap()[..],
            b"123456"
        );
        emptied(&snapshot, &attachment);
        assert!(decrypt_attachment_bytes(&snapshot, &attachment).is_err());
    }

    #[test]
    fn only_the_recorded_length_is_whole() {
        use super::attachment_whole;
        assert!(attachment_whole(6, Some(6)).is_ok());
        assert!(attachment_whole(0, Some(0)).is_ok());
        assert!(attachment_whole(0, Some(6)).is_err());
        assert!(attachment_whole(7, Some(6)).is_err());
        assert!(attachment_whole(0, Some(-1)).is_err());
        assert!(attachment_whole(0, None).is_ok());
    }

    #[test]
    fn an_attachment_with_no_recorded_size_still_opens() {
        let (_dir, snapshot) = silo();
        let made = encrypt_attachment_bytes(&snapshot, "codes.txt", b"123456").unwrap();
        let mut attachment = serde_json::to_value(&made).unwrap();
        attachment.as_object_mut().unwrap().remove("size_bytes");
        assert_eq!(
            &decrypt_attachment_bytes(&snapshot, &attachment).unwrap()[..],
            b"123456"
        );
    }
}

#[cfg(test)]
mod export_guard_tests {
    use super::has_way_in;

    #[test]
    fn a_silo_with_a_key_has_a_way_in_and_a_new_one_does_not() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!has_way_in(dir.path()));
        let key = silentsilo_vault::StoredFidoCredential {
            kind: silentsilo_vault::KIND_FIDO2.into(),
            derivation: silentsilo_vault::DERIVATION_HMAC_V1.into(),
            policy: String::new(),
            credential_id: "aa".into(),
            public_key: "3059".into(),
            key_slot: 0,
            rp_id: "silentsilo.com".into(),
            label: String::new(),
            wrapped_dek: "00".into(),
            platform: false,
            revoked: false,
            unconfirmed: false,
            followed: false,
        };
        silentsilo_vault::save_fido_keys(
            dir.path(),
            &silentsilo_vault::StoredFidoKeys { keys: vec![key] },
            silentsilo_vault::Authority::Machine,
        )
        .unwrap();
        assert!(has_way_in(dir.path()));
    }

    /// The body of command `name` in `source`, up to the closing brace at
    /// the start of a line.
    fn body(source: &str, name: &str) -> String {
        // A Windows checkout may have CRLF line ends.
        let source = source.replace("\r\n", "\n");
        let start = source
            .find(&format!("fn {name}("))
            .unwrap_or_else(|| panic!("no command {name}"));
        let end = source[start..].find("\n}\n").unwrap();
        source[start..start + end].to_string()
    }

    /// Every command that writes a file where the window says refuses a
    /// silo with no way in, and those behind a save dialog take its path.
    #[test]
    fn every_export_is_guarded() {
        let vault = include_str!("vault.rs");
        let kdbx = include_str!("kdbx.rs");
        let own = include_str!("silentsilo_export.rs");
        let audit = include_str!("../audit.rs");
        let versions = include_str!("versions.rs");
        assert!(body(vault, "vault_upsert_password").contains("held_back(&app, &state, id)?"));
        for (source, name, dialog) in [
            (vault, "vault_export_file", false),
            (vault, "vault_export_folder", false),
            (vault, "passwords_write_export_csv", true),
            (kdbx, "passwords_write_kdbx", true),
            (own, "passwords_write_silentsilo", true),
            (audit, "audit_export", true),
            (versions, "file_version_save", false),
        ] {
            let body = body(source, name);
            assert!(body.contains("require_way_in(&app)?"), "{name}");
            assert_eq!(
                body.contains("chosen_path::take(&app, &path)?"),
                dialog,
                "{name}"
            );
        }
    }
}

#[cfg(test)]
mod hand_out_tests {
    use super::Presence;

    #[test]
    fn what_reaches_another_program_needs_the_password_even_after_the_code() {
        let out = [
            Presence::FillAny,
            Presence::FillLogin {
                label: "Bank".into(),
                site: "bank.example".into(),
            },
            Presence::SshSign { key: "work".into() },
            Presence::AutoType {
                label: "Bank".into(),
                program: "app.exe".into(),
            },
        ];
        assert!(out.iter().all(Presence::hands_out_a_secret));
        let inside = [
            Presence::ShowEntry,
            Presence::ChangeEntries,
            Presence::PasswordChange,
        ];
        assert!(!inside.iter().any(Presence::hands_out_a_secret));
    }
}

#[cfg(test)]
mod unlock_rule_tests {
    use super::wrapped_dek_for;
    use silentsilo_vault::{StoredFidoCredential, StoredFidoKeys};

    fn key(id: &str, wrapped: &str) -> StoredFidoCredential {
        StoredFidoCredential {
            kind: "fido2".into(),
            derivation: "hmac-secret-v1".into(),
            policy: String::new(),
            credential_id: id.into(),
            public_key: "3059".into(),
            key_slot: 0,
            rp_id: "silentsilo.com".into(),
            label: id.into(),
            wrapped_dek: wrapped.into(),
            platform: false,
            revoked: false,
            unconfirmed: false,
            followed: false,
        }
    }

    #[test]
    fn the_envelope_belongs_to_the_key_that_answered() {
        // Only that credential's envelope unwraps under the key its ceremony
        // produced, so picking any other one fails at the decrypt.
        let keys = StoredFidoKeys {
            keys: vec![key("aa11", "envelope-a"), key("bb22", "envelope-b")],
        };
        assert_eq!(
            wrapped_dek_for(&keys, &hex::decode("bb22").unwrap()).unwrap(),
            "envelope-b"
        );
    }

    #[test]
    fn a_credential_this_device_has_not_seen_falls_back_to_the_first() {
        // Envelopes published by another device carry ids this one may not
        // hold. Trying the first is better than refusing outright here; the
        // decrypt says so plainly a moment later if it is wrong.
        let keys = StoredFidoKeys {
            keys: vec![key("aa11", "envelope-a")],
        };
        assert_eq!(
            wrapped_dek_for(&keys, &hex::decode("cc33").unwrap()).unwrap(),
            "envelope-a"
        );
    }

    #[test]
    fn a_silo_with_no_usable_envelope_says_so() {
        // A row without an envelope cannot unlock anything, and handing an
        // empty string to the unwrap reads as corruption rather than as the
        // missing key it is.
        let keys = StoredFidoKeys {
            keys: vec![key("aa11", "")],
        };
        assert!(wrapped_dek_for(&keys, &hex::decode("aa11").unwrap()).is_err());
        assert!(
            wrapped_dek_for(&StoredFidoKeys { keys: vec![] }, b"whatever").is_err(),
            "a silo with no keys cannot unlock"
        );
    }

    #[test]
    fn a_revoked_key_is_not_offered() {
        let mut revoked = key("aa11", "envelope-a");
        revoked.revoked = true;
        let keys = StoredFidoKeys {
            keys: vec![revoked, key("bb22", "envelope-b")],
        };
        assert_eq!(
            wrapped_dek_for(&keys, &hex::decode("aa11").unwrap()).unwrap(),
            "envelope-b",
            "a retired key must not be what unlocks the silo"
        );
    }
}

#[cfg(test)]
mod key_secret_tests {
    use super::{
        built_in_here, enrolled_kinds, envelope_check, opening_wrap_key, secret_that_opens,
    };
    use silentsilo_fido::UnlockMaterial;
    use silentsilo_vault::{StoredFidoCredential, StoredFidoKeys};

    const VERIFIED: [u8; 32] = [1; 32];
    const UNVERIFIED: [u8; 32] = [2; 32];

    /// What a ceremony brings back: the verified secret, and on Linux and
    /// macOS the one the key gives without its PIN.
    fn touch(verified: bool, unverified: Option<[u8; 32]>) -> UnlockMaterial {
        UnlockMaterial {
            wrap_key: VERIFIED,
            credential_id: vec![0xaa, 0x11],
            verified,
            unverified_wrap_key: unverified,
        }
    }

    /// A silo key sealed under `secret`, as fido-keys.json holds it.
    fn sealed_under(secret: &[u8; 32]) -> String {
        let dek = silentsilo_crypto::generate_dek();
        hex::encode(silentsilo_vault::wrap_dek_bytes(&dek, secret).unwrap())
    }

    #[test]
    fn the_ceremony_is_told_which_secret_opens_which_envelope() {
        let mut held = key(false);
        held.wrapped_dek = sealed_under(&UNVERIFIED);
        let check = envelope_check(&[held]);
        // The envelope of this credential, under this secret: nothing else.
        assert!(check(&[0xaa, 0x11], &UNVERIFIED));
        assert!(!check(&[0xaa, 0x11], &VERIFIED));
        assert!(!check(&[0xbb, 0x22], &UNVERIFIED));
    }

    fn key(platform: bool) -> StoredFidoCredential {
        StoredFidoCredential {
            kind: silentsilo_vault::KIND_FIDO2.into(),
            derivation: silentsilo_vault::DERIVATION_HMAC_V1.into(),
            policy: String::new(),
            credential_id: "aa11".into(),
            public_key: "3059".into(),
            key_slot: 0,
            rp_id: "silentsilo.com".into(),
            label: "a key".into(),
            wrapped_dek: String::new(),
            platform,
            revoked: false,
            unconfirmed: false,
            followed: false,
        }
    }

    #[test]
    fn the_verified_secret_opens_first() {
        let wrapped = sealed_under(&VERIFIED);
        let (key, old) = secret_that_opens(&touch(true, Some(UNVERIFIED)), &wrapped).unwrap();
        assert_eq!(*key, VERIFIED);
        assert!(!old);
    }

    #[test]
    fn a_key_added_before_its_pin_opens_with_the_secret_it_gave_then() {
        let wrapped = sealed_under(&UNVERIFIED);
        let (key, old) = secret_that_opens(&touch(true, Some(UNVERIFIED)), &wrapped).unwrap();
        assert_eq!(*key, UNVERIFIED);
        assert!(old, "the unlock warns that the key needs adding again");
    }

    #[test]
    fn a_secret_that_opens_nothing_is_not_offered() {
        let wrapped = sealed_under(&[3; 32]);
        assert!(secret_that_opens(&touch(true, Some(UNVERIFIED)), &wrapped).is_none());
        // Windows brings back no second secret.
        let old = sealed_under(&UNVERIFIED);
        assert!(secret_that_opens(&touch(true, None), &old).is_none());
    }

    #[test]
    fn the_unlock_takes_the_secret_that_opens() {
        let wrapped = sealed_under(&UNVERIFIED);
        let stick = key(false);
        let (key, old) =
            opening_wrap_key(&touch(true, Some(UNVERIFIED)), &wrapped, Some(&stick)).unwrap();
        assert_eq!(*key, UNVERIFIED);
        assert!(old);
    }

    #[test]
    fn on_windows_a_security_key_with_a_pin_that_opens_nothing_is_said_to_need_adding_again() {
        // Sealed under the secret the key gave before its PIN, which Windows
        // cannot ask for.
        let wrapped = sealed_under(&UNVERIFIED);
        let stick = key(false);
        let result = opening_wrap_key(&touch(true, None), &wrapped, Some(&stick));
        if cfg!(windows) {
            assert!(result.err().unwrap().contains("err.key_added_without_pin"));
        } else {
            let (key, old) = result.unwrap();
            assert_eq!(*key, VERIFIED, "the open fails as it always did");
            assert!(!old);
        }
    }

    #[test]
    fn only_a_verified_security_key_of_this_silo_gets_that_message() {
        let wrapped = sealed_under(&UNVERIFIED);
        let hello = key(true);
        let stick = key(false);
        for (unlock, enrolled) in [
            (touch(true, None), Some(&hello)),
            (touch(true, None), None),
            (touch(false, None), Some(&stick)),
        ] {
            let (key, old) = opening_wrap_key(&unlock, &wrapped, enrolled).unwrap();
            assert_eq!(*key, VERIFIED);
            assert!(!old);
        }
    }

    #[test]
    fn a_built_in_key_is_this_computers_only_in_its_own_kind() {
        assert_eq!(built_in_here(silentsilo_vault::KIND_FIDO2), cfg!(windows));
        assert_eq!(
            built_in_here(silentsilo_vault::KIND_SECURE_ENCLAVE),
            cfg!(target_os = "macos")
        );
        assert!(!built_in_here(silentsilo_vault::KIND_ANDROID_KEYSTORE));
    }

    #[test]
    fn windows_hello_counts_as_a_built_in_key_on_windows_only() {
        let hello = StoredFidoKeys {
            keys: vec![key(true)],
        };
        // On a Mac or on Linux it is neither: no built-in prompt, and no
        // "insert your key" either.
        assert_eq!(enrolled_kinds(&hello), (false, cfg!(windows)));
        let stick = StoredFidoKeys {
            keys: vec![key(false)],
        };
        assert_eq!(enrolled_kinds(&stick), (true, false));
        let mut retired = key(false);
        retired.revoked = true;
        let both = StoredFidoKeys {
            keys: vec![retired, key(true)],
        };
        assert_eq!(
            enrolled_kinds(&both),
            (false, cfg!(windows)),
            "a revoked key counts for nothing"
        );
    }
}

/// Writes an export only its owner can read: it is in clear. A file already
/// there is made so too (`silentsilo_shell::write_private_file`).
pub(crate) fn write_owner_only(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    silentsilo_shell::write_private_file(path, bytes).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_decrypted_copy_is_known_as_long_as_it_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("film.mkv");
        let blob = Uuid::new_v4();
        std::fs::write(&path, b"plain").unwrap();
        silentsilo_vault::seal_readonly(&path);
        let left = copy_of(&path, blob).unwrap();
        assert!(copy_of(&path, blob).as_ref() == Some(&left));
        assert!(
            copy_of(&path, Uuid::new_v4()).as_ref() != Some(&left),
            "another file's content"
        );

        // Read-only, and still removed: Windows refuses that otherwise.
        remove_opened(&path);
        assert!(!path.exists());
        assert!(copy_of(&path, blob).is_none());
        assert_eq!(part_path(&path), dir.path().join("film.mkv.part"));
    }

    use super::*;

    #[test]
    fn the_backstop_waits_past_the_limit_the_window_uses() {
        // 30 minutes, the window's sweep would lock at 1800 s.
        assert!(!past_idle_backstop(1800, None, 30));
        assert!(!past_idle_backstop(
            1800 + IDLE_BACKSTOP_MARGIN_SECS - 1,
            None,
            30
        ));
        assert!(past_idle_backstop(
            1800 + IDLE_BACKSTOP_MARGIN_SECS,
            None,
            30
        ));
    }

    #[test]
    fn the_notice_comes_in_the_last_minute_only() {
        assert!(!locks_within_notice(1739, None, 30));
        assert!(locks_within_notice(1740, None, 30));
        assert!(locks_within_notice(1799, None, 30));
        assert!(
            !locks_within_notice(1800, None, 30),
            "past the limit it is locking, not about to"
        );
    }

    #[test]
    fn no_value_from_the_window_turns_the_auto_lock_off() {
        // 0 used to mean never, and u32::MAX nearly so.
        assert_eq!(idle_limit_secs(None, 0), Some(60));
        assert_eq!(idle_limit_secs(Some(u32::MAX), 30), Some(360 * 60));
        assert_eq!(idle_limit_secs(None, u32::MAX), Some(360 * 60));
        assert_eq!(idle_limit_secs(Some(15), 30), Some(15 * 60));
        assert!(past_idle_backstop(
            360 * 60 + IDLE_BACKSTOP_MARGIN_SECS,
            None,
            u32::MAX
        ));
    }

    #[test]
    fn a_silo_of_its_own_setting_follows_it() {
        let five = 5 * 60 + IDLE_BACKSTOP_MARGIN_SECS;
        assert!(past_idle_backstop(five, Some(5), 360));
        assert!(!past_idle_backstop(five, Some(60), 5));
    }

    #[test]
    fn zero_is_not_never_and_an_unset_silo_follows_the_default() {
        // The window offers 5 to 360 minutes and nothing else; a 0 sent
        // anyway is held to the shortest, not read as "never".
        assert!(past_idle_backstop(60 + IDLE_BACKSTOP_MARGIN_SECS, None, 0));
        // The registry never stores 0 for a silo; read as "follow the default".
        assert!(past_idle_backstop(
            15 * 60 + IDLE_BACKSTOP_MARGIN_SECS,
            Some(0),
            15
        ));
    }
}

#[cfg(test)]
mod entry_change_tests {
    use super::EntryChange;
    use crate::audit::codes;

    #[test]
    fn each_save_has_its_code_and_an_import_none() {
        let code = |s: &str| {
            serde_json::from_str::<EntryChange>(&format!("\"{s}\""))
                .unwrap()
                .code()
        };
        assert_eq!(code("created"), Some(codes::ENTRY_CREATED));
        assert_eq!(code("edited"), Some(codes::ENTRY_EDITED));
        assert_eq!(code("restored"), Some(codes::ENTRY_RESTORED));
        assert_eq!(code("history_cleared"), Some(codes::HISTORY_CLEARED));
        assert_eq!(code("imported"), None);
        assert_eq!(code("arranged"), None);
    }
}

#[cfg(test)]
mod withheld_tests {
    use super::{arranged, requires_reauth, row_id, withheld};
    use serde_json::{Value, json};

    fn protected() -> Value {
        json!({
            "id": "6f1c2a9e-1b7d-4e2a-9c3e-0d4b5a6c7e8f",
            "service": "Bank", "username": "ana", "password": "hunter2",
            "url": "https://bank.example", "notes": "codes: 1234",
            "category": "Money", "created_at": 1, "updated_at": 2,
            "require_reauth": true, "totp_secret": "JBSWY3DPEHPK3PXP",
            "card_number": "4111111111111111",
            "fields": [{ "name": "PIN", "value": "0000", "hidden": true }],
            "history": [{ "saved_at": 1, "password": "older" }],
            "attachments": [{ "blob_id": "b", "name": "f", "blob_key": "k" }],
            "from_a_newer_version": "kept out too"
        })
    }

    #[test]
    fn a_protected_entry_goes_out_without_its_secrets() {
        let shown: Value =
            serde_json::from_str(&withheld(&protected().to_string()).unwrap()).unwrap();
        assert_eq!(shown["service"], "Bank");
        assert_eq!(shown["username"], "ana");
        assert_eq!(shown["withheld"], true);
        assert_eq!(shown["password"], "");
        assert_eq!(shown["notes"], "");
        let text = shown.to_string();
        for secret in [
            "hunter2", "1234", "JBSWY3DP", "4111", "0000", "older", "\"k\"", "newer",
        ] {
            assert!(!text.contains(secret), "{secret} left in {text}");
        }
        assert_eq!(
            row_id(&shown.to_string())
                .map(|id| id.to_string())
                .as_deref(),
            Some("6f1c2a9e-1b7d-4e2a-9c3e-0d4b5a6c7e8f")
        );
    }

    #[test]
    fn an_ordinary_entry_is_not_touched() {
        let mut entry = protected();
        entry["require_reauth"] = json!(false);
        assert!(withheld(&entry.to_string()).is_none());
    }

    #[test]
    fn only_a_plain_true_holds_an_entry_back_from_a_delete() {
        assert!(requires_reauth(&protected().to_string()));
        for flag in [json!(false), json!("true"), json!(1), Value::Null] {
            let mut entry = protected();
            entry["require_reauth"] = flag.clone();
            assert!(!requires_reauth(&entry.to_string()), "{flag}");
        }
        assert!(!requires_reauth("not json"));
    }

    #[test]
    fn filing_changes_only_what_it_names() {
        let row = protected().to_string();
        let moved: Value =
            serde_json::from_str(&arranged(&row, Some("Work"), None).unwrap()).unwrap();
        assert_eq!(moved["category"], "Work");
        assert_eq!(moved["password"], "hunter2", "the stored entry, whole");
        assert_eq!(moved["history"][0]["password"], "older");
        let starred: Value =
            serde_json::from_str(&arranged(&row, None, Some(true)).unwrap()).unwrap();
        assert_eq!(starred["favorite"], true);
        assert_eq!(starred["category"], "Money");
        assert!(
            arranged(&row, Some("Money"), Some(false)).is_none(),
            "nothing changed"
        );
    }
}

#[cfg(test)]
mod add_builtin_prompt_tests {
    use super::Presence;

    fn adding(built_in_added: bool, checked_with_built_in: bool) -> Option<String> {
        Presence::AddKey {
            phone: false,
            built_in: built_in_added,
        }
        .prompt_for("key_add", String::new(), checked_with_built_in, false)
        .param("adding_builtin")
        .map(str::to_string)
    }

    /// The dialog that checks an existing key was taken for Windows Hello's
    /// own: the window is told Hello is what comes next.
    #[test]
    fn adding_the_built_in_key_says_what_this_dialog_is_for() {
        assert_eq!(adding(true, false).as_deref(), Some("1"));
        assert_eq!(
            adding(false, false),
            None,
            "a security key is worded as before"
        );
        assert_eq!(
            adding(true, true),
            None,
            "a check with Hello itself needs no note"
        );
    }
}

#[cfg(test)]
mod batch_name_tests {
    use super::taken_in_batch;

    #[test]
    fn a_name_an_earlier_file_of_the_batch_took_is_taken_as_the_silo_compares() {
        let mut seen = std::collections::HashSet::new();
        assert!(!taken_in_batch(&mut seen, "report.pdf"));
        assert!(taken_in_batch(&mut seen, "Report.PDF"));
        assert!(!taken_in_batch(&mut seen, "notes.txt"));
    }
}

#[cfg(test)]
mod import_clash_tests {
    use super::import_clashes;

    #[test]
    fn only_files_whose_name_the_folder_holds_are_asked_about_once() {
        let dir = tempfile::tempdir().unwrap();
        let file = |name: &str| {
            let p = dir.path().join(name);
            std::fs::write(&p, b"x").unwrap();
            p.to_string_lossy().into_owned()
        };
        let sub = dir.path().join("Report.pdf.d");
        std::fs::create_dir(&sub).unwrap();
        let held = ["report.pdf", "notes.txt"]
            .iter()
            .map(|n| silentsilo_vfs::names::fold(n))
            .collect();
        let paths = vec![
            file("Report.PDF"),
            file("new.txt"),
            sub.to_string_lossy().into_owned(),
            file("Report.PDF"),
        ];
        assert_eq!(
            import_clashes(&held, &paths),
            vec!["Report.PDF".to_string()]
        );
    }
}
