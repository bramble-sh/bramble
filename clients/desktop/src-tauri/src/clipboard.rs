//! System clipboard writes and timed clears (see docs/desktop-port.md).

use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};

use tauri::AppHandle;
use zeroize::Zeroizing;

/// Tracks the latest successful copy and whether this process still owns it.
#[derive(Default)]
struct OwnershipState {
    active: u64,
    owned: u64,
}

impl OwnershipState {
    fn mark_written(&mut self, generation: u64) {
        self.active = generation;
        self.owned = generation;
    }

    fn mark_lost(&mut self, generation: u64) {
        if self.owned == generation {
            self.owned = 0;
        }
    }

    fn should_clear(&self, generation: u64) -> bool {
        self.active == generation && self.owned == generation
    }
}

static NEXT_GENERATION: AtomicU64 = AtomicU64::new(0);
static STATE: Mutex<OwnershipState> = Mutex::new(OwnershipState {
    active: 0,
    owned: 0,
});

fn next_generation() -> u64 {
    NEXT_GENERATION.fetch_add(1, Ordering::Relaxed) + 1
}

fn mark_written(generation: u64) {
    STATE.lock().unwrap().mark_written(generation);
}

#[cfg(target_os = "linux")]
fn mark_lost(generation: u64) {
    STATE.lock().unwrap().mark_lost(generation);
}

fn should_clear(generation: u64) -> bool {
    STATE.lock().unwrap().should_clear(generation)
}

fn validate_text(text: &str) -> Result<(), String> {
    if text.as_bytes().contains(&0) {
        return Err("clipboard text contains NUL byte".into());
    }
    #[cfg(target_os = "linux")]
    imp::text_len(text.len())?;
    Ok(())
}

#[cfg(target_os = "linux")]
mod imp {
    use std::{
        ffi::{c_char, c_int, c_uint, c_void},
        sync::{
            atomic::{AtomicBool, Ordering},
            mpsc, Arc, OnceLock,
        },
        thread::ThreadId,
        time::Duration,
    };

    use tauri::AppHandle;
    use zeroize::Zeroizing;

    use super::{mark_lost, mark_written, should_clear};

    static MAIN_THREAD: OnceLock<ThreadId> = OnceLock::new();

    const TARGET_TEXT: c_uint = 1;
    const TARGET_SECRET_HINT: c_uint = 2;
    const MAIN_THREAD_TIMEOUT: Duration = Duration::from_secs(5);

    #[repr(C)]
    struct GtkTargetEntry {
        target: *const c_char,
        flags: c_uint,
        info: c_uint,
    }

    // SAFETY: Each target pointer is a static NUL-terminated string literal.
    unsafe impl Sync for GtkTargetEntry {}

    const TARGETS: &[GtkTargetEntry] = &[
        GtkTargetEntry {
            target: c"UTF8_STRING".as_ptr(),
            flags: 0,
            info: TARGET_TEXT,
        },
        GtkTargetEntry {
            target: c"text/plain;charset=utf-8".as_ptr(),
            flags: 0,
            info: TARGET_TEXT,
        },
        GtkTargetEntry {
            target: c"x-kde-passwordManagerHint".as_ptr(),
            flags: 0,
            info: TARGET_SECRET_HINT,
        },
    ];

    struct OwnedSelection {
        generation: u64,
        bytes: Zeroizing<Vec<u8>>,
    }

    type GtkClipboardGetFunc = extern "C" fn(
        clipboard: *mut c_void,
        selection_data: *mut c_void,
        info: c_uint,
        user_data: *mut c_void,
    );
    type GtkClipboardClearFunc = extern "C" fn(clipboard: *mut c_void, user_data: *mut c_void);

    #[link(name = "gobject-2.0")]
    extern "C" {
        fn g_type_from_name(name: *const c_char) -> usize;
        fn g_type_check_instance_is_a(instance: *mut c_void, iface_type: usize) -> c_int;
    }

    #[link(name = "gdk-3")]
    extern "C" {
        fn gdk_display_get_default() -> *mut c_void;
        fn gdk_atom_intern_static_string(atom_name: *const c_char) -> *mut c_void;
        fn gdk_selection_owner_get_for_display(
            display: *mut c_void,
            selection: *mut c_void,
        ) -> *mut c_void;
    }

