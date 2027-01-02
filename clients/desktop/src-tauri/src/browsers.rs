//! Every browser the desktop app can link to, and where each keeps what linking needs. This is the
//! one place to add a browser: `manifest.rs` installs from these tables.
//!
//! Check a new row's folder and registry key in the browser's own source, or on a machine that has
//! it. A wrong one looks installed, and the browser only says that the host was not found.
//!
//! Not here on purpose: Chromium browsers installed as a Snap or a Flatpak (Vivaldi's snap, for
//! one). Their sandbox can't start the proxy and Chromium has no portal for it, so a manifest
//! would not help. Firefox has one, which is why its Snap and Flatpak folders are listed.

/// Which extensions a host manifest admits. Chromium goes by origin and Firefox by add-on id, each
/// under its own key.
#[derive(Clone, Copy)]
pub enum Schema {
    Chromium,
    Firefox,
    /// Both keys in one file, for a browser that runs Chrome and Firefox extensions alike.
    Both,
}

/// A browser that reads Chromium's host manifests. Its folder answers "is it installed", and on
/// macOS and Linux the manifest goes inside it.
#[allow(dead_code)] // Each platform reads only its own column.
pub struct Chromium {
    pub name: &'static str,
    /// Under `~/Library/Application Support`.
    pub macos: Option<&'static str>,
    /// Under `$XDG_CONFIG_HOME`, which is `~/.config` unless set.
    pub linux: Option<&'static str>,
    /// Under `%LOCALAPPDATA%`, then the registry key the browser READS, which is rarely one named
    /// after it: Chromium compiles in Chrome's for every Chrome channel and every fork
    /// (launch_context_win.cc), and only Chromium itself and Edge have their own. Under any other
    /// key the browser says the host was not found, with a correct-looking entry sitting right there.
    pub windows: Option<(&'static str, &'static str)>,
}

const CHROME_KEY: &str = r"Software\Google\Chrome";

pub const CHROMIUM: &[Chromium] = &[
    Chromium {
        name: "Chrome",
        macos: Some("Google/Chrome"),
        linux: Some("google-chrome"),
        windows: Some((r"Google\Chrome\User Data", CHROME_KEY)),
    },
    Chromium {
        name: "Chrome Beta",
        macos: Some("Google/Chrome Beta"),
        linux: Some("google-chrome-beta"),
        windows: Some((r"Google\Chrome Beta\User Data", CHROME_KEY)),
    },
    Chromium {
        name: "Chrome Dev",
        macos: None,
        // The package's own name for the channel.
        linux: Some("google-chrome-unstable"),
        windows: Some((r"Google\Chrome Dev\User Data", CHROME_KEY)),
    },
    Chromium {
        name: "Chrome Canary",
        macos: Some("Google/Chrome Canary"),
        linux: None,
        // "SxS" is Chrome's own name for a side-by-side install, not a typo.
        windows: Some((r"Google\Chrome SxS\User Data", CHROME_KEY)),
    },
    Chromium {
        name: "Chromium",
        macos: Some("Chromium"),
        linux: Some("chromium"),
        windows: Some((r"Chromium\User Data", r"Software\Chromium")),
    },
    Chromium {
        name: "Brave",
        macos: Some("BraveSoftware/Brave-Browser"),
        linux: Some("BraveSoftware/Brave-Browser"),
        windows: Some((r"BraveSoftware\Brave-Browser\User Data", CHROME_KEY)),
    },
    Chromium {
        name: "Brave Beta",
        macos: None,
        linux: Some("BraveSoftware/Brave-Browser-Beta"),
        windows: Some((r"BraveSoftware\Brave-Browser-Beta\User Data", CHROME_KEY)),
    },
    Chromium {
        name: "Brave Origin",
        // Every Brave on macOS reads Chrome's folder, and creates it (brave_main_delegate.cc).
        macos: None,
        linux: Some("BraveSoftware/Brave-Origin"),
        windows: Some((r"BraveSoftware\Brave-Origin\User Data", CHROME_KEY)),
    },
    Chromium {
        name: "Brave Origin Beta",
        macos: None,
        linux: Some("BraveSoftware/Brave-Origin-Beta"),
        windows: Some((r"BraveSoftware\Brave-Origin-Beta\User Data", CHROME_KEY)),
    },
    Chromium {
        name: "Edge",
        macos: Some("Microsoft Edge"),
        linux: Some("microsoft-edge"),
        windows: Some((r"Microsoft\Edge\User Data", r"Software\Microsoft\Edge")),
    },
    Chromium {
        name: "Vivaldi",
        macos: Some("Vivaldi"),
        linux: Some("vivaldi"),
        windows: Some((r"Vivaldi\User Data", CHROME_KEY)),
    },
    Chromium {
        name: "Arc",
        macos: Some("Arc/User Data"),
        linux: None,
        windows: None,
    },
    Chromium {
        name: "Opera",
        macos: Some("com.operasoftware.Opera"),
        linux: Some("opera"),
        // Its profile is under roaming `%APPDATA%`, which this column can't say, and the key it
        // reads is not something to guess at: a wrong one writes into another vendor's tree. See
        // docs/desktop-port.md.
        windows: None,
    },
];

/// A browser that reads Firefox's host manifests, which are not kept with the profiles: they share
/// Mozilla's folder, or its registry key on Windows. These folders only answer "is it installed".
#[allow(dead_code)] // Each platform reads only its own column.
pub struct Firefox {
    pub name: &'static str,
    /// Under `~/Library/Application Support`.
    pub macos: Option<&'static str>,
    /// Under the home directory: the browser's own folder, then its Snap's and Flatpak's.
    pub linux: &'static [&'static str],
    /// Under `$XDG_CONFIG_HOME`, for a profile created there.
    pub linux_config: Option<&'static str>,
    /// Under roaming `%APPDATA%`, where Chromium's are local.
    pub windows: Option<&'static str>,
    /// Set for a browser that looks in its own folder as well as Mozilla's, or instead of it. That
    /// is the first folder listed.
    pub own_manifest: Option<Schema>,
}

