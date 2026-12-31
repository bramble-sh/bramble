//! Locks a vault after the "Auto-lock timeout" of inactivity and, with "Lock when the screen
//! locks" on, every vault when the session locks, another user takes the screen, or the computer
//! slept. Each open vault has a clock of its own, and using one leaves the others' alone; it may
//! have a timeout of its own too. The clocks run in this process, not the webview, whose timers are
//! throttled while the window is hidden (see `backup`). The settings they run on are held here as
//! well (see `LockPrefs`).

use std::{
    collections::BTreeMap,
    path::Path,
    sync::{Mutex, MutexGuard},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter};

use crate::{
    biometric, files, open_vaults, os_session, os_session::Session, secure_store, spotlight,
    storage, storage::ops,
};

pub const LOCKED_EVENT: &str = "vault://auto-locked";
/// Often enough that a locked screen has locked the vault before anyone could get past it.
const CHECK_SECONDS: u64 = 2;
/// The device's timeout. A vault's own is at `<key>:<vaultId>`.
const PREF: &str = "pref.autoLockMinutes";
const SCREEN_PREF: &str = "pref.lockOnScreenLock";
/// The credential-store account the settings are kept under.
pub const PREFS_ACCOUNT: &str = "lock.prefs";
const DEFAULT_MINUTES: i64 = 15;
/// Where a stored "Immediate" (-1) lands: desktop does not offer it.
const SHORTEST_MINUTES: i64 = 5;
/// This much more time on the clock that counts sleep than on the one that doesn't, over one
/// check, means the computer slept.
const SLEPT_MS: u64 = 5_000;

/// A stored timeout in minutes, 0 meaning never.
fn stored_minutes(stored: Option<&Value>) -> Option<i64> {
    stored.and_then(Value::as_i64).map(offered)
}

fn offered(minutes: i64) -> i64 {
    if minutes < 0 {
        SHORTEST_MINUTES
    } else {
        minutes
    }
}

/// The vault whose own timeout is kept at `key`.
fn vault_of(key: &str) -> Option<&str> {
    key.strip_prefix(PREF)?.strip_prefix(':')
}

/// The settings the lock runs on. Settings changes them through `storage_set_meta`, which hands
/// them here and to the credential store as well as to meta.json. Nothing else changes them while
/// the app runs, and a start reads the credential store, so a process rewriting meta.json changes
/// neither. Without a credential store, a start reads meta.json as before.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LockPrefs {
    /// The device's timeout, for the vaults without their own.
    minutes: i64,
    screen_lock: bool,
    /// By vault id. Absent from a copy kept before vaults could have one.
    #[serde(default)]
    vaults: BTreeMap<String, i64>,
}

impl LockPrefs {
    fn from_meta(meta: &Map<String, Value>) -> Self {
        meta.iter().fold(Self::default(), |prefs, (key, value)| {
            prefs.with(key, Some(value)).unwrap_or(prefs)
        })
    }

    /// With one setting changed, or None for a key that isn't one of them.
    fn with(&self, key: &str, value: Option<&Value>) -> Option<Self> {
        let mut next = self.clone();
        match key {
            PREF => next.minutes = stored_minutes(value).unwrap_or(DEFAULT_MINUTES),
            SCREEN_PREF => next.screen_lock = value.and_then(Value::as_bool).unwrap_or(true),
            _ => {
                let vault = vault_of(key)?;
                match stored_minutes(value) {
                    Some(minutes) => next.vaults.insert(vault.into(), minutes),
                    None => next.vaults.remove(vault),
                };
            }
        }
        Some(next)
    }

    /// None for a key that isn't one of them; Some(None) for a vault with no timeout of its own.
    fn get(&self, key: &str) -> Option<Option<Value>> {
        match key {
            PREF => Some(Some(self.minutes.into())),
            SCREEN_PREF => Some(Some(self.screen_lock.into())),
            _ => vault_of(key).map(|vault| self.vaults.get(vault).copied().map(Value::from)),
        }
    }

    fn minutes_for(&self, holder: &Holder) -> i64 {
        let own = holder.as_ref().and_then(|vault| self.vaults.get(vault));
        *own.unwrap_or(&self.minutes)
    }
}

impl Default for LockPrefs {
    fn default() -> Self {
        Self {
            minutes: DEFAULT_MINUTES,
            screen_lock: true,
            vaults: BTreeMap::new(),
        }
    }
}

/// None until `start` has read them.
static PREFS: Mutex<Option<LockPrefs>> = Mutex::new(None);

fn prefs() -> LockPrefs {
    PREFS.lock().unwrap().clone().unwrap_or_default()
}

