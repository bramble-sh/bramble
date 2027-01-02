//! The background process that owns the data dir and holds the open vault. Every command reaches
//! it over the socket; nothing else touches the files. See docs/cli.md, "Processes".

mod harden;
mod peer;
mod timers;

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
    time::MissedTickBehavior,
};

use crate::{
    commands::{Asker, Host, Question, Scope},
    engine::{Engine, Log},
    paths,
    protocol::{self, Handled, Request, ToAgent, ToClient},
    BUNDLE,
};

use timers::{Deadline, VaultTime};
pub use timers::{Timers, IDLE_LOCK_KEY, MAX_UNLOCK_KEY};

/// How long a client that connected gets to send its request: it sends it at once.
const REQUEST_WAIT: Duration = Duration::from_secs(10);

/// How long a reply may wait to be read once the vault's own time is up: a command that ran past it
/// still answers, and a client reads at once.
const LAST_REPLY_WAIT: Duration = Duration::from_secs(3);

/// A question's failure when nobody answered it in the vault's time, which the TypeScript half
/// (src/ui.ts) words for the terminal in its own language.
pub const UNANSWERED: &str = "unanswered";

/// How often the wall clock is read for an idle lock that came due while the computer slept. The
/// timers here stop during sleep, as the monotonic clock does; the wall clock runs on.
const WALL_CLOCK_CHECK: Duration = Duration::from_secs(10);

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

    let time = Rc::new(VaultTime::new(timers, data_dir));
    // Its wall clock runs on while the computer sleeps: a vault left unlocked before a night's sleep
    // is locked before the first command after it is served.
    let mut rest = Deadline::after(time.rest());
    let mut wall_clock = tokio::time::interval(WALL_CLOCK_CHECK);
    wall_clock.set_missed_tick_behavior(MissedTickBehavior::Delay);
    // Set by a question nobody answered, or a reply nobody read, for as long as the vault waits.
    let unanswered = Rc::new(Cell::new(false));
    let mut stepping_aside = None;
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let (stream, _) = accepted.map_err(|e| e.to_string())?;
                if time.is_open() && rest.is_past() {
                    time_up(&engine, &host, &log, &time).await;
                }
                match peer::same_user(&stream) {
                    Err(e) => {
                        log.write("warn", &e);
                        continue;
                    }
                    Ok(pid) => {
                        let client = Client::new(stream, time.clone(), unanswered.clone());
                        if let Served::OtherProgram(hang_up) =
                            serve_connection(client, &engine, &host, &log, &own, &peer::program(pid)).await
                        {
                            stepping_aside = Some(hang_up);
                            break;
                        }
                    }
                }
                if unanswered.replace(false) && time.is_open() {
                    time_up(&engine, &host, &log, &time).await;
                }
            }
            _ = tokio::time::sleep_until(rest.monotonic) => {
                if !time.is_open() {
                    break;
                }
                time_up(&engine, &host, &log, &time).await;
            }
            _ = wall_clock.tick(), if time.is_open() => {
                if !rest.is_past() {
                    continue;
                }
                time_up(&engine, &host, &log, &time).await;
            }
        }
        rest = Deadline::after(time.rest());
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
async fn time_up(engine: &Engine, host: &Host, log: &Rc<dyn Log>, time: &VaultTime) {
    let at_the_limit = time.at_the_limit();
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
    time.follow(None);
    log.write(
        "info",
        if at_the_limit {
            "locked at the max-unlock limit"
        } else {
            "locked after the idle timeout"
        },
    );
}

/// What serving one connection came to.
enum Served {
    /// Over, whether or not a command ran.
    Done,
    /// The client is another program file, an update most likely: hang up on it without taking
    /// the request, once this agent has stepped aside, and its retry starts an agent of its own.
    OtherProgram(Client),
}

type Reader = Rc<Mutex<Lines<BufReader<OwnedReadHalf>>>>;
type Writer = Rc<Mutex<OwnedWriteHalf>>;

/// `work`, or None once `wait` has passed: checked between short waits, so time asleep counts.
async fn within<T>(wait: Duration, work: impl Future<Output = T>) -> Option<T> {
    let until = Deadline::after(wait);
    tokio::pin!(work);
    loop {
        let left = until.left();
        if left.is_zero() {
            return None;
        }
        if let Ok(done) = tokio::time::timeout(left.min(WALL_CLOCK_CHECK), &mut work).await {
            return Some(done);
        }
    }
}

/// The client on one connection. A question waits for its answer, and a reply to be read, as long
/// as the vault may stay open with nothing asked of it, so neither keeps it open past its time.
#[derive(Clone)]
struct Client {
    reader: Reader,
    writer: Writer,
    time: Rc<VaultTime>,
    /// Set when one of them waited in vain: nothing after it waits again, and the agent locks once
    /// the command has ended.
    unanswered: Rc<Cell<bool>>,
}

impl Client {
    fn new(stream: UnixStream, time: Rc<VaultTime>, unanswered: Rc<Cell<bool>>) -> Self {
        let (read, write) = stream.into_split();
        Client {
            reader: Rc::new(Mutex::new(BufReader::new(read).lines())),
            writer: Rc::new(Mutex::new(write)),
            time,
            unanswered,
        }
    }

