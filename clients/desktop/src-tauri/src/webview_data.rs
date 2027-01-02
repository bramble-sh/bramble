//! Form values WebView2 saved before `generalAutofillEnabled` went off (tauri.conf.json). The
//! setting stops new ones and leaves the old ones in the profile, so every start clears them.

use tauri::WebviewWindow;
use webview2_com::{
    ClearBrowsingDataCompletedHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Controller, ICoreWebView2Profile2, ICoreWebView2_13,
        COREWEBVIEW2_BROWSING_DATA_KINDS_GENERAL_AUTOFILL,
    },
};
use windows::core::Interface;

/// One window is enough: they share a profile. Only form values go; the app's local storage lives
/// in the same profile.
pub fn clear_saved_forms(window: &WebviewWindow) {
    let sent = window.with_webview(|webview| {
        if let Err(e) = clear(&webview.controller()) {
            log::warn!("saved form values not cleared: {e}");
        }
    });
    if let Err(e) = sent {
        log::warn!("saved form values not cleared: {e}");
    }
}

fn clear(controller: &ICoreWebView2Controller) -> windows::core::Result<()> {
    let done = ClearBrowsingDataCompletedHandler::create(Box::new(|result| {
        if let Err(e) = result {
            log::warn!("saved form values not cleared: {e}");
        }
        Ok(())
    }));
    // SAFETY: COM calls on the live controller, made on the webview's own thread by `with_webview`.
    unsafe {
        controller
            .CoreWebView2()?
            .cast::<ICoreWebView2_13>()?
            .Profile()?
            .cast::<ICoreWebView2Profile2>()?
            .ClearBrowsingData(COREWEBVIEW2_BROWSING_DATA_KINDS_GENERAL_AUTOFILL, &done)
    }
}
