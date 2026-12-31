//! The quick-access panel: a frameless, always-on-top window opened by a global hotkey.
//!
//! Lives in this process rather than a second binary, which is the whole reason the design
//! works: one process means one VEK, shared with the main window, with no cross-process key
//! handoff. See docs/desktop-port.md and issue #27 for what that hazard costs.
//!
//! The window is declared in tauri.conf.json (hidden, transparent, undecorated) so it exists
//! from launch; this module gives it the parts config cannot express: the native blur behind
//! the webview, the hotkey that toggles it, and dismissal on focus loss.

use std::{str::FromStr, sync::Mutex};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewWindow};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Modifiers, Shortcut};

use crate::{index_store, lifetime, storage, storage::ops};

/// Where the panel's top-left was placed when it opened. The panel grows downward as results
/// appear, so the anchor has to survive a resize: macOS measures a window from its bottom-left
/// corner, and letting height changes push the top around would make the search field move
/// under the user mid-keystroke.
static ANCHOR: Mutex<Option<(f64, f64)>> = Mutex::new(None);

/// The search row and the hint bar that is always under it (`h-16` + `h-11` in spotlight.tsx) at
/// the default text size: the panel with nothing typed, until the webview has measured it.
const COLLAPSED_HEIGHT: f64 = 108.0;

/// The panel with nothing typed, as the webview last measured it. Text size scales the rows, so
/// no constant holds. Opening sets this rather than waiting to be told: the webview only reports
/// a change in its content's size, and a field that was already empty does not change.
static COLLAPSED: Mutex<f64> = Mutex::new(COLLAPSED_HEIGHT);

/// Below this a reported height is a measuring fault, not a panel: the search row alone is 48 at
/// the smallest text size.
const MIN_HEIGHT: f64 = 40.0;

/// Never let the panel outgrow this, however many results match. The panel keeps within it itself
/// (`max-h` in spotlight.tsx), so its results scroll and its hints aren't cut off.
const MAX_HEIGHT: f64 = 560.0;

/// Must match the window label in tauri.conf.json.
pub const LABEL: &str = "spotlight";

/// Run in the panel each time it opens, so it starts with an empty field and focus in it. A DOM
/// event of the page's own: the panel may not listen to Tauri's, which reach every listener.
const ANNOUNCE_SHOWN: &str = r#"window.dispatchEvent(new Event("bramble:panel-shown"))"#;

/// Toggled with Cmd+Shift+Space on macOS, Ctrl+Shift+Space elsewhere. Deliberately not
/// Cmd+Space, which is Spotlight's; this is the binding 1Password's quick access uses.
pub const HOTKEY: &str = "CmdOrCtrl+Shift+Space";

/// The shortcut chosen in Settings (#227), on this device only. A string; empty turns the
/// shortcut off, and with nothing stored it is `HOTKEY`.
const SHORTCUT_PREF: &str = "pref.quickAccessShortcut";

/// The shortcut to register: the chosen one, `HOTKEY` if none was chosen, `None` when off.
pub fn configured(app: &AppHandle) -> Option<String> {
    let stored = storage::data_dir(app)
        .ok()
        .and_then(|root| ops::get_meta(&root, SHORTCUT_PREF).ok().flatten());
    resolve(stored.as_ref())
}

fn resolve(stored: Option<&Value>) -> Option<String> {
    match stored.and_then(Value::as_str) {
        Some("") => None,
        Some(chosen) if check(chosen).is_ok() => Some(chosen.to_string()),
        _ => Some(HOTKEY.to_string()),
    }
}

/// Whether `shortcut` may be registered: keys the hotkey library can name, held with Cmd, Ctrl or
/// Alt. A bare key or Shift alone would fire in the middle of typing in every app, which is why
/// Settings won't record one either (`shortcutFromKey` in core's util/shortcut.ts).
fn check(shortcut: &str) -> Result<(), String> {
    let parsed = Shortcut::from_str(shortcut).map_err(|e| e.to_string())?;
    if parsed
        .mods
        .intersects(Modifiers::SUPER | Modifiers::CONTROL | Modifiers::ALT)
    {
        Ok(())
    } else {
        Err("a shortcut needs Cmd, Ctrl or Alt".into())
    }
}

