//! OAuth sign-in for one-click backup providers (Google Drive, Dropbox), run entirely here so the
//! refresh token never reaches the webview. See docs/cloud-storage-backups.md "Google Drive".

use base64::{
    engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD},
    Engine,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use zeroize::Zeroizing;

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Provider {
    Gdrive,
    Dropbox,
}

/// Everything about a provider that decides where a code or a token may go. Kept here, not taken
/// from the webview, which only ever names the provider. Must match `@core/backup/oauth`.
pub struct ProviderMeta {
    pub auth_url: &'static str,
    pub token_url: &'static str,
    pub client_id: &'static str,
    /// Google's Desktop app secret, which Google treats as public. Base64 as in core.
    pub client_secret_b64: Option<&'static str>,
    pub scopes: &'static [&'static str],
    pub auth_params: &'static [(&'static str, &'static str)],
    /// The only origins a stored token is ever sent to.
    pub api_origins: &'static [&'static str],
    /// A fixed loopback port, for a provider that matches it (Dropbox); `None` takes any.
    pub port: Option<u16>,
}

const GDRIVE: ProviderMeta = ProviderMeta {
    auth_url: "https://accounts.google.com/o/oauth2/v2/auth",
    token_url: "https://oauth2.googleapis.com/token",
    client_id: "1077151297851-7gnnuc2hur3u1jmtuntisn6f8gvhncc4.apps.googleusercontent.com",
    client_secret_b64: Some("R09DU1BYLUpJYzhuMm1GR3hCc3hOdEpaY3BSZl9wV255dWc="),
    scopes: &["https://www.googleapis.com/auth/drive.file"],
    auth_params: &[("access_type", "offline"), ("prompt", "consent")],
    api_origins: &["https://www.googleapis.com"],
    port: None,
};

const DROPBOX: ProviderMeta = ProviderMeta {
    auth_url: "https://www.dropbox.com/oauth2/authorize",
    token_url: "https://api.dropboxapi.com/oauth2/token",
    client_id: "z3dojxeco2znshq",
    client_secret_b64: None,
    // account_info.read: which account signed in. Dropbox grants only the scopes asked for.
    scopes: &[
        "files.content.write",
        "files.content.read",
        "files.metadata.read",
        "account_info.read",
    ],
    auth_params: &[("token_access_type", "offline")],
    api_origins: &[
        "https://api.dropboxapi.com",
        "https://content.dropboxapi.com",
    ],
    port: Some(53682),
};

impl Provider {
    /// The id the webview and the stored record use.
    pub fn id(self) -> &'static str {
        match self {
            Provider::Gdrive => "gdrive",
            Provider::Dropbox => "dropbox",
        }
    }
}

pub fn meta(p: Provider) -> &'static ProviderMeta {
    match p {
        Provider::Gdrive => &GDRIVE,
        Provider::Dropbox => &DROPBOX,
    }
}

pub fn client_secret(p: Provider) -> Option<String> {
    let b64 = meta(p).client_secret_b64?;
    String::from_utf8(B64.decode(b64).ok()?).ok()
}

fn random_url_safe(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).expect("system randomness");
    URL_SAFE_NO_PAD.encode(buf)
}

