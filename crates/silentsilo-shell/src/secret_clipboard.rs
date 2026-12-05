//! Putting a secret on the clipboard without leaving it lying around.
//! `navigator.clipboard.writeText` is the wrong tool on Windows:
//! Clipboard History keeps the last 25 entries **on disk**, and Cloud
//! Clipboard syncs them to the user's other machines. Windows lets a
//! writer opt out of both through two documented formats. Neither is a
//! permission check (any process reading the clipboard still sees the
//! value); what they stop is the system *retaining* the copy.
//!
//! macOS has no system clipboard history, but third-party managers are
//! common, and they honour a convention instead: an item that also carries
//! the `org.nspasteboard.ConcealedType` type is not recorded. Apple's own
//! secure text fields set it, and so does this.
//!
//! Linux has neither. There is no system history to opt out of, and no
//! convention the clipboard managers agree on: KDE's Klipper reads a hint
//! type that GNOME's do not, and the helper programs can offer one type per
//! invocation anyway. So on Linux the timed clear below is the whole
//! defence, which is worth saying out loud rather than implying parity.

use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use zeroize::Zeroizing;

/// How long a copied secret stays on the clipboard before it is cleared.
///
/// Long enough to switch window and paste, short enough that walking away
/// does not leave a password sitting there. The value matches what most
/// password managers settled on.
pub const SECRET_CLIPBOARD_TTL_SECS: u64 = 45;

/// The secret this app last put on the clipboard, until it is taken back.
/// The timer alone was not enough: locking a silo, or the workstation
/// locking, is the user saying they are gone, and the password copied a
/// moment earlier would otherwise stay readable for the rest of its
/// forty-five seconds.
/// With the copy's number, which its timer holds instead of the secret.
static OUTSTANDING: Mutex<Option<(u64, Zeroizing<String>)>> = Mutex::new(None);
static COPIES: AtomicU64 = AtomicU64::new(0);

/// Puts a secret on the clipboard and remembers it, so a lock can take it
/// back before the timer would. Returns the copy's number for
/// [`clear_expired`]: the timer holds that, not a second copy of the secret
/// for its forty-five seconds.
pub fn set_secret_tracked(text: &str) -> Result<u64, String> {
    set_secret(text)?;
    let copy = COPIES.fetch_add(1, Ordering::Relaxed) + 1;
    if let Ok(mut held) = OUTSTANDING.lock() {
        *held = Some((copy, Zeroizing::new(text.to_string())));
    }
    Ok(copy)
}

/// Takes back whatever this app last copied, if the clipboard still holds
/// it. Called when a silo locks, and when the machine says the user left.
///
/// Returns whether anything was actually cleared, so the caller can say the
/// copy is gone rather than guess.
pub fn clear_outstanding() -> bool {
    let held = match OUTSTANDING.lock() {
        Ok(mut slot) => slot.take(),
        Err(_) => return false,
    };
    match held {
        Some((_, text)) => clear_if_still(&text),
        None => false,
    }
}

/// One copy's own timer expiring.
///
/// Deliberately not [`clear_outstanding`]: by the time this fires the user
/// may have copied something newer, and the older timer taking the slot
/// would cut the newer copy's life short. It only forgets what it put there
/// itself, and only clears a clipboard that still holds it.
pub fn clear_expired(copy: u64) -> bool {
    let held = match OUTSTANDING.lock() {
        Ok(mut slot) if slot.as_ref().is_some_and(|(n, _)| *n == copy) => slot.take(),
        _ => None,
    };
    // A newer copy, or a lock that took this one back: nothing of ours.
    match held {
        Some((_, text)) => clear_if_still(&text),
        None => false,
    }
}