/// The stored copy; without one, meta.json's values, which are then stored. A store that can't be
/// read leaves meta.json in charge for this run without overwriting what it holds.
fn load(
    meta: &Map<String, Value>,
    read: impl Fn() -> Result<Option<String>, String>,
    write: impl Fn(&str) -> Result<(), String>,
) -> LockPrefs {
    let stored = match read() {
        Ok(stored) => stored,
        Err(e) => {
            log::warn!("auto-lock: settings not read from the credential store: {e}");
            return LockPrefs::from_meta(meta);
        }
    };
    if let Some(mut prefs) = stored.and_then(|raw| serde_json::from_str::<LockPrefs>(&raw).ok()) {
        prefs.minutes = offered(prefs.minutes);
        prefs.vaults.values_mut().for_each(|m| *m = offered(*m));
        return prefs;
    }
    let prefs = LockPrefs::from_meta(meta);
    if let Err(e) = write(&serde_json::to_string(&prefs).unwrap_or_default()) {
        log::warn!("auto-lock: settings not kept in the credential store: {e}");
    }
    prefs
}

/// What Settings reads for one of the lock's settings: the copy the lock runs on, where a vault may
/// have none of its own. None for other keys, or while `start` is still reading it.
pub fn pref_value(key: &str) -> Option<Option<Value>> {
    PREFS.try_lock().ok()?.as_ref()?.get(key)
}

/// Settings wrote `key` (None: removed it). One of the lock's settings is taken and kept.
pub fn pref_written(key: &str, value: Option<&Value>) {
    let mut guard = PREFS.lock().unwrap();
    let Some(next) = guard.clone().unwrap_or_default().with(key, value) else {
        return;
    };
    if guard.as_ref() == Some(&next) {
        return;
    }
    *guard = Some(next.clone());
    drop(guard);
    let raw = serde_json::to_string(&next).unwrap_or_default();
    if let Err(e) = secure_store::write(PREFS_ACCOUNT, &raw) {
        log::warn!("auto-lock: settings not kept in the credential store: {e}");
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Why {
    Idle,
    ScreenLocked,
    OtherUser,
    Slept,
}

impl Why {
    fn says(self) -> &'static str {
        match self {
            Why::Idle => "after inactivity",
            Why::ScreenLocked => "the screen locked",
            Why::OtherUser => "another user took the screen",
            Why::Slept => "the computer slept",
        }
    }
}

/// The computer slept between two readings of `os_session::clocks`.
fn slept(before: (u64, u64), now: (u64, u64)) -> bool {
    let with_sleep = now.0.saturating_sub(before.0);
    let without = now.1.saturating_sub(before.1);
    with_sleep.saturating_sub(without) >= SLEPT_MS
}

/// The session left the user's hands since the last check. Only a change counts, so a hint that
/// stays "locked" can't lock the vault again after every unlock.
fn session_left(before: Session, now: Session, slept: bool) -> Option<Why> {
    if slept {
        Some(Why::Slept)
    } else if now.locked == Some(true) && before.locked != Some(true) {
        Some(Why::ScreenLocked)
    } else if now.on_screen == Some(false) && before.on_screen != Some(false) {
        Some(Why::OtherUser)
    } else {
        None
    }
}

/// What holds a key: a vault, or `None` for the one a joining device was sent, which has no vault
/// yet.
type Holder = Option<String>;

/// What one check found to do.
#[derive(Debug, Default, PartialEq)]
struct Due {
    /// Every key goes, whatever its clock says.
    lock_all: Option<Why>,
    /// Opened since the last check, which starts the clock.
    start: Vec<Holder>,
    /// Unused for the whole timeout.
    close: Vec<Holder>,
}

/// One check, over every key held. `used` has no entry for one that arrived since the last check;
/// `left` is `session_left`'s answer.
fn check(
    held: &[Holder],
    used: &BTreeMap<Holder, u64>,
    prefs: &LockPrefs,
    now_ms: u64,
    left: Option<Why>,
) -> Due {
    let mut due = Due::default();
    if held.is_empty() {
        return due;
    }
    due.lock_all = left.filter(|_| prefs.screen_lock);
    if due.lock_all.is_some() {
        return due;
    }
    for holder in held {
        let minutes = prefs.minutes_for(holder);
        let timeout = Duration::from_secs(minutes.max(0) as u64 * 60);
        match used.get(holder) {
            None => due.start.push(holder.clone()),
            Some(last) if minutes > 0 && idle(*last, now_ms) >= timeout => {
                due.close.push(holder.clone())
            }
            Some(_) => {}
        }
    }
    due
}

/// Time since `last`, both in ms since the epoch. A clock set back reads as no idle time.
fn idle(last_ms: u64, now_ms: u64) -> Duration {
    Duration::from_millis(now_ms.saturating_sub(last_ms))
}

/// When reported input happened: no later than the OS's last real input, where the OS says.
fn input_at(now_ms: u64, os_idle: Option<Duration>) -> u64 {
    os_idle.map_or(now_ms, |idle| {
        now_ms.saturating_sub(idle.as_millis().min(u64::MAX as u128) as u64)
    })
}

/// A clock at `last` after input at `at`. Input from before it leaves it alone: a vault can open
/// with none, by a fingerprint, and is shown right after. One the system's clock was set back
/// behind starts over.
fn moved_on(last_ms: u64, at_ms: u64, now_ms: u64) -> u64 {
    if last_ms > now_ms {
        at_ms
    } else {
        last_ms.max(at_ms)
    }
}

/// Rewrite a stored "Immediate" so the setting shows a timeout desktop actually offers.
fn migrate(root: &Path) {
    if let Ok(Some(stored)) = ops::get_meta(root, PREF) {
        if stored.as_i64().is_some_and(|m| m < 0) {
            if let Err(e) = ops::set_meta(root, PREF.into(), SHORTEST_MINUTES.into()) {
                log::warn!("auto-lock: could not rewrite Immediate: {e}");
            }
        }
    }
}

/// Wall-clock ms, not `Instant`: an `Instant` stops while the machine sleeps, and time asleep
/// has to count as inactivity.
pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

struct Clocks {
    /// When each was last used, in ms since the epoch.
    used: BTreeMap<Holder, u64>,
    /// The vault the main window shows, if it is open.
    on_screen: Option<String>,
}

static CLOCKS: Mutex<Clocks> = Mutex::new(Clocks {
    used: BTreeMap::new(),
    on_screen: None,
});

fn clocks() -> MutexGuard<'static, Clocks> {
    CLOCKS.lock().unwrap_or_else(|e| e.into_inner())
}

