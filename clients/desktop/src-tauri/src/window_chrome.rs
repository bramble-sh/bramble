use serde_json::Value;
use tauri::AppHandle;

use crate::{storage, storage::ops};

const PREF: &str = "pref.windowTitleBar";

fn custom_enabled(stored: Option<&Value>) -> bool {
    !matches!(stored, Some(Value::Bool(false)))
}

pub fn is_custom(app: &AppHandle) -> bool {
    custom_enabled(
        storage::data_dir(app)
            .ok()
            .and_then(|root| ops::get_meta(&root, PREF).ok().flatten())
            .as_ref(),
    )
}

pub fn apply_config(app: &AppHandle, config: &mut tauri::utils::config::WindowConfig) {
    #[cfg(target_os = "windows")]
    {
        // Applied before build so tao computes undecorated insets directly (set_decorations after
        // build keeps the outer height via SWP_NOSIZE and grows saved window bounds each launch).
        // tao keeps WS_CAPTION and WS_THICKFRAME, so resize, rounding, shadow and snap stay native.
        config.decorations = !is_custom(app);
    }
    #[cfg(target_os = "macos")]
    {
        if is_custom(app) {
            config.title_bar_style = tauri::TitleBarStyle::Overlay;
            config.hidden_title = true;
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = (app, config);
    }
}

#[tauri::command]
pub fn window_title_bar_get(app: AppHandle) -> bool {
    is_custom(&app)
}

#[tauri::command]
pub fn window_title_bar_set(app: AppHandle, custom: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use tauri::Manager;
        if let Some(window) = app.get_webview_window(crate::lifetime::MAIN) {
            window.set_decorations(!custom).map_err(|e| e.to_string())?;
        }
    }
    let root = storage::data_dir(&app)?;
    ops::set_meta(&root, PREF.to_string(), Value::Bool(custom))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn defaults_to_custom_when_absent_or_true() {
        assert!(custom_enabled(None));
        assert!(custom_enabled(Some(&json!(true))));
        assert!(custom_enabled(Some(&json!("false"))));
    }

    #[test]
    fn disables_only_when_stored_false() {
        assert!(!custom_enabled(Some(&json!(false))));
    }
}