#[cfg(windows)]
mod imp {
    use ::windows::Win32::Foundation::{HANDLE, HGLOBAL, HWND};
    use ::windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, RegisterClipboardFormatW,
        SetClipboardData,
    };
    use ::windows::Win32::System::Memory::{
        GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock,
    };
    use ::windows::Win32::System::Ole::CF_UNICODETEXT;
    use ::windows::core::PCWSTR;

    /// Keep the value out of Clipboard History, out of Cloud Clipboard, and
    /// away from clipboard monitors. Documented under "Clipboard Formats"
    /// as the opt-outs a writer of sensitive data is expected to set.
    const EXCLUDE_HISTORY: &str = "CanIncludeInClipboardHistory";
    const EXCLUDE_CLOUD: &str = "CanUploadToCloudClipboard";
    const EXCLUDE_MONITORING: &str = "ExcludeClipboardContentFromMonitorProcessing";

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Takes the clipboard, waiting for whoever has it. `OpenClipboard`
    /// fails outright while another process holds it, and something usually
    /// does, so Windows expects a retry rather than treating the first
    /// refusal as final. Bounded to a fifth of a second: better than
    /// hanging a click on a clipboard some other program wedged open.
    fn open_clipboard() -> Result<(), String> {
        let mut last = "the clipboard is in use by another program".to_string();
        for _ in 0..10 {
            match unsafe { OpenClipboard(Some(HWND::default())) } {
                Ok(()) => return Ok(()),
                Err(e) => last = e.to_string(),
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        Err(last)
    }

    /// Allocates a moveable global block holding `data`, as the clipboard
    /// requires: ownership passes to the system on `SetClipboardData`, so
    /// this must not be freed here.
    unsafe fn global_from(data: &[u8]) -> Option<HGLOBAL> {
        unsafe {
            let handle = GlobalAlloc(GMEM_MOVEABLE, data.len()).ok()?;
            let ptr = GlobalLock(handle);
            if ptr.is_null() {
                return None;
            }
            std::ptr::copy_nonoverlapping(data.as_ptr(), ptr as *mut u8, data.len());
            let _ = GlobalUnlock(handle);
            Some(handle)
        }
    }

    unsafe fn set_flag(name: &str) {
        unsafe {
            let format = RegisterClipboardFormatW(PCWSTR(wide(name).as_ptr()));
            if format == 0 {
                return;
            }
            // A DWORD of zero is the documented "no" for the first two; the
            // third asks only that the format be there.
            if let Some(handle) = global_from(&0u32.to_ne_bytes()) {
                let _ = SetClipboardData(format, Some(HANDLE(handle.0)));
            }
        }
    }

    /// Copies `text` as a secret: readable by a paste, but kept out of
    /// clipboard history and cloud sync.
    pub fn set_secret(text: &str) -> Result<(), String> {
        open_clipboard()?;
        unsafe {
            let result = (|| {
                EmptyClipboard().map_err(|e| e.to_string())?;

                let payload = wide(text);
                let bytes =
                    std::slice::from_raw_parts(payload.as_ptr() as *const u8, payload.len() * 2);
                let handle = global_from(bytes)
                    .ok_or_else(|| "could not allocate clipboard memory".to_string())?;
                SetClipboardData(CF_UNICODETEXT.0 as u32, Some(HANDLE(handle.0)))
                    .map_err(|e| e.to_string())?;

                // After the value, so an early failure above leaves nothing
                // on the clipboard at all rather than a bare set of flags.
                set_flag(EXCLUDE_HISTORY);
                set_flag(EXCLUDE_CLOUD);
                set_flag(EXCLUDE_MONITORING);
                Ok(())
            })();
            let _ = CloseClipboard();
            result
        }
    }

    /// Clears the clipboard, but only if it still holds `expected`.
    ///
    /// The check matters: by the time the timer fires the user may well have
    /// copied something else, and wiping that would be the app reaching into
    /// something that is no longer its business.
    ///
    /// Keeps trying for a few seconds when another program holds the
    /// clipboard. Giving up after the first fifth of a second, as this did,
    /// left the password there for good whenever a clipboard manager or
    /// Remote Desktop happened to hold it at the moment the timer fired.
    pub fn clear_if_still(expected: &str) -> bool {
        for _ in 0..25 {
            if let Some(cleared) = try_clear(expected) {
                return cleared;
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        false
    }

    /// `None` when the clipboard could not be opened, so the caller retries.
    fn try_clear(expected: &str) -> Option<bool> {
        if open_clipboard().is_err() {
            return None;
        }
        unsafe {
            let cleared = (|| {
                let handle = GetClipboardData(CF_UNICODETEXT.0 as u32).ok()?;
                let ptr = GlobalLock(HGLOBAL(handle.0)) as *const u16;
                if ptr.is_null() {
                    return None;
                }
                // Bounded by the block's size: text another program put
                // there without a terminator would otherwise be read past
                // its end.
                let capacity = GlobalSize(HGLOBAL(handle.0)) / 2;
                let mut len = 0usize;
                while len < capacity && *ptr.add(len) != 0 {
                    len += 1;
                }
                let current = String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len));
                let _ = GlobalUnlock(HGLOBAL(handle.0));

                if current != expected {
                    return Some(false);
                }
                EmptyClipboard().ok()?;
                Some(true)
            })()
            .unwrap_or(false);
            let _ = CloseClipboard();
            Some(cleared)
        }
    }
}

#[cfg(windows)]
pub use imp::{clear_if_still, set_secret};

#[cfg(target_os = "macos")]
mod mac {
    use objc2_app_kit::{NSPasteboard, NSPasteboardContentsOptions, NSPasteboardTypeString};
    use objc2_foundation::NSString;

    /// The type clipboard managers agree to skip. Documented at
    /// nspasteboard.org rather than by Apple, but Apple's password fields
    /// set it, and 1Password, Maccy and Paste all honour it. The value does
    /// not matter; the type's presence on the item is the whole signal.
    const CONCEALED: &str = "org.nspasteboard.ConcealedType";

    /// Copies `text` as a secret: readable by a paste, but flagged so a
    /// clipboard manager does not keep it.
    pub fn set_secret(text: &str) -> Result<(), String> {
        let pasteboard = NSPasteboard::generalPasteboard();
        // This Mac only. Universal Clipboard would hand the secret to the
        // user's iPhone and other Macs, where the clear below never reaches.
        pasteboard.prepareForNewContentsWithOptions(NSPasteboardContentsOptions::CurrentHostOnly);
        // SAFETY: a static AppKit exports for the life of the process.
        let string_type = unsafe { NSPasteboardTypeString };
        if !pasteboard.setString_forType(&NSString::from_str(text), string_type) {
            return Err("the pasteboard refused the value".into());
        }
        // After the value, on the same item, so a failure above leaves the
        // pasteboard empty rather than holding a bare marker.
        pasteboard.setString_forType(&NSString::from_str(""), &NSString::from_str(CONCEALED));
        Ok(())
    }

    /// Clears the pasteboard, but only if it still holds `expected`. Same
    /// reasoning as on Windows: by the time the timer fires the user may
    /// have copied something else, and that is not ours to wipe.
    pub fn clear_if_still(expected: &str) -> bool {
        let pasteboard = NSPasteboard::generalPasteboard();
        // SAFETY: as above.
        let string_type = unsafe { NSPasteboardTypeString };
        let current = pasteboard.stringForType(string_type).map(|s| s.to_string());
        if current.as_deref() != Some(expected) {
            return false;
        }
        pasteboard.clearContents();
        true
    }
}

#[cfg(target_os = "macos")]
pub use mac::{clear_if_still, set_secret};

#[cfg(target_os = "linux")]
mod linux {
    use std::io::Write;
    use std::process::{Command, Stdio};

    /// A session can export `DISPLAY` for XWayland while being Wayland
    /// natively, so `WAYLAND_DISPLAY` is the stronger signal and is read
    /// first.
    fn is_wayland() -> bool {
        std::env::var_os("WAYLAND_DISPLAY").is_some()
    }

    /// The package to name when the helper is missing. "The clipboard
    /// failed" sends someone looking in the wrong place.
    fn missing(program: &str) -> String {
        let package = if is_wayland() {
            "wl-clipboard"
        } else {
            "xclip"
        };
        format!("{program} is not installed. Install the {package} package to copy secrets.")
    }

    /// Runs a clipboard helper with `text` on its standard input.
    ///
    /// Both helpers fork and stay alive to serve the selection, because on
    /// X11 and Wayland alike the clipboard is owned by a process rather than
    /// stored by the server. So this returns as soon as the text is handed
    /// over, and the copy outlives it.
    fn feed(program: &str, args: &[&str], text: &str) -> Result<(), String> {
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    missing(program)
                } else {
                    format!("{program} could not be started: {e}")
                }
            })?;
        child
            .stdin
            .take()
            .ok_or_else(|| format!("{program} refused its input"))?
            .write_all(text.as_bytes())
            .map_err(|e| format!("{program} refused the value: {e}"))?;
        Ok(())
    }

    /// Copies `text`. Readable by a paste, and cleared by the caller's timer.
    pub fn set_secret(text: &str) -> Result<(), String> {
        if is_wayland() {
            feed("wl-copy", &[], text)
        } else {
            feed("xclip", &["-selection", "clipboard"], text)
        }
    }

    fn current() -> Option<String> {
        let out = if is_wayland() {
            Command::new("wl-paste").arg("--no-newline").output()
        } else {
            Command::new("xclip")
                .args(["-selection", "clipboard", "-o"])
                .output()
        }
        .ok()?;
        if !out.status.success() {
            return None;
        }
        Some(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// Clears the clipboard, but only if it still holds `expected`. Same
    /// reasoning as on the other two platforms: by the time the timer fires
    /// the user may have copied something else, and that is not ours to wipe.
    pub fn clear_if_still(expected: &str) -> bool {
        if current().as_deref() != Some(expected) {
            return false;
        }
        if is_wayland() {
            Command::new("wl-copy").arg("--clear").status().is_ok()
        } else {
            // xclip has no clear: owning the selection with nothing in it is
            // how the clipboard is emptied.
            feed("xclip", &["-selection", "clipboard"], "").is_ok()
        }
    }
}

#[cfg(target_os = "linux")]
pub use linux::{clear_if_still, set_secret};

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
pub fn set_secret(_text: &str) -> Result<(), String> {
    Err("copying secrets is only implemented on Windows, macOS and Linux so far".into())
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
pub fn clear_if_still(_expected: &str) -> bool {
    false
}

/// These use the real clipboard, like the autostart tests use the real
/// registry: there is no seam to fake, and the property being checked is
/// exactly what the operating system does with the value. They leave the
/// clipboard empty, which is the safe direction to leave it in.
#[cfg(all(test, windows))]
mod tests {
    use super::*;

    static LOCK: Mutex<()> = Mutex::new(());
    fn serialised() -> std::sync::MutexGuard<'static, ()> {
        LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[test]
    fn locking_takes_the_secret_back_before_the_timer_would() {
        // The whole point: the timer is not the only thing that ends a copy.
        let _guard = serialised();
        set_secret_tracked("hunter2-lock").expect("set");
        assert!(
            clear_outstanding(),
            "a copy this app made was not taken back"
        );
        assert!(
            !clear_outstanding(),
            "clearing twice must not claim a second success"
        );
    }

    #[test]
    fn an_expiring_timer_does_not_cut_short_a_newer_copy() {
        // Copy A, copy B, then A's timer fires. B has to survive with its own
        // full life ahead of it, and stay tracked so a lock still takes it.
        let _guard = serialised();
        let first = set_secret_tracked("first-secret").expect("set A");
        set_secret_tracked("second-secret").expect("set B");

        assert!(
            !clear_expired(first),
            "A's timer cleared a clipboard that no longer held A"
        );
        assert!(
            clear_outstanding(),
            "B stopped being tracked when A's timer fired"
        );
    }

    #[test]
    fn a_timer_clears_its_own_copy_once() {
        let _guard = serialised();
        let copy = set_secret_tracked("hunter2-timer").expect("set");
        assert!(clear_expired(copy), "its own copy stayed on the clipboard");
        assert!(!clear_expired(copy));
        assert!(!clear_outstanding(), "forgotten once cleared");
    }

    #[test]
    fn nothing_copied_means_nothing_to_take_back() {
        let _guard = serialised();
        let _ = clear_outstanding();
        assert!(!clear_outstanding());
    }
}
