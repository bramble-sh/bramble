//! Lets the macOS AutoFill extension fill from the unlocked app, so a fill while Bramble is
//! unlocked asks for nothing, and one after it locks (by hand, auto-lock or quitting) asks again.
//!
//! The app listens on a socket in the App Group container. Every process the user runs can reach
//! that file, so the caller's code signature is checked from the socket's audit token before
//! anything is read, and only Bramble's own extension gets an answer. Answers come from the
//! index the browser link serves (`index_store`), one per open vault: one login's secret per
//! fetch, and for the sheet every open vault's logins, with no secrets. The VEK never leaves the app.
//!
//! The other way round, an unlock in the extension unlocks the app: the extension hands over the
//! key it just unwrapped, and the app takes it for its active vault, if locked, so a two-step sign-in's
//! password page fills without a second unlock. See docs/macos-credential-provider.md.

// macOS AutoFill: Windows and Linux build the module and call none of it.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use serde::{Deserialize, Serialize};

use crate::index_store::IndexEntry;

/// The extension, and only the extension, signed by us.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const EXTENSION_REQUIREMENT: &str = r#"anchor apple generic and identifier "app.bramble.desktop.autofill" and certificate leaf[subject.OU] = "BHGR3PP64J""#;

/// Short: a socket path is capped at 104 bytes, and the group container's path is long.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const SOCKET: &str = "fill";

/// A request is a few ids; anything bigger is not one.
const MAX_REQUEST: u32 = 4096;

#[derive(Deserialize, Debug)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Request {
    /// One login's secrets, for the login macOS or the sheet picked.
    Fetch { vault_id: String, id: String },
    /// Every open vault's logins with no secrets, for the sheet. With `vault_id`, that one's only.
    List { vault_id: Option<String> },
    /// The extension unlocked `vault_id`: its key, for the app to open that vault with.
    Unlock { vault_id: String, vek: String },
}

/// The app as a request finds it.
struct Snapshot {
    /// The vault the app shows, locked or not.
    active: Option<String>,
    /// What each open vault holds, by its id, in the order the sheet lists them.
    open: Vec<(String, Vec<IndexEntry>)>,
}

impl Snapshot {
    fn index(&self, vault_id: &str) -> Option<&[IndexEntry]> {
        let (_, index) = self.open.iter().find(|(id, _)| id == vault_id)?;
        Some(index)
    }
}

/// What answering asks of the app besides the reply.
#[derive(Debug, PartialEq)]
enum Effect {
    None,
    /// A secret went out, which counts as using its vault.
    Used {
        vault_id: String,
    },
    /// Unlock the app with the extension's key. The reply says whether it took.
    Unlock {
        vault_id: String,
        vek: String,
    },
}

#[derive(Serialize, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Reply {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    password: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    totp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    vaults: Option<Vec<VaultLogins>>,
}

/// One open vault's logins, for the sheet.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct VaultLogins {
    vault_id: String,
    logins: Vec<Login>,
}

/// A login as the sheet lists it: what it shows and matches on, never a secret.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Login {
    id: String,
    name: String,
    username: String,
    hostnames: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    host_rules: Vec<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    subdomain_match: Option<String>,
    has_password: bool,
    has_totp: bool,
}

