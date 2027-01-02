// node --test scripts/windows-signer.test.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { missingToSignWindows, windowsSigner } from "./windows-signer.ts";

const AZURE = [
	"AZURE_CLIENT_ID",
	"AZURE_TENANT_ID",
	"AZURE_SIGNING_ENDPOINT",
	"AZURE_SIGNING_ACCOUNT",
	"AZURE_CERTIFICATE_PROFILE",
];
const SIGNPATH = [
	"SIGNPATH_ORGANIZATION_ID",
	"SIGNPATH_PROJECT_SLUG",
	"SIGNPATH_SIGNING_POLICY_SLUG",
];
const TOKEN = "SIGNPATH_API_TOKEN";

/** What GitHub has: secrets under "" are the repository's, the others an environment's. */
const has = (variables: string[], secrets: Record<string, string[]> = {}) => ({
	variables: new Set(variables),
	secrets: (environment = "") => new Set(secrets[environment] ?? []),
});

describe("windowsSigner", () => {
	it("is Azure unless the variable says otherwise", () => {
		assert.equal(windowsSigner(""), "azure");
		assert.equal(windowsSigner("azure\n"), "azure");
		assert.equal(windowsSigner("signpath\n"), "signpath");
		assert.throws(() => windowsSigner("signpth"), /must be azure or signpath/);
	});
});

describe("missingToSignWindows", () => {
	it("asks nothing of SignPath while Azure signs", () => {
		assert.deepEqual(missingToSignWindows("azure", has(AZURE)), []);
		assert.deepEqual(missingToSignWindows("azure", has(AZURE, { "": [TOKEN] })), []);
	});

	it("names each Azure variable that is absent", () => {
		assert.deepEqual(missingToSignWindows("azure", has(AZURE.slice(1))), ["AZURE_CLIENT_ID"]);
	});

	it("takes SignPath's token from its environment", () => {
		assert.deepEqual(
			missingToSignWindows("signpath", has(SIGNPATH, { "signpath-signing": [TOKEN] })),
			[],
		);
		assert.deepEqual(missingToSignWindows("signpath", has(SIGNPATH)), [
			"SIGNPATH_API_TOKEN in the signpath-signing environment",
		]);
	});

	it("refuses a token the whole repository can still read", () => {
		const both = has(SIGNPATH, { "": [TOKEN], "signpath-signing": [TOKEN] });
		assert.match(missingToSignWindows("signpath", both).join(), /still a repository secret/);
	});
});
