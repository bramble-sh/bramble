//! The autofill index the browser link and the quick-access panel answer from, one per open vault.
//!
//! Pushed by the main window on unlock, through `@core`'s existing `AutofillAdapter.setIndex`, and
//! dropped when its vault closes (`open_vaults`). Nothing new had to be invented for the desktop
//! to know what a vault holds.
//!
//! The index contains passwords, because that is what autofill needs at fill time; the
//! extension's background service worker holds the same thing for the same reason. What
//! matters is that a password never crosses the socket for a *query*: a lookup answers with
//! MatchSummary, which is id, name and a secondary line, and the secret is fetched separately
//! for one entry at the moment it is used. See docs/desktop-port.md.

use std::{
    collections::BTreeMap,
    fmt,
    ops::Deref,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;
use tauri_plugin_clipboard_manager::ClipboardExt;
use vault_crypto::{
    host_match::{fit_hosts, LoginHosts},
    vault_rows::rows_each,
};

use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::{autolock, open_vaults, pairing::VAULT_REGISTRY_KEY, storage, totp::Totp};

/// A password or 2FA key in the index: wiped when dropped, as a lock or a new index does, and never
/// printed. A copy handed out by `snapshot` is wiped the same way.
#[derive(Clone, Default, PartialEq, Eq, Deserialize, Zeroize, ZeroizeOnDrop)]
pub struct Secret(String);

impl Deref for Secret {
    type Target = str;

    fn deref(&self) -> &str {
        &self.0
    }
}

impl From<&str> for Secret {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("Secret(..)")
    }
}

/// One indexed login. Only the fields the link actually answers with are modelled; the rest of
/// what `@core` pushes is carried through `serde(default)` obscurity rather than mirrored,
/// so adding a field on the TS side does not break the desktop.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexEntry {
    #[serde(default)]
    pub id: String,
    /// "login", "card", ... Only logins are matched by hostname.
    #[serde(default, rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub hostnames: Vec<String>,
    #[serde(default)]
    pub host_rules: Vec<Option<String>>,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: Secret,
    #[serde(default)]
    pub totp: Option<Secret>,
    /// "exact" or "subdomain"; the macOS AutoFill sheet matches with it.
    #[serde(default)]
    pub subdomain_match: Option<String>,
    /// A card's network ("Visa"), for its icon in the quick-access panel. Not a secret: the list
    /// already shows it.
    #[serde(default)]
    pub brand: Option<String>,
    /// A login's passkeys, as far as the panel needs them: a login with no web address shows its
    /// relying party's icon. The private key in what `@core` pushes is dropped here.
    #[serde(default)]
    pub passkeys: Option<Vec<PasskeyRp>>,
}

/// The one part of a passkey the index keeps.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasskeyRp {
    #[serde(default)]
    pub rp_id: String,
}

/// Matches the extension's clipboard behaviour.
const CLEAR_AFTER: Duration = Duration::from_secs(30);

/// Bumped per copy, so only the most recent one schedules the clear that lands.
static COPY_GENERATION: AtomicU64 = AtomicU64::new(0);

/// What a query is allowed to answer with: no secret of any kind.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchSummary {
    /// The vault it is in. Two vaults can hold an entry with the same id.
    pub vault_id: String,
    pub id: String,
    pub name: String,
    /// The username for a login. Named to match `@core`'s MatchSummary so the extension can
    /// hand it straight to code that already renders one.
    pub secondary: String,
}

/// A quick-access result. Whether an entry has a 2FA code is not a secret: the panel shows the
/// copy shortcut for it, and the code is made only when that is used.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotlightMatch {
    #[serde(flatten)]
    pub summary: MatchSummary,
    pub has_totp: bool,
    /// The site whose built-in icon the panel shows for a login: its first web address's host,
    /// else its first passkey's relying party. See docs/entry-icons.md.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site: Option<String>,
    /// A card's network, whose icon the panel shows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brand: Option<String>,
}

/// A vault the panel's results are grouped under, as the app names and colours it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultLabel {
    pub id: String,
    pub name: String,
    /// A key into the theme's tints (@core's vault/vault-colors.ts), which checks it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

/// What a search found.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResults {
    /// In the order they are shown: each vault's together.
    pub matches: Vec<SpotlightMatch>,
    /// The vaults they are in, in that order, with more than one vault open. None with one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vaults: Option<Vec<VaultLabel>>,
}

