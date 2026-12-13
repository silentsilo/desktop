mod audit;
mod autotype;
mod browser;
mod chosen_path;
mod commands;
mod diagnostics;
#[cfg(feature = "e2e")]
mod e2e;
mod err;
mod favicon;
mod front;
mod pin;
mod screen_capture;
mod ssh_agent;
mod state;
mod update_check;

/// The fixture builder's escape hatch must not be in a shipped binary.
/// `seal_under_code_for_fixtures` wraps the DEK under any string, which is
/// the passphrase this design does not have, and Cargo unifies features
/// across a `--workspace` build. Release only: `cargo test --all` builds
/// both crates together in debug on purpose.
#[cfg(not(debug_assertions))]
const _: () = assert!(
    !silentsilo_vault::FIXTURE_SUPPORT,
    "fixture-support is enabled in a release build of the app: build the app on \
     its own rather than with --workspace, or the DEK can be wrapped under an \
     arbitrary string"
);

use std::sync::Mutex;

use commands::shell::{handle_shell_action, show_main_window};
use silentsilo_shell::ensure_os_integration;
use state::AppState;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Emitter, Manager, RunEvent};

/// The tray menu's items, kept so the window can relabel them in the
/// language it shows. English until it does.
#[derive(Default)]
struct TrayItems(Mutex<Option<(MenuItem<tauri::Wry>, MenuItem<tauri::Wry>)>>);

#[tauri::command]
fn tray_set_labels(items: tauri::State<'_, TrayItems>, open: String, quit: String) {
    if let Some((o, q)) = items.0.lock().ok().as_deref().and_then(Option::as_ref) {
        let _ = o.set_text(open);
        let _ = q.set_text(quit);
    }
}

/// Set by the window when work is running and it asks the user first.
static QUIT_HELD: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Quit from the tray goes through the window, which asks when an import,
/// a save or a check is still running. A window that does not answer in two
/// seconds (hung, or not loaded) does not keep the app from quitting.
fn ask_before_quit(app: &tauri::AppHandle) {
    QUIT_HELD.store(false, std::sync::atomic::Ordering::SeqCst);
    let _ = app.emit("quit-requested", ());
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        if !QUIT_HELD.load(std::sync::atomic::Ordering::SeqCst) {
            app.exit(0);
        }
    });
}

/// The window is asking the user whether to quit, in front.
#[tauri::command]
fn app_quit_hold(app: tauri::AppHandle) {
    QUIT_HELD.store(true, std::sync::atomic::Ordering::SeqCst);
    show_main_window(&app);
}

#[tauri::command]
fn app_quit(app: tauri::AppHandle) {
    app.exit(0);
}

fn setup_tray(app: &tauri::AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let open = MenuItem::with_id(app, "tray-open", "Open SilentSilo", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray-quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    if let Ok(mut slot) = app.state::<TrayItems>().0.lock() {
        *slot = Some((open.clone(), quit.clone()));
    }

    // Windows shows the coloured icon in the notification area. The macOS
    // menu bar wants a template instead: a black-on-transparent glyph the
    // system recolours for light and dark bars, so the coloured icon with
    // its dark canvas would come out as a blob. Raw RGBA, rendered by
    // `npm run icons`, so no image decoder is linked for it.
    #[cfg(not(target_os = "macos"))]
    let icon = app
        .default_window_icon()
        .ok_or("missing default window icon")?
        .clone();
    #[cfg(target_os = "macos")]
    let icon = tauri::image::Image::new(include_bytes!("../icons/tray-template@2x.rgba"), 44, 44);

    let builder = TrayIconBuilder::new().icon(icon);
    #[cfg(target_os = "macos")]
    let builder = builder.icon_as_template(true);

    let _tray = builder
        .tooltip("SilentSilo")
        .menu(&menu)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "tray-open" => show_main_window(app),
            // The exit handler below snapshots and closes every open silo.
            "tray-quit" => ask_before_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

/// Edge's autofill and its password manager must never see this page.
///
/// The whole password store is in the renderer while a silo is open, and
/// every field the user types into carries silo content: usernames, storage
/// endpoints, S3 keys, a revealed password, the recovery code. WebView2
/// ships with `IsGeneralAutofillEnabled` and `IsPasswordAutosaveEnabled` on,
/// and both write to the profile's own unencrypted store outside the silo.
/// `autoComplete="off"` in the React code is the second half of this; the
/// setting is the half a page cannot forget.
///
/// `ICoreWebView2Settings4` has shipped since WebView2 1.0.774.44 (2021). An
/// older runtime fails the cast and leaves the defaults, which is why the
/// markup carries the attributes too.
#[cfg(windows)]
fn disable_webview_autofill(window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings4;
    use windows_core::Interface;

    let result = window.with_webview(|webview| {
        // SAFETY: COM calls on the controller Tauri hands over, made on the
        // thread that owns the webview, before the page is interactive.
        let outcome = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| core.Settings())
                .and_then(|settings| settings.cast::<ICoreWebView2Settings4>())
                .and_then(|settings| {
                    settings.SetIsGeneralAutofillEnabled(false)?;
                    settings.SetIsPasswordAutosaveEnabled(false)
                })
        };
        if let Err(e) = outcome {
            diagnostics::warn("webview", format_args!("autofill left enabled: {e}"));
        }
    });
    if let Err(e) = result {
        diagnostics::warn("webview", format_args!("autofill left enabled: {e}"));
    }
}

