//! The vault window's size and place across launches (#303).
//!
//! Saved when the window goes away (a close, Hide to tray, a quit), not on every resize event,
//! which arrives per frame during a drag. Restored by building the window at those bounds (see
//! `lifetime::build_main`) rather than resizing it after: the window is visible from creation, so
//! a resize would show as a jump at every launch.
//!
//! The size is the open vault's. The lock screen keeps the default size, at the saved place, and
//! the window takes the saved size once a vault is open and gives it back when it locks (see
//! `window_vault_shown`). Resizing the lock screen moves nothing but its place.
//!
//! Logical pixels, so a window saved on a 2x screen comes back the same size on a 1x one. A place is
//! kept only while a screen still shows it, or a window saved on an unplugged monitor would come
//! back where nobody can reach it. Wayland neither reports a position nor takes one, so there it is
//! the size alone.

use std::{
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};

use serde::{Deserialize, Serialize};
use tauri::{
    utils::config::WindowConfig, AppHandle, LogicalPosition, LogicalSize, Manager, Monitor,
    WebviewWindow,
};

const FILE: &str = "window.json";

/// Whether the window shows an open vault rather than the lock screen, as the webview reports it.
static VAULT_SHOWN: AtomicBool = AtomicBool::new(false);

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct Bounds {
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    /// The size above is the one it had before, to come back to when it is un-maximised.
    #[serde(default)]
    pub maximized: bool,
}

/// A screen's usable area (without the menu bar, Dock or taskbar), in logical pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Area {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Area {
    fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x < self.x + self.width && y >= self.y && y < self.y + self.height
    }
}

/// Where the saved window can go on these screens, the primary first.
///
/// The place stands if a screen still shows the middle of its title bar, which is what someone
/// needs to drag it. The size is cut to fit that screen (or the primary one, centred), and the
/// place moved in so all of it shows.
pub fn fit(saved: Bounds, min: (f64, f64), areas: &[Area]) -> Bounds {
    let placed = match (saved.x, saved.y) {
        (Some(x), Some(y)) => areas
            .iter()
            .find(|a| a.contains(x + saved.width / 2.0, y + 8.0)),
        _ => None,
    };
    let screen = placed.or(areas.first());
    let width = screen
        .map_or(saved.width, |a| saved.width.min(a.width))
        .max(min.0);
    let height = screen
        .map_or(saved.height, |a| saved.height.min(a.height))
        .max(min.1);
    let (x, y) = match (placed, saved.x, saved.y) {
        (Some(a), Some(x), Some(y)) => (
            Some(x.min(a.x + a.width - width).max(a.x)),
            Some(y.min(a.y + a.height - height).max(a.y)),
        ),
        _ => (None, None),
    };
    Bounds {
        width,
        height,
        x,
        y,
        maximized: saved.maximized,
    }
}

/// The bounds the window should have: the saved ones for an open vault, the default size at the
/// saved place for the lock screen.
pub fn wanted(saved: Bounds, vault_shown: bool, default: (f64, f64)) -> Bounds {
    if vault_shown {
        return saved;
    }
    Bounds {
        width: default.0,
        height: default.1,
        maximized: false,
        ..saved
    }
}

/// What the window looks like now, as `save` reads it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Seen {
    /// The screen's size, which says nothing about the size it should come back at.
    Maximized,
    Normal(Bounds),
}

/// What to write, given what the window looks like now and what is kept already (or the default).
/// The lock screen moves the place and nothing else.
pub fn to_keep(vault_shown: bool, seen: Seen, kept: Bounds) -> Option<Bounds> {
    match (vault_shown, seen) {
        (true, Seen::Normal(now)) => Some(now),
        (true, Seen::Maximized) => Some(Bounds {
            maximized: true,
            ..kept
        }),
        (false, Seen::Normal(now)) => Some(Bounds {
            x: now.x,
            y: now.y,
            ..kept
        }),
        (false, Seen::Maximized) => None,
    }
}

