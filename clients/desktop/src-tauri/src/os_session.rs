//! What the OS says about this login session, for auto-lock: whether the screen is locked or
//! another user has it, how long since the last real input, and two clocks that tell whether the
//! computer slept. Each read is fresh and cheap. `None` means this platform or session can't tell.

use std::time::Duration;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Session {
    pub locked: Option<bool>,
    /// False when fast user switching gave the screen to another user.
    pub on_screen: Option<bool>,
}

pub fn session() -> Session {
    platform::session()
}

/// Time since the last keyboard, mouse or touch input anywhere in this session.
pub fn idle() -> Option<Duration> {
    platform::idle()
}

/// Milliseconds on two clocks: the first counts time asleep, the second doesn't.
pub fn clocks() -> (u64, u64) {
    platform::clocks()
}

#[cfg(unix)]
fn clock_ms(id: libc::clockid_t) -> u64 {
    let mut ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: writes the one timespec it is given.
    unsafe { libc::clock_gettime(id, &mut ts) };
    ts.tv_sec as u64 * 1000 + ts.tv_nsec as u64 / 1_000_000
}

#[cfg(target_os = "macos")]
mod platform {
    use super::Session;
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::string::CFString;
    use std::time::Duration;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
        fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
    }
    /// kCGEventSourceStateCombinedSessionState: the hardware's input and input posted in this
    /// session, which is how screen sharing and accessibility tools type.
    const COMBINED_SESSION: i32 = 0;
    /// kCGAnyInputEventType.
    const ANY_INPUT: u32 = !0;

    pub fn session() -> Session {
        // SAFETY: a Copy result, released by the wrapper; null when there is no window session.
        let raw = unsafe { CGSessionCopyCurrentDictionary() };
        if raw.is_null() {
            return Session::default();
        }
        let dict: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_create_rule(raw) };
        let flag = |key: &'static str| {
            dict.find(&CFString::from_static_string(key))
                .and_then(|v| v.downcast::<CFBoolean>())
                .map(bool::from)
        };
        Session {
            // Only there while the screen is locked.
            locked: Some(flag("CGSSessionScreenIsLocked").unwrap_or(false)),
            on_screen: flag("kCGSSessionOnConsoleKey"),
        }
    }

    pub fn idle() -> Option<Duration> {
        // SAFETY: a query that takes and returns plain values.
        let secs = unsafe { CGEventSourceSecondsSinceLastEventType(COMBINED_SESSION, ANY_INPUT) };
        (secs.is_finite() && secs >= 0.0).then(|| Duration::from_secs_f64(secs))
    }

    /// Both raw, on the same timebase; CLOCK_MONOTONIC is adjusted by NTP and drifts from them.
    pub fn clocks() -> (u64, u64) {
        (
            super::clock_ms(libc::CLOCK_MONOTONIC_RAW),
            super::clock_ms(libc::CLOCK_UPTIME_RAW),
        )
    }
}

#[cfg(windows)]
mod platform {
    use super::Session;
    use std::time::Duration;
    use windows_sys::Win32::System::RemoteDesktop::{
        WTSActive, WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx, WTSINFOEXW,
        WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK,
        WTS_SESSIONSTATE_UNLOCK,
    };
    use windows_sys::Win32::System::SystemInformation::{GetTickCount, GetTickCount64};
    use windows_sys::Win32::System::WindowsProgramming::QueryUnbiasedInterruptTime;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