    #[link(name = "gtk-3")]
    extern "C" {
        fn gtk_clipboard_get_default(display: *mut c_void) -> *mut c_void;
        fn gtk_clipboard_set_with_data(
            clipboard: *mut c_void,
            targets: *const GtkTargetEntry,
            n_targets: c_uint,
            get_func: GtkClipboardGetFunc,
            clear_func: GtkClipboardClearFunc,
            user_data: *mut c_void,
        ) -> c_int;
        fn gtk_clipboard_clear(clipboard: *mut c_void);
        fn gtk_selection_data_set_text(
            selection_data: *mut c_void,
            str: *const c_char,
            len: c_int,
        ) -> c_int;
        fn gtk_selection_data_set(
            selection_data: *mut c_void,
            r#type: *mut c_void,
            format: c_int,
            data: *const u8,
            length: c_int,
        );
    }

    pub fn init() {
        let _ = MAIN_THREAD.set(std::thread::current().id());
    }

    fn default_display_and_clipboard() -> Result<(*mut c_void, *mut c_void), String> {
        let display = unsafe { gdk_display_get_default() };
        if display.is_null() {
            return Err("no default GDK display".into());
        }
        let clipboard = unsafe { gtk_clipboard_get_default(display) };
        if clipboard.is_null() {
            return Err("no default GTK clipboard".into());
        }
        Ok((display, clipboard))
    }

    fn is_x11_display(display: *mut c_void) -> bool {
        let x11_type = unsafe { g_type_from_name(c"GdkX11Display".as_ptr()) };
        x11_type != 0 && unsafe { g_type_check_instance_is_a(display, x11_type) != 0 }
    }

    /// On X11, query the server so a queued `SelectionClear` cannot let us wipe another app's copy.
    fn x11_still_owns_clipboard(display: *mut c_void) -> bool {
        if !is_x11_display(display) {
            return true;
        }
        let atom = unsafe { gdk_atom_intern_static_string(c"CLIPBOARD".as_ptr()) };
        !unsafe { gdk_selection_owner_get_for_display(display, atom) }.is_null()
    }

    fn is_main_thread() -> bool {
        MAIN_THREAD
            .get()
            .is_some_and(|&main_id| std::thread::current().id() == main_id)
    }

    fn run_on_gtk_main<T, F>(app: &AppHandle, f: F) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T, String> + Send + 'static,
    {
        if is_main_thread() {
            return f();
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancelled_for_main = Arc::clone(&cancelled);
        let (tx, rx) = mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            if !cancelled_for_main.load(Ordering::Acquire) {
                let _ = tx.send(f());
            }
        })
        .map_err(|e| format!("failed to dispatch clipboard operation: {e}"))?;
        match rx.recv_timeout(MAIN_THREAD_TIMEOUT) {
            Ok(res) => res,
            Err(_) => {
                cancelled.store(true, Ordering::Release);
                Err("clipboard main-thread task timed out".into())
            }
        }
    }

    pub(super) fn text_len(len: usize) -> Result<c_int, String> {
        c_int::try_from(len).map_err(|_| "clipboard text too large".to_string())
    }

    fn text_ptr(bytes: &[u8]) -> *const c_char {
        if bytes.is_empty() {
            c"".as_ptr()
        } else {
            bytes.as_ptr().cast::<c_char>()
        }
    }

    extern "C" fn on_clipboard_get(
        _clipboard: *mut c_void,
        selection_data: *mut c_void,
        info: c_uint,
        user_data: *mut c_void,
    ) {
        if selection_data.is_null() || user_data.is_null() {
            return;
        }
        let owned = unsafe { &*user_data.cast::<OwnedSelection>() };
        match info {
            TARGET_TEXT => {
                let Ok(len) = text_len(owned.bytes.len()) else {
                    return;
                };
                unsafe {
                    gtk_selection_data_set_text(selection_data, text_ptr(&owned.bytes), len);
                }
            }
            TARGET_SECRET_HINT => {
                const HINT: &[u8] = b"secret";
                let atom =
                    unsafe { gdk_atom_intern_static_string(c"x-kde-passwordManagerHint".as_ptr()) };
                unsafe {
                    gtk_selection_data_set(
                        selection_data,
                        atom,
                        8,
                        HINT.as_ptr(),
                        HINT.len() as c_int,
                    );
                }
            }
            _ => {}
        }
    }

    extern "C" fn on_clipboard_clear(_clipboard: *mut c_void, user_data: *mut c_void) {
        if user_data.is_null() {
            return;
        }
        let owned = unsafe { Box::from_raw(user_data.cast::<OwnedSelection>()) };
        mark_lost(owned.generation);
        drop(owned);
    }

    pub fn write_text(
        app: &AppHandle,
        mut text: Zeroizing<String>,
        generation: u64,
        clear_after: Option<Duration>,
    ) -> Result<(), String> {
        let bytes = Zeroizing::new(std::mem::take(&mut *text).into_bytes());
        let handle = app.clone();
        run_on_gtk_main(app, move || {
            let (_, clipboard) = default_display_and_clipboard()?;
            let payload = Box::into_raw(Box::new(OwnedSelection { generation, bytes }));
            // Omit `gtk_clipboard_set_can_store` so clipboard managers do not persist secrets.
            let ok = unsafe {
                gtk_clipboard_set_with_data(
                    clipboard,
                    TARGETS.as_ptr(),
                    TARGETS.len() as c_uint,
                    on_clipboard_get,
                    on_clipboard_clear,
                    payload.cast::<c_void>(),
                )
            };
            if ok == 0 {
                unsafe {
                    drop(Box::from_raw(payload));
                }
                return Err("failed to set GTK clipboard".into());
            }
            mark_written(generation);
            super::schedule_clear(&handle, generation, clear_after);
            Ok(())
        })
    }

    pub fn clear_if_owned(app: &AppHandle, generation: u64) {
        if !should_clear(generation) {
            return;
        }
        // Fire-and-forget so a timer thread cannot hang on shutdown.
        let _ = app.run_on_main_thread(move || {
            if !should_clear(generation) {
                return;
            }
            if let Ok((display, clipboard)) = default_display_and_clipboard() {
                if !x11_still_owns_clipboard(display) {
                    mark_lost(generation);
                    return;
                }
                unsafe {
                    gtk_clipboard_clear(clipboard);
                }
            }
        });
    }
}