/// The user used `vault`: in the window, or by a fill or copy from it. It counts as no later than
/// the OS's last real input, so reports while nobody touches the computer don't hold a vault open.
pub fn touch(vault: &str) {
    let now = now_ms();
    let at = input_at(now, os_session::idle());
    // Only a clock that runs: the next check has to see a vault that just opened as new.
    if let Some(last) = clocks().used.get_mut(&Some(vault.to_owned())) {
        *last = moved_on(*last, at, now);
    }
}

/// A key arrived: its clock starts now, and one kept for the fingerprint isn't needed any more.
pub fn opened(vault: Option<&str>) {
    clocks().used.insert(vault.map(str::to_owned), now_ms());
    if let Some(vault) = vault {
        biometric::forget(vault);
    }
}

pub fn closed(vault: Option<&str>) {
    clocks().used.remove(&vault.map(str::to_owned));
}

pub fn closed_all() {
    clocks().used.clear();
}

/// Whether the main window shows an open vault, and not a lock screen.
pub fn vault_on_screen() -> bool {
    let shown = clocks().on_screen.clone();
    shown.is_some_and(|vault| open_vaults::is_open(&vault))
}

/// The open vaults as a list of them goes: the one on screen, then the last used first.
pub fn open_by_use() -> Vec<String> {
    let clocks = clocks();
    let mut open = vault_crypto::open_vaults();
    open.sort_by_key(|vault| {
        let holder = Some(vault.clone());
        let used = clocks.used.get(&holder).copied().unwrap_or(0);
        (clocks.on_screen != holder, std::cmp::Reverse(used))
    });
    open
}

#[cfg(test)]
pub fn last_used(vault: &str) -> Option<u64> {
    clocks().used.get(&Some(vault.to_owned())).copied()
}

/// Input in either window. It says nothing about the vaults that are open in the background.
#[tauri::command]
pub fn autolock_touch() {
    let shown = clocks().on_screen.clone();
    if let Some(vault) = shown {
        touch(&vault);
    }
}

/// The main window shows another vault, or with none a lock screen.
#[tauri::command]
pub fn autolock_vault_on_screen(vault_id: Option<String>) {
    clocks().on_screen = vault_id;
    autolock_touch();
}

/// What the webview hears. No vault: every one closed.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Locked {
    vault_id: Option<String>,
    others_open: bool,
}

fn tell(app: &AppHandle, vault: Option<&str>, why: Why) {
    let payload = Locked {
        vault_id: vault.map(str::to_owned),
        others_open: !open_vaults::none(),
    };
    if let Err(e) = app.emit(LOCKED_EVENT, payload) {
        log::warn!("auto-lock event not delivered: {e}");
    }
    log::info!("auto-locked: {}", why.says());
}

