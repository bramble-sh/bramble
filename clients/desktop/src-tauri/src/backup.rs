//! Cloud backups that do not need the vault key.
//!
//! Two facts about this platform shape the whole module.
//!
//! The webview cannot reach a backup provider at all: its origin is `tauri://localhost`, and no
//! S3 endpoint or WebDAV server sends that a CORS grant, so a `fetch` there fails before it hits
//! the network. Every request therefore leaves from this process.
//!
//! Given that, the credentials belong here too, in the OS credential store next to the sync
//! device identity (see `secure_store`), rather than wrapped under the vault key. That is what
//! makes a desktop backup *schedule* mean something: the app is tray-resident and the vault blob
//! is readable while locked, so the only thing that used to force "backups only while you happen
//! to have that vault unlocked" was the credential wrap. With it gone, each vault's timer is
//! honoured whether or not anything is unlocked.
//!
//! The trade, stated in docs/cloud-storage-backups.md: these credentials become OS-account
//! protected rather than master-password protected. What they reach is a bucket of ciphertext
//! (the backups stay sealed by the master password), and the same store already holds strictly
//! more powerful secrets. The plaintext never crosses into the webview: it goes in once at save
//! time and is used only here.

use std::collections::HashMap;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::{Deserialize, Serialize};
use tauri::ipc::{InvokeBody, Request};
use vault_crypto::sigv4::{sign_s3, S3Credentials, SignRequest};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::oauth::{self, Provider, TokenCache};
use crate::secure_store;

type Res<T> = Result<T, String>;

/// Credential-store accounts owned by this module. `secure_store` refuses these through its
/// generic commands, so the webview can neither read them back nor overwrite them.
pub const CREDS_PREFIX: &str = "backup.creds:";
fn account(vault_id: &str, target_id: &str) -> String {
    format!("{CREDS_PREFIX}{vault_id}:{target_id}")
}

/// How to authenticate one target's requests.
///
/// The first two read the secret from the credential store, which is the normal path. The
/// `*Inline` pair carries it in the call instead, for the machine that has no usable credential
/// store (a Linux session with no Secret Service): there the credentials stay wrapped under the
/// vault key and the webview unwraps them per run, exactly as the extension does. The request
/// still has to be sent from here, because the webview cannot reach a provider at all.
#[derive(Deserialize, Clone)]
// `rename_all` names the variants only; the inline variants' fields arrive camelCase too.
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AuthSpec {
    /// S3-compatible: SigV4, signed here with the stored secret.
    S3 { region: String },
    /// WebDAV: an `Authorization: Basic` header built here from the stored secret.
    Basic,
    /// SigV4 with credentials supplied by the caller (no credential store on this machine).
    S3Inline {
        region: String,
        access_key_id: String,
        secret_access_key: String,
    },
    /// Basic auth with credentials supplied by the caller (no credential store on this machine).
    BasicInline { username: String, password: String },
    /// Google Drive or Dropbox: a bearer minted here from the stored refresh token.
    OAuth { provider: Provider },
    /// The same, with the refresh token supplied by the caller (no credential store).
    OAuthInline {
        provider: Provider,
        #[serde(rename = "refreshToken")]
        refresh_token: String,
    },
}

impl AuthSpec {
    /// Whether this request's secret comes from the credential store, in which case the stored
    /// origin pin applies. An inline secret is the caller's own and needs no pin: it already had
    /// the credential before it called.
    fn uses_stored_secret(&self) -> bool {
        matches!(
            self,
            AuthSpec::S3 { .. } | AuthSpec::Basic | AuthSpec::OAuth { .. }
        )
    }
}

// Zeroized on drop, and no Debug: these are the only plaintext copies of a user's provider
// credential in this process, and they are handled while the vault they belong to may be locked.
#[derive(Deserialize, Zeroize, ZeroizeOnDrop)]
struct S3Secrets {
    #[serde(rename = "accessKeyId")]
    access_key_id: String,
    #[serde(rename = "secretAccessKey")]
    secret_access_key: String,
}

#[derive(Deserialize, Zeroize, ZeroizeOnDrop)]
struct BasicSecrets {
    username: String,
    password: String,
}

/// What the credential store holds for one target: the secret, and the ONE origin it may ever be
/// sent to.
///
/// The origin is the whole reason this record exists rather than a bare secret. Refusing to hand
/// the credential back to the webview (see `secure_store`'s reserved prefix) is worth nothing on
/// its own, because the webview also names the URL each request goes to: point it at
/// `https://attacker.example` and this process would attach `Authorization: Basic ...` and mail
/// the credential out. Pinning the origin at save time, inside an item the webview cannot read or
/// rewrite, is what actually contains it.
#[derive(Serialize, Deserialize)]
struct StoredCreds {
    /// `scheme://host[:port]`, from the endpoint or server URL the user configured.
    origin: String,
    /// The provider's secret fields, shape depending on the provider kind.
    secrets: serde_json::Value,
}

/// `scheme://host[:port]`, the comparison used for origin pinning. Not `Url::origin`, whose
/// serialisation differs for non-special schemes, and not the full URL: a target legitimately
/// addresses many paths under one origin.
fn origin_of(url: &reqwest::Url) -> String {
    match url.port() {
        Some(port) => format!(
            "{}://{}:{port}",
            url.scheme(),
            url.host_str().unwrap_or_default()
        ),
        None => format!("{}://{}", url.scheme(), url.host_str().unwrap_or_default()),
    }
}

/// Re-exported so the command's reply type reads where the command does. The sending itself,
/// and the two rules it keeps, live in `net`.
pub use crate::net::HttpReply;

/// `YYYYMMDDTHHMMSSZ`, the stamp SigV4 signs over and sends as `x-amz-date`.
fn amz_date() -> String {
    let now = time::OffsetDateTime::now_utc();
    format!(
        "{:04}{:02}{:02}T{:02}{:02}{:02}Z",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    )
}

/// The credentials a request will actually use, once it is settled where they came from. Held in
/// `Zeroizing` so the copies made on the way to the signer do not outlive the call in freed memory.
enum Resolved {
    S3 {
        region: String,
        access_key_id: Zeroizing<String>,
        secret_access_key: Zeroizing<String>,
    },
    Basic {
        username: Zeroizing<String>,
        password: Zeroizing<String>,
    },
}