/// The site a login is for, as `@core`'s `loginSite` reads it.
fn login_site(e: &IndexEntry) -> Option<String> {
    if e.kind != "login" {
        return None;
    }
    let rp = e.passkeys.iter().flatten().map(|p| p.rp_id.as_str());
    e.hostnames
        .iter()
        .map(String::as_str)
        .chain(rp)
        .find(|s| !s.is_empty())
        .map(str::to_string)
}

static INDEX: Mutex<BTreeMap<String, Vec<IndexEntry>>> = Mutex::new(BTreeMap::new());

pub fn set(vault: &str, entries: Vec<IndexEntry>) {
    let mut index = INDEX.lock().unwrap();
    // Checked under the lock `clear` takes: a push that arrives as its vault closes must not
    // bring the passwords back.
    if open_vaults::is_open(vault) {
        index.insert(vault.to_owned(), entries);
    }
}

pub fn clear(vault: &str) {
    INDEX.lock().unwrap().remove(vault);
}

pub fn clear_all() {
    INDEX.lock().unwrap().clear();
}

/// What a vault holds; nothing when it is locked.
pub fn snapshot(vault: &str) -> Vec<IndexEntry> {
    if !open_vaults::is_open(vault) {
        return Vec::new();
    }
    INDEX
        .lock()
        .unwrap()
        .get(vault)
        .cloned()
        .unwrap_or_default()
}

/// Whether an open vault holds an entry with this id.
pub fn has(vault: &str, id: &str) -> bool {
    open_vaults::is_open(vault)
        && INDEX
            .lock()
            .unwrap()
            .get(vault)
            .is_some_and(|entries| entries.iter().any(|e| e.id == id))
}

/// Put a result's password on the clipboard and dismiss the panel.
///
/// Done here rather than by handing the secret to the panel: the whole point of that webview
/// answering with metadata only is that a credential never reaches it, and routing a copy
/// through it to reach the clipboard would give that up for nothing.
///
/// Cleared after the same window the rest of the app uses. Best-effort, and it does not check
/// whether the clipboard is still ours first: reading it back needs a permission this app does
/// not otherwise want, and wiping something the user copied since would be the worse mistake.
#[tauri::command]
pub fn spotlight_copy_password(app: AppHandle, vault_id: String, id: String) -> Result<(), String> {
    if !open_vaults::is_open(&vault_id) {
        return Err("locked".into());
    }
    let entry = secret_for(&vault_id, &id).ok_or("unknown entry")?;
    if entry.password.is_empty() {
        return Err("no password".into());
    }
    autolock::touch(&vault_id);
    copy_for_a_while(&app, &entry.password)
}