/// Build the window config at the saved bounds, if there are any that still make sense.
pub fn apply(app: &AppHandle, config: &mut WindowConfig) {
    // A window rebuilt after a close (Wayland) opens on the lock screen when the vault it showed
    // has locked since.
    if !crate::autolock::vault_on_screen() {
        VAULT_SHOWN.store(false, Ordering::SeqCst);
    }
    let Some(saved) = load(app) else { return };
    let saved = wanted(
        saved,
        VAULT_SHOWN.load(Ordering::SeqCst),
        (config.width, config.height),
    );
    let min = (
        config.min_width.unwrap_or(0.0),
        config.min_height.unwrap_or(0.0),
    );
    let fitted = fit(saved, min, &screens(app));
    config.width = fitted.width;
    config.height = fitted.height;
    config.maximized = fitted.maximized;
    if let (Some(x), Some(y)) = (fitted.x, fitted.y) {
        config.x = Some(x);
        config.y = Some(y);
        config.center = false;
    }
}

/// The webview opened a vault (`shown`) or went back to the lock screen. The window takes the
/// saved size, or gives it back for the default one, keeping its place. The vault's size is saved
/// on the way out, as a close would.
#[tauri::command]
pub fn window_vault_shown(window: WebviewWindow, shown: bool) {
    if window.label() != crate::lifetime::MAIN || VAULT_SHOWN.load(Ordering::SeqCst) == shown {
        return;
    }
    if !shown {
        save(&window);
    }
    VAULT_SHOWN.store(shown, Ordering::SeqCst);
    resize(&window, shown);
}

fn resize(window: &WebviewWindow, vault_shown: bool) {
    // Full screen is the user's to leave.
    if window.is_fullscreen().unwrap_or(false) {
        return;
    }
    let app = window.app_handle();
    let Some(config) = main_config(app) else {
        return;
    };
    let target = if vault_shown {
        match load(app) {
            Some(saved) => saved,
            None => return,
        }
    } else {
        wanted(
            load(app).unwrap_or_else(|| config_bounds(config)),
            false,
            (config.width, config.height),
        )
    };
    if target.maximized {
        let _ = window.maximize();
        return;
    }
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    }
    let place = place_of(window);
    let here = Bounds {
        x: place.map(|p| p.0),
        y: place.map(|p| p.1),
        ..target
    };
    let min = (
        config.min_width.unwrap_or(0.0),
        config.min_height.unwrap_or(0.0),
    );
    let fitted = fit(here, min, &screens(app));
    #[cfg(target_os = "macos")]
    if animate(window, here, fitted) {
        return;
    }
    let _ = window.set_size(LogicalSize::new(fitted.width, fitted.height));
    if let (Some(x), Some(y)) = (fitted.x, fitted.y) {
        if (Some(x), Some(y)) != (here.x, here.y) {
            let _ = window.set_position(LogicalPosition::new(x, y));
        }
    }
}

/// How long the resize on lock and unlock takes on macOS: enough to read as the window growing,
/// short enough not to hold up the vault. AppKit's own window animation (`animate: YES`) takes
/// 0.2 s per 150 points of change, so about half a second from 660x700 to 1000x850.
#[cfg(target_os = "macos")]
const RESIZE_SECONDS: f64 = 0.15;

