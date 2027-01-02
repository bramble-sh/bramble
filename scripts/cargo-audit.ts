// Audits the Rust lockfiles against the RustSec advisory database. Dependabot raises only the
// RustSec advisories that also have a GHSA id, so the rest show up here or nowhere. CI runs it on
// every push and pull request, and once a day (.github/workflows/cargo-audit.yml).
//
//   node scripts/cargo-audit.ts        needs cargo-audit: `cargo install cargo-audit --locked`
//
// Fails on a vulnerability or an unsound crate unless ACCEPTED names that advisory for that
// lockfile, and on an ACCEPTED entry a lockfile no longer has, so nothing stays accepted after its
// reason is gone. Unmaintained and yanked crates are listed without failing.

import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const LOCKS = {
	core: "packages/core-rust/Cargo.lock",
	desktop: "clients/desktop/src-tauri/Cargo.lock",
	cli: "clients/cli/src-rust/Cargo.lock",
	store: "packages/vault-store/Cargo.lock",
} as const;
export type Lock = keyof typeof LOCKS;

export interface Accepted {
	id: string;
	locks: Lock[];
	/** Why it can stay for now, and what clears it. */
	why: string;
}

/** Advisories looked at and left for now. Each goes once a lockfile no longer has it. */
export const ACCEPTED: Accepted[] = [
	{
		id: "RUSTSEC-2026-0724",
		locks: ["store"],
		why: "zbus 4 comes only with keyring 3, a dev-dependency for the compatibility tests, so no app ships it. Clears when keyring 3 goes.",
	},
	{
		id: "RUSTSEC-2026-0740",
		locks: ["store"],
		why: "zbus 4 comes only with keyring 3, a dev-dependency for the compatibility tests, so no app ships it. Clears when keyring 3 goes.",
	},
	{
		id: "RUSTSEC-2026-0741",
		locks: ["store"],
		why: "zvariant 4 comes only with zbus 4, from keyring 3, a dev-dependency for the compatibility tests, so no app ships it. Clears when keyring 3 goes.",
	},
];

interface Advisory {
	id: string;
	title: string;
}
interface Crate {
	name: string;
	version: string;
}

/** The parts of a `cargo audit --json` report read here. */
export interface Report {
	vulnerabilities: { list: { advisory: Advisory; package: Crate }[] };
	warnings: Record<string, { kind: string; advisory: Advisory | null; package: Crate }[]>;
}

export interface Finding {
	/** Empty for a yanked crate, which has no advisory. */
	id: string;
	kind: string;
	crate: string;
	title: string;
}

export function findings(report: Report): Finding[] {
	const out: Finding[] = report.vulnerabilities.list.map((v) => ({
		id: v.advisory.id,
		kind: "vulnerability",
		crate: `${v.package.name} ${v.package.version}`,
		title: v.advisory.title,
	}));
	for (const list of Object.values(report.warnings)) {
		for (const w of list) {
			out.push({
				id: w.advisory?.id ?? "",
				kind: w.kind,
				crate: `${w.package.name} ${w.package.version}`,
				title: w.advisory?.title ?? w.kind,
			});
		}
	}
	return out;
}

const BLOCKING = new Set(["vulnerability", "unsound"]);

export interface Verdict {
	failures: string[];
	accepted: string[];
	notes: string[];
}

export function judge(found: Record<Lock, Finding[]>, accepted: Accepted[]): Verdict {
	const verdict: Verdict = { failures: [], accepted: [], notes: [] };
	for (const lock of Object.keys(found) as Lock[]) {
		for (const f of found[lock]) {
			const line = `${lock}: ${[f.id, f.crate].filter(Boolean).join(" ")} (${f.kind}): ${f.title}`;
			if (!BLOCKING.has(f.kind)) verdict.notes.push(line);
			else if (accepted.some((a) => a.id === f.id && a.locks.includes(lock)))
				verdict.accepted.push(line);
			else verdict.failures.push(line);
		}
	}
	for (const a of accepted) {
		for (const lock of a.locks) {
			if (!found[lock]?.some((f) => f.id === a.id)) {
				verdict.failures.push(
					`${lock}: ${a.id} is accepted but no longer found; take it out of ACCEPTED`,
				);
			}
		}
	}
	return verdict;
}

function audit(lock: string, fetch: boolean): Report {
	const args = ["audit", "--json", ...(fetch ? [] : ["--no-fetch"]), "--file", join(ROOT, lock)];
	const run = spawnSync("cargo-audit", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (run.error) {
		throw new Error(
			`cargo-audit didn't start (${run.error.message}): cargo install cargo-audit --locked`,
		);
	}
	// It exits 1 when it finds a vulnerability, so the report, not the status, says how it went.
	try {
		return JSON.parse(run.stdout) as Report;
	} catch {
		throw new Error(`cargo-audit failed on ${lock} (exit ${run.status}):\n${run.stderr}`);
	}
}

function main(): boolean {
	const found = {} as Record<Lock, Finding[]>;
	let fetch = true;
	for (const [name, lock] of Object.entries(LOCKS) as [Lock, string][]) {
		found[name] = findings(audit(lock, fetch));
		fetch = false;
	}
	const { failures, accepted, notes } = judge(found, ACCEPTED);
	for (const line of notes) console.log(`note      ${line}`);
	for (const line of accepted) console.log(`accepted  ${line}`);
	for (const line of failures) console.log(`FAIL      ${line}`);
	console.log(
		failures.length
			? `\n${failures.length} to fix, or to accept in ACCEPTED (scripts/cargo-audit.ts) with the reason.`
			: "\nNothing unaccepted.",
	);
	return failures.length === 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		process.exit(main() ? 0 : 1);
	} catch (e) {
		console.error(e instanceof Error ? e.message : String(e));
		process.exit(1);
	}
}
