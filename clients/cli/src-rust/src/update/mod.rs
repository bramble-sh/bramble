//! `bramble update`, and the daily check that says when there is one. See docs/cli.md, "Install and
//! updates".

pub mod tarball;
pub mod verify;

use std::{
    io::{IsTerminal, Write},
    path::{Path, PathBuf},
    process::ExitCode,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::i18n::{tr, tr_with};
use verify::{Manifest, Trust, MANIFEST_LIMIT, MANIFEST_URL, TARBALL_LIMIT};

/// Set to anything, the daily check never runs.
pub const NO_CHECK_ENV: &str = "BRAMBLE_NO_UPDATE_CHECK";

const CURRENT: &str = env!("CARGO_PKG_VERSION");
const DAY: u64 = 24 * 60 * 60;
/// As the desktop app: a check that failed is tried again an hour later, not a day.
const AFTER_FAILURE: u64 = 60 * 60;
const STATE_FILE: &str = "update-check.json";

/// Who replaces this program: itself, or the package manager that installed it.
#[derive(Debug, PartialEq)]
pub enum Owner {
    Itself,
    /// The command that updates it, where we can tell which.
    PackageManager(Option<&'static str>),
}

/// By where the program file is: a package manager's folder, or anywhere else.
pub fn owner(exe: &Path) -> Owner {
    owner_with(exe, |p| p.exists())
}

fn owner_with(exe: &Path, exists: impl Fn(&Path) -> bool) -> Owner {
    let path = exe.to_string_lossy();
    if ["/Cellar/", "/opt/homebrew/", "/linuxbrew/"]
        .iter()
        .any(|p| path.contains(p))
    {
        return Owner::PackageManager(Some("brew upgrade bramble-cli"));
    }
    if ["/nix/", "/snap/"].iter().any(|p| path.starts_with(p)) {
        return Owner::PackageManager(None);
    }
    let system = ["/usr/", "/bin/", "/sbin/"]
        .iter()
        .any(|p| path.starts_with(p))
        && !path.starts_with("/usr/local/");
    if !system {
        return Owner::Itself;
    }
    // As the desktop app's help says, for the managers its packages go through.
    Owner::PackageManager(
        if exists(Path::new("/var/lib/dpkg/info/bramble-cli.list")) {
            Some("sudo apt update && sudo apt upgrade")
        } else if exists(Path::new("/usr/bin/zypper")) {
            Some("sudo zypper update")
        } else if exists(Path::new("/usr/bin/dnf")) {
            Some("sudo dnf upgrade")
        } else {
            None
        },
    )
}

fn this_program() -> Result<PathBuf, String> {
    std::env::current_exe()
        .and_then(|p| p.canonicalize())
        .map_err(|e| format!("finding this program: {e}"))
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

async fn fetch(url: &str, limit: u64, timeout: Duration) -> Result<Vec<u8>, String> {
    // GitHub sends a release download on to its file host: followed, but over HTTPS only.
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .map_err(|e| format!("HTTP client: {e}"))?;
    let reached = |e: reqwest::Error| {
        tr_with(
            "Couldn't reach GitHub for the update: {error}",
            &[("error", &e.to_string())],
        )
    };
    let mut response = client
        .get(url)
        .timeout(timeout)
        .send()
        .await
        .map_err(reached)?;
    if !response.status().is_success() {
        return Err(tr_with(
            "GitHub answered {status} for the update.",
            &[("status", response.status().as_str())],
        ));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(reached)? {
        if body.len() as u64 + chunk.len() as u64 > limit {
            return Err(tr("The update is too large to be a Bramble release.").into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

async fn manifest() -> Result<Manifest, String> {
    let bytes = fetch(MANIFEST_URL, MANIFEST_LIMIT, Duration::from_secs(15)).await?;
    serde_json::from_slice(&bytes).map_err(|e| format!("the update manifest is malformed: {e}"))
}

/// Writes `program` beside `exe` and renames it over once `check` passes it, so a failure leaves
/// the old one whole.
fn replace(
    exe: &Path,
    program: &[u8],
    check: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let cant = |e: std::io::Error| {
        tr_with(
            "Can't replace {path}: {error}. If it was installed with sudo, run `sudo bramble update`.",
            &[
                ("path", &exe.display().to_string()),
                ("error", &e.to_string()),
            ],
        )
    };
    let (temp, mut file) = vault_store::create_beside(exe).map_err(cant)?;
    let written = (|| {
        file.write_all(program)?;
        file.set_permissions(std::fs::Permissions::from_mode(0o755))?;
        file.sync_all()
    })()
    .map_err(cant)
    .and_then(|()| check(&temp))
    .and_then(|()| std::fs::rename(&temp, exe).map_err(cant));
    if written.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    written
}

/// On macOS, the program must also carry Bramble's Developer ID signature, as the release signs it.
#[cfg(target_os = "macos")]
fn developer_id(program: &Path) -> Result<(), String> {
    const REQUIREMENT: &str = "=anchor apple generic and identifier \"app.bramble.cli\" \
        and certificate 1[field.1.2.840.113635.100.6.2.6] exists \
        and certificate leaf[field.1.2.840.113635.100.6.1.13] exists \
        and certificate leaf[subject.OU] = \"BHGR3PP64J\"";
    let checked = std::process::Command::new("/usr/bin/codesign")
        .args(["--verify", "--strict", "-R", REQUIREMENT])
        .arg(program)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    match checked {
        Ok(status) if status.success() => Ok(()),
        _ => Err(tr("The update isn't signed with Bramble's Developer ID.").into()),
    }
}

#[cfg(not(target_os = "macos"))]
fn developer_id(_: &Path) -> Result<(), String> {
    Ok(())
}

enum Outcome {
    Newest,
    Updated,
}

async fn update(exe: &Path) -> Result<(Outcome, String), String> {
    if let Owner::PackageManager(command) = owner(exe) {
        return Err(match command {
            Some(command) => tr_with(
                "Your package manager installed bramble, so update it there: {command}",
                &[("command", &format!("`{command}`"))],
            ),
            None => tr("Your package manager installed bramble, so update it there.").into(),
        });
    }
    let platform =
        verify::this_platform().ok_or(tr("There are no updates for this system yet."))?;
    let trust = Trust::release();
    if !trust.has_update_key() {
        return Err(tr("This build of bramble can't update itself.").into());
    }
    let manifest = manifest().await?;
    record(&manifest.version);
    if !verify::is_newer(&manifest.version, CURRENT) {
        return Ok((Outcome::Newest, CURRENT.into()));
    }
    let build = manifest
        .platforms
        .get(platform)
        .ok_or(tr("The newest release has no build for this system."))?;
    if !verify::from_our_releases(&build.url) || build.size > TARBALL_LIMIT {
        return Err(tr("The update doesn't point at a Bramble release.").into());
    }
    let tarball = fetch(&build.url, TARBALL_LIMIT, Duration::from_secs(300)).await?;
    verify::check(&tarball, build, &manifest.version, platform, &trust)?;
    let program = tarball::program(&tarball, &manifest.version)?;
    replace(exe, &program, developer_id)?;
    Ok((Outcome::Updated, manifest.version))
}

/// `bramble update`, or with `background` the daily check's fetch, which says nothing.
pub fn run(json: bool, background: bool) -> ExitCode {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    if background {
        runtime.block_on(check_now());
        return ExitCode::SUCCESS;
    }
    let outcome = this_program().and_then(|exe| runtime.block_on(update(&exe)));
    match outcome {
        Ok((outcome, version)) => {
            let updated = matches!(outcome, Outcome::Updated);
            if json {
                println!(
                    "{}",
                    json!({ "success": true, "updated": updated, "from": CURRENT, "to": version })
                );
            } else if updated {
                println!(
                    "{}",
                    tr_with(
                        "Updated from {from} to {to}. If a vault was unlocked, unlock it again.",
                        &[("from", CURRENT), ("to", &version)],
                    )
                );
            } else {
                println!(
                    "{}",
                    tr_with(
                        "You have the newest version, {version}.",
                        &[("version", &version)]
                    )
                );
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            if json {
                println!("{}", json!({ "success": false, "error": error }));
            } else {
                eprintln!("bramble: {error}");
            }
            ExitCode::FAILURE
        }
    }
}

/// The daily check's memory, in the CLI's own folder.
#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
struct State {
    /// When a check last got an answer, and when one last failed (or was started).
    #[serde(default)]
    checked: u64,
    #[serde(default)]
    failed: u64,
    /// The newest version that answer named.
    #[serde(default)]
    newest: String,
    /// When a command last said there's one.
    #[serde(default)]
    told: u64,
}

fn state_path() -> Option<PathBuf> {
    crate::paths::own_dir().ok().map(|d| d.join(STATE_FILE))
}

fn load(path: &Path) -> State {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save(path: &Path, state: &State) {
    let write = || -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)?;
        }
        let (temp, mut file) = vault_store::create_beside(path)?;
        let done = file
            .write_all(&serde_json::to_vec(state).unwrap_or_default())
            .and_then(|()| std::fs::rename(&temp, path));
        if done.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        done
    };
    let _ = write();
}

/// Notes `version` as the newest, from a check that got an answer.
fn record(version: &str) {
    let Some(path) = state_path() else { return };
    let mut state = load(&path);
    state.checked = now();
    if verify::is_newer(version, "0.0.0") {
        state.newest = version.into();
    }
    save(&path, &state);
}

async fn check_now() {
    match manifest().await {
        Ok(manifest) => record(&manifest.version),
        Err(_) => {
            if let Some(path) = state_path() {
                let mut state = load(&path);
                state.failed = now();
                save(&path, &state);
            }
        }
    }
}

/// Whether a check is due at `now`: never yet, a day after the last answer, an hour after a
/// failure, and whenever the clock has gone back past either.
fn due(state: &State, now: u64) -> bool {
    if state.checked == 0 && state.failed == 0 {
        return true;
    }
    let (last, wait) = if state.failed > state.checked {
        (state.failed, AFTER_FAILURE)
    } else {
        (state.checked, DAY)
    };
    now < last || now - last >= wait
}

/// The line a command adds at a terminal when a newer release is out, at most once a day: how to
/// update for an install of our own, and where to get it for a package manager's.
fn notice(state: &State, now: u64, owner: &Owner) -> Option<String> {
    let told_today = state.told <= now && now - state.told < DAY;
    if !verify::is_newer(&state.newest, CURRENT) || told_today {
        return None;
    }
    let version = ("version", state.newest.as_str());
    Some(match owner {
        Owner::Itself => tr_with(
            "Bramble {version} is out. Update with `bramble update`.",
            &[version],
        ),
        Owner::PackageManager(Some(command)) => tr_with(
            "Bramble {version} is out. Get it with {command}.",
            &[version, ("command", &format!("`{command}`"))],
        ),
        Owner::PackageManager(None) => tr_with(
            "Bramble {version} is out. Get it from your package manager.",
            &[version],
        ),
    })
}

/// After a command at a terminal: says when a newer release is out, and once a day starts a
/// detached `bramble update --background` to find out, so the command never waits on the network.
/// Never with `--json`, in a script, or with `BRAMBLE_NO_UPDATE_CHECK`.
pub fn after_command(json: bool) {
    let off = std::env::var_os(NO_CHECK_ENV).is_some_and(|v| !v.is_empty());
    if json || off || !std::io::stderr().is_terminal() {
        return;
    }
    let Ok(exe) = this_program() else { return };
    if verify::this_platform().is_none() || !Trust::release().has_update_key() {
        return;
    }
    let Some(path) = state_path() else { return };
    let mut state = load(&path);
    let now = now();
    let mut changed = false;
    if let Some(line) = notice(&state, now, &owner(&exe)) {
        eprintln!("{line}");
        state.told = now;
        changed = true;
    }
    // Counted as failed until it answers, so commands in a row start one check, not one each.
    if due(&state, now) && crate::client::spawn_detached(&exe, &["update", "--background"]).is_ok()
    {
        state.failed = now;
        changed = true;
    }
    if changed {
        save(&path, &state);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_managers_keep_their_installs() {
        let none = |_: &Path| false;
        let dpkg = |p: &Path| p == Path::new("/var/lib/dpkg/info/bramble-cli.list");
        let rpm = |p: &Path| p == Path::new("/usr/bin/dnf");
        let suse = |p: &Path| p == Path::new("/usr/bin/zypper") || p == Path::new("/usr/bin/dnf");
        let at = |p: &str, exists: &dyn Fn(&Path) -> bool| owner_with(Path::new(p), exists);
        assert_eq!(
            at("/usr/bin/bramble", &dpkg),
            Owner::PackageManager(Some("sudo apt update && sudo apt upgrade"))
        );
        assert_eq!(
            at("/usr/bin/bramble", &rpm),
            Owner::PackageManager(Some("sudo dnf upgrade"))
        );
        assert_eq!(
            at("/usr/bin/bramble", &suse),
            Owner::PackageManager(Some("sudo zypper update"))
        );
        assert_eq!(at("/bin/bramble", &none), Owner::PackageManager(None));
        let brew = Owner::PackageManager(Some("brew upgrade bramble-cli"));
        for p in [
            "/opt/homebrew/Cellar/bramble-cli/0.2.0/bin/bramble",
            "/usr/local/Cellar/bramble-cli/0.2.0/bin/bramble",
            "/home/linuxbrew/.linuxbrew/Cellar/bramble-cli/0.2.0/bin/bramble",
        ] {
            assert_eq!(at(p, &none), brew, "{p}");
        }
        for p in [
            "/nix/store/abc-bramble-cli-0.2.0/bin/bramble",
            "/snap/bramble/1/bin/bramble",
        ] {
            assert_eq!(at(p, &none), Owner::PackageManager(None), "{p}");
        }
        for p in [
            "/Users/ama/.local/bin/bramble",
            "/home/ama/.local/bin/bramble",
            "/usr/local/bin/bramble",
            "/opt/tools/bramble",
        ] {
            assert_eq!(at(p, &dpkg), Owner::Itself, "{p}");
        }
    }

    #[test]
    fn checks_daily_and_an_hour_after_a_failure() {
        let answered = State {
            checked: 1_000_000,
            ..State::default()
        };
        assert!(!due(&answered, 1_000_000 + DAY - 1));
        assert!(due(&answered, 1_000_000 + DAY));
        let failed = State {
            failed: 1_000_000 + 10,
            checked: answered.checked,
            ..State::default()
        };
        assert!(!due(&failed, 1_000_010 + AFTER_FAILURE - 1));
        assert!(due(&failed, 1_000_010 + AFTER_FAILURE));
        assert!(due(&State::default(), 1), "never checked");
        assert!(due(&answered, 999_000), "the clock went back");
    }

    #[test]
    fn says_so_once_a_day_and_only_for_a_newer_release() {
        let us = Owner::Itself;
        let newer = State {
            newest: "999.0.0".into(),
            ..State::default()
        };
        assert_eq!(
            notice(&newer, 5 * DAY, &us).unwrap(),
            "Bramble 999.0.0 is out. Update with `bramble update`."
        );
        let told = State {
            told: 5 * DAY,
            ..newer
        };
        assert_eq!(notice(&told, 6 * DAY - 1, &us), None);
        assert!(notice(&told, 6 * DAY, &us).is_some());
        for newest in [CURRENT, "0.0.1", "", "nonsense"] {
            let state = State {
                newest: newest.into(),
                ..State::default()
            };
            assert_eq!(notice(&state, DAY, &us), None, "{newest}");
        }
    }

    #[test]
    fn a_package_managers_install_hears_of_it_too_and_where_to_get_it() {
        let newer = State {
            newest: "999.0.0".into(),
            ..State::default()
        };
        let apt = Owner::PackageManager(Some("sudo apt update && sudo apt upgrade"));
        assert_eq!(
            notice(&newer, DAY, &apt).unwrap(),
            "Bramble 999.0.0 is out. Get it with `sudo apt update && sudo apt upgrade`."
        );
        assert_eq!(
            notice(&newer, DAY, &Owner::PackageManager(None)).unwrap(),
            "Bramble 999.0.0 is out. Get it from your package manager."
        );
    }

    #[test]
    fn replaces_the_program_whole_and_runnable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("bramble");
        std::fs::write(&exe, b"old").unwrap();
        replace(&exe, b"new", |_| Ok(())).unwrap();
        assert_eq!(std::fs::read(&exe).unwrap(), b"new");
        let mode = std::fs::metadata(&exe).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o755);
        let left: Vec<_> = std::fs::read_dir(dir.path()).unwrap().collect();
        assert_eq!(left.len(), 1, "no temporary file left behind");
    }

    #[test]
    fn a_program_that_fails_its_check_never_replaces_the_old() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("bramble");
        std::fs::write(&exe, b"old").unwrap();
        let error = replace(&exe, b"new", |_| Err("unsigned".into())).unwrap_err();
        assert_eq!(error, "unsigned");
        assert_eq!(std::fs::read(&exe).unwrap(), b"old");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn a_folder_it_cant_write_leaves_the_old_program_and_says_how() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("bramble");
        std::fs::write(&exe, b"old").unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o555)).unwrap();
        let error = replace(&exe, b"new", |_| Ok(())).unwrap_err();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(error.contains("sudo bramble update"), "{error}");
        assert_eq!(std::fs::read(&exe).unwrap(), b"old");
    }

    #[test]
    fn the_state_survives_a_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cli/update-check.json");
        let state = State {
            checked: 1,
            failed: 2,
            newest: "0.3.0".into(),
            told: 3,
        };
        save(&path, &state);
        assert_eq!(load(&path), state);
        assert_eq!(load(&dir.path().join("missing.json")), State::default());
    }
}
