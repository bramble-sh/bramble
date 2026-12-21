//! `bramble`, the command-line app. See docs/cli.md.

#[cfg(unix)]
pub mod agent;
pub mod cli;
#[cfg(unix)]
pub mod client;
pub mod columns;
pub mod commands;
pub mod engine;
pub mod header;
pub mod i18n;
pub mod net;
pub mod paths;
pub mod protocol;
#[cfg(unix)]
pub mod update;
pub mod web;

/// The TypeScript half (core included), bundled by `pnpm --filter @vault/platform-cli build`.
/// The release stage while the command-line app is a pre-release ("alpha"), from Cargo.toml's
/// [package.metadata.bramble]; empty once it graduates.
pub const STAGE: &str = env!("BRAMBLE_STAGE");
/// The version as `--version` shows it: "0.1.0 (alpha)", the bare version once there's no stage.
pub const VERSION: &str = env!("BRAMBLE_VERSION");

pub const BUNDLE: &str = include_str!(concat!(env!("OUT_DIR"), "/bramble-cli.js"));
