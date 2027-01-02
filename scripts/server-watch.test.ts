// The hosted services' check on app1 (scripts/server-watch.ts): its rules, without the network.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	type Deploy,
	IMAGE_EPOCH,
	newest,
	parseLog,
	runFindings,
	versionFindings,
} from "./server-watch.ts";

const sha = (c: string) => c.repeat(40);
const image = (c: string) => `ghcr.io/bramble-sh/mailbox@sha256:${c.repeat(64)}`;
const deploy = (c: string, service = "mailbox"): Deploy => ({
	time: "2026-12-22T12:00:00Z",
	service,
	image: image(c),
	commit: sha(c),
	run: "https://github.com/bramble-sh/bramble/actions/runs/1",
});

describe("the deploy log", () => {
	it("reads one deploy a line, and the newest of a service is its last", () => {
		const log = parseLog(
			[deploy("a"), deploy("b", "relay"), deploy("c")].map((d) => JSON.stringify(d)).join("\n"),
		);
		assert.equal(newest(log, "mailbox")?.commit, sha("c"));
		assert.equal(newest(log, "relay")?.commit, sha("b"));
		assert.equal(newest(log, "nothing"), null);
	});

	it("refuses a line missing a field", () => {
		assert.throws(() => parseLog(JSON.stringify({ service: "mailbox" })), /no time/);
	});
});

describe("what the service says it runs", () => {
	it("passes when it's the newest deploy", () => {
		assert.deepEqual(
			versionFindings("mailbox", { image: image("c"), commit: sha("c") }, deploy("c")),
			[],
		);
	});

	it("fails an older deploy, another image, or none on the log", () => {
		assert.deepEqual(
			versionFindings("mailbox", { image: image("a"), commit: sha("a") }, deploy("c")),
			["what runs isn't the newest deploy on the log", "the commit isn't the newest deploy's"],
		);
		assert.deepEqual(
			versionFindings(
				"mailbox",
				{ image: `docker.io/x/mailbox@sha256:${"c".repeat(64)}`, commit: sha("c") },
				deploy("c"),
			)[0],
			"/version names no ghcr.io/bramble-sh/mailbox image by digest",
		);
		assert.deepEqual(versionFindings("mailbox", { image: null, commit: null }, null), [
			"/version names no ghcr.io/bramble-sh/mailbox image by digest",
			"/version names no commit",
			"the deploys branch has no deploy of mailbox",
		]);
	});

	it("fails an image named by a tag, or by anything but a whole digest", () => {
		for (const said of [
			"ghcr.io/bramble-sh/mailbox:latest",
			image("c").slice(0, -1),
			`${image("c")}0`,
			image("C"),
			` ${image("c")}`,
			image("c").replace("mailbox", "relay"),
		]) {
			assert.deepEqual(
				versionFindings(
					"mailbox",
					{ image: said, commit: sha("c") },
					{ ...deploy("c"), image: said },
				),
				["/version names no ghcr.io/bramble-sh/mailbox image by digest"],
				said,
			);
		}
	});
});

describe("the run that deployed it", () => {
	const good = {
		path: ".github/workflows/server-deploy.yml",
		head_branch: "main",
		head_sha: sha("c"),
		conclusion: "success",
	};

	it("passes server-deploy.yml from main, that commit, succeeded", () => {
		assert.deepEqual(runFindings(good, sha("c")), []);
	});

	it("fails another workflow, branch or commit, or a run that didn't succeed", () => {
		assert.equal(runFindings({ ...good, path: ".github/workflows/x.yml" }, sha("c")).length, 1);
		assert.equal(runFindings({ ...good, head_branch: "fork" }, sha("c")).length, 1);
		assert.equal(runFindings(good, sha("d")).length, 1);
		assert.equal(runFindings({ ...good, conclusion: "failure" }, sha("c")).length, 1);
	});
});

// BuildKit's rewrite-timestamp only lowers a later time to SOURCE_DATE_EPOCH. A commit can be dated
// after the deploy that builds it, and that build then keeps the times it ran at, which no rebuild
// can match.
describe("the timestamps in a published image", () => {
	const workflow = readFileSync(
		new URL("../.github/workflows/server-deploy.yml", import.meta.url),
		"utf8",
	);

	it("are one time before any build, not the commit's", () => {
		assert.equal(IMAGE_EPOCH, "0");
	});

	it("are the ones server-deploy.yml builds a published image with", () => {
		assert.match(workflow, new RegExp(`echo "SOURCE_DATE_EPOCH=${IMAGE_EPOCH}"`));
	});
});