/// Put a result's current 2FA code on the clipboard, made here from the index for the same reason
/// as the password copy, and cleared the same way.
#[tauri::command]
pub fn spotlight_copy_totp(app: AppHandle, vault_id: String, id: String) -> Result<(), String> {
    if !open_vaults::is_open(&vault_id) {
        return Err("locked".into());
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_secs();
    let code = totp_code(&vault_id, &id, now)?;
    autolock::touch(&vault_id);
    copy_for_a_while(&app, &code)
}

fn totp_code(vault: &str, id: &str, unix_secs: u64) -> Result<String, String> {
    let entry = secret_for(vault, id).ok_or("unknown entry")?;
    let totp = entry
        .totp
        .as_deref()
        .and_then(Totp::parse)
        .ok_or("no 2FA code")?;
    Ok(totp.code_at(unix_secs))
}

fn copy_for_a_while(app: &AppHandle, text: &str) -> Result<(), String> {
    app.clipboard()
        .write_text(text)
        .map_err(|e| format!("clipboard: {e}"))?;

    let generation = COPY_GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
    let handle = app.clone();
    thread::spawn(move || {
        thread::sleep(CLEAR_AFTER);
        // A later copy owns the clipboard now; clearing would wipe that instead.
        if COPY_GENERATION.load(Ordering::Relaxed) == generation {
            let _ = handle.clipboard().clear();
        }
    });
    Ok(())
}

/// A free-text search across every open vault, for the quick-access panel.
///
/// Metadata only, like every other read here: the panel lists what it finds and asks for a
/// secret only when the user acts on one, so a search never puts a credential in the webview.
///
/// Matching is a case-insensitive substring over the name, the username and the hostnames,
/// which is what someone typing "git" into a search field means. Ranked so a name match beats a
/// hostname match and a hostname beats a username: the name is what the user gave the entry, so
/// an entry called "GitHub" should not sit below one that merely happens to be registered
/// against a github.com page.
///
/// With more than one vault open each vault's results are together, and the vault with the best
/// match leads, since the first row is the one Return acts on. Alike, they go as
/// `autolock::open_by_use` lists them.
#[tauri::command]
pub fn spotlight_search(
    app: AppHandle,
    query: String,
    limit: u32,
    pick: Option<String>,
) -> SearchResults {
    let open = autolock::open_by_use();
    let mut results = if let Some(token) = pick {
        let Ok(root) = storage::data_dir(&app) else {
            return SearchResults::default();
        };
        let mut found = SearchResults::default();
        for vault in &open {
            let Some(host) = crate::socket::pick_host(&root, &token, vault) else {
                continue;
            };
            let needle = query.trim().to_ascii_lowercase();
            found.matches.extend(
                snapshot(vault)
                    .iter()
                    .filter(|e| {
                        e.kind == "login" && !e.hostnames.is_empty() && entry_allows_host(e, &host)
                    })
                    .filter(|e| {
                        e.name.to_ascii_lowercase().contains(&needle)
                            || e.username.to_ascii_lowercase().contains(&needle)
                    })
                    .map(|e| spotlight_match(vault, e)),
            );
        }
        found.matches.truncate(limit.min(100) as usize);
        found
    } else {
        search(&open, &query, limit)
    };
    if open.len() > 1 {
        let registry = storage::data_dir(&app)
            .and_then(|root| storage::ops::get_meta(&root, VAULT_REGISTRY_KEY))
            .ok()
            .flatten()
            .unwrap_or_default();
        results.vaults = Some(vault_labels(&registry, &results.matches));
    }
    results
}

/// The vaults `matches` are in, in their order, named as @core's vault/vault-registry.ts
/// `displayLabel` does.
fn vault_labels(registry: &Value, matches: &[SpotlightMatch]) -> Vec<VaultLabel> {
    let records = registry["vaults"].as_array().map_or(&[][..], Vec::as_slice);
    let mut labels: Vec<VaultLabel> = Vec::new();
    for vault in matches.iter().map(|m| &m.summary.vault_id) {
        if labels.iter().any(|l| l.id == *vault) {
            continue;
        }
        let at = records.iter().position(|r| r["id"] == **vault);
        let record = at.map_or(&Value::Null, |i| &records[i]);
        let label = record["label"].as_str().unwrap_or_default().trim();
        let number = record["number"].as_u64().or(at.map(|i| i as u64 + 1));
        labels.push(VaultLabel {
            id: vault.clone(),
            name: match number {
                Some(number) if label.is_empty() => format!("Vault {number}"),
                _ => label.to_owned(),
            },
            color: record["color"].as_str().map(str::to_owned),
        });
    }
    labels
}

/// `spotlight_search` over `open`, the open vaults in the order they are listed.
pub(crate) fn search(open: &[String], query: &str, limit: u32) -> SearchResults {
    let needle = query.trim().to_ascii_lowercase();
    if needle.is_empty() {
        return SearchResults::default();
    }
    let contains = |hay: &str| hay.to_ascii_lowercase().contains(&needle);
    // Lower rank sorts first.
    let rank = |e: &IndexEntry| {
        if contains(&e.name) {
            Some(0)
        } else if e.hostnames.iter().any(|h| contains(h)) {
            Some(1)
        } else if contains(&e.username) {
            Some(2)
        } else {
            None
        }
    };
    // Bound to a local so the guard outlives the borrows taken from it.
    let index = INDEX.lock().unwrap();
    let mut groups: Vec<(&str, Vec<(u8, &IndexEntry)>)> = open
        .iter()
        .filter(|vault| open_vaults::is_open(vault))
        .filter_map(|vault| {
            let entries = index.get(vault)?;
            let mut hits: Vec<_> = entries
                .iter()
                .filter_map(|e| rank(e).map(|r| (r, e)))
                .collect();
            hits.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.name.cmp(&b.1.name)));
            (!hits.is_empty()).then_some((vault.as_str(), hits))
        })
        .collect();
    // Stable, so vaults whose best matches are alike stay in the order given.
    groups.sort_by_key(|(_, hits)| hits[0].0);
    let shown = rows_each(groups.iter().map(|(_, h)| h.len() as u32).collect(), limit);
    let matches = groups
        .into_iter()
        .zip(shown)
        .flat_map(|((vault, hits), shown)| {
            hits.into_iter()
                .take(shown as usize)
                .map(move |(_, e)| spotlight_match(vault, e))
        })
        .collect();
    SearchResults {
        matches,
        vaults: None,
    }
}

