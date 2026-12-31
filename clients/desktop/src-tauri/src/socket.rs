//! The local socket the browser proxy connects to.
//!
//! Native messaging inverts the lifecycle: the browser *spawns* its host, but this app is
//! resident. So a small spawned proxy relays between the browser's stdio and this socket, and
//! this is the resident end of that pipe.
//!
//! The socket is the reason pairing exists. Owner-only permissions keep other accounts out,
//! but every process running as the user can connect, so reaching this listener proves
//! nothing on its own. Authentication is entirely the Noise handshake in `pairing`: a caller
//! that cannot complete it gets no further, and the proxy itself holds no key, which is what
//! reduces it to an untrusted relay. See docs/desktop-port.md.
//!
//! Framing is a 4-byte little-endian length followed by JSON, the same shape Chrome's native
//! messaging uses, so the proxy can pump bytes between the two without parsing anything.

use std::{
    collections::HashMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Condvar, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, UserAttentionType};

use vault_crypto::handshake;

pub mod entries;

use crate::{
    autolock, index_store, ipc,
    local_unlock::ready_to_fill,
    open_vaults, pairing,
    pairing::{Reach, NOT_LINKED},
};

/// Chrome caps a native-messaging frame at 1 MB. Nothing this protocol carries comes near it,
/// so a larger frame is a bug or an attempt to exhaust memory, not a big credential.
const MAX_FRAME: u32 = 1024 * 1024;

/// Wire protocol version. Present so a future extension talking to an older app fails with
/// something legible rather than a parse error deep in a handshake.
const PROTOCOL_VERSION: u32 = 1;

/// What a fresh connection wants.
// `rename_all` on an enum renames the VARIANTS; the fields inside them need
// `rename_all_fields`. Without it `publicKey` silently fails to match `public_key`, the hello
// parses as garbage, and the connection closes with no reply at all.
#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Hello {
    /// An established browser reconnecting, identified by its allowlisted static key.
    Hello { v: u32, public_key: String },
    /// First contact with no code: both screens show emoji from the handshake and the user
    /// confirms on both. Accepted only while a Connect dialog is open.
    Link {
        v: u32,
        /// What the browser calls itself. Attacker-assertable: shown, never trusted.
        label: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    done: bool,
}

impl Reply {
    fn err(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            message: None,
            error: Some(msg.into()),
            done: false,
        }
    }
    fn step(message: Option<String>, done: bool) -> Self {
        Self {
            ok: true,
            message,
            error: None,
            done,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HandshakeFrame {
    message: String,
}

/// An application frame, sealed under the completed Noise session. Everything after the
/// handshake is one of these; the proxy relays them without being able to read them.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealedFrame {
    sealed: String,
}

/// What the browser can ask for once authenticated.
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Request {
    /// Metadata for a hostname. Never answers with a secret: a credential reaches the browser
    /// only in a fill the user asks for in the panel.
    Query {
        hostname: String,
    },
    /// The invite a browser needs to join this vault's sync group.
    ///
    /// Answered ONLY while the user has an invite armed, which means they clicked the button and
    /// re-entered their master password moments ago. An established link is not enough: pairing
    /// this browser last week authenticated it, and authentication is not consent to hand over
    /// the vault today. See docs/desktop-port.md.
    SyncInvite,
    /// What the open vault holds, for the browser deciding what linking does. Answered only to
    /// the browser that paired in the open Connect dialog, and only while unlocked.
    VaultSummary,
    /// This app's sync device public key, so a browser can work out whether the vault it is
    /// looking at is one this app shares. Only while unlocked, like everything else here: the
    /// browser keeps the key it heard last for when the app is locked.
    SyncIdentity,
    /// The hostname of the page this browser is looking at, reported when it changes.
    ///
    /// So the panel can say where a fill would land before the user commits to one. Not trusted
    /// for any decision: the browser is the only thing that can authorize a fill, because only
    /// it knows what page is really in front of the user. This is for display.
    ActiveTab {
        hostname: String,
        #[serde(default)]
        cancel_pick: Option<String>,
    },
    /// One frame of device sync, on its way to the webview that runs the sync host.
    ///
    /// Not request/response like the other two: sync is a conversation, and either side speaks
    /// first. The frame is already sealed under sync's OWN Noise session, keyed by the two
    /// devices' roster identities, so this layer relays it without being able to read it. That
    /// is Noise inside Noise, deliberately: the outer session authenticates this browser
    /// INSTALL to this app, the inner one authenticates a roster DEVICE to the group, and only
    /// the inner identity is the one revocation acts on. See docs/desktop-port.md.
    Sync {
        frame: String,
        /// Which session the frame belongs to: absent is ongoing sync, `enroll` the vault copy.
        #[serde(default)]
        room: Option<String>,
    },
    /// What this browser speaks beyond the original protocol, answered with what this app does.
    ///
    /// The one way a capability is learned, because both ends have an older self in the wild
    /// that would misread an unknown frame: an old extension takes any frame that is not sync or
    /// fill as the answer to its pending request, and an old app answers an unknown op with an
    /// error the extension would take the same way. So nothing new is sent to a peer until that
    /// peer has said it understands it, in a request an old app answers harmlessly.
    Caps {
        caps: Vec<String>,
    },
    /// A user gesture in a linked extension. The panel chooses the login.
    PickLogin {
        hostname: String,
        token: String,
        #[serde(default)]
        require_open: bool,
        selection: Option<String>,
    },
    /// Ask for the desktop's own password dialog, without a fill target.
    UnlockGroup {
        selection: Option<String>,
    },
    /// A sibling vault's authenticated pipe proves its link for this one gesture.
    JoinSelection {
        primary: String,
        selection: String,
    },
    LockGroup,
    DesktopEntries {
        session: String,
        action: entries::Action,
    },
    /// One frame of attachment transfer, on its way to the webview's file session. Relayed
    /// like `Sync`, on a numbered stream (see @core/sync/transport/blob-link).
    Blob {
        stream: u32,
        frame: String,
    },
    /// Offer sync on this connection again. The browser asks when its sync starts on a link
    /// that was up before it, so the offer made at connect went unheard. Answered, so it keeps
    /// the link; an app from before this answers with an error and the browser reconnects.
    SyncRestart,
    /// The browser holds the vault now, so its pending link is listed (`pairing::complete_link`).
    LinkComplete,
}

/// What a browser whose pairing is still pending hears when it asks for a credential.
const PAIRING_PENDING: &str = "pairing not complete";

/// Whether this connected browser may be sent a login picked in the panel (`pairing::takes_fills`).
fn takes_fills(peer_id: &str) -> bool {
    outboxes()
        .lock()
        .ok()
        .and_then(|b| {
            b.get(peer_id)
                .map(|o| pairing::takes_fills(&o.root, peer_id))
        })
        .unwrap_or(false)
}

/// Whether this connected browser is linked to `vault_id`, which need not be the one on screen.
fn linked_with(peer_id: &str, vault_id: &str) -> bool {
    let root = outboxes()
        .lock()
        .ok()
        .and_then(|b| b.get(peer_id).map(|o| o.root.clone()));
    root.is_some_and(|root| pairing::listed_in(&root, vault_id, peer_id))
}

/// The capability that carries attachment bytes over the link.
const CAP_FILES: &str = "files";
const CAP_PICK: &str = "localPick";
const CAP_PICK_OPEN: &str = "localPickOpen";
const CAP_UNLOCK: &str = "localUnlock";
const CAP_UNLOCK_ALL: &str = "localUnlockAll";

#[derive(Clone)]
struct Pick {
    scope: crate::local_unlock::Scope,
    edit: bool,
    confirm: bool,
    peer: String,
    link: u64,
    // An unlock on its own has no site and can never authorize a fill.
    host: Option<String>,
    token: String,
    require_open: bool,
    started: std::time::Instant,
}

static PICK: Mutex<Option<Pick>> = Mutex::new(None);

const UNLOCK_REQUEST: &str = "local-unlock-request";

pub fn end_pick() {
    dismiss_if(|_| true);
}

fn cancel_pick(peer: &str, link: u64, token: Option<&str>) {
    dismiss_if(|p| p.peer == peer && p.link == link && token.map_or(true, |s| s == p.token));
}

pub(crate) fn cancel_hidden_pick(visible: &[String]) {
    dismiss_if(|p| !p.scope.visible_in(visible));
}

fn dismiss_if(matches: impl FnOnce(&Pick) -> bool) {
    {
        let mut pending = PICK.lock().unwrap();
        if !pending.as_ref().is_some_and(matches) {
            return;
        }
        *pending = None;
    }
    if let Some(app) = APP.get() {
        let _ = app.emit_to(crate::lifetime::MAIN, UNLOCK_REQUEST, ());
        crate::spotlight::hide(app);
    }
}

fn active_pick(token: &str) -> Option<Pick> {
    let pick = PICK.lock().ok()?.clone()?;
    if pick.token != token || pick.started.elapsed().as_secs() >= 60 {
        return None;
    }
    let (peer, host, link) = fill_target()?;
    (peer == pick.peer && pick.host.as_ref() == Some(&host) && link == pick.link).then_some(pick)
}

pub fn pick_host(root: &Path, token: &str, vault: &str) -> Option<String> {
    let pick = active_pick(token)?;
    crate::local_unlock::permits_fill(root, &pick.scope, vault).then_some(pick.host?)
}

fn can_request_group(peer: &str, link: u64) -> bool {
    outboxes()
        .lock()
        .is_ok_and(|boxes| boxes.get(peer).is_some_and(|o| o.link == link && o.pick))
}

/// A label, a registry ID or a claimed list of keys cannot add a vault. Only an
/// authenticated frame from that vault's link can join the live primary connection.
fn join_selection(root: &Path, peer: &str, primary: &str, selection: String) -> Answer {
    let refused = || Answer::error("unavailable");
    if peer == primary || selection.len() != 36 || !crate::local_unlock::approved(root, peer) {
        return refused();
    }
    let mut boxes = outboxes().lock().unwrap();
    let Some(out) = boxes.get_mut(primary).filter(|o| o.pick && o.root == root) else {
        return refused();
    };
    if !out
        .proofs
        .as_ref()
        .is_some_and(|(key, start, _)| key == &selection && start.elapsed().as_secs() < 10)
    {
        out.proofs = Some((selection, Instant::now(), vec![]));
    }
    let keys = &mut out.proofs.as_mut().unwrap().2;
    if !keys.iter().any(|k| k == peer) {
        keys.push(peer.to_owned());
    }
    Answer::ok()
}

fn selection_scope(
    root: &Path,
    peer: &str,
    link: u64,
    selection: Option<String>,
    edit: bool,
) -> Option<crate::local_unlock::Scope> {
    let proofs = {
        let mut boxes = outboxes().lock().ok()?;
        let out = boxes.get_mut(peer).filter(|o| o.link == link && o.pick)?;
        out.proofs
            .take()
            .filter(|(key, start, _)| {
                Some(key) == selection.as_ref() && start.elapsed().as_secs() < 10
            })
            .map(|(_, _, keys)| keys)
            .unwrap_or_default()
    };
    crate::local_unlock::scope(root, link, peer, &proofs, edit)
}

fn prompt(pick: &Pick) -> serde_json::Value {
    serde_json::json!({"token":pick.token, "host":pick.host, "ids":pick.scope.ids(), "confirm":pick.confirm,
        "edit":pick.edit, "browser":pick.peer.chars().take(8).collect::<String>()})
}

fn show_unlock_dialog(app: &AppHandle, pick: &Pick) -> Answer {
    crate::lifetime::show_main(app);
    if let Some(window) = app.get_webview_window(crate::lifetime::MAIN) {
        let _ = window.request_user_attention(Some(UserAttentionType::Informational));
        if window
            .emit_to(crate::lifetime::MAIN, UNLOCK_REQUEST, prompt(pick))
            .is_ok()
        {
            return Answer::ok();
        }
    }
    dismiss_if(|p| p.token == pick.token);
    Answer::error("unavailable")
}

fn request_unlock(root: &Path, peer: &str, link: u64, selection: Option<String>) -> Answer {
    let edit = crate::local_unlock::scope(root, link, peer, &[], true).is_some();
    let Some(scope) = selection_scope(root, peer, link, selection, edit) else {
        return Answer::error("unavailable");
    };
    let confirm = edit && crate::local_unlock::already_open(root, &scope, true);
    let Some(app) = APP.get() else {
        return Answer::error("unavailable");
    };
    static NEXT_UNLOCK: AtomicU64 = AtomicU64::new(1);
    let token = format!("unlock-{}", NEXT_UNLOCK.fetch_add(1, Ordering::Relaxed));
    end_pick();
    let pick = Pick {
        scope,
        edit,
        confirm,
        peer: peer.to_owned(),
        link,
        host: None,
        token,
        require_open: false,
        started: Instant::now(),
    };
    *PICK.lock().unwrap() = Some(pick.clone());
    show_unlock_dialog(app, &pick)
}

#[derive(PartialEq, Eq)]
pub(crate) struct UnlockScope {
    pub scope: crate::local_unlock::Scope,
    pub edit: bool,
    pub confirm: bool,
}

pub(crate) fn unlock_scope(root: &Path, token: &str, consume: bool) -> Option<UnlockScope> {
    with_unlock_scope(root, token, consume, |request| request)
}

/// Take the session lock before releasing the connection and pending request locks.
/// A concurrent browser lock or disconnect must also revoke an in-flight approval.
pub(crate) fn with_unlock_scope<T>(
    root: &Path,
    token: &str,
    consume: bool,
    accept: impl FnOnce(UnlockScope) -> T,
) -> Option<T> {
    let pick = PICK.lock().ok()?.clone()?;
    if pick.require_open
        || pick.token != token
        || pick.started.elapsed().as_secs() >= 60
        // The requesting vault can still be locked and off screen. Check the
        // newest report here. Only active_pick may authorize a fill after unlock.
        || pick.host.as_ref().is_some_and(|host| {
            !reports_newest_first().first().is_some_and(|(peer, page, link)| {
                peer == &pick.peer && page == host && *link == pick.link
            })
        })
    {
        return None;
    }
    let proofs = pick
        .scope
        .members
        .iter()
        .skip(1)
        .map(|(_, key)| key.clone())
        .collect::<Vec<_>>();
    let scope = crate::local_unlock::scope(root, pick.link, &pick.peer, &proofs, pick.edit)?;
    if scope != pick.scope {
        return None;
    }
    let boxes = outboxes().lock().ok()?;
    let mut pending = PICK.lock().ok()?;
    if !boxes
        .get(&pick.peer)
        .is_some_and(|o| o.link == pick.link && o.pick)
        || !pending
            .as_ref()
            .is_some_and(|p| p.token == token && p.link == pick.link && p.started == pick.started)
    {
        return None;
    }
    // A fill stays pending until the user picks a login.
    if consume && pick.host.is_none() {
        *pending = None;
    }
    Some(accept(UnlockScope {
        scope,
        edit: pick.edit,
        confirm: pick.confirm,
    }))
}

fn request_pick(
    root: &Path,
    peer: &str,
    link: u64,
    hostname: String,
    token: String,
    require_open: bool,
    selection: Option<String>,
) -> Answer {
    if !crate::local_unlock::approved(root, peer)
        || token.len() != 36
        || !token.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
    {
        return Answer::error("unavailable");
    }
    if hostname.is_empty()
        || hostname.len() > 253
        || !hostname
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
    {
        return Answer::error("invalid site");
    }
    // A click in an open session must never turn into a password prompt after a lock.
    let Some(mut scope) = selection_scope(root, peer, link, selection, false) else {
        return Answer::error("unavailable");
    };
    let ready = ready_to_fill(root, peer);
    if ready {
        scope.members.retain(|(_, key)| ready_to_fill(root, key));
        if scope.members.first().is_none_or(|(_, key)| key != peer) {
            return Answer::error("locked");
        }
    }
    if require_open && !ready {
        return Answer::error("locked");
    }
    let Some(app) = APP.get() else {
        return Answer::error("unavailable");
    };
    end_pick();
    record_page(peer, link, hostname.clone());
    let pick = Pick {
        scope,
        edit: false,
        confirm: false,
        peer: peer.to_owned(),
        link,
        host: Some(hostname.clone()),
        token: token.clone(),
        require_open,
        started: std::time::Instant::now(),
    };
    *PICK.lock().unwrap() = Some(pick.clone());
    if crate::local_unlock::already_open(root, &pick.scope, false) {
        crate::spotlight::present(app, Some((&token, &hostname)));
    } else if require_open {
        cancel_pick(peer, link, Some(&token));
        return Answer::error("locked");
    } else {
        return show_unlock_dialog(app, &pick);
    }
    Answer::ok()
}

/// On Wayland a closed main window has to be rebuilt and can miss the first event.
#[tauri::command]
pub fn local_pending_pick(app: AppHandle) -> Option<serde_json::Value> {
    let pick = PICK.lock().ok()?.clone()?;
    let root = crate::storage::data_dir(&app).ok()?;
    unlock_scope(&root, &pick.token, false)?;
    Some(prompt(&pick))
}

/// Continue only the request that brought up the password dialog. The user still picks a login.
#[tauri::command]
pub fn local_pick_ready(app: AppHandle, token: String) {
    let Some(pick) = active_pick(&token) else {
        return;
    };
    if !pick.require_open
        && crate::storage::data_dir(&app).is_ok_and(|root| ready_to_fill(&root, &pick.peer))
    {
        if let Some(host) = pick.host {
            crate::spotlight::present(&app, Some((&token, &host)));
        }
    }
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Answer {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    /// Set for a query.
    #[serde(skip_serializing_if = "Option::is_none")]
    matches: Option<Vec<index_store::MatchSummary>>,
    /// Set for a sync-invite claim, and only then.
    #[serde(skip_serializing_if = "Option::is_none")]
    invite: Option<String>,
    /// Set for a sync-identity request, and only then.
    #[serde(skip_serializing_if = "Option::is_none")]
    identity: Option<String>,
    /// Set for a vault-summary request, and only then.
    #[serde(skip_serializing_if = "Option::is_none")]
    summary: Option<VaultSummary>,
    /// Set for a caps request, and only then.
    #[serde(skip_serializing_if = "Option::is_none")]
    caps: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    entry_session: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<serde_json::Value>,
}

impl Answer {
    /// Success with nothing set: each answer then sets only the field it carries.
    fn ok() -> Self {
        Self {
            ok: true,
            ..Self::default()
        }
    }

    fn error(msg: &str) -> Self {
        Self {
            error: Some(msg.to_string()),
            ..Self::default()
        }
    }
}

/// One browser's reported page: which connection reported it, the page, and report order.
struct Reported {
    link: u64,
    hostname: String,
    seq: u64,
}

/// Each browser's last reported page, by peer id. A browser only ever changes its own entry.
static REPORTED: OnceLock<Mutex<HashMap<String, Reported>>> = OnceLock::new();
static NEXT_REPORT: AtomicU64 = AtomicU64::new(1);

fn reported() -> &'static Mutex<HashMap<String, Reported>> {
    REPORTED.get_or_init(|| Mutex::new(HashMap::new()))
}

fn record_page(peer_id: &str, link: u64, hostname: String) {
    let Ok(mut map) = reported().lock() else {
        return;
    };
    if hostname.is_empty() {
        map.remove(peer_id);
    } else {
        let seq = NEXT_REPORT.fetch_add(1, Ordering::Relaxed);
        map.insert(
            peer_id.to_string(),
            Reported {
                link,
                hostname,
                seq,
            },
        );
    }
}

fn forget_page(peer_id: &str, link: u64) {
    crate::local_unlock::end_browser(link);
    cancel_pick(peer_id, link, None);
    if let Ok(mut map) = reported().lock() {
        if map.get(peer_id).is_some_and(|r| r.link == link) {
            map.remove(peer_id);
        }
    }
}

/// Each reporting browser and its page, the most recent first, with the connection it came on.
fn reports_newest_first() -> Vec<(String, String, u64)> {
    let Ok(map) = reported().lock() else {
        return Vec::new();
    };
    let mut reports: Vec<_> = map.iter().collect();
    reports.sort_by(|a, b| b.1.seq.cmp(&a.1.seq));
    reports
        .into_iter()
        .map(|(peer, r)| (peer.clone(), r.hostname.clone(), r.link))
        .collect()
}

/// The browser a panel fill is for: the most recent reporter whose pairing is complete. One still
/// pairing reports too, and must not take the fill from one that has finished.
fn fill_target() -> Option<(String, String, u64)> {
    reports_newest_first()
        .into_iter()
        .find(|(peer, _, _)| takes_fills(peer))
}

/// Where a fill from the panel would land, as the browser last reported it. Empty when no
/// browser is connected or it is not on a page worth naming.
#[tauri::command]
pub fn spotlight_active_tab() -> Option<String> {
    fill_target().map(|(_, host, _)| host)
}

/// Fill an entry on the page in front of the user, through a browser that need not be unlocked.
///
/// This hands over ONE credential, which is the whole point of the link: the user should not have
/// to unlock twice, so a locked browser cannot fill from a vault it cannot read and the app has
/// to do it for them. The VEK never crosses, only the entry they just chose.
///
/// The user's selection in the panel IS the authorization, made while this app was unlocked. On
/// top of that the entry is checked against the page the browser last reported, so a wrong tab in
/// front of the user is caught rather than filled. That report comes from the browser and a
/// compromised one could lie about it, which is why it is a second line and not the only one: the
/// panel names the page before the user commits.
#[tauri::command]
pub fn spotlight_request_fill(
    vault_id: String,
    id: String,
    pick: Option<String>,
) -> Result<(), String> {
    if !open_vaults::is_open(&vault_id) {
        return Err("locked".into());
    }
    let entry = index_store::secret_for(&vault_id, &id).ok_or("unknown entry")?;
    // The browser that last reported a page is the one being filled; with none, nothing is sent.
    let (peer_id, page, link) = fill_target().ok_or("no browser page")?;
    if !takes_fills(&peer_id) {
        return Err(PAIRING_PENDING.into());
    }
    // Only a one-shot picker can reach another vault in the approved group.
    if let Some(token) = &pick {
        let target = active_pick(token).ok_or("page changed")?;
        if target.peer != peer_id
            || target.link != link
            || target.host.as_ref() != Some(&page)
            || entry.kind != "login"
            || entry.hostnames.is_empty()
        {
            return Err("page changed".into());
        }
    } else if !linked_with(&peer_id, &vault_id) {
        return Err("that browser is not linked to the entry's vault".into());
    }
    // Only where the entry belongs. A login with no hostnames at all is not pinned to anywhere,
    // so it is left to the user's choice rather than refused.
    if !index_store::entry_allows_host(&entry, &page) {
        return Err(format!("that entry is not for {page}"));
    }
    // The code as of now, never the authenticator key: a code is good for one sign-in.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_secs();
    let code = entry
        .totp
        .as_deref()
        .and_then(crate::totp::Totp::parse)
        .map(|t| t.code_at(now));
    let mut frame = serde_json::json!({
        "fill": {
            "username": entry.username,
            "password": *entry.password,
            "code": code,
        }
    });
    // Only over the connection that reported the page. Another connection under the same key
    // (a copy of the browser's key, connecting after it) never reported anything.
    if let Some(token) = &pick {
        frame["fill"]["pick"] = serde_json::Value::String(token.clone());
    }
    queue_fill(&peer_id, link, &vault_id, frame, pick.as_deref())?;
    autolock::touch(&vault_id);
    log::info!("panel fill: asked the browser");
    Ok(())
}

/// This device's sync public key, published by the webview at startup.
///
/// Held here rather than read on demand because the private half lives in the OS credential
/// store, and touching that from a socket thread would put a Keychain prompt in front of the
/// user at a moment they did not ask for anything.
static SYNC_IDENTITY: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn sync_identity() -> &'static Mutex<Option<String>> {
    SYNC_IDENTITY.get_or_init(|| Mutex::new(None))
}