#[cfg_attr(not(windows), allow(dead_code))]
pub const MOZILLA_KEY: &str = r"Software\Mozilla";

pub const FIREFOX: &[Firefox] = &[
    Firefox {
        name: "Firefox",
        macos: Some("Firefox"),
        linux: &[
            ".mozilla/firefox",
            "snap/firefox/common/.mozilla/firefox",
            ".var/app/org.mozilla.firefox",
        ],
        linux_config: Some("mozilla/firefox"),
        windows: Some(r"Mozilla\Firefox"),
        own_manifest: None,
    },
    Firefox {
        name: "Zen",
        macos: Some("zen"),
        linux: &[".zen", ".var/app/app.zen_browser.zen"],
        linux_config: None,
        windows: Some("zen"),
        own_manifest: None,
    },
    Firefox {
        name: "Floorp",
        macos: Some("Floorp"),
        linux: &[".floorp", ".var/app/one.ablaze.floorp"],
        linux_config: None,
        windows: Some("Floorp"),
        own_manifest: None,
    },
    Firefox {
        name: "Waterfox",
        macos: Some("Waterfox"),
        linux: &[".waterfox", ".var/app/net.waterfox.waterfox"],
        linux_config: None,
        windows: Some("Waterfox"),
        // Mozilla's folder only counts from 6.7.0 on (its NativeManifests.sys.mjs).
        own_manifest: Some(Schema::Firefox),
    },
    Firefox {
        name: "LibreWolf",
        macos: Some("librewolf"),
        linux: &[".librewolf", ".var/app/io.gitlab.librewolf-community"],
        linux_config: Some("librewolf"),
        windows: Some("librewolf"),
        own_manifest: None,
    },
    Firefox {
        name: "Orion",
        macos: Some("Orion"),
        linux: &[],
        linux_config: None,
        windows: None,
        // It reads Chrome's and Mozilla's folders too, but its own first (#244).
        own_manifest: Some(Schema::Both),
    },
];

/// The tables hold every platform's column, so these check all of them wherever they run.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::socket_addr::APP_IDENTIFIER;

    /// Each column's folders, by the root they are under.
    fn columns() -> Vec<(&'static str, Vec<&'static str>)> {
        let chromium = |f: fn(&Chromium) -> Option<&'static str>| CHROMIUM.iter().filter_map(f);
        let firefox = |f: fn(&Firefox) -> Option<&'static str>| FIREFOX.iter().filter_map(f);
        vec![
            (
                "macOS",
                chromium(|b| b.macos).chain(firefox(|b| b.macos)).collect(),
            ),
            (
                "Linux config",
                chromium(|b| b.linux)
                    .chain(firefox(|b| b.linux_config))
                    .collect(),
            ),
            (
                "Linux home",
                FIREFOX.iter().flat_map(|b| b.linux).copied().collect(),
            ),
            (
                "Windows local",
                chromium(|b| b.windows.map(|(folder, _)| folder)).collect(),
            ),
            ("Windows roaming", firefox(|b| b.windows).collect()),
        ]
    }

    #[test]
    fn every_folder_is_listed_once() {
        // A repeated folder would silently mean one browser overwrites another's manifest.
        for (column, mut folders) in columns() {
            folders.sort_unstable();
            let before = folders.len();
            folders.dedup();
            assert_eq!(folders.len(), before, "duplicate folder in {column}");
        }
    }

    #[test]
    fn every_folder_is_a_relative_path() {
        // A leading slash would make `root.join(..)` discard the root, which in a test writes
        // to a temp dir and in the app writes to somebody's real profile.
        for (column, folders) in columns() {
            for folder in folders {
                assert!(
                    !folder.starts_with(['/', '\\']) && !folder.contains(':'),
                    "{column}: {folder} is not relative"
                );
            }
        }
    }

    #[test]
    fn brave_origin_is_found_on_windows_too() {
        let origin = CHROMIUM.iter().find(|b| b.name == "Brave Origin").unwrap();
        let (folder, _) = origin.windows.expect("a Windows column");
        assert_eq!(folder, r"BraveSoftware\Brave-Origin\User Data");
    }

    /// Looks like a copy-paste error in the table, and isn't: see the comment on the column.
    #[test]
    fn every_browser_is_pointed_at_the_key_it_reads() {
        for browser in CHROMIUM {
            let Some((_, key)) = browser.windows else {
                continue;
            };
            let read = match browser.name {
                "Chromium" => r"Software\Chromium",
                "Edge" => r"Software\Microsoft\Edge",
                _ => r"Software\Google\Chrome",
            };
            assert_eq!(
                key, read,
                "{} never reads the key it is given",
                browser.name
            );
        }
    }

    /// hooks.nsh mirrors the registry keys by hand.
    #[test]
    fn the_uninstaller_knows_every_key_we_write() {
        let hooks = include_str!("../windows/hooks.nsh");
        let keys = CHROMIUM
            .iter()
            .filter_map(|b| Some((b.name, b.windows?.1)))
            .chain([("Firefox", MOZILLA_KEY)]);
        for (name, key) in keys {
            let expected = format!(r#""{key}\NativeMessagingHosts\{APP_IDENTIFIER}""#);
            assert!(
                hooks.contains(&expected),
                "hooks.nsh has no cleanup for {name}'s registry key ({expected})"
            );
        }
    }
}
