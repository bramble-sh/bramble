//! A device password opens a specific set of vaults in this process only.
//! The OS protects an already password-encrypted envelope. Only ciphertext is cached.

use crate::{autolock, open_vaults, pairing, secure_store, storage};
use serde::{Deserialize, Serialize};
use std::{path::Path, sync::Mutex};
use tauri::AppHandle;
use vault_crypto::vault_file::local::{self, Candidate};
use zeroize::{ZeroizeOnDrop, Zeroizing};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(windows)]
mod windows;
#[cfg(any(windows, test))]
mod records;

pub const ACCOUNT: &str = "local.unlock.v1";
const UNAVAILABLE: &str = "deviceUnavailable";
const CHANGED: &str = "vaultChanged";
const CANCELLED: &str = "cancelled";
type Result<T> = std::result::Result<T, &'static str>;

trait Device {
    fn protect(&self, bytes: &[u8]) -> Result<String>;
    fn recover(&self, blob: &str) -> Result<Vec<u8>>;
    fn forget(&self, _blob: &str) {}
}

fn device() -> Result<&'static dyn Device> {
    if secure_store::tier() == secure_store::Tier::Os {
        #[cfg(target_os = "linux")]
        return Ok(&linux::Linux);
        #[cfg(windows)]
        if windows::available() {
            return Ok(&windows::Windows);
        }
        #[cfg(target_os = "macos")]
        if crate::biometric::device_available() {
            return Ok(&Mac);
        }
    }
    Err(UNAVAILABLE)
}

pub(crate) fn random_id() -> Result<Zeroizing<String>> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let mut bytes = Zeroizing::new([0u8; 32]);
    getrandom::fill(bytes.as_mut()).map_err(|_| UNAVAILABLE)?;
    Ok(Zeroizing::new(URL_SAFE_NO_PAD.encode(&*bytes)))
}

fn valid_id(id: &str) -> bool {
    id.len() == 43
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[cfg(target_os = "macos")]
struct Mac;

#[cfg(target_os = "macos")]
impl Device for Mac {
    fn protect(&self, bytes: &[u8]) -> Result<String> {
        let id = random_id()?.to_string();
        crate::biometric::device_write(&id, bytes).map_err(|_| UNAVAILABLE)?;
        if self.recover(&id).as_deref() != Ok(bytes) {
            self.forget(&id);
            return Err(UNAVAILABLE);
        }
        Ok(id)
    }

    fn recover(&self, id: &str) -> Result<Vec<u8>> {
        if !valid_id(id) {
            return Err(UNAVAILABLE);
        }
        crate::biometric::device_read(id).map_err(|_| UNAVAILABLE)
    }

    fn forget(&self, id: &str) {
        if valid_id(id) {
            crate::biometric::device_delete(id);
        }
    }
}

// Each enrollment owns a fresh gate. Neither this ID nor a per-vault gate opens it.
trait Presence {
    fn authenticate(&self, id: &str, create: bool) -> Result<Zeroizing<String>>;
    fn delete(&self, id: &str);
}

struct Native;

impl Presence for Native {
    fn authenticate(&self, id: &str, create: bool) -> Result<Zeroizing<String>> {
        if !valid_id(id) {
            return Err(CHANGED);
        }
        #[cfg(any(windows, target_os = "macos"))]
        {
            use crate::biometric::{group_create, group_open};
            let result = if create {
                group_create(id)
            } else {
                group_open(id)
            };
            result.map_err(|e| match e.code {
                "cancelled" | "interrupted" => "promptCancelled",
                _ => "promptFailed",
            })
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            let _ = create;
            Err(UNAVAILABLE)
        }
    }

    fn delete(&self, _id: &str) {
        #[cfg(any(windows, target_os = "macos"))]
        if valid_id(_id) {
            crate::biometric::group_delete(_id);
        }
    }
}

fn modality() -> Option<&'static str> {
    #[cfg(any(windows, target_os = "macos"))]
    {
        let status = crate::biometric::biometric_status();
        if status.available && status.biometry_enrolled {
            return Some(status.biometry_type);
        }
    }
    None
}

#[derive(Deserialize, ZeroizeOnDrop)]
pub struct Credential {
    id: String,
    password: String,
}

#[derive(Serialize, Deserialize, ZeroizeOnDrop)]
struct Member {
    id: String,
    stamp: String,
    key: String,
}

#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    anchor: String,
    browsers: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    editors: Vec<String>,
    until_quit: bool,
}

#[derive(Serialize, Deserialize)]
struct Group {
    members: Vec<Member>,
    options: Options,
}

#[derive(Serialize, Deserialize)]
struct Saved {
    blob: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    gate: Option<String>,
    // Removing a vault needs no password. This list can only narrow access.
    ids: Vec<String>,
    options: Options,
}

