//! Opening links and files in the user's own apps.
//!
//! An AppImage's launcher points PATH, LD_LIBRARY_PATH, XDG_DATA_DIRS and more into its mount, and
//! a host program started with that environment loads our bundled libraries instead of its own:
//! kde-open crashed in the bundled libxkbcommon (#341). So inside an AppImage the launcher gets
//! the environment without the mount.

use std::ffi::OsString;
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

/// A link clicked in the vault window. Web links only, as the opener plugin's scope allowed.
#[tauri::command]
pub fn open_link(app: AppHandle, url: String) -> Result<(), String> {
    let url = tauri::Url::parse(&url).map_err(|e| format!("link: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!("not a web link: {}", url.scheme()));
    }
    open_url(&app, url.as_str())
}

pub fn open_url(app: &AppHandle, url: &str) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    if let Some(mount) = appimage_mount() {
        return spawn_on_host(url, &mount);
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

pub fn open_path(app: &AppHandle, path: &str) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    if let Some(mount) = appimage_mount() {
        std::fs::metadata(path).map_err(|e| e.to_string())?;
        return spawn_on_host(path, &mount);
    }
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
fn appimage_mount() -> Option<String> {
    std::env::var_os("APPIMAGE")?;
    let dir = std::env::var("APPDIR").ok()?;
    let dir = dir.trim_end_matches('/');
    (dir.len() > 1).then(|| dir.to_owned())
}

/// As `open::that_detached`, with `mount` taken out of the launcher's environment and working
/// directory.
#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn spawn_on_host(target: impl AsRef<std::ffi::OsStr>, mount: &str) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;
    let env = host_env(std::env::vars_os(), mount);
    let dir = std::env::current_dir().ok().and_then(|cwd| {
        host_dir(
            &cwd,
            mount,
            [std::env::var_os("OWD"), std::env::var_os("HOME")],
        )
    });
    let mut last = None;
    for mut command in open::commands(target) {
        command
            .env_clear()
            .envs(env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(dir) = &dir {
            command.current_dir(dir);
        }
        // Its own session, so a terminal's Ctrl+C or hangup that ends us leaves the browser.
        // SAFETY: setsid is async-signal-safe, the only kind of call allowed after fork.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        match command.spawn() {
            Ok(mut child) => {
                std::thread::spawn(move || child.wait());
                return Ok(());
            }
            Err(e) => last = Some(e),
        }
    }
    Err(last.map_or_else(|| "no launcher".into(), |e| e.to_string()))
}

/// Where the launcher starts when we run inside the mount, as AppImageKit's AppRun has us do: a
/// browser left there keeps the mount busy after we quit. The first of `dirs` that exists, or /.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn host_dir(
    cwd: &std::path::Path,
    mount: &str,
    dirs: impl IntoIterator<Item = Option<OsString>>,
) -> Option<std::path::PathBuf> {
    if !cwd.starts_with(mount) {
        return None;
    }
    let dir = dirs
        .into_iter()
        .flatten()
        .map(std::path::PathBuf::from)
        .find(|d| d.is_dir() && !d.starts_with(mount));
    Some(dir.unwrap_or_else(|| "/".into()))
}

