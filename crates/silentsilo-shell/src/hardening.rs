//! Process mitigations applied at startup. None of this stops malware
//! already running as the user; what it removes is the cheap way in that
//! needs no exploit: extension points (AppInit_DLLs, SetWindowsHookEx),
//! where the system itself loads someone else's code into this process.
//! It is inherited by child processes and cannot be undone, so it goes
//! first.
//!
//! Deliberately not attempted: anti-debugging and obfuscation, which cost
//! real complexity and make no sense in a project whose source is
//! published.

/// Applies every mitigation this process can set for itself.
///
/// Best-effort by design. A policy an older Windows build does not know
/// about simply fails, and refusing to start over that would trade a real
/// benefit for an imaginary one.
pub fn harden_process() {
    #[cfg(windows)]
    imp::apply();
    #[cfg(unix)]
    no_core_dumps();
}

/// No core dump of a process that holds secrets: the browser host relays
/// the passwords it fills. The app also gets this from
/// `silentsilo_vault::harden_process`; the host does not link that crate.
///
/// The limit only, never `PR_SET_DUMPABLE`: a process that is not dumpable
/// has a `/proc/<pid>/exe` its own user cannot read, and that link is how
/// the app tells its host from any other program on the socket
/// (`ClientCheck::admit`). Set in 1.8.0, it made the app refuse every host
/// on Linux. What it would add is a guard against a process of the same
/// user reading this one, which can read the browser holding the same
/// passwords anyway.
#[cfg(unix)]
fn no_core_dumps() {
    let none = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: a valid pointer to a live struct for the call.
    unsafe { libc::setrlimit(libc::RLIMIT_CORE, &none) };
}

#[cfg(windows)]
mod imp {
    use ::windows::Win32::System::SystemServices::PROCESS_MITIGATION_EXTENSION_POINT_DISABLE_POLICY;
    use ::windows::Win32::System::Threading::{
        ProcessExtensionPointDisablePolicy, SetProcessMitigationPolicy,
    };

    pub fn apply() {
        unsafe {
            // Bit 0 is DisableExtensionPoints, set through the union's flag
            // word: the bitfield is not portable across generated bindings.
            let mut extension_points = PROCESS_MITIGATION_EXTENSION_POINT_DISABLE_POLICY::default();
            extension_points.Anonymous.Flags = 1;
            let _ = SetProcessMitigationPolicy(
                ProcessExtensionPointDisablePolicy,
                &extension_points as *const _ as *const core::ffi::c_void,
                size_of::<PROCESS_MITIGATION_EXTENSION_POINT_DISABLE_POLICY>(),
            );
        }
    }
}

// `ProcessSignaturePolicy` with MicrosoftSignedOnly must not come back: it
// blocks every non-Microsoft DLL, and the file dialogs in this process load
// shell and network-provider DLLs. See docs/CRYPTO.md.

#[cfg(test)]
mod tests {
    /// Run in a child process, since the settings are for good.
    #[cfg(unix)]
    #[test]
    fn core_dumps_are_off_and_the_executable_stays_readable() {
        if std::env::var_os("SILENTSILO_SHELL_HARDEN_CHILD").is_some() {
            super::harden_process();
            let mut limit = libc::rlimit {
                rlim_cur: 1,
                rlim_max: 1,
            };
            // SAFETY: a valid out-pointer.
            assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_CORE, &mut limit) }, 0);
            assert_eq!(limit.rlim_cur, 0);
            // Still dumpable: the app reads this process's executable to
            // admit it to the socket.
            #[cfg(target_os = "linux")]
            // SAFETY: as above.
            assert_eq!(unsafe { libc::prctl(libc::PR_GET_DUMPABLE, 0, 0, 0, 0) }, 1);
            #[cfg(target_os = "linux")]
            assert!(
                std::fs::read_link(format!("/proc/{}/exe", std::process::id())).is_ok(),
                "the executable link the app checks is unreadable"
            );
            return;
        }
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "hardening::tests::core_dumps_are_off_and_the_executable_stays_readable",
            ])
            .env("SILENTSILO_SHELL_HARDEN_CHILD", "1")
            .status()
            .unwrap();
        assert!(status.success());
    }
}