    /// Waits for as long as the client takes to read.
    async fn write(&self, message: &ToClient) -> Result<(), String> {
        let mut line = serde_json::to_string(message).map_err(|e| e.to_string())?;
        line.push('\n');
        self.writer
            .lock()
            .await
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("the client went away: {e}"))
    }

    async fn send(&self, message: &ToClient) -> Result<(), String> {
        let wait = if self.unanswered.get() {
            LAST_REPLY_WAIT
        } else {
            self.time.idle().max(LAST_REPLY_WAIT)
        };
        within(wait, self.write(message)).await.unwrap_or_else(|| {
            self.unanswered.set(true);
            Err("the client stopped reading".into())
        })
    }

    async fn refuse(&self, message: impl Into<String>) -> Served {
        let message = message.into();
        let _ = self.send(&ToClient::Error { message }).await;
        Served::Done
    }

    async fn receive(&self) -> Result<ToAgent, String> {
        let line = self
            .reader
            .lock()
            .await
            .next_line()
            .await
            .map_err(|e| e.to_string())?
            .ok_or("the client went away")?;
        serde_json::from_str(&line).map_err(|e| format!("bad message from the client: {e}"))
    }
}

impl Asker for Client {
    fn ask(&self, q: Question) -> Pin<Box<dyn Future<Output = Result<String, String>>>> {
        let client = self.clone();
        Box::pin(async move {
            if client.unanswered.get() {
                return Err(UNANSWERED.into());
            }
            // The command may have unlocked the vault since it started.
            client.time.follow(q.unlocked_at);
            let ask = ToClient::Ask {
                kind: q.kind,
                prompt: q.prompt,
                choices: q.choices,
            };
            // One wait for both, or a client slow to read the question would get as long again.
            let answered = within(client.time.idle(), async {
                client.write(&ask).await?;
                client.receive().await
            });
            match answered.await {
                Some(answer) => match answer? {
                    ToAgent::Answer { answer } => Ok(answer),
                    ToAgent::Request(_) => {
                        Err("the client sent a request instead of an answer".into())
                    }
                },
                None => {
                    client.unanswered.set(true);
                    Err(UNANSWERED.into())
                }
            }
        })
    }

    fn say(&self, line: String) -> Pin<Box<dyn Future<Output = Result<(), String>>>> {
        let client = self.clone();
        Box::pin(async move { client.send(&ToClient::Say { line }).await })
    }
    fn alive(&self) -> Pin<Box<dyn Future<Output = bool>>> {
        let client = self.clone();
        Box::pin(async move { client.send(&ToClient::Ping).await.is_ok() })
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
    client: Client,
    engine: &Engine,
    host: &Rc<Host>,
    log: &Rc<dyn Log>,
    own: &str,
    caller: &str,
) -> Served {
    // A client that connects and says nothing holds the agent, and its idle lock, until it does.
    let received = tokio::time::timeout(REQUEST_WAIT, client.receive())
        .await
        .unwrap_or_else(|_| Err("no request from the client".into()));
    let request: Request = match received {
        Ok(ToAgent::Request(r)) => *r,
        Ok(ToAgent::Answer { .. }) => return client.refuse("expected a request").await,
        Err(e) => {
            log.write("warn", &e);
            return Served::Done;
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
        return Served::OtherProgram(client);
    }
    if let Err(message) = check_grants(&request.grants).and(check_grants(&request.writes)) {
        return client.refuse(message).await;
    }
    // `bramble selftest` runs in a process and a folder of its own. Here it would wipe the open
    // vault's key and write a vault into the real folder.
    if request.command == "selftest" {
        return client.refuse("the agent doesn't run the selftest").await;
    }
    log.write("info", &format!("{} from {caller}", request.command));
    if client.send(&ToClient::Accepted).await.is_err() {
        return Served::Done;
    }

    *host.scope.borrow_mut() = Some(Scope {
        asker: Rc::new(client.clone()),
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
        "keyFile": request.key_file,
        "pickers": request.pickers,
        "locale": request.locale,
        "maxUnlock": client.time.max().map(|max| max.as_secs()),
    }))
    .to_string();
    let outcome = engine.call("__brambleHandle", &call).await;
    *host.scope.borrow_mut() = None;

    let message = match outcome.map(|json| serde_json::from_str::<Handled>(&json)) {
        Ok(Ok(Handled::Done {
            data,
            text,
            bare,
            unlocked_at,
        })) => {
            client.time.follow(unlocked_at);
            ToClient::Done { data, text, bare }
        }
        Ok(Ok(Handled::Failed { error, unlocked_at })) => {
            client.time.follow(unlocked_at);
            ToClient::Error { message: error }
        }
        Ok(Err(e)) => ToClient::Error {
            message: format!("bad answer from the command: {e}"),
        },
        Err(e) => {
            log.write("error", &format!("{}: {e}", request.command));
            ToClient::Error {
                message: e.lines().next().unwrap_or("failed").to_string(),
            }
        }
    };
    let _ = client.send(&message).await;
    Served::Done
}
