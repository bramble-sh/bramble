// node --test scripts/site-script-policy.test.ts
//
// The build's check on bramble.sh's script policy (packages/site/src/script-policy.ts), which both
// halves of the site run over every page they build.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { refusedScripts } from "../packages/site/src/script-policy.ts";

const hash = (script: string) => createHash("sha256").update(script).digest("base64");
const page = (policy: string, body: string, early = "") =>
	`<html><head>${early}<meta http-equiv="content-security-policy" content="${policy}"></head><body>${body}</body></html>`;

const OURS = "go();";
const POLICY = `base-uri 'none'; script-src 'self' 'sha256-${hash(OURS)}'; style-src 'self';`;

describe("refusedScripts", () => {
	it("passes the site's own files and the scripts the policy names", () => {
		const body = `<script type="module" src="/_app/a.js"></script><script type="module">${OURS}</script>`;
		assert.deepEqual(refusedScripts(page(POLICY, body)), []);
	});

	it("names a script the policy doesn't", () => {
		assert.deepEqual(refusedScripts(page(POLICY, "<script>other()</script>")), [
			"<script>other()</script>",
		]);
	});

	it("ends a script where a browser does", () => {
		const body = `<script>${OURS}</script\t\n bar><p onclick="x()"></p><script>other()</script/>`;
		assert.deepEqual(refusedScripts(page(POLICY, body)), [
			'<p onclick="x()">',
			"<script>other()</script/>",
		]);
	});

	it("doesn't read a tag out of a script's code", () => {
		const code = `document.body.innerHTML = '<p onclick="x()">';`;
		const policy = POLICY.replace(hash(OURS), hash(code));
		assert.deepEqual(refusedScripts(page(policy, `<script>${code}</script>`)), []);
	});

	it("names a script from another site, unless the policy has it", () => {
		const body = '<script src="https://js.example.com/v1.js"></script>';
		assert.deepEqual(refusedScripts(page(POLICY, body)), [body]);
		const allowed = POLICY.replace("'self'", "'self' https://js.example.com");
		assert.deepEqual(refusedScripts(page(allowed, body)), []);
		assert.deepEqual(refusedScripts(page(POLICY, '<script src="//x.example/a.js"></script>')), [
			'<script src="//x.example/a.js"></script>',
		]);
	});

	it("names a script inside an attribute", () => {
		assert.deepEqual(refusedScripts(page(POLICY, '<img src="x" onerror="go()">')), [
			'<img src="x" onerror="go()">',
		]);
	});

	it("leaves out what comes before the policy, which it doesn't cover, and data", () => {
		const body = '<script type="application/json">{"a":1}</script>';
		assert.deepEqual(refusedScripts(page(POLICY, body, "<script>theme()</script>")), []);
	});

	it("leaves out code shown as text", () => {
		assert.deepEqual(refusedScripts(page(POLICY, "<code>&lt;a onclick=x&gt;</code>")), []);
	});

	it("refuses a page with no policy, or one that allows any script", () => {
		assert.deepEqual(refusedScripts("<html><head></head><body></body></html>"), [
			"no script policy",
		]);
		const open = POLICY.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'");
		assert.deepEqual(refusedScripts(page(open, "")), ["no script policy"]);
	});
});