/// Make `shortcut` the only global shortcut, and show it on the menu bar's Quick Access item.
pub fn apply(app: &AppHandle, shortcut: Option<&str>) -> Result<(), String> {
    if let Some(shortcut) = shortcut {
        check(shortcut)?;
    }
    let shortcuts = app.global_shortcut();
    shortcuts.unregister_all().map_err(|e| e.to_string())?;
    if let Some(shortcut) = shortcut {
        shortcuts.register(shortcut).map_err(|e| e.to_string())?;
    }
    lifetime::set_quick_accelerator(app, shortcut);
    Ok(())
}

#[tauri::command]
pub fn spotlight_shortcut(app: AppHandle) -> Option<String> {
    configured(&app)
}

/// Change the shortcut, or turn it off with `None`. Refused, with the old one kept working, when
/// `check` refuses it or another app already holds the keys.
#[tauri::command]
pub fn spotlight_set_shortcut(app: AppHandle, shortcut: Option<String>) -> Result<(), String> {
    if let Some(chosen) = &shortcut {
        check(chosen)?;
    }
    let previous = configured(&app);
    if let Err(e) = apply(&app, shortcut.as_deref()) {
        if let Err(restore) = apply(&app, previous.as_deref()) {
            log::warn!("quick access shortcut not restored: {restore}");
        }
        return Err(e);
    }
    let root = storage::data_dir(&app).map_err(|e| e.to_string())?;
    ops::set_meta(
        &root,
        SHORTCUT_PREF.into(),
        json!(shortcut.unwrap_or_default()),
    )
    .map_err(|e| e.to_string())
}

/// Put the native blur behind the webview. Failure is logged rather than propagated: a panel
/// without it is a cosmetic loss. Linux has no standard compositor blur to ask for, so there the
/// page paints its own background (spotlight.tsx).
pub fn apply_backdrop(window: &WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{
            NSAppearance, NSAppearanceCustomization, NSAppearanceNameDarkAqua, NSWindow,
        };
        use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial, NSVisualEffectState};
        // HudWindow follows the window's appearance, and the page is hardcoded dark, so pin this
        // window dark. Tauri's `theme` can't: on macOS it sets the whole app's appearance.
        match window.ns_window() {
            Ok(ptr) => {
                // SAFETY: the live NSWindow behind this handle, and setup runs on the main thread.
                let ns_window = unsafe { &*ptr.cast::<NSWindow>() };
                let dark = NSAppearance::appearanceNamed(unsafe { NSAppearanceNameDarkAqua });
                ns_window.setAppearance(dark.as_deref());
            }
            Err(e) => log::warn!("spotlight appearance not pinned: {e}"),
        }
        // HudWindow is the material the system's own floating panels use.
        match apply_vibrancy(
            window,
            NSVisualEffectMaterial::HudWindow,
            Some(NSVisualEffectState::Active),
            // The window itself stays square; this is what gives the panel its shape, so the
            // radius is a visual decision rather than a detail. Matches the system's own
            // floating panels rather than the 12 used for ordinary cards.
            Some(16.0),
        ) {
            Ok(()) => log::info!("spotlight backdrop: vibrancy applied"),
            Err(e) => log::warn!("spotlight backdrop unavailable: {e}"),
        }
    }
    #[cfg(target_os = "windows")]
    {
        // Acrylic rather than Mica: Mica is a desktop-wallpaper tint for long-lived windows,
        // where this is a transient panel over whatever happens to be underneath.
        if let Err(e) = window_vibrancy::apply_acrylic(window, Some((18, 18, 18, 125))) {
            log::warn!("spotlight backdrop unavailable: {e}");
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = window;
        log::info!("spotlight backdrop: no blur on this platform, the page paints its own");
    }
}

/// Show the panel if hidden, hide it if shown. Everything is best-effort: a hotkey that
/// silently does nothing is better than one that can bring the process down.
pub fn toggle(app: &AppHandle) {
    crate::socket::end_pick();
    present(app, None);
}