/// Pick the credentials for this request, and enforce the origin pin when they are the stored
/// ones. An inline secret skips the pin deliberately: the caller already had that credential
/// before it called, so pinning it would restrict nothing that is not already lost.
fn resolve(auth: &AuthSpec, stored_json: Option<&str>, url: &reqwest::Url) -> Res<Resolved> {
    match auth {
        AuthSpec::OAuth { .. } | AuthSpec::OAuthInline { .. } => {
            return Err("an OAuth request takes a bearer, not a signature".into())
        }
        AuthSpec::S3Inline {
            region,
            access_key_id,
            secret_access_key,
        } => {
            return Ok(Resolved::S3 {
                region: region.clone(),
                access_key_id: Zeroizing::new(access_key_id.clone()),
                secret_access_key: Zeroizing::new(secret_access_key.clone()),
            })
        }
        AuthSpec::BasicInline { username, password } => {
            return Ok(Resolved::Basic {
                username: Zeroizing::new(username.clone()),
                password: Zeroizing::new(password.clone()),
            })
        }
        _ => {}
    }

    let stored_json = stored_json.ok_or("no stored credentials for this backup target")?;
    let stored: StoredCreds = serde_json::from_str(stored_json)
        .map_err(|e| format!("stored backup credentials unreadable: {e}"))?;
    // The one check that makes holding the credential here worth anything: it may only ever be
    // sent to the origin the user configured for this target.
    if origin_of(url) != stored.origin {
        return Err(format!(
            "refusing to authenticate a request to {}: this target's credentials are only for {}",
            origin_of(url),
            stored.origin
        ));
    }
    let secrets_json = stored.secrets.to_string();
    match auth {
        AuthSpec::S3 { region } => {
            let s: S3Secrets = serde_json::from_str(&secrets_json)
                .map_err(|e| format!("stored S3 credentials unreadable: {e}"))?;
            Ok(Resolved::S3 {
                region: region.clone(),
                access_key_id: Zeroizing::new(s.access_key_id.clone()),
                secret_access_key: Zeroizing::new(s.secret_access_key.clone()),
            })
        }
        _ => {
            let s: BasicSecrets = serde_json::from_str(&secrets_json)
                .map_err(|e| format!("stored WebDAV credentials unreadable: {e}"))?;
            Ok(Resolved::Basic {
                username: Zeroizing::new(s.username.clone()),
                password: Zeroizing::new(s.password.clone()),
            })
        }
    }
}

/// Turn an unauthenticated request into the exact one to send: the URL (with the canonical query
/// SigV4 signed, so the wire form and the signed form cannot diverge) and the full header list.
///
/// Separated from the sending so signing is testable with no network and no credential store.
fn prepare(
    auth: &AuthSpec,
    stored_json: Option<&str>,
    method: &str,
    url: &str,
    headers: Vec<(String, String)>,
    body: &[u8],
    stamp: &str,
) -> Res<(reqwest::Url, Vec<(String, String)>)> {
    let mut url = reqwest::Url::parse(url).map_err(|e| format!("backup url: {e}"))?;
    match resolve(auth, stored_json, &url)? {
        Resolved::S3 {
            region,
            access_key_id,
            secret_access_key,
        } => {
            // The Host header carries the port when it is not the scheme's default, and the
            // signature covers Host, so it has to be built the same way here.
            let host = match url.port() {
                Some(port) => format!("{}:{port}", url.host_str().unwrap_or_default()),
                None => url.host_str().unwrap_or_default().to_string(),
            };
            let query: Vec<(String, String)> = url
                .query_pairs()
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
            let signed = sign_s3(
                &SignRequest {
                    method,
                    host: &host,
                    uri_path: url.path(),
                    query: &query,
                    headers: &headers,
                    body,
                },
                &S3Credentials {
                    access_key_id: access_key_id.to_string(),
                    secret_access_key: secret_access_key.to_string(),
                    region,
                },
                "s3",
                stamp,
            );
            if signed.canonical_query.is_empty() {
                url.set_query(None);
            } else {
                url.set_query(Some(&signed.canonical_query));
            }
            Ok((url, signed.headers))
        }
        Resolved::Basic { username, password } => {
            let mut out = headers;
            let pair = Zeroizing::new(format!("{}:{}", *username, *password));
            out.push((
                "Authorization".to_string(),
                format!("Basic {}", B64.encode(pair.as_bytes())),
            ));
            Ok((url, out))
        }
    }
}

/// A stored OAuth target's secret: which provider it is for, and the refresh token.
#[derive(Deserialize, Zeroize, ZeroizeOnDrop)]
struct OAuthSecrets {
    #[zeroize(skip)]
    provider: Provider,
    #[serde(rename = "refreshToken")]
    refresh_token: String,
}

/// The provider and refresh token for an OAuth request, after the checks a stored secret gets:
/// the URL must be one of the provider's own API origins (hard-coded, never the caller's), and a
/// stored token must be that provider's. `None` for any other kind of auth.
fn oauth_refresh(
    auth: &AuthSpec,
    stored_json: Option<&str>,
    url: &reqwest::Url,
) -> Res<Option<(Provider, Zeroizing<String>)>> {
    let (provider, inline) = match auth {
        AuthSpec::OAuth { provider } => (*provider, None),
        AuthSpec::OAuthInline {
            provider,
            refresh_token,
        } => (*provider, Some(refresh_token)),
        _ => return Ok(None),
    };
    let allowed = oauth::meta(provider).api_origins;
    let origin = origin_of(url);
    if !allowed.contains(&origin.as_str()) {
        return Err(format!(
            "refusing to authenticate a request to {origin}: this target's credentials are only for {}",
            allowed.join(", ")
        ));
    }
    if let Some(token) = inline {
        return Ok(Some((provider, Zeroizing::new(token.clone()))));
    }
    let stored: StoredCreds =
        serde_json::from_str(stored_json.ok_or("no stored credentials for this backup target")?)
            .map_err(|e| format!("stored backup credentials unreadable: {e}"))?;
    let secrets: OAuthSecrets = serde_json::from_value(stored.secrets)
        .map_err(|e| format!("stored sign-in unreadable: {e}"))?;
    if secrets.provider != provider {
        return Err(format!(
            "refusing to authenticate a request for {provider:?}: these credentials are for {:?}",
            secrets.provider
        ));
    }
    Ok(Some((
        provider,
        Zeroizing::new(secrets.refresh_token.clone()),
    )))
}

fn with_bearer(mut headers: Vec<(String, String)>, token: &str) -> Vec<(String, String)> {
    headers.push(("Authorization".to_string(), format!("Bearer {token}")));
    headers
}

/// Why this auth can't stream an upload, if it can't. S3 signs its body, so it goes up in parts.
fn stream_refusal(auth: &AuthSpec) -> Option<&'static str> {
    matches!(auth, AuthSpec::S3 { .. } | AuthSpec::S3Inline { .. })
        .then_some("S3 uploads go up in parts")
}

fn token_url(p: Provider) -> String {
    // Debug builds only, for the desktop e2e's fake token endpoint.
    #[cfg(debug_assertions)]
    if let Ok(url) = std::env::var("BRAMBLE_E2E_OAUTH_TOKEN_URL") {
        return url;
    }
    oauth::meta(p).token_url.to_string()
}

fn account_url(p: Provider) -> String {
    // Debug builds only, for the desktop e2e's fake provider.
    #[cfg(debug_assertions)]
    if let Ok(url) = std::env::var("BRAMBLE_E2E_OAUTH_ACCOUNT_URL") {
        return url;
    }
    oauth::account_url(p).to_string()
}

