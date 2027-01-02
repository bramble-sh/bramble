//! Which commands each window may call, this crate's and Tauri's and its plugins', asked of the
//! ACL this build resolved (build.rs names every command of this crate; capabilities/ grants them
//! per window), the way the app asks it for each call.

use std::{collections::BTreeMap, path::Path};
use tauri::ipc::{Origin, RuntimeAuthority};
use tauri::utils::{
    acl::{capability::Capability, manifest::Manifest, resolved::Resolved, APP_ACL_KEY},
    platform::Target,
};

/// What the quick-access panel calls: spotlight.tsx, and activity.ts.
const PANEL: &[&str] = &[
    "autolock_touch",
    "spotlight_active_tab",
    "spotlight_copy_password",
    "spotlight_copy_totp",
    "spotlight_hide",
    "spotlight_open_entry",
    "spotlight_open_main",
    "spotlight_request_fill",
    "spotlight_search",
    "spotlight_set_height",
];

/// What the vault window's code calls of Tauri and its plugins, which src/capabilities.test.ts
/// works out from that code. The panel calls none.
const MAIN_PLUGINS: &[&str] = &[
    "plugin:app|version",
    "plugin:clipboard-manager|clear",
    "plugin:clipboard-manager|write_text",
    "plugin:dialog|message",
    "plugin:event|emit",
    "plugin:event|listen",
    "plugin:event|unlisten",
    "plugin:log|log",
    "plugin:process|restart",
    "plugin:updater|check",
    "plugin:window|is_focused",
];

/// The app's ACL, as it is built into the binary.
struct Acl {
    authority: RuntimeAuthority,
    /// Every command Tauri and the plugins name in it.
    plugin_commands: Vec<String>,
    /// Whether the app's own commands are checked at all. Tauri runs every one for every window
    /// when the app names none (tauri 2.12 webview/mod.rs, `has_app_acl_manifest`).
    checks_app_commands: bool,
}

impl Acl {
    fn built() -> Self {
        let acl: BTreeMap<String, Manifest> = serde_json::from_str(include_str!(concat!(
            env!("OUT_DIR"),
            "/acl-manifests.json"
        )))
        .unwrap();
        let capabilities: BTreeMap<String, Capability> =
            serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/capabilities.json")))
                .unwrap();
        let resolved = Resolved::resolve(&acl, capabilities, Target::current()).unwrap();
        let mut plugin_commands: Vec<String> = acl
            .iter()
            .filter(|(key, _)| *key != APP_ACL_KEY)
            .flat_map(|(key, manifest)| {
                let plugin = key.trim_start_matches("core:");
                manifest
                    .permissions
                    .values()
                    .flat_map(|permission| &permission.commands.allow)
                    .map(move |command| format!("plugin:{plugin}|{command}"))
            })
            .collect();
        plugin_commands.sort();
        plugin_commands.dedup();
        Acl {
            plugin_commands,
            checks_app_commands: resolved.has_app_acl,
            authority: RuntimeAuthority::new(acl, resolved),
        }
    }

    /// Whether `window` may call `command`, by the rule the app applies to each call.
    fn allows(&self, window: &str, command: &str) -> bool {
        !self.checks_app_commands
            || self
                .authority
                .resolve_access(command, window, window, &Origin::Local)
                .is_some()
    }

    /// The commands `window` may call.
    fn callable(&self, window: &str) -> Vec<String> {
        defined_commands()
            .into_iter()
            .filter(|c| self.allows(window, c))
            .collect()
    }

    /// The commands of Tauri and its plugins `window` may call.
    fn callable_plugins(&self, window: &str) -> Vec<&str> {
        self.plugin_commands
            .iter()
            .map(String::as_str)
            .filter(|c| self.allows(window, c))
            .collect()
    }
}

/// Every command fn under src/, found apart from build.rs's reading of lib.rs.
fn defined_commands() -> Vec<String> {
    fn walk(dir: &Path, out: &mut Vec<String>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(&path, out);
            } else if path.extension().is_some_and(|e| e == "rs") {
                let src = std::fs::read_to_string(&path).unwrap();
                let mut lines = src.lines();
                while let Some(line) = lines.next() {
                    if !line.trim_start().starts_with("#[tauri::command") {
                        continue;
                    }
                    let def = lines.by_ref().find(|l| l.contains("fn ")).unwrap();
                    let name = def.split("fn ").nth(1).unwrap();
                    out.push(
                        name.chars()
                            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                            .collect(),
                    );
                }
            }
        }
    }
    let mut out = Vec::new();
    walk(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut out);
    out.sort();
    out
}

#[test]
fn the_vault_window_may_call_every_command() {
    let commands = defined_commands();
    assert!(commands.len() > 100, "found only {commands:?}");
    assert_eq!(Acl::built().callable("main"), commands);
}

#[test]
fn the_panel_may_call_only_what_it_uses() {
    assert_eq!(Acl::built().callable("spotlight"), PANEL);
}

#[test]
fn each_window_may_call_only_the_plugin_commands_it_uses() {
    let acl = Acl::built();
    assert!(
        acl.plugin_commands.len() > 100,
        "found only {:?}",
        acl.plugin_commands
    );
    assert_eq!(acl.callable_plugins("main"), MAIN_PLUGINS);
    assert!(acl.callable_plugins("spotlight").is_empty());
}

#[test]
fn a_window_without_a_capability_may_call_nothing() {
    let acl = Acl::built();
    assert!(acl.callable("elsewhere").is_empty());
    assert!(acl.callable_plugins("elsewhere").is_empty());
}

#[test]
fn a_debug_build_adds_only_its_own_two() {
    let mut acl = Acl::built();
    acl.authority
        .add_capability(crate::debug_capability())
        .unwrap();
    let added = [
        "plugin:webview|internal_toggle_devtools",
        "plugin:window|is_visible",
    ];
    assert_eq!(acl.callable_plugins("spotlight"), added);
    let mut main = [MAIN_PLUGINS, &added].concat();
    main.sort();
    assert_eq!(acl.callable_plugins("main"), main);
    assert_eq!(acl.callable("spotlight"), PANEL);
}