/// Every key this process holds.
fn held() -> Vec<Holder> {
    let mut held: Vec<Holder> = vault_crypto::open_vaults().into_iter().map(Some).collect();
    if !vault_crypto::is_locked(None) {
        held.push(None);
    }
    held
}

fn run(app: &AppHandle, left: Option<Why>) {
    // From here, as the vault window may be gone: on Wayland closing it destroys it.
    if close_due(left, |vault, why| tell(app, vault, why)) {
        spotlight::hide(app);
    }
}

#[cfg(test)]
pub fn simulate_screen_lock() {
    let saved = PREFS.lock().unwrap().replace(LockPrefs::default());
    close_due(Some(Why::ScreenLocked), |_, _| {});
    *PREFS.lock().unwrap() = saved;
}

#[cfg(test)]
pub fn simulate_idle() {
    let saved = PREFS.lock().unwrap().replace(LockPrefs::default());
    for id in held() {
        clocks().used.insert(id, 1);
    }
    close_due(None, |_, _| {});
    *PREFS.lock().unwrap() = saved;
}

/// Close what is due. True if that closed the last vault open.
fn close_due(left: Option<Why>, tell: impl Fn(Option<&str>, Why)) -> bool {
    let was_open = !open_vaults::none();
    // Also with every vault locked: this wipes the keys an idle lock kept.
    if left.is_some() {
        biometric::forget_all();
    }
    biometric::expire();
    let settings = prefs();
    // Invalidate pending unlocks before checking which keys are loaded.
    let group_lock = left.filter(|why| {
        (*why == Why::OtherUser || settings.screen_lock) && crate::local_unlock::session_left()
    });
    let held = held();
    let due = {
        let mut clocks = clocks();
        clocks.used.retain(|holder, _| held.contains(holder));
        check(&held, &clocks.used, &settings, now_ms(), left)
    };
    if let Some(why) = due.lock_all.or(group_lock) {
        open_vaults::close_all();
        tell(None, why);
    }
    for holder in due.start {
        opened(holder.as_deref());
    }
    for holder in due.close {
        if holder
            .as_deref()
            .is_some_and(crate::local_unlock::keep_open)
        {
            continue;
        }
        open_vaults::close(holder.as_deref(), true);
        if holder.is_some() {
            tell(holder.as_deref(), Why::Idle);
        }
    }
    was_open && open_vaults::none()
}

