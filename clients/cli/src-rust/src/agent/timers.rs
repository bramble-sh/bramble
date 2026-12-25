//! How long a vault stays open: the idle lock, `max-unlock`, and what is left of them.

use std::{
    cell::RefCell,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use tokio::time::Instant;

/// `bramble config idle-lock`, in minutes (src/commands/config.ts).
pub const IDLE_LOCK_KEY: &str = "cli.idleLockMinutes";
/// `bramble config max-unlock`, in minutes, or "off".
pub const MAX_UNLOCK_KEY: &str = "cli.maxUnlockMinutes";
const LOCK_MINUTES: std::ops::RangeInclusive<u64> = 1..=1440;
const IDLE_LOCK_FALLBACK_MINUTES: u64 = 15;

/// How long an unlocked vault stays open with nothing asked of it, how long it stays open at most,
/// and how long a locked agent waits for another command before it exits. Each can be set in the
/// environment (seconds), for scripts and for tests; the first two otherwise come from `config`.
pub struct Timers {
    pub idle_lock_override: Option<Duration>,
    pub max_unlock_override: Option<Duration>,
    pub exit_when_locked: Duration,
}

impl Timers {
    pub fn from_env() -> Self {
        let secs = |name: &str| {
            std::env::var(name)
                .ok()
                .and_then(|v| v.parse::<u64>().ok())
                .map(Duration::from_secs)
        };
        Timers {
            idle_lock_override: secs("BRAMBLE_CLI_IDLE_LOCK_SECONDS"),
            max_unlock_override: secs("BRAMBLE_CLI_MAX_UNLOCK_SECONDS"),
            exit_when_locked: secs("BRAMBLE_CLI_EXIT_AFTER_SECONDS")
                .unwrap_or(Duration::from_secs(10)),
        }
    }

    /// Read afresh each time the timer is set, so a change with `config` applies from the next
    /// command on. A value out of bounds (edited by hand) is ignored, not obeyed.
    pub fn idle_lock(&self, data_dir: &Path) -> Duration {
        self.idle_lock_override
            .or_else(|| configured(data_dir, IDLE_LOCK_KEY))
            .unwrap_or(Duration::from_secs(IDLE_LOCK_FALLBACK_MINUTES * 60))
    }

    /// None when off, which it is unless set.
    pub fn max_unlock(&self, data_dir: &Path) -> Option<Duration> {
        self.max_unlock_override
            .or_else(|| configured(data_dir, MAX_UNLOCK_KEY))
    }
}

fn configured(data_dir: &Path, key: &str) -> Option<Duration> {
    vault_store::get_meta(data_dir, key)
        .ok()
        .flatten()
        .and_then(|v| v.as_u64())
        .filter(|m| LOCK_MINUTES.contains(m))
        .map(|m| Duration::from_secs(m * 60))
}

/// A moment to come, on both clocks and here once either says so: the monotonic one stops while
/// the computer sleeps, and the wall clock can be set back.
pub struct Deadline {
    pub monotonic: Instant,
    wall: SystemTime,
}

impl Deadline {
    pub fn after(wait: Duration) -> Self {
        Deadline {
            monotonic: Instant::now() + wait,
            wall: SystemTime::now() + wait,
        }
    }

    pub fn left(&self) -> Duration {
        let wall = self.wall.duration_since(SystemTime::now());
        self.monotonic
            .saturating_duration_since(Instant::now())
            .min(wall.unwrap_or_default())
    }

    pub fn is_past(&self) -> bool {
        self.left().is_zero()
    }
}

/// The open vault's time, on both clocks as `Deadline` is.
struct Unlocked {
    /// As the TypeScript half reports it, and which unlock this is.
    at: u64,
    wall: SystemTime,
    monotonic: Instant,
    max: Option<Duration>,
}

impl Unlocked {
    fn new(at: u64) -> Self {
        let wall = UNIX_EPOCH + Duration::from_millis(at);
        let now = Instant::now();
        let since = SystemTime::now().duration_since(wall).unwrap_or_default();
        Unlocked {
            at,
            wall,
            monotonic: now.checked_sub(since).unwrap_or(now),
            max: None,
        }
    }

    fn open_for(&self) -> Duration {
        SystemTime::now()
            .duration_since(self.wall)
            .unwrap_or_default()
            .max(self.monotonic.elapsed())
    }
}

/// The one record of the open vault's time, which the agent's loop, a command's questions and its
/// replies all go by.
pub struct VaultTime {
    timers: Timers,
    data_dir: PathBuf,
    open: RefCell<Option<Unlocked>>,
}

impl VaultTime {
    pub fn new(timers: Timers, data_dir: PathBuf) -> Self {
        VaultTime {
            timers,
            data_dir,
            open: RefCell::new(None),
        }
    }

    /// Takes what the TypeScript half says is open: when it was unlocked, or None. The same vault
    /// still open keeps its limit, or takes a shorter one set since: a program that finds it open
    /// can't give itself longer by changing the setting. A longer one waits for the next unlock.
    pub fn follow(&self, unlocked_at: Option<u64>) {
        let mut open = self.open.borrow_mut();
        *open = unlocked_at.map(|at| {
            let mut vault = match open.take() {
                Some(same) if same.at == at => same,
                _ => Unlocked::new(at),
            };
            let set = self.timers.max_unlock(&self.data_dir);
            vault.max = match (vault.max, set) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            };
            vault
        });
    }

    pub fn is_open(&self) -> bool {
        self.open.borrow().is_some()
    }

    /// The `max-unlock` the open vault is under, whatever the setting says now.
    pub fn max(&self) -> Option<Duration> {
        self.open.borrow().as_ref().and_then(|vault| vault.max)
    }

    /// What is left of it.
    fn left(&self) -> Option<Duration> {
        let open = self.open.borrow();
        let vault = open.as_ref()?;
        vault.max.map(|max| max.saturating_sub(vault.open_for()))
    }

    pub fn at_the_limit(&self) -> bool {
        self.left().is_some_and(|left| left.is_zero())
    }

    /// How long from now an open vault may wait for the next thing asked of it. With none open,
    /// how long a question may: there is no vault to keep open past anything.
    pub fn idle(&self) -> Duration {
        let idle = self.timers.idle_lock(&self.data_dir);
        self.left().map_or(idle, |left| left.min(idle))
    }

    /// How long from now the agent does nothing: until it locks, or, locked already, exits.
    pub fn rest(&self) -> Duration {
        if self.is_open() {
            self.idle()
        } else {
            self.timers.exit_when_locked
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_deadline_comes_though_the_computer_slept_or_its_clock_was_set_back() {
        let hour = Duration::from_secs(60 * 60);
        assert!(Deadline::after(hour).left() > hour / 2);
        let slept = Deadline {
            monotonic: Instant::now() + hour,
            wall: SystemTime::now(),
        };
        assert!(slept.is_past(), "the monotonic clock stopped");
        let set_back = Deadline {
            monotonic: Instant::now(),
            wall: SystemTime::now() + hour,
        };
        assert!(set_back.is_past(), "the wall clock was set back");
    }

    #[test]
    fn the_idle_lock_comes_from_config_within_bounds_unless_the_environment_sets_it() {
        let dir = tempfile::tempdir().unwrap();
        let timers = Timers {
            idle_lock_override: None,
            max_unlock_override: None,
            exit_when_locked: Duration::from_secs(10),
        };
        assert_eq!(timers.idle_lock(dir.path()), Duration::from_secs(15 * 60));
        for (stored, minutes) in [(30, 30), (0, 15), (1441, 15), (1440, 1440)] {
            vault_store::set_meta(dir.path(), IDLE_LOCK_KEY.into(), json!(stored)).unwrap();
            assert_eq!(
                timers.idle_lock(dir.path()),
                Duration::from_secs(minutes * 60),
                "{stored}"
            );
        }
        let overridden = Timers {
            idle_lock_override: Some(Duration::from_secs(2)),
            ..timers
        };
        assert_eq!(overridden.idle_lock(dir.path()), Duration::from_secs(2));
    }

    #[test]
    fn the_max_unlock_is_off_unless_config_sets_one_within_bounds() {
        let dir = tempfile::tempdir().unwrap();
        let timers = Timers {
            idle_lock_override: None,
            max_unlock_override: None,
            exit_when_locked: Duration::from_secs(10),
        };
        assert_eq!(timers.max_unlock(dir.path()), None);
        for (stored, minutes) in [
            (json!(480), Some(480)),
            (json!("off"), None),
            (json!(0), None),
            (json!(1441), None),
        ] {
            vault_store::set_meta(dir.path(), MAX_UNLOCK_KEY.into(), stored.clone()).unwrap();
            let expected = minutes.map(|m| Duration::from_secs(m * 60));
            assert_eq!(timers.max_unlock(dir.path()), expected, "{stored}");
        }
    }

    #[test]
    fn a_changed_max_unlock_only_shortens_an_open_vaults_time() {
        let dir = tempfile::tempdir().unwrap();
        let timers = Timers {
            idle_lock_override: Some(Duration::from_secs(100 * 60)),
            max_unlock_override: None,
            exit_when_locked: Duration::from_secs(10),
        };
        let time = VaultTime::new(timers, dir.path().to_path_buf());
        let ms = |t: SystemTime| t.duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
        let at = ms(SystemTime::now() - Duration::from_secs(10 * 60));
        // Rounded up: a moment has passed since.
        let left = || time.left().map(|l| l.as_secs().div_ceil(60));
        let set = |value: serde_json::Value| {
            vault_store::set_meta(dir.path(), MAX_UNLOCK_KEY.into(), value).unwrap();
        };
        time.follow(Some(at));
        assert_eq!(left(), None);
        for (value, expected, why) in [
            (json!(60), 50, "one set while it is open"),
            (json!(30), 20, "a shorter one"),
            (json!(90), 20, "a longer one waits"),
            (json!("off"), 20, "and so does off"),
            (json!(60), 20, "and one between them"),
        ] {
            set(value);
            time.follow(Some(at));
            assert_eq!(left(), Some(expected), "{why}");
        }
        assert_eq!(time.max(), Some(Duration::from_secs(30 * 60)));
        assert!(time.idle() <= Duration::from_secs(20 * 60));
        // Another unlock, of this vault or another, takes the setting as it is.
        time.follow(Some(ms(SystemTime::now())));
        assert_eq!(left(), Some(60));
        time.follow(Some(at));
        set(json!(5));
        time.follow(Some(at));
        assert!(time.at_the_limit(), "one already past");
        time.follow(None);
        assert!(!time.is_open() && !time.at_the_limit());
        assert_eq!(time.max(), None);
        assert_eq!(time.rest(), Duration::from_secs(10));
    }
}
