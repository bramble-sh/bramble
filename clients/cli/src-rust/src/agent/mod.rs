//! The background process that owns the data dir and holds the open vault. Every command reaches
//! it over the socket; nothing else touches the files. See docs/cli.md, "Processes".

mod harden;
mod peer;

use std::{
    cell::{Cell, RefCell},
    fs::{File, OpenOptions},
    future::Future,
    io::Write,
    path::{Path, PathBuf},
    pin::Pin,
    rc::Rc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde_json::json;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    net::{
        unix::{OwnedReadHalf, OwnedWriteHalf},
        UnixListener, UnixStream,
    },
    sync::Mutex,
    time::{Instant, MissedTickBehavior},
};

use crate::{
    commands::{Asker, Host, Question, Scope},
    engine::{Engine, Log},
    paths,
    protocol::{self, Handled, Request, ToAgent, ToClient},
    BUNDLE,
};

/// `bramble config idle-lock`, in minutes (src/commands/config.ts).
pub const IDLE_LOCK_KEY: &str = "cli.idleLockMinutes";
/// `bramble config max-unlock`, in minutes, or "off".
pub const MAX_UNLOCK_KEY: &str = "cli.maxUnlockMinutes";
const LOCK_MINUTES: std::ops::RangeInclusive<u64> = 1..=1440;
const IDLE_LOCK_FALLBACK_MINUTES: u64 = 15;

/// How long a client that connected gets to send its request: it sends it at once.
const REQUEST_WAIT: Duration = Duration::from_secs(10);

/// A question's failure when nobody answered it within the idle lock, which the TypeScript half
/// (src/ui.ts) words for the terminal in its own language.
pub const UNANSWERED: &str = "unanswered";

/// How often the wall clock is read for an idle lock that came due while the computer slept. The
/// timers here stop during sleep, as the monotonic clock does; the wall clock runs on.
const WALL_CLOCK_CHECK: Duration = Duration::from_secs(10);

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

/// The open vault's time, on both clocks (see `WALL_CLOCK_CHECK`).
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

    /// Only ever shortens: a program that finds the vault open can't give itself longer by
    /// changing the setting. A longer one waits for the next unlock.
    fn at_most(&mut self, max: Option<Duration>) {
        self.max = match (self.max, max) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
    }

    /// What is left of `max`, by whichever clock is further on. None without one.
    fn left(&self) -> Option<Duration> {
        let slept = SystemTime::now()
            .duration_since(self.wall)
            .unwrap_or_default();
        let open = slept.max(self.monotonic.elapsed());
        self.max.map(|max| max.saturating_sub(open))
    }
}

/// The agent's log, beside the vaults and owner-only. Never a secret in it: requests are logged by
/// command name and caller, never their arguments.
struct FileLog(RefCell<File>);

impl Log for FileLog {
    fn write(&self, level: &str, message: &str) {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let _ = writeln!(self.0.borrow_mut(), "{secs} [{level}] {message}");
    }
}

pub fn run() -> Result<(), String> {
    let data_dir = paths::data_dir()?;
    std::fs::create_dir_all(&data_dir).map_err(|e| format!("{}: {e}", data_dir.display()))?;
    vault_store::restrict_dir(&data_dir)?;
    // The agent's own files, apart from the vaults (and from the desktop app's files, when the data
    // dir is the desktop's).
    let own = paths::lock_path(&data_dir);
    let own = own.parent().ok_or("no agent folder")?;
    std::fs::create_dir_all(own).map_err(|e| format!("{}: {e}", own.display()))?;
    vault_store::restrict_dir(own)?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(paths::lock_path(&data_dir))
        .map_err(|e| format!("agent lock: {e}"))?;
    vault_store::restrict_file(&paths::lock_path(&data_dir))?;
    if lock.try_lock().is_err() {
        // Another agent has this data dir; the client will reach that one.
        return Ok(());
    }
    harden::harden();
    // Everything the agent creates is owner-only from the start: the vaults, its log, and an
    // export, whose temporary file a writer elsewhere (core-rust's KeePass) creates itself.
    // SAFETY: a plain syscall on this process.
    unsafe {
        libc::umask(0o077);
    }
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(paths::log_path(&data_dir))
        .map_err(|e| format!("agent log: {e}"))?;
    vault_store::restrict_file(&paths::log_path(&data_dir))?;
    let log: Rc<dyn Log> = Rc::new(FileLog(RefCell::new(log_file)));

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let local = tokio::task::LocalSet::new();
    let result = local.block_on(
        &runtime,
        serve(data_dir, Timers::from_env(), log.clone(), lock),
    );
    if let Err(e) = &result {
        log.write("error", e);
    }
    result
}

