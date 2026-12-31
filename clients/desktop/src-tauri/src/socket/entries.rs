//! One operation on the desktop's open group. Only the main window runs the shared entry writer.

use super::{outboxes, Answer, APP};
use crate::{lifetime, local_unlock};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Mutex, OnceLock,
    },
    time::{Duration, Instant, SystemTime},
};
use tauri::{Emitter, Manager, WebviewWindow};

#[derive(Deserialize, Serialize, Clone)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Action {
    List,
    Read {
        vault: String,
        id: String,
    },
    Add {
        vault: String,
        data: Value,
    },
    Edit {
        vault: String,
        id: String,
        revision: String,
        data: Value,
    },
}

impl Action {
    fn vault(&self) -> Option<&str> {
        match self {
            Self::List => None,
            Self::Read { vault, .. } | Self::Add { vault, .. } | Self::Edit { vault, .. } => {
                Some(vault)
            }
        }
    }
}

fn stamp(link: u64, generation: u64) -> String {
    // A view from a previous desktop process must also go away.
    static START: OnceLock<u128> = OnceLock::new();
    let start = START.get_or_init(|| {
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    });
    format!("{start}.{link}.{generation}")
}

pub(super) fn session(root: &Path, peer: &str, link: u64) -> Option<String> {
    local_unlock::with_edit_access(root, peer, link, |generation, _| stamp(link, generation))
}

#[derive(Clone)]
struct Grant {
    peer: String,
    link: u64,
    session: String,
    started: Instant,
}

const LIMIT: Duration = Duration::from_secs(8);
impl Grant {
    fn run<T>(&self, vault: Option<&str>, f: impl FnOnce(&[String]) -> T) -> Option<T> {
        let boxes = outboxes().lock().ok()?;
        let outbox = boxes.get(&self.peer)?;
        if outbox.link != self.link || !outbox.pick {
            return None;
        }
        local_unlock::with_edit_access(&outbox.root, &self.peer, self.link, |generation, ids| {
            if self.started.elapsed() >= LIMIT
                || stamp(self.link, generation) != self.session
                || vault.is_some_and(|id| !ids.iter().any(|v| v == id))
            {
                return None;
            }
            Some(f(ids))
        })?
    }
}

struct Pending {
    id: u64,
    grant: Grant,
    action: Action,
    taken: bool,
    wrote: bool,
    reply: mpsc::Sender<Value>,
}

static PENDING: Mutex<Vec<Pending>> = Mutex::new(Vec::new());
static NEXT: AtomicU64 = AtomicU64::new(1);

pub(super) fn request(peer: &str, link: u64, session: String, action: Action) -> Answer {
    let grant = Grant {
        peer: peer.to_owned(),
        link,
        session,
        started: Instant::now(),
    };
    let unavailable = || Answer::error("unavailable");
    let vault = action.vault().map(str::to_owned);
    if grant.run(vault.as_deref(), |_| ()).is_none() {
        return unavailable();
    }
    let Some(app) = APP.get() else {
        return unavailable();
    };
    let (reply, rx) = mpsc::channel();
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    PENDING.lock().unwrap().push(Pending {
        id,
        grant: grant.clone(),
        action,
        taken: false,
        wrote: false,
        reply,
    });
    // The listener drains pending work on startup too, including a rebuilt Wayland window.
    if app.get_webview_window(lifetime::MAIN).is_none() {
        let _ = lifetime::build_main(app);
    }
    let _ = app.emit_to(lifetime::MAIN, "desktop-entries", ());
    let result = rx
        .recv_timeout(LIMIT.saturating_sub(grant.started.elapsed()))
        .ok();
    PENDING.lock().unwrap().retain(|p| p.id != id);
    let Some(result) = result else {
        return unavailable();
    };
    grant
        .run(vault.as_deref(), |_| {
            if result.to_string().len() > 560_000 {
                return Answer::error("tooLarge");
            }
            Answer {
                result: Some(result),
                ..Answer::ok()
            }
        })
        .unwrap_or_else(unavailable)
}

#[derive(Serialize)]
pub struct Work {
    ticket: u64,
    ids: Vec<String>,
    action: Action,
}

#[tauri::command]
pub fn desktop_entries_take(window: WebviewWindow) -> Option<Work> {
    if window.label() != lifetime::MAIN {
        return None;
    }
    let (ticket, grant, action) = {
        let mut list = PENDING.lock().ok()?;
        let p = list.iter_mut().find(|p| !p.taken)?;
        p.taken = true;
        (p.id, p.grant.clone(), p.action.clone())
    };
    let ids = grant.run(action.vault(), |ids| ids.to_vec())?;
    Some(Work {
        ticket,
        ids,
        action,
    })
}