/// Publish this device's sync public key for browsers to ask about.
#[tauri::command]
pub fn link_set_sync_identity(public_key: String) {
    if let Ok(mut slot) = sync_identity().lock() {
        *slot = Some(public_key);
    }
}

/// The sync invite a browser may claim, and when it stops being claimable.
///
/// Deliberately narrow: one invite, single-use, and short-lived. It carries the enrollment PSK,
/// which is a bearer secret worth the vault, so the window it exists in is the window the user is
/// looking at a code on screen.
static ARMED_INVITE: OnceLock<Mutex<Option<ArmedInvite>>> = OnceLock::new();

struct ArmedInvite {
    payload: String,
    expires_at: Instant,
    /// The browser that paired while this invite was armed: the only one that may claim it.
    bound: Option<String>,
}

fn armed() -> &'static Mutex<Option<ArmedInvite>> {
    ARMED_INVITE.get_or_init(|| Mutex::new(None))
}

/// Arm the invite a browser can claim, for `ttl_ms` and no longer than a Connect dialog stays
/// open. Replaces any previous one: a new invite supersedes, so an abandoned one cannot be claimed
/// later.
#[tauri::command]
pub fn link_arm_sync_invite(payload: String, ttl_ms: u64) -> Result<(), String> {
    let mut slot = armed().lock().map_err(|_| "invite lock poisoned")?;
    *slot = Some(ArmedInvite {
        payload,
        expires_at: Instant::now() + Duration::from_millis(ttl_ms.min(pairing::LINK_WINDOW_MS)),
        bound: None,
    });
    Ok(())
}

/// What the Connect dialog's vault holds: its name, whether it is empty, how many entries, and
/// whether this app backs it up. Targets never sync, so the browser combining into it can't tell.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct VaultSummary {
    pub name: String,
    pub empty: bool,
    pub entries: u64,
    /// Keys that vault's group removed. Opaque here: the browser checks its own against them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed_keys: Option<Vec<String>>,
    /// Absent from a window that predates it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup_targets: Option<bool>,
}

static VAULT_SUMMARY: Mutex<Option<VaultSummary>> = Mutex::new(None);

/// Published by the Connect dialog while it is open, cleared when it closes.
#[tauri::command]
pub fn link_set_vault_summary(summary: Option<VaultSummary>) {
    if let Ok(mut slot) = VAULT_SUMMARY.lock() {
        *slot = summary;
    }
}

/// The summary, for the browser the armed invite is bound to and nobody else.
fn vault_summary_for(peer_id: &str) -> Option<VaultSummary> {
    let bound = armed()
        .lock()
        .ok()?
        .as_ref()
        .filter(|i| Instant::now() <= i.expires_at)
        .and_then(|i| i.bound.clone())?;
    if bound != peer_id {
        return None;
    }
    VAULT_SUMMARY.lock().ok()?.clone()
}

/// Bind the armed invite to the browser that just paired in this dialog. The first pairing wins:
/// a later one, even a second browser, cannot take it over.
pub fn bind_invite(peer_id: &str) -> bool {
    let Ok(mut slot) = armed().lock() else {
        return false;
    };
    match slot.as_mut().filter(|i| i.bound.is_none()) {
        Some(invite) => {
            invite.bound = Some(peer_id.to_string());
            true
        }
        None => false,
    }
}

/// Disarm, for a dialog the user closed. Dismissing is a refusal, and abandons a link still
/// pending: its connection goes too.
#[tauri::command]
pub fn link_clear_sync_invite() {
    pairing::drop_pending();
    recheck_browsers();
    if let Ok(mut slot) = armed().lock() {
        *slot = None;
    }
}

/// Take the armed invite, if there is a live one. Single-use: claiming it disarms it, so a second
/// browser racing for the same code gets nothing.
fn claim_invite(peer_id: &str) -> Option<String> {
    let mut slot = armed().lock().ok()?;
    if slot.as_ref()?.bound.as_deref() != Some(peer_id) {
        return None;
    }
    let invite = slot.take()?;
    if Instant::now() > invite.expires_at {
        return None; // expired: dropped by the take above
    }
    Some(invite.payload)
}

/// The webview, once the app has one. Absent under `cargo test`, where emitting is a no-op:
/// the socket is exercised directly there, with no window to deliver an event to.
static APP: OnceLock<AppHandle> = OnceLock::new();

/// Outbound queues, one per live link, keyed by the browser's static public key.
///
/// A single queue per link is what keeps the Noise nonce sequence honest. Answers and pushed
/// sync frames come from different threads, and Noise numbers its transport frames in order, so
/// two threads encrypting concurrently would produce frames the far side cannot decrypt in the
/// order they arrive. Everything outbound goes through here as plaintext and is sealed by the
/// one writer thread that drains it.
/// The generation distinguishes one link to a browser from its replacement: a reconnect
/// registers a new one, and the connection it displaced must not remove it on the way out.
static OUTBOXES: OnceLock<Mutex<HashMap<String, Outbox>>> = OnceLock::new();
static NEXT_LINK: AtomicU64 = AtomicU64::new(1);

struct Outbox {
    link: u64,
    tx: mpsc::Sender<String>,
    /// The browser said it speaks files (`Caps`). Until then no file frame is sent to it: an
    /// extension that predates them would take one for the answer to its pending request.
    files: bool,
    pick: bool,
    proofs: Option<(String, Instant, Vec<String>)>,
    /// What it may have, as the webview was last told (see `recheck_browsers`).
    reach: Reach,
    /// The data folder, for asking what this browser may have now (pairing::reach).
    root: PathBuf,
    /// The connection, to close when it may have nothing any more.
    closer: ipc::Stream,
}

impl Outbox {
    fn on_screen(&self) -> bool {
        self.reach == Reach::OnScreen
    }
}

fn outboxes() -> &'static Mutex<HashMap<String, Outbox>> {
    OUTBOXES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Give the socket a window to notify. Separate from `listen` because the link works without
/// one: a browser can be connected and answering fills while no window is open, and the tests
/// exercise the socket with no app at all.
pub fn attach(app: AppHandle) {
    let _ = APP.set(app);
}

/// Bring the vault window forward. Whoever pressed Link is looking at the browser, and the
/// symbols they have to compare just appeared here. On the main thread, which macOS wants for
/// the Dock icon the window brings back with it.
fn bring_forward() {
    if let Some(app) = APP.get() {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || crate::lifetime::show_main(&handle));
    }
}

fn emit(event: &str, payload: serde_json::Value) {
    if let Some(app) = APP.get() {
        let _ = app.emit(event, payload);
    }
}

/// Hand a frame from the webview's sync host to one browser. Errors when that browser is not
/// connected, which is ordinary: a peer that went away is not a failure of the caller.
#[tauri::command]
pub fn link_sync_send(peer_id: String, frame: String, room: Option<String>) -> Result<(), String> {
    let mut body = serde_json::json!({ "sync": frame });
    if let Some(room) = room {
        body["room"] = serde_json::Value::String(room);
    }
    queue(&peer_id, body, false)
}

/// Send a fill, only while `link` is still the browser's connection and its pairing with the
/// login's vault complete. Checked again here under the outbox lock, since either can change after
/// the target was picked.
fn queue_fill(
    peer_id: &str,
    link: u64,
    vault_id: &str,
    body: serde_json::Value,
    pick: Option<&str>,
) -> Result<(), String> {
    let boxes = outboxes().lock().map_err(|_| "outbox lock poisoned")?;
    let outbox = boxes.get(peer_id).ok_or("no such peer")?;
    if outbox.link != link {
        return Err("the browser that reported the page has gone".into());
    }
    if !open_vaults::is_open(vault_id) {
        return Err("locked".into());
    }
    if let Some(token) = pick {
        if !outbox.pick {
            return Err(PAIRING_PENDING.into());
        }
        let mut pending = PICK.lock().unwrap();
        if !pending.as_ref().is_some_and(|p| {
            p.host.is_some()
                && p.token == token
                && p.peer == peer_id
                && p.link == link
                && p.started.elapsed().as_secs() < 60
                && crate::local_unlock::permits_fill(&outbox.root, &p.scope, vault_id)
        }) {
            return Err("page changed".into());
        }
        *pending = None;
    } else if !pairing::listed_in(&outbox.root, vault_id, peer_id) {
        return Err(PAIRING_PENDING.into());
    }
    outbox
        .tx
        .send(body.to_string())
        .map_err(|_| "link closed".to_string())
}

/// Queue a frame for one browser. A file frame goes only to a connection that said it speaks
/// files (see `Outbox::files`).
fn queue(peer_id: &str, body: serde_json::Value, files: bool) -> Result<(), String> {
    let boxes = outboxes().lock().map_err(|_| "outbox lock poisoned")?;
    let outbox = boxes.get(peer_id).ok_or("no such peer")?;
    if !pairing::admitted(&outbox.root, peer_id) {
        return Err(NOT_LINKED.into());
    }
    if files && !outbox.files {
        return Err("that browser does not speak files".into());
    }
    outbox
        .tx
        .send(body.to_string())
        .map_err(|_| "link closed".to_string())
}

/// Give each connected browser what it may have now: another vault is on screen, one closed, or a
/// browser was removed. One with nothing left is cut off; its next frame would be refused anyway,
/// but a browser that just sits there should not stay connected. The webview syncs with those of
/// the vault on screen, and hears here which they are, as if the others had gone.
pub fn recheck_browsers() {
    let mut told = Vec::new();
    if let Ok(mut boxes) = outboxes().lock() {
        for (peer_id, outbox) in boxes.iter_mut() {
            let Some(reach) = pairing::reach(&outbox.root, peer_id) else {
                ipc::shutdown(&outbox.closer);
                continue;
            };
            if reach != outbox.reach {
                outbox.reach = reach;
                told.push((
                    peer_id.clone(),
                    outbox.link,
                    outbox.on_screen(),
                    outbox.files,
                ));
            }
        }
    }
    for (peer_id, link, on_screen, files) in told {
        tell_connected(&peer_id, link, on_screen);
        if on_screen && files {
            tell_speaks_files(&peer_id, link);
        }
    }
}

fn tell_connected(peer_id: &str, link: u64, connected: bool) {
    let event = if connected {
        "link-peer-connected"
    } else {
        "link-peer-disconnected"
    };
    emit(
        event,
        serde_json::json!({ "peerId": peer_id, "link": link }),
    );
}

fn tell_speaks_files(peer_id: &str, link: u64) {
    emit(
        "link-blob-capable",
        serde_json::json!({ "peerId": peer_id, "link": link }),
    );
}

/// One connected browser, as reported to a webview catching up.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedPeer {
    pub peer_id: String,
    /// The same generation the events carry, so a catch-up entry and an event about the same
    /// connection are recognisably the same connection rather than two.
    pub link: u64,
}

/// The browsers of the vault on screen connected right now, so a webview that opened after they did can pick them up
/// rather than waiting for a reconnect that may not come until the browser restarts.
#[tauri::command]
pub fn link_sync_peers() -> Vec<ConnectedPeer> {
    connected(Outbox::on_screen)
}