/// `lock` is the agent lock, held until this agent stops or steps aside.
async fn serve(
    data_dir: PathBuf,
    timers: Timers,
    log: Rc<dyn Log>,
    lock: std::fs::File,
) -> Result<(), String> {
    let own = protocol::program_id();
    let socket = paths::socket_path(&data_dir);
    // Ours to replace: we hold the lock, so whatever is there is a dead agent's.
    let _ = std::fs::remove_file(&socket);
    let listener = UnixListener::bind(&socket).map_err(|e| format!("{}: {e}", socket.display()))?;
    vault_store::restrict_file(&socket)?;

    let host = Rc::new(Host::new(data_dir.clone()));
    let engine = Engine::new(host.clone(), log.clone()).await?;
    engine.eval("bramble-cli.js", BUNDLE).await?;
    let drive_log = log.clone();
    let drive = engine.drive();
    tokio::task::spawn_local(async move {
        if let Err(e) = drive.await {
            drive_log.write("error", &format!("a background job failed: {e}"));
        }
    });
    log.write("info", "agent started");

    let mut unlocked: Option<Unlocked> = None;
    let mut deadline = Instant::now() + timers.exit_when_locked;
    // The same deadline on the wall clock, which runs on while the computer sleeps: a vault left
    // unlocked before a night's sleep is locked before the first command after it is served.
    let mut idle_at = SystemTime::now() + timers.exit_when_locked;
    let mut wall_clock = tokio::time::interval(WALL_CLOCK_CHECK);
    wall_clock.set_missed_tick_behavior(MissedTickBehavior::Delay);
    // Set by a question nobody answered for as long as the idle lock waits.
    let unanswered = Rc::new(Cell::new(false));
    let mut stepping_aside = None;
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let (stream, _) = accepted.map_err(|e| e.to_string())?;
                if unlocked.is_some() && SystemTime::now() >= idle_at {
                    time_up(&engine, &host, &log, unlocked.take()).await;
                }
                match peer::same_user(&stream) {
                    Err(e) => {
                        log.write("warn", &e);
                        continue;
                    }
                    Ok(pid) => {
                        let left = match &unlocked {
                            Some(vault) => vault.left(),
                            None => timers.max_unlock(&data_dir),
                        };
                        let idle = timers.idle_lock(&data_dir);
                        let asking = Asking { wait: left.map_or(idle, |l| l.min(idle)), unanswered: unanswered.clone() };
                        match serve_connection(stream, &engine, &host, &log, &own, &peer::program(pid), asking).await {
                            Served::Ran { unlocked_at } => {
                                unlocked = unlocked_at.map(|at| match unlocked.take() {
                                    Some(same) if same.at == at => same,
                                    _ => Unlocked::new(at),
                                });
                            }
                            Served::NothingRan => {}
                            Served::OtherProgram(hang_up) => {
                                stepping_aside = Some(hang_up);
                                break;
                            }
                        }
                    }
                }
                if unanswered.replace(false) && unlocked.is_some() {
                    time_up(&engine, &host, &log, unlocked.take()).await;
                }
                let wait = match &mut unlocked {
                    Some(vault) => {
                        vault.at_most(timers.max_unlock(&data_dir));
                        let idle = timers.idle_lock(&data_dir);
                        vault.left().map_or(idle, |l| l.min(idle))
                    }
                    None => timers.exit_when_locked,
                };
                deadline = Instant::now() + wait;
                idle_at = SystemTime::now() + wait;
            }
            _ = tokio::time::sleep_until(deadline) => {
                if unlocked.is_none() {
                    break;
                }
                time_up(&engine, &host, &log, unlocked.take()).await;
                deadline = Instant::now() + timers.exit_when_locked;
                idle_at = SystemTime::now() + timers.exit_when_locked;
            }
            _ = wall_clock.tick(), if unlocked.is_some() => {
                if SystemTime::now() >= idle_at {
                    time_up(&engine, &host, &log, unlocked.take()).await;
                    deadline = Instant::now() + timers.exit_when_locked;
                    idle_at = SystemTime::now() + timers.exit_when_locked;
                }
            }
        }
    }
    // In this order, so the client this agent hangs up on starts a new one when it tries again:
    // the socket gone, nothing listening, the lock free.
    let _ = std::fs::remove_file(&socket);
    drop(listener);
    drop(lock);
    drop(stepping_aside);
    log.write("info", "agent stopped");
    Ok(())
}