/// A sign-in waiting for the user to approve the account it names. Its token stays in this
/// process until then: approved, it goes to the credential store under the target's account;
/// dropped, or replaced by a newer sign-in, it is gone.
struct PendingToken {
    /// Named by approve and drop, so they act on the sign-in the user was shown, never on a
    /// newer one that replaced it.
    id: String,
    vault_id: String,
    provider: Provider,
    refresh: Zeroizing<String>,
}

static PENDING_TOKEN: std::sync::Mutex<Option<PendingToken>> = std::sync::Mutex::new(None);

/// What a sign-in left: the account it names, and its token held here, or, with no credential
/// store, handed back once for the webview to seal under the vault key (the same fallback S3 and
/// WebDAV credentials take).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthSignedIn {
    pub id: String,
    pub account: String,
    pub held: bool,
    pub refresh_token: Option<String>,
}

fn hold_sign_in(
    tier: secure_store::Tier,
    vault_id: &str,
    provider: Provider,
    tokens: oauth::Tokens,
    account: String,
) -> OAuthSignedIn {
    let pending = &mut *PENDING_TOKEN.lock().unwrap();
    *pending = None;
    let id = oauth::random_state();
    if tier == secure_store::Tier::None {
        return OAuthSignedIn {
            id,
            account,
            held: false,
            refresh_token: Some(tokens.refresh.to_string()),
        };
    }
    *pending = Some(PendingToken {
        id: id.clone(),
        vault_id: vault_id.to_string(),
        provider,
        refresh: tokens.refresh,
    });
    OAuthSignedIn {
        id,
        account,
        held: true,
        refresh_token: None,
    }
}

/// The credential record an approved sign-in is kept as.
fn sign_in_record(provider: Provider, refresh: &str) -> Zeroizing<String> {
    Zeroizing::new(
        serde_json::json!({
            "origin": format!("oauth:{}", provider.id()),
            "secrets": { "provider": provider.id(), "refreshToken": refresh },
        })
        .to_string(),
    )
}

const SIGN_IN_GONE: &str = "That sign-in is gone. Connect again.";

/// Keep held sign-in `sign_in` for `vault_id` under `target_id`'s account. Naming another sign-in
/// leaves the held one where it is.
fn approve_sign_in(
    vault_id: &str,
    sign_in: &str,
    target_id: &str,
    write: impl FnOnce(&str, &str) -> Res<()>,
) -> Res<()> {
    let pending = {
        let mut held = PENDING_TOKEN.lock().unwrap();
        if held.as_ref().is_some_and(|p| p.id != sign_in) {
            return Err(SIGN_IN_GONE.into());
        }
        held.take()
    };
    let Some(pending) = pending.filter(|p| p.vault_id == vault_id) else {
        return Err(SIGN_IN_GONE.into());
    };
    let key = account(vault_id, target_id);
    write(&key, &sign_in_record(pending.provider, &pending.refresh))?;
    // A reconnect replaces the token, so the old one's access token goes too.
    TokenCache::global().evict(&key);
    Ok(())
}

async fn sign_in<F>(
    provider: Provider,
    token_url: String,
    open: F,
    wait: std::time::Duration,
) -> Res<oauth::Tokens>
where
    F: FnOnce(String) -> Res<()>,
{
    let (listener, redirect) = oauth::bind(provider).await?;
    let (verifier, challenge) = oauth::pkce();
    let state = oauth::random_state();
    open(oauth::authorize_url(
        provider, &redirect, &challenge, &state,
    ))?;
    let code = oauth::await_code(listener, &state, wait).await?;
    oauth::exchange(provider, &token_url, &code, &verifier, &redirect).await
}

/// Run a sign-in, replacing any still pending in `pending`: one abandoned in the browser would
/// otherwise hold its listener (and Dropbox's fixed port) until it timed out.
async fn connect_with<F>(
    pending: &std::sync::Mutex<Option<tokio::task::AbortHandle>>,
    provider: Provider,
    token_url: String,
    open: F,
    wait: std::time::Duration,
) -> Res<oauth::Tokens>
where
    F: FnOnce(String) -> Res<()> + Send + 'static,
{
    if let Some(previous) = pending.lock().unwrap().take() {
        previous.abort();
    }
    let task = tauri::async_runtime::spawn(sign_in(provider, token_url, open, wait));
    *pending.lock().unwrap() = Some(task.inner().abort_handle());
    task.await
        .map_err(|_| "Sign-in was replaced by a newer one.".to_string())?
}

/// The sign-in a newer one replaces.
static PENDING_SIGN_IN: std::sync::Mutex<Option<tokio::task::AbortHandle>> =
    std::sync::Mutex::new(None);

/// Sign in to a one-click provider in the system browser and ask it which account signed in. The
/// token waits here for `backup_oauth_approve`; it reaches the webview only on a machine with no
/// credential store. Main window only.
#[tauri::command]
pub async fn backup_oauth_connect(
    window: tauri::Window,
    vault_id: String,
    provider: Provider,
) -> Res<OAuthSignedIn> {
    if window.label() != crate::lifetime::MAIN {
        return Err("backups run from the main window only".into());
    }
    use tauri::Manager;
    let app = window.app_handle().clone();
    let open = move |url: String| -> Res<()> {
        // Debug builds only: the desktop e2e reads the consent URL instead of a browser opening.
        #[cfg(debug_assertions)]
        if let Ok(path) = std::env::var("BRAMBLE_E2E_OAUTH_URL_FILE") {
            return std::fs::write(path, url).map_err(|e| format!("sign-in url: {e}"));
        }
        crate::host_open::open_url(&app, &url).map_err(|e| format!("open the browser: {e}"))
    };
    let tokens = connect_with(
        &PENDING_SIGN_IN,
        provider,
        token_url(provider),
        open,
        std::time::Duration::from_secs(600),
    )
    .await?;
    let account = oauth::account(provider, &account_url(provider), &tokens.access).await?;
    Ok(hold_sign_in(
        secure_store::tier(),
        &vault_id,
        provider,
        tokens,
        account,
    ))
}

/// The user chose the account held sign-in `sign_in` names: keep its token for `target_id`.
#[tauri::command]
pub fn backup_oauth_approve(
    window: tauri::Window,
    vault_id: String,
    sign_in: String,
    target_id: String,
) -> Res<()> {
    if window.label() != crate::lifetime::MAIN {
        return Err("backups run from the main window only".into());
    }
    approve_sign_in(&vault_id, &sign_in, &target_id, secure_store::write)
}

/// Held sign-in `sign_in` was turned down, or replaced before it could be shown.
#[tauri::command]
pub fn backup_oauth_drop(window: tauri::Window, sign_in: String) -> Res<()> {
    if window.label() != crate::lifetime::MAIN {
        return Err("backups run from the main window only".into());
    }
    drop_sign_in(&sign_in);
    Ok(())
}