/// Listen for the extension. Without a group container or a socket, AutoFill asks to unlock as
/// before, so a failure here is logged and nothing more.
#[cfg(target_os = "macos")]
pub fn start(app: tauri::AppHandle) {
    use std::{os::unix::net::UnixListener, time::Duration};

    let Ok(root) = crate::storage::data_dir(&app) else {
        return;
    };
    let Some(dir) = crate::autofill_provider::group_dir() else {
        return;
    };
    let path = dir.join(SOCKET);
    let bound = std::fs::create_dir_all(&dir).and_then(|()| match std::fs::remove_file(&path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => UnixListener::bind(&path),
    });
    let listener = match bound {
        Ok(l) => l,
        Err(e) => {
            log::warn!("[autofill] no fill socket at {}: {e}", path.display());
            return;
        }
    };
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let root = root.clone();
            let app = app.clone();
            std::thread::spawn(move || {
                let mut stream = stream;
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                let state = || Snapshot {
                    active: crate::pairing::open_vault_id(&root).ok().flatten(),
                    open: crate::autolock::open_by_use()
                        .into_iter()
                        .map(|vault| {
                            let index = crate::index_store::snapshot(&vault);
                            (vault, index)
                        })
                        .collect(),
                };
                let apply = |effect: &Effect| match effect {
                    Effect::None => true,
                    Effect::Used { vault_id } => {
                        crate::autolock::touch(vault_id);
                        true
                    }
                    Effect::Unlock { vault_id, vek } => unlock_app(&app, vault_id, vek),
                };
                let trusted = |s: &std::os::unix::net::UnixStream| {
                    let ok = crate::ipc::peer_satisfies(s, EXTENSION_REQUIREMENT);
                    if !ok {
                        log::warn!("[autofill] fill socket: caller is not Bramble's extension");
                    }
                    ok
                };
                if let Err(e) = serve(&mut stream, trusted, state, apply) {
                    log::warn!("[autofill] fill socket: {e}");
                }
            });
        }
    });
}

/// Open `vault_id`, the vault the app shows, with a key the extension unwrapped for it. The key
/// must open that vault's AutoFill copy, or it stays locked. The window then opens the vault as
/// after its own Touch ID, and its auto-lock counts from now.
#[cfg(target_os = "macos")]
fn unlock_app(app: &tauri::AppHandle, vault_id: &str, vek: &str) -> bool {
    use tauri::Emitter;

    // Checked again here: the window may have unlocked since the request was read.
    let vault = Some(vault_id.to_string());
    if crate::open_vaults::is_open(vault_id)
        || vault_crypto::unlock_with_vek(vek.to_string(), vault.clone()).is_err()
    {
        return false;
    }
    let opens = crate::autofill_provider::group_dir().is_some_and(|dir| {
        crate::autofill_provider::copy_opens(&dir, vault_id, |iv, ct| {
            vault_crypto::decrypt_with_vek(iv.to_string(), ct.to_string(), vault.clone()).is_ok()
        })
    });
    if !opens {
        // This vault only: another one may be open.
        crate::open_vaults::close(Some(vault_id), false);
        log::warn!("[autofill] the key AutoFill sent does not open its vault");
        return false;
    }
    crate::autolock::opened(Some(vault_id));
    crate::ssh_agent::unlocked_elsewhere();
    if let Err(e) = app.emit(AUTOFILL_UNLOCKED_EVENT, vault_id) {
        log::warn!("[autofill] unlock not delivered to the window: {e}");
    }
    true
}

/// Heard by the main window (src/auto-lock.ts).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const AUTOFILL_UNLOCKED_EVENT: &str = "vault://autofill-unlocked";

/// What to send back, and what else to do.
fn answer(request: Request, now: &Snapshot) -> (Reply, Effect) {
    let nothing = (Reply::default(), Effect::None);
    match request {
        // Only for the vault the app shows, and only a locked one: never switch vaults behind the
        // user's back, and never replace a key that is in use.
        Request::Unlock { vault_id, vek } => {
            if now.active.as_ref() == Some(&vault_id) && now.index(&vault_id).is_none() {
                (Reply::default(), Effect::Unlock { vault_id, vek })
            } else {
                nothing
            }
        }
        Request::Fetch { vault_id, id } => {
            let index = now.index(&vault_id).unwrap_or_default();
            match logins(index).find(|e| e.id == id) {
                Some(e) => (
                    Reply {
                        ok: true,
                        username: Some(e.username.clone()),
                        password: Some(e.password.to_string()),
                        totp: e.totp.as_deref().map(str::to_string),
                        ..Default::default()
                    },
                    Effect::Used { vault_id },
                ),
                None => nothing,
            }
        }
        Request::List { vault_id } => {
            let vaults: Vec<_> = now
                .open
                .iter()
                .filter(|(id, _)| vault_id.as_ref().is_none_or(|named| named == id))
                .map(|(id, index)| VaultLogins {
                    vault_id: id.clone(),
                    logins: logins(index).map(listed).collect(),
                })
                .collect();
            if vaults.is_empty() {
                return nothing;
            }
            (
                Reply {
                    ok: true,
                    vaults: Some(vaults),
                    ..Default::default()
                },
                Effect::None,
            )
        }
    }
}