fn connected(keep: impl Fn(&Outbox) -> bool) -> Vec<ConnectedPeer> {
    outboxes()
        .lock()
        .map(|b| {
            b.iter()
                .filter(|(_, outbox)| keep(outbox))
                .map(|(peer_id, outbox)| ConnectedPeer {
                    peer_id: peer_id.clone(),
                    link: outbox.link,
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Hand a frame from the webview's file session to one browser, on its stream.
#[tauri::command]
pub fn link_blob_send(peer_id: String, stream: u32, frame: String) -> Result<(), String> {
    queue(
        &peer_id,
        serde_json::json!({ "blob": frame, "stream": stream }),
        true,
    )
}

/// Ask one browser to open a file stream. The app never opens one itself, so the two ends
/// cannot race to (see @core/sync/transport/blob-link).
#[tauri::command]
pub fn link_blob_poke(peer_id: String) -> Result<(), String> {
    queue(&peer_id, serde_json::json!({ "blobPoke": true }), true)
}

/// Those of them that speak files.
#[tauri::command]
pub fn link_blob_peers() -> Vec<ConnectedPeer> {
    connected(|outbox| outbox.on_screen() && outbox.files)
}

/// Record what one connection speaks, and answer with what this app does. The webview is told
/// separately, once the answer is queued (see read_loop).
fn answer_caps(peer_id: &str, link: u64, caps: &[String]) -> Answer {
    let mut supported = vec![CAP_FILES.to_string()];
    let mut entry_session = None;
    if caps.iter().any(|c| c == CAP_PICK) {
        if let Ok(mut boxes) = outboxes().lock() {
            if let Some(outbox) = boxes.get_mut(peer_id).filter(|o| o.link == link) {
                // The live group authenticated its approvals when it opened.
                let open =
                    caps.iter().any(|c| c == CAP_PICK_OPEN) && ready_to_fill(&outbox.root, peer_id);
                let approved = if open {
                    None
                } else {
                    crate::local_unlock::approved_ids(&outbox.root, peer_id)
                };
                outbox.pick = open || approved.is_some();
                if outbox.pick {
                    supported.push(CAP_PICK.to_string());
                    if caps.iter().any(|c| c == "vaultScope") {
                        supported.push("vaultScope".to_string());
                    }
                }
                if open {
                    supported.push(CAP_PICK_OPEN.to_string());
                    if caps.iter().any(|s| s == "desktopEntries") {
                        if crate::local_unlock::scope(&outbox.root, link, peer_id, &[], true)
                            .is_some()
                        {
                            supported.push("localApprove".to_string());
                        }
                        entry_session = entries::session(&outbox.root, peer_id, link);
                    }
                }
                if let Some(ids) = approved.filter(|_| caps.iter().any(|c| c == CAP_UNLOCK)) {
                    supported.push(CAP_UNLOCK.to_string());
                    if caps.iter().any(|s| s == "localQuick")
                        && crate::local_unlock::has_quick_unlock()
                    {
                        supported.push("localQuick".to_string());
                    }
                    if crate::local_unlock::includes_all(&outbox.root, &ids) {
                        supported.push(CAP_UNLOCK_ALL.to_string());
                    }
                }
            }
        }
    }
    let files = caps.iter().any(|c| c == CAP_FILES);
    if files {
        if let Ok(mut boxes) = outboxes().lock() {
            if let Some(outbox) = boxes.get_mut(peer_id).filter(|o| o.link == link) {
                outbox.files = true;
            }
        }
    }
    Answer {
        caps: Some(supported),
        entry_session,
        ..Answer::ok()
    }
}

/// Serve application traffic over the established session until the browser goes away.
///
/// Every answer is gated on the vault being unlocked. That is the single biggest bound on
/// what a stolen pairing key is worth: it turns permanent silent access into access during
/// the windows the user was already working in. See docs/desktop-port.md.
fn serve_session(session_id: u32, root: &Path, stream: &mut ipc::Stream) -> Result<(), String> {
    // The browser's static key: stable across reconnects and distinct per install, so it is what
    // the webview addresses a peer by. Two profiles of one browser share an extension id but not
    // this, which is why nothing keys on the id.
    let peer_id = handshake::handshake_remote_static(session_id)
        .map_err(|e| format!("remote static: {e:?}"))?;
    let mut writer = ipc::try_clone(stream).map_err(|e| format!("clone stream: {e}"))?;
    let closer = ipc::try_clone(stream).map_err(|e| format!("clone stream: {e}"))?;

    let (tx, rx) = mpsc::channel::<String>();
    let link = NEXT_LINK.fetch_add(1, Ordering::Relaxed);
    let reach;
    {
        let mut boxes = outboxes().lock().map_err(|_| "outbox lock poisoned")?;
        // Read under the lock `recheck_browsers` takes, so a change since the handshake is either
        // in this answer or told to this entry.
        reach = pairing::reach(root, &peer_id).ok_or(NOT_LINKED)?;
        // A reconnect supersedes: the old stream is already dead or dying, and leaving its queue
        // in place would send this browser's frames into a socket nobody reads.
        boxes.insert(
            peer_id.clone(),
            Outbox {
                link,
                tx: tx.clone(),
                files: false,
                pick: false,
                proofs: None,
                reach,
                root: root.to_path_buf(),
                closer,
            },
        );
    }
    let pump = thread::spawn(move || {
        // Ends when every sender is dropped, which is the read loop finishing plus the registry
        // entry going. No separate shutdown signal to get wrong.
        for plaintext in rx {
            let Ok(sealed) = handshake::handshake_encrypt(session_id, plaintext) else {
                return;
            };
            let out = serde_json::json!({ "sealed": sealed });
            let Ok(bytes) = serde_json::to_vec(&out) else {
                return;
            };
            if write_frame(&mut writer, &bytes).is_err() {
                return;
            }
        }
    });

    // The link generation rides on every event. A browser can establish a new connection before
    // the old one notices it is dead, so "connected(new)" can reach the webview before
    // "disconnected(old)"; without a generation to compare, that stale disconnect would tear down
    // the live peer and sync would stop until the next reconnect.
    if reach == Reach::OnScreen {
        tell_connected(&peer_id, link, true);
    }
    let result = read_loop(session_id, root, &peer_id, link, stream, &tx);

    // Deregister before dropping our sender, so nothing queues onto a link that is closing.
    let mut current = false;
    if let Ok(mut boxes) = outboxes().lock() {
        // Only if it is still ours: a reconnect may have replaced it while this one was closing.
        if boxes
            .get(&peer_id)
            .is_some_and(|outbox| outbox.link == link)
        {
            boxes.remove(&peer_id);
            current = true;
        }
    }
    forget_page(&peer_id, link);
    // A pairing lives on the connection it was confirmed on: the browser's page closed, or it
    // went Back, and nothing will finish it now.
    if current && pairing::drop_pending_for(&peer_id) {
        emit("link-pair-done", serde_json::json!({ "paired": false }));
    }
    drop(tx);
    let _ = pump.join();
    tell_connected(&peer_id, link, false);
    result
}

fn read_loop(
    session_id: u32,
    root: &Path,
    peer_id: &str,
    link: u64,
    stream: &mut ipc::Stream,
    out: &mpsc::Sender<String>,
) -> Result<(), String> {
    loop {
        let Some(frame) = read_frame(stream).map_err(|e| format!("read: {e}"))? else {
            return Ok(());
        };
        let sealed: SealedFrame =
            serde_json::from_slice(&frame).map_err(|e| format!("bad sealed frame: {e}"))?;

        let plaintext = handshake::handshake_decrypt(session_id, sealed.sealed)
            .map_err(|e| format!("decrypt: {e:?}"))?;

        // What it could have when it connected says nothing about now: the app may show another
        // vault since, or have closed this browser's. One refusal, then the connection goes.
        let Some(reach) = pairing::reach(root, peer_id) else {
            let body = serde_json::to_string(&Answer::error(pairing::refusal(root, peer_id)))
                .map_err(|e| format!("encode answer: {e}"))?;
            let _ = out.send(body);
            return Err(NOT_LINKED.into());
        };
        let on_screen = reach == Reach::OnScreen;

        // Sync frames are relayed, not answered: the webview replies in its own time, or not at
        // all. Everything else is request/response and gets exactly one answer.
        // Reported, not answered: the browser tells us where it is whenever that changes.
        if let Ok(Request::ActiveTab {
            hostname,
            cancel_pick: token,
        }) = serde_json::from_str::<Request>(&plaintext)
        {
            if let Some(token) = token {
                cancel_pick(peer_id, link, Some(&token));
            }
            record_page(peer_id, link, hostname);
            continue;
        }
        if let Ok(Request::Sync { frame, room }) = serde_json::from_str::<Request>(&plaintext) {
            // The webview would take it for the vault on screen, which isn't this browser's.
            if !on_screen {
                continue;
            }
            emit(
                "link-sync-frame",
                serde_json::json!({ "peerId": peer_id, "link": link, "frame": frame, "room": room }),
            );
            continue;
        }
        if let Ok(Request::Blob { stream, frame }) = serde_json::from_str::<Request>(&plaintext) {
            if !on_screen {
                continue;
            }
            emit(
                "link-blob-frame",
                serde_json::json!({ "peerId": peer_id, "link": link, "stream": stream, "frame": frame }),
            );
            continue;
        }
        let request = serde_json::from_str::<Request>(&plaintext);
        let speaks_files =
            matches!(&request, Ok(Request::Caps { caps }) if caps.iter().any(|c| c == CAP_FILES));
        let answer = match request {
            // Before the lock gate in answer_for: what a connection speaks says nothing about
            // any vault, and a browser reconnecting to a locked app still needs to learn it.
            Ok(Request::Caps { caps }) => answer_caps(peer_id, link, &caps),
            Ok(Request::UnlockGroup { selection }) => {
                request_unlock(root, peer_id, link, selection)
            }
            Ok(Request::JoinSelection { primary, selection }) => {
                join_selection(root, peer_id, &primary, selection)
            }
            Ok(Request::DesktopEntries { session, action }) => {
                entries::request(peer_id, link, session, action)
            }
            Ok(Request::LockGroup) => {
                cancel_pick(peer_id, link, None);
                crate::local_unlock::end_browser(link);
                Answer::ok()
            }
            Ok(Request::PickLogin {
                hostname,
                token,
                require_open,
                selection,
            }) => {
                if can_request_group(peer_id, link) {
                    request_pick(
                        root,
                        peer_id,
                        link,
                        hostname,
                        token,
                        require_open,
                        selection,
                    )
                } else {
                    Answer::error("unavailable")
                }
            }
            // As a locked app answers, which is what this one is to it.
            Ok(Request::SyncRestart) if !on_screen => Answer::ok(),
            Ok(_) if !on_screen => Answer::error("locked"),
            // Says nothing about any vault either; the webview's sync ignores it while locked.
            Ok(Request::SyncRestart) => {
                emit(
                    "link-sync-restart",
                    serde_json::json!({ "peerId": peer_id, "link": link }),
                );
                Answer::ok()
            }
            // Listing needs no vault key, and the app may lock while the copy runs.
            Ok(Request::LinkComplete) => match pairing::complete_link(root, peer_id) {
                Ok(true) => Answer::ok(),
                Ok(false) => Answer::error("no link to complete"),
                Err(e) => Answer::error(&e),
            },
            Ok(request) => answer_for(request, peer_id, root),
            Err(e) => Answer::error(&format!("bad request: {e}")),
        };
        let body = serde_json::to_string(&answer).map_err(|e| format!("encode answer: {e}"))?;
        // A closed queue means the writer died; the connection is over either way.
        out.send(body).map_err(|_| "link closed".to_string())?;
        // After the answer is queued, so nothing the webview sends in response (a poke) can
        // reach the browser ahead of the answer that tells it the app speaks files.
        if speaks_files && on_screen {
            tell_speaks_files(peer_id, link);
        }
    }
}

fn answer_for(request: Request, peer_id: &str, root: &Path) -> Answer {
    // Locked means locked, for metadata as much as for secrets: which sites you hold accounts
    // for is worth protecting on its own, and so is which sync group this app is in. It answers from
    // the vault on screen, which may have changed since read_loop checked: so this browser's place
    // in that one is asked here, and to any other browser it is locked.
    let active = pairing::open_vault_id(root).ok().flatten();
    let Some(vault) = active
        .filter(|vault| open_vaults::is_open(vault) && pairing::admitted_in(root, vault, peer_id))
    else {
        return Answer::error("locked");
    };
    match request {
        Request::SyncIdentity => match sync_identity().lock().ok().and_then(|s| s.clone()) {
            Some(public_key) => Answer {
                identity: Some(public_key),
                ..Answer::ok()
            },
            None => Answer::error("no identity"),
        },
        Request::VaultSummary => match vault_summary_for(peer_id) {
            Some(summary) => Answer {
                summary: Some(summary),
                ..Answer::ok()
            },
            None => Answer::error("no summary"),
        },
        Request::SyncInvite => match claim_invite(peer_id) {
            Some(payload) => Answer {
                invite: Some(payload),
                ..Answer::ok()
            },
            // No invite armed. Indistinguishable from expired or already claimed on purpose:
            // all three mean the same thing to a caller, which is "ask the user again".
            None => Answer::error("no invite"),
        },
        Request::Query { .. } if !pairing::listed_in(root, &vault, peer_id) => {
            Answer::error(PAIRING_PENDING)
        }
        Request::Query { hostname } => Answer {
            matches: Some(index_store::query(&vault, &hostname)),
            ..Answer::ok()
        },
        // Both handled before this, in read_loop: relayed or recorded, not answered.
        Request::Sync { .. } => Answer::error("sync frames are not answered"),
        Request::Blob { .. } => Answer::error("file frames are not answered"),
        Request::ActiveTab { .. } => Answer::error("active-tab reports are not answered"),
        Request::Caps { .. }
        | Request::DesktopEntries { .. }
        | Request::UnlockGroup { .. }
        | Request::JoinSelection { .. }
        | Request::LockGroup
        | Request::PickLogin { .. } => Answer::error("answered per link"),
        Request::SyncRestart => Answer::error("sync restarts are answered per link"),
        Request::LinkComplete => Answer::error("link completion is answered per link"),
    }
}

fn read_frame(stream: &mut ipc::Stream) -> std::io::Result<Option<Vec<u8>>> {
    let mut len = [0u8; 4];
    match stream.read_exact(&mut len) {
        Ok(()) => {}
        // A clean close between frames is how a browser going away looks, not a fault.
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_le_bytes(len);
    if len > MAX_FRAME {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("frame of {len} bytes exceeds the cap"),
        ));
    }
    let mut body = vec![0u8; len as usize];
    stream.read_exact(&mut body)?;
    Ok(Some(body))
}

fn write_frame(stream: &mut ipc::Stream, body: &[u8]) -> std::io::Result<()> {
    stream.write_all(&(body.len() as u32).to_le_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

fn reply(stream: &mut ipc::Stream, reply: &Reply) -> std::io::Result<()> {
    let body = serde_json::to_vec(reply).unwrap_or_else(|_| b"{\"ok\":false}".to_vec());
    write_frame(stream, &body)
}

/// Run one connection to the end of its handshake.
///
/// Every failure closes the connection rather than explaining itself in detail. A caller that
/// cannot complete the handshake has no business learning whether it failed because no
/// pairing was open, because the code was wrong, or because its key is not allowlisted.
fn serve(root: &Path, stream: &mut ipc::Stream) -> Result<(), String> {
    // A connection that never says hello would otherwise hold its thread for as long as it
    // stays open. A browser says it as soon as it connects.
    let Some(first) = read_frame_within(stream, Duration::from_millis(HELLO_MS), || false) else {
        ipc::shutdown(stream);
        return Ok(());
    };
    let hello: Hello = serde_json::from_slice(&first).map_err(|e| format!("bad hello: {e}"))?;

    let handshake = match hello {
        Hello::Hello { v, public_key } => {
            check_version(v)?;
            // Not admitted still completes the handshake, so the refusal goes out sealed.
            match pairing::accept_known(root, &public_key) {
                Err(e) if e == NOT_LINKED => pairing::accept_refused(root, &public_key),
                other => other,
            }
        }
        Hello::Link { v, label } => {
            check_version(v)?;
            pairing::accept_link(root, &label)
        }
    };
    let handshake = match handshake {
        Ok(h) => h,
        Err(e) => {
            let _ = reply(stream, &Reply::err("refused"));
            return Err(e);
        }
    };

    let result = drive(root, &handshake, stream);
    pairing::close(&handshake);
    result
}

fn check_version(v: u32) -> Result<(), String> {
    if v != PROTOCOL_VERSION {
        return Err(format!("unsupported protocol version {v}"));
    }
    Ok(())
}

fn drive(
    root: &Path,
    handshake: &pairing::Handshake,
    stream: &mut ipc::Stream,
) -> Result<(), String> {
    loop {
        // A link that stops before its emoji are shown frees the window for the real browser:
        // nothing reached the user's screen, and a stray probe must not close their dialog.
        let abandon = || {
            if let Some(link) = handshake.link() {
                pairing::end_link_attempt(link.window);
            }
        };
        let frame = if handshake.link().is_some() {
            read_frame_within(stream, Duration::from_millis(LINK_STEP_MS), || false)
        } else {
            read_frame(stream).map_err(|e| format!("read: {e}"))?
        };
        let Some(frame) = frame else {
            abandon();
            ipc::shutdown(stream);
            return Ok(());
        };
        let parsed: HandshakeFrame = serde_json::from_slice(&frame).map_err(|e| {
            abandon();
            format!("bad handshake frame: {e}")
        })?;

        let step = match pairing::read_message(handshake, &parsed.message) {
            Ok(step) => step,
            Err(e) => {
                abandon();
                let _ = reply(stream, &Reply::err("refused"));
                return Err(e);
            }
        };
        let done = step.done;
        reply(stream, &Reply::step(step.message, done)).map_err(|e| format!("write: {e}"))?;
        if done {
            // Another vault is open, or nothing here knows this browser: said under the session,
            // which proves to the browser that this is the app it paired with.
            if let Some(said) = handshake.refused() {
                let answer = serde_json::json!({ "ok": false, "error": said });
                let _ = write_sealed(handshake.session_id, stream, answer);
                ipc::shutdown(stream);
                return Err(NOT_LINKED.into());
            }
            if let Some(link) = handshake.link() {
                return confirm_link(root, handshake.session_id, stream, link);
            }
            // Authenticated from here, so the same connection carries application traffic,
            // sealed under the session the handshake just established.
            return serve_session(handshake.session_id, root, stream);
        }
    }
}

/// An emoji link waiting on both answers: the desktop's Approve and the browser's "They match".
struct PendingLink {
    /** Which link this is, so a finished one cannot clear its successor. */
    generation: u64,
    sas_hash_b64: String,
    label: String,
    answer: Option<bool>,
    /** The dialog closed: overrides any approval already given. */
    cancelled: bool,
}

static NEXT_PENDING: AtomicU64 = AtomicU64::new(1);

/// How long a connection may take to say hello.
const HELLO_MS: u64 = if cfg!(test) { 300 } else { 30_000 };

/// How long one emoji-link handshake message may take. Bounds how long a relaying attacker can
/// spend searching for matching emoji, and frees the window if a browser stalls.
const LINK_STEP_MS: u64 = if cfg!(test) { 300 } else { 30_000 };

/// Read one frame, giving up at `within` or once `stop` says so. The read runs on its own thread
/// because a named pipe has no read timeout; it ends when the connection closes.
fn read_frame_within(
    stream: &ipc::Stream,
    within: Duration,
    stop: impl Fn() -> bool,
) -> Option<Vec<u8>> {
    let mut reader = ipc::try_clone(stream).ok()?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(read_frame(&mut reader));
    });
    let deadline = Instant::now() + within;
    loop {
        if stop() {
            return None;
        }
        let now = Instant::now();
        if now >= deadline {
            return None;
        }
        let slice = (deadline - now).min(Duration::from_millis(50));
        match rx.recv_timeout(slice) {
            Ok(Ok(Some(frame))) => return Some(frame),
            Ok(_) => return None,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => return None,
        }
    }
}

/// Whether the link with this generation is still the live one and was not cancelled.
fn link_still_wanted(generation: u64) -> bool {
    pending_link()
        .0
        .lock()
        .map(|slot| {
            slot.as_ref()
                .is_some_and(|p| p.generation == generation && !p.cancelled)
        })
        .unwrap_or(false)
}

static PENDING_LINK: OnceLock<(Mutex<Option<PendingLink>>, Condvar)> = OnceLock::new();

fn pending_link() -> &'static (Mutex<Option<PendingLink>>, Condvar) {
    PENDING_LINK.get_or_init(|| (Mutex::new(None), Condvar::new()))
}

/// What the Connect dialog shows for the link in progress, for a window that opened after it.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PendingLinkView {
    pub sas_hash_b64: String,
    pub label: String,
}

/// Open the Connect dialog's window for an emoji link. The browser manifests are rewritten too,
/// off the main thread, so a browser installed since launch can reach the app (#218).
#[tauri::command(async)]
pub fn link_window_begin() {
    pairing::cancel_link_window();
    drop_prompt();
    pairing::begin_link_window();
    crate::manifest::refresh();
}

/// The dialog closed: refuse any link in progress and drop the invite it armed.
#[tauri::command]
pub fn link_window_cancel() {
    pairing::cancel_link_window();
    drop_prompt();
    link_clear_sync_invite();
}

/// Refuse the link on screen, once its window is closed: none can take its place then.
fn drop_prompt() {
    let (lock, cvar) = pending_link();
    if let Ok(mut slot) = lock.lock() {
        if let Some(pending) = slot.as_mut() {
            pending.cancelled = true;
            pending.answer = Some(false);
            cvar.notify_all();
        }
    }
}

/// The desktop user's answer to the emoji comparison, named by the hash their emoji derive from.
/// It counts for no other link.
#[tauri::command]
pub fn link_pair_answer(approved: bool, sas_hash_b64: String) {
    let (lock, cvar) = pending_link();
    if let Ok(mut slot) = lock.lock() {
        if let Some(pending) = slot.as_mut().filter(|p| p.sas_hash_b64 == sas_hash_b64) {
            pending.answer.get_or_insert(approved);
            cvar.notify_all();
        }
    }
}

/// The link waiting on an answer, if any.
#[tauri::command]
pub fn link_pair_pending() -> Option<PendingLinkView> {
    let slot = pending_link().0.lock().ok()?;
    slot.as_ref().map(|p| PendingLinkView {
        sas_hash_b64: p.sas_hash_b64.clone(),
        label: p.label.clone(),
    })
}

/// Wait for the desktop user's answer to this link. No answer within the window is a refusal, and so
/// is another link in its place.
fn await_desktop_answer(generation: u64) -> bool {
    let (lock, cvar) = pending_link();
    let Ok(slot) = lock.lock() else {
        return false;
    };
    let wait = Duration::from_millis(pairing::LINK_WINDOW_MS);
    let Ok((slot, _)) = cvar.wait_timeout_while(slot, wait, |s| {
        s.as_ref()
            .is_some_and(|p| p.generation == generation && p.answer.is_none())
    }) else {
        return false;
    };
    slot.as_ref()
        .filter(|p| p.generation == generation)
        .and_then(|p| p.answer)
        .unwrap_or(false)
}

/// What the link emoji derive from: the handshake hash and both nonces. Must match
/// `linkSasMaterial` in @core/sync/link-sas byte for byte.
fn sas_material(handshake_hash: &[u8], desktop_nonce: &[u8], browser_nonce: &[u8]) -> Vec<u8> {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(b"bramble/link/sas-input/v1");
    h.update(handshake_hash);
    h.update(desktop_nonce);
    h.update(browser_nonce);
    h.finalize().to_vec()
}

/// One sealed request from the browser with this op, within the link's step deadline.
fn read_sealed_op(session_id: u32, stream: &ipc::Stream, op: &str) -> Option<serde_json::Value> {
    let frame = read_frame_within(stream, Duration::from_millis(LINK_STEP_MS), || false)?;
    let sealed = serde_json::from_slice::<SealedFrame>(&frame).ok()?;
    let plain = handshake::handshake_decrypt(session_id, sealed.sealed).ok()?;
    let value = serde_json::from_str::<serde_json::Value>(&plain).ok()?;
    (value["op"] == op).then_some(value)
}

/// The browser commits to a nonce, learns ours, then reveals its own. Neither side can pick its
/// nonce after seeing the other's, so a relay in the middle cannot make both screens' emoji
/// agree. Returns what the emoji derive from, or None when the browser broke the exchange or its
/// dialog closed meanwhile, which is said before the browser shows any.
fn exchange_nonces(session_id: u32, stream: &mut ipc::Stream, window: u64) -> Option<String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use sha2::{Digest, Sha256};
    let open = |_: &serde_json::Value| pairing::link_window_open(window);
    let commit = read_sealed_op(session_id, stream, "linkCommit").filter(open)?["commit"]
        .as_str()
        .and_then(|c| STANDARD.decode(c).ok())?;
    let mut ours = [0u8; 32];
    getrandom::fill(&mut ours).ok()?;
    write_sealed(
        session_id,
        stream,
        serde_json::json!({ "ok": true, "nonce": STANDARD.encode(ours) }),
    )
    .ok()?;
    let theirs = read_sealed_op(session_id, stream, "linkReveal").filter(open)?["nonce"]
        .as_str()
        .and_then(|n| STANDARD.decode(n).ok())?;
    if Sha256::digest(&theirs).as_slice() != commit.as_slice() {
        return None;
    }
    write_sealed(session_id, stream, serde_json::json!({ "ok": true })).ok()?;
    let hash = STANDARD
        .decode(handshake::handshake_hash(session_id).ok()?)
        .ok()?;
    Some(STANDARD.encode(sas_material(&hash, &ours, &theirs)))
}

/// Whether the browser's user said the emoji match. A closed connection is a no.
fn browser_confirms(session_id: u32, stream: &mut ipc::Stream, generation: u64) -> bool {
    let Some(frame) = read_frame_within(
        stream,
        Duration::from_millis(pairing::LINK_WINDOW_MS),
        || !link_still_wanted(generation),
    ) else {
        return false;
    };
    let Ok(sealed) = serde_json::from_slice::<SealedFrame>(&frame) else {
        return false;
    };
    let Ok(plain) = handshake::handshake_decrypt(session_id, sealed.sealed) else {
        return false;
    };
    serde_json::from_str::<serde_json::Value>(&plain)
        .map(|v| v["op"] == "linkConfirm")
        .unwrap_or(false)
}

fn write_sealed(
    session_id: u32,
    stream: &mut ipc::Stream,
    body: serde_json::Value,
) -> Result<(), String> {
    let sealed = handshake::handshake_encrypt(session_id, body.to_string())
        .map_err(|e| format!("seal: {e:?}"))?;
    let bytes = serde_json::to_vec(&serde_json::json!({ "sealed": sealed }))
        .map_err(|e| format!("encode: {e}"))?;
    write_frame(stream, &bytes).map_err(|e| format!("write: {e}"))
}

/// Hold a completed emoji link until both people confirm, then allowlist it and serve it.
///
/// Nothing is trusted before both answers: the desktop's Approve says the emoji on this screen
/// match, and the browser's confirmation says the same of its screen. A fake desktop can claim
/// approval to the browser, which is why the browser's own answer is required too.
fn confirm_link(
    root: &Path,
    session_id: u32,
    stream: &mut ipc::Stream,
    link: &pairing::LinkAttempt,
) -> Result<(), String> {
    let label = &link.label;
    let peer = handshake::handshake_remote_static(session_id)
        .map_err(|e| format!("remote static: {e:?}"))?;
    let refuse = |stream: &mut ipc::Stream| {
        let _ = write_sealed(
            session_id,
            stream,
            serde_json::json!({ "ok": false, "error": "refused" }),
        );
        ipc::shutdown(stream);
        Ok(())
    };
    let Some(hash) = exchange_nonces(session_id, stream, link.window) else {
        pairing::close_link_window(link.window);
        return refuse(stream);
    };
    let generation = NEXT_PENDING.fetch_add(1, Ordering::Relaxed);
    let shown = pending_link().0.lock().is_ok_and(|mut slot| {
        // Asked with the slot held: a dialog closes its window first, then drops the link here.
        let open = pairing::link_window_open(link.window);
        if open {
            *slot = Some(PendingLink {
                generation,
                sas_hash_b64: hash.clone(),
                label: label.clone(),
                answer: None,
                cancelled: false,
            });
        }
        open
    });
    if !shown {
        return refuse(stream);
    }
    emit(
        "link-pair-pending",
        serde_json::json!({ "sasHashB64": hash, "label": label }),
    );
    bring_forward();

    let confirmed =
        await_desktop_answer(generation) && browser_confirms(session_id, stream, generation);
    // Still the dialog's own link? A cancelled one, or one a newer link replaced, must not close
    // the window or clear the prompt that now belongs to someone else. Finished with the slot held,
    // so a dialog closing now either stops this or finds the link to drop.
    let mut current = false;
    if let Ok(mut slot) = pending_link().0.lock() {
        if let Some(p) = slot.take_if(|p| p.generation == generation) {
            current = !p.cancelled;
        }
        if current {
            pairing::close_link_window(link.window);
            if confirmed {
                pairing::finish_link(root, &peer, label)?;
            }
        }
    }
    if !confirmed || !current {
        if current {
            emit("link-pair-done", serde_json::json!({ "paired": false }));
        }
        return refuse(stream);
    }
    // Rust alone decides which browser the invite is for; the webview follows the event.
    if bind_invite(&peer) {
        emit("link-paired", serde_json::json!({ "peerId": peer }));
    }
    emit("link-pair-done", serde_json::json!({ "paired": true }));
    write_sealed(
        session_id,
        stream,
        serde_json::json!({ "ok": true, "paired": true }),
    )?;
    serve_session(session_id, root, stream)
}

/// Bind the endpoint and serve connections until the process exits.
///
/// What "bind" means, and what keeps other accounts off it, is `ipc`'s business: a socket file
/// in this directory on unix, a named pipe with a one-SID DACL on Windows.
pub fn listen(root: &Path) -> std::io::Result<()> {
    let mut listener = ipc::Listener::bind(root)?;

    let root = root.to_path_buf();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = match stream {
                Ok(stream) => stream,
                // Logged rather than swallowed: on Windows this is the only signal that the
                // pipe is refusing connections, and the symptom on the other side is a browser
                // link that silently never works.
                Err(e) => {
                    log::warn!("browser socket accept: {e}");
                    continue;
                }
            };
            let root = root.clone();
            // One thread per connection. There is at most a browser or two, and a handshake
            // is a handful of round trips, so a runtime would be more machinery than this
            // needs.
            thread::spawn(move || {
                if let Err(e) = serve(&root, &mut stream) {
                    // Logged, never sent: see `serve`. At warn rather than debug because
                    // this is the only place the reason exists, and a refusal the user did
                    // not expect is exactly what they will be trying to diagnose. Except a
                    // browser linked to another vault: expected, and retried every 20 s.
                    if e == NOT_LINKED {
                        log::debug!("socket connection refused: {e}");
                    } else {
                        log::warn!("socket connection refused: {e}");
                    }
                }
                // Not left to the drop: on Windows that waits behind every other pipe whose
                // browser has not read its last answer.
                ipc::shutdown(&stream);
            });
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;
    use vault_crypto::handshake;

    /// Drives the extension's half over a real socket. The shipped one runs this same
    /// handshake in WASM through the proxy, so the protocol exercised here is the real one.
    struct Client {
        stream: ipc::Stream,
    }

    impl Client {
        fn connect(root: &Path) -> Self {
            Self {
                stream: ipc::connect(root).expect("connect"),
            }
        }

        /// No flush: on a Windows pipe it waits until the app has read the frame, and a test
        /// that answers for the desktop only after sending would wait forever. Nor at drop:
        /// interprocess would hand the pipe to a background flush that one unread frame stalls,
        /// keeping every pipe queued behind it open.
        fn send(&mut self, value: serde_json::Value) {
            self.try_send(value).unwrap();
        }

        /// `send`, for a connection the app may already have closed.
        fn try_send(&mut self, value: serde_json::Value) -> std::io::Result<()> {
            let body = serde_json::to_vec(&value).unwrap();
            let sent = self
                .stream
                .write_all(&(body.len() as u32).to_le_bytes())
                .and_then(|_| self.stream.write_all(&body));
            #[cfg(windows)]
            self.stream.assume_flushed();
            sent
        }

        fn recv(&mut self) -> serde_json::Value {
            let mut len = [0u8; 4];
            self.stream.read_exact(&mut len).unwrap();
            let mut body = vec![0u8; u32::from_le_bytes(len) as usize];
            self.stream.read_exact(&mut body).unwrap();
            serde_json::from_slice(&body).unwrap()
        }
    }

    pub(super) fn started() -> TempDir {
        let dir = tempfile::tempdir().expect("temp dir");
        listen(dir.path()).expect("listen");
        dir
    }

    /// A browser that has linked, as its keypair: allowlisted and bound to any armed invite,
    /// the two steps `confirm_link` ends with once both screens have confirmed.
    /// A browser both screens confirmed, before it has the vault.
    fn pending_client(dir: &TempDir) -> (String, String) {
        // The app's identity exists before any link: accept_link sets it up for the handshake.
        pairing::public_key(dir.path()).unwrap();
        let kp = handshake::handshake_generate_keypair().unwrap();
        pairing::finish_link(dir.path(), &kp.public_key, "Chrome on Mac").unwrap();
        bind_invite(&kp.public_key);
        (kp.private_key, kp.public_key)
    }

    /// A browser whose pairing is complete.
    fn linked_client(dir: &TempDir) -> (String, String) {
        let keys = pending_client(dir);
        assert!(pairing::complete_link(dir.path(), &keys.1).unwrap());
        keys
    }

    #[test]
    fn a_linked_browser_reconnects_over_the_socket() {
        // The everyday path, and the one that runs every time a browser starts. Linking is the
        // rare event; this is the one that has to keep working.
        let _g = pairing::test_lock();
        let dir = started();
        let (client_priv, client_pub) = linked_client(&dir);

        // No dialog open: KK authenticates from the allowlist alone.
        let app_pub = pairing::public_key(dir.path()).unwrap();
        let start = handshake::handshake_start_initiator(client_priv, app_pub, None).unwrap();

        let mut client = Client::connect(dir.path());
        client.send(serde_json::json!({
            "kind": "hello", "v": 1, "publicKey": client_pub
        }));
        client.send(serde_json::json!({ "message": start.message }));

        let reply = client.recv();
        assert_eq!(reply["ok"], true, "reconnect refused: {reply}");
        assert_eq!(reply["done"], true, "KK should finish in one round trip");
        handshake::handshake_close(start.session_id);
    }

    /// Pair, then drive one sealed request over the session the handshake established.
    fn ask(dir: &TempDir, request: serde_json::Value) -> serde_json::Value {
        let (client_priv, client_pub) = linked_client(dir);

        let app_pub = pairing::public_key(dir.path()).unwrap();
        let start = handshake::handshake_start_initiator(client_priv, app_pub, None).unwrap();
        let mut client = Client::connect(dir.path());
        client.send(serde_json::json!({
            "kind": "hello", "v": 1, "publicKey": client_pub
        }));
        client.send(serde_json::json!({ "message": start.message }));
        let reply = client.recv();
        assert_eq!(reply["done"], true, "handshake did not complete");
        // KK is two messages: the responder's reply has to be fed back or this side stays
        // mid-handshake and cannot encrypt, which is invisible until something tries to.
        handshake::handshake_read(
            start.session_id,
            reply["message"].as_str().expect("msg2").to_string(),
        )
        .unwrap();

        let sealed = handshake::handshake_encrypt(start.session_id, request.to_string()).unwrap();
        client.send(serde_json::json!({ "sealed": sealed }));
        let reply = client.recv();
        let plain = handshake::handshake_decrypt(
            start.session_id,
            reply["sealed"].as_str().expect("sealed reply").to_string(),
        )
        .unwrap();
        handshake::handshake_close(start.session_id);
        serde_json::from_str(&plain).unwrap()
    }

    /// A paired client holding its session open, so both directions can be driven on one link.
    /// `ask` tears its connection down after a single request; sync needs one that stays up.
    pub(super) struct Linked {
        client: Client,
        pub(super) session_id: u32,
        pub(super) public_key: String,
    }

    impl Linked {
        pub(super) fn open(dir: &TempDir) -> Self {
            Self::connect(dir, linked_client(dir))
        }

        fn connect(dir: &TempDir, (client_priv, client_pub): (String, String)) -> Self {
            let app_pub = pairing::public_key(dir.path()).unwrap();
            let start = handshake::handshake_start_initiator(client_priv, app_pub, None).unwrap();
            let mut client = Client::connect(dir.path());
            client.send(serde_json::json!({
                "kind": "hello", "v": 1, "publicKey": client_pub
            }));
            client.send(serde_json::json!({ "message": start.message }));
            let reply = client.recv();
            assert_eq!(reply["done"], true, "handshake did not complete");
            handshake::handshake_read(
                start.session_id,
                reply["message"].as_str().expect("msg2").to_string(),
            )
            .unwrap();
            Self {
                client,
                session_id: start.session_id,
                public_key: client_pub,
            }
        }

        pub(super) fn send(&mut self, body: serde_json::Value) {
            let sealed = handshake::handshake_encrypt(self.session_id, body.to_string()).unwrap();
            self.client.send(serde_json::json!({ "sealed": sealed }));
        }

        pub(super) fn recv(&mut self) -> serde_json::Value {
            let reply = self.client.recv();
            let plain = handshake::handshake_decrypt(
                self.session_id,
                reply["sealed"].as_str().expect("sealed").to_string(),
            )
            .unwrap();
            serde_json::from_str(&plain).unwrap()
        }

        /// Wait for this link to appear in (or leave) the registry. Registration happens on the
        /// connection's own thread, so it is not ordered against the test's next statement.
        fn await_registered(&self, want: bool) {
            for _ in 0..200 {
                let listed = link_sync_peers()
                    .iter()
                    .any(|p| p.peer_id == self.public_key);
                if listed == want {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            panic!("peer registered={} never happened", want);
        }

        fn connected(&self) -> bool {
            outboxes().lock().unwrap().contains_key(&self.public_key)
        }

        fn await_connected(&self, want: bool) {
            for _ in 0..200 {
                if self.connected() == want {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            panic!("connected={} never happened", want);
        }
    }

    fn invite_armed() -> bool {
        armed().lock().map(|s| s.is_some()).unwrap_or(false)
    }

    /// State the lock state this test needs. The vault is process-global, so a test that leaves
    /// it unlocked would otherwise decide whether the next one passes.
    fn unlocked() {
        open_vaults::testing::open(ACTIVE);
    }

    /// The active vault of an app with no registry yet, as most of these are.
    const ACTIVE: &str = crate::storage::ops::DEFAULT_VAULT_ID;

    #[test]
    fn a_locked_vault_hands_out_no_invite_even_when_one_is_armed() {
        // Consistent with every other answer, and not merely defensive: enrollment sends the vault
        // itself, which needs the VEK, so an invite claimed while locked could not be completed.
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        link_arm_sync_invite("the-invite".into(), 60_000).unwrap();
        let mut link = Linked::open(&dir);
        open_vaults::close_all();

        link.send(serde_json::json!({ "op": "syncInvite" }));
        assert_eq!(link.recv()["ok"], false);

        // And it was not spent by the refusal: unlocking and asking again works, so a lock that
        // happened to land mid-pairing costs the user a retry rather than a fresh code.
        unlocked();
        link.send(serde_json::json!({ "op": "syncInvite" }));
        assert_eq!(link.recv()["invite"], "the-invite");

        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn a_browser_gets_the_sync_invite_only_while_one_is_armed() {
        // The whole point of arming: an established link authenticates a browser, and
        // authentication is not consent to hand over the vault. Pairing happened whenever it
        // happened; the invite exists only while the user is looking at a code.
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        link_clear_sync_invite();
        let mut link = Linked::open(&dir);

        link.send(serde_json::json!({ "op": "syncInvite" }));
        assert_eq!(link.recv()["ok"], false, "answered with no invite armed");

        link_arm_sync_invite("the-invite".into(), 60_000).unwrap();
        // As if this browser had just paired in the dialog that armed it.
        bind_invite(&link.public_key);
        link.send(serde_json::json!({ "op": "syncInvite" }));
        let answer = link.recv();
        assert_eq!(answer["ok"], true, "refused an armed invite: {answer}");
        assert_eq!(answer["invite"], "the-invite");

        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn an_invite_is_single_use() {
        // Two browsers can race for one code. The second must get nothing, or a code the user
        // showed once would enrol every caller that saw it.
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        link_arm_sync_invite("the-invite".into(), 60_000).unwrap();
        let mut link = Linked::open(&dir);

        link.send(serde_json::json!({ "op": "syncInvite" }));
        assert_eq!(link.recv()["ok"], true);
        link.send(serde_json::json!({ "op": "syncInvite" }));
        assert_eq!(link.recv()["ok"], false, "the invite was claimable twice");

        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn an_expired_invite_is_not_claimable() {
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        link_arm_sync_invite("the-invite".into(), 0).unwrap();
        let mut link = Linked::open(&dir);

        link.send(serde_json::json!({ "op": "syncInvite" }));
        assert_eq!(link.recv()["ok"], false);

        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn arming_again_supersedes_the_previous_invite() {
        // An abandoned invite must not stay claimable behind the current one.
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        link_arm_sync_invite("stale".into(), 60_000).unwrap();
        link_arm_sync_invite("current".into(), 60_000).unwrap();
        let mut link = Linked::open(&dir);

        link.send(serde_json::json!({ "op": "syncInvite" }));
        assert_eq!(link.recv()["invite"], "current");
        link.send(serde_json::json!({ "op": "syncInvite" }));
        assert_eq!(link.recv()["ok"], false, "the stale invite was still there");

        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn dismissing_the_dialog_disarms() {
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        link_arm_sync_invite("the-invite".into(), 60_000).unwrap();
        link_clear_sync_invite();
        let mut link = Linked::open(&dir);

        link.send(serde_json::json!({ "op": "syncInvite" }));
        assert_eq!(link.recv()["ok"], false);

        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn the_app_can_push_a_sync_frame_to_a_connected_browser() {
        // Sync is a conversation, not request/response: the app has to be able to speak first,
        // which the original strict answer-per-request loop could not do.
        let _g = pairing::test_lock();
        let dir = started();
        let mut link = Linked::open(&dir);
        link.await_registered(true);

        link_sync_send(link.public_key.clone(), "hello-from-app".into(), None).expect("push");

        assert_eq!(link.recv()["sync"], "hello-from-app");
        handshake::handshake_close(link.session_id);
    }

    /// The webview's record of the vaults on this device and the one it has open.
    fn vaults(dir: &TempDir, open: &str) {
        crate::storage::ops::set_meta(
            dir.path(),
            "vault.registry".into(),
            serde_json::json!({ "vaults": [
                { "id": "vault-a", "label": "", "createdAt": 1 },
                { "id": "vault-b", "label": "", "createdAt": 1 },
            ] }),
        )
        .unwrap();
        // Without the recheck that comes with it in the app, so a test can ask in between.
        pairing::show_vault(Some(open));
    }

    #[test]
    fn a_browser_linked_to_another_vault_gets_no_answers() {
        // Linked while vault A was open, connected, and then the app opened vault B. A request
        // must not be answered out of B, the vault this browser was never linked to.
        let _g = pairing::test_lock();
        let dir = started();
        vaults(&dir, "vault-a");
        let mut link = Linked::open(&dir);
        link.await_registered(true);
        github_indexed();

        vaults(&dir, "vault-b");
        link.send(serde_json::json!({ "op": "query", "hostname": "github.com" }));
        let answer = link.recv();

        assert_eq!(answer["ok"], false, "{answer}");
        assert!(!answer.to_string().contains("octocat"), "{answer}");
        link.await_registered(false);
        open_vaults::close_all();
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn a_browser_is_answered_from_the_vault_on_screen_and_no_other_open_one() {
        let _g = pairing::test_lock();
        let dir = started();
        vaults(&dir, "vault-a");
        let mut link = Linked::open(&dir);
        link.await_registered(true);
        link_set_sync_identity("device-pub".into());

        // The one it is linked with is locked, and another is open behind it.
        github_in("vault-b");
        for op in [
            serde_json::json!({ "op": "query", "hostname": "github.com" }),
            serde_json::json!({ "op": "syncIdentity" }),
        ] {
            link.send(op);
            assert_eq!(link.recv()["error"], "locked");
        }

        open_vaults::testing::open("vault-a");
        link.send(serde_json::json!({ "op": "query", "hostname": "github.com" }));
        assert_eq!(link.recv()["matches"], serde_json::json!([]));
        open_vaults::close_all();
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn a_panel_fill_from_a_vault_the_browser_is_not_linked_with_is_refused() {
        let _g = pairing::test_lock();
        let dir = started();
        vaults(&dir, "vault-a");
        let mut link = Linked::open(&dir);
        link.await_registered(true);
        link.send(serde_json::json!({ "op": "activeTab", "hostname": "github.com" }));
        await_reported(Some((&link.public_key, "github.com")));
        github_in("vault-a");
        github_in("vault-b");
        let fill = |vault: &str| spotlight_request_fill(vault.into(), "gh".into(), None);

        assert_eq!(
            fill("vault-b"),
            Err("that browser is not linked to the entry's vault".to_string())
        );
        assert_eq!(next_after_marker(&mut link, "marker")["sync"], "marker");

        // Linked with both, it takes either's: the app still shows A.
        vaults(&dir, "vault-b");
        pairing::finish_link(dir.path(), &link.public_key, "Chrome on Mac").unwrap();
        assert!(pairing::complete_link(dir.path(), &link.public_key).unwrap());
        vaults(&dir, "vault-a");
        fill("vault-b").expect("fill");
        assert_eq!(link.recv()["fill"]["password"], "hunter2");

        open_vaults::close(Some("vault-b"), false);
        assert_eq!(fill("vault-b"), Err("locked".to_string()));
        open_vaults::close_all();
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn nothing_is_pushed_to_a_browser_linked_to_another_vault() {
        let _g = pairing::test_lock();
        let dir = started();
        vaults(&dir, "vault-a");
        let link = Linked::open(&dir);
        link.await_registered(true);

        vaults(&dir, "vault-b");
        assert!(link_sync_send(link.public_key.clone(), "frame".into(), None).is_err());
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn opening_another_vault_closes_the_browsers_it_is_not_linked_to() {
        let _g = pairing::test_lock();
        let dir = started();
        vaults(&dir, "vault-a");
        let link = Linked::open(&dir);
        link.await_registered(true);

        vaults(&dir, "vault-b");
        recheck_browsers();

        link.await_connected(false);
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn a_browser_of_a_vault_open_behind_takes_a_panel_fill_and_nothing_else() {
        let _g = pairing::test_lock();
        let dir = started();
        vaults(&dir, "vault-a");
        github_in("vault-a");
        github_in("vault-b");
        link_set_sync_identity("device-pub".into());
        let mut link = Linked::open(&dir);
        link.await_registered(true);
        link.send(serde_json::json!({ "op": "caps", "caps": ["files"] }));
        assert_eq!(link.recv()["ok"], true);

        // Another vault is shown. The connection stays, but sync and files no longer see it.
        vaults(&dir, "vault-b");
        recheck_browsers();
        link.await_registered(false);
        assert!(link.connected());
        assert!(!link_blob_peers()
            .iter()
            .any(|p| p.peer_id == link.public_key));
        assert!(link_sync_send(link.public_key.clone(), "frame".into(), None).is_err());
        assert!(link_blob_send(link.public_key.clone(), 1, "frame".into()).is_err());

        // It can ask for nothing of either vault's.
        for op in [
            serde_json::json!({ "op": "query", "hostname": "github.com" }),
            serde_json::json!({ "op": "syncIdentity" }),
            serde_json::json!({ "op": "vaultSummary" }),
            serde_json::json!({ "op": "syncInvite" }),
            serde_json::json!({ "op": "linkComplete" }),
        ] {
            link.send(op.clone());
            let answer = link.recv();
            assert_eq!(answer["error"], "locked", "{op}: {answer}");
        }
        link.send(serde_json::json!({ "op": "syncRestart" }));
        assert_eq!(link.recv()["ok"], true);

        // What it says about its page is heard, and a login of its own vault goes to it.
        link.send(serde_json::json!({ "op": "activeTab", "hostname": "github.com" }));
        await_reported(Some((&link.public_key, "github.com")));
        assert_eq!(spotlight_active_tab().as_deref(), Some("github.com"));
        assert!(spotlight_request_fill("vault-b".into(), "gh".into(), None).is_err());
        spotlight_request_fill("vault-a".into(), "gh".into(), None).expect("fill");
        assert_eq!(link.recv()["fill"]["password"], "hunter2");

        // Shown again, it is a sync and file peer on the same connection.
        vaults(&dir, "vault-a");
        recheck_browsers();
        link.await_registered(true);
        assert!(link_blob_peers()
            .iter()
            .any(|p| p.peer_id == link.public_key));
        open_vaults::close_all();
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn a_browser_connects_to_a_vault_open_behind_and_goes_when_that_vault_closes() {
        let _g = pairing::test_lock();
        let dir = started();
        vaults(&dir, "vault-a");
        let keys = linked_client(&dir);
        vaults(&dir, "vault-b");
        open_vaults::testing::open("vault-a");
        open_vaults::testing::open("vault-b");

        // Connected first: until then it isn't a sync peer either way.
        let link = Linked::connect(&dir, keys);
        link.await_connected(true);
        link.await_registered(false);

        // By its own timer, or with every vault: either way its browser has nothing left here.
        open_vaults::close(Some("vault-a"), true);
        link.await_connected(false);
        open_vaults::close_all();
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn no_file_frame_reaches_a_browser_until_it_says_it_speaks_files() {
        // An extension that predates files reads any frame that is not sync or fill as the
        // answer to its pending request, so one sent to it would put the link out of step.
        let _g = pairing::test_lock();
        let dir = started();
        let mut link = Linked::open(&dir);
        link.await_registered(true);
        let peer = link.public_key.clone();

        assert!(link_blob_poke(peer.clone()).is_err());
        assert!(link_blob_send(peer.clone(), 7, "frame".into()).is_err());
        assert!(!link_blob_peers().iter().any(|p| p.peer_id == peer));

        link.send(serde_json::json!({ "op": "caps", "caps": ["files"] }));
        let answer = link.recv();
        assert_eq!(answer["ok"], true, "{answer}");
        assert_eq!(answer["caps"], serde_json::json!(["files"]));
        assert!(link_blob_peers().iter().any(|p| p.peer_id == peer));

        link_blob_send(peer.clone(), 7, "frame".into()).expect("send");
        let pushed = link.recv();
        assert_eq!(pushed["blob"], "frame");
        assert_eq!(pushed["stream"], 7);
        link_blob_poke(peer).expect("poke");
        assert_eq!(link.recv()["blobPoke"], true);
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn caps_are_answered_while_locked_and_record_nothing_unknown() {
        // A browser reconnecting to a locked app still has to learn what it speaks. Naming no
        // capability this app has records nothing, so no file frame follows.
        let _g = pairing::test_lock();
        let dir = started();
        open_vaults::close_all();
        let mut link = Linked::open(&dir);
        link.await_registered(true);

        link.send(serde_json::json!({ "op": "caps", "caps": ["teleport"] }));
        let answer = link.recv();
        assert_eq!(answer["ok"], true, "{answer}");
        assert!(link_blob_send(link.public_key.clone(), 1, "frame".into()).is_err());
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn only_a_fresh_proof_on_the_other_vaults_pipe_can_extend_a_selection() {
        let _g = pairing::test_lock();
        let dir = started();
        let root = dir.path();
        let anchor = crate::storage::ops::DEFAULT_VAULT_ID;
        for id in [anchor, "family", "shop"] {
            open_vaults::testing::open(id);
        }
        let mut link = Linked::open(&dir);
        link.await_registered(true);
        pairing::show_vault(Some("family"));
        let mut family = Linked::open(&dir);
        family.await_registered(true);
        pairing::show_vault(Some("shop"));
        let shop = Linked::open(&dir);
        shop.await_registered(true);
        pairing::show_vault(Some(anchor));
        crate::local_unlock::simulate_members(
            root,
            &[anchor, "family", "shop"],
            &[&link.public_key, &family.public_key, &shop.public_key],
        );
        link.send(serde_json::json!({"op":"caps", "caps":["localPick","vaultScope","localPickOpen","desktopEntries"]}));
        let answer = link.recv();
        assert!(answer.get("entrySession").is_none());
        let id = outboxes().lock().unwrap()[&link.public_key].link;
        let selection = "01234567-89ab-cdef-0123-456789abcdef";
        let join = serde_json::json!({"op":"joinSelection","primary":link.public_key,"selection":selection});
        let select = |nonce: &str| {
            selection_scope(root, &link.public_key, id, Some(nonce.into()), false).unwrap()
        };
        family.send(join.clone());
        assert_eq!(family.recv()["ok"], true);
        assert_eq!(select("another request").ids(), [anchor]);
        family.send(join);
        assert_eq!(family.recv()["ok"], true);
        let scope = select(selection);
        assert_eq!(scope.ids(), [anchor, "family"]);
        assert!(crate::local_unlock::permits_fill(root, &scope, "family"));
        assert!(!crate::local_unlock::permits_fill(root, &scope, "shop"));
        assert_eq!(select(selection).ids(), [anchor]);
        assert!(pairing::forget_peer_in(root, &family.public_key, "family").unwrap());
        assert!(!crate::local_unlock::permits_fill(root, &scope, "family"));
        crate::local_unlock::local_reset().unwrap();
        for connection in [link, family, shop] {
            handshake::handshake_close(connection.session_id);
        }
    }

    #[test]
    fn unlock_only_is_scoped_to_the_live_link_and_never_grants_a_fill() {
        let _g = pairing::test_lock();
        let dir = started();
        let mut link = Linked::open(&dir);
        let mut other = Linked::open(&dir);
        let anchor = crate::storage::ops::DEFAULT_VAULT_ID;
        crate::local_unlock::simulate_unlock(dir.path(), anchor, &link.public_key);
        open_vaults::close(Some(anchor), false);
        let check =
            serde_json::json!({"op":"caps", "caps":["localPick","localPickOpen","localUnlock"]});
        other.send(check.clone());
        assert_eq!(other.recv()["caps"], serde_json::json!(["files"]));
        other.send(serde_json::json!({"op":"unlockGroup"}));
        assert_eq!(other.recv()["error"], "unavailable");
        let registry = |extra| {
            crate::storage::ops::set_meta(
                dir.path(),
                "vault.registry".into(),
                serde_json::json!({"vaults":[{"id":anchor},{"id":"family"},{"id":"work","hidden":extra}]}),
            ).unwrap();
        };
        registry(serde_json::Value::Null);
        pairing::show_vault(None);
        assert_eq!(
            pairing::reach(dir.path(), &link.public_key),
            Some(Reach::Group)
        );
        assert_eq!(pairing::reach(dir.path(), &other.public_key), None);
        assert!(!pairing::takes_fills(dir.path(), &link.public_key));
        recheck_browsers();
        link.send(serde_json::json!({"op":"vaultSummary"}));
        assert_eq!(link.recv()["error"], "locked");
        link.send(serde_json::json!({"op":"query","hostname":"example.com"}));
        assert_eq!(link.recv()["error"], "locked");
        assert!(link_sync_send(link.public_key.clone(), "blocked".into(), None).is_err());
        link.send(check.clone());
        assert_eq!(
            link.recv()["caps"],
            serde_json::json!(["files", "localPick", "localUnlock"])
        );
        registry(serde_json::json!({"into":anchor}));
        link.send(check);
        assert_eq!(
            link.recv()["caps"],
            serde_json::json!(["files", "localPick", "localUnlock"])
        );
        let id = outboxes().lock().unwrap()[&link.public_key].link;
        let pending = |connection, started| {
            *PICK.lock().unwrap() = Some(Pick {
                scope: crate::local_unlock::scope(
                    dir.path(),
                    connection,
                    &link.public_key,
                    &[],
                    false,
                )
                .unwrap(),
                edit: false,
                confirm: false,
                peer: link.public_key.clone(),
                link: connection,
                host: None,
                token: "unlock-1".into(),
                require_open: false,
                started,
            });
        };
        pending(id, Instant::now());
        record_page(&link.public_key, id, "example.com".into());
        assert!(active_pick("unlock-1").is_none());
        PICK.lock().unwrap().as_mut().unwrap().host = Some("example.com".into());
        assert!(unlock_scope(dir.path(), "unlock-1", false).is_some());
        assert!(active_pick("unlock-1").is_none());
        record_page(&link.public_key, id, "different.example.com".into());
        assert!(unlock_scope(dir.path(), "unlock-1", false).is_none());
        pending(id, Instant::now());
        assert!(!unlock_scope(dir.path(), "wrong", true).is_some());
        assert!(unlock_scope(dir.path(), "unlock-1", true).is_some());
        assert!(!unlock_scope(dir.path(), "unlock-1", true).is_some());
        pending(0, Instant::now());
        assert!(!unlock_scope(dir.path(), "unlock-1", true).is_some());
        pending(id, Instant::now() - Duration::from_secs(61));
        assert!(!unlock_scope(dir.path(), "unlock-1", true).is_some());
        pending(id, Instant::now());
        crate::local_unlock::local_cancel();
        assert!(!unlock_scope(dir.path(), "unlock-1", true).is_some());
        pending(id, Instant::now());
        assert!(pairing::forget_peer_in(dir.path(), &link.public_key, anchor).unwrap());
        assert!(!unlock_scope(dir.path(), "unlock-1", true).is_some());
        end_pick();
        crate::local_unlock::local_reset().unwrap();
        handshake::handshake_close(link.session_id);
        handshake::handshake_close(other.session_id);
    }

    #[test]
    fn only_the_approved_browser_can_follow_an_open_group() {
        let _g = pairing::test_lock();
        let dir = started();
        let mut link = Linked::open(&dir);
        let mut other = Linked::open(&dir);
        let anchor = crate::storage::ops::DEFAULT_VAULT_ID;
        crate::local_unlock::simulate_unlock(dir.path(), anchor, &link.public_key);
        let check = serde_json::json!({ "op": "caps", "caps": ["localPick", "localPickOpen"] });

        link.send(serde_json::json!({ "op": "caps", "caps": ["localPick"] }));
        assert_eq!(
            link.recv()["caps"],
            serde_json::json!(["files", "localPick"])
        );
        other.send(check.clone());
        assert_eq!(other.recv()["caps"], serde_json::json!(["files"]));
        let stale = answer_caps(
            &link.public_key,
            0,
            &[CAP_PICK.into(), CAP_PICK_OPEN.into()],
        );
        assert_eq!(stale.caps.unwrap(), [CAP_FILES]);
        pairing::show_vault(Some("family"));
        link.send(check.clone());
        assert_eq!(
            link.recv()["caps"],
            serde_json::json!(["files", "localPick", "localPickOpen"])
        );

        // A click can arrive after the browser last checked, even on the same connection.
        pairing::show_vault(Some(anchor));
        open_vaults::close(Some(anchor), false);
        link.send(serde_json::json!({
            "op": "pickLogin", "hostname": "example.com",
            "token": "01234567-89ab-cdef-0123-456789abcdef", "requireOpen": true
        }));
        assert_eq!(link.recv()["error"], "locked");
        link.send(check.clone());
        assert_eq!(
            link.recv()["caps"],
            serde_json::json!(["files", "localPick"])
        );
        crate::local_unlock::local_flag(false);
        link.send(check);
        assert_eq!(link.recv()["caps"], serde_json::json!(["files"]));
        crate::local_unlock::local_reset().unwrap();
        handshake::handshake_close(link.session_id);
        handshake::handshake_close(other.session_id);
    }

    #[test]
    fn a_sync_restart_is_answered_even_while_locked() {
        // The browser asks when its sync starts on a link that was up before it: the offer this
        // app made at connect went unheard. Answered, so the browser keeps the link rather than
        // reconnecting, which a browser that cannot open its own pipe yet has no way to do.
        let _g = pairing::test_lock();
        let dir = started();
        open_vaults::close_all();
        let mut link = Linked::open(&dir);
        link.await_registered(true);

        link.send(serde_json::json!({ "op": "syncRestart" }));
        let answer = link.recv();
        assert_eq!(answer["ok"], true, "{answer}");
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn link_complete_is_answered_while_locked() {
        // Listing needs no vault key. In the app a lock also closes Settings, whose dialog going
        // abandons a pending link (the copy needs the vault unlocked anyway); this is the socket.
        let _g = pairing::test_lock();
        let dir = started();
        let mut link = Linked::connect(&dir, pending_client(&dir));
        link.await_registered(true);
        open_vaults::close_all();
        assert!(pairing::paired_peers(dir.path()).unwrap().is_empty());

        link.send(serde_json::json!({ "op": "linkComplete" }));
        let answer = link.recv();
        assert_eq!(answer["ok"], true, "{answer}");
        assert_eq!(pairing::paired_peers(dir.path()).unwrap().len(), 1);
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn a_link_that_is_not_pending_cannot_be_completed() {
        let _g = pairing::test_lock();
        let dir = started();
        let mut link = Linked::open(&dir);
        link.await_registered(true);

        link.send(serde_json::json!({ "op": "linkComplete" }));
        let answer = link.recv();
        assert_eq!(answer["ok"], false, "{answer}");
        assert_eq!(answer["error"], "no link to complete");
        handshake::handshake_close(link.session_id);
    }

    #[cfg(unix)]
    #[test]
    fn a_removed_browser_is_closed_and_told_it_is_unlinked_under_the_session() {
        // Told apart from another vault being open, so the browser can drop its link, and only
        // once the handshake has proved this is the app it paired with.
        let _g = pairing::test_lock();
        let dir = started();
        let (client_priv, client_pub) = linked_client(&dir);
        let link = Linked::connect(&dir, (client_priv.clone(), client_pub.clone()));
        link.await_registered(true);

        assert!(pairing::forget_peer(dir.path(), &client_pub).unwrap());
        recheck_browsers();
        link.await_registered(false);
        handshake::handshake_close(link.session_id);

        let mut again = Linked::connect(&dir, (client_priv, client_pub));
        let told = again.recv();
        assert_eq!(told["ok"], false, "{told}");
        assert_eq!(told["error"], pairing::UNLINKED);
        handshake::handshake_close(again.session_id);
    }

    #[test]
    fn a_connection_that_never_says_hello_is_closed() {
        let _g = pairing::test_lock();
        let dir = started();
        let mut client = Client::connect(dir.path());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut byte = [0u8; 1];
            let _ = tx.send(client.stream.read(&mut byte).map_err(|e| e.kind()));
        });
        let read = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("still open");
        assert!(!matches!(read, Ok(n) if n > 0), "{read:?}");
    }

    #[test]
    fn a_hello_for_a_key_it_does_not_hold_learns_nothing() {
        // The refusal is sealed, so naming someone else's key gets the bare refusal any failed
        // handshake gets: nothing says whether that key is linked anywhere here.
        let _g = pairing::test_lock();
        let dir = started();
        let (_, linked_pub) = linked_client(&dir);
        pairing::forget_peer(dir.path(), &linked_pub).unwrap();
        let impostor = handshake::handshake_generate_keypair().unwrap();
        let app_pub = pairing::public_key(dir.path()).unwrap();
        let start =
            handshake::handshake_start_initiator(impostor.private_key, app_pub, None).unwrap();

        let mut client = Client::connect(dir.path());
        client.send(serde_json::json!({ "kind": "hello", "v": 1, "publicKey": linked_pub }));
        client.send(serde_json::json!({ "message": start.message }));
        let reply = client.recv();
        assert_eq!(reply["ok"], false, "{reply}");
        assert_eq!(reply["error"], "refused");
        handshake::handshake_close(start.session_id);
    }

    #[test]
    fn sync_and_file_frames_from_the_browser_are_relayed_rather_than_answered() {
        // They go to the webview, so there is nothing to reply with. Answering anyway would put a
        // frame on the wire that the browser would mis-read as the response to its next request.
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        index_store::set(ACTIVE, vec![]);
        let mut link = Linked::open(&dir);
        link.await_registered(true);

        link.send(serde_json::json!({ "op": "sync", "frame": "from-browser" }));
        link.send(serde_json::json!({ "op": "blob", "stream": 3, "frame": "from-browser" }));
        // The next request's answer is the proof: if either frame had produced one, this would
        // read that instead and the link would be one frame out of step from here on.
        link.send(serde_json::json!({ "op": "query", "hostname": "example.com" }));

        let answer = link.recv();
        assert_eq!(answer["ok"], true);
        assert!(answer["matches"].is_array(), "got {answer}");
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn pushing_to_a_browser_that_is_not_connected_fails_rather_than_hanging() {
        let _g = pairing::test_lock();
        let _dir = started();
        assert!(link_sync_send("not-a-peer".into(), "frame".into(), None).is_err());
    }

    #[test]
    fn a_browser_that_goes_away_stops_being_a_peer() {
        // Otherwise the webview keeps broadcasting into a queue nobody drains, and the device
        // list shows a browser that closed.
        let _g = pairing::test_lock();
        let dir = started();
        let link = Linked::open(&dir);
        link.await_registered(true);
        let public_key = link.public_key.clone();
        let session_id = link.session_id;

        drop(link); // closes the socket, as a browser shutting down does

        for _ in 0..200 {
            if !link_sync_peers().iter().any(|p| p.peer_id == public_key) {
                handshake::handshake_close(session_id);
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("peer stayed registered after disconnect");
    }

    #[test]
    fn a_query_over_the_link_returns_metadata_and_no_secret() {
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        index_store::set(
            ACTIVE,
            vec![index_store::IndexEntry {
                id: "a".into(),
                kind: "login".into(),
                name: "GitHub".into(),
                hostnames: vec!["github.com".into()],
                username: "octocat".into(),
                password: "hunter2".into(),
                totp: None,
                subdomain_match: None,
                ..Default::default()
            }],
        );

        let answer = ask(
            &dir,
            serde_json::json!({ "op": "query", "hostname": "github.com" }),
        );

        assert_eq!(answer["ok"], true, "{answer}");
        assert_eq!(answer["matches"][0]["secondary"], "octocat");
        // The point of splitting query from fetch. Asserted on the wire, not on the type.
        assert!(
            !answer.to_string().contains("hunter2"),
            "a query put a password on the wire: {answer}"
        );
        open_vaults::close_all();
    }

    #[test]
    fn a_query_over_the_link_is_not_activity() {
        let _g = pairing::test_lock();
        let dir = tempfile::tempdir().unwrap();
        let (_, browser) = linked_client(&dir);
        unlocked();
        autolock::opened(Some(ACTIVE));
        index_store::set(
            ACTIVE,
            vec![index_store::IndexEntry {
                id: "a".into(),
                kind: "login".into(),
                name: "GitHub".into(),
                hostnames: vec!["github.com".into()],
                username: "octocat".into(),
                password: "hunter2".into(),
                totp: None,
                subdomain_match: None,
                ..Default::default()
            }],
        );

        std::thread::sleep(std::time::Duration::from_millis(2));
        let before = crate::autolock::now_ms();
        let answer = answer_for(
            Request::Query {
                hostname: "github.com".into(),
            },
            &browser,
            dir.path(),
        );
        assert!(answer.matches.is_some());
        // A page can ask on its own, so a query is not the user doing anything.
        assert!(autolock::last_used(ACTIVE).unwrap() < before);
        open_vaults::close_all();
    }

    #[test]
    fn an_answer_comes_from_a_vault_the_browser_is_linked_to_whatever_was_checked_before() {
        // The app can put another open vault on screen between read_loop's check and the answer.
        let _g = pairing::test_lock();
        let dir = tempfile::tempdir().unwrap();
        open_vaults::close_all();
        vaults(&dir, "vault-a");
        let (_, browser) = linked_client(&dir);
        for vault in ["vault-a", "vault-b"] {
            open_vaults::testing::open(vault);
            index_store::set(
                vault,
                vec![index_store::IndexEntry {
                    id: "a".into(),
                    kind: "login".into(),
                    hostnames: vec!["github.com".into()],
                    username: vault.into(),
                    ..Default::default()
                }],
            );
        }
        let requests = || {
            [
                serde_json::json!({ "op": "query", "hostname": "github.com" }),
                serde_json::json!({ "op": "syncIdentity" }),
                serde_json::json!({ "op": "vaultSummary" }),
                serde_json::json!({ "op": "syncInvite" }),
            ]
            .map(|r| serde_json::from_value::<Request>(r).unwrap())
        };

        let [query, ..] = requests();
        let own = serde_json::to_string(&answer_for(query, &browser, dir.path())).unwrap();
        assert!(own.contains("\"vault-a\""), "{own}");

        vaults(&dir, "vault-b");
        for request in requests() {
            let answer = answer_for(request, &browser, dir.path());
            assert_eq!(answer.error.as_deref(), Some("locked"));
            assert!(answer.matches.is_none());
        }
        // Being linked to one, with its pairing not complete, is for that one's sync alone.
        let (_, joining) = pending_client(&dir);
        let [query, ..] = requests();
        let answer = answer_for(query, &joining, dir.path());
        assert_eq!(answer.error.as_deref(), Some(PAIRING_PENDING));
        vaults(&dir, "vault-a");
        let [query, ..] = requests();
        let answer = answer_for(query, &joining, dir.path());
        assert_eq!(answer.error.as_deref(), Some("locked"));

        pairing::drop_pending();
        open_vaults::close_all();
    }

    #[test]
    fn a_locked_vault_answers_nothing_at_all() {
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        index_store::set(
            ACTIVE,
            vec![index_store::IndexEntry {
                id: "a".into(),
                kind: "login".into(),
                name: "GitHub".into(),
                hostnames: vec!["github.com".into()],
                username: "octocat".into(),
                password: "hunter2".into(),
                totp: None,
                subdomain_match: None,
                ..Default::default()
            }],
        );
        // Only the key, so the answer rests on the lock and not on an index that is gone too.
        vault_crypto::lock();

        let answer = ask(
            &dir,
            serde_json::json!({ "op": "query", "hostname": "github.com" }),
        );

        // Not even the metadata: which sites you hold accounts for is worth protecting, and
        // this gate is the biggest single bound on what a stolen pairing key is worth.
        assert_eq!(answer["ok"], false);
        assert_eq!(answer["error"], "locked");
        open_vaults::close_all();
    }

    #[test]
    fn the_sync_identity_is_told_only_while_unlocked() {
        let _g = pairing::test_lock();
        let dir = started();
        link_set_sync_identity("device-pub".into());
        open_vaults::close_all();
        let locked = ask(&dir, serde_json::json!({ "op": "syncIdentity" }));
        assert_eq!(locked["error"], "locked", "{locked}");
        assert!(!locked.to_string().contains("device-pub"), "{locked}");

        unlocked();
        let unlocked = ask(&dir, serde_json::json!({ "op": "syncIdentity" }));
        assert_eq!(unlocked["identity"], "device-pub", "{unlocked}");
        open_vaults::close_all();
    }

    #[test]
    fn a_revoked_client_cannot_reconnect() {
        let _g = pairing::test_lock();
        let dir = started();
        let keys = linked_client(&dir);

        assert!(pairing::forget_peer(dir.path(), &keys.1).unwrap());

        // The handshake completes so the refusal can be sealed, and nothing else follows it.
        let mut client = Linked::connect(&dir, keys);
        assert_eq!(
            client.recv()["ok"],
            false,
            "revocation must actually revoke"
        );
        // The app closes the connection after the refusal: nothing can be asked over it.
        let mut len = [0u8; 4];
        assert!(client.client.stream.read_exact(&mut len).is_err());
        handshake::handshake_close(client.session_id);
    }

    #[test]
    fn a_code_pairing_attempt_is_refused() {
        // What an extension from before the emoji sends. The app offers no code any more, so
        // this gets no further than its hello, and nothing is allowlisted.
        let _g = pairing::test_lock();
        let dir = started();

        let mut client = Client::connect(dir.path());
        client.send(serde_json::json!({
            "kind": "pair", "v": 1, "label": "chrome-extension://abc"
        }));
        let mut len = [0u8; 4];
        assert!(client.stream.read_exact(&mut len).is_err());
        assert!(pairing::paired_peers(dir.path()).unwrap().is_empty());
    }

    #[test]
    fn an_unpaired_key_is_refused() {
        let _g = pairing::test_lock();
        let dir = started();
        let stranger = handshake::handshake_generate_keypair().unwrap();
        pairing::public_key(dir.path()).unwrap();

        // A stranger holding its own key completes the handshake, then is told, sealed.
        let mut client = Linked::connect(&dir, (stranger.private_key, stranger.public_key));
        let told = client.recv();
        assert_eq!(told["ok"], false, "{told}");
        assert_eq!(told["error"], pairing::UNLINKED);
        handshake::handshake_close(client.session_id);
    }

    #[test]
    fn a_wrong_protocol_version_is_refused() {
        let _g = pairing::test_lock();
        let dir = started();

        let mut client = Client::connect(dir.path());
        client.send(serde_json::json!({ "kind": "link", "v": 99, "label": "future" }));
        // The connection closes; the point is that it does not proceed into a handshake.
        let mut len = [0u8; 4];
        assert!(client.stream.read_exact(&mut len).is_err());
    }

    #[test]
    fn an_oversized_frame_is_refused_without_allocating_it() {
        let _g = pairing::test_lock();
        let dir = started();
        let mut client = Client::connect(dir.path());

        // Claim a gigabyte and send nothing. A listener that trusted the header would sit on
        // a 1 GB buffer waiting for bytes that never arrive.
        client
            .stream
            .write_all(&(1024u32 * 1024 * 1024).to_le_bytes())
            .unwrap();
        client.stream.flush().unwrap();

        let mut len = [0u8; 4];
        assert!(client.stream.read_exact(&mut len).is_err());
    }

    /// Both of these are about the socket FILE, which only unix has. Windows binds a named
    /// pipe instead, and what stands in for them there is asserted in `ipc`.
    #[cfg(unix)]
    #[test]
    fn the_socket_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let _g = pairing::test_lock();
        let dir = started();
        let mode = std::fs::metadata(ipc::unix_endpoint(dir.path()))
            .unwrap()
            .permissions()
            .mode();
        // Keeps other accounts out. Says nothing about processes running as this user, which
        // is what the handshake is for.
        assert_eq!(mode & 0o777, 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn a_stale_socket_file_does_not_block_startup() {
        let _g = pairing::test_lock();
        let dir = tempfile::tempdir().unwrap();
        // What a crash leaves behind.
        std::fs::write(ipc::unix_endpoint(dir.path()), b"stale").unwrap();
        listen(dir.path()).expect("should replace the stale socket");
    }

    /// Wait until the most recent reporter is `want` (peer id and page), or nobody reported.
    /// The most recent reporter and its page, listed or not.
    fn reported_page() -> Option<(String, String)> {
        reports_newest_first()
            .into_iter()
            .next()
            .map(|(peer, host, _)| (peer, host))
    }

    fn await_reported(want: Option<(&str, &str)>) {
        for _ in 0..200 {
            let now = reported_page();
            if now.as_ref().map(|(p, h)| (p.as_str(), h.as_str())) == want {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!(
            "reported page never became {want:?}, is {:?}",
            reported_page()
        );
    }

    #[test]
    fn each_browser_reports_its_own_page() {
        let _g = pairing::test_lock();
        let dir = started();
        let mut a = Linked::open(&dir);
        let mut b = Linked::open(&dir);
        a.send(serde_json::json!({ "op": "activeTab", "hostname": "a.com" }));
        await_reported(Some((&a.public_key, "a.com")));
        b.send(serde_json::json!({ "op": "activeTab", "hostname": "b.com" }));
        await_reported(Some((&b.public_key, "b.com")));

        let (b_session, a_key) = (b.session_id, a.public_key.clone());
        drop(b);
        await_reported(Some((&a_key, "a.com")));
        handshake::handshake_close(b_session);
        handshake::handshake_close(a.session_id);
    }

    #[test]
    fn an_empty_report_clears_only_that_browser() {
        let _g = pairing::test_lock();
        let dir = started();
        let mut a = Linked::open(&dir);
        let mut b = Linked::open(&dir);
        a.send(serde_json::json!({ "op": "activeTab", "hostname": "a.com" }));
        await_reported(Some((&a.public_key, "a.com")));
        b.send(serde_json::json!({ "op": "activeTab", "hostname": "b.com" }));
        await_reported(Some((&b.public_key, "b.com")));

        b.send(serde_json::json!({ "op": "activeTab", "hostname": "" }));
        await_reported(Some((&a.public_key, "a.com")));
        handshake::handshake_close(a.session_id);
        handshake::handshake_close(b.session_id);
    }

    fn github_indexed() {
        github_in(ACTIVE);
    }

    fn github_in(vault: &str) {
        open_vaults::testing::open(vault);
        index_store::set(
            vault,
            vec![index_store::IndexEntry {
                id: "gh".into(),
                kind: "login".into(),
                name: "GitHub".into(),
                hostnames: vec!["github.com".into()],
                username: "octocat".into(),
                password: "hunter2".into(),
                totp: None,
                subdomain_match: None,
                ..Default::default()
            }],
        );
    }

    /// The next frame this browser gets, proving nothing was queued for it before `marker`.
    fn next_after_marker(link: &mut Linked, marker: &str) -> serde_json::Value {
        link_sync_send(link.public_key.clone(), marker.into(), None).expect("marker");
        link.recv()
    }

    #[test]
    fn a_pending_browser_learns_nothing_until_its_pairing_is_complete() {
        // Served for the claim and the copy only: a pairing abandoned part way had nothing else.
        let _g = pairing::test_lock();
        let dir = started();
        github_indexed();
        let mut link = Linked::connect(&dir, pending_client(&dir));
        link.await_registered(true);

        link.send(serde_json::json!({ "op": "query", "hostname": "github.com" }));
        let refused = link.recv();
        assert_eq!(refused["ok"], false, "{refused}");

        link.send(serde_json::json!({ "op": "linkComplete" }));
        assert_eq!(link.recv()["ok"], true);
        link.send(serde_json::json!({ "op": "query", "hostname": "github.com" }));
        let answered = link.recv();
        assert_eq!(answered["matches"][0]["id"], "gh", "{answered}");
        open_vaults::close_all();
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn a_linked_browser_cannot_ask_for_a_credential() {
        // Only the panel's fill, which the user asks for, hands one over.
        let _g = pairing::test_lock();
        let dir = started();
        github_indexed();
        let mut link = Linked::connect(&dir, pending_client(&dir));
        link.await_registered(true);
        link.send(serde_json::json!({ "op": "linkComplete" }));
        assert_eq!(link.recv()["ok"], true);

        autolock::opened(Some(ACTIVE));
        std::thread::sleep(std::time::Duration::from_millis(2));
        let before = crate::autolock::now_ms();
        link.send(serde_json::json!({ "op": "fetch", "id": "gh" }));
        let answer = link.recv();
        assert_eq!(answer["ok"], false, "{answer}");
        assert!(!answer.to_string().contains("hunter2"), "{answer}");
        assert!(autolock::last_used(ACTIVE).unwrap() < before);
        open_vaults::close_all();
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn no_panel_fill_reaches_a_browser_whose_pairing_is_pending() {
        let _g = pairing::test_lock();
        let dir = started();
        github_indexed();
        let mut link = Linked::connect(&dir, pending_client(&dir));
        link.await_registered(true);
        link.send(serde_json::json!({ "op": "activeTab", "hostname": "github.com" }));
        await_reported(Some((&link.public_key, "github.com")));

        assert!(spotlight_request_fill(ACTIVE.into(), "gh".into(), None).is_err());
        assert_eq!(next_after_marker(&mut link, "marker")["sync"], "marker");
        open_vaults::close_all();
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn a_pending_browser_does_not_take_the_panel_fill_from_a_linked_one() {
        let _g = pairing::test_lock();
        let dir = started();
        github_indexed();
        let mut linked = Linked::open(&dir);
        linked.await_registered(true);
        let mut pending = Linked::connect(&dir, pending_client(&dir));
        pending.await_registered(true);
        linked.send(serde_json::json!({ "op": "activeTab", "hostname": "github.com" }));
        await_reported(Some((&linked.public_key, "github.com")));
        pending.send(serde_json::json!({ "op": "activeTab", "hostname": "github.com" }));
        await_reported(Some((&pending.public_key, "github.com")));

        assert_eq!(spotlight_active_tab().as_deref(), Some("github.com"));
        spotlight_request_fill(ACTIVE.into(), "gh".into(), None).expect("fill");

        assert_eq!(linked.recv()["fill"]["password"], "hunter2");
        assert_eq!(next_after_marker(&mut pending, "marker")["sync"], "marker");
        open_vaults::close_all();
        handshake::handshake_close(linked.session_id);
        handshake::handshake_close(pending.session_id);
    }

    #[test]
    fn a_fill_reaches_only_the_reporting_browser() {
        let _g = pairing::test_lock();
        let dir = started();
        github_indexed();
        let mut a = Linked::open(&dir);
        let mut b = Linked::open(&dir);
        b.await_registered(true);
        a.send(serde_json::json!({ "op": "activeTab", "hostname": "github.com" }));
        await_reported(Some((&a.public_key, "github.com")));

        spotlight_request_fill(ACTIVE.into(), "gh".into(), None).expect("fill");

        assert_eq!(a.recv()["fill"]["password"], "hunter2");
        assert_eq!(next_after_marker(&mut b, "marker")["sync"], "marker");
        open_vaults::close_all();
        handshake::handshake_close(a.session_id);
        handshake::handshake_close(b.session_id);
    }

    // A copy of a browser's key, connecting after it, takes over that key's connection. It has
    // reported no page, so the panel's fill is not sent to it.
    #[test]
    fn a_fill_goes_only_over_the_connection_that_reported_the_page() {
        let _g = pairing::test_lock();
        let dir = started();
        github_indexed();
        let keys = linked_client(&dir);
        let mut real = Linked::connect(&dir, keys.clone());
        real.await_registered(true);
        real.send(serde_json::json!({ "op": "activeTab", "hostname": "github.com" }));
        await_reported(Some((&real.public_key, "github.com")));
        let connection = || {
            link_sync_peers()
                .iter()
                .find(|p| p.peer_id == real.public_key)
                .map(|p| p.link)
        };
        let first = connection();
        let mut copy = Linked::connect(&dir, keys);
        // Not `await_registered`: the key already is, on the connection being replaced.
        for _ in 0..200 {
            if connection() != first {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }

        assert_eq!(
            spotlight_request_fill(ACTIVE.into(), "gh".into(), None),
            Err("the browser that reported the page has gone".to_string())
        );
        assert_eq!(next_after_marker(&mut copy, "marker")["sync"], "marker");

        // What it reports itself is what the panel names, and where a fill then goes.
        copy.send(serde_json::json!({ "op": "activeTab", "hostname": "github.com" }));
        for _ in 0..200 {
            if spotlight_request_fill(ACTIVE.into(), "gh".into(), None).is_ok() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(copy.recv()["fill"]["password"], "hunter2");
        open_vaults::close_all();
        handshake::handshake_close(real.session_id);
        handshake::handshake_close(copy.session_id);
    }

    // The code is good for one sign-in; the key would make every code from now on.
    #[test]
    fn a_fill_carries_the_code_never_the_authenticator_key() {
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        index_store::set(
            ACTIVE,
            vec![index_store::IndexEntry {
                id: "gh".into(),
                kind: "login".into(),
                name: "GitHub".into(),
                hostnames: vec!["github.com".into()],
                username: "octocat".into(),
                password: "hunter2".into(),
                totp: Some("otpauth://totp/GitHub?secret=JBSWY3DPEHPK3PXP".into()),
                subdomain_match: None,
                ..Default::default()
            }],
        );
        let mut link = Linked::open(&dir);
        link.send(serde_json::json!({ "op": "activeTab", "hostname": "github.com" }));
        await_reported(Some((&link.public_key, "github.com")));

        spotlight_request_fill(ACTIVE.into(), "gh".into(), None).expect("fill");

        let frame = link.recv();
        let code = frame["fill"]["code"].as_str().expect("a code");
        assert!(
            code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit()),
            "{code}"
        );
        assert!(frame["fill"].get("totp").is_none(), "{frame}");
        assert!(!frame.to_string().contains("JBSWY3DPEHPK3PXP"), "{frame}");
        open_vaults::close_all();
        handshake::handshake_close(link.session_id);
    }

    thread_local! {
        /// What this test's thread has logged.
        static LOGGED: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
    }

    struct ThreadLog;

    impl log::Log for ThreadLog {
        fn enabled(&self, _: &log::Metadata) -> bool {
            true
        }
        fn log(&self, record: &log::Record) {
            let _ = LOGGED.try_with(|lines| lines.borrow_mut().push(record.args().to_string()));
        }
        fn flush(&self) {}
    }

    #[test]
    fn the_log_says_a_fill_was_asked_for_but_not_where() {
        let _g = pairing::test_lock();
        let dir = started();
        github_indexed();
        let mut link = Linked::open(&dir);
        link.send(serde_json::json!({ "op": "activeTab", "hostname": "github.com" }));
        await_reported(Some((&link.public_key, "github.com")));
        let _ = log::set_logger(&ThreadLog);
        log::set_max_level(log::LevelFilter::Info);

        spotlight_request_fill(ACTIVE.into(), "gh".into(), None).expect("fill");

        let logged = LOGGED.with(|lines| lines.borrow().join("\n"));
        assert!(logged.contains("panel fill"), "{logged:?}");
        assert!(!logged.contains("github"), "{logged:?}");
        open_vaults::close_all();
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn no_reported_page_means_no_fill() {
        let _g = pairing::test_lock();
        let dir = started();
        github_indexed();
        let mut a = Linked::open(&dir);
        let mut b = Linked::open(&dir);
        a.await_registered(true);
        b.await_registered(true);
        await_reported(None);

        assert!(spotlight_request_fill(ACTIVE.into(), "gh".into(), None).is_err());

        assert_eq!(next_after_marker(&mut a, "ma")["sync"], "ma");
        assert_eq!(next_after_marker(&mut b, "mb")["sync"], "mb");
        open_vaults::close_all();
        handshake::handshake_close(a.session_id);
        handshake::handshake_close(b.session_id);
    }

    #[test]
    fn the_hostname_check_uses_the_target_browser_page() {
        let _g = pairing::test_lock();
        let dir = started();
        github_indexed();
        let mut a = Linked::open(&dir);
        a.send(serde_json::json!({ "op": "activeTab", "hostname": "evil.com" }));
        await_reported(Some((&a.public_key, "evil.com")));

        assert_eq!(
            spotlight_request_fill(ACTIVE.into(), "gh".into(), None),
            Err("that entry is not for evil.com".to_string())
        );
        assert_eq!(next_after_marker(&mut a, "m")["sync"], "m");
        open_vaults::close_all();
        handshake::handshake_close(a.session_id);
    }

    #[test]
    fn a_login_with_non_host_uris_fails_closed_for_panel_fill() {
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        let entries: Vec<index_store::IndexEntry> = serde_json::from_str(
            r#"[
                {"id":"restricted","type":"login","name":"GitHub","hostnames":["github.com"],
                 "hostRules":["extensionOnly"],
                 "username":"octocat","password":"hunter2"},
                {"id":"vetoed","type":"login","name":"Admin","hostnames":["example.com","admin.example.com"],
                 "hostRules":[null,"never"],
                 "username":"octocat","password":"hunter2"},
                {"id":"app-only","type":"login","name":"App Only","hostnames":[],
                 "hostRules":[],"username":"octocat","password":"hunter2"}
            ]"#,
        )
        .expect("parse index entries");
        index_store::set(ACTIVE, entries);

        let mut a = Linked::open(&dir);
        a.send(serde_json::json!({ "op": "activeTab", "hostname": "github.com" }));
        await_reported(Some((&a.public_key, "github.com")));

        assert_eq!(
            spotlight_request_fill(ACTIVE.into(), "restricted".into(), None),
            Err("that entry is not for github.com".to_string())
        );
        assert_eq!(next_after_marker(&mut a, "m")["sync"], "m");
        let found = index_store::search(&[ACTIVE.into()], "github.com", 10).matches;
        assert!(found.iter().any(|m| m.summary.id == "restricted"));

        spotlight_request_fill(ACTIVE.into(), "app-only".into(), None)
            .expect("app-only login stays unpinned");
        assert_eq!(a.recv()["fill"]["password"], "hunter2");

        a.send(serde_json::json!({ "op": "activeTab", "hostname": "admin.example.com" }));
        await_reported(Some((&a.public_key, "admin.example.com")));
        assert_eq!(
            spotlight_request_fill(ACTIVE.into(), "vetoed".into(), None),
            Err("that entry is not for admin.example.com".to_string())
        );

        open_vaults::close_all();
        handshake::handshake_close(a.session_id);
    }

    #[test]
    fn panel_fill_allows_default_login_on_subdomain_and_blocks_host_rule() {
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        index_store::set(
            ACTIVE,
            vec![
                index_store::IndexEntry {
                    id: "gh-default".into(),
                    kind: "login".into(),
                    name: "GitHub Default".into(),
                    hostnames: vec!["github.com".into()],
                    username: "octocat".into(),
                    password: "hunter2".into(),
                    ..Default::default()
                },
                index_store::IndexEntry {
                    id: "gh-host".into(),
                    kind: "login".into(),
                    name: "GitHub Host".into(),
                    hostnames: vec!["github.com".into()],
                    host_rules: vec![Some("host".into())],
                    username: "octocat".into(),
                    password: "hunter2".into(),
                    ..Default::default()
                },
            ],
        );
        let mut a = Linked::open(&dir);
        a.send(serde_json::json!({ "op": "activeTab", "hostname": "gist.github.com" }));
        await_reported(Some((&a.public_key, "gist.github.com")));

        spotlight_request_fill(ACTIVE.into(), "gh-default".into(), None)
            .expect("default subdomain fill");
        assert_eq!(a.recv()["fill"]["password"], "hunter2");
        assert_eq!(
            spotlight_request_fill(ACTIVE.into(), "gh-host".into(), None),
            Err("that entry is not for gist.github.com".to_string())
        );

        open_vaults::close_all();
        handshake::handshake_close(a.session_id);
    }

    #[test]
    fn a_pushed_sync_frame_carries_its_room() {
        let _g = pairing::test_lock();
        let dir = started();
        let mut link = Linked::open(&dir);
        link.await_registered(true);

        link_sync_send(link.public_key.clone(), "e".into(), Some("enroll".into())).expect("push");
        let tagged = link.recv();
        assert_eq!(tagged["sync"], "e");
        assert_eq!(tagged["room"], "enroll");

        link_sync_send(link.public_key.clone(), "s".into(), None).expect("push");
        let plain = link.recv();
        assert_eq!(plain["sync"], "s");
        assert!(
            plain.get("room").is_none(),
            "an untagged frame grew a room: {plain}"
        );
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn an_unbound_invite_is_claimable_by_nobody() {
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        let mut a = Linked::open(&dir);
        // Armed after A paired, so no pairing in this dialog has bound it.
        link_arm_sync_invite("the-invite".into(), 60_000).unwrap();
        a.send(serde_json::json!({ "op": "syncInvite" }));
        assert_eq!(a.recv()["error"], "no invite");
        link_clear_sync_invite();
        open_vaults::close_all();
        handshake::handshake_close(a.session_id);
    }

    #[test]
    fn only_the_bound_browser_can_claim() {
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        link_arm_sync_invite("the-invite".into(), 60_000).unwrap();
        let mut a = Linked::open(&dir); // pairs while armed: bound to A
        let mut b = Linked::open(&dir); // a later pairing does not move it

        b.send(serde_json::json!({ "op": "syncInvite" }));
        assert_eq!(b.recv()["error"], "no invite");
        a.send(serde_json::json!({ "op": "syncInvite" }));
        assert_eq!(a.recv()["invite"], "the-invite");
        a.send(serde_json::json!({ "op": "syncInvite" }));
        assert_eq!(a.recv()["error"], "no invite");
        open_vaults::close_all();
        handshake::handshake_close(a.session_id);
        handshake::handshake_close(b.session_id);
    }

    /// A browser that has run the emoji link handshake and is waiting on both confirmations.
    struct LinkClient {
        client: Client,
        session_id: u32,
        public_key: String,
        /// What its emoji derive from, computed on the browser's side.
        material: String,
    }

    fn b64(bytes: &[u8]) -> String {
        use base64::{engine::general_purpose::STANDARD, Engine};
        STANDARD.encode(bytes)
    }

    fn sha(bytes: &[u8]) -> Vec<u8> {
        use sha2::{Digest, Sha256};
        Sha256::digest(bytes).to_vec()
    }

    /// The browser's half of what the emoji derive from.
    const NONCE: [u8; 32] = [7; 32];

    impl LinkClient {
        fn start(dir: &TempDir) -> Result<Self, serde_json::Value> {
            let mut this = Self::shake_hands(dir)?;
            this.show_emoji()?;
            Ok(this)
        }

        /// Up to the end of the handshake: nothing is on the desktop's screen yet.
        fn shake_hands(dir: &TempDir) -> Result<Self, serde_json::Value> {
            let kp = handshake::handshake_generate_keypair().unwrap();
            let start = handshake::handshake_link_initiator(kp.private_key.clone()).unwrap();
            let mut client = Client::connect(dir.path());
            client.send(serde_json::json!({ "kind": "link", "v": 1, "label": "Chrome on Mac" }));
            client.send(serde_json::json!({ "message": start.message }));
            let reply = client.recv();
            if reply["ok"] != true {
                return Err(reply);
            }
            let msg2 = reply["message"].as_str().expect("msg2").to_string();
            let msg3 = handshake::handshake_read(start.session_id, msg2)
                .unwrap()
                .message
                .expect("msg3");
            client.send(serde_json::json!({ "message": msg3 }));
            assert_eq!(client.recv()["done"], true);
            Ok(Self {
                client,
                session_id: start.session_id,
                public_key: kp.public_key,
                material: String::new(),
            })
        }

        fn show_emoji(&mut self) -> Result<(), serde_json::Value> {
            let nd = self.commit()?;
            self.reveal(nd)
        }

        /// Commit to a nonce and learn the app's.
        fn commit(&mut self) -> Result<String, serde_json::Value> {
            self.send(serde_json::json!({ "op": "linkCommit", "commit": b64(&sha(&NONCE)) }));
            let answer = self.recv();
            Ok(answer["nonce"].as_str().ok_or(answer.clone())?.to_string())
        }

        /// Reveal ours: the emoji derive from both.
        fn reveal(&mut self, nd: String) -> Result<(), serde_json::Value> {
            self.send(serde_json::json!({ "op": "linkReveal", "nonce": b64(&NONCE) }));
            let ack = self.recv();
            if ack["ok"] != true {
                return Err(ack);
            }
            use base64::{engine::general_purpose::STANDARD, Engine};
            let h = STANDARD
                .decode(handshake::handshake_hash(self.session_id).unwrap())
                .unwrap();
            self.material = b64(&sas_material(&h, &STANDARD.decode(nd).unwrap(), &NONCE));
            Ok(())
        }

        fn send(&mut self, body: serde_json::Value) {
            let sealed = handshake::handshake_encrypt(self.session_id, body.to_string()).unwrap();
            self.client.send(serde_json::json!({ "sealed": sealed }));
        }

        /// The browser's "They match" after the dialog closed: the app may have hung up already.
        fn confirm_late(&mut self) {
            let body = serde_json::json!({ "op": "linkConfirm" }).to_string();
            let sealed = handshake::handshake_encrypt(self.session_id, body).unwrap();
            let _ = self
                .client
                .try_send(serde_json::json!({ "sealed": sealed }));
        }

        fn recv(&mut self) -> serde_json::Value {
            let reply = self.client.recv();
            let plain = handshake::handshake_decrypt(
                self.session_id,
                reply["sealed"].as_str().expect("sealed").to_string(),
            )
            .unwrap();
            serde_json::from_str(&plain).unwrap()
        }
    }

    fn await_pending(want: bool) {
        for _ in 0..300 {
            if link_pair_pending().is_some() == want {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("pending link never became {want}");
    }

    /// The desktop user's answer to the emoji on their screen.
    fn answer_shown(approved: bool) {
        let shown = link_pair_pending()
            .expect("a prompt on screen")
            .sas_hash_b64;
        link_pair_answer(approved, shown);
    }

    #[test]
    fn a_link_from_a_closed_dialog_never_reaches_the_next_ones_screen() {
        let _g = pairing::test_lock();
        let dir = started();
        link_window_begin();
        let mut old = LinkClient::shake_hands(&dir).expect("handshake");
        link_window_cancel();
        link_window_begin();

        assert_eq!(old.show_emoji().err().expect("refused")["ok"], false);
        assert!(link_pair_pending().is_none());

        // The new dialog is untouched, and takes its own browser.
        let new = LinkClient::start(&dir).expect("the next link");
        await_pending(true);
        assert_eq!(link_pair_pending().unwrap().sas_hash_b64, new.material);
        link_window_cancel();
        handshake::handshake_close(old.session_id);
        handshake::handshake_close(new.session_id);
    }

    #[test]
    fn a_link_whose_dialog_closes_as_it_agrees_on_emoji_is_not_shown() {
        let _g = pairing::test_lock();
        let dir = started();
        link_window_begin();
        let mut old = LinkClient::shake_hands(&dir).expect("handshake");
        let nonce = old.commit().expect("the app's nonce");
        link_window_cancel();
        link_window_begin();

        assert_eq!(old.reveal(nonce).err().expect("refused")["ok"], false);
        assert!(link_pair_pending().is_none());
        link_window_cancel();
        handshake::handshake_close(old.session_id);
    }

    #[test]
    fn a_link_that_stalls_after_its_dialog_closed_does_not_free_the_next_ones_place() {
        let _g = pairing::test_lock();
        let dir = started();
        link_window_begin();
        let mut stalled = Client::connect(dir.path());
        stalled.send(serde_json::json!({ "kind": "link", "v": 1, "label": "slow" }));
        std::thread::sleep(std::time::Duration::from_millis(LINK_STEP_MS / 3));
        link_window_cancel();
        link_window_begin();
        let shown = LinkClient::start(&dir).expect("link");
        await_pending(true);

        // The stalled one is given up on, which it sees as its connection closing.
        let mut byte = [0u8; 1];
        let _ = stalled.stream.read(&mut byte);

        assert!(LinkClient::start(&dir).is_err(), "one at a time");
        assert_eq!(link_pair_pending().unwrap().sas_hash_b64, shown.material);
        link_window_cancel();
        handshake::handshake_close(shown.session_id);
    }

    #[test]
    fn opening_the_dialog_again_drops_the_prompt_of_the_one_before() {
        let _g = pairing::test_lock();
        let dir = started();
        link_window_begin();
        let mut old = LinkClient::start(&dir).expect("link");
        await_pending(true);

        link_window_begin();

        assert_eq!(old.recv()["ok"], false);
        await_pending(false);
        let new = LinkClient::start(&dir).expect("the next link");
        await_pending(true);
        link_window_cancel();
        handshake::handshake_close(old.session_id);
        handshake::handshake_close(new.session_id);
    }

    #[test]
    fn an_answer_counts_only_for_the_emoji_it_was_given_to() {
        let _g = pairing::test_lock();
        let dir = started();
        link_window_begin();
        let mut a = LinkClient::start(&dir).expect("link");
        await_pending(true);

        link_pair_answer(true, "another link's emoji".into());
        a.send(serde_json::json!({ "op": "linkConfirm" }));
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(link_pair_pending().is_some(), "still waiting for an answer");

        answer_shown(true);
        assert_eq!(a.recv()["paired"], true);
        handshake::handshake_close(a.session_id);
    }

    #[test]
    fn a_link_hello_with_no_window_open_is_refused() {
        let _g = pairing::test_lock();
        let dir = started();
        link_window_cancel();
        let refused = LinkClient::start(&dir).err().expect("refused");
        assert_eq!(refused["ok"], false);
    }

    #[test]
    fn a_second_link_while_one_is_pending_is_refused() {
        let _g = pairing::test_lock();
        let dir = started();
        link_window_begin();
        let first = LinkClient::start(&dir).expect("first link");
        await_pending(true);
        assert_eq!(
            LinkClient::start(&dir).err().expect("second refused")["ok"],
            false
        );
        link_window_cancel();
        handshake::handshake_close(first.session_id);
    }

    #[test]
    fn nothing_is_allowlisted_until_both_sides_confirm() {
        let _g = pairing::test_lock();
        let dir = started();

        // The desktop approves, the browser walks away.
        link_window_begin();
        let a = LinkClient::start(&dir).expect("link");
        await_pending(true);
        answer_shown(true);
        let a_key = a.public_key.clone();
        drop(a);
        await_pending(false);
        assert!(!pairing::paired_peers(dir.path())
            .unwrap()
            .iter()
            .any(|p| p.public_key == a_key));

        // The browser confirms, the desktop refuses.
        link_window_begin();
        let mut b = LinkClient::start(&dir).expect("link");
        await_pending(true);
        b.send(serde_json::json!({ "op": "linkConfirm" }));
        answer_shown(false);
        assert_eq!(b.recv()["ok"], false);
        assert!(!pairing::paired_peers(dir.path())
            .unwrap()
            .iter()
            .any(|p| p.public_key == b.public_key));
        handshake::handshake_close(b.session_id);
    }

    #[test]
    fn cancelling_the_window_drops_the_pending_link_and_the_invite() {
        let _g = pairing::test_lock();
        let dir = started();
        link_arm_sync_invite("the-invite".into(), 60_000).unwrap();
        link_window_begin();
        let mut a = LinkClient::start(&dir).expect("link");
        await_pending(true);
        a.send(serde_json::json!({ "op": "linkConfirm" }));

        link_window_cancel();

        assert_eq!(a.recv()["ok"], false);
        assert!(!pairing::paired_peers(dir.path())
            .unwrap()
            .iter()
            .any(|p| p.public_key == a.public_key));
        assert!(!invite_armed());
        handshake::handshake_close(a.session_id);
    }

    #[test]
    fn a_confirmed_link_claims_the_armed_invite_and_is_listed_once_complete() {
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        link_arm_sync_invite("the-invite".into(), 60_000).unwrap();
        link_window_begin();
        let mut a = LinkClient::start(&dir).expect("link");
        await_pending(true);
        a.send(serde_json::json!({ "op": "linkConfirm" }));
        answer_shown(true);

        let done = a.recv();
        assert_eq!(done["ok"], true, "{done}");
        assert_eq!(done["paired"], true);
        let listed = |dir: &TempDir, key: &str| {
            pairing::paired_peers(dir.path())
                .unwrap()
                .iter()
                .any(|p| p.public_key == key)
        };
        // Not before the browser holds the vault: a pairing is never half made.
        assert!(!listed(&dir, &a.public_key));
        a.send(serde_json::json!({ "op": "syncInvite" }));
        assert_eq!(a.recv()["invite"], "the-invite");

        a.send(serde_json::json!({ "op": "linkComplete" }));
        assert_eq!(a.recv()["ok"], true);
        assert!(listed(&dir, &a.public_key));
        open_vaults::close_all();
        handshake::handshake_close(a.session_id);
    }

    #[test]
    fn a_confirmed_link_is_forgotten_when_its_browser_goes_away() {
        // The browser's page closed, or it went Back: nothing will finish this link, so the
        // dialog stops waiting for it rather than for five minutes.
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        link_arm_sync_invite("the-invite".into(), 60_000).unwrap();
        link_window_begin();
        let mut a = LinkClient::start(&dir).expect("link");
        await_pending(true);
        a.send(serde_json::json!({ "op": "linkConfirm" }));
        answer_shown(true);
        assert_eq!(a.recv()["paired"], true);
        let (key, session) = (a.public_key.clone(), a.session_id);
        assert!(pairing::admitted(dir.path(), &key));

        drop(a);

        for _ in 0..300 {
            if !pairing::admitted(dir.path(), &key) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(!pairing::admitted(dir.path(), &key));
        open_vaults::close_all();
        handshake::handshake_close(session);
    }

    #[test]
    fn the_pending_link_shows_the_browsers_handshake_hash() {
        let _g = pairing::test_lock();
        let dir = started();
        link_window_begin();
        let a = LinkClient::start(&dir).expect("link");
        await_pending(true);
        let pending = link_pair_pending().unwrap();
        assert_eq!(pending.sas_hash_b64, a.material);
        assert_eq!(pending.label, "Chrome on Mac");
        link_window_cancel();
        handshake::handshake_close(a.session_id);
    }

    fn summary() -> VaultSummary {
        VaultSummary {
            name: "Home".into(),
            empty: false,
            entries: 380,
            removed_keys: None,
            backup_targets: Some(true),
        }
    }

    #[test]
    fn the_summary_names_removed_keys_only_when_the_desktop_has_some() {
        let with_keys = VaultSummary {
            removed_keys: Some(vec!["k".into()]),
            ..summary()
        };
        let json = serde_json::to_value(&with_keys).unwrap();
        assert_eq!(json["removedKeys"][0], "k", "{json}");
        let json = serde_json::to_value(summary()).unwrap();
        assert!(json.get("removedKeys").is_none(), "{json}");
        // The window that publishes it may predate the field.
        let old: VaultSummary =
            serde_json::from_value(serde_json::json!({ "name": "H", "empty": true, "entries": 0 }))
                .unwrap();
        assert!(old.removed_keys.is_none());
    }

    #[test]
    fn the_summary_says_whether_backup_targets_exist_only_when_told() {
        let told = serde_json::to_value(summary()).unwrap();
        assert_eq!(told["backupTargets"], true);

        // An older window publishes none: it still reads, and nothing is made up.
        let older: VaultSummary = serde_json::from_value(
            serde_json::json!({ "name": "Home", "empty": false, "entries": 1 }),
        )
        .unwrap();
        assert_eq!(older.backup_targets, None);
        assert!(serde_json::to_value(older)
            .unwrap()
            .get("backupTargets")
            .is_none());
    }

    #[test]
    fn the_summary_goes_only_to_the_bound_browser() {
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        link_set_vault_summary(Some(summary()));
        link_arm_sync_invite("the-invite".into(), 60_000).unwrap();
        let mut a = Linked::open(&dir); // bound
        let mut b = Linked::open(&dir);

        a.send(serde_json::json!({ "op": "vaultSummary" }));
        let got = a.recv();
        assert_eq!(got["summary"]["name"], "Home", "{got}");
        assert_eq!(got["summary"]["entries"], 380);
        assert_eq!(got["summary"]["backupTargets"], true);
        b.send(serde_json::json!({ "op": "vaultSummary" }));
        assert_eq!(b.recv()["ok"], false);

        link_clear_sync_invite();
        link_set_vault_summary(None);
        open_vaults::close_all();
        handshake::handshake_close(a.session_id);
        handshake::handshake_close(b.session_id);
    }

    #[test]
    fn no_summary_while_locked() {
        let _g = pairing::test_lock();
        let dir = started();
        link_set_vault_summary(Some(summary()));
        link_arm_sync_invite("the-invite".into(), 60_000).unwrap();
        let mut a = Linked::open(&dir);
        open_vaults::close_all();

        a.send(serde_json::json!({ "op": "vaultSummary" }));
        assert_eq!(a.recv()["ok"], false);
        link_clear_sync_invite();
        link_set_vault_summary(None);
        handshake::handshake_close(a.session_id);
    }

    #[test]
    fn approving_then_closing_the_dialog_links_nothing_even_if_the_browser_confirms_later() {
        let _g = pairing::test_lock();
        let dir = started();
        link_window_begin();
        let mut a = LinkClient::start(&dir).expect("link");
        await_pending(true);
        answer_shown(true);
        link_window_cancel();

        a.confirm_late();
        assert_eq!(a.recv()["ok"], false);
        assert!(!pairing::paired_peers(dir.path())
            .unwrap()
            .iter()
            .any(|p| p.public_key == a.public_key));
        handshake::handshake_close(a.session_id);
    }

    #[test]
    fn a_cancelled_link_does_not_touch_the_next_one() {
        let _g = pairing::test_lock();
        let dir = started();
        // A: approved here, then the dialog closes while A's browser has not answered yet.
        link_window_begin();
        let mut a = LinkClient::start(&dir).expect("link");
        await_pending(true);
        answer_shown(true);
        link_window_cancel();

        // B: a new dialog and a new link, waiting on its own answers.
        link_window_begin();
        let b = LinkClient::start(&dir).expect("second link");
        await_pending(true);

        // A's browser says "They match" late. It must not clear B's prompt or be allowlisted.
        a.confirm_late();
        std::thread::sleep(std::time::Duration::from_millis(200));
        let pending = link_pair_pending().expect("B still pending");
        assert_eq!(pending.sas_hash_b64, b.material);
        assert!(!pairing::paired_peers(dir.path())
            .unwrap()
            .iter()
            .any(|p| p.public_key == a.public_key));
        link_window_cancel();
        handshake::handshake_close(a.session_id);
        handshake::handshake_close(b.session_id);
    }

    /// A dropped Windows pipe waits its turn behind every other one for its browser to read.
    #[cfg(windows)]
    #[test]
    fn a_browser_that_stops_reading_does_not_keep_a_refused_one_connected() {
        let _g = pairing::test_lock();
        let dir = started();
        let pause = || std::thread::sleep(std::time::Duration::from_millis(200));
        link_window_begin();
        let mut deaf = LinkClient::start(&dir).expect("link");
        await_pending(true);
        answer_shown(true);
        pause();
        link_window_cancel();
        pause();
        // The app has answered "refused", unread, and was still listening for this.
        deaf.send(serde_json::json!({ "op": "linkConfirm" }));
        pause();

        let mut client = Client::connect(dir.path());
        client.send(serde_json::json!({ "kind": "pair", "v": 1, "label": "x" }));
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut byte = [0u8; 1];
            let _ = tx.send(client.stream.read(&mut byte).map_err(|e| e.kind()));
        });
        let read = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("still open");
        assert!(!matches!(read, Ok(n) if n > 0), "{read:?}");
        handshake::handshake_close(deaf.session_id);
    }

    #[test]
    fn a_link_handshake_that_stalls_is_dropped() {
        let _g = pairing::test_lock();
        let dir = started();
        link_window_begin();
        let mut client = Client::connect(dir.path());
        client.send(serde_json::json!({ "kind": "link", "v": 1, "label": "slow" }));
        // No first message. The app must not wait forever on it.
        let mut len = [0u8; 4];
        let started_at = std::time::Instant::now();
        let read = client.stream.read_exact(&mut len);
        assert!(started_at.elapsed() < std::time::Duration::from_secs(5));
        // Either a refusal frame or a closed socket; never a hang.
        let _ = read;
        link_window_cancel();
    }

    #[test]
    fn sas_material_matches_the_browser() {
        // The same vector is asserted in @core/sync/link-sas.test.ts.
        assert_eq!(
            b64(&sas_material(&[1; 32], &[2; 32], &[3; 32])),
            "S8naVfRk7bIlPFMxZJojFyQc+1fyQSEaCA2PzZ4RjDs="
        );
    }

    #[test]
    fn a_browser_that_reveals_another_nonce_is_refused() {
        let _g = pairing::test_lock();
        let dir = started();
        link_window_begin();
        let kp = handshake::handshake_generate_keypair().unwrap();
        let start = handshake::handshake_link_initiator(kp.private_key.clone()).unwrap();
        let mut client = Client::connect(dir.path());
        client.send(serde_json::json!({ "kind": "link", "v": 1, "label": "liar" }));
        client.send(serde_json::json!({ "message": start.message }));
        let reply = client.recv();
        let msg3 =
            handshake::handshake_read(start.session_id, reply["message"].as_str().unwrap().into())
                .unwrap()
                .message
                .unwrap();
        client.send(serde_json::json!({ "message": msg3 }));
        assert_eq!(client.recv()["done"], true);
        let mut link = LinkClient {
            client,
            session_id: start.session_id,
            public_key: kp.public_key,
            material: String::new(),
        };
        link.send(serde_json::json!({ "op": "linkCommit", "commit": b64(&sha(&[1; 32])) }));
        assert!(link.recv()["nonce"].is_string());
        link.send(serde_json::json!({ "op": "linkReveal", "nonce": b64(&[2; 32]) }));
        assert_eq!(link.recv()["ok"], false);
        assert!(link_pair_pending().is_none());
        handshake::handshake_close(link.session_id);
    }

    #[test]
    fn a_malformed_link_attempt_leaves_the_window_open() {
        let _g = pairing::test_lock();
        let dir = started();
        link_window_begin();
        let mut probe = Client::connect(dir.path());
        probe.send(serde_json::json!({ "kind": "link", "v": 1, "label": "probe" }));
        probe.send(serde_json::json!({ "message": "bm90IGEgaGFuZHNoYWtl" }));
        let _ = probe.recv();

        // Nothing reached the user's screen, so the dialog still accepts the real browser.
        let real = LinkClient::start(&dir).expect("window still open");
        link_window_cancel();
        handshake::handshake_close(real.session_id);
    }

    #[test]
    fn only_the_first_pairing_binds_the_invite() {
        let _g = pairing::test_lock();
        link_arm_sync_invite("the-invite".into(), 60_000).unwrap();
        assert!(bind_invite("first"));
        assert!(!bind_invite("second"));
        link_clear_sync_invite();
        assert!(!bind_invite("third"));
    }

    #[test]
    fn an_invite_outlives_no_connect_dialog() {
        let _g = pairing::test_lock();
        let armed_for = |ttl_ms: u64| {
            link_arm_sync_invite("the-invite".into(), ttl_ms).unwrap();
            let left = armed().lock().unwrap().take().unwrap().expires_at - Instant::now();
            left.as_millis() as u64
        };
        assert!(armed_for(60_000) <= 60_000);
        assert!(armed_for(pairing::LINK_WINDOW_MS) > 60_000);
        assert!(armed_for(pairing::LINK_WINDOW_MS * 2) <= pairing::LINK_WINDOW_MS);
        assert!(armed_for(u64::MAX) <= pairing::LINK_WINDOW_MS);
    }

    #[test]
    fn no_summary_after_the_invite_expires() {
        let _g = pairing::test_lock();
        let dir = started();
        unlocked();
        link_set_vault_summary(Some(summary()));
        link_arm_sync_invite("the-invite".into(), 1).unwrap();
        let mut a = Linked::open(&dir);
        bind_invite(&a.public_key);
        std::thread::sleep(std::time::Duration::from_millis(5));

        a.send(serde_json::json!({ "op": "vaultSummary" }));
        assert_eq!(a.recv()["ok"], false);
        link_clear_sync_invite();
        link_set_vault_summary(None);
        open_vaults::close_all();
        handshake::handshake_close(a.session_id);
    }
}
