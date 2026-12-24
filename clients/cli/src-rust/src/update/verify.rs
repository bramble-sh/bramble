//! What an update must show before it replaces this program: the checksum the manifest names, the
//! update key's signature over its version and platform, and a Sigsum proof that it's in the public
//! log, the desktop app's (docs/update-transparency.md). See docs/cli.md, "Install and updates".

use std::collections::BTreeMap;

use ed25519_dalek::{Signature, VerifyingKey};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use sigsum::policy::{Policy, SIGSUM_GENERIC_2025_1};

use crate::i18n::{tr, tr_with};

/// `updates/cli/latest.json` on main: the same file for everyone, changed only by a public commit.
pub const MANIFEST_URL: &str =
    "https://raw.githubusercontent.com/bramble-sh/bramble/main/updates/cli/latest.json";
/// The only place an update downloads from.
pub const DOWNLOADS: &str = "https://github.com/bramble-sh/bramble/releases/download/";
/// The largest manifest and the largest tarball read: a release is a few MB.
pub const MANIFEST_LIMIT: u64 = 256 * 1024;
pub const TARBALL_LIMIT: u64 = 64 * 1024 * 1024;

const UPDATE_KEYS: &str = include_str!("../../update-keys.txt");
/// The desktop app's Sigsum leaf keys, one list for both apps.
const LOG_KEYS: &str = include_str!("../../../../desktop/src-tauri/sigsum-keys.txt");

#[derive(Debug, Deserialize)]
pub struct Manifest {
    pub version: String,
    #[serde(default)]
    pub platforms: BTreeMap<String, Build>,
}

/// One platform's tarball.
#[derive(Debug, Clone, Deserialize)]
pub struct Build {
    pub url: String,
    pub sha256: String,
    pub size: u64,
    /// The update key's signature over `statement(...)`, hex.
    pub signature: String,
    pub sigsum_proof: String,
}

/// The name this build's tarball goes by in the manifest.
pub fn this_platform() -> Option<&'static str> {
    if cfg!(target_os = "macos") {
        Some("macos-universal")
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some("linux-amd64")
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        Some("linux-arm64")
    } else {
        None
    }
}

/// What the update key signs, also written by scripts/release.ts (`cliUpdateStatement`).
pub fn statement(version: &str, platform: &str, sha256: &str) -> String {
    format!("bramble-cli update\n{version}\n{platform}\n{sha256}\n")
}