pub fn present(app: &AppHandle, pick: Option<(&str, &str)>) {
    let Some(window) = app.get_webview_window(LABEL) else {
        log::error!("spotlight window missing");
        return;
    };
    if pick.is_none() && window.is_visible().unwrap_or(false) {
        let _ = window.hide();
        return;
    }
    // With every vault locked there is no index to search, so the panel would open, accept
    // typing, and answer "No matches" to everything — which is not what is happening. Send the
    // user where they can actually do something instead, since unlocking is the only next step
    // from here anyway.
    if crate::open_vaults::none() {
        crate::lifetime::show_main(app);
        return;
    }
    // Open collapsed. The webview clears its query on opening and will ask to grow if anything
    // matches; starting at the last size would flash an empty results area first.
    if let Ok(scale) = window.scale_factor() {
        if let Ok(size) = window.inner_size() {
            let width = size.to_logical::<f64>(scale).width;
            let height = *COLLAPSED.lock().unwrap();
            let _ = window.set_size(LogicalSize::new(width, height));
        }
    }
    position(app, &window);
    // GTK otherwise ignores the first focus request until the hidden panel has drawn.
    #[cfg(target_os = "linux")]
    let _ = window.set_focusable(true);
    let _ = window.show();
    let _ = window.set_focus();
    // Told rather than left to the webview's focus event, which did not fire again after Cmd+O
    // raised the vault window from the panel: the next open kept the old search.
    if let Some((token, host)) = pick {
        let detail = serde_json::json!({ "token":token, "host":host });
        let _ = window.eval(format!(
            r#"window.dispatchEvent(new CustomEvent("bramble:panel-shown", {{detail:{detail}}}))"#
        ));
    } else {
        let _ = window.eval(ANNOUNCE_SHOWN);
    }
}

/// Place the panel on the display the user is actually looking at, a little above centre.
///
/// `center()` alone is wrong twice over: it centres on whichever monitor the window happens
/// to already be on rather than the active one, and dead centre reads as low for something
/// you type into. Falls back to `center()` whenever the cursor or its monitor cannot be
/// resolved, so a headless or unusual display setup still gets a usable position.
fn position(app: &AppHandle, window: &WebviewWindow) {
    let fallback = || {
        let _ = window.center();
    };
    let (Ok(cursor), Ok(size)) = (app.cursor_position(), window.outer_size()) else {
        return fallback();
    };
    let Ok(Some(monitor)) = app.monitor_from_point(cursor.x, cursor.y) else {
        return fallback();
    };

    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let origin = area.position.to_logical::<f64>(scale);
    let work = area.size.to_logical::<f64>(scale);
    let panel = size.to_logical::<f64>(scale);

    let x = origin.x + (work.width - panel.width) / 2.0;
    // Golden-ish rather than centred: sits where the eye already is.
    let y = origin.y + (work.height - panel.height) * 0.28;
    log::info!(
        "spotlight position: cursor=({:.0},{:.0}) work={:.0}x{:.0}@({:.0},{:.0}) panel={:.0}x{:.0} -> ({:.0},{:.0})",
        cursor.x, cursor.y, work.width, work.height, origin.x, origin.y, panel.width, panel.height, x, y
    );
    *ANCHOR.lock().unwrap() = Some((x, y));
    let _ = window.set_position(LogicalPosition::new(x, y));
}

pub fn hide(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.hide();
    }
}

/// Dismiss from the webview (Escape). Hiding rather than closing keeps the window and its
/// React tree alive, so the next open is instant.
#[tauri::command]
pub fn spotlight_hide(app: AppHandle) {
    crate::socket::end_pick();
    hide(&app);
}

/// Track the content height, so the panel is a bare search field until there is something to
/// show and grows only as far as it needs.
///
/// This is the content-fitting the main window deliberately does not do, and the difference
/// is not inconsistency. A vault window that moves under you is wrong; a launcher that does
/// not is broken, because an empty results area is dead space the user has to look past.
/// The content here is also bounded and deterministic, which is what made it unworkable on
/// the main window's internally-scrolling screens.
/// Dismiss the panel and bring the vault window forward.
///
/// One command rather than two calls, because the order matters and it is easy to get wrong
/// from the other side: hiding the panel first lets macOS give focus to the window being
/// raised, where raising first leaves the panel on top of what the user just asked to see.
#[tauri::command]
pub fn spotlight_open_main(app: AppHandle) {
    hide(&app);
    crate::lifetime::show_main(&app);
}

