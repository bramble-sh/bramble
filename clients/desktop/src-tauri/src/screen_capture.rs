//! "Block screenshots": content protection on every window, which is WDA_EXCLUDEFROMCAPTURE on
//! Windows and NSWindowSharingNone on macOS. Linux has nothing. See docs/screen-capture-blocking.md.

use std::{
    sync::atomic::{AtomicU64, AtomicU8, Ordering},
    time::Duration,
};

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use crate::{autolock::now_ms, capture_menu, storage, storage::ops};

const PREF: &str = "pref.screenCaptureBlocked";

/// Sent with when the current pause ends (epoch ms, or 0), whichever menu or window changed it.
const PAUSED_EVENT: &str = "screen-capture-paused";

/// How long a pause from the menus lasts. Their label names it, and Settings has its own copy
/// (SCREEN_CAPTURE_PAUSE_MS), so change all three.
const PAUSE_MS: u64 = 10 * 60_000;

/// What Settings chose this run: 0 not yet, when the stored value rules; 1 allow; 2 block.
static CHOSEN: AtomicU8 = AtomicU8::new(0);
/// When "Allow for 10 minutes" ends, in ms since the epoch. A restart ends it.
static PAUSED_UNTIL: AtomicU64 = AtomicU64::new(0);

/// Only a stored `false` allows capture, so a missing or unreadable value blocks.
fn blocked_by(stored: Option<&Value>) -> bool {
    !matches!(stored, Some(Value::Bool(false)))
}

fn secure(blocked: bool, paused_until: u64, now: u64) -> bool {
    blocked && now >= paused_until
}

/// What the tray and the macOS app menu offer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Offer {
    /// The setting is off, or this system can't block.
    Nothing,
    Pause,
    /// Paused until then, in ms since the epoch.
    Resume(u64),
}

fn offer(blocked: bool, paused_until: u64, now: u64) -> Offer {
    match (blocked, now < paused_until) {
        (false, _) => Offer::Nothing,
        (true, false) => Offer::Pause,
        (true, true) => Offer::Resume(paused_until),
    }
}

pub fn current_offer(app: &AppHandle) -> Offer {
    if !screen_capture_available() {
        return Offer::Nothing;
    }
    offer(blocked(app), PAUSED_UNTIL.load(Ordering::Relaxed), now_ms())
}

fn blocked(app: &AppHandle) -> bool {
    match CHOSEN.load(Ordering::Relaxed) {
        1 => false,
        2 => true,
        _ => blocked_by(
            storage::data_dir(app)
                .ok()
                .and_then(|root| ops::get_meta(&root, PREF).ok().flatten())
                .as_ref(),
        ),
    }
}

pub fn apply(app: &AppHandle) {
    let on = secure(blocked(app), PAUSED_UNTIL.load(Ordering::Relaxed), now_ms());
    for window in app.webview_windows().values() {
        if let Err(e) = window.set_content_protected(on) {
            log::warn!("screen capture: {} not updated: {e}", window.label());
        }
    }
    capture_menu::refresh(app);
    let _ = app.emit(PAUSED_EVENT, screen_capture_paused_until());
}

/// "Allow Screenshots for 10 Minutes" in a menu. The window comes up with it: over screen sharing
/// it was missing until now.
pub fn pause_from_menu(app: &AppHandle) {
    screen_capture_pause(app.clone(), PAUSE_MS);
    crate::lifetime::show_main(app);
}

/// "Block Screenshots Now" in a menu.
pub fn end_pause(app: &AppHandle) {
    PAUSED_UNTIL.store(0, Ordering::Relaxed);
    apply(app);
}

#[tauri::command]
pub fn screen_capture_available() -> bool {
    cfg!(any(target_os = "macos", target_os = "windows"))
}

/// Also ends a pause.
#[tauri::command]
pub fn screen_capture_set(app: AppHandle, blocked: bool) {
    CHOSEN.store(if blocked { 2 } else { 1 }, Ordering::Relaxed);
    PAUSED_UNTIL.store(0, Ordering::Relaxed);
    apply(&app);
}

/// When the current pause ends, in ms since the epoch, or 0 when there is none.
#[tauri::command]
pub fn screen_capture_paused_until() -> u64 {
    let until = PAUSED_UNTIL.load(Ordering::Relaxed);
    if until > now_ms() {
        until
    } else {
        0
    }
}

/// When a pause of `ms` ends: never later than one from the menus.
fn pause_end(now: u64, ms: u64) -> u64 {
    now + ms.min(PAUSE_MS)
}

/// Allow capture for `ms`, at most `PAUSE_MS`; returns when that ends, in ms since the epoch.
#[tauri::command]
pub fn screen_capture_pause(app: AppHandle, ms: u64) -> u64 {
    let until = pause_end(now_ms(), ms);
    PAUSED_UNTIL.store(until, Ordering::Relaxed);
    apply(&app);
    // Polls the wall clock rather than sleeping `ms`: the monotonic clock a sleep uses stops
    // while the Mac sleeps. A later pause or switch replaces `until`, which retires this one.
    std::thread::spawn(move || {
        while PAUSED_UNTIL.load(Ordering::Relaxed) == until && now_ms() < until {
            std::thread::sleep(Duration::from_secs(1));
        }
        if PAUSED_UNTIL.load(Ordering::Relaxed) == until {
            apply(&app);
        }
    });
    until
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_stored_false_allows_capture() {
        assert!(!blocked_by(Some(&json!(false))));
        assert!(blocked_by(Some(&json!(true))));
        assert!(blocked_by(None));
        assert!(blocked_by(Some(&json!("false"))));
        assert!(blocked_by(Some(&json!(0))));
    }

    #[test]
    fn a_pause_allows_capture_until_it_ends() {
        assert!(!secure(true, 1_000, 999));
        assert!(secure(true, 1_000, 1_000));
        assert!(secure(true, 0, 5));
        assert!(!secure(false, 0, 5));
    }

    #[test]
    fn no_pause_lasts_longer_than_the_menus_say() {
        assert_eq!(pause_end(5, 1_000), 1_005);
        assert_eq!(pause_end(5, PAUSE_MS), 5 + PAUSE_MS);
        assert_eq!(pause_end(5, PAUSE_MS + 1), 5 + PAUSE_MS);
        assert_eq!(pause_end(5, u64::MAX), 5 + PAUSE_MS);
    }

    #[test]
    fn the_menus_offer_a_pause_then_its_end_and_nothing_while_off() {
        assert_eq!(offer(true, 0, 5), Offer::Pause);
        assert_eq!(offer(true, 1_000, 999), Offer::Resume(1_000));
        assert_eq!(offer(true, 1_000, 1_000), Offer::Pause);
        assert_eq!(offer(false, 0, 5), Offer::Nothing);
        assert_eq!(offer(false, 1_000, 999), Offer::Nothing);
    }
}