fn drop_sign_in(sign_in: &str) {
    let mut held = PENDING_TOKEN.lock().unwrap();
    if held.as_ref().is_some_and(|p| p.id == sign_in) {
        *held = None;
    }
}

/// Where a target's access token is cached: its credential account, or for an inline token
/// (no credential store) the target alone.
fn cache_key(auth: &AuthSpec, vault_id: &str, target_id: &str) -> String {
    match auth {
        AuthSpec::OAuthInline { .. } => format!("inline:{target_id}"),
        _ => account(vault_id, target_id),
    }
}

/// A request's final URL and headers: a bearer for OAuth, otherwise signed by `prepare`. `fresh`
/// mints a new token rather than reuse the cached one.
#[allow(clippy::too_many_arguments)]
async fn authenticate(
    auth: &AuthSpec,
    stored_json: Option<&str>,
    method: &str,
    url: &str,
    headers: Vec<(String, String)>,
    body: &[u8],
    key: &str,
    fresh: bool,
) -> Res<(reqwest::Url, Vec<(String, String)>)> {
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("backup url: {e}"))?;
    if let Some((provider, refresh)) = oauth_refresh(auth, stored_json, &parsed)? {
        let cache = TokenCache::global();
        if fresh {
            cache.evict(key);
        }
        let token = cache
            .bearer(key, provider, &token_url(provider), &refresh)
            .await?;
        return Ok((parsed, with_bearer(headers, &token)));
    }
    prepare(auth, stored_json, method, url, headers, body, &amz_date())
}

/// Event the main window listens for to evaluate every vault's schedule.
pub const TICK_EVENT: &str = "backup://tick";
// A cheap poke; the listener no-ops unless a target is due and its vault changed. The schedules
// themselves are daily at their most frequent, so the resolution only bounds how late a run is.
const TICK_MINUTES: u64 = 5;
// Not immediately at launch: the window has to mount its listener first, and a machine that just
// booted has better things to do for a moment.
const FIRST_TICK_SECONDS: u64 = 30;

/// Drive the schedule from this process rather than from a JS timer: the main window is usually
/// hidden (closing it hides it, see `lifetime`), and a hidden webview's timers are throttled by
/// the platform. A thread that sleeps is immune to that, and it is the piece that makes the app's
/// tray residency actually mean "your backups run".
pub fn start_ticker(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        use tauri::Emitter;
        std::thread::sleep(std::time::Duration::from_secs(FIRST_TICK_SECONDS));
        loop {
            if let Err(e) = app.emit(TICK_EVENT, ()) {
                log::warn!("backup tick not delivered: {e}");
            }
            std::thread::sleep(std::time::Duration::from_secs(TICK_MINUTES * 60));
        }
    });
}

// ---- commands ----

/// What a scheduled run did, into the app log.
///
/// The tick is emitted from here but the run happens in the webview, whose `console.warn` reaches
/// nobody: there is no JS log plugin, so a backup that runs with the window hidden and the vault
/// locked — which is the entire point of the feature — leaves no evidence anywhere a user could be
/// asked to look. This is the evidence.
///
/// Called even when nothing was due, because "it did nothing" and "it never ran" are otherwise
/// indistinguishable and have completely different causes. One short line per tick.
///
/// The summary is counts, vault ids and the provider's own error strings, the same material that
/// already went to the console. No URLs and no secrets.
#[tauri::command]
pub fn backup_run_report(summary: String, failed: bool) {
    if failed {
        log::warn!("scheduled backup: {summary}");
    } else {
        log::info!("scheduled backup: {summary}");
    }
}

/// Which credential store this machine offers, and therefore whether a backup can run while the
/// vault is locked. The caller turns it into a statement about behaviour, never into a question.
#[tauri::command]
pub fn backup_creds_tier() -> secure_store::Tier {
    secure_store::tier()
}

/// Store one target's secret fields, pinned to the origin they belong to. `origin` comes from the
/// endpoint or server URL the user just typed; requests to anywhere else are refused later.
#[tauri::command]
pub fn backup_creds_save(
    vault_id: String,
    target_id: String,
    origin: String,
    secrets: String,
) -> Res<()> {
    let parsed = reqwest::Url::parse(&origin).map_err(|e| format!("backup origin: {e}"))?;
    let record = StoredCreds {
        origin: origin_of(&parsed),
        secrets: serde_json::from_str(&secrets).map_err(|e| format!("backup credentials: {e}"))?,
    };
    let json = serde_json::to_string(&record).map_err(|e| format!("backup credentials: {e}"))?;
    secure_store::write(&account(&vault_id, &target_id), &json)
}

#[tauri::command]
pub fn backup_creds_remove(vault_id: String, target_id: String) -> Res<()> {
    secure_store::erase(&account(&vault_id, &target_id))
}

/// One authenticated request to a backup provider. The webview builds the request; the secret is
/// added here and never travels back, and only ever to the origin this target was saved with.
///
/// Main window only. A crate command is not gated by `capabilities/*.json` (those cover plugin
/// permissions), so without this check the always-on-top spotlight panel could drive it too, and
/// that window is deliberately the narrowest surface in the app.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn backup_send(
    window: tauri::Window,
    vault_id: String,
    target_id: String,
    auth: AuthSpec,
    method: String,
    url: String,
    headers: HashMap<String, String>,
    body: Option<Vec<u8>>,
    archive: Option<bool>,
) -> Res<tauri::ipc::Response> {
    let params = SendParams {
        vault_id,
        target_id,
        auth,
        method,
        url,
        headers,
        archive: archive.unwrap_or(false),
    };
    send(&window, params, body.unwrap_or_default())
        .await
        .map(crate::net::into_raw)
}

/// `backup_send`, with the body as raw IPC bytes instead of a JSON number array. A backup of a
/// vault with attachments is one archive of up to MAX_BACKUP_BYTES, which as a number array is
/// several hundred megabytes of JSON in the webview. A raw body leaves no JSON arguments, so the
/// rest of the request rides in one header, base64 because a URL or header value may not be
/// ASCII and a header must be.
#[tauri::command]
pub async fn backup_send_raw(
    window: tauri::Window,
    request: Request<'_>,
) -> Res<tauri::ipc::Response> {
    let InvokeBody::Raw(body) = request.body() else {
        return Err("expected a raw request body".into());
    };
    let encoded = request
        .headers()
        .get("x-bramble-request")
        .and_then(|v| v.to_str().ok())
        .ok_or("missing request parameters")?;
    let json = B64
        .decode(encoded)
        .map_err(|e| format!("request parameters: {e}"))?;
    let params: SendParams =
        serde_json::from_slice(&json).map_err(|e| format!("request parameters: {e}"))?;
    send(&window, params, body.clone())
        .await
        .map(crate::net::into_raw)
}