/// Dismiss the panel, raise the vault window, and send it to one entry.
///
/// The route is asked for, not enforced: it goes through the app's own router, whose guards still
/// run.
#[tauri::command]
pub fn spotlight_open_entry(app: AppHandle, vault_id: String, id: String) {
    hide(&app);
    crate::lifetime::show_main(&app);
    if let Some(route) = entry_route(&vault_id, &id) {
        let _ = app.emit("navigate", route);
    }
}

/// Where the vault window goes for an entry the panel can list. None for any other id, so what
/// goes into the route is always an entry's.
fn entry_route(vault_id: &str, id: &str) -> Option<Value> {
    index_store::has(vault_id, id)
        .then(|| json!({ "href": format!("/vault/{id}"), "vaultId": vault_id }))
}

#[tauri::command]
pub fn spotlight_set_height(app: AppHandle, height: f64, collapsed: bool) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let target = height.clamp(MIN_HEIGHT, MAX_HEIGHT);
    if collapsed {
        *COLLAPSED.lock().unwrap() = target;
    }
    let Ok(scale) = window.scale_factor() else {
        return;
    };
    // Inner, as that is what `set_size` sets. Windows counts invisible resize borders in the outer
    // size, which never matched: each call widened the panel 16 px and its ResizeObserver looped.
    let current = match window.inner_size() {
        Ok(size) => size.to_logical::<f64>(scale),
        Err(_) => return,
    };
    if (current.height - target).abs() < 1.0 {
        return;
    }
    let _ = window.set_size(LogicalSize::new(current.width, target));
    // Re-pin the top-left. Without this the panel appears to crawl up the screen as it
    // grows, because the origin macOS keeps fixed is the opposite corner.
    if let Some((x, y)) = *ANCHOR.lock().unwrap() {
        let _ = window.set_position(LogicalPosition::new(x, y));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_vault_window_is_sent_only_to_entries_the_panel_can_list() {
        let _g = crate::pairing::test_lock();
        crate::open_vaults::close_all();
        crate::open_vaults::testing::open("personal");
        let entry = serde_json::from_value(json!({ "id": "e1" })).unwrap();
        index_store::set("personal", vec![entry]);

        assert_eq!(
            entry_route("personal", "e1"),
            Some(json!({ "href": "/vault/e1", "vaultId": "personal" }))
        );
        for id in [
            "e2",
            "",
            "e1/../../settings",
            "../settings?tab=sync",
            "new/login",
        ] {
            assert_eq!(entry_route("personal", id), None, "{id:?}");
        }
        assert_eq!(entry_route("family", "e1"), None);
        crate::open_vaults::close_all();
        assert_eq!(entry_route("personal", "e1"), None);
    }

    #[test]
    fn the_shortcut_defaults_turns_off_and_follows_a_choice() {
        assert_eq!(resolve(None).as_deref(), Some(HOTKEY));
        assert_eq!(resolve(Some(&json!(""))), None);
        assert_eq!(
            resolve(Some(&json!("Alt+Space"))).as_deref(),
            Some("Alt+Space")
        );
        // Not a string: whatever wrote it, the default is the safe reading.
        assert_eq!(resolve(Some(&json!(5))).as_deref(), Some(HOTKEY));
        // Nor one `check` refuses: the default comes back rather than a key taken from every app.
        assert_eq!(resolve(Some(&json!("KeyA"))).as_deref(), Some(HOTKEY));
        assert_eq!(
            resolve(Some(&json!("Shift+Space"))).as_deref(),
            Some(HOTKEY)
        );
    }

    #[test]
    fn a_shortcut_needs_cmd_ctrl_or_alt() {
        for refused in [
            "KeyA",
            "Space",
            "Enter",
            "Backspace",
            "Shift+KeyA",
            "Shift+Tab",
            "nope",
        ] {
            assert!(check(refused).is_err(), "{refused}");
        }
        for taken in [
            HOTKEY,
            "Alt+Space",
            "Ctrl+K",
            "Cmd+Shift+K",
            "Super+Digit1",
            "Alt+Shift+F2",
        ] {
            assert!(check(taken).is_ok(), "{taken}");
        }
    }
}