/// The idle lock, or the end of `max-unlock`: the `lock` any terminal could send, sent by the agent
/// itself.
async fn time_up(engine: &Engine, host: &Host, log: &Rc<dyn Log>, vault: Option<Unlocked>) {
    let lock = json!({ "command": "lock", "interactive": false }).to_string();
    *host.scope.borrow_mut() = Some(Scope {
        asker: Rc::new(Nobody),
        grants: vec![],
        writes: vec![],
    });
    let locked = engine.call("__brambleHandle", &lock).await;
    *host.scope.borrow_mut() = None;
    if let Err(e) = locked {
        log.write("error", &format!("the agent's own lock failed: {e}"));
    }
    let at_the_limit = vault.and_then(|v| v.left()).is_some_and(|l| l.is_zero());
    log.write(
        "info",
        if at_the_limit {
            "locked at the max-unlock limit"
        } else {
            "locked after the idle timeout"
        },
    );
}

/// How long a command's question waits for its answer, which is as long as the idle lock, or what
/// is left of `max-unlock`: a question left open must not keep the vault open past either.
/// `unanswered` is set when one didn't come, and the agent locks once the command has ended.
struct Asking {
    wait: Duration,
    unanswered: Rc<Cell<bool>>,
}

/// What serving one connection came to.
enum Served {
    /// The command ran, and left a vault open that was unlocked then, or none.
    Ran { unlocked_at: Option<u64> },
    /// It didn't get that far, or its answer didn't say.
    NothingRan,
    /// The client is another program file, an update most likely: hang up on it without taking
    /// the request, once this agent has stepped aside, and its retry starts an agent of its own.
    OtherProgram(Writer),
}

type Reader = Rc<Mutex<Lines<BufReader<OwnedReadHalf>>>>;
type Writer = Rc<Mutex<OwnedWriteHalf>>;

async fn send(writer: &Writer, message: &ToClient) -> Result<(), String> {
    let mut line = serde_json::to_string(message).map_err(|e| e.to_string())?;
    line.push('\n');
    writer
        .lock()
        .await
        .write_all(line.as_bytes())
        .await
        .map_err(|e| format!("the client went away: {e}"))
}

async fn receive(reader: &Reader) -> Result<ToAgent, String> {
    let line = reader
        .lock()
        .await
        .next_line()
        .await
        .map_err(|e| e.to_string())?
        .ok_or("the client went away")?;
    serde_json::from_str(&line).map_err(|e| format!("bad message from the client: {e}"))
}

/// The client on this connection, answering a command's questions.
struct SocketAsker {
    reader: Reader,
    writer: Writer,
    wait: Duration,
    unanswered: Rc<Cell<bool>>,
}

impl Asker for SocketAsker {
    fn ask(&self, q: Question) -> Pin<Box<dyn Future<Output = Result<String, String>>>> {
        let (reader, writer) = (self.reader.clone(), self.writer.clone());
        let unanswered = self.unanswered.clone();
        let until = SystemTime::now() + self.wait;
        Box::pin(async move {
            let ask = ToClient::Ask {
                kind: q.kind,
                prompt: q.prompt,
                choices: q.choices,
            };
            send(&writer, &ask).await?;
            // Read in short waits, the wall clock checked between them, so time asleep counts.
            // Cancelling a read is safe: a line half read stays buffered for the next.
            let answer = loop {
                let left = until.duration_since(SystemTime::now()).unwrap_or_default();
                if left.is_zero() {
                    unanswered.set(true);
                    return Err(UNANSWERED.into());
                }
                let wait = left.min(WALL_CLOCK_CHECK);
                if let Ok(answer) = tokio::time::timeout(wait, receive(&reader)).await {
                    break answer?;
                }
            };
            match answer {
                ToAgent::Answer { answer } => Ok(answer),
                ToAgent::Request(_) => Err("the client sent a request instead of an answer".into()),
            }
        })
    }

    fn say(&self, line: String) -> Pin<Box<dyn Future<Output = Result<(), String>>>> {
        let writer = self.writer.clone();
        Box::pin(async move { send(&writer, &ToClient::Say { line }).await })
    }
    fn alive(&self) -> Pin<Box<dyn Future<Output = bool>>> {
        let writer = self.writer.clone();
        Box::pin(async move { send(&writer, &ToClient::Ping).await.is_ok() })
    }
}

/// For the agent's own requests (`time_up`): nobody to ask.
struct Nobody;

impl Asker for Nobody {
    fn ask(&self, _: Question) -> Pin<Box<dyn Future<Output = Result<String, String>>>> {
        Box::pin(async { Err("nobody to ask".to_string()) })
    }
    fn say(&self, _: String) -> Pin<Box<dyn Future<Output = Result<(), String>>>> {
        Box::pin(async { Ok(()) })
    }
    fn alive(&self) -> Pin<Box<dyn Future<Output = bool>>> {
        Box::pin(async { true })
    }
}