/// End-to-end builds log every command answered (`e2e::recording`); every
/// other build passes the handler through untouched.
#[cfg(feature = "e2e")]
use e2e::recording as record_calls;

#[cfg(not(feature = "e2e"))]
fn record_calls<R: tauri::Runtime>(
    handler: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    handler
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before anything else loads. These policies are inherited and cannot be
    // undone, so applying them first is the whole point: a DLL that gets in
    // ahead of this call has already won.
    silentsilo_shell::harden_process();
    // No core dumps of a process that holds unlocked keys.
    silentsilo_vault::harden_process();
    // WebKitGTK's DMA-BUF renderer paints a white window on some GPU stacks
    // (Fedora 44 in a VM). A value the user set wins.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        // SAFETY: first thing in `run`, before any other thread exists.
        unsafe { std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1") };
    }
    #[cfg(feature = "e2e")]
    e2e::isolate();

    let startup_args: Vec<String> = std::env::args().collect();
    #[allow(unused_mut)]
    let mut context = tauri::generate_context!();
    #[cfg(feature = "e2e")]
    e2e::driver_args(&mut context);

    let builder = tauri::Builder::default();

    // Without this, every SilentSilo shell-verb
    // click spawns a new process and re-prompts for the security key
    // instead of forwarding to the running app. Once release-only over a
    // single-instance plugin panic on `tauri dev` relaunch, fixed upstream
    // well before the version in the lockfile.
    // An e2e build runs beside the real app and must not hand over to it.
    #[cfg(not(feature = "e2e"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
        handle_shell_action(app, args);
    }));

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        // Size, position and maximised state, and nothing else. The plugin
        // also tracks visibility by default, and this window is hidden at
        // startup on purpose: restoring a saved "visible" would pop it open
        // on sign-in, or keep it hidden when the user asked for it.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .build(),
        )
        .manage(AppState {
            core: silentsilo_app::AppState::default(),
            session_epoch: std::sync::atomic::AtomicU64::new(0),
            opening: Mutex::new(Vec::new()),
            seeding: Default::default(),
            auto_lock_default_minutes: std::sync::atomic::AtomicU32::new(
                state::DEFAULT_AUTO_LOCK_MINUTES,
            ),
            audit_page: Mutex::new(None),
            audit_closes: std::sync::atomic::AtomicU64::new(0),
            opened_copies: Mutex::new(std::collections::HashMap::new()),
            open_cancelled: Mutex::new(std::collections::HashSet::new()),
            revealed: Mutex::new(std::collections::HashMap::new()),
            export_confirmed: Mutex::new(None),
            chosen_paths: Default::default(),
            sync_kick: tokio::sync::Notify::new(),
            sync_fresh: Mutex::new(std::collections::HashSet::new()),
            sync_pulled: Mutex::new(std::collections::HashSet::new()),
            sync_presence_at: Mutex::new(None),
            password_ask: Mutex::new(None),
            first_password_at: Mutex::new(Default::default()),
        })
        .manage(browser::BrowserBridge::default())
        .manage(autotype::AutoType::default())
        .manage(TrayItems::default())
        .manage(ssh_agent::SshAgent::default())
        .manage(commands::cloud::SignInSlot::default())
        .setup(move |app| {
            // Sent by the installer, to the copy already running, which
            // locks every silo and quits (`ShellAction::Quit`). Reaching here
            // means no copy was running: nothing is open, so leave at once.
            if silentsilo_shell::parse_args(startup_args.clone())
                == silentsilo_shell::ShellAction::Quit
            {
                std::process::exit(0);
            }
            // Nothing is unlocked yet, so any decrypted scratch on disk is
            // what a crash, a kill or a power cut left behind.
            let _ = silentsilo_vault::wipe_work_dirs_except(&[]);
            // OneDrive, Dropbox and Google Drive targets open through the
            // tokens the vault keeps.
            silentsilo_vault::install_cloud();
            // Before the window is shown, so no field exists yet for Edge to
            // remember.
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                disable_webview_autofill(&window);
            }
            let _ = ensure_os_integration();
            // Before the tray, so a first run that is also the first boot
            // has the Run entry in place whatever happens next.
            let _ = silentsilo_shell::ensure_autostart();
            // Asked once, at startup, and used twice: whether to build the
            // tray at all, and whether closing the window may hide it.
            let has_tray = silentsilo_shell::tray_available();
            if has_tray {
                setup_tray(app.handle())?;
            }
            commands::fido::bind_fido_parent_hwnd(app.handle());
            handle_shell_action(app.handle(), startup_args);
            // A start at sign-in waits in the tray. Without one (GNOME with
            // no AppIndicator extension) it would be a process nobody can
            // reach, so the window shows instead.
            if !has_tray {
                show_main_window(app.handle());
            }
            commands::sync::spawn_auto_sync(app.handle().clone());
            commands::vault::spawn_idle_backstop(app.handle().clone());
            pin::install(app.handle().clone());
            // Only when Settings > Browser extension is on; off, the pipe
            // does not exist.
            browser::start_if_enabled(app.handle());
            ssh_agent::start_if_enabled(app.handle());
            // Only when auto-type is on under Settings > General.
            autotype::start(app.handle());
            // Out of screenshots and screen sharing unless turned off.
            screen_capture::start(app.handle());

            // Locking the workstation and walking away is the common way a
            // silo is left unattended, and the idle timer only notices
            // minutes later. Lock every open silo the moment the OS says the
            // user has gone.
            let lock_handle = app.handle().clone();
            silentsilo_shell::on_user_left(move |_| {
                commands::vault::lock_all_silos(&lock_handle);
            });

            // Clicking the window's own close (X) button hides it instead of
            // quitting: the app keeps running in the tray so shell "Upload to
            // SilentSilo" actions don't cold-start it (and re-prompt for the
            // security key). Real exit goes through the tray's Quit or the OS
            // shutting down (ExitRequested and Exit below).
            //
            // Only where there is a tray. On a desktop without one, most of
            // all GNOME without the AppIndicator extension, hiding the window
            // would leave a running process with no icon and no window, which
            // the user cannot reach at all. There, closing means quitting, and
            // ExitRequested still flushes and closes every open silo.
            if has_tray && let Some(window) = app.get_webview_window("main") {
                let window_to_hide = window.clone();
                window.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = window_to_hide.hide();
                    }
                });
            }

            Ok(())
        })
        .invoke_handler(record_calls(tauri::generate_handler![
            tray_set_labels,
            app_quit_hold,
            app_quit,
            commands::silo::silo_list,
            commands::silo_report::silo_report,
            commands::silo::silo_create,
            commands::silo::silo_open,
            commands::silo::silo_open_list,
            commands::silo::silo_idle_status,
            commands::silo::silo_set_auto_lock,
            commands::silo::app_set_auto_lock_default,
            commands::cloud::cloud_discard_sign_in,
            commands::kdbx::passwords_read_kdbx,
            commands::bitwarden_zip::passwords_read_bitwarden_zip,
            commands::kdbx::passwords_write_kdbx,
            commands::silo::silo_touch,
            autotype::autotype_status,
            autotype::autotype_set,
            autotype::autotype_open_access,
            autotype::autotype_pending,
            autotype::autotype_cancel,
            autotype::autotype_confirm,
            screen_capture::screen_capture_status,
            screen_capture::secrets_storage_status,
            screen_capture::secrets_allow_unprotected,
            screen_capture::screen_capture_set,
            screen_capture::disk_encryption_status,
            commands::vault::app_set_lock_notice,
            commands::silo::silo_blur,
            commands::silo::silo_rename,
            commands::silo::silo_forget,
            commands::silo::silo_add_existing,
            commands::silo::silo_default_location,
            commands::silo::silo_sync_provider_at,
            commands::vault::app_bootstrap,
            commands::vault::vault_unlock,
            commands::vault::vault_lock,
            commands::vault::vault_meta,
            commands::fido::fido_enroll_primary,
            commands::fido::bluetooth_state,
            commands::fido::fido_add_key,
            commands::fido::fido_list_keys,
            commands::fido::fido_remove_key,
            commands::fido::fido_rename_key,
            commands::vault::vault_list_folder,
            commands::vault::vault_root_folder,
            commands::vault::vault_get_folder,
            commands::vault::vault_folder_by_path,
            commands::vault::vault_list_all_folders,
            commands::vault::vault_set_favorite,
            commands::vault::vault_list_favorites,
            commands::vault::vault_list_devices,
            commands::vault::vault_activity,
            commands::vault::vault_disk_space,
            commands::vault::full_copy_status,
            commands::vault::health_ignore_key,
            commands::vault::set_full_copy,
            commands::vault::protected_folders_list,
            commands::vault::protected_folders_add,
            commands::vault::protected_folders_remove,
            commands::vault::protected_folders_scan,
            commands::vault::vault_set_device_label,
            commands::vault::vault_search,
            commands::shell::shell_upload_queue_pending,
            commands::shell::shell_download_queue_pending,
            commands::shell::clipboard_file_paths,
            commands::shell::autostart_status,
            commands::shell::autostart_set,
            commands::vault::vault_import_files_to_folder,
            commands::vault::vault_paste_paths,
            commands::vault::cancel_import,
            commands::vault::reset_import_cancel,
            commands::vault::vault_create_folder,
            commands::vault::vault_rename_file,
            commands::vault::vault_rename_folder,
            commands::moves::vault_move_clashes,
            commands::moves::vault_move_entries,
            commands::vault::vault_trash_file,
            commands::vault::vault_trash_folder,
            commands::vault::vault_list_trash,
            commands::vault::vault_restore_file,
            commands::vault::vault_restore_folder,
            commands::vault::vault_empty_trash,
            commands::vault::vault_purge_items,
            commands::vault::vault_import_file,
            commands::vault::vault_import_folder,
            commands::vault::vault_export_file,
            commands::versions::file_versions,
            commands::versions::file_version_save,
            commands::versions::file_version_restore,
            commands::versions::versions_settings,
            commands::versions::versions_set_max_age,
            commands::versions::versions_set_kept,
            commands::vault::vault_open_file,
            commands::vault::vault_export_folder,
            commands::vault::vault_export_folder_clashes,
            commands::vault::export_clashes,
            commands::vault::vault_import_clashes,
            commands::vault::vault_read_passwords,
            commands::vault::vault_upsert_password,
            commands::vault::vault_arrange_password,
            commands::vault::passwords_for_export,
            commands::vault::vault_delete_password,
            commands::vault::vault_password_trash,
            commands::silentsilo_export::passwords_write_silentsilo,
            commands::silentsilo_export::passwords_read_silentsilo,
            commands::vault::vault_restore_password,
            commands::vault::fido_reverify,
            commands::vault::ssh_generate_keypair,
            commands::vault::password_attach_file,
            commands::vault::password_open_attachment,
            commands::vault::password_delete_attachment,
            commands::vault::copy_secret_to_clipboard,
            commands::vault::copy_private_to_clipboard,
            audit::audit_note,
            pin::fido_pin_answer,
            audit::audit_status,
            audit::audit_set_enabled,
            audit::audit_read,
            audit::audit_read_close,
            audit::audit_export,
            audit::audit_org_start,
            audit::audit_org_retention,
            audit::audit_org_expire,
            commands::vault::passwords_read_import_csv,
            commands::pwned::pwned_range,
            update_check::update_latest_version,
            favicon::favicon_fetch,
            commands::qr::qr_from_pixels,
            commands::vault::passwords_write_export_csv,
            chosen_path::pick_save_path,
            commands::vault::vault_blob_status,
            commands::storage::backup_targets_list,
            commands::storage::file_copies,
            commands::vault::vault_open_cancel,
            commands::storage::backup_target_add,
            commands::storage::backup_target_update,
            commands::storage::backup_islands,
            commands::storage::backup_target_remove,
            commands::storage::backup_target_protection,
            commands::storage::backup_target_seed,
            commands::storage::cancel_seed,
            commands::sync::cancel_verify,
            commands::fido::vault_rotate_key,
            commands::fido::vault_rotation_pending,
            commands::fido::vault_rotate_resume,
            commands::sync::vault_verify,
            commands::sync::vault_test_restore,
            commands::sync::vault_test_restore_stop,
            commands::storage::sftp_probe_host_key,
            commands::cloud::cloud_providers,
            commands::cloud::icloud_status,
            commands::cloud::cloud_sign_in,
            commands::cloud::cloud_cancel_sign_in,
            commands::cloud::cloud_list_silos,
            commands::cloud::backup_target_reconnect,
            commands::sync::sync_status,
            commands::sync::sync_now,
            commands::sync::sync_user_here,
            commands::sync::sync_fetch_blob,
            commands::sync::vault_rebuild_from_snapshot,
            commands::sync::vault_rejoin_here,
            commands::sync::vault_preview_join,
            commands::sync::vault_join_from_storage,
            commands::recovery::recovery_status,
            commands::recovery::recovery_generate,
            commands::recovery::recovery_disable,
            commands::recovery::vault_unlock_with_recovery,
            commands::recovery::vault_join_with_recovery,
            commands::password::password_confirm_answer,
            commands::password::password_status,
            commands::password::password_assess,
            commands::password::password_set,
            commands::password::password_remove,
            commands::password::vault_unlock_with_password,
            commands::password::vault_join_with_password,
            commands::recovery::vault_repair_from_storage,
            browser::browser_extension_status,
            browser::browser_extension_set,
            browser::browser_fill_pending,
            browser::browser_fill_confirm,
            browser::browser_fill_cancel,
            browser::browser_save_pending,
            browser::browser_save_done,
            browser::browser_save_cancel,
            ssh_agent::ssh_agent_status,
            ssh_agent::ssh_agent_set,
            ssh_agent::ssh_key_check,
            ssh_agent::ssh_key_remove_passphrase,
            ssh_agent::ssh_sign_pending,
            ssh_agent::ssh_sign_confirm,
            ssh_agent::ssh_sign_cancel,
        ]))
        .build(context)
        .expect("error while running SilentSilo")
        .run(|app_handle, event| {
            // `Exit` too: a Windows logoff or shutdown ends the loop through
            // WM_ENDSESSION without ever asking, and the silos would stay open
            // on disk. Running twice is harmless, the second finds none open.
            if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
                // The 45-second timer dies with the process, so a copied
                // password would otherwise outlive the app.
                let _ = silentsilo_shell::clear_secret_clipboard_now();
                browser::stop(app_handle);
                ssh_agent::stop(app_handle);
                let state = app_handle.state::<AppState>();
                // Every silo that is open, not just the one on screen: each
                // has keys in memory and may have opened files on disk, and
                // leaving any of them behind is the thing this exists to
                // prevent. Closing writes each snapshot, once.
                for id in state.open_silo_ids() {
                    let _ = state.close_session(id);
                }
            }
        });
}