fn logins(index: &[IndexEntry]) -> impl Iterator<Item = &IndexEntry> {
    index.iter().filter(|e| e.kind == "login")
}

fn listed(e: &IndexEntry) -> Login {
    Login {
        id: e.id.clone(),
        name: e.name.clone(),
        username: e.username.clone(),
        hostnames: e.hostnames.clone(),
        host_rules: e.host_rules.clone(),
        subdomain_match: e.subdomain_match.clone(),
        has_password: !e.password.is_empty(),
        has_totp: e.totp.as_deref().is_some_and(|t| !t.is_empty()),
    }
}

/// Answer one request on `stream`: nothing at all unless `trusted` accepts the caller. `state` is
/// read only after the request arrives, so an answer is never older than its question. `apply`
/// carries out the answer's effect; for an unlock, the reply says whether it took.
#[cfg(unix)]
fn serve(
    stream: &mut std::os::unix::net::UnixStream,
    trusted: impl Fn(&std::os::unix::net::UnixStream) -> bool,
    state: impl Fn() -> Snapshot,
    apply: impl FnOnce(&Effect) -> bool,
) -> std::io::Result<()> {
    use std::io::{Error, ErrorKind, Read, Write};

    if !trusted(stream) {
        return Ok(());
    }
    let mut len = [0u8; 4];
    stream.read_exact(&mut len)?;
    let len = u32::from_le_bytes(len);
    if len > MAX_REQUEST {
        return Err(Error::new(ErrorKind::InvalidData, "request too large"));
    }
    let mut body = vec![0u8; len as usize];
    stream.read_exact(&mut body)?;
    let request: Request =
        serde_json::from_slice(&body).map_err(|e| Error::new(ErrorKind::InvalidData, e))?;
    let (mut reply, effect) = answer(request, &state());
    let took = apply(&effect);
    if matches!(effect, Effect::Unlock { .. }) {
        reply.ok = took;
    }
    let body = serde_json::to_vec(&reply).map_err(|e| Error::new(ErrorKind::InvalidData, e))?;
    stream.write_all(&(body.len() as u32).to_le_bytes())?;
    stream.write_all(&body)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn login(id: &str, password: &str, totp: Option<&str>) -> IndexEntry {
        IndexEntry {
            id: id.into(),
            kind: "login".into(),
            name: format!("{id} name"),
            hostnames: vec!["github.com".into()],
            username: format!("{id}@example.com"),
            password: password.into(),
            totp: totp.map(Into::into),
            subdomain_match: Some("exact".into()),
            ..Default::default()
        }
    }

    fn index() -> Vec<IndexEntry> {
        vec![
            login("a", "pw-a", None),
            login("b", "pw-b", Some("JBSWY3DPEHPK3PXP")),
            IndexEntry {
                id: "card".into(),
                kind: "card".into(),
                password: "4111".into(),
                ..Default::default()
            },
        ]
    }

    fn unlocked_on(vault: &str) -> Snapshot {
        Snapshot {
            active: Some(vault.into()),
            open: vec![(vault.into(), index())],
        }
    }

    fn locked_on(vault: &str) -> Snapshot {
        Snapshot {
            active: Some(vault.into()),
            open: vec![],
        }
    }

    fn unlock(vault: &str) -> Request {
        Request::Unlock {
            vault_id: vault.into(),
            vek: "K".into(),
        }
    }

    fn fetch(vault: &str, id: &str) -> Request {
        Request::Fetch {
            vault_id: vault.into(),
            id: id.into(),
        }
    }

    #[test]
    fn a_fetch_from_the_open_vault_hands_over_that_login_and_counts_as_use() {
        let (reply, effect) = answer(fetch("v1", "b"), &unlocked_on("v1"));
        assert_eq!(
            reply,
            Reply {
                ok: true,
                username: Some("b@example.com".into()),
                password: Some("pw-b".into()),
                totp: Some("JBSWY3DPEHPK3PXP".into()),
                ..Default::default()
            }
        );
        assert_eq!(
            effect,
            Effect::Used {
                vault_id: "v1".into()
            }
        );
    }

    #[test]
    fn a_locked_app_answers_nothing() {
        assert_eq!(
            answer(fetch("v1", "a"), &locked_on("v1")),
            (Reply::default(), Effect::None)
        );
        let list = Request::List { vault_id: None };
        assert_eq!(
            answer(list, &locked_on("v1")),
            (Reply::default(), Effect::None)
        );
    }

    #[test]
    fn a_locked_vault_answers_nothing_while_another_is_open() {
        assert_eq!(
            answer(fetch("v2", "a"), &unlocked_on("v1")),
            (Reply::default(), Effect::None)
        );
        let list = Request::List {
            vault_id: Some("v2".into()),
        };
        assert_eq!(
            answer(list, &unlocked_on("v1")),
            (Reply::default(), Effect::None)
        );
    }

    #[test]
    fn an_unknown_id_or_a_card_answers_nothing() {
        assert_eq!(
            answer(fetch("v1", "zz"), &unlocked_on("v1")),
            (Reply::default(), Effect::None)
        );
        assert_eq!(
            answer(fetch("v1", "card"), &unlocked_on("v1")),
            (Reply::default(), Effect::None)
        );
    }

    #[test]
    fn the_list_is_the_open_vaults_logins_without_a_secret() {
        let (reply, effect) = answer(Request::List { vault_id: None }, &unlocked_on("v1"));
        assert_eq!(effect, Effect::None);
        assert!(reply.ok);
        let [VaultLogins { vault_id, logins }] = reply.vaults.as_deref().unwrap() else {
            panic!("one vault: {reply:?}");
        };
        assert_eq!(vault_id, "v1");
        assert_eq!(
            logins.iter().map(|l| l.id.as_str()).collect::<Vec<_>>(),
            ["a", "b"]
        );
        assert_eq!(
            logins[1],
            Login {
                id: "b".into(),
                name: "b name".into(),
                username: "b@example.com".into(),
                hostnames: vec!["github.com".into()],
                host_rules: vec![],
                subdomain_match: Some("exact".into()),
                has_password: true,
                has_totp: true,
            }
        );
        let wire = serde_json::to_string(&reply).unwrap();
        assert!(!wire.contains("pw-") && !wire.contains("JBSWY"), "{wire}");
    }

    #[test]
    fn the_list_answers_for_the_vault_it_names_when_that_one_is_open() {
        let list = Request::List {
            vault_id: Some("v1".into()),
        };
        assert!(answer(list, &unlocked_on("v1")).0.ok);
    }

    #[test]
    fn a_vault_open_in_the_background_answers_for_itself() {
        let mut now = unlocked_on("v1");
        let theirs = vec![login("a", "pw-family", None)];
        now.open.push(("v2".into(), theirs));
        let (reply, effect) = answer(fetch("v2", "a"), &now);
        assert_eq!(reply.password.as_deref(), Some("pw-family"));
        assert_eq!(
            effect,
            Effect::Used {
                vault_id: "v2".into()
            }
        );
        let list = Request::List {
            vault_id: Some("v2".into()),
        };
        assert_eq!(listed_in(list, &now), [("v2".to_string(), 1)]);
    }

    /// The vaults a list covers, and how many logins of each.
    fn listed_in(list: Request, now: &Snapshot) -> Vec<(String, usize)> {
        let vaults = answer(list, now).0.vaults.unwrap_or_default();
        vaults
            .into_iter()
            .map(|v| (v.vault_id, v.logins.len()))
            .collect()
    }

    #[test]
    fn the_list_covers_every_open_vault_in_the_order_given() {
        let mut now = unlocked_on("v1");
        now.open
            .push(("v2".into(), vec![login("a", "pw-family", None)]));
        let all = || Request::List { vault_id: None };
        let both = [("v1".to_string(), 2), ("v2".to_string(), 1)];
        assert_eq!(listed_in(all(), &now), both);
        // The one the app shows is locked: the one behind it still answers, for itself.
        now.open.remove(0);
        assert_eq!(listed_in(all(), &now), both[1..]);
    }

    #[test]
    fn an_unlock_opens_the_vault_on_screen_while_another_is_open() {
        let mut now = locked_on("v1");
        now.open.push(("v2".into(), vec![]));
        assert!(matches!(
            answer(unlock("v1"), &now).1,
            Effect::Unlock { vault_id, .. } if vault_id == "v1"
        ));
        assert_eq!(answer(unlock("v2"), &now).1, Effect::None);
    }

    #[test]
    fn an_unlock_in_autofill_unlocks_the_locked_app_on_that_vault() {
        assert_eq!(
            answer(unlock("v1"), &locked_on("v1")),
            (
                Reply::default(),
                Effect::Unlock {
                    vault_id: "v1".into(),
                    vek: "K".into()
                }
            )
        );
    }

    #[test]
    fn an_unlock_never_switches_vaults_or_replaces_a_key_in_use() {
        assert_eq!(
            answer(unlock("v2"), &locked_on("v1")),
            (Reply::default(), Effect::None)
        );
        assert_eq!(
            answer(unlock("v1"), &unlocked_on("v1")),
            (Reply::default(), Effect::None)
        );
        let nothing_open = Snapshot {
            active: None,
            open: vec![],
        };
        assert_eq!(
            answer(unlock("v1"), &nothing_open),
            (Reply::default(), Effect::None)
        );
    }

    #[cfg(unix)]
    mod wire {
        use super::*;
        use std::{
            io::{Read, Write},
            os::unix::net::UnixStream,
        };

        fn send(stream: &mut UnixStream, body: &[u8]) {
            stream
                .write_all(&(body.len() as u32).to_le_bytes())
                .unwrap();
            stream.write_all(body).unwrap();
        }

        fn received(stream: &mut UnixStream) -> Option<serde_json::Value> {
            let mut len = [0u8; 4];
            stream.read_exact(&mut len).ok()?;
            let mut body = vec![0u8; u32::from_le_bytes(len) as usize];
            stream.read_exact(&mut body).ok()?;
            serde_json::from_slice(&body).ok()
        }

        fn unlocked() -> Snapshot {
            unlocked_on("v1")
        }

        #[test]
        fn a_trusted_caller_gets_its_answer() {
            let (mut ours, mut theirs) = UnixStream::pair().unwrap();
            send(&mut theirs, br#"{"op":"fetch","vaultId":"v1","id":"a"}"#);
            let applied = std::cell::RefCell::new(None);
            serve(
                &mut ours,
                |_| true,
                unlocked,
                |e| {
                    applied.replace(Some(format!("{e:?}")));
                    true
                },
            )
            .unwrap();
            assert_eq!(
                applied.take().as_deref(),
                Some(r#"Used { vault_id: "v1" }"#)
            );
            drop(ours);
            let reply = received(&mut theirs).unwrap();
            assert_eq!(reply["ok"], true);
            assert_eq!(reply["password"], "pw-a");
        }

        #[test]
        fn an_untrusted_caller_gets_nothing_and_its_request_is_never_read() {
            let (mut ours, mut theirs) = UnixStream::pair().unwrap();
            send(&mut theirs, br#"{"op":"fetch","vaultId":"v1","id":"a"}"#);
            let asked = std::cell::Cell::new(false);
            let state = || {
                asked.set(true);
                unlocked()
            };
            let applied = std::cell::Cell::new(false);
            serve(
                &mut ours,
                |_| false,
                state,
                |_| {
                    applied.set(true);
                    true
                },
            )
            .unwrap();
            assert!(!asked.get());
            assert!(!applied.get());
            drop(ours);
            assert!(received(&mut theirs).is_none());
        }

        #[test]
        fn an_oversized_or_garbled_request_gets_nothing() {
            let (mut ours, mut theirs) = UnixStream::pair().unwrap();
            theirs.write_all(&(MAX_REQUEST + 1).to_le_bytes()).unwrap();
            assert!(serve(&mut ours, |_| true, unlocked, |_| true).is_err());
            drop(ours);
            assert!(received(&mut theirs).is_none());

            let (mut ours, mut theirs) = UnixStream::pair().unwrap();
            send(&mut theirs, b"{not json");
            assert!(serve(&mut ours, |_| true, unlocked, |_| true).is_err());
            drop(ours);
            assert!(received(&mut theirs).is_none());
        }

        #[test]
        fn an_unlock_replies_whether_the_app_took_the_key() {
            for took in [true, false] {
                let (mut ours, mut theirs) = UnixStream::pair().unwrap();
                send(&mut theirs, br#"{"op":"unlock","vaultId":"v1","vek":"K"}"#);
                let applied = std::cell::RefCell::new(None);
                serve(
                    &mut ours,
                    |_| true,
                    || locked_on("v1"),
                    |e| {
                        applied.replace(Some(format!("{e:?}")));
                        took
                    },
                )
                .unwrap();
                assert_eq!(
                    applied.take().as_deref(),
                    Some(r#"Unlock { vault_id: "v1", vek: "K" }"#)
                );
                drop(ours);
                assert_eq!(
                    received(&mut theirs).unwrap(),
                    serde_json::json!({ "ok": took })
                );
            }
        }

        #[cfg(target_os = "macos")]
        #[test]
        fn the_peer_check_reads_the_callers_signature() {
            let (ours, _theirs) = UnixStream::pair().unwrap();
            // Any signed code satisfies "always", so this proves the audit token resolved to code.
            assert!(crate::ipc::peer_satisfies(&ours, "always"));
            // This test binary is not our extension.
            assert!(!crate::ipc::peer_satisfies(&ours, EXTENSION_REQUIREMENT));
            assert!(!crate::ipc::peer_satisfies(&ours, "not a requirement"));
        }

        #[cfg(target_os = "macos")]
        #[test]
        fn the_requirements_parse() {
            use std::str::FromStr;
            security_framework::os::macos::code_signing::SecRequirement::from_str(
                EXTENSION_REQUIREMENT,
            )
            .unwrap();
        }
    }

    #[test]
    fn requests_parse_as_the_extension_sends_them() {
        let r: Request = serde_json::from_str(r#"{"op":"fetch","vaultId":"v1","id":"a"}"#).unwrap();
        assert!(matches!(r, Request::Fetch { vault_id, id } if vault_id == "v1" && id == "a"));
        let r: Request = serde_json::from_str(r#"{"op":"list"}"#).unwrap();
        assert!(matches!(r, Request::List { vault_id: None }));
        let r: Request =
            serde_json::from_str(r#"{"op":"unlock","vaultId":"v1","vek":"K"}"#).unwrap();
        assert!(matches!(r, Request::Unlock { vault_id, vek } if vault_id == "v1" && vek == "K"));
    }
}