/// Grants must be absolute: the client resolves paths against its own working directory.
fn check_grants(grants: &[PathBuf]) -> Result<(), String> {
    match grants.iter().find(|p| !Path::is_absolute(p)) {
        Some(p) => Err(format!("{} isn't an absolute path", p.display())),
        None => Ok(()),
    }
}

/// Serves one request.
async fn serve_connection(
    stream: UnixStream,
    engine: &Engine,
    host: &Rc<Host>,
    log: &Rc<dyn Log>,
    own: &str,
    caller: &str,
    asking: Asking,
) -> Served {
    let (read, write) = stream.into_split();
    let reader: Reader = Rc::new(Mutex::new(BufReader::new(read).lines()));
    let writer: Writer = Rc::new(Mutex::new(write));
    // A client that connects and says nothing holds the agent, and its idle lock, until it does.
    let received = tokio::time::timeout(REQUEST_WAIT, receive(&reader))
        .await
        .unwrap_or_else(|_| Err("no request from the client".into()));
    let request: Request = match received {
        Ok(ToAgent::Request(r)) => r,
        Ok(ToAgent::Answer { .. }) => {
            let _ = send(
                &writer,
                &ToClient::Error {
                    message: "expected a request".into(),
                },
            )
            .await;
            return Served::NothingRan;
        }
        Err(e) => {
            log.write("warn", &e);
            return Served::NothingRan;
        }
    };
    if protocol::other_program(own, &request.program) {
        log.write(
            "info",
            &format!(
                "{} from another program file ({caller}): stepping aside",
                request.command
            ),
        );
        return Served::OtherProgram(writer);
    }
    if let Err(message) = check_grants(&request.grants).and(check_grants(&request.writes)) {
        let _ = send(&writer, &ToClient::Error { message }).await;
        return Served::NothingRan;
    }
    log.write("info", &format!("{} from {caller}", request.command));
    if send(&writer, &ToClient::Accepted).await.is_err() {
        return Served::NothingRan;
    }

    *host.scope.borrow_mut() = Some(Scope {
        asker: Rc::new(SocketAsker {
            reader: reader.clone(),
            writer: writer.clone(),
            wait: asking.wait,
            unanswered: asking.unanswered,
        }),
        grants: request.grants.clone(),
        writes: request.writes.clone(),
    });
    // Absent, not null, when not given: the TypeScript side reads a missing field as "ask".
    let call = crate::cli::without_nulls(json!({
        "command": request.command,
        "args": request.args,
        "interactive": request.interactive,
        "vault": request.vault,
        "password": request.password,
        "pickers": request.pickers,
        "locale": request.locale,
    }))
    .to_string();
    let outcome = engine.call("__brambleHandle", &call).await;
    *host.scope.borrow_mut() = None;

    let (message, served) = match outcome.map(|json| serde_json::from_str::<Handled>(&json)) {
        Ok(Ok(Handled::Done {
            data,
            text,
            bare,
            unlocked_at,
        })) => (
            ToClient::Done { data, text, bare },
            Served::Ran { unlocked_at },
        ),
        Ok(Ok(Handled::Failed { error, unlocked_at })) => (
            ToClient::Error { message: error },
            Served::Ran { unlocked_at },
        ),
        Ok(Err(e)) => (
            ToClient::Error {
                message: format!("bad answer from the command: {e}"),
            },
            Served::NothingRan,
        ),
        Err(e) => {
            log.write("error", &format!("{}: {e}", request.command));
            (
                ToClient::Error {
                    message: e.lines().next().unwrap_or("failed").to_string(),
                },
                Served::NothingRan,
            )
        }
    };
    let _ = send(&writer, &message).await;
    served
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let minutes = |m: u64| Duration::from_secs(m * 60);
        let ten_minutes_ago = SystemTime::now() - minutes(10);
        let at = ten_minutes_ago
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let mut vault = Unlocked::new(at);
        assert_eq!(vault.left(), None);
        let mut left_after = |max: Option<u64>| {
            vault.at_most(max.map(minutes));
            // Rounded up: a moment has passed since.
            vault.left().map(|l| l.as_secs().div_ceil(60))
        };
        assert_eq!(left_after(Some(60)), Some(50), "one set while it is open");
        assert_eq!(left_after(Some(30)), Some(20), "a shorter one");
        assert_eq!(left_after(Some(90)), Some(20), "a longer one waits");
        assert_eq!(left_after(None), Some(20), "and so does off");
        assert_eq!(left_after(Some(5)), Some(0), "one already past");
    }
}
