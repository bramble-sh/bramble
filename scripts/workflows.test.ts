// What every GitHub workflow has to keep to.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { it } from "node:test";

const DIR = new URL("../.github/workflows/", import.meta.url);

/** Every workflow's text, by file name. */
const WORKFLOWS = new Map(
	readdirSync(DIR)
		.filter((f) => /\.ya?ml$/.test(f))
		.map((f) => [f, readFileSync(new URL(f, DIR), "utf8")]),
);

/** The lines a workflow's `run:` steps hand to a shell, with their line numbers. */
function shellLines(workflow: string): { line: number; text: string }[] {
	const out: { line: number; text: string }[] = [];
	let runAt: number | null = null;
	for (const [i, text] of workflow.split("\n").entries()) {
		const indent = text.search(/\S/);
		if (indent === -1) continue;
		if (runAt !== null && indent <= runAt) runAt = null;
		const run = /^(\s*(?:- )?)run:/.exec(text);
		if (run) runAt = run[1].length;
		if (runAt !== null) out.push({ line: i + 1, text });
	}
	return out;
}

// GitHub pastes `${{ }}` into the script before the shell reads it, so a value someone typed runs as
// code. In `env:` it stays a value.
it("no shell step has an input or an event's text pasted into it", () => {
	const typed = /\$\{\{[^}]*\b(?:inputs|github\.(?:event|head_ref|ref_name))\b/;
	const found = [...WORKFLOWS].flatMap(([f, workflow]) =>
		shellLines(workflow)
			.filter(({ text }) => typed.test(text))
			.map(({ line, text }) => `${f}:${line}: ${text.trim()}`),
	);
	assert.deepEqual(found, []);
});

/** More than a token to read this repository: a secret, an environment, write access of any kind. */
const CREDENTIAL =
	/\bsecrets\.(?!GITHUB_TOKEN\b)\w|^\s+(?:secrets: inherit|environment:)|^[^#\n]*: write(?:-all)?\b/m;

it("any write permission counts as a credential, a comment about one doesn't", () => {
	assert.match("    permissions:\n      packages: write # the push", CREDENTIAL);
	assert.match("    permissions: { security-events: write }", CREDENTIAL);
	assert.match("permissions: write-all", CREDENTIAL);
	assert.doesNotMatch("    permissions:\n      contents: read", CREDENTIAL);
	assert.doesNotMatch("# needs packages: write", CREDENTIAL);
});

// A tag can be moved to other code, a commit can't. The jobs beside the one with the credential and
// the workflows it calls count too: what they build is what it signs.
it("a workflow that holds a credential pins every action by commit", () => {
	const held = new Set([...WORKFLOWS.keys()].filter((f) => CREDENTIAL.test(WORKFLOWS.get(f)!)));
	const found: string[] = [];
	for (const f of held)
		for (const [i, text] of WORKFLOWS.get(f)!.split("\n").entries()) {
			const used = /^\s*(?:-\s+)?uses:\s*(\S+)/.exec(text)?.[1];
			if (!used) continue;
			if (used.startsWith("./")) held.add(basename(used));
			else if (!/@[0-9a-f]{40}$/.test(used)) found.push(`${f}:${i + 1}: ${used}`);
		}
	assert.deepEqual(found, []);
});

/** One job of a workflow, from its name to the next job's. */
function jobText(file: string, name: string): string {
	const job = WORKFLOWS.get(file)
		?.split(/^ {2}(?=[\w-]+:$)/m)
		.find((j) => j.startsWith(`${name}:`));
	assert.ok(job, `${file} has no job ${name}`);
	return job;
}

// Azure hands a signing token to any job in `windows-signing`, and this job runs SignPath's action.
it("SignPath's token is read only in an environment of its own", () => {
	const sign = jobText("sign-windows.yml", "sign-signpath");
	assert.match(sign, /^ {4}environment: signpath-signing$/m);
	const elsewhere = [...WORKFLOWS].flatMap(([f, workflow]) =>
		workflow
			.replace(sign, "")
			// Whether the repository still has one, which hands over nothing.
			.replaceAll("secrets.SIGNPATH_API_TOKEN == ''", "")
			.split("\n")
			.filter((l) => l.includes("secrets.SIGNPATH_API_TOKEN"))
			.map((l) => `${f}: ${l.trim()}`),
	);
	assert.deepEqual(elsewhere, []);
});

// That token lasts an hour, and the wait is as long as the approvals take.
it("the desktop release waits for Windows before it takes the token that commits", () => {
	const publish = jobText("desktop-release.yml", "publish");
	const wait = publish.indexOf("build-windows.ts --ci-wait");
	const token = publish.indexOf("actions/create-github-app-token@");
	assert.ok(wait > 0 && token > 0, "both steps are there");
	assert.ok(wait < token, "the wait comes first");
});

// GitHub gives out a run's title but not its inputs, so without one every release of an app looks
// the same to whoever approves it.
it("a release's or a deploy's run says what it's for, and the Windows one which desktop release it's for", () => {
	for (const [f, workflow] of WORKFLOWS) {
		const releases =
			/^ {4}environment: (?:[\w-]+-release|windows-signing|service-deploy|server-images)$/m.test(
				workflow,
			);
		if (!releases || !workflow.includes("workflow_dispatch:")) continue;
		assert.match(
			workflow,
			/^run-name: .*(?:inputs\.(?:version|release|service)|github\.ref_name)/m,
			f,
		);
		if (workflow.includes("dry_run:"))
			assert.match(workflow, /^run-name: .*inputs\.dry_run && ' \(dry run\)' \|\| ''/m, f);
	}
	assert.match(
		WORKFLOWS.get("sign-windows.yml") ?? "",
		/^run-name: Windows installer .*', for desktop run \{0\}', inputs\.desktop_run/m,
	);
	assert.match(WORKFLOWS.get("desktop-release.yml") ?? "", /^name: Desktop release$/m);
});