fn spotlight_match(vault: &str, e: &IndexEntry) -> SpotlightMatch {
    SpotlightMatch {
        summary: MatchSummary {
            vault_id: vault.to_owned(),
            id: e.id.clone(),
            name: e.name.clone(),
            secondary: e.username.clone(),
        },
        has_totp: e.totp.as_deref().and_then(Totp::parse).is_some(),
        site: login_site(e),
        brand: e.brand.clone().filter(|_| e.kind == "card"),
    }
}

/// Whether the panel may fill this entry on `page`: the rules every app offers logins by.
pub fn entry_allows_host(entry: &IndexEntry, page: &str) -> bool {
    if entry.hostnames.is_empty() {
        return true;
    }
    let login = LoginHosts {
        hosts: entry.hostnames.clone(),
        rules: entry.host_rules.clone(),
        subdomain_match: entry.subdomain_match.clone(),
    };
    fit_hosts(vec![login], vec![page.to_string()], Vec::new())
        .iter()
        .any(Option::is_some)
}

/// `query`'s own, stricter rule: the same host, or one under it for a login that asks for that.
fn entry_is_for_host(entry: &IndexEntry, page: &str) -> bool {
    let rule = |i: usize| entry.host_rules.get(i).and_then(|r| r.as_deref());
    let hosts = || {
        entry
            .hostnames
            .iter()
            .map(|h| h.to_ascii_lowercase())
            .enumerate()
            .filter(|(_, h)| !h.is_empty())
    };
    if hosts().any(|(i, h)| rule(i) == Some("never") && page == h) {
        return false;
    }
    hosts().any(
        |(i, h)| match rule(i).or(entry.subdomain_match.as_deref()) {
            Some("never" | "extensionOnly") => false,
            Some("subdomain") => page == h || page.ends_with(&format!(".{h}")),
            _ => page == h,
        },
    )
}

/// A vault's logins registered against `hostname`, as metadata only.
///
/// Matching is exact on the indexed hostname. `@core` owns the real policy (registrable
/// domain, per-entry subdomain modes) and the desktop deliberately does not reimplement it:
/// a second matcher that disagreed with the first would be worse than a strict one.
pub fn query(vault: &str, hostname: &str) -> Vec<MatchSummary> {
    let needle = hostname.trim().to_ascii_lowercase();
    snapshot(vault)
        .into_iter()
        .filter(|e| e.kind == "login")
        .filter(|e| entry_is_for_host(e, &needle))
        .map(|e| MatchSummary {
            vault_id: vault.to_owned(),
            id: e.id,
            name: e.name,
            secondary: e.username,
        })
        .collect()
}

/// The secret for one entry of an open vault. Separate from `query` on purpose: this is the call
/// that hands over a credential, so it is the one that has to be tied to an explicit use.
pub fn secret_for(vault: &str, id: &str) -> Option<IndexEntry> {
    snapshot(vault).into_iter().find(|e| e.id == id)
}

// ---- commands ----

#[tauri::command]
pub fn link_set_index(vault_id: String, entries: Vec<IndexEntry>) {
    if crate::open_vaults::is_open(&vault_id) {
        set(&vault_id, entries);
        if !crate::open_vaults::is_open(&vault_id) {
            clear(&vault_id);
        }
    }
}

