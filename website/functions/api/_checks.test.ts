// node --test website/functions/api/_checks.test.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ed25519Hex, readChecks, readVolunteers } from "./_checks.ts";

const job = (name: string, conclusion: string, at = "2026-12-01T10:00:00Z") => ({
	name,
	conclusion,
	completed_at: at,
	html_url: `https://github.com/x/job/${encodeURIComponent(name)}-${at}`,
});

/** A run of the repository's own, as GitHub lists it. */
const ours = (id: number, event = "schedule") => ({
	id,
	event,
	repository: { full_name: "bramble-sh/bramble" },
	head_repository: { full_name: "bramble-sh/bramble" },
});

/** A repository whose newest daily run passed everything but a cancelled Android rebuild. */
const answers = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	"/actions/workflows/verify-releases.yml/runs?branch=main&status=completed&per_page=5": {
		workflow_runs: [ours(2), ours(1)],
	},
	"/actions/runs/2/jobs?per_page=100": {
		jobs: [
			job("Rebuild chromium", "success"),
			job("Rebuild firefox", "failure"),
			job("Rebuild android", "cancelled"),
			job("Rebuild desktop (Linux amd64)", "success"),
			job("Rebuild desktop (Linux arm64)", "timed_out"),
			job("Rebuild desktop (Windows)", "success"),
			job("Monitor the Sigsum logs", "success"),
			job("Rebuild 1.37.0-firefox", "skipped"),
		],
	},
	"/actions/runs/1/jobs?per_page=100": {
		jobs: [job("Rebuild android", "success", "2026-11-30T10:00:00Z")],
	},
	"/actions/workflows/server-watch.yml/runs?branch=main&status=completed&per_page=5": null,
	"bramble-sh/bramble-attest /actions/workflows/daily.yml/runs?branch=main&status=completed&per_page=5":
		null,
	...overrides,
});

const reader = (table: Record<string, unknown>) => {
	const asked: string[] = [];
	// Another repository's paths are asked as "<repo> <path>".
	const get = async (path: string, repo?: string) => {
		const key = repo ? `${repo} ${path}` : path;
		asked.push(key);
		if (!(key in table)) throw new Error(`unexpected ${key}`);
		return table[key];
	};
	return { get, asked };
};

describe("readChecks", () => {
	it("takes each job's newest finished result, skipping cancelled and skipped ones", async () => {
		const { get } = reader(answers());
		const checks = await readChecks(get);
		assert.deepEqual(
			checks.map((c) => [c.id, c.status, c.at]),
			[
				["chromium", "pass", "2026-12-01T10:00:00Z"],
				["firefox", "fail", "2026-12-01T10:00:00Z"],
				["android", "pass", "2026-11-30T10:00:00Z"],
				["desktop-amd64", "pass", "2026-12-01T10:00:00Z"],
				["desktop-arm64", "fail", "2026-12-01T10:00:00Z"],
				["desktop-windows", "pass", "2026-12-01T10:00:00Z"],
				["sigsum", "pass", "2026-12-01T10:00:00Z"],
				["mailbox", "none", undefined],
				["relay", "none", undefined],
				["attest", "none", undefined],
			],
		);
		assert.match(checks[0]?.url ?? "", /^https:\/\/github\.com\//);
	});

	it("stops reading runs once every check of a workflow is answered", async () => {
		const { get, asked } = reader(
			answers({
				"/actions/workflows/server-watch.yml/runs?branch=main&status=completed&per_page=5": {
					workflow_runs: [ours(9), ours(8, "workflow_dispatch")],
				},
				"/actions/runs/9/jobs?per_page=100": {
					jobs: [
						job("Check the hosted mailbox", "success"),
						job("Check the hosted relay", "failure"),
					],
				},
			}),
		);
		const checks = await readChecks(get);
		assert.deepEqual(
			checks.filter((c) => c.id === "mailbox" || c.id === "relay").map((c) => c.status),
			["pass", "fail"],
		);
		assert.ok(!asked.includes("/actions/runs/8/jobs?per_page=100"));
	});

	it("throws on a failed GitHub call, so the cache serves its last good copy", async () => {
		await assert.rejects(
			readChecks(async () => {
				throw new Error("github 403");
			}),
			/github 403/,
		);
	});

	it("never takes a run from a fork's pull request", async () => {
		const fork = {
			id: 6,
			event: "pull_request",
			repository: { full_name: "bramble-sh/bramble" },
			head_repository: { full_name: "someone/bramble" },
		};
		const { get, asked } = reader(
			answers({
				"/actions/workflows/server-watch.yml/runs?branch=main&status=completed&per_page=5": {
					workflow_runs: [fork],
				},
			}),
		);
		const checks = await readChecks(get);
		assert.deepEqual(
			checks.filter((c) => c.id === "mailbox").map((c) => c.status),
			["none"],
		);
		assert.ok(!asked.includes("/actions/runs/6/jobs?per_page=100"));
	});

	it("reads the volunteers' daily check from bramble-attest", async () => {
		const { get } = reader(
			answers({
				"bramble-sh/bramble-attest /actions/workflows/daily.yml/runs?branch=main&status=completed&per_page=5":
					{ workflow_runs: [ours(7)] },
				"bramble-sh/bramble-attest /actions/runs/7/jobs?per_page=100": {
					jobs: [job("Compare the logs", "success")],
				},
			}),
		);
		const checks = await readChecks(get);
		assert.deepEqual(
			checks.filter((c) => c.id === "attest").map((c) => c.status),
			["pass"],
		);
	});
});

// The owner's attest key: ssh-ed25519, and its 32 bytes.
const KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIC3U8lruxpPTXxOQLrQHohk0vc2NnKYpFlaxklHO7WXV bramble-attest";
const HEX = "2dd4f25aeec693d35f13902eb407a21934bdcd8d9ca6291656b19251ceed65d5";
const encoded = (value: unknown) =>
	btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))));

describe("readVolunteers", () => {
	it("names each volunteer by their display name, or their name, with their key's bytes", async () => {
		const file = [
			{ name: "owner", user: "attest-owner", key: KEY, display: "Bramble (our own check)" },
			{ name: "zoë", user: "attest-zoe", key: KEY, display: null },
			{ name: "broken", user: "attest-broken", key: "ssh-rsa AAAA", display: null },
		];
		const volunteers = await readVolunteers(
			reader({
				"bramble-sh/bramble-attest /contents/volunteers.json?ref=main": { content: encoded(file) },
			}).get,
		);
		assert.deepEqual(volunteers, [
			{ key: HEX, name: "Bramble (our own check)" },
			{ key: HEX, name: "zoë" },
		]);
	});

	it("leaves out a retired volunteer", async () => {
		const file = [{ name: "gone", user: "attest-gone", key: KEY, display: null, retired: true }];
		const volunteers = await readVolunteers(
			reader({
				"bramble-sh/bramble-attest /contents/volunteers.json?ref=main": { content: encoded(file) },
			}).get,
		);
		assert.deepEqual(volunteers, []);
	});

	it("has none while the repository or the file isn't there", async () => {
		const volunteers = await readVolunteers(
			reader({ "bramble-sh/bramble-attest /contents/volunteers.json?ref=main": null }).get,
		);
		assert.deepEqual(volunteers, []);
	});

	it("reads an ssh-ed25519 line's key, and nothing else", () => {
		assert.equal(ed25519Hex(KEY), HEX);
		assert.equal(ed25519Hex("ssh-rsa AAAAB3NzaC1yc2E="), null);
		assert.equal(ed25519Hex("nonsense"), null);
	});
});