/// Open an upload whose body the webview then writes in chunks (see `stream.rs`): a backup too
/// large for one IPC message, to a provider with no way to upload in parts, which is WebDAV. The
/// secret is applied exactly as for `backup_send`, origin pin included. S3 is refused: its body
/// is signed, so it goes up in parts that each fit `backup_send_raw`.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn backup_stream_open(
    window: tauri::Window,
    vault_id: String,
    target_id: String,
    auth: AuthSpec,
    method: String,
    url: String,
    headers: HashMap<String, String>,
    size: u64,
) -> Res<u32> {
    if window.label() != crate::lifetime::MAIN {
        return Err("backups run from the main window only".into());
    }
    if let Some(why) = stream_refusal(&auth) {
        return Err(why.into());
    }
    let stored = if auth.uses_stored_secret() {
        Some(
            secure_store::read(&account(&vault_id, &target_id))?
                .ok_or("no stored credentials for this backup target")?,
        )
    } else {
        None
    };
    // Always a fresh token: a streamed upload's reply comes back through `stream.rs`, which has
    // no way to evict one the provider refused.
    let (url, headers) = authenticate(
        &auth,
        stored.as_deref(),
        &method,
        &url,
        headers.into_iter().collect(),
        &[],
        &cache_key(&auth, &vault_id, &target_id),
        true,
    )
    .await?;
    Ok(crate::stream::open_http(method, url, headers, size))
}

/// Everything about a backup request except its body.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendParams {
    vault_id: String,
    target_id: String,
    auth: AuthSpec,
    method: String,
    url: String,
    headers: HashMap<String, String>,
    /// The reply is a whole backup, which a restore downloads and which has no size limit. Any
    /// other reply is held to `net::REPLY_LIMIT`.
    #[serde(default)]
    archive: bool,
}