#[derive(Serialize, Deserialize)]
struct Payload {
    #[serde(flatten)]
    password: vault_crypto::PortableVault,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    quick: Option<vault_crypto::PortableVault>,
}

#[derive(Serialize)]
pub struct Status {
    platform: &'static str,
    biometry: Option<&'static str>,
    quick: bool,
    ids: Vec<String>,
    options: Options,
    browsers: Vec<Browser>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Browser {
    vault_id: String,
    #[serde(flatten)]
    peer: pairing::PairedPeer,
}

/// Each member proved possession of its own completed link on an authenticated pipe.
/// The first is also the connection that requested the desktop prompt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Scope {
    pub link: u64,
    pub members: Vec<(String, String)>,
}

impl Scope {
    pub fn ids(&self) -> Vec<String> {
        self.members.iter().map(|(id, _)| id.clone()).collect()
    }
    pub fn peer(&self) -> &str {
        &self.members[0].1
    }
    pub fn contains(&self, id: &str) -> bool {
        self.members.iter().any(|(v, _)| v == id)
    }
    pub(crate) fn visible_in(&self, visible: &[String]) -> bool {
        !self.members.is_empty() && self.members.iter().all(|(id, _)| visible.contains(id))
    }
    fn valid(&self, root: &Path, options: &Options, edit: bool) -> bool {
        let Some(visible) = visible_ids(root) else {
            return false;
        };
        let Ok(links) = pairing::vault_links(root) else {
            return false;
        };
        self.visible_in(&visible)
            && self.members.iter().all(|(id, key)| {
                options.browsers.contains(key)
                    && (!edit || options.editors.contains(key))
                    && links.iter().any(|(v, p)| v == id && &p.public_key == key)
            })
    }
}

pub fn scope(root: &Path, link: u64, peer: &str, proofs: &[String], edit: bool) -> Option<Scope> {
    if !enabled() {
        return None;
    }
    let saved = saved().ok()??;
    let visible = visible_ids(root)?;
    let links = pairing::vault_links(root).ok()?;
    let find = |key: &str| {
        let (id, _) = links.iter().find(|(_, p)| p.public_key == key)?;
        (visible.contains(id)
            && saved.ids.contains(id)
            && saved.options.browsers.iter().any(|p| p == key)
            && (!edit || saved.options.editors.iter().any(|p| p == key)))
        .then(|| (id.clone(), key.to_string()))
    };
    let mut members = vec![find(peer)?];
    for key in proofs {
        if let Some(pair) = find(key) {
            if !members.iter().any(|(id, _)| id == &pair.0) {
                members.push(pair);
            }
        }
    }
    Some(Scope { link, members })
}

struct Delegation {
    serial: u64,
    scope: Scope,
}

struct Session {
    grants: Vec<Delegation>,
    generation: u64,
    ids: Vec<String>,
    options: Option<Options>,
}

static SESSION: Mutex<Session> = Mutex::new(Session {
    grants: Vec::new(),
    generation: 0,
    ids: Vec::new(),
    options: None,
});

pub fn closing(id: Option<&str>) {
    crate::socket::end_pick();
    let mut session = SESSION.lock().unwrap();
    session.generation += 1;
    session.grants.clear();
    session.ids.retain(|v| id.is_some_and(|id| id != v));
    if session.ids.is_empty() {
        session.options = None;
    }
}

/// Browser locks and disconnects end only that connection's permission.
pub fn end_browser(link: u64) {
    SESSION
        .lock()
        .unwrap()
        .grants
        .retain(|d| d.scope.link != link);
}

pub fn session_left() -> bool {
    crate::socket::end_pick();
    let mut session = SESSION.lock().unwrap();
    // Invalidate a pending unlock even if no key has been loaded yet.
    session.generation += 1;
    session.grants.clear();
    !session.ids.is_empty()
}

pub fn keep_open(id: &str) -> bool {
    let session = SESSION.lock().unwrap();
    session.options.as_ref().is_some_and(|o| o.until_quit) && session.ids.iter().any(|v| v == id)
}

impl Session {
    fn open_for(&self, root: &Path, scope: &Scope, edit: bool) -> bool {
        enabled()
            && self
                .options
                .as_ref()
                .is_some_and(|o| scope.valid(root, o, edit))
            && scope
                .members
                .iter()
                .all(|(id, _)| self.ids.contains(id) && open_vaults::is_open(id))
    }
    fn delegate(&mut self, scope: Scope) {
        self.grants.retain(|d| d.scope.link != scope.link);
        self.grants.push(Delegation {
            serial: self.generation,
            scope,
        });
    }
}

pub fn already_open(root: &Path, scope: &Scope, edit: bool) -> bool {
    SESSION.lock().unwrap().open_for(root, scope, edit)
}