/// Animate from `from` to `to` (logical, top-left placed) rather than jump. The other platforms
/// have no window animation to ask for, and stepping the size by hand looks worse than the jump.
#[cfg(target_os = "macos")]
fn animate(window: &WebviewWindow, from: Bounds, to: Bounds) -> bool {
    use objc2_app_kit::{NSAnimatablePropertyContainer, NSAnimationContext, NSWindow};
    use objc2_foundation::{NSPoint, NSRect, NSSize};

    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let Ok(ptr) = target.ns_window() else { return };
            // SAFETY: the live NSWindow behind this handle, on the main thread.
            let ns_window = unsafe { &*ptr.cast::<NSWindow>() };
            let now = ns_window.frame();
            let size = ns_window
                .frameRectForContentRect(NSRect::new(
                    NSPoint::new(0.0, 0.0),
                    NSSize::new(to.width, to.height),
                ))
                .size;
            let moved = |t: Option<f64>, f: Option<f64>| t.zip(f).map_or(0.0, |(t, f)| t - f);
            // AppKit counts y up from the bottom of the screen; Bounds count down from the top.
            let top = now.origin.y + now.size.height - moved(to.y, from.y);
            let frame = NSRect::new(
                NSPoint::new(now.origin.x + moved(to.x, from.x), top - size.height),
                size,
            );
            NSAnimationContext::beginGrouping();
            NSAnimationContext::currentContext().setDuration(RESIZE_SECONDS);
            ns_window.animator().setFrame_display(frame, true);
            NSAnimationContext::endGrouping();
        })
        .is_ok()
}

/// Remember where the window is now. Not while minimised or full screen, where its size says
/// nothing about the window someone arranged.
pub fn save(window: &WebviewWindow) {
    if window.is_minimized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
        return;
    }
    let app = window.app_handle();
    let seen = if window.is_maximized().unwrap_or(false) {
        Seen::Maximized
    } else {
        let (Ok(scale), Ok(size)) = (window.scale_factor(), window.inner_size()) else {
            return;
        };
        // A window on its way out can report nothing, which must not replace what it had.
        if size.width == 0 || size.height == 0 {
            return;
        }
        let size = size.to_logical::<f64>(scale);
        let place = place_of(window);
        Seen::Normal(Bounds {
            width: size.width,
            height: size.height,
            x: place.map(|p| p.0),
            y: place.map(|p| p.1),
            maximized: false,
        })
    };
    let Some(kept) = load(app).or_else(|| main_config(app).map(config_bounds)) else {
        return;
    };
    let Some(bounds) = to_keep(VAULT_SHOWN.load(Ordering::SeqCst), seen, kept) else {
        return;
    };
    if let Err(e) = write(app, &bounds) {
        log::warn!("window bounds not saved: {e}");
    }
}

/// The window's top-left corner in logical pixels. Wayland neither reports one nor takes one.
fn place_of(window: &WebviewWindow) -> Option<(f64, f64)> {
    if crate::lifetime::wayland() {
        return None;
    }
    let scale = window.scale_factor().ok()?;
    let p = window.outer_position().ok()?.to_logical::<f64>(scale);
    Some((p.x, p.y))
}

/// Every screen's usable area, the primary first.
fn screens(app: &AppHandle) -> Vec<Area> {
    let primary = app.primary_monitor().ok().flatten();
    let mut monitors = app.available_monitors().unwrap_or_default();
    if let Some(p) = &primary {
        monitors.sort_by_key(|m| m.position() != p.position());
    }
    monitors.iter().map(area_of).collect()
}

fn area_of(m: &Monitor) -> Area {
    let scale = m.scale_factor();
    let work = m.work_area();
    Area {
        x: f64::from(work.position.x) / scale,
        y: f64::from(work.position.y) / scale,
        width: f64::from(work.size.width) / scale,
        height: f64::from(work.size.height) / scale,
    }
}

fn main_config(app: &AppHandle) -> Option<&WindowConfig> {
    app.config()
        .app
        .windows
        .iter()
        .find(|w| w.label == crate::lifetime::MAIN)
}

fn config_bounds(config: &WindowConfig) -> Bounds {
    Bounds {
        width: config.width,
        height: config.height,
        x: None,
        y: None,
        maximized: false,
    }
}

fn path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join(FILE))
}

fn load(app: &AppHandle) -> Option<Bounds> {
    let text = std::fs::read_to_string(path(app)?).ok()?;
    let b: Bounds = serde_json::from_str(&text).ok()?;
    let finite = [Some(b.width), Some(b.height), b.x, b.y]
        .into_iter()
        .flatten()
        .all(f64::is_finite);
    (finite && b.width > 0.0 && b.height > 0.0).then_some(b)
}