/// `vars` without the AppImage: entries under `mount` leave every list, a variable left empty
/// goes, and so do the runtime's own variables and the theme its GTK hook forces. XDG_DATA_DIRS
/// left with only the hook's /usr/share was unset on the host, so it gets the spec's default.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn host_env(
    vars: impl IntoIterator<Item = (OsString, OsString)>,
    mount: &str,
) -> Vec<(OsString, OsString)> {
    const RUNTIME: [&str; 5] = ["APPIMAGE", "APPDIR", "ARGV0", "OWD", "GTK_THEME"];
    let inside = |entry: &str| {
        entry
            .strip_prefix(mount)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    };
    vars.into_iter()
        .filter_map(|(key, value)| {
            if key.to_str().is_some_and(|k| RUNTIME.contains(&k)) {
                return None;
            }
            let Some(text) = value.to_str().filter(|v| v.contains(mount)) else {
                return Some((key, value));
            };
            let kept: Vec<&str> = text
                .split(':')
                .filter(|entry| !entry.is_empty() && !inside(entry))
                .collect();
            if key == "XDG_DATA_DIRS" && matches!(kept[..], ["/usr/share" | "/usr/share/"]) {
                return Some((key, "/usr/local/share:/usr/share".into()));
            }
            (!kept.is_empty()).then(|| (key, kept.join(":").into()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const MOUNT: &str = "/tmp/.mount_BrambleNmgPh";

    fn env(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        pairs
            .iter()
            .map(|(k, v)| (OsString::from(k), OsString::from(v)))
            .collect()
    }

    fn get<'a>(vars: &'a [(OsString, OsString)], key: &str) -> Option<&'a str> {
        vars.iter()
            .find(|(k, _)| k == key)
            .and_then(|(_, v)| v.to_str())
    }

    #[test]
    fn hands_the_host_its_own_environment_back() {
        let m = MOUNT;
        let vars = host_env(
            env(&[
                (
                    "PATH",
                    &format!("{m}/usr/bin/:{m}/usr/sbin/:{m}/bin/:/usr/local/bin:/usr/bin"),
                ),
                (
                    "LD_LIBRARY_PATH",
                    &format!("{m}/usr/lib/:{m}/usr/lib/x86_64-linux-gnu/:"),
                ),
                (
                    "XDG_DATA_DIRS",
                    &format!(
                        "{m}/usr/share/:{m}/usr/share:/usr/share:/var/lib/flatpak/exports/share"
                    ),
                ),
                ("PYTHONHOME", &format!("{m}/usr/")),
                ("GTK_PATH", &format!("{m}//usr/lib/gtk-3.0")),
                (
                    "FONTCONFIG_FILE",
                    &format!("{m}/usr/share/bramble/fonts.conf"),
                ),
                ("APPDIR", m),
                ("APPIMAGE", "/home/me/Bramble_amd64.AppImage"),
                ("ARGV0", "./Bramble_amd64.AppImage"),
                ("OWD", "/home/me"),
                ("GTK_THEME", "Adwaita:light"),
                ("HOME", "/home/me"),
                ("WAYLAND_DISPLAY", "wayland-0"),
            ]),
            m,
        );
        assert_eq!(get(&vars, "PATH"), Some("/usr/local/bin:/usr/bin"));
        assert_eq!(
            get(&vars, "XDG_DATA_DIRS"),
            Some("/usr/share:/var/lib/flatpak/exports/share")
        );
        for gone in [
            "LD_LIBRARY_PATH",
            "PYTHONHOME",
            "GTK_PATH",
            "FONTCONFIG_FILE",
            "APPDIR",
            "APPIMAGE",
            "ARGV0",
            "OWD",
            "GTK_THEME",
        ] {
            assert_eq!(get(&vars, gone), None, "{gone}");
        }
        assert_eq!(get(&vars, "HOME"), Some("/home/me"));
        assert_eq!(get(&vars, "WAYLAND_DISPLAY"), Some("wayland-0"));
    }

    #[test]
    fn gives_a_host_without_data_dirs_the_default() {
        let vars = host_env(
            env(&[(
                "XDG_DATA_DIRS",
                &format!("{MOUNT}/usr/share/:{MOUNT}/usr/share:/usr/share:"),
            )]),
            MOUNT,
        );
        assert_eq!(
            get(&vars, "XDG_DATA_DIRS"),
            Some("/usr/local/share:/usr/share")
        );
    }

    #[test]
    fn starts_the_launcher_outside_the_mount() {
        let home = tempfile::tempdir().unwrap();
        let home_dir = || Some(OsString::from(home.path()));
        let inside = std::path::PathBuf::from(format!("{MOUNT}/usr"));
        assert_eq!(
            host_dir(&inside, MOUNT, [Some("/no/such/dir".into()), home_dir()]),
            Some(home.path().to_path_buf())
        );
        assert_eq!(host_dir(&inside, MOUNT, [None, None]), Some("/".into()));
        assert_eq!(host_dir(home.path(), MOUNT, [home_dir()]), None);
        let lookalike = std::path::PathBuf::from(format!("{MOUNT}-other"));
        assert_eq!(host_dir(&lookalike, MOUNT, [home_dir()]), None);
    }

    #[test]
    fn keeps_the_hosts_entries_and_a_lookalike_path() {
        let vars = host_env(
            env(&[(
                "LD_LIBRARY_PATH",
                &format!("{MOUNT}/usr/lib/:/opt/cuda/lib64:{MOUNT}-other/lib"),
            )]),
            MOUNT,
        );
        assert_eq!(
            get(&vars, "LD_LIBRARY_PATH"),
            Some(&*format!("/opt/cuda/lib64:{MOUNT}-other/lib"))
        );
    }
}