/// RFC 7636 pair: a random verifier and its S256 challenge.
pub fn pkce() -> (Zeroizing<String>, String) {
    let verifier = Zeroizing::new(random_url_safe(32));
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

pub fn random_state() -> String {
    random_url_safe(16)
}

pub fn authorize_url(p: Provider, redirect: &str, challenge: &str, state: &str) -> String {
    let m = meta(p);
    let mut url = reqwest::Url::parse(m.auth_url).expect("static auth url");
    url.query_pairs_mut()
        .append_pair("client_id", m.client_id)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", redirect)
        .append_pair("scope", &m.scopes.join(" "))
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", state)
        .extend_pairs(m.auth_params.iter().copied());
    url.into()
}

type Res<T> = Result<T, String>;

/// A listener for the provider's redirect, and the redirect URI that names it.
pub async fn bind(p: Provider) -> Res<(TcpListener, String)> {
    let fixed = meta(p).port;
    // A fixed port is retried briefly: a sign-in this one just replaced may still be letting go.
    let mut attempts = 0;
    let listener = loop {
        match TcpListener::bind(("127.0.0.1", fixed.unwrap_or(0))).await {
            Ok(listener) => break listener,
            Err(e) if fixed.is_some() && e.kind() == std::io::ErrorKind::AddrInUse => {
                attempts += 1;
                if attempts >= 5 {
                    let port = fixed.unwrap_or_default();
                    return Err(format!(
                        "Port {port} is in use. Close the app using it, then connect again."
                    ));
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Err(e) => return Err(format!("sign-in listener: {e}")),
        }
    };
    let port = listener
        .local_addr()
        .map_err(|e| format!("sign-in listener: {e}"))?
        .port();
    Ok((listener, format!("http://127.0.0.1:{port}/")))
}

/// The page the browser lands on. Bramble's own look (the setup screen's "Vault ready": a check in
/// the tint on a quiet round tile, a bold title, a muted line, the app's greys from
/// packages/core/src/styles/theme.css), following the OS theme since it can't know the app's.
/// Self-contained: the listener closes after it.
fn page(signed_in: bool) -> String {
    let (title, body, icon) = if signed_in {
        (
            "oauth.signed_in",
            "oauth.signed_in_body",
            r#"<path d="M20 6 9 17l-5-5"/>"#,
        )
    } else {
        (
            "oauth.not_signed_in",
            "oauth.not_signed_in_body",
            r#"<path d="M18 6 6 18"/><path d="m6 6 12 12"/>"#,
        )
    };
    let escape = |s: String| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let (title, body) = (escape(crate::i18n::t(title)), escape(crate::i18n::t(body)));
    // As the app's finished screens (GlyphHeader.tsx's DoneMark): a check in the tint on a quiet
    // tile. A failure's cross is the page's own ink.
    let tone = if signed_in {
        "var(--ink)"
    } else {
        "var(--foreground)"
    };
    format!(
        r#"<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>{title}</title>
<style>
:root {{ color-scheme: light dark; --background: #fff; --foreground: oklch(21% 0.0144 255); --muted: oklch(55% 0.024 255 / 0.13); --muted-foreground: oklch(52% 0.0192 255); --ink: oklch(43% 0.10875 12); }}
@media (prefers-color-scheme: dark) {{ :root {{ --background: oklch(22.5% 0.0096 255); --foreground: oklch(97% 0.0048 255); --muted: oklch(70% 0.024 255 / 0.2); --muted-foreground: oklch(72% 0.0192 255); --ink: oklch(82% 0.075 12); }} }}
* {{ box-sizing: border-box; }}
body {{ margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; font: 16px/1.5 ui-sans-serif, system-ui, sans-serif; color: var(--foreground); background: var(--background); }}
main {{ width: 100%; max-width: 36rem; text-align: center; }}
.icon {{ display: inline-flex; align-items: center; justify-content: center; width: 56px; height: 56px; border-radius: 50%; margin-bottom: 14px; color: {tone}; background: var(--muted); }}
h1 {{ margin: 0 0 6px; font-size: 24px; line-height: 30px; font-weight: 700; letter-spacing: -0.012em; }}
p {{ margin: 0; font-size: 15px; line-height: 22px; color: var(--muted-foreground); }}
</style>
<main><div class="icon"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{icon}</svg></div><h1>{title}</h1><p>{body}</p></main>"#
    )
}

/// The request target of one HTTP request (`/?state=..&code=..`), read up to the blank line.
async fn request_target(stream: &mut TcpStream) -> Option<String> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < 8192 {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let line = String::from_utf8_lossy(&buf).lines().next()?.to_string();
    line.split(' ').nth(1).map(str::to_string)
}

async fn respond(stream: &mut TcpStream, status: &str, signed_in: bool) {
    let body = page(signed_in);
    // The page needs nothing but its own inline style, so it may load nothing else.
    let reply = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(reply.as_bytes()).await;
    let _ = stream.shutdown().await;
}

/// How long one connection to the sign-in listener may take to send its request.
const REQUEST_MS: u64 = if cfg!(test) { 300 } else { 5_000 };

/// What one connection to the sign-in listener asked for, once it gave the right `state`.
type Answer = (TcpStream, HashMap<String, String>);

/// Read one connection's request under its own deadline. A request that isn't the provider's
/// redirect (a favicon), or that gives the wrong `state`, is answered here and goes no further.
async fn screen(mut stream: TcpStream, state: &str) -> Option<Answer> {
    let target = tokio::time::timeout(
        Duration::from_millis(REQUEST_MS),
        request_target(&mut stream),
    )
    .await
    .ok()??;
    let url = reqwest::Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    let q: HashMap<String, String> = url.query_pairs().into_owned().collect();
    if !q.contains_key("code") && !q.contains_key("error") {
        respond(&mut stream, "404 Not Found", false).await;
        return None;
    }
    if q.get("state").map(String::as_str) != Some(state) {
        respond(&mut stream, "400 Bad Request", false).await;
        return None;
    }
    Some((stream, q))
}

/// Ends a task when dropped: a sign-in that is replaced or times out lets go of its port.
struct Stop(tauri::async_runtime::JoinHandle<()>);

impl Drop for Stop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Wait for the provider to send the browser back with a code for `state`. Each connection is
/// read on its own, so one that says nothing holds up no other. Anything without the right
/// `state` is answered and ignored; a refusal with it ends the sign-in.
pub async fn await_code(listener: TcpListener, state: &str, wait: Duration) -> Res<String> {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Res<Answer>>();
    let expected = state.to_string();
    let _accepting = Stop(tauri::async_runtime::spawn(async move {
        loop {
            let stream = match listener.accept().await {
                Ok((stream, _)) => stream,
                Err(e) => {
                    let _ = tx.send(Err(format!("sign-in listener: {e}")));
                    return;
                }
            };
            let (tx, expected) = (tx.clone(), expected.clone());
            tauri::async_runtime::spawn(async move {
                if let Some(answer) = screen(stream, &expected).await {
                    let _ = tx.send(Ok(answer));
                }
            });
        }
    }));
    let sign_in = async {
        let (mut stream, q) = rx
            .recv()
            .await
            .ok_or_else(|| "sign-in listener closed".to_string())??;
        if let Some(error) = q.get("error") {
            respond(&mut stream, "200 OK", false).await;
            return Err(format!("Sign-in was cancelled or failed: {error}"));
        }
        respond(&mut stream, "200 OK", true).await;
        Ok(q["code"].clone())
    };
    tokio::time::timeout(wait, sign_in)
        .await
        .map_err(|_| "Sign-in timed out. Connect again to try once more.".to_string())?
}

/// One token-endpoint call, with the client's ID (and secret, where it has one) added.
async fn token_request(
    p: Provider,
    token_url: &str,
    params: &[(&str, &str)],
) -> Result<serde_json::Value, (u16, String)> {
    let m = meta(p);
    let secret = client_secret(p).map(Zeroizing::new);
    let mut form: Vec<(&str, &str)> = params.to_vec();
    form.push(("client_id", m.client_id));
    if let Some(secret) = secret.as_deref() {
        form.push(("client_secret", secret));
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| (0, format!("http client: {e}")))?;
    // Url's own serializer is application/x-www-form-urlencoded, so no reqwest `form` feature.
    let mut encoder = reqwest::Url::parse("http://form.invalid/").expect("static url");
    encoder.query_pairs_mut().extend_pairs(form);
    let encoded = Zeroizing::new(encoder.query().unwrap_or_default().to_string());
    let res = client
        .post(token_url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(encoded.to_string())
        .send()
        .await
        .map_err(|e| (0, format!("request failed: {e}")))?;
    let status = res.status().as_u16();
    let bytes = res.bytes().await.unwrap_or_default();
    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    if (200..300).contains(&status) {
        return Ok(body);
    }
    let detail = body
        .get("error_description")
        .or_else(|| body.get("error"))
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| format!("HTTP {status}"));
    Err((status, detail))
}

/// What a code is traded for: the long-lived refresh token kept for backups, and an access token
/// to ask the provider whose they are.
pub struct Tokens {
    pub refresh: Zeroizing<String>,
    pub access: Zeroizing<String>,
}

/// Trade an authorization code (+ PKCE verifier) for its tokens.
pub async fn exchange(
    p: Provider,
    token_url: &str,
    code: &str,
    verifier: &str,
    redirect: &str,
) -> Res<Tokens> {
    let body = token_request(
        p,
        token_url,
        &[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", verifier),
            ("redirect_uri", redirect),
        ],
    )
    .await
    .map_err(|(status, detail)| format!("Sign-in failed ({status}). {detail}"))?;
    let token = |name: &str| {
        body.get(name)
            .and_then(|v| v.as_str())
            .map(|t| Zeroizing::new(t.to_string()))
    };
    match (token("refresh_token"), token("access_token")) {
        (Some(refresh), Some(access)) => Ok(Tokens { refresh, access }),
        _ => Err("The provider didn't return a refresh token. Try connecting again.".into()),
    }
}

/// Where a provider says whose a token is. Must match `@core/backup/oauth`.
pub fn account_url(p: Provider) -> &'static str {
    match p {
        Provider::Gdrive => {
            "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)"
        }
        Provider::Dropbox => "https://api.dropboxapi.com/2/users/get_current_account",
    }
}

pub const ACCOUNT_UNKNOWN: &str =
    "Couldn't tell which account signed in. Connect again to try once more.";

/// The account an access token signed in, as its provider names it: its email, else its display
/// name. A sign-in is used only for the account the user then approves, because a code is bound to
/// the sign-in's state and PKCE challenge, never to who signed in.
pub async fn account(p: Provider, url: &str, access: &str) -> Res<String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| format!("http client: {e}"))?;
    let request = match p {
        Provider::Gdrive => client.get(url),
        Provider::Dropbox => client.post(url),
    };
    let res = request
        .bearer_auth(access)
        .send()
        .await
        .map_err(|_| ACCOUNT_UNKNOWN.to_string())?;
    if !res.status().is_success() {
        return Err(ACCOUNT_UNKNOWN.into());
    }
    let body: serde_json::Value =
        serde_json::from_slice(&res.bytes().await.unwrap_or_default()).unwrap_or_default();
    let text = |v: &serde_json::Value| {
        v.as_str()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_string)
    };
    let label = match p {
        Provider::Gdrive => {
            text(&body["user"]["emailAddress"]).or_else(|| text(&body["user"]["displayName"]))
        }
        Provider::Dropbox => text(&body["email"]).or_else(|| text(&body["name"]["display_name"])),
    };
    label.ok_or_else(|| ACCOUNT_UNKNOWN.into())
}

/// Access tokens minted from stored refresh tokens, by credential account, until shortly before
/// they expire. Only ever in this process's memory.
#[derive(Default)]
pub struct TokenCache {
    entries: std::sync::Mutex<HashMap<String, (Zeroizing<String>, Instant)>>,
}

impl TokenCache {
    pub fn global() -> &'static TokenCache {
        static CACHE: OnceLock<TokenCache> = OnceLock::new();
        CACHE.get_or_init(TokenCache::default)
    }

    pub async fn bearer(
        &self,
        key: &str,
        p: Provider,
        token_url: &str,
        refresh: &str,
    ) -> Res<Zeroizing<String>> {
        if let Some((token, until)) = self.entries.lock().unwrap().get(key) {
            if Instant::now() < *until {
                return Ok(token.clone());
            }
        }
        let body = token_request(
            p,
            token_url,
            &[("grant_type", "refresh_token"), ("refresh_token", refresh)],
        )
        .await
        .map_err(|(status, detail)| {
            format!("Couldn't refresh access ({status}: {detail}). Reconnect the account.")
        })?;
        let token = body
            .get("access_token")
            .and_then(|v| v.as_str())
            .map(|t| Zeroizing::new(t.to_string()))
            .ok_or("No access token returned. Reconnect the account.")?;
        // A minute short of what the provider says, so a token is never used as it expires.
        let lifetime = body
            .get("expires_in")
            .and_then(|v| v.as_u64())
            .unwrap_or(3600);
        let until = Instant::now() + Duration::from_secs(lifetime.saturating_sub(60));
        self.entries
            .lock()
            .unwrap()
            .insert(key.to_string(), (token.clone(), until));
        Ok(token)
    }

    /// Forget a token the provider refused, so the next request mints a fresh one.
    pub fn evict(&self, key: &str) {
        self.entries.lock().unwrap().remove(key);
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    /// Held by every test that occupies Dropbox's real fixed port, so they never race for it.
    pub static DROPBOX_PORT: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// Send one GET to the listener and return the response text.
    pub async fn get(addr: &str, target: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
        s.write_all(format!("GET {target} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        out
    }

    /// A token endpoint that answers each request with the next canned reply and records the
    /// form bodies it was sent.
    pub fn fake_token_server(
        replies: Vec<(u16, &'static str)>,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        let (url, seen, _) = fake_server(replies);
        (url, seen)
    }

    type Recorded = std::sync::Arc<std::sync::Mutex<Vec<String>>>;

    /// As fake_token_server, also recording each request's line and headers.
    pub fn fake_server(replies: Vec<(u16, &'static str)>) -> (String, Recorded, Recorded) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/token", listener.local_addr().unwrap());
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let heads = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let record = seen.clone();
        let record_head = heads.clone();
        std::thread::spawn(move || {
            for (status, body) in replies {
                let Ok((mut s, _)) = listener.accept() else {
                    return;
                };
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let n = s.read(&mut chunk).unwrap();
                    buf.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&buf).to_string();
                    if let Some(end) = text.find("\r\n\r\n") {
                        let len = text[..end]
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse::<usize>().unwrap())
                            })
                            .unwrap_or(0);
                        if buf.len() >= end + 4 + len {
                            record
                                .lock()
                                .unwrap()
                                .push(text[end + 4..end + 4 + len].to_string());
                            record_head.lock().unwrap().push(text[..end].to_string());
                            break;
                        }
                    }
                    if n == 0 {
                        break;
                    }
                }
                let reply = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                s.write_all(reply.as_bytes()).unwrap();
            }
        });
        (url, seen, heads)
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::{fake_token_server, get};
    use super::*;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use sha2::{Digest, Sha256};

    #[test]
    fn constants_match_core() {
        let core = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../packages/core/src/backup/oauth.ts"
        ))
        .unwrap();
        assert!(core.contains(meta(Provider::Gdrive).client_id));
        assert!(core.contains(meta(Provider::Gdrive).client_secret_b64.unwrap()));
        assert!(core.contains(meta(Provider::Dropbox).client_id));
        // Each provider's scopes, in core's order, are one of core's scope lists.
        let lists: Vec<Vec<&str>> = core
            .split("scopes: [")
            .skip(1)
            .map(|rest| {
                let list = &rest[..rest.find(']').unwrap()];
                list.split('"').skip(1).step_by(2).collect()
            })
            .collect();
        for p in [Provider::Gdrive, Provider::Dropbox] {
            assert!(core.contains(account_url(p)), "{}", account_url(p));
            assert!(
                lists.contains(&meta(p).scopes.to_vec()),
                "{:?}",
                meta(p).scopes
            );
        }
        // Asking Dropbox which account signed in needs this; it grants only the scopes asked for.
        assert!(meta(Provider::Dropbox)
            .scopes
            .contains(&"account_info.read"));
    }

    #[test]
    fn challenge_is_s256_of_verifier() {
        let (verifier, challenge) = pkce();
        let url_safe = |s: &str| {
            s.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        };
        assert!(url_safe(&verifier) && url_safe(&challenge));
        assert_eq!(
            challenge,
            URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
        );
        assert_ne!(*pkce().0, *verifier);
    }

    #[test]
    fn authorize_url_carries_pkce_state_and_params() {
        let url = authorize_url(Provider::Gdrive, "http://127.0.0.1:4711/", "CH", "ST");
        let url = reqwest::Url::parse(&url).unwrap();
        assert_eq!(
            url.origin().ascii_serialization(),
            "https://accounts.google.com"
        );
        let q: std::collections::HashMap<String, String> = url.query_pairs().into_owned().collect();
        assert_eq!(q["client_id"], meta(Provider::Gdrive).client_id);
        assert_eq!(q["response_type"], "code");
        assert_eq!(q["redirect_uri"], "http://127.0.0.1:4711/");
        assert_eq!(q["scope"], "https://www.googleapis.com/auth/drive.file");
        assert_eq!(q["code_challenge"], "CH");
        assert_eq!(q["code_challenge_method"], "S256");
        assert_eq!(q["access_type"], "offline");
        assert_eq!(q["prompt"], "consent");
        assert_eq!(q["state"], "ST");
    }

    #[test]
    fn dropbox_has_fixed_port_and_no_secret() {
        assert_eq!(meta(Provider::Dropbox).port, Some(53682));
        assert_eq!(meta(Provider::Gdrive).port, None);
        assert!(client_secret(Provider::Dropbox).is_none());
        assert!(client_secret(Provider::Gdrive)
            .unwrap()
            .starts_with("GOCSPX-"));
        assert_ne!(random_state(), random_state());
    }

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        tauri::async_runtime::block_on(f)
    }

    fn addr_of(redirect: &str) -> String {
        redirect
            .trim_start_matches("http://")
            .trim_end_matches('/')
            .to_string()
    }

    #[test]
    fn pages_look_like_bramble_and_load_nothing() {
        for (signed_in, title, body) in [
            (true, "oauth.signed_in", "oauth.signed_in_body"),
            (false, "oauth.not_signed_in", "oauth.not_signed_in_body"),
        ] {
            let html = page(signed_in);
            assert!(html.contains(&crate::i18n::t(title)), "{title}");
            assert!(html.contains(&crate::i18n::t(body)), "{body}");
            assert!(html.contains("prefers-color-scheme: dark"));
            assert!(html.contains("<svg"));
            // Served from a listener that closes after one answer: nothing may load from elsewhere.
            assert!(!html.contains("http"), "{html}");
        }
        assert_ne!(page(true), page(false));
        assert!(crate::i18n::t("oauth.signed_in_body").contains("Bramble"));
    }

    #[test]
    fn returns_the_code_for_the_right_state() {
        block_on(async {
            let (listener, redirect) = bind(Provider::Gdrive).await.unwrap();
            let addr = addr_of(&redirect);
            let client =
                tauri::async_runtime::spawn(async move { get(&addr, "/?state=s&code=C1").await });
            let code = await_code(listener, "s", Duration::from_secs(5))
                .await
                .unwrap();
            assert_eq!(code, "C1");
            assert!(client
                .await
                .unwrap()
                .contains(&crate::i18n::t("oauth.signed_in")));
        });
    }

    #[test]
    fn ignores_other_requests_first() {
        block_on(async {
            let (listener, redirect) = bind(Provider::Gdrive).await.unwrap();
            let addr = addr_of(&redirect);
            let client = tauri::async_runtime::spawn(async move {
                get(&addr, "/favicon.ico").await;
                get(&addr, "/?state=s&code=C2").await
            });
            assert_eq!(
                await_code(listener, "s", Duration::from_secs(5))
                    .await
                    .unwrap(),
                "C2"
            );
            client.await.unwrap();
        });
    }

    #[test]
    fn refuses_a_wrong_state_and_keeps_waiting() {
        block_on(async {
            let (listener, redirect) = bind(Provider::Gdrive).await.unwrap();
            let addr = addr_of(&redirect);
            let client = tauri::async_runtime::spawn(async move {
                let refused = [
                    get(&addr, "/?state=evil&code=C").await,
                    get(&addr, "/?error=Visit%20evil.example&state=evil").await,
                ];
                (refused, get(&addr, "/?state=s&code=C3").await)
            });
            let code = await_code(listener, "s", Duration::from_secs(5))
                .await
                .unwrap();
            assert_eq!(code, "C3");
            let (refused, signed_in) = client.await.unwrap();
            for reply in refused {
                assert!(reply.starts_with("HTTP/1.1 400"), "{reply}");
                assert!(reply.contains(&crate::i18n::t("oauth.not_signed_in")));
            }
            assert!(signed_in.contains(&crate::i18n::t("oauth.signed_in")));
        });
    }

    #[test]
    fn a_connection_that_says_nothing_holds_up_no_other_and_is_closed() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        block_on(async {
            let (listener, redirect) = bind(Provider::Gdrive).await.unwrap();
            let addr = addr_of(&redirect);
            let client = tauri::async_runtime::spawn(async move {
                let silent = tokio::net::TcpStream::connect(&addr).await.unwrap();
                let mut partial = tokio::net::TcpStream::connect(&addr).await.unwrap();
                partial
                    .write_all(b"GET /?state=s&code=X HTTP/1.1\r\n")
                    .await
                    .unwrap();
                get(&addr, "/?state=s&code=C4").await;
                [silent, partial]
            });
            let started = std::time::Instant::now();
            let code = await_code(listener, "s", Duration::from_secs(5))
                .await
                .unwrap();
            assert_eq!(code, "C4");
            assert!(started.elapsed() < Duration::from_millis(REQUEST_MS));
            for mut held in client.await.unwrap() {
                let mut buf = [0u8; 64];
                let read = tokio::time::timeout(Duration::from_secs(2), held.read(&mut buf)).await;
                assert!(matches!(read, Ok(Ok(0)) | Ok(Err(_))), "{read:?}");
            }
        });
    }

    #[test]
    fn a_sign_in_that_ends_lets_go_of_its_port() {
        block_on(async {
            let (listener, redirect) = bind(Provider::Gdrive).await.unwrap();
            let addr = addr_of(&redirect);
            let waiting = await_code(listener, "s", Duration::from_secs(5));
            assert!(tokio::time::timeout(Duration::from_millis(50), waiting)
                .await
                .is_err());
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            while tokio::net::TcpStream::connect(&addr).await.is_ok() {
                assert!(std::time::Instant::now() < deadline, "still listening");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        });
    }

    #[test]
    fn reports_a_refusal() {
        block_on(async {
            let (listener, redirect) = bind(Provider::Gdrive).await.unwrap();
            let addr = addr_of(&redirect);
            let client = tauri::async_runtime::spawn(async move {
                get(&addr, "/?error=access_denied&state=s").await
            });
            let err = await_code(listener, "s", Duration::from_secs(5))
                .await
                .unwrap_err();
            assert!(err.contains("cancelled"), "{err}");
            client.await.unwrap();
        });
    }

    #[test]
    fn times_out() {
        block_on(async {
            let (listener, _) = bind(Provider::Gdrive).await.unwrap();
            let err = await_code(listener, "s", Duration::from_millis(50))
                .await
                .unwrap_err();
            assert!(err.contains("timed out"), "{err}");
        });
    }

    #[test]
    fn busy_fixed_port_names_it() {
        let _port = super::test_support::DROPBOX_PORT
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let held = std::net::TcpListener::bind(("127.0.0.1", 53682));
        block_on(async {
            match bind(Provider::Dropbox).await {
                Err(e) => assert!(e.contains("Port 53682 is in use"), "{e}"),
                // Something else already holds the port, so ours failed to; either way bind errs.
                Ok(_) => panic!("bind should fail while 53682 is held: {held:?}"),
            }
        });
    }

    fn form(body: &str) -> HashMap<String, String> {
        reqwest::Url::parse(&format!("http://x/?{body}"))
            .unwrap()
            .query_pairs()
            .into_owned()
            .collect()
    }

    #[test]
    fn exchange_sends_code_verifier_redirect_and_gdrive_secret() {
        let (url, seen) = fake_token_server(vec![(
            200,
            r#"{"access_token":"AT","refresh_token":"RT","expires_in":3599}"#,
        )]);
        let tokens = block_on(exchange(
            Provider::Gdrive,
            &url,
            "CODE",
            "VER",
            "http://127.0.0.1:9/",
        ))
        .unwrap();
        assert_eq!(*tokens.refresh, "RT");
        assert_eq!(*tokens.access, "AT");
        let f = form(&seen.lock().unwrap()[0]);
        assert_eq!(f["grant_type"], "authorization_code");
        assert_eq!(f["code"], "CODE");
        assert_eq!(f["code_verifier"], "VER");
        assert_eq!(f["redirect_uri"], "http://127.0.0.1:9/");
        assert_eq!(f["client_id"], meta(Provider::Gdrive).client_id);
        assert_eq!(f["client_secret"], client_secret(Provider::Gdrive).unwrap());
    }

    #[test]
    fn dropbox_exchange_sends_no_secret() {
        let (url, seen) =
            fake_token_server(vec![(200, r#"{"access_token":"AT","refresh_token":"RT"}"#)]);
        block_on(exchange(
            Provider::Dropbox,
            &url,
            "CODE",
            "VER",
            "http://127.0.0.1:53682/",
        ))
        .unwrap();
        assert!(!form(&seen.lock().unwrap()[0]).contains_key("client_secret"));
    }

    #[test]
    fn exchange_without_refresh_token_fails() {
        let (url, _) = fake_token_server(vec![(200, r#"{"access_token":"AT"}"#)]);
        let Err(err) = block_on(exchange(
            Provider::Gdrive,
            &url,
            "C",
            "V",
            "http://127.0.0.1:9/",
        )) else {
            panic!("no refresh token should fail")
        };
        assert!(err.contains("didn't return a refresh token"), "{err}");
    }

    #[test]
    fn exchange_without_access_token_fails() {
        let (url, _) = fake_token_server(vec![(200, r#"{"refresh_token":"RT"}"#)]);
        assert!(block_on(exchange(
            Provider::Gdrive,
            &url,
            "C",
            "V",
            "http://127.0.0.1:9/"
        ))
        .is_err());
    }

    #[test]
    fn account_is_asked_of_each_provider_with_the_access_token() {
        use super::test_support::fake_server;
        for (p, method, reply, expected) in [
            (
                Provider::Gdrive,
                "GET ",
                r#"{"user":{"emailAddress":"alice@example.com","displayName":"Alice"}}"#,
                "alice@example.com",
            ),
            (
                Provider::Gdrive,
                "GET ",
                r#"{"user":{"displayName":"Alice"}}"#,
                "Alice",
            ),
            (
                Provider::Dropbox,
                "POST ",
                r#"{"email":"bob@example.com","name":{"display_name":"Bob"}}"#,
                "bob@example.com",
            ),
            (
                Provider::Dropbox,
                "POST ",
                r#"{"email":" ","name":{"display_name":"Bob"}}"#,
                "Bob",
            ),
        ] {
            let (url, _, heads) = fake_server(vec![(200, reply)]);
            assert_eq!(block_on(account(p, &url, "AT")).unwrap(), expected);
            let head = heads.lock().unwrap()[0].to_ascii_lowercase();
            assert!(head.starts_with(&method.to_ascii_lowercase()), "{head}");
            assert!(head.contains("authorization: bearer at"), "{head}");
        }
    }

    #[test]
    fn an_account_with_no_name_or_a_refused_lookup_fails() {
        for (status, reply) in [
            (200, r#"{"user":{}}"#),
            (200, r#"{"user":{"emailAddress":""}}"#),
            (200, "not json"),
            (401, r#"{"user":{"emailAddress":"a@example.com"}}"#),
        ] {
            let (url, _) = fake_token_server(vec![(status, reply)]);
            assert_eq!(
                block_on(account(Provider::Gdrive, &url, "AT")).unwrap_err(),
                ACCOUNT_UNKNOWN
            );
        }
    }

    #[test]
    fn bearer_is_minted_once_then_cached() {
        let (url, seen) =
            fake_token_server(vec![(200, r#"{"access_token":"A1","expires_in":3599}"#)]);
        let cache = TokenCache::default();
        assert_eq!(
            *block_on(cache.bearer("k", Provider::Gdrive, &url, "RT")).unwrap(),
            "A1"
        );
        assert_eq!(
            *block_on(cache.bearer("k", Provider::Gdrive, &url, "RT")).unwrap(),
            "A1"
        );
        let f = form(&seen.lock().unwrap()[0]);
        assert_eq!(f["grant_type"], "refresh_token");
        assert_eq!(f["refresh_token"], "RT");
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn evict_forces_a_fresh_mint() {
        let (url, seen) = fake_token_server(vec![
            (200, r#"{"access_token":"A1","expires_in":3599}"#),
            (200, r#"{"access_token":"A2","expires_in":3599}"#),
        ]);
        let cache = TokenCache::default();
        block_on(cache.bearer("k", Provider::Gdrive, &url, "RT")).unwrap();
        cache.evict("k");
        assert_eq!(
            *block_on(cache.bearer("k", Provider::Gdrive, &url, "RT")).unwrap(),
            "A2"
        );
        assert_eq!(seen.lock().unwrap().len(), 2);
    }

    #[test]
    fn revoked_refresh_token_asks_to_reconnect_and_is_not_cached() {
        let (url, seen) = fake_token_server(vec![
            (
                400,
                r#"{"error":"invalid_grant","error_description":"Token has been expired or revoked."}"#,
            ),
            (400, r#"{"error":"invalid_grant"}"#),
        ]);
        let cache = TokenCache::default();
        let err = block_on(cache.bearer("k", Provider::Gdrive, &url, "RT")).unwrap_err();
        assert!(err.contains("Reconnect the account"), "{err}");
        assert!(block_on(cache.bearer("k", Provider::Gdrive, &url, "RT")).is_err());
        assert_eq!(seen.lock().unwrap().len(), 2);
    }
}