#[tauri::command]
pub fn link_clear_index(vault_id: String) {
    clear(&vault_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The index is one process-global value, shared with the socket tests that drive it
    /// through a real connection. Without this they overwrite each other's fixtures.
    use crate::pairing::test_lock;

    const VAULT: &str = "personal";

    /// The one vault open, holding `entries`.
    fn holds(entries: Vec<IndexEntry>) {
        open_vaults::close_all();
        open_vaults::testing::open(VAULT);
        set(VAULT, entries);
    }

    /// The one vault open, as the panel searches it.
    fn open() -> Vec<String> {
        vec![VAULT.into()]
    }

    fn find(query: &str) -> Vec<SpotlightMatch> {
        search(&open(), query, 10).matches
    }

    fn query(hostname: &str) -> Vec<MatchSummary> {
        super::query(VAULT, hostname)
    }

    fn secret_for(id: &str) -> Option<IndexEntry> {
        super::secret_for(VAULT, id)
    }

    fn login(id: &str, host: &str, user: &str) -> IndexEntry {
        IndexEntry {
            id: id.into(),
            kind: "login".into(),
            name: format!("{host} account"),
            hostnames: vec![host.into()],
            username: user.into(),
            password: "hunter2".into(),
            totp: None,
            subdomain_match: None,
            ..Default::default()
        }
    }
    #[test]
    fn search_finds_by_name_hostname_and_username() {
        let _g = crate::pairing::test_lock();
        holds(vec![
            IndexEntry {
                id: "a".into(),
                kind: "login".into(),
                name: "GitHub".into(),
                hostnames: vec!["github.com".into()],
                username: "hue".into(),
                ..Default::default()
            },
            IndexEntry {
                id: "b".into(),
                kind: "login".into(),
                name: "Work mail".into(),
                hostnames: vec!["mail.example.com".into()],
                username: "someone@github.example".into(),
                ..Default::default()
            },
        ]);

        // The name match must outrank the one that merely mentions github in a username: the
        // name is what the user gave the entry, so it is what they are typing at.
        let hits = find("github");
        assert_eq!(
            hits.iter()
                .map(|m| m.summary.id.as_str())
                .collect::<Vec<_>>(),
            ["a", "b"]
        );

        assert_eq!(find("HUE").len(), 1, "case-insensitive");
        assert_eq!(find("mail.example").len(), 1, "hostname substring");
    }

    #[test]
    fn search_answers_with_no_secrets() {
        // The panel renders these in a webview. A search must never be the thing that puts a
        // password there; that only happens when the user acts on a result.
        let _g = crate::pairing::test_lock();
        holds(vec![IndexEntry {
            id: "a".into(),
            kind: "login".into(),
            name: "GitHub".into(),
            username: "hue".into(),
            password: "hunter2".into(),
            totp: Some("otpauth://x".into()),
            ..Default::default()
        }]);

        let json = serde_json::to_string(&find("git")).unwrap();
        assert!(
            !json.contains("hunter2"),
            "password in a search answer: {json}"
        );
        assert!(!json.contains("otpauth"), "totp in a search answer: {json}");
    }

    #[test]
    fn search_says_which_results_have_a_2fa_code() {
        let _g = test_lock();
        let with = |id: &str, totp: Option<&str>| IndexEntry {
            id: id.into(),
            kind: "login".into(),
            name: format!("site {id}"),
            totp: totp.map(Secret::from),
            ..Default::default()
        };
        holds(vec![
            with("a", Some("JBSWY3DPEHPK3PXP")),
            with("b", None),
            with("c", Some("otpauth://hotp/X?secret=JBSWY3DPEHPK3PXP")),
        ]);

        let hits = find("site");
        let json = serde_json::to_value(&hits).unwrap();
        assert_eq!(json[0]["id"], "a");
        assert_eq!(json[0]["hasTotp"], true);
        // No code can be made from it, so no shortcut is offered.
        assert_eq!(json[1]["hasTotp"], false);
        assert_eq!(json[2]["hasTotp"], false);
        assert!(!json.to_string().contains("JBSWY3DPEHPK3PXP"));
    }

    #[test]
    fn a_2fa_code_is_made_from_the_index() {
        let _g = test_lock();
        holds(vec![
            IndexEntry {
                id: "a".into(),
                totp: Some("JBSWY3DPEHPK3PXP".into()),
                ..Default::default()
            },
            IndexEntry {
                id: "b".into(),
                ..Default::default()
            },
        ]);

        assert_eq!(totp_code(VAULT, "a", 59).as_deref(), Ok("996554"));
        assert!(totp_code(VAULT, "b", 59).is_err());
        assert!(totp_code(VAULT, "missing", 59).is_err());
    }

    #[test]
    fn search_is_bounded_and_empty_for_an_empty_query() {
        let _g = crate::pairing::test_lock();
        holds(
            (0..50)
                .map(|i| IndexEntry {
                    id: i.to_string(),
                    kind: "login".into(),
                    name: format!("site {i}"),
                    ..Default::default()
                })
                .collect(),
        );

        assert_eq!(search(&open(), "site", 8).matches.len(), 8);
        // An empty field lists nothing rather than everything: the panel opens empty, and
        // dumping the vault into it would be both useless and a shoulder-surfing surface.
        assert!(search(&open(), "   ", 8).matches.is_empty());
    }

    #[test]
    fn a_query_answers_with_no_secret() {
        let _g = test_lock();
        holds(vec![login("a", "github.com", "octocat")]);
        let hits = query("github.com");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].secondary, "octocat");
        // The type makes this structural rather than a promise, but assert it anyway: this is
        // the whole reason query and fetch are separate calls.
        let json = serde_json::to_string(&hits[0]).unwrap();
        assert!(
            !json.contains("hunter2"),
            "a query leaked a password: {json}"
        );
    }

    #[test]
    fn matching_is_case_insensitive_on_the_hostname() {
        let _g = test_lock();
        holds(vec![login("a", "GitHub.com", "octocat")]);
        assert_eq!(query("github.com").len(), 1);
        assert_eq!(query("  GITHUB.COM  ").len(), 1);
    }

    #[test]
    fn an_unrelated_host_matches_nothing() {
        let _g = test_lock();
        holds(vec![login("a", "github.com", "octocat")]);
        assert!(query("evil.example").is_empty());
        // Substrings must not match either, or evil-github.com would harvest github logins.
        assert!(query("hub.com").is_empty());
    }

    #[test]
    fn query_is_exact_by_default_and_for_base_domain() {
        let _g = test_lock();
        let mut base = login("b", "example.com", "octocat");
        base.host_rules = vec![Some("baseDomain".into())];
        holds(vec![login("a", "github.com", "octocat"), base]);

        assert_eq!(query("github.com").len(), 1);
        assert!(query("sub.github.com").is_empty());
        assert_eq!(query("example.com").len(), 1);
        assert!(query("sub.example.com").is_empty());
    }

    #[test]
    fn query_honors_never_and_extension_only_rules() {
        let _g = test_lock();
        let mut vetoed = login("v", "example.com", "octocat");
        vetoed.hostnames.push("admin.example.com".into());
        vetoed.host_rules = vec![Some("subdomain".into()), Some("never".into())];
        let mut ext_only = login("e", "ext.example", "octocat");
        ext_only.host_rules = vec![Some("extensionOnly".into())];
        holds(vec![vetoed, ext_only]);

        assert!(query("admin.example.com").is_empty());
        assert_eq!(query("app.example.com").len(), 1);
        assert!(query("ext.example").is_empty());
    }

    #[test]
    fn query_matches_subdomains_only_in_subdomain_mode() {
        let _g = test_lock();
        let mut by_rule = login("r", "rule.example", "octocat");
        by_rule.host_rules = vec![Some("subdomain".into())];
        let mut by_legacy = login("l", "legacy.example", "octocat");
        by_legacy.subdomain_match = Some("subdomain".into());
        let mut overridden = login("o", "host.example", "octocat");
        overridden.subdomain_match = Some("subdomain".into());
        overridden.host_rules = vec![Some("host".into())];
        holds(vec![by_rule, by_legacy, overridden]);

        assert_eq!(query("rule.example").len(), 1);
        assert_eq!(query("app.rule.example").len(), 1);
        assert_eq!(query("legacy.example").len(), 1);
        assert_eq!(query("app.legacy.example").len(), 1);
        assert_eq!(query("host.example").len(), 1);
        assert!(query("app.host.example").is_empty());
    }

    #[test]
    fn entry_allows_host_permits_subdomains_for_default_and_refuses_host_or_exact() {
        let default_gh = login("gh", "github.com", "octocat");
        assert!(entry_allows_host(&default_gh, "github.com"));
        assert!(entry_allows_host(&default_gh, "gist.github.com"));
        assert!(!entry_allows_host(&default_gh, "evil.com"));

        let mut base = login("b", "example.com", "octocat");
        base.host_rules = vec![Some("baseDomain".into())];
        assert!(entry_allows_host(&base, "sub.example.com"));

        let mut host_only = login("h", "github.com", "octocat");
        host_only.host_rules = vec![Some("host".into())];
        assert!(entry_allows_host(&host_only, "github.com"));
        assert!(!entry_allows_host(&host_only, "gist.github.com"));

        let mut exact_only = login("x", "github.com", "octocat");
        exact_only.subdomain_match = Some("exact".into());
        assert!(entry_allows_host(&exact_only, "github.com"));
        assert!(!entry_allows_host(&exact_only, "gist.github.com"));

        // The rest of the site, as in the extension, but never another tenant of a shared host.
        assert!(entry_allows_host(
            &login("s", "accounts.example.com", ""),
            "shop.example.com"
        ));
        assert!(!entry_allows_host(
            &login("t", "alice.github.io", ""),
            "bob.github.io"
        ));
        let mut nowhere = login("n", "", "");
        assert!(!entry_allows_host(&nowhere, "github.com"));
        nowhere.hostnames.clear();
        assert!(entry_allows_host(&nowhere, "github.com"));
    }

    #[test]
    fn only_logins_are_matched_by_hostname() {
        let _g = test_lock();
        let mut card = login("c", "github.com", "");
        card.kind = "card".into();
        holds(vec![card]);
        assert!(query("github.com").is_empty());
    }

    #[test]
    fn clearing_empties_the_index() {
        let _g = test_lock();
        holds(vec![login("a", "github.com", "octocat")]);
        clear(VAULT);
        assert!(query("github.com").is_empty());
        assert!(secret_for("a").is_none());
    }

    #[test]
    fn a_closing_vaults_passwords_and_2fa_keys_are_wiped() {
        fn wiped_when_dropped(_: &impl ZeroizeOnDrop) {}
        let _g = test_lock();
        holds(vec![IndexEntry {
            totp: Some("JBSWY3DPEHPK3PXP".into()),
            ..login("a", "github.com", "octocat")
        }]);
        let entry = secret_for("a").unwrap();
        wiped_when_dropped(&entry.password);
        wiped_when_dropped(entry.totp.as_ref().unwrap());
        open_vaults::close(Some(VAULT), false);
        assert!(INDEX.lock().unwrap().is_empty());
    }

    #[test]
    fn an_entry_never_prints_its_password_or_2fa_key() {
        let entry = IndexEntry {
            totp: Some("JBSWY3DPEHPK3PXP".into()),
            ..login("a", "github.com", "octocat")
        };
        let printed = format!("{entry:?}");
        assert!(printed.contains("octocat"), "{printed}");
        assert!(
            !printed.contains("hunter2") && !printed.contains("JBSWY3DPEHPK3PXP"),
            "{printed}"
        );
    }

    #[test]
    fn the_secret_is_reachable_only_by_id() {
        let _g = test_lock();
        holds(vec![login("a", "github.com", "octocat")]);
        assert_eq!(&*secret_for("a").unwrap().password, "hunter2");
        assert!(secret_for("nope").is_none());
    }

    #[test]
    fn search_names_the_site_or_network_whose_icon_the_panel_shows() {
        let _g = test_lock();
        let raw = r#"[
            {"id":"gh","type":"login","name":"GitHub","hostnames":["github.com"],
             "username":"u","password":"p"},
            {"id":"pk","type":"login","name":"Passkey only","hostnames":[],"username":"u",
             "password":"","passkeys":[{"rpId":"example.com","credentialId":"c",
             "privateKey":"PRIVATE-KEY-BYTES"}]},
            {"id":"visa","type":"card","name":"Personal card","brand":"Visa","number":"4111"}
        ]"#;
        holds(serde_json::from_str(raw).expect("the push parses"));
        let hit = |q: &str| find(q).remove(0);

        let gh = hit("GitHub");
        assert_eq!(
            (gh.site.as_deref(), gh.brand.as_deref()),
            (Some("github.com"), None)
        );
        let pk = hit("Passkey");
        assert_eq!(pk.site.as_deref(), Some("example.com"));
        let visa = hit("Personal");
        assert_eq!(
            (visa.site.as_deref(), visa.brand.as_deref()),
            (None, Some("Visa"))
        );

        // Keeping the relying party must not keep the key that came with it.
        let kept = format!("{:?}", snapshot(VAULT));
        assert!(
            !kept.contains("PRIVATE-KEY-BYTES"),
            "a passkey's key in the index: {kept}"
        );
    }

    /// Personal and Family open, each with these, and the vault and username of what `query` finds
    /// with Personal listed first.
    fn found_in_two(
        personal: Vec<IndexEntry>,
        family: Vec<IndexEntry>,
        query: &str,
        limit: u32,
    ) -> Vec<(String, String)> {
        holds(personal);
        open_vaults::testing::open("family");
        set("family", family);
        search(&[VAULT.into(), "family".into()], query, limit)
            .matches
            .into_iter()
            .map(|m| (m.summary.vault_id, m.summary.secondary))
            .collect()
    }

    fn rows(rows: &[(&str, &str)]) -> Vec<(String, String)> {
        rows.iter()
            .map(|(v, u)| (v.to_string(), u.to_string()))
            .collect()
    }

    #[test]
    fn a_search_covers_every_open_vault_with_each_ones_results_together() {
        let _g = test_lock();
        // The same ids in both, as a copied vault has.
        let both = |user: &str| {
            vec![
                login("a", "github.com", user),
                login("b", "github.com", &format!("{user}-work")),
            ]
        };
        assert_eq!(
            found_in_two(both("ama"), both("sam"), "github", 10),
            rows(&[
                (VAULT, "ama"),
                (VAULT, "ama-work"),
                ("family", "sam"),
                ("family", "sam-work")
            ])
        );
        assert_eq!(super::secret_for("family", "a").unwrap().username, "sam");
        assert_eq!(secret_for("a").unwrap().username, "ama");

        open_vaults::close(Some("family"), false);
        assert_eq!(find("github").len(), 2);
        open_vaults::close_all();
    }

    #[test]
    fn the_vault_with_the_best_match_leads() {
        let _g = test_lock();
        // Personal only has it in a username; Family has the site itself.
        let personal = vec![login("a", "example.com", "ama@github.example")];
        let family = vec![login("b", "github.com", "sam")];
        assert_eq!(
            found_in_two(personal, family, "github", 10),
            rows(&[("family", "sam"), (VAULT, "ama@github.example")])
        );
        open_vaults::close_all();
    }

    #[test]
    fn a_vault_with_many_matches_does_not_push_out_another() {
        let _g = test_lock();
        let many = (0..20)
            .map(|i| login(&i.to_string(), "github.com", &format!("ama{i:02}")))
            .collect();
        let found = found_in_two(many, vec![login("b", "github.com", "sam")], "github", 8);
        assert_eq!(found.len(), 8);
        assert_eq!(found[7], ("family".to_string(), "sam".to_string()));
        open_vaults::close_all();
    }

    #[test]
    fn results_are_grouped_under_the_names_and_colours_the_app_shows() {
        let _g = test_lock();
        holds(vec![login("a", "github.com", "ama")]);
        open_vaults::testing::open("family");
        set("family", vec![login("b", "github.com", "sam")]);
        let registry = serde_json::json!({ "vaults": [
            { "id": "old", "label": "Old" },
            { "id": "family", "label": " Family ", "color": "leaf" },
            { "id": VAULT, "label": "", "number": 7 },
        ] });
        let label = |id: &str, name: &str, color: Option<&str>| VaultLabel {
            id: id.into(),
            name: name.into(),
            color: color.map(str::to_owned),
        };
        let found = search(&["family".into(), VAULT.into()], "github", 10).matches;
        assert_eq!(
            vault_labels(&registry, &found),
            [
                label("family", "Family", Some("leaf")),
                label(VAULT, "Vault 7", None)
            ]
        );
        open_vaults::close_all();
    }

    #[test]
    fn a_push_that_arrives_after_its_vault_closed_is_dropped() {
        let _g = test_lock();
        holds(vec![login("a", "github.com", "ama")]);
        open_vaults::close(Some(VAULT), true);
        set(VAULT, vec![login("a", "github.com", "ama")]);
        assert!(INDEX.lock().unwrap().is_empty());
        // Nor does a vault that locked answer from what is still being cleared.
        holds(vec![login("a", "github.com", "ama")]);
        vault_crypto::lock();
        assert!(secret_for("a").is_none() && query("github.com").is_empty());
        assert!(find("github").is_empty());
        open_vaults::close_all();
    }

    #[test]
    fn an_unknown_entry_shape_does_not_break_the_index() {
        let _g = test_lock();
        // @core pushes more fields than this models. A new one must not make the whole push
        // fail, which would silently leave the link answering from a stale index.
        let raw = r#"[{"id":"a","type":"login","name":"n","hostnames":["x.test"],
                       "username":"u","password":"p","somethingNew":true}]"#;
        let parsed: Vec<IndexEntry> = serde_json::from_str(raw).expect("unknown fields ignored");
        assert_eq!(parsed.len(), 1);
    }
}