pub fn start(app: AppHandle) {
    let root = storage::data_dir(&app).ok();
    if let Some(root) = &root {
        migrate(root);
    }
    std::thread::spawn(move || {
        // Here, not on the main thread: a credential store can stop to ask for a password.
        {
            let mut prefs = PREFS.lock().unwrap();
            let meta = root.as_deref().map(ops::read_meta);
            *prefs = Some(load(
                &meta.and_then(Result::ok).unwrap_or_default(),
                || secure_store::read(PREFS_ACCOUNT),
                |raw| secure_store::write(PREFS_ACCOUNT, raw),
            ));
        }
        let mut session = os_session::session();
        let mut clocks = os_session::clocks();
        loop {
            std::thread::sleep(Duration::from_secs(CHECK_SECONDS));
            let (now_session, now_clocks) = (os_session::session(), os_session::clocks());
            let left = session_left(session, now_session, slept(clocks, now_clocks));
            (session, clocks) = (now_session, now_clocks);
            run(&app, left);
            files::sweep_again();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    const ON: LockPrefs = LockPrefs {
        minutes: 5,
        screen_lock: true,
        vaults: BTreeMap::new(),
    };
    const OFF: LockPrefs = LockPrefs {
        minutes: 5,
        screen_lock: false,
        vaults: BTreeMap::new(),
    };

    fn at_desk() -> Session {
        Session {
            locked: Some(false),
            on_screen: Some(true),
        }
    }

    #[test]
    fn the_timeout_defaults_to_15_minutes() {
        assert_eq!(LockPrefs::default().minutes, 15);
        assert_eq!(stored_minutes(Some(&json!("5"))), None);
    }

    #[test]
    fn the_timeout_is_the_stored_minutes() {
        assert_eq!(stored_minutes(Some(&json!(30))), Some(30));
        assert_eq!(stored_minutes(Some(&json!(0))), Some(0));
    }

    #[test]
    fn a_stored_immediate_counts_as_the_shortest_timeout() {
        assert_eq!(stored_minutes(Some(&json!(-1))), Some(5));
    }

    const MINUTE: u64 = 60_000;
    const NOW: u64 = 1_000 * MINUTE;

    fn vault(id: &str) -> Holder {
        Some(id.into())
    }

    /// Clocks last used this many ms ago.
    fn used(ago: &[(&str, u64)]) -> BTreeMap<Holder, u64> {
        ago.iter().map(|(id, ms)| (vault(id), NOW - ms)).collect()
    }

    fn closes(ids: &[&str]) -> Due {
        Due {
            close: ids.iter().map(|id| vault(id)).collect(),
            ..Due::default()
        }
    }

    #[test]
    fn each_vault_closes_once_its_own_timeout_has_passed() {
        let held = [vault("family"), vault("personal")];
        let at = |family, personal| {
            let used = used(&[("family", family), ("personal", personal)]);
            check(&held, &used, &ON, NOW, None)
        };
        assert_eq!(at(5 * MINUTE - 1, 0), Due::default());
        assert_eq!(at(5 * MINUTE, 0), closes(&["family"]));
        assert_eq!(at(5 * MINUTE, 6 * MINUTE), closes(&["family", "personal"]));
    }

    #[test]
    fn a_vault_goes_by_its_own_timeout_and_the_rest_by_the_devices() {
        let prefs = LockPrefs {
            minutes: 15,
            ..own_timeouts(&[("personal", 60), ("work", 5), ("notes", 0)])
        };
        let held = ["family", "notes", "personal", "work"].map(vault);
        let at = |ms| {
            let used = used(&["family", "notes", "personal", "work"].map(|id| (id, ms)));
            check(&held, &used, &prefs, NOW, None)
        };
        assert_eq!(at(5 * MINUTE), closes(&["work"]));
        assert_eq!(at(15 * MINUTE), closes(&["family", "work"]));
        assert_eq!(at(60 * MINUTE), closes(&["family", "personal", "work"]));
        // A joining device's key has no vault, so it goes by the device's.
        let used = BTreeMap::from([(None, NOW - 15 * MINUTE)]);
        assert_eq!(check(&[None], &used, &prefs, NOW, None).close, [None]);
    }

    fn own_timeouts(vaults: &[(&str, i64)]) -> LockPrefs {
        LockPrefs {
            vaults: vaults.iter().map(|(id, m)| (id.to_string(), *m)).collect(),
            ..ON
        }
    }

    #[test]
    fn never_locks_under_never() {
        let never = LockPrefs { minutes: 0, ..OFF };
        let used = used(&[("personal", 900 * MINUTE)]);
        assert_eq!(
            check(&[vault("personal")], &used, &never, NOW, None),
            Due::default()
        );
    }

    #[test]
    fn a_vault_opened_since_the_last_check_starts_its_clock_and_touches_no_other() {
        let held = [vault("family"), vault("personal")];
        let due = check(&held, &used(&[("family", 6 * MINUTE)]), &ON, NOW, None);
        assert_eq!(due.start, [vault("personal")]);
        assert_eq!(due.close, [vault("family")]);
    }

    #[test]
    fn a_joining_devices_key_has_a_clock_too() {
        assert_eq!(
            check(&[None], &BTreeMap::new(), &ON, NOW, None).start,
            [None]
        );
        let used = BTreeMap::from([(None, NOW - 5 * MINUTE)]);
        assert_eq!(check(&[None], &used, &ON, NOW, None).close, [None]);
    }

    #[test]
    fn with_nothing_open_there_is_nothing_to_do() {
        let used = used(&[("personal", 900 * MINUTE)]);
        assert_eq!(
            check(&[], &used, &ON, NOW, Some(Why::Slept)),
            Due::default()
        );
    }

    #[test]
    fn the_session_leaving_locks_every_vault_whatever_the_timeout() {
        let never = LockPrefs { minutes: 0, ..ON };
        let held = [vault("family"), vault("personal")];
        for why in [Why::ScreenLocked, Why::OtherUser, Why::Slept] {
            // Even with one unlocked in the same few seconds.
            let due = check(&held, &used(&[("family", 0)]), &never, NOW, Some(why));
            assert_eq!(
                due,
                Due {
                    lock_all: Some(why),
                    ..Due::default()
                }
            );
        }
    }

    #[test]
    fn with_the_setting_off_only_the_timeout_locks() {
        let held = [vault("family"), vault("personal")];
        let used = used(&[("family", 0), ("personal", 5 * MINUTE)]);
        assert_eq!(
            check(&held, &used, &OFF, NOW, Some(Why::ScreenLocked)),
            closes(&["personal"])
        );
    }

    // The clocks are the process's own, shared with the tests that lock and unlock.
    #[test]
    fn input_counts_for_the_vault_on_screen_and_a_fill_for_its_own() {
        let _g = crate::pairing::test_lock();
        open_vaults::close_all();
        for id in ["family", "personal"] {
            open_vaults::testing::open(id);
            clocks().used.insert(vault(id), 1);
        }
        autolock_vault_on_screen(vault("personal"));
        assert!(vault_on_screen());
        assert!(last_used("personal") > Some(1));
        assert_eq!(last_used("family"), Some(1));

        clocks().used.insert(vault("personal"), 1);
        autolock_touch();
        assert!(last_used("personal") > Some(1));
        touch("family");
        assert!(last_used("family") > Some(1));

        // A lock screen: typing on it holds nothing open.
        clocks().used.insert(vault("personal"), 1);
        autolock_vault_on_screen(None);
        autolock_touch();
        assert_eq!(last_used("personal"), Some(1));
        assert!(!vault_on_screen());

        autolock_vault_on_screen(vault("personal"));
        open_vaults::close(Some("personal"), true);
        assert!(!vault_on_screen());
        // It has no clock now, and input can't start one: the next check does, from its unlock.
        open_vaults::testing::open("personal");
        autolock_touch();
        assert_eq!(last_used("personal"), None);
        autolock_vault_on_screen(None);
        open_vaults::close_all();
    }

    /// Quick Access goes then. While another vault is open it still has something to find.
    #[test]
    fn a_check_says_when_it_closed_the_last_vault_open() {
        let _g = crate::pairing::test_lock();
        open_vaults::close_all();
        *PREFS.lock().unwrap() = Some(ON);
        let told = RefCell::new(Vec::new());
        let closed_last = |left| {
            close_due(left, |vault, _| {
                told.borrow_mut().push(vault.map(str::to_owned))
            })
        };
        let open = |id: &str, used: u64| {
            open_vaults::testing::open(id);
            clocks().used.insert(vault(id), used);
        };
        assert!(!closed_last(Some(Why::Slept)));
        open("family", 1);
        open("personal", now_ms());
        assert!(!closed_last(None));
        assert!(!open_vaults::is_open("family") && open_vaults::is_open("personal"));
        clocks().used.insert(vault("personal"), 1);
        assert!(closed_last(None));
        assert!(!closed_last(None));

        open("family", now_ms());
        open("personal", now_ms());
        assert!(closed_last(Some(Why::ScreenLocked)));
        assert!(open_vaults::none());
        assert_eq!(told.take(), [vault("family"), vault("personal"), None]);
        *PREFS.lock().unwrap() = None;
    }

    #[test]
    fn open_vaults_are_listed_with_the_one_on_screen_first_then_by_last_use() {
        let _g = crate::pairing::test_lock();
        open_vaults::close_all();
        for (id, at) in [("family", 3), ("personal", 1), ("work", 2)] {
            open_vaults::testing::open(id);
            clocks().used.insert(vault(id), at);
        }
        clocks().on_screen = None;
        assert_eq!(open_by_use(), ["family", "work", "personal"]);
        clocks().on_screen = vault("personal");
        assert_eq!(open_by_use(), ["personal", "family", "work"]);
        // Locked behind its unlock screen: the others keep their order.
        open_vaults::close(Some("personal"), false);
        assert_eq!(open_by_use(), ["family", "work"]);
        clocks().on_screen = None;
        open_vaults::close_all();
    }

    #[test]
    fn the_window_hears_which_vault_closed_and_whether_others_are_open() {
        let json = |vault_id, others_open| {
            serde_json::to_value(Locked {
                vault_id,
                others_open,
            })
            .unwrap()
        };
        assert_eq!(
            json(vault("v1"), true),
            json!({ "vaultId": "v1", "othersOpen": true })
        );
        assert_eq!(
            json(None, false),
            json!({ "vaultId": null, "othersOpen": false })
        );
    }

    #[test]
    fn the_screen_locking_or_another_user_taking_it_is_a_change() {
        let locked = Session {
            locked: Some(true),
            ..at_desk()
        };
        let away = Session {
            on_screen: Some(false),
            ..at_desk()
        };
        assert_eq!(
            session_left(at_desk(), locked, false),
            Some(Why::ScreenLocked)
        );
        assert_eq!(session_left(at_desk(), away, false), Some(Why::OtherUser));
        // A first reading that couldn't tell counts as unlocked and on screen.
        assert_eq!(
            session_left(Session::default(), locked, false),
            Some(Why::ScreenLocked)
        );
        assert_eq!(session_left(at_desk(), at_desk(), false), None);
    }

    #[test]
    fn a_session_that_stays_locked_locks_once() {
        let locked = Session {
            locked: Some(true),
            ..at_desk()
        };
        let away = Session {
            on_screen: Some(false),
            ..at_desk()
        };
        assert_eq!(session_left(locked, locked, false), None);
        assert_eq!(session_left(away, away, false), None);
        assert_eq!(session_left(locked, at_desk(), false), None);
        assert_eq!(
            session_left(Session::default(), Session::default(), false),
            None
        );
    }

    #[test]
    fn sleeping_counts_whatever_the_screen_says() {
        assert_eq!(session_left(at_desk(), at_desk(), true), Some(Why::Slept));
    }

    #[test]
    fn a_gap_between_the_clocks_is_sleep() {
        // Two seconds on both: awake.
        assert!(!slept((10_000, 9_000), (12_000, 11_000)));
        // A minute asleep: the clock that counts sleep ran 60 s ahead.
        assert!(slept((10_000, 9_000), (72_000, 11_000)));
        assert!(slept((10_000, 9_000), (17_000, 11_000)));
        assert!(!slept((10_000, 9_000), (16_999, 11_000)));
        // A check that ran late (a busy machine, App Nap) moved both clocks alike.
        assert!(!slept((10_000, 9_000), (70_000, 69_000)));
    }

    #[test]
    fn reported_input_counts_no_later_than_the_os_saw_input() {
        assert_eq!(input_at(600_000, None), 600_000);
        assert_eq!(input_at(600_000, Some(Duration::ZERO)), 600_000);
        assert_eq!(input_at(600_000, Some(Duration::from_secs(300))), 300_000);
        assert_eq!(input_at(1_000, Some(Duration::from_secs(300))), 0);
    }

    #[test]
    fn input_from_before_a_vault_opened_does_not_move_its_clock_back() {
        assert_eq!(moved_on(NOW, NOW - 20 * MINUTE, NOW + 1), NOW);
        assert_eq!(moved_on(NOW, NOW + MINUTE, NOW + MINUTE), NOW + MINUTE);
        // The system's clock was set back an hour: this one can't stay ahead of it.
        assert_eq!(moved_on(NOW + 60 * MINUTE, NOW, NOW), NOW);
    }

    #[test]
    fn idle_time_is_wall_clock_and_never_negative() {
        assert_eq!(idle(1_000, 61_000), Duration::from_secs(60));
        assert_eq!(idle(61_000, 1_000), Duration::ZERO);
    }

    #[test]
    fn migrate_rewrites_a_stored_immediate_only() {
        let dir = tempfile::tempdir().unwrap();
        ops::set_meta(dir.path(), PREF.into(), json!(-1)).unwrap();
        migrate(dir.path());
        assert_eq!(ops::get_meta(dir.path(), PREF).unwrap(), Some(json!(5)));

        ops::set_meta(dir.path(), PREF.into(), json!(30)).unwrap();
        migrate(dir.path());
        assert_eq!(ops::get_meta(dir.path(), PREF).unwrap(), Some(json!(30)));

        let empty = tempfile::tempdir().unwrap();
        migrate(empty.path());
        assert_eq!(ops::get_meta(empty.path(), PREF).unwrap(), None);
    }

    #[test]
    fn the_settings_default_to_15_minutes_and_locking_with_the_screen() {
        assert_eq!(
            LockPrefs::from_meta(&Map::new()),
            LockPrefs { minutes: 15, ..ON }
        );
        assert_eq!(
            LockPrefs::from_meta(&meta_of(json!(0), json!(false))),
            LockPrefs { minutes: 0, ..OFF }
        );
    }

    fn meta_of(minutes: Value, screen: Value) -> Map<String, Value> {
        Map::from_iter([
            (PREF.into(), minutes),
            (SCREEN_PREF.into(), screen),
            ("pref.clipboardClearSeconds".into(), json!(5)),
        ])
    }

    fn own(vault: &str) -> String {
        format!("{PREF}:{vault}")
    }

    #[test]
    fn the_stored_settings_win_over_meta_json() {
        let written = RefCell::new(None::<String>);
        let prefs = load(
            &meta_of(json!(0), json!(false)),
            || Ok(Some(r#"{"minutes":30,"screenLock":true}"#.into())),
            |raw| {
                *written.borrow_mut() = Some(raw.into());
                Ok(())
            },
        );
        assert_eq!(prefs, LockPrefs { minutes: 30, ..ON });
        assert_eq!(*written.borrow(), None);
    }

    #[test]
    fn with_nothing_stored_meta_json_is_taken_once_and_stored() {
        let written = RefCell::new(None::<String>);
        let prefs = load(
            &meta_of(json!(60), json!(false)),
            || Ok(None),
            |raw| {
                *written.borrow_mut() = Some(raw.into());
                Ok(())
            },
        );
        let expected = LockPrefs { minutes: 60, ..OFF };
        assert_eq!(prefs, expected);
        let stored: LockPrefs = serde_json::from_str(written.borrow().as_deref().unwrap()).unwrap();
        assert_eq!(stored, expected);
    }

    #[test]
    fn a_store_that_cannot_be_read_is_not_overwritten() {
        let written = RefCell::new(false);
        let prefs = load(
            &meta_of(json!(60), json!(true)),
            || Err("locked".into()),
            |_| {
                *written.borrow_mut() = true;
                Ok(())
            },
        );
        assert_eq!(prefs.minutes, 60);
        assert!(!*written.borrow());
    }

    #[test]
    fn a_stored_copy_that_does_not_parse_is_replaced_from_meta_json() {
        let written = RefCell::new(None::<String>);
        let prefs = load(
            &meta_of(json!(30), json!(true)),
            || Ok(Some("{".into())),
            |raw| {
                *written.borrow_mut() = Some(raw.into());
                Ok(())
            },
        );
        assert_eq!(prefs.minutes, 30);
        assert!(written.borrow().is_some());
    }

    #[test]
    fn a_vaults_own_timeout_is_kept_and_read_with_the_rest() {
        let mut meta = meta_of(json!(15), json!(true));
        meta.insert(own("work"), json!(5));
        meta.insert(own("personal"), json!("60"));
        let expected = LockPrefs {
            minutes: 15,
            ..own_timeouts(&[("work", 5)])
        };
        let written = RefCell::new(String::new());
        let keep = |raw: &str| {
            *written.borrow_mut() = raw.into();
            Ok(())
        };
        assert_eq!(load(&meta, || Ok(None), keep), expected);
        // From here on meta.json has no say in it.
        let kept = || Ok(Some(written.borrow().clone()));
        assert_eq!(load(&Map::new(), kept, |_| Ok(())), expected);
        assert_eq!(load(&meta, || Err("locked".into()), |_| Ok(())), expected);
    }

    #[test]
    fn a_stored_immediate_reads_as_the_shortest_timeout() {
        let prefs = load(
            &meta_of(json!(15), json!(true)),
            || Ok(Some(r#"{"minutes":-1,"screenLock":true}"#.into())),
            |_| Ok(()),
        );
        assert_eq!(prefs.minutes, 5);
    }

    #[test]
    fn settings_change_one_lock_setting_at_a_time_and_nothing_else() {
        let p = ON;
        assert_eq!(
            p.with(PREF, Some(&json!(60))),
            Some(LockPrefs { minutes: 60, ..ON })
        );
        assert_eq!(p.with(SCREEN_PREF, Some(&json!(false))), Some(OFF));
        // Removed: back to the default.
        let off = LockPrefs { minutes: 0, ..OFF };
        assert_eq!(off.with(PREF, None).map(|p| p.minutes), Some(15));
        assert_eq!(
            off.with(SCREEN_PREF, None).map(|p| p.screen_lock),
            Some(true)
        );
        assert_eq!(p.with("pref.clipboardClearSeconds", Some(&json!(5))), None);
        let work = own_timeouts(&[("work", 30)]);
        assert_eq!(p.with(&own("work"), Some(&json!(30))), Some(work.clone()));
        assert_eq!(work.with(&own("work"), None), Some(ON));
    }

    // The only test that touches the process's copy; the store's cache is shared, hence the lock.
    #[test]
    fn a_setting_written_is_what_settings_reads_and_what_is_kept() {
        let _g = crate::pairing::test_lock();
        pref_written(PREF, Some(&json!(30)));
        pref_written(SCREEN_PREF, Some(&json!(false)));
        pref_written("pref.clipboardClearSeconds", Some(&json!(5)));
        assert_eq!(pref_value(PREF), Some(Some(json!(30))));
        assert_eq!(pref_value(SCREEN_PREF), Some(Some(json!(false))));
        assert_eq!(pref_value("pref.clipboardClearSeconds"), None);
        let kept = secure_store::read(PREFS_ACCOUNT).unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<LockPrefs>(&kept).unwrap(),
            LockPrefs { minutes: 30, ..OFF }
        );
        assert_eq!(prefs(), LockPrefs { minutes: 30, ..OFF });
        pref_written(PREF, None);
        assert_eq!(pref_value(PREF), Some(Some(json!(15))));

        pref_written(&own("work"), Some(&json!(5)));
        assert_eq!(pref_value(&own("work")), Some(Some(json!(5))));
        // Answered from here too, so nothing written to meta.json for it is ever shown.
        assert_eq!(pref_value(&own("personal")), Some(None));
        pref_written(&own("work"), None);
        assert_eq!(pref_value(&own("work")), Some(None));
    }

    #[test]
    fn settings_read_the_copy_the_lock_runs_on() {
        let p = LockPrefs { minutes: 60, ..OFF };
        assert_eq!(p.get(PREF), Some(Some(json!(60))));
        assert_eq!(p.get(SCREEN_PREF), Some(Some(json!(false))));
        assert_eq!(p.get("pref.clipboardClearSeconds"), None);
    }
}