#[cfg(not(target_os = "linux"))]
mod imp {
    use std::time::Duration;

    use tauri::AppHandle;
    use tauri_plugin_clipboard_manager::ClipboardExt;
    use zeroize::Zeroizing;

    use super::{mark_written, schedule_clear, should_clear};

    pub fn init() {}

    pub fn write_text(
        app: &AppHandle,
        text: Zeroizing<String>,
        generation: u64,
        clear_after: Option<Duration>,
    ) -> Result<(), String> {
        app.clipboard()
            .write_text(text.as_str())
            .map_err(|e| e.to_string())?;
        mark_written(generation);
        schedule_clear(app, generation, clear_after);
        Ok(())
    }

    pub fn clear_if_owned(app: &AppHandle, generation: u64) {
        if should_clear(generation) {
            let _ = app.clipboard().clear();
        }
    }
}

fn schedule_clear(app: &AppHandle, generation: u64, clear_after: Option<Duration>) {
    if let Some(delay) = clear_after.filter(|d| !d.is_zero()) {
        let handle = app.clone();
        thread::spawn(move || {
            thread::sleep(delay);
            if should_clear(generation) {
                imp::clear_if_owned(&handle, generation);
            }
        });
    }
}

pub fn init() {
    imp::init();
}

/// Write `text` to the clipboard and clear it after `clear_after` if still owned.
pub fn write_text(
    app: &AppHandle,
    text: String,
    clear_after: Option<Duration>,
) -> Result<(), String> {
    let text = Zeroizing::new(text);
    validate_text(&text)?;
    let generation = next_generation();
    imp::write_text(app, text, generation, clear_after)
}

#[tauri::command]
pub fn clipboard_write(
    app: AppHandle,
    text: String,
    clear_after_ms: Option<u64>,
) -> Result<(), String> {
    write_text(&app, text, clear_after_ms.map(Duration::from_millis))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_embedded_nul_bytes() {
        assert!(validate_text("plain-secret").is_ok());
        assert!(validate_text("").is_ok());
        assert!(validate_text("test\0extra").is_err());
        assert!(validate_text("\0").is_err());
    }

    #[test]
    fn only_latest_copy_clears() {
        let mut state = OwnershipState::default();
        state.mark_written(1);
        assert!(state.should_clear(1));

        state.mark_written(2);
        assert!(!state.should_clear(1));
        assert!(state.should_clear(2));
    }

    #[test]
    fn failed_copy_keeps_previous_clear() {
        let mut state = OwnershipState::default();
        state.mark_written(1);
        // Generation 2 failed before mark_written was called.
        assert!(state.should_clear(1));
        assert!(!state.should_clear(2));
    }

    #[test]
    fn lost_ownership_skips_clear() {
        let mut state = OwnershipState::default();
        state.mark_written(1);
        state.mark_lost(1);
        assert!(!state.should_clear(1));

        // Late loss callback from an older generation does not clear a newer copy.
        state.mark_written(2);
        state.mark_lost(1);
        assert!(state.should_clear(2));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn text_len_checks_c_int_bounds() {
        use std::ffi::c_int;
        assert_eq!(imp::text_len(0).unwrap(), 0);
        assert_eq!(imp::text_len(42).unwrap(), 42);
        assert_eq!(imp::text_len(c_int::MAX as usize).unwrap(), c_int::MAX);
        assert!(imp::text_len((c_int::MAX as usize) + 1).is_err());
    }
}