pub fn ready_to_fill(root: &Path, peer: &str) -> bool {
    scope(root, 0, peer, &[], false).is_some_and(|s| already_open(root, &s, false))
}

pub fn with_edit_access<T>(
    root: &Path,
    peer: &str,
    link: u64,
    run: impl FnOnce(u64, &[String]) -> T,
) -> Option<T> {
    let mut session = SESSION.lock().ok()?;
    let grant = session
        .grants
        .iter()
        .find(|d| d.scope.link == link && d.scope.peer() == peer)?;
    if !session.open_for(root, &grant.scope, true) {
        session.grants.retain(|d| d.scope.link != link);
        return None;
    }
    Some(run(grant.serial, &grant.scope.ids()))
}

pub fn permits_fill(root: &Path, scope: &Scope, id: &str) -> bool {
    scope.contains(id) && already_open(root, scope, false)
}

static ENABLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
pub fn local_flag(enabled: bool) {
    ENABLED.store(enabled, std::sync::atomic::Ordering::Release);
    if !enabled {
        closing(None);
    }
}

fn enabled() -> bool {
    ENABLED.load(std::sync::atomic::Ordering::Acquire)
}

pub fn approved_ids(root: &Path, peer: &str) -> Option<Vec<String>> {
    scope(root, 0, peer, &[], false).map(|s| s.ids())
}

pub fn approved(root: &Path, peer: &str) -> bool {
    approved_ids(root, peer).is_some()
}

/// Only advertise a choice of methods. The browser need not learn which devices are enrolled.
pub fn has_quick_unlock() -> bool {
    saved().ok().flatten().is_some_and(|s| s.gate.is_some())
}

/// Open keys can briefly outlive a registry change. Check visibility on each use.
fn visible_ids(root: &Path) -> Option<Vec<String>> {
    let registry = storage::get_meta(root, pairing::VAULT_REGISTRY_KEY).ok()??;
    registry["vaults"]
        .as_array()?
        .iter()
        .filter(|v| v["hidden"].is_null())
        .map(|v| v["id"].as_str().map(str::to_owned))
        .collect()
}

/// Serialize registry updates with entry writes. A vault hidden and restored
/// between browser polls must still lose its approval, even with its keys open.
pub(crate) fn update_registry(
    root: &Path,
    write: impl FnOnce() -> std::result::Result<(), String>,
) -> std::result::Result<(), String> {
    let visible = {
        let mut session = SESSION.lock().unwrap();
        write()?;
        let visible = visible_ids(root).unwrap_or_default();
        session.grants.retain(|d| d.scope.visible_in(&visible));
        visible
    };
    // The pending request takes the socket lock before the session lock.
    crate::socket::cancel_hidden_pick(&visible);
    Ok(())
}

/// Only the button wording depends on this. No names or IDs go to the browser.
pub fn includes_all(root: &Path, ids: &[String]) -> bool {
    !ids.is_empty()
        && visible_ids(root).is_some_and(|visible| {
            visible.len() == ids.len() && ids.iter().all(|id| visible.contains(id))
        })
}

fn saved() -> Result<Option<Saved>> {
    #[cfg(windows)]
    let raw = records::read()?;
    #[cfg(not(windows))]
    let raw = secure_store::read(ACCOUNT).map_err(|_| UNAVAILABLE)?;
    raw.map(|raw| serde_json::from_str(&raw).map_err(|_| UNAVAILABLE))
        .transpose()
}

fn save(value: &Saved) -> Result<()> {
    let raw = serde_json::to_string(value).map_err(|_| UNAVAILABLE)?;
    #[cfg(windows)]
    return records::replace(Some(&raw));
    #[cfg(not(windows))]
    secure_store::write(ACCOUNT, &raw).map_err(|_| UNAVAILABLE)
}

fn erase() -> Result<()> {
    #[cfg(windows)]
    return records::replace(None);
    #[cfg(not(windows))]
    secure_store::erase(ACCOUNT).map_err(|_| UNAVAILABLE)
}

fn discard(old: &Saved) {
    #[cfg(not(test))]
    if let Ok(device) = device() {
        device.forget(&old.blob);
    }
    if let Some(id) = &old.gate {
        Native.delete(id);
    }
}

#[cfg(all(windows, not(test)))]
pub(crate) fn before_purge() {
    // The random key names are only known while the enrollment still exists.
    if let Ok(Some(value)) = saved() {
        discard(&value);
    }
}

fn eligible(root: &Path, id: &str) -> Result<Vec<u8>> {
    if !visible_ids(root).is_some_and(|ids| ids.iter().any(|v| v == id)) {
        return Err(CHANGED);
    }
    storage::ops::read_vault(root, Some(id)).map_err(|_| CHANGED)
}