/// Hold the group lock through the existing atomic file write. A queued save cannot reopen a vault.
pub(crate) fn write(
    ticket: u64,
    vault: Option<&str>,
    commit: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let grant = {
        let mut list = PENDING.lock().unwrap();
        let p = list
            .iter_mut()
            .find(|p| {
                p.id == ticket
                    && p.taken
                    && !p.wrote
                    && matches!(p.action, Action::Add { .. } | Action::Edit { .. })
                    && p.action.vault() == vault
            })
            .ok_or("cancelled")?;
        p.wrote = true;
        p.grant.clone()
    };
    grant.run(vault, |_| commit()).ok_or("cancelled")?
}

#[tauri::command]
pub fn desktop_entries_reply(window: WebviewWindow, ticket: u64, result: Value) {
    if window.label() != lifetime::MAIN {
        return;
    }
    if let Some(p) = PENDING
        .lock()
        .unwrap()
        .iter()
        .find(|p| p.id == ticket && p.taken)
    {
        let _ = p.reply.send(result);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        open_vaults, pairing,
        socket::tests::{started, Linked},
    };
    use serde_json::json;

    #[test]
    fn only_a_live_write_for_the_chosen_vault_can_commit_once() {
        let _guard = pairing::test_lock();
        let dir = started();
        let mut browser = Linked::open(&dir);
        let anchor = crate::storage::ops::DEFAULT_VAULT_ID;
        local_unlock::simulate_unlock(dir.path(), anchor, &browser.public_key);
        let caps = json!({"op":"caps", "caps":["localPick","localPickOpen","desktopEntries"]});
        browser.send(caps.clone());
        assert!(browser.recv().get("entrySession").is_none());
        local_unlock::simulate_editor(&browser.public_key);
        browser.send(caps.clone());
        assert!(browser.recv().get("entrySession").is_none());
        let connection = outboxes().lock().unwrap()[&browser.public_key].link;
        local_unlock::simulate_consent(dir.path(), &browser.public_key, connection);
        browser.send(caps);
        let reply = browser.recv();
        let grant = Grant {
            peer: browser.public_key.clone(),
            link: outboxes().lock().unwrap()[&browser.public_key].link,
            session: reply["entrySession"].as_str().unwrap().into(),
            started: Instant::now(),
        };
        assert!(grant.run(Some("private"), |_| ()).is_none());
        let stage = |grant: &Grant, action| {
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            PENDING.lock().unwrap().push(Pending {
                id,
                grant: grant.clone(),
                action,
                taken: true,
                wrote: false,
                reply: mpsc::channel().0,
            });
            id
        };
        let add = |grant: &Grant| {
            stage(
                grant,
                Action::Add {
                    vault: anchor.into(),
                    data: json!({}),
                },
            )
        };
        let read = stage(
            &grant,
            Action::Read {
                vault: anchor.into(),
                id: "note".into(),
            },
        );
        let first = add(&grant);
        let pending = add(&grant);
        let refuse = || panic!("a refused write ran");
        assert!(write(read, Some(anchor), refuse).is_err());
        assert!(write(first, Some("family"), refuse).is_err());
        assert!(write(first, Some(anchor), || Ok(())).is_ok());
        assert!(write(first, Some(anchor), refuse).is_err());
        browser.send(json!({"op":"lockGroup"}));
        assert_eq!(browser.recv()["ok"], true);
        assert!(open_vaults::is_open(anchor));
        assert!(grant.run(Some(anchor), |_| ()).is_none());
        local_unlock::simulate_consent(dir.path(), &browser.public_key, connection);
        assert!(write(pending, Some(anchor), refuse).is_err());
        let fresh = Grant {
            session: session(dir.path(), &browser.public_key, connection).unwrap(),
            ..grant.clone()
        };
        assert!(fresh.run(Some(anchor), |_| ()).is_some());
        let next = add(&fresh);
        open_vaults::close(Some(anchor), false);
        assert!(write(next, Some(anchor), refuse).is_err());
        assert!(fresh.run(Some(anchor), |_| ()).is_none());
        assert!(grant.run(Some(anchor), |_| ()).is_none());
        PENDING
            .lock()
            .unwrap()
            .retain(|p| ![read, first, pending, next].contains(&p.id));
        local_unlock::local_reset().unwrap();
        vault_crypto::handshake::handshake_close(browser.session_id);
    }
}