fn write(app: &AppHandle, bounds: &Bounds) -> Result<(), String> {
    let path = path(app).ok_or("no config dir")?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    let json = serde_json::to_string(bounds).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: (f64, f64) = (420.0, 420.0);
    const LAPTOP: Area = Area {
        x: 0.0,
        y: 25.0,
        width: 1440.0,
        height: 875.0,
    };
    const RIGHT: Area = Area {
        x: 1440.0,
        y: 0.0,
        width: 1920.0,
        height: 1080.0,
    };

    fn at(width: f64, height: f64, x: f64, y: f64) -> Bounds {
        Bounds {
            width,
            height,
            x: Some(x),
            y: Some(y),
            maximized: false,
        }
    }

    #[test]
    fn keeps_a_window_where_it_was() {
        let saved = at(800.0, 900.0, 1600.0, 40.0);
        assert_eq!(fit(saved, MIN, &[LAPTOP, RIGHT]), saved);
    }

    #[test]
    fn centres_a_window_whose_screen_is_gone() {
        let fitted = fit(at(800.0, 700.0, 1600.0, 40.0), MIN, &[LAPTOP]);
        assert_eq!((fitted.x, fitted.y), (None, None));
        assert_eq!((fitted.width, fitted.height), (800.0, 700.0));
    }

    #[test]
    fn shrinks_to_a_smaller_screen_and_moves_in_to_show_all_of_it() {
        let fitted = fit(at(1000.0, 1050.0, 900.0, 30.0), MIN, &[LAPTOP]);
        assert_eq!((fitted.width, fitted.height), (1000.0, 875.0));
        assert_eq!((fitted.x, fitted.y), (Some(440.0), Some(25.0)));
    }

    #[test]
    fn never_goes_below_the_minimum() {
        let fitted = fit(at(200.0, 100.0, 10.0, 30.0), MIN, &[LAPTOP]);
        assert_eq!((fitted.width, fitted.height), (420.0, 420.0));
    }

    #[test]
    fn takes_the_size_alone_without_a_place() {
        let saved = Bounds {
            width: 700.0,
            height: 800.0,
            x: None,
            y: None,
            maximized: true,
        };
        assert_eq!(fit(saved, MIN, &[LAPTOP]), saved);
    }

    #[test]
    fn the_lock_screen_takes_the_default_size_at_the_saved_place() {
        let saved = Bounds {
            maximized: true,
            ..at(1000.0, 900.0, 300.0, 40.0)
        };
        assert_eq!(wanted(saved, true, (660.0, 700.0)), saved);
        assert_eq!(
            wanted(saved, false, (660.0, 700.0)),
            at(660.0, 700.0, 300.0, 40.0)
        );
    }

    #[test]
    fn the_open_vault_keeps_its_size() {
        let kept = at(1000.0, 900.0, 300.0, 40.0);
        let now = at(1200.0, 800.0, 100.0, 50.0);
        assert_eq!(to_keep(true, Seen::Normal(now), kept), Some(now));
        assert_eq!(
            to_keep(true, Seen::Maximized, kept),
            Some(Bounds {
                maximized: true,
                ..kept
            })
        );
    }

    #[test]
    fn the_lock_screen_keeps_only_its_place() {
        let kept = at(1000.0, 900.0, 300.0, 40.0);
        assert_eq!(
            to_keep(false, Seen::Normal(at(500.0, 500.0, 100.0, 50.0)), kept),
            Some(at(1000.0, 900.0, 100.0, 50.0))
        );
        assert_eq!(to_keep(false, Seen::Maximized, kept), None);
    }

    #[test]
    fn reads_a_file_without_a_place() {
        let b: Bounds = serde_json::from_str(r#"{"width":700,"height":800}"#).unwrap();
        assert_eq!((b.x, b.maximized), (None, false));
    }
}