fn checked<'a>(bytes: &'a [u8], id: &str) -> Result<Candidate<'a>> {
    let file = Candidate::read(bytes).map_err(|_| "unsupportedVault")?;
    let mark = secure_store::read(&format!("vault.slotMark.{id}"))
        .map_err(|_| CHANGED)?
        .ok_or(CHANGED)?;
    let mark: serde_json::Value = serde_json::from_str(&mark).map_err(|_| CHANGED)?;
    if !mark["next"].is_null() || mark["slots"] != file.stamp() {
        return Err(CHANGED);
    }
    Ok(file)
}

fn recover(
    device: &dyn Device,
    saved: &Saved,
    password: &str,
    presence: Option<&dyn Presence>,
) -> Result<Group> {
    let bytes = device.recover(&saved.blob)?;
    let payload: Payload = serde_json::from_slice(&bytes).map_err(|_| UNAVAILABLE)?;
    let json = if let Some(gate) = presence {
        let id = saved.gate.as_deref().ok_or(CHANGED)?;
        let file = payload.quick.as_ref().ok_or(CHANGED)?;
        let secret = gate.authenticate(id, false)?;
        local::open(file, &secret)
            .map_err(|_| CHANGED)?
            .ok_or("promptFailed")?
    } else {
        local::open(&payload.password, password)
            .map_err(|_| UNAVAILABLE)?
            .ok_or("wrongPassword")?
    };
    let group: Group = serde_json::from_str(&json).map_err(|_| UNAVAILABLE)?;
    if group.options != saved.options {
        return Err(CHANGED);
    }
    Ok(group)
}

// Stage both methods without touching the old enrollment. A lock during the
// system prompt retires the staged items before they can become active.
fn install(
    device: &dyn Device,
    gate: Option<&dyn Presence>,
    generation: u64,
    group: Group,
    password: &str,
) -> Result<()> {
    let json = Zeroizing::new(serde_json::to_string(&group).map_err(|_| UNAVAILABLE)?);
    let password = local::seal(&json, password).map_err(|_| UNAVAILABLE)?;
    drop(current(generation)?);
    let id = gate
        .map(|_| random_id().map(|s| s.to_string()))
        .transpose()?;
    let stage = || {
        let quick = if let Some((gate, id)) = gate.zip(id.as_deref()) {
            let secret = gate.authenticate(id, true)?;
            drop(current(generation)?);
            Some(local::seal(&json, &secret).map_err(|_| UNAVAILABLE)?)
        } else {
            None
        };
        let bytes = serde_json::to_vec(&Payload { password, quick }).map_err(|_| UNAVAILABLE)?;
        let blob = device.protect(&bytes)?;
        let next = Saved {
            blob,
            gate: id.clone(),
            ids: group.members.iter().map(|m| m.id.clone()).collect(),
            options: group.options,
        };
        let commit = || {
            let mut session = current(generation)?;
            save(&next)?;
            session.generation += 1;
            session.grants.clear();
            session.options = None;
            session.ids.clear();
            Ok(())
        };
        let result = commit();
        if result.is_err() {
            device.forget(&next.blob);
        }
        result
    };
    let result = stage();
    if result.is_err() {
        if let Some((gate, id)) = gate.zip(id.as_deref()) {
            gate.delete(id);
        }
    }
    result
}

#[tauri::command(async)]
pub fn local_status(app: AppHandle) -> Result<Status> {
    let saved = saved()?;
    if saved.is_none() {
        device()?;
    }
    let root = storage::data_dir(&app).map_err(|_| UNAVAILABLE)?;
    Ok(Status {
        platform: std::env::consts::OS,
        quick: saved.as_ref().is_some_and(|s| s.gate.is_some()),
        biometry: modality(),
        ids: saved.as_ref().map(|s| s.ids.clone()).unwrap_or_default(),
        options: saved.map(|s| s.options).unwrap_or_default(),
        browsers: pairing::vault_links(&root)
            .unwrap_or_default()
            .into_iter()
            .map(|(vault_id, peer)| Browser { vault_id, peer })
            .collect(),
    })
}

fn current(generation: u64) -> Result<std::sync::MutexGuard<'static, Session>> {
    let session = SESSION.lock().unwrap();
    if !enabled() || session.generation != generation {
        return Err(CANCELLED);
    }
    Ok(session)
}