    pub fn session() -> Session {
        let mut buffer = std::ptr::null_mut();
        let mut bytes = 0u32;
        // SAFETY: the buffer the call allocates is read only when the call succeeded and is big
        // enough, then freed once.
        unsafe {
            let ok = WTSQuerySessionInformationW(
                WTS_CURRENT_SERVER_HANDLE,
                WTS_CURRENT_SESSION,
                WTSSessionInfoEx,
                &mut buffer,
                &mut bytes,
            );
            if ok == 0 || buffer.is_null() {
                return Session::default();
            }
            let mut session = Session::default();
            if bytes as usize >= std::mem::size_of::<WTSINFOEXW>() {
                let info = &*(buffer as *const WTSINFOEXW);
                if info.Level == 1 {
                    let level = info.Data.WTSInfoExLevel1;
                    session.locked = match level.SessionFlags as u32 {
                        WTS_SESSIONSTATE_LOCK => Some(true),
                        WTS_SESSIONSTATE_UNLOCK => Some(false),
                        _ => None,
                    };
                    session.on_screen = Some(level.SessionState == WTSActive);
                }
            }
            WTSFreeMemory(buffer.cast());
            session
        }
    }

    pub fn idle() -> Option<Duration> {
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        // SAFETY: fills the one struct it is given; both counts are 32-bit ticks that wrap alike.
        unsafe {
            if GetLastInputInfo(&mut info) == 0 {
                return None;
            }
            Some(Duration::from_millis(
                GetTickCount().wrapping_sub(info.dwTime) as u64,
            ))
        }
    }

    pub fn clocks() -> (u64, u64) {
        let mut unbiased = 0u64;
        // SAFETY: plain counters; the unbiased one is in 100 ns units and stops while asleep.
        unsafe {
            QueryUnbiasedInterruptTime(&mut unbiased);
            (GetTickCount64(), unbiased / 10_000)
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::Session;
    use std::{sync::OnceLock, time::Duration};
    use zbus::{blocking::Connection, zvariant::OwnedValue, zvariant::Value};

    /// Connected once: a bus that isn't there at start (a container, a sandbox without the
    /// permission) leaves the timeout to do the locking.
    fn bus(system: bool) -> Option<&'static Connection> {
        static SYSTEM: OnceLock<Option<Connection>> = OnceLock::new();
        static SESSION: OnceLock<Option<Connection>> = OnceLock::new();
        if system {
            SYSTEM.get_or_init(|| Connection::system().ok()).as_ref()
        } else {
            SESSION.get_or_init(|| Connection::session().ok()).as_ref()
        }
    }

    fn logind_flag(name: &str) -> Option<bool> {
        let reply = bus(true)?
            .call_method(
                Some("org.freedesktop.login1"),
                // This process's own session.
                "/org/freedesktop/login1/session/auto",
                Some("org.freedesktop.DBus.Properties"),
                "Get",
                &("org.freedesktop.login1.Session", name),
            )
            .ok()?;
        let value: OwnedValue = reply.body().deserialize().ok()?;
        match &*value {
            Value::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn session() -> Session {
        Session {
            locked: logind_flag("LockedHint"),
            on_screen: logind_flag("Active"),
        }
    }

    /// GNOME's compositor counts it; other desktops have no counter whose unit is certain.
    pub fn idle() -> Option<Duration> {
        let reply = bus(false)?
            .call_method(
                Some("org.gnome.Mutter.IdleMonitor"),
                "/org/gnome/Mutter/IdleMonitor/Core",
                Some("org.gnome.Mutter.IdleMonitor"),
                "GetIdletime",
                &(),
            )
            .ok()?;
        reply
            .body()
            .deserialize::<u64>()
            .ok()
            .map(Duration::from_millis)
    }

    pub fn clocks() -> (u64, u64) {
        (
            super::clock_ms(libc::CLOCK_BOOTTIME),
            super::clock_ms(libc::CLOCK_MONOTONIC),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Reads this machine's real session: run by hand (`-- --ignored`) at a desk.
    #[test]
    #[ignore]
    fn reads_this_session() {
        let s = session();
        let idle = idle();
        let (with_sleep, without) = clocks();
        println!("session {s:?} idle {idle:?} clocks {with_sleep} {without}");
        assert_eq!(s.locked, Some(false));
        assert_eq!(s.on_screen, Some(true));
        assert!(idle.is_some_and(|d| d < Duration::from_secs(3600)));
        assert!(with_sleep >= without && without > 0);
    }
}
