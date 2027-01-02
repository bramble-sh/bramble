//! "Allow Screenshots for 10 Minutes" in the tray menu, and in the app menu on macOS.
//!
//! Screen sharing leaves a protected window out, so the switch in Settings can't be reached over
//! it. Menus are not part of the window. See docs/screen-capture-blocking.md.

use std::sync::Mutex;

use tauri::{
    menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu},
    AppHandle, Manager, Wry,
};

use crate::{
    i18n::t,
    screen_capture::{self, Offer},
};

const ALLOW: &str = "capture-allow";
const UNTIL: &str = "capture-until";
const BLOCK: &str = "capture-block";

enum Host {
    Tray(Menu<Wry>),
    App(Submenu<Wry>),
}

impl Host {
    fn insert(&self, item: &MenuItemKind<Wry>, at: usize) -> tauri::Result<()> {
        match self {
            Host::Tray(menu) => menu.insert(item, at),
            Host::App(menu) => menu.insert(item, at),
        }
    }

    fn remove(&self, item: &MenuItemKind<Wry>) -> tauri::Result<()> {
        match self {
            Host::Tray(menu) => menu.remove(item),
            Host::App(menu) => menu.remove(item),
        }
    }
}

/// One menu, where the items go in it, and the ones there now.
struct Slot {
    host: Host,
    at: usize,
    shown: Vec<MenuItemKind<Wry>>,
}

impl Slot {
    fn show(&mut self, app: &AppHandle, offer: Offer) -> tauri::Result<()> {
        for item in self.shown.drain(..) {
            self.host.remove(&item)?;
        }
        let item = |id: &str, text: String, enabled: bool| {
            MenuItem::with_id(app, id, text, enabled, None::<&str>).map(MenuItemKind::MenuItem)
        };
        let mut items = match offer {
            Offer::Nothing => return Ok(()),
            Offer::Pause => vec![item(ALLOW, t("capture.allow"), true)?],
            Offer::Resume(until) => vec![
                item(
                    UNTIL,
                    t("capture.allowed_until").replace("{time}", &clock(until)),
                    false,
                )?,
                item(BLOCK, t("capture.block"), true)?,
            ],
        };
        // In the tray they are a group of their own; the app menu has a separator below already.
        if matches!(self.host, Host::Tray(_)) {
            items.push(MenuItemKind::Predefined(PredefinedMenuItem::separator(
                app,
            )?));
        }
        for (i, item) in items.into_iter().enumerate() {
            self.host.insert(&item, self.at + i)?;
            self.shown.push(item);
        }
        Ok(())
    }
}

/// Only ever locked on the main thread: a menu call from another thread waits for the main one,
/// which would deadlock against a second refresh.
struct Slots(Mutex<Vec<Slot>>);

/// Take over the place at `at` in the tray's menu, and the one below "Check for Updates…" in the
/// app menu where there is one.
pub fn install(app: &AppHandle, tray: &Menu<Wry>, at: usize) {
    if !screen_capture::screen_capture_available() {
        return;
    }
    let mut slots = vec![Slot {
        host: Host::Tray(tray.clone()),
        at,
        shown: Vec::new(),
    }];
    slots.extend(app_menu_slot(app));
    app.manage(Slots(Mutex::new(slots)));
    refresh(app);
}

/// None off macOS, which has no app menu.
fn app_menu_slot(app: &AppHandle) -> Option<Slot> {
    let menu = app.menu()?.items().ok()?.first()?.as_submenu()?.clone();
    let items = menu.items().ok()?;
    // Under About where the package manager owns updates and there is no such item.
    let above = items
        .iter()
        .position(|item| item.id().as_ref() == crate::menu::CHECK_FOR_UPDATES)
        .unwrap_or(0);
    Some(Slot {
        host: Host::App(menu),
        at: above + 1,
        shown: Vec::new(),
    })
}

/// Bring both menus in line with the setting and the pause.
pub fn refresh(app: &AppHandle) {
    let handle = app.clone();
    let queued = app.run_on_main_thread(move || {
        let Some(slots) = handle.try_state::<Slots>() else {
            return;
        };
        let offer = screen_capture::current_offer(&handle);
        let mut slots = slots.0.lock().unwrap_or_else(|e| e.into_inner());
        for slot in slots.iter_mut() {
            if let Err(e) = slot.show(&handle, offer) {
                log::warn!("screen capture: menu not updated: {e}");
            }
        }
    });
    if let Err(e) = queued {
        log::warn!("screen capture: menus not updated: {e}");
    }
}

/// Called from the tray's handler alone: Tauri sends every menu's events to every handler, so a
/// second caller would act twice.
pub fn on_event(app: &AppHandle, id: &str) {
    match id {
        ALLOW => screen_capture::pause_from_menu(app),
        BLOCK => screen_capture::end_pause(app),
        _ => {}
    }
}

/// `ms` since the epoch as the clock reads it here, in the user's own format.
#[cfg(target_os = "macos")]
fn clock(ms: u64) -> String {
    use objc2_foundation::{NSDate, NSDateFormatter, NSDateFormatterStyle};
    let date = NSDate::dateWithTimeIntervalSince1970(ms as f64 / 1000.0);
    NSDateFormatter::localizedStringFromDate_dateStyle_timeStyle(
        &date,
        NSDateFormatterStyle::NoStyle,
        NSDateFormatterStyle::ShortStyle,
    )
    .to_string()
}

#[cfg(windows)]
fn clock(ms: u64) -> String {
    use windows_sys::Win32::{
        Foundation::{FILETIME, SYSTEMTIME},
        Globalization::{GetTimeFormatEx, TIME_NOSECONDS},
        System::Time::{FileTimeToSystemTime, SystemTimeToTzSpecificLocalTime},
    };
    // FILETIME counts 100 ns steps from 1601.
    let ticks = (ms + 11_644_473_600_000) * 10_000;
    let file = FILETIME {
        dwLowDateTime: ticks as u32,
        dwHighDateTime: (ticks >> 32) as u32,
    };
    let mut utc = SYSTEMTIME::default();
    let mut local = SYSTEMTIME::default();
    let mut text = [0u16; 80];
    // SAFETY: every pointer is to a local that outlives the call, or null where the API takes
    // null for the current time zone, the user's locale and its own format.
    let len = unsafe {
        if FileTimeToSystemTime(&file, &mut utc) == 0
            || SystemTimeToTzSpecificLocalTime(std::ptr::null(), &utc, &mut local) == 0
        {
            0
        } else {
            GetTimeFormatEx(
                std::ptr::null(),
                TIME_NOSECONDS,
                &local,
                std::ptr::null(),
                text.as_mut_ptr(),
                text.len() as i32,
            )
        }
    };
    // The length counts the closing NUL.
    String::from_utf16_lossy(&text[..(len.max(1) - 1) as usize])
}

/// Never shown: nothing blocks here, so there is no pause to name.
#[cfg(not(any(target_os = "macos", windows)))]
fn clock(_ms: u64) -> String {
    String::new()
}

#[cfg(all(test, any(target_os = "macos", windows)))]
mod tests {
    use super::clock;

    #[test]
    fn the_clock_reads_minutes_and_no_seconds() {
        // 00:34:56 UTC. Time zones off by a half or a quarter hour move the minutes.
        let text = clock(1_798_331_696_000);
        assert!(
            ["34", "04", "19", "49"].iter().any(|m| text.contains(m)),
            "{text}"
        );
        assert!(!text.contains("56"), "{text}");
    }
}