#[tauri::command]
pub async fn local_enroll(
    app: AppHandle,
    credentials: Vec<Credential>,
    password: String,
    previous: String,
    options: Options,
    quick: Option<bool>,
) -> Result<()> {
    let generation = SESSION.lock().unwrap().generation;
    let password = Zeroizing::new(password);
    let previous = Zeroizing::new(previous);
    let root = storage::data_dir(&app).map_err(|_| UNAVAILABLE)?;
    tauri::async_runtime::spawn_blocking(move || {
        let device = device()?;
        drop(current(generation)?);
        if credentials.is_empty() || password.trim().chars().count() < 12 {
            return Err("shortPassword");
        }
        let old = saved()?;
        if let Some(old) = &old {
            recover(device, old, &previous, None)?;
        }
        let gate = if quick == Some(true) {
            modality().ok_or("promptFailed")?;
            Some(&Native as &dyn Presence)
        } else {
            None
        };
        if !options
            .editors
            .iter()
            .all(|key| options.browsers.contains(key))
        {
            return Err("unlinked");
        }
        if !options.browsers.is_empty() {
            let links = pairing::vault_links(&root).map_err(|_| UNAVAILABLE)?;
            if !options.browsers.iter().all(|key| {
                links
                    .iter()
                    .any(|(id, p)| &p.public_key == key && credentials.iter().any(|c| &c.id == id))
            }) {
                return Err("unlinked");
            }
        }
        let mut ids = Vec::new();
        let mut members = Vec::new();
        for c in credentials {
            drop(current(generation)?);
            if ids.contains(&c.id) {
                return Err(CHANGED);
            }
            let bytes = eligible(&root, &c.id)?;
            let file = checked(&bytes, &c.id)?;
            let key = file.authenticate(&c.password).map_err(|_| "wrongMaster")?;
            ids.push(c.id.clone());
            members.push(Member {
                id: c.id.clone(),
                stamp: file.stamp(),
                key: key.to_string(),
            });
        }
        install(
            device,
            gate,
            generation,
            Group { members, options },
            &password,
        )?;
        if let Some(old) = old {
            discard(&old);
        }
        Ok(())
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[derive(Serialize)]
pub struct Opened {
    ids: Vec<String>,
    added: Vec<String>,
}

#[tauri::command]
pub async fn local_open(
    app: AppHandle,
    password: String,
    unlock_request: Option<String>,
    quick: Option<bool>,
) -> Result<Opened> {
    let generation = SESSION.lock().unwrap().generation;
    let password = Zeroizing::new(password);
    let root = storage::data_dir(&app).map_err(|_| UNAVAILABLE)?;
    tauri::async_runtime::spawn_blocking(move || {
        drop(current(generation)?);
        let requested = match unlock_request.as_deref() {
            Some(token) => Some(crate::socket::unlock_scope(&root, token, false).ok_or(CANCELLED)?),
            None => None,
        };
        let commit = || match unlock_request.as_deref() {
            None => current(generation),
            Some(token) => crate::socket::with_unlock_scope(&root, token, true, |now| {
                if requested.as_ref() != Some(&now) {
                    return Err(CANCELLED);
                }
                current(generation)
            })
            .ok_or(CANCELLED)?,
        };
        // A visible confirmation can delegate only vaults already opened by this enrollment.
        if let Some(request) = requested.as_ref().filter(|r| r.edit && r.confirm) {
            let scope = &request.scope;
            let mut session = commit()?;
            if !session.open_for(&root, scope, true) {
                return Err(CANCELLED);
            }
            session.generation += 1;
            session.delegate(scope.clone());
            return Ok(Opened {
                ids: scope.ids(),
                added: vec![],
            });
        }
        let saved = saved()?.ok_or(CHANGED)?;
        let gate = (quick == Some(true)).then_some(&Native as &dyn Presence);
        let group = recover(device()?, &saved, &password, gate)?;
        if let Some(request) = &requested {
            if !request.scope.valid(&root, &group.options, request.edit) {
                return Err(CANCELLED);
            }
        }
        let mut session = commit()?;
        let mut ids = Vec::new();
        let mut added = Vec::new();
        for member in group.members {
            if !saved.ids.contains(&member.id)
                || requested
                    .as_ref()
                    .is_some_and(|r| !r.scope.contains(&member.id))
            {
                continue;
            }
            let Ok(bytes) = eligible(&root, &member.id) else {
                continue;
            };
            let Ok(file) = checked(&bytes, &member.id) else {
                continue;
            };
            if file.stamp() != member.stamp {
                continue;
            }
            if !open_vaults::is_open(&member.id) {
                if file.resume(&member.id, &member.key).is_err() {
                    continue;
                }
                autolock::opened(Some(&member.id));
                added.push(member.id.clone());
            }
            ids.push(member.id.clone());
        }
        if ids.is_empty() {
            return Err(CHANGED);
        }
        if session.options.as_ref() != Some(&group.options) {
            session.grants.clear();
            session.ids.clear();
        }
        session.options = Some(group.options);
        for id in &ids {
            if !session.ids.contains(id) {
                session.ids.push(id.clone());
            }
        }
        session.generation += 1;
        if let Some(request) = requested.filter(|r| r.edit) {
            let mut scope = request.scope;
            if ids.contains(&scope.members[0].0) {
                scope.members.retain(|(id, _)| ids.contains(id));
                session.delegate(scope);
            }
        }
        Ok(Opened { ids, added })
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub fn local_cancel() {
    SESSION.lock().unwrap().generation += 1;
    crate::socket::end_pick();
}

#[tauri::command(async)]
pub fn local_reset() -> Result<()> {
    let old = {
        let mut session = SESSION.lock().unwrap();
        session.generation += 1;
        session.grants.clear();
        session.options = None;
        session.ids.clear();
        let old = saved().ok().flatten();
        erase()?;
        old
    };
    open_vaults::close_all();
    if let Some(old) = old {
        discard(&old);
    }
    Ok(())
}

pub fn revoke(id: &str) -> std::result::Result<(), String> {
    if !cfg!(test) && secure_store::tier() != secure_store::Tier::Os {
        return Ok(());
    }
    let mut session = SESSION.lock().unwrap();
    // Also invalidate a first enrollment in flight, before it has written anything.
    session.generation += 1;
    session.grants.clear();
    let Some(mut old) = saved()? else {
        return Ok(());
    };
    if !old.ids.iter().any(|v| v == id) {
        return Ok(());
    }
    session.ids.retain(|v| v != id);
    if session.ids.is_empty() {
        session.options = None;
    }
    old.ids.retain(|v| v != id);
    if old.ids.is_empty() {
        erase()?;
        drop(session);
        discard(&old);
        Ok(())
    } else {
        Ok(save(&old)?)
    }
}

#[cfg(test)]
pub(crate) fn simulate_unlock(root: &Path, anchor: &str, peer: &str) {
    simulate_members(root, &[anchor, "family"], &[peer]);
}

#[cfg(test)]
pub(crate) fn simulate_members(root: &Path, members: &[&str], peers: &[&str]) {
    pairing::show_vault(Some(members[0]));
    let vaults: Vec<_> = members
        .iter()
        .map(|id| serde_json::json!({"id": id}))
        .collect();
    storage::set_meta(
        root,
        "vault.registry".into(),
        serde_json::json!({"vaults": vaults}),
    )
    .unwrap();
    local_flag(true);
    let options = Options {
        anchor: members[0].into(),
        browsers: peers.iter().map(|p| p.to_string()).collect(),
        editors: Vec::new(),
        until_quit: false,
    };
    let ids: Vec<_> = members.iter().map(|v| v.to_string()).collect();
    save(&Saved {
        blob: "opaque".into(),
        gate: None,
        ids: ids.clone(),
        options: options.clone(),
    })
    .unwrap();
    for id in members {
        open_vaults::testing::open(id);
    }
    let mut session = SESSION.lock().unwrap();
    session.grants.clear();
    session.options = Some(options);
    session.ids = ids;
}

#[cfg(test)]
pub(crate) fn simulate_editor(peer: &str) {
    SESSION
        .lock()
        .unwrap()
        .options
        .as_mut()
        .unwrap()
        .editors
        .push(peer.to_owned());
}

#[cfg(test)]
pub(crate) fn simulate_consent(root: &Path, peer: &str, link: u64) {
    let group = scope(root, link, peer, &[], false).unwrap();
    let mut session = SESSION.lock().unwrap();
    session.generation += 1;
    session.delegate(group);
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestDevice;
    impl Device for TestDevice {
        fn protect(&self, bytes: &[u8]) -> Result<String> {
            String::from_utf8(bytes.to_vec()).map_err(|_| UNAVAILABLE)
        }
        fn recover(&self, blob: &str) -> Result<Vec<u8>> {
            Ok(blob.as_bytes().to_vec())
        }
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "Requires a TPM, an interactive Windows session and approval of two Hello prompts"]
    fn windows_group_prompts_and_reopens_a_device_envelope() {
        let id = random_id().unwrap();
        let windows = windows::Windows;
        let run = || -> Result<()> {
            let secret = Native.authenticate(&id, true)?;
            let file = local::seal("test group", &secret).map_err(|_| UNAVAILABLE)?;
            let blob = windows.protect(&serde_json::to_vec(&file).unwrap())?;
            let result = windows.recover(&blob);
            windows.forget(&blob);
            assert!(windows.recover(&blob).is_err());
            let file = serde_json::from_slice(&result?).map_err(|_| UNAVAILABLE)?;
            let again = Native.authenticate(&id, false)?;
            let opened = local::open(&file, &again)
                .map_err(|_| UNAVAILABLE)?
                .ok_or(CHANGED)?;
            assert!(opened.as_str() == "test group");
            Ok(())
        };
        let result = run();
        Native.delete(&id);
        result.unwrap();
    }

    #[derive(Default)]
    struct TestGate {
        cancel: bool,
        lock: bool,
        changed: bool,
        deleted: std::cell::Cell<bool>,
    }

    impl Presence for TestGate {
        fn authenticate(&self, id: &str, _create: bool) -> Result<Zeroizing<String>> {
            assert!(valid_id(id));
            if self.cancel {
                return Err("promptCancelled");
            }
            if self.lock {
                closing(None);
            }
            Ok(Zeroizing::new(format!("fictional:{}:{id}", self.changed)))
        }
        fn delete(&self, id: &str) {
            assert!(valid_id(id));
            self.deleted.set(true);
        }
    }

    fn example_group() -> Group {
        Group {
            members: ["personal", "family", "work"]
                .into_iter()
                .map(|id| Member {
                    id: id.into(),
                    stamp: "example".into(),
                    key: "fictional key".into(),
                })
                .collect(),
            options: Options {
                browsers: vec!["personal link".into(), "family link".into()],
                ..Default::default()
            },
        }
    }

    fn generation() -> u64 {
        SESSION.lock().unwrap().generation
    }

    #[test]
    fn a_prompt_opens_the_same_group_and_never_falls_back_automatically() {
        let _guard = pairing::test_lock();
        local_flag(true);
        let gate = TestGate::default();
        let password = "test only password";
        install(
            &TestDevice,
            Some(&gate),
            generation(),
            example_group(),
            password,
        )
        .unwrap();
        let old = saved().unwrap().unwrap();
        assert!(has_quick_unlock());
        assert!(!old.blob.contains(password));
        assert!(!old.blob.contains("fictional key"));
        let opened = recover(&TestDevice, &old, "", Some(&gate)).unwrap();
        assert_eq!(opened.members.len(), 3);
        assert!(opened.options == example_group().options);
        let cancelled = TestGate {
            cancel: true,
            ..Default::default()
        };
        assert!(matches!(
            recover(&TestDevice, &old, password, Some(&cancelled)),
            Err("promptCancelled")
        ));
        let other = TestGate {
            changed: true,
            ..Default::default()
        };
        assert!(matches!(
            recover(&TestDevice, &old, password, Some(&other)),
            Err("promptFailed")
        ));
        assert!(matches!(
            recover(&TestDevice, &old, "wrong", None),
            Err("wrongPassword")
        ));
        assert_eq!(
            recover(&TestDevice, &old, password, None)
                .unwrap()
                .members
                .len(),
            3
        );
        let attempt = generation();
        let late = TestGate {
            lock: true,
            ..Default::default()
        };
        assert_eq!(
            install(&TestDevice, Some(&late), attempt, example_group(), password),
            Err(CANCELLED)
        );
        assert!(late.deleted.get());
        assert!(saved().unwrap().unwrap().gate == old.gate);
        let attempt = generation();
        assert!(recover(&TestDevice, &old, "", Some(&late)).is_ok());
        assert!(current(attempt).is_err());
        erase().unwrap();
        local_flag(false);
    }

    #[test]
    fn password_only_enrollments_do_not_inherit_single_vault_biometrics() {
        let _guard = pairing::test_lock();
        local_flag(true);
        install(
            &TestDevice,
            None,
            generation(),
            example_group(),
            "sample password",
        )
        .unwrap();
        let old = saved().unwrap().unwrap();
        assert!(!has_quick_unlock());
        assert!(recover(&TestDevice, &old, "", Some(&TestGate::default())).is_err());
        // The original Linux payload remains readable without a migration.
        let file: vault_crypto::PortableVault = serde_json::from_str(&old.blob).unwrap();
        let old = Saved {
            blob: serde_json::to_string(&file).unwrap(),
            ..old
        };
        assert!(recover(&TestDevice, &old, "sample password", None).is_ok());
        local_reset().unwrap();
        local_flag(false);
    }

    #[test]
    fn until_quit_overrides_only_the_groups_idle_timers() {
        let _guard = pairing::test_lock();
        local_flag(true);
        for id in ["personal", "family", "work"] {
            open_vaults::testing::open(id);
        }
        {
            let mut session = SESSION.lock().unwrap();
            session.options = Some(Options {
                until_quit: true,
                ..Default::default()
            });
            session.ids = vec!["personal".into(), "family".into()];
        }
        autolock::simulate_idle();
        assert!(open_vaults::is_open("personal"));
        assert!(open_vaults::is_open("family"));
        assert!(!open_vaults::is_open("work"));
        autolock::simulate_screen_lock();
        assert!(open_vaults::none());
        assert!(!keep_open("family"));
        local_flag(false);
    }

    #[test]
    fn only_the_approved_profile_can_use_an_open_group() {
        let _guard = pairing::test_lock();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let anchor = storage::ops::DEFAULT_VAULT_ID;
        open_vaults::testing::open("private");
        pairing::public_key(root).unwrap();
        let link = |label| {
            let key = vault_crypto::handshake::handshake_generate_keypair()
                .unwrap()
                .public_key;
            pairing::finish_link(root, &key, label).unwrap();
            assert!(pairing::complete_link(root, &key).unwrap());
            key
        };
        let approved = link("Personal");
        let other = link("Work");
        simulate_unlock(root, anchor, &approved);
        let accessible = |peer| with_edit_access(root, peer, 1, |_, ids| ids.to_vec());
        // An existing autofill approval must never acquire read or write access on upgrade.
        assert!(accessible(&approved).is_none());
        simulate_editor(&approved);
        assert!(accessible(&approved).is_none());
        simulate_consent(root, &approved, 1);
        assert_eq!(accessible(&approved).unwrap(), [anchor]);
        let own = scope(root, 1, &approved, &[], false).unwrap();
        assert!(permits_fill(root, &own, anchor));
        assert!(with_edit_access(root, &approved, 2, |_, _| ()).is_none());
        assert!(accessible(&other).is_none());
        assert!(ready_to_fill(root, &approved));
        assert!(!ready_to_fill(root, &other));
        assert!(!permits_fill(root, &own, "family"));
        assert!(!keep_open("family"));
        assert!(scope(root, 1, &other, &[], false).is_none());
        assert!(!permits_fill(root, &own, "private"));
        open_vaults::close(Some(anchor), false);
        assert!(open_vaults::is_open("family"));
        assert!(!permits_fill(root, &own, "family"));
        assert!(!ready_to_fill(root, &approved));
        assert!(accessible(&approved).is_none());
        open_vaults::testing::open(anchor);
        assert!(!ready_to_fill(root, &approved));
        assert!(accessible(&approved).is_none());
        local_reset().unwrap();
        simulate_unlock(root, anchor, &approved);
        assert!(ready_to_fill(root, &approved));
        simulate_editor(&approved);
        assert!(accessible(&approved).is_none());
        simulate_consent(root, &approved, 1);
        assert!(accessible(&approved).is_some());
        // The primary can disappear and return between two browser polls.
        let registry = storage::get_meta(root, pairing::VAULT_REGISTRY_KEY)
            .unwrap()
            .unwrap();
        storage::set_meta(
            root,
            pairing::VAULT_REGISTRY_KEY.into(),
            serde_json::json!({
                "vaults": [{"id": anchor, "hidden": {"at": 1, "into": "family", "blobHash": "copy"}}, {"id": "family"}]
            }),
        )
        .unwrap();
        assert!(open_vaults::is_open(anchor));
        assert!(!permits_fill(root, &own, anchor));
        assert!(approved_ids(root, &approved).is_none());
        storage::set_meta(root, pairing::VAULT_REGISTRY_KEY.into(), registry).unwrap();
        assert!(accessible(&approved).is_none());
        simulate_consent(root, &approved, 1);
        assert!(accessible(&approved).is_some());
        assert!(pairing::forget_peer_in(root, &approved, anchor).unwrap());
        assert!(!ready_to_fill(root, &approved));
        assert!(accessible(&approved).is_none());
        assert!(!permits_fill(root, &own, "family"));
        local_reset().unwrap();
        local_flag(false);
    }

    #[test]
    fn a_lock_cancel_or_flag_change_invalidates_an_unlock_in_flight() {
        let _guard = pairing::test_lock();
        local_flag(true);
        let before = SESSION.lock().unwrap().generation;
        local_cancel();
        assert!(current(before).is_err());
        let before = SESSION.lock().unwrap().generation;
        autolock::simulate_screen_lock();
        assert!(current(before).is_err());
        let before = SESSION.lock().unwrap().generation;
        open_vaults::close_all();
        assert!(current(before).is_err());
        let before = SESSION.lock().unwrap().generation;
        local_flag(false);
        assert!(current(before).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_changed_slot_removes_only_its_vault_and_stops_its_timer_override() {
        let _guard = pairing::test_lock();
        let options = Options {
            until_quit: true,
            anchor: "one".into(),
            browsers: vec!["browser".into()],
            editors: Vec::new(),
        };
        let ids = vec!["one".into(), "two".into()];
        save(&Saved {
            blob: "opaque".into(),
            gate: None,
            ids: ids.clone(),
            options: options.clone(),
        })
        .unwrap();
        {
            let mut session = SESSION.lock().unwrap();
            session.options = Some(options);
            session.ids = ids;
        }
        assert!(keep_open("two"));
        assert!(!keep_open("other"));
        let key = "vault.slotMark.two";
        secure_store::write(key, "old").unwrap();
        secure_store::secure_set(key.into(), "new".into()).unwrap();
        assert_eq!(saved().unwrap().unwrap().ids, ["one"]);
        assert!(keep_open("one"));
        assert!(!keep_open("two"));
        revoke("one").unwrap();
        assert!(saved().unwrap().is_none());
        assert!(!keep_open("one"));
        secure_store::erase(key).unwrap();
    }
}