fn parse_version(v: &str) -> Option<[u64; 3]> {
    let mut parts = v.split('.').map(|p| {
        (!p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
            .then(|| p.parse().ok())
            .flatten()
    });
    let version = [parts.next()??, parts.next()??, parts.next()??];
    parts.next().is_none().then_some(version)
}

/// Whether `candidate` is a release after `current`; never for a version that doesn't parse.
pub fn is_newer(candidate: &str, current: &str) -> bool {
    matches!(
        (parse_version(candidate), parse_version(current)),
        (Some(c), Some(now)) if c > now
    )
}

/// What a download is checked against.
pub struct Trust {
    update_keys: Vec<VerifyingKey>,
    log_keys: Vec<sigsum::PublicKey>,
    policy: &'static Policy,
}

impl Trust {
    /// The keys and policy compiled in.
    pub fn release() -> Trust {
        Trust {
            update_keys: hex_lines(UPDATE_KEYS)
                .filter_map(|k| VerifyingKey::from_bytes(&k).ok())
                .collect(),
            log_keys: hex_lines(LOG_KEYS).map(sigsum::PublicKey::from).collect(),
            policy: &SIGSUM_GENERIC_2025_1,
        }
    }

    #[cfg(test)]
    fn with(update_keys: Vec<VerifyingKey>, log_keys: &[&str], policy: &'static Policy) -> Trust {
        Trust {
            update_keys,
            log_keys: log_keys
                .iter()
                .filter_map(|k| hex(k))
                .map(sigsum::PublicKey::from)
                .collect(),
            policy,
        }
    }

    /// Whether any update key is built in: none means this build can't update itself.
    pub fn has_update_key(&self) -> bool {
        !self.update_keys.is_empty()
    }
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hex<const N: usize>(hex: &str) -> Option<[u8; N]> {
    if hex.len() != N * 2 {
        return None;
    }
    let mut out = [0u8; N];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(hex.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(out)
}

/// The first word of each line that isn't a comment, as 32 bytes of hex.
fn hex_lines(list: &str) -> impl Iterator<Item = [u8; 32]> + '_ {
    list.lines()
        .filter(|l| !l.starts_with('#'))
        .filter_map(|l| l.split_whitespace().next())
        .map(|key| hex(key).expect("a key list holds 32-byte hex keys"))
}

/// Whether `url` is a download of this repository's own releases.
pub fn from_our_releases(url: &str) -> bool {
    url.strip_prefix(DOWNLOADS)
        .is_some_and(|rest| !rest.contains("..") && !rest.contains('?') && !rest.contains('#'))
}

/// Whether `tarball` is the release `version` for `platform` as `build` describes it.
pub fn check(
    tarball: &[u8],
    build: &Build,
    version: &str,
    platform: &str,
    trust: &Trust,
) -> Result<(), String> {
    let sha256 = to_hex(&Sha256::digest(tarball));
    if tarball.len() as u64 != build.size || !sha256.eq_ignore_ascii_case(&build.sha256) {
        return Err(tr("The download doesn't match the update's checksum.").into());
    }
    let signature = hex(&build.signature)
        .map(|bytes| Signature::from_bytes(&bytes))
        .ok_or(tr("The update's signature is malformed."))?;
    let signed = statement(version, platform, &sha256);
    if !trust
        .update_keys
        .iter()
        .any(|key| key.verify_strict(signed.as_bytes(), &signature).is_ok())
    {
        return Err(tr("The update isn't signed with Bramble's update key.").into());
    }
    let proof = sigsum::SigsumSignature::from_ascii(&build.sigsum_proof).map_err(|e| {
        tr_with(
            "The update's log proof is malformed: {error}",
            &[("error", &e.to_string())],
        )
    })?;
    sigsum::verify(
        &sigsum::Hash::new(tarball),
        &proof,
        &trust.log_keys,
        trust.policy,
    )
    .map_err(|e| {
        tr_with(
            "The update isn't in the public log: {error}",
            &[("error", &e.to_string())],
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use sigsum::policy::SIGSUM_TEST1_2025;

    // Logged on Sigsum's test log with a throwaway key, for the desktop app's tests
    // (clients/desktop/src-tauri/fixtures/update-log/README.md). It stands in for a tarball here.
    const LOGGED: &[u8] =
        include_bytes!("../../../../desktop/src-tauri/fixtures/update-log/fixture.txt");
    const PROOF: &str =
        include_str!("../../../../desktop/src-tauri/fixtures/update-log/fixture.txt.proof");
    const LOG_TEST_KEY: &str = "da63dbb79f88b4d86babf13f119b05fd85ab124a606817489fb904c94fa08e29";

    fn update_key() -> SigningKey {
        SigningKey::from_bytes(&[7; 32])
    }

    fn signed(bytes: &[u8], version: &str, platform: &str, key: &SigningKey) -> Build {
        let sha256 = to_hex(&Sha256::digest(bytes));
        let signature = key.sign(statement(version, platform, &sha256).as_bytes());
        Build {
            url: format!("{DOWNLOADS}{version}-cli/x.tar.gz"),
            sha256,
            size: bytes.len() as u64,
            signature: signature
                .to_bytes()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect(),
            sigsum_proof: PROOF.into(),
        }
    }

    fn trust() -> Trust {
        Trust::with(
            vec![update_key().verifying_key()],
            &[LOG_TEST_KEY],
            &SIGSUM_TEST1_2025,
        )
    }

    #[test]
    fn accepts_a_signed_and_logged_release() {
        let build = signed(LOGGED, "0.2.0", "linux-amd64", &update_key());
        check(LOGGED, &build, "0.2.0", "linux-amd64", &trust()).unwrap();
    }

    #[test]
    fn refuses_bytes_the_manifest_doesnt_name() {
        let build = signed(LOGGED, "0.2.0", "linux-amd64", &update_key());
        let mut other = LOGGED.to_vec();
        other[0] ^= 1;
        let error = check(&other, &build, "0.2.0", "linux-amd64", &trust()).unwrap_err();
        assert!(error.contains("checksum"), "{error}");
    }

    #[test]
    fn refuses_a_release_offered_as_another_version_or_platform() {
        let build = signed(LOGGED, "0.2.0", "linux-amd64", &update_key());
        for (version, platform) in [("0.3.0", "linux-amd64"), ("0.2.0", "macos-universal")] {
            let error = check(LOGGED, &build, version, platform, &trust()).unwrap_err();
            assert!(error.contains("update key"), "{error}");
        }
    }

    #[test]
    fn refuses_another_keys_signature() {
        let stranger = SigningKey::from_bytes(&[9; 32]);
        let build = signed(LOGGED, "0.2.0", "linux-amd64", &stranger);
        let error = check(LOGGED, &build, "0.2.0", "linux-amd64", &trust()).unwrap_err();
        assert!(error.contains("update key"), "{error}");
    }

    #[test]
    fn refuses_a_release_the_log_doesnt_hold() {
        // Signed as it should be, but logged under a key that isn't Bramble's.
        let build = signed(LOGGED, "0.2.0", "linux-amd64", &update_key());
        let other_log = Trust::with(
            vec![update_key().verifying_key()],
            &["1a1d40ab5b1cc3bffe06b212bbf42aac295ce65fea95ecd9ddee8ff6da36910b"],
            &SIGSUM_TEST1_2025,
        );
        let error = check(LOGGED, &build, "0.2.0", "linux-amd64", &other_log).unwrap_err();
        assert!(error.contains("public log"), "{error}");
        // And with the release policy, whose logs never saw it.
        let release_logs = Trust {
            policy: &SIGSUM_GENERIC_2025_1,
            ..trust()
        };
        assert!(check(LOGGED, &build, "0.2.0", "linux-amd64", &release_logs).is_err());
        let unproven = Build {
            sigsum_proof: String::new(),
            ..build
        };
        assert!(check(LOGGED, &unproven, "0.2.0", "linux-amd64", &trust()).is_err());
    }

    /// The release signs in Node (scripts/cli-update.ts), and its test pins the same signature
    /// for the same seed and statement, so the two can't drift apart.
    #[test]
    fn signs_the_statement_the_release_signs() {
        let key = update_key();
        let hex = |bytes: &[u8]| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
        assert_eq!(
            hex(key.verifying_key().as_bytes()),
            "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c"
        );
        let signature = key.sign(statement("0.2.0", "linux-amd64", &"ab".repeat(32)).as_bytes());
        assert_eq!(
            hex(&signature.to_bytes()),
            "83a3067e7d03053293231badeb8a933b9a5951c29c498e1540399513383c403f\
             ecca7efd45ce43a2b1c59cb637619b5e34e48babd762bd2de4d89f0916dc8904"
        );
    }

    #[test]
    fn versions_compare_as_numbers_and_only_upwards() {
        assert!(is_newer("0.2.0", "0.1.0"));
        assert!(is_newer("0.10.0", "0.9.9"));
        assert!(is_newer("1.0.0", "0.99.99"));
        assert!(!is_newer("0.1.0", "0.1.0"));
        assert!(!is_newer("0.1.0", "0.2.0"));
        for odd in ["0.2", "0.2.0.1", "0.2.0-rc1", "v0.2.0", "0.2.x", "", "0..2"] {
            assert!(!is_newer(odd, "0.1.0"), "{odd}");
        }
    }

    #[test]
    fn downloads_come_only_from_this_repositorys_releases() {
        assert!(from_our_releases(&format!(
            "{DOWNLOADS}0.2.0-cli/bramble-cli_0.2.0_linux_amd64.tar.gz"
        )));
        for url in [
            "https://github.com/someone/bramble/releases/download/0.2.0-cli/x.tar.gz",
            "http://github.com/bramble-sh/bramble/releases/download/0.2.0-cli/x.tar.gz",
            "https://github.com/bramble-sh/bramble/releases/download/../../other/x",
            "https://github.com/bramble-sh/bramble/releases/download/x?redirect=elsewhere",
            "https://github.com.evil.example/bramble-sh/bramble/releases/download/x",
        ] {
            assert!(!from_our_releases(url), "{url}");
        }
    }

    #[test]
    fn the_built_in_lists_parse() {
        let trust = Trust::release();
        assert_eq!(
            trust.log_keys.len(),
            2,
            "the desktop's signing and backup keys"
        );
    }

    #[test]
    fn the_manifest_reads_as_the_release_writes_it() {
        let manifest: Manifest = serde_json::from_str(
            r#"{
                "version": "0.2.0",
                "release_url": "https://github.com/bramble-sh/bramble/releases/tag/0.2.0-cli",
                "platforms": {
                    "linux-amd64": {
                        "url": "https://github.com/bramble-sh/bramble/releases/download/0.2.0-cli/a.tar.gz",
                        "sha256": "00",
                        "size": 1,
                        "signature": "00",
                        "sigsum_proof": "version=2"
                    }
                }
            }"#,
        )
        .unwrap();
        assert_eq!(manifest.version, "0.2.0");
        assert_eq!(manifest.platforms["linux-amd64"].size, 1);
    }
}