async fn send(window: &tauri::Window, p: SendParams, body: Vec<u8>) -> Res<HttpReply> {
    if window.label() != crate::lifetime::MAIN {
        return Err("backups run from the main window only".into());
    }
    let stored = if p.auth.uses_stored_secret() {
        Some(
            secure_store::read(&account(&p.vault_id, &p.target_id))?
                .ok_or("no stored credentials for this backup target")?,
        )
    } else {
        None
    };
    let key = cache_key(&p.auth, &p.vault_id, &p.target_id);
    let (url, headers) = authenticate(
        &p.auth,
        stored.as_deref(),
        &p.method,
        &p.url,
        p.headers.into_iter().collect(),
        &body,
        &key,
        false,
    )
    .await?;

    // The upload timeout rather than the API one: this is a vault backup over someone's home
    // connection, and it runs with nobody watching.
    let limit = if p.archive {
        u64::MAX
    } else {
        crate::net::REPLY_LIMIT
    };
    let reply = crate::net::send(
        &p.method,
        url,
        headers,
        body,
        crate::net::UPLOAD_TIMEOUT,
        limit,
    )
    .await?;
    // The provider refused the cached token: the caller's retry gets a fresh one.
    if reply.status == 401 {
        TokenCache::global().evict(&key);
    }
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;

    const STAMP: &str = "20260814T101112Z";

    /// A stored record: secrets plus the origin they are pinned to.
    fn stored(origin: &str, secrets: &str) -> String {
        format!(r#"{{"origin":"{origin}","secrets":{secrets}}}"#)
    }

    fn s3_secrets() -> String {
        stored(
            "https://s3.example.com",
            r#"{"accessKeyId":"AKIAIOSFODNN7EXAMPLE","secretAccessKey":"wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"}"#,
        )
    }

    fn header<'a>(headers: &'a [(String, String)], name: &str) -> &'a str {
        headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
            .unwrap_or_default()
    }

    #[test]
    fn credential_accounts_are_namespaced_per_vault_and_target() {
        assert_eq!(account("v1", "t1"), "backup.creds:v1:t1");
        assert!(account("v1", "t1").starts_with(CREDS_PREFIX));
    }

    /// The signature must match the same request signed by the shared core, and the URL that goes
    /// out must carry the canonical query that was signed, not the one the caller happened to write.
    #[test]
    fn s3_requests_are_signed_and_sent_with_the_canonical_query() {
        let (url, headers) = prepare(
            &AuthSpec::S3 {
                region: "us-west-002".into(),
            },
            Some(s3_secrets().as_str()),
            "GET",
            "https://s3.example.com/mybucket?prefix=bramble%2Fsub%20dir&list-type=2",
            vec![],
            b"",
            STAMP,
        )
        .unwrap();
        assert_eq!(url.query(), Some("list-type=2&prefix=bramble%2Fsub%20dir"));
        // Same vector as the TS signer and core-rust's own tests.
        assert!(header(&headers, "Authorization").ends_with(
            "Signature=12298afe7ab9cedfe97718ba079224eb453fea81f57fcd8912b6061d51281a1e"
        ));
        assert_eq!(header(&headers, "x-amz-date"), STAMP);
    }

    #[test]
    fn s3_signing_covers_a_non_default_port_in_the_host_header() {
        let signed_default = prepare(
            &AuthSpec::S3 {
                region: "us-east-1".into(),
            },
            Some(
                stored(
                    "https://minio.example.com",
                    r#"{"accessKeyId":"AKIA","secretAccessKey":"secret"}"#,
                )
                .as_str(),
            ),
            "GET",
            "https://minio.example.com/b/k",
            vec![],
            b"",
            STAMP,
        )
        .unwrap()
        .1;
        let signed_port = prepare(
            &AuthSpec::S3 {
                region: "us-east-1".into(),
            },
            Some(
                stored(
                    "https://minio.example.com:9000",
                    r#"{"accessKeyId":"AKIA","secretAccessKey":"secret"}"#,
                )
                .as_str(),
            ),
            "GET",
            "https://minio.example.com:9000/b/k",
            vec![],
            b"",
            STAMP,
        )
        .unwrap()
        .1;
        // The port is part of Host, so it must change the signature; a server that saw the
        // portless form would reject it.
        assert_ne!(
            header(&signed_default, "Authorization"),
            header(&signed_port, "Authorization")
        );
    }

    #[test]
    fn webdav_requests_get_a_basic_header_and_an_untouched_url() {
        let (url, headers) = prepare(
            &AuthSpec::Basic,
            Some(
                stored(
                    "http://localhost:8080",
                    r#"{"username":"admin","password":"Bramble-test-123"}"#,
                )
                .as_str(),
            ),
            "PROPFIND",
            "http://localhost:8080/remote.php/dav/files/admin/bramble/",
            vec![("Depth".into(), "1".into())],
            b"",
            STAMP,
        )
        .unwrap();
        assert_eq!(
            url.as_str(),
            "http://localhost:8080/remote.php/dav/files/admin/bramble/"
        );
        assert_eq!(
            header(&headers, "Authorization"),
            "Basic YWRtaW46QnJhbWJsZS10ZXN0LTEyMw=="
        );
        assert_eq!(header(&headers, "Depth"), "1");
    }

    #[test]
    fn unreadable_stored_credentials_are_an_error_not_a_panic() {
        let err = prepare(
            &AuthSpec::Basic,
            Some("not json"),
            "GET",
            "https://example.com/",
            vec![],
            b"",
            STAMP,
        )
        .unwrap_err();
        assert!(err.contains("backup credentials unreadable"), "{err}");
    }

    // The attack this whole arrangement exists to stop: the webview names the URL, so without a
    // pin it could ask for the credential to be attached to a request at its own server and read
    // it straight out of the log. Refusing to hand the secret back is not enough on its own.
    fn gdrive_stored() -> String {
        stored(
            "oauth:gdrive",
            r#"{"provider":"gdrive","refreshToken":"RT"}"#,
        )
    }

    #[test]
    fn oauth_requests_get_a_bearer_and_an_untouched_url() {
        let url = reqwest::Url::parse("https://www.googleapis.com/drive/v3/files?q=x").unwrap();
        let auth = AuthSpec::OAuth {
            provider: Provider::Gdrive,
        };
        let (provider, refresh) = oauth_refresh(&auth, Some(&gdrive_stored()), &url)
            .unwrap()
            .unwrap();
        assert_eq!(provider, Provider::Gdrive);
        assert_eq!(*refresh, "RT");
        let headers = with_bearer(vec![("Depth".into(), "1".into())], "AT");
        assert_eq!(header(&headers, "Authorization"), "Bearer AT");
        assert_eq!(header(&headers, "Depth"), "1");
        assert!(oauth_refresh(&AuthSpec::Basic, None, &url)
            .unwrap()
            .is_none());
    }

    #[test]
    fn an_oauth_token_is_refused_off_its_provider() {
        let auth = AuthSpec::OAuth {
            provider: Provider::Gdrive,
        };
        for url in [
            "https://attacker.example/collect",
            "https://www.googleapis.com.attacker.example/x",
            "http://www.googleapis.com/x",
            "https://api.dropboxapi.com/2/files/list_folder",
        ] {
            let url = reqwest::Url::parse(url).unwrap();
            let err = oauth_refresh(&auth, Some(&gdrive_stored()), &url).unwrap_err();
            assert!(err.contains("refusing"), "{url}: {err}");
        }
        let inline = AuthSpec::OAuthInline {
            provider: Provider::Gdrive,
            refresh_token: "RT".into(),
        };
        let url = reqwest::Url::parse("https://attacker.example/x").unwrap();
        assert!(oauth_refresh(&inline, None, &url)
            .unwrap_err()
            .contains("refusing"));
    }

    #[test]
    fn a_stored_token_for_another_provider_is_refused() {
        let url = reqwest::Url::parse("https://www.googleapis.com/drive/v3/files").unwrap();
        let dropbox = stored(
            "oauth:dropbox",
            r#"{"provider":"dropbox","refreshToken":"RT"}"#,
        );
        let err = oauth_refresh(
            &AuthSpec::OAuth {
                provider: Provider::Gdrive,
            },
            Some(&dropbox),
            &url,
        )
        .unwrap_err();
        assert!(err.contains("refusing"), "{err}");
    }

    #[test]
    fn oauth_auth_reads_the_json_the_webview_sends() {
        let a: AuthSpec = serde_json::from_str(r#"{"kind":"oAuth","provider":"gdrive"}"#).unwrap();
        assert!(matches!(
            a,
            AuthSpec::OAuth {
                provider: Provider::Gdrive
            }
        ));
        let b: AuthSpec = serde_json::from_str(
            r#"{"kind":"oAuthInline","provider":"dropbox","refreshToken":"RT"}"#,
        )
        .unwrap();
        assert!(
            matches!(b, AuthSpec::OAuthInline { provider: Provider::Dropbox, ref refresh_token } if refresh_token == "RT")
        );
    }

    #[test]
    fn oauth_streams_are_allowed() {
        assert!(stream_refusal(&AuthSpec::OAuth {
            provider: Provider::Gdrive
        })
        .is_none());
        assert!(stream_refusal(&AuthSpec::Basic).is_none());
        assert!(stream_refusal(&AuthSpec::S3 { region: "r".into() }).is_some());
    }

    #[test]
    fn oauth_is_never_signed_as_basic() {
        let err = prepare(
            &AuthSpec::OAuth {
                provider: Provider::Gdrive,
            },
            Some(&gdrive_stored()),
            "GET",
            "https://www.googleapis.com/drive/v3/files",
            vec![],
            b"",
            STAMP,
        )
        .unwrap_err();
        assert!(err.contains("bearer"), "{err}");
    }

    /// An `open` that plays the provider: sends the browser back with `code` for the URL's state.
    fn redirecting(code: &'static str) -> impl FnOnce(String) -> Res<()> + Send + 'static {
        move |url: String| {
            let url = reqwest::Url::parse(&url).unwrap();
            let q: HashMap<String, String> = url.query_pairs().into_owned().collect();
            let addr = q["redirect_uri"]
                .trim_start_matches("http://")
                .trim_end_matches('/')
                .to_string();
            let target = format!("/?state={}&code={code}", q["state"]);
            tauri::async_runtime::spawn(async move {
                crate::oauth::test_support::get(&addr, &target).await
            });
            Ok(())
        }
    }

    #[test]
    fn connect_with_returns_the_refresh_token() {
        let (token_url, seen) = crate::oauth::test_support::fake_token_server(vec![(
            200,
            r#"{"access_token":"AT","refresh_token":"RT"}"#,
        )]);
        let pending = std::sync::Mutex::new(None);
        let tokens = tauri::async_runtime::block_on(connect_with(
            &pending,
            Provider::Gdrive,
            token_url,
            redirecting("C9"),
            std::time::Duration::from_secs(5),
        ))
        .unwrap();
        assert_eq!(*tokens.refresh, "RT");
        assert_eq!(*tokens.access, "AT");
        assert!(seen.lock().unwrap()[0].contains("code=C9"));
    }

    #[test]
    fn a_second_connect_replaces_the_first() {
        let (token_url, _) = crate::oauth::test_support::fake_token_server(vec![(
            200,
            r#"{"access_token":"AT","refresh_token":"RT2"}"#,
        )]);
        let pending = std::sync::Arc::new(std::sync::Mutex::new(None));
        tauri::async_runtime::block_on(async {
            let first_pending = pending.clone();
            let first = tauri::async_runtime::spawn(async move {
                connect_with(
                    &first_pending,
                    Provider::Gdrive,
                    "http://127.0.0.1:9/".into(),
                    |_| Ok(()),
                    std::time::Duration::from_secs(30),
                )
                .await
            });
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            let second = connect_with(
                &pending,
                Provider::Gdrive,
                token_url,
                redirecting("C"),
                std::time::Duration::from_secs(5),
            )
            .await;
            assert_eq!(*second.unwrap().refresh, "RT2");
            let Err(err) = first.await.unwrap() else {
                panic!("the first sign-in should have been replaced")
            };
            assert!(err.contains("replaced"), "{err}");
        });
    }

    #[test]
    fn a_busy_dropbox_port_fails_fast() {
        let _port = crate::oauth::test_support::DROPBOX_PORT
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _held = std::net::TcpListener::bind(("127.0.0.1", 53682));
        let pending = std::sync::Mutex::new(None);
        let started = std::time::Instant::now();
        let Err(err) = tauri::async_runtime::block_on(connect_with(
            &pending,
            Provider::Dropbox,
            "http://127.0.0.1:9/".into(),
            |_| Ok(()),
            std::time::Duration::from_secs(30),
        )) else {
            panic!("the sign-in should fail while 53682 is held")
        };
        assert!(err.contains("Port 53682 is in use"), "{err}");
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    /// Held by every test that touches the process-wide held sign-in.
    static HELD: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn tokens(refresh: &str) -> oauth::Tokens {
        oauth::Tokens {
            refresh: Zeroizing::new(refresh.into()),
            access: Zeroizing::new("AT".into()),
        }
    }

    #[test]
    fn a_sign_in_is_kept_only_once_approved_and_only_for_its_vault() {
        let _g = HELD.lock().unwrap_or_else(|e| e.into_inner());
        let signed = hold_sign_in(
            secure_store::Tier::Os,
            "v1",
            Provider::Gdrive,
            tokens("RT"),
            "alice@example.com".into(),
        );
        assert!(signed.held && signed.refresh_token.is_none());
        assert_eq!(signed.account, "alice@example.com");

        let mut written = Vec::new();
        approve_sign_in("v1", &signed.id, "t1", |key, json| {
            written.push((key.to_string(), json.to_string()));
            Ok(())
        })
        .unwrap();
        assert_eq!(written.len(), 1);
        assert_eq!(written[0].0, account("v1", "t1"));
        let record: serde_json::Value = serde_json::from_str(&written[0].1).unwrap();
        assert_eq!(record["origin"], "oauth:gdrive");
        assert_eq!(record["secrets"]["provider"], "gdrive");
        assert_eq!(record["secrets"]["refreshToken"], "RT");

        // Once only, and never for another vault's targets.
        let nothing = |_: &str, _: &str| -> Res<()> { panic!("nothing is held") };
        assert!(approve_sign_in("v1", &signed.id, "t1", nothing).is_err());
        let again = hold_sign_in(
            secure_store::Tier::Os,
            "v1",
            Provider::Gdrive,
            tokens("RT"),
            "a".into(),
        );
        assert!(approve_sign_in("v2", &again.id, "t1", nothing).is_err());
        assert!(approve_sign_in("v1", &again.id, "t1", nothing).is_err());
    }

    #[test]
    fn approving_or_dropping_a_replaced_sign_in_leaves_the_newer_one() {
        let _g = HELD.lock().unwrap_or_else(|e| e.into_inner());
        let shown = hold_sign_in(
            secure_store::Tier::Os,
            "v1",
            Provider::Gdrive,
            tokens("SHOWN"),
            "alice@example.com".into(),
        );
        let newer = hold_sign_in(
            secure_store::Tier::Os,
            "v1",
            Provider::Gdrive,
            tokens("NEWER"),
            "mallory@example.com".into(),
        );
        assert_ne!(shown.id, newer.id);
        let nothing = |_: &str, _: &str| -> Res<()> { panic!("not the one shown") };
        assert!(approve_sign_in("v1", &shown.id, "t1", nothing).is_err());
        drop_sign_in(&shown.id);
        let mut kept = String::new();
        approve_sign_in("v1", &newer.id, "t1", |_, json| {
            kept = json.to_string();
            Ok(())
        })
        .unwrap();
        assert!(kept.contains("NEWER"), "{kept}");

        let held = hold_sign_in(
            secure_store::Tier::Os,
            "v1",
            Provider::Gdrive,
            tokens("RT"),
            "a".into(),
        );
        drop_sign_in(&held.id);
        assert!(approve_sign_in("v1", &held.id, "t1", nothing).is_err());
    }

    #[test]
    fn a_newer_sign_in_replaces_the_held_one() {
        let _g = HELD.lock().unwrap_or_else(|e| e.into_inner());
        hold_sign_in(
            secure_store::Tier::Os,
            "v1",
            Provider::Gdrive,
            tokens("OLD"),
            "a".into(),
        );
        let new = hold_sign_in(
            secure_store::Tier::Os,
            "v1",
            Provider::Dropbox,
            tokens("NEW"),
            "b".into(),
        );
        let mut kept = String::new();
        approve_sign_in("v1", &new.id, "t1", |_, json| {
            kept = json.to_string();
            Ok(())
        })
        .unwrap();
        assert!(
            kept.contains("NEW") && kept.contains("oauth:dropbox"),
            "{kept}"
        );
    }

    #[test]
    fn an_approved_sign_in_drops_the_access_token_cached_for_its_target() {
        let (token_url, seen) = crate::oauth::test_support::fake_token_server(vec![
            (200, r#"{"access_token":"OLD-AT","expires_in":3600}"#),
            (200, r#"{"access_token":"NEW-AT","expires_in":3600}"#),
        ]);
        let key = account("v-evict", "t-evict");
        let bearer = || {
            tauri::async_runtime::block_on(TokenCache::global().bearer(
                &key,
                Provider::Gdrive,
                &token_url,
                "RT",
            ))
            .unwrap()
            .to_string()
        };
        assert_eq!(bearer(), "OLD-AT");
        assert_eq!(bearer(), "OLD-AT");
        {
            let _g = HELD.lock().unwrap_or_else(|e| e.into_inner());
            let signed = hold_sign_in(
                secure_store::Tier::Os,
                "v-evict",
                Provider::Gdrive,
                tokens("RT2"),
                "a".into(),
            );
            approve_sign_in("v-evict", &signed.id, "t-evict", |_, _| Ok(())).unwrap();
        }
        assert_eq!(bearer(), "NEW-AT");
        assert_eq!(seen.lock().unwrap().len(), 2);
    }

    #[test]
    fn without_a_credential_store_a_sign_in_is_handed_back_and_not_held() {
        let _g = HELD.lock().unwrap_or_else(|e| e.into_inner());
        hold_sign_in(
            secure_store::Tier::Os,
            "v1",
            Provider::Gdrive,
            tokens("OLD"),
            "a".into(),
        );
        let handed = hold_sign_in(
            secure_store::Tier::None,
            "v1",
            Provider::Gdrive,
            tokens("RT"),
            "alice@example.com".into(),
        );
        assert!(!handed.held);
        assert_eq!(handed.refresh_token.as_deref(), Some("RT"));
        assert!(approve_sign_in("v1", &handed.id, "t1", |_, _| panic!("nothing is held")).is_err());
    }

    #[test]
    fn a_credential_is_refused_for_any_origin_but_its_own() {
        for (label, url) in [
            ("attacker host", "https://attacker.example/collect"),
            ("same host, other scheme", "http://cloud.example.com/dav/"),
            (
                "same host, other port",
                "https://cloud.example.com:8443/dav/",
            ),
            (
                "subdomain",
                "https://cloud.example.com.attacker.example/dav/",
            ),
            (
                "userinfo trick",
                "https://cloud.example.com@attacker.example/dav/",
            ),
        ] {
            let err = prepare(
                &AuthSpec::Basic,
                Some(
                    stored(
                        "https://cloud.example.com",
                        r#"{"username":"admin","password":"pw"}"#,
                    )
                    .as_str(),
                ),
                "GET",
                url,
                vec![],
                b"",
                STAMP,
            )
            .unwrap_err();
            assert!(err.contains("refusing to authenticate"), "{label}: {err}");
        }
    }

    #[test]
    fn a_credential_is_accepted_anywhere_under_its_own_origin() {
        for url in [
            "https://cloud.example.com/remote.php/dav/files/me/",
            "https://cloud.example.com/remote.php/dav/files/me/bramble/x.bramble",
        ] {
            assert!(
                prepare(
                    &AuthSpec::Basic,
                    Some(
                        stored(
                            "https://cloud.example.com",
                            r#"{"username":"admin","password":"pw"}"#,
                        )
                        .as_str(),
                    ),
                    "PUT",
                    url,
                    vec![],
                    b"",
                    STAMP,
                )
                .is_ok(),
                "{url}"
            );
        }
    }

    // The no-credential-store fallback: the caller passes the secret it already unwrapped from the
    // vault, so there is nothing for a pin to protect, but the request must still be sent from
    // here because the webview cannot reach a provider.
    /// The exact shape `clients/desktop/src/adapters/backup-creds.ts` sends on a machine with no
    /// credential store. Field names are camelCase there, as everywhere on the webview side.
    #[test]
    fn inline_credentials_read_the_json_the_webview_sends() {
        let s3: AuthSpec = serde_json::from_str(
            r#"{"kind":"s3Inline","region":"us-east-1","accessKeyId":"AKIA","secretAccessKey":"secret"}"#,
        )
        .unwrap();
        assert!(matches!(
            s3,
            AuthSpec::S3Inline { ref access_key_id, ref secret_access_key, .. }
                if access_key_id == "AKIA" && secret_access_key == "secret"
        ));
        let basic: AuthSpec =
            serde_json::from_str(r#"{"kind":"basicInline","username":"u","password":"p"}"#)
                .unwrap();
        assert!(matches!(basic, AuthSpec::BasicInline { .. }));
    }

    #[test]
    fn inline_credentials_need_no_pin_and_still_authenticate() {
        let (_, headers) = prepare(
            &AuthSpec::BasicInline {
                username: "admin".into(),
                password: "Bramble-test-123".into(),
            },
            None,
            "PUT",
            "https://anywhere.example/dav/x",
            vec![],
            b"",
            STAMP,
        )
        .unwrap();
        assert_eq!(
            header(&headers, "Authorization"),
            "Basic YWRtaW46QnJhbWJsZS10ZXN0LTEyMw=="
        );
    }

    #[test]
    fn a_stored_auth_spec_with_nothing_stored_is_an_error() {
        let err = prepare(
            &AuthSpec::Basic,
            None,
            "GET",
            "https://cloud.example.com/dav/",
            vec![],
            b"",
            STAMP,
        )
        .unwrap_err();
        assert!(err.contains("no stored credentials"), "{err}");
    }

    #[test]
    fn the_s3_path_is_pinned_too() {
        let err = prepare(
            &AuthSpec::S3 {
                region: "us-east-1".into(),
            },
            Some(s3_secrets().as_str()),
            "GET",
            "https://attacker.example/b/k",
            vec![],
            b"",
            STAMP,
        )
        .unwrap_err();
        assert!(err.contains("refusing to authenticate"), "{err}");
    }

    /// The signer against a real S3 implementation, which is the only check that matters: our own
    /// vectors prove the Rust and TypeScript signers agree with each other, not that either agrees
    /// with a server. MinIO validates SigV4 strictly, so a canonicalisation mistake fails here and
    /// nowhere else. It also exercises the invariant that the request sent is the request signed,
    /// since reqwest, not the test, decides what finally goes on the wire.
    ///
    ///   docker compose up -d
    ///   cargo test --manifest-path clients/desktop/src-tauri/Cargo.toml -- --ignored
    #[test]
    #[ignore = "needs the MinIO from docker compose"]
    fn signs_a_request_minio_accepts() {
        let base = std::env::var("BRAMBLE_IT_S3").unwrap_or("http://localhost:9000".into());
        let bucket = std::env::var("BRAMBLE_IT_S3_BUCKET").unwrap_or("bramble-test".into());
        let stored = stored(
            &base,
            r#"{"accessKeyId":"bramble","secretAccessKey":"bramble-test-secret"}"#,
        );
        let auth = AuthSpec::S3 {
            region: "us-east-1".into(),
        };
        let key = format!("{base}/{bucket}/it-rust-signer.bramble");
        let body = b"sealed vault bytes".to_vec();

        let send = |method: &str, url: &str, body: Vec<u8>| {
            let (url, headers) = prepare(
                &auth,
                Some(stored.as_str()),
                method,
                url,
                vec![(
                    "content-type".to_string(),
                    "application/octet-stream".to_string(),
                )],
                &body,
                &amz_date(),
            )
            .expect("prepare");
            let method = reqwest::Method::from_bytes(method.as_bytes()).unwrap();
            tauri::async_runtime::block_on(async move {
                let mut req = reqwest::Client::new().request(method, url);
                for (k, v) in headers {
                    req = req.header(k, v);
                }
                let res = req.body(body).send().await.expect("minio reachable");
                (res.status().as_u16(), res.bytes().await.unwrap().to_vec())
            })
        };

        let (status, _) = send("PUT", &key, body.clone());
        assert_eq!(status, 200, "MinIO rejected the signed PUT");
        let (status, got) = send("GET", &key, vec![]);
        assert_eq!(status, 200);
        assert_eq!(got, body, "the bytes came back changed");
        let (status, _) = send("DELETE", &key, vec![]);
        assert_eq!(status, 204, "delete should succeed");
    }

    #[test]
    fn a_stamp_is_the_shape_sigv4_requires() {
        let stamp = amz_date();
        assert_eq!(stamp.len(), 16, "{stamp}");
        assert!(stamp.ends_with('Z') && stamp.contains('T'), "{stamp}");
        assert!(stamp[..8].chars().all(|c| c.is_ascii_digit()), "{stamp}");
    }
}
