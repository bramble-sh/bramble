//! The app's windows show the app and nothing else.
//!
//! A link dropped on the window would otherwise load its page in place of the vault, in a window
//! that looks like Bramble's. The page gets no commands (no capability names a remote URL), but it
//! could ask for the master password. Links meant to leave the app open in the browser
//! (open-links.ts), so nothing here needs to.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Manager, Runtime, Url};

pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("navigation")
        .on_navigation(|webview, url| {
            let dev_url = if tauri::is_dev() {
                webview.config().build.dev_url.clone()
            } else {
                None
            };
            let allowed = is_app(url, dev_url.as_ref(), cfg!(windows));
            if !allowed {
                log::warn!("refused to load a {} URL in the window", url.scheme());
            }
            allowed
        })
        .build()
}

/// Whether `url` is the app's own: the dev server under `tauri dev`, else the `tauri` protocol,
/// which Windows serves as http://tauri.localhost (https with `useHttpsScheme`).
fn is_app(url: &Url, dev_url: Option<&Url>, windows: bool) -> bool {
    if let Some(dev) = dev_url {
        return url.origin() == dev.origin();
    }
    if windows {
        matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost")
    } else {
        url.scheme() == "tauri" && url.host_str() == Some("localhost")
    }
}

#[cfg(test)]
mod tests {
    use super::is_app;
    use tauri::Url;

    fn url(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn the_app_loads_on_each_platform() {
        assert!(is_app(&url("tauri://localhost/"), None, false));
        assert!(is_app(
            &url("tauri://localhost/spotlight.html"),
            None,
            false
        ));
        assert!(is_app(&url("http://tauri.localhost/"), None, true));
        assert!(is_app(
            &url("https://tauri.localhost/index.html"),
            None,
            true
        ));
        let dev = url("http://localhost:1420");
        assert!(is_app(&url("http://localhost:1420/"), Some(&dev), false));
        assert!(is_app(
            &url("http://localhost:1420/spotlight.html"),
            Some(&dev),
            true
        ));
    }

    #[test]
    fn nothing_else_does() {
        for (s, windows) in [
            ("https://example.com/", false),
            ("https://example.com/", true),
            ("http://tauri.localhost/", false),
            ("tauri://localhost/", true),
            ("https://tauri.localhost.example.com/", true),
            ("https://example.com/tauri.localhost", true),
            ("tauri://example.com/", false),
            ("file:///etc/passwd", false),
            ("data:text/html,<p>hi</p>", false),
            ("about:blank", false),
        ] {
            assert!(!is_app(&url(s), None, windows), "{s} on windows={windows}");
        }
        let dev = url("http://localhost:1420");
        for s in [
            "http://localhost:1421/",
            "https://localhost:1420/",
            "tauri://localhost/",
            "https://example.com/",
        ] {
            assert!(!is_app(&url(s), Some(&dev), false), "{s} under tauri dev");
        }
    }
}
