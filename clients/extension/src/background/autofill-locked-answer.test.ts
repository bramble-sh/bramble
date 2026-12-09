import { aliasConfiguredHintKeyFor } from "@core/aliases";
import { VAULT_REGISTRY_KEY } from "@core/vault/vault-registry";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadBackground, pageSender, setAutofillIndex, TEST_VEK_KEY } from "../test/test-harness";

// A page sees what the picker and marks draw, so a locked vault must answer every site alike:
// whether the user has a login there, or an alias provider at all, is the vault's to keep.

afterEach(() => vi.unstubAllGlobals());

const query = { type: "AUTOFILL_QUERY", hasLogin: true };

describe("a locked vault's answer to a page", () => {
	it("is the same on a site with a saved login as on one without", async () => {
		const bg = await loadBackground({
			sessionSeed: { [TEST_VEK_KEY]: "SEED" },
			localSeed: {
				// Just made, or the storage layer reaps it as a vault that never got a blob.
				[VAULT_REGISTRY_KEY]: { vaults: [{ id: "v1", label: "", createdAt: Date.now() }] },
				[aliasConfiguredHintKeyFor("v1")]: true,
			},
		});
		await setAutofillIndex(bg, [
			{
				type: "login",
				id: "a",
				hostnames: ["example.com"],
				name: "Example",
				username: "u",
				password: "p",
			},
		]);
		await bg.send({ type: "CRYPTO_LOCK" });

		const saved = await bg.send(query, pageSender("example.com", 4));
		const other = await bg.send(query, pageSender("other.test", 5));
		expect(saved.resp.data.locked).toBe(true);
		expect(saved.resp.data.aliasReady).toBeUndefined();
		const { generated: _a, ...savedRest } = saved.resp.data;
		const { generated: _b, ...otherRest } = other.resp.data;
		expect(savedRest).toEqual(otherRest);
	});

	it("leaves no list of saved sites behind, and clears one an earlier version wrote", async () => {
		const bg = await loadBackground({
			localSeed: { "autofill.knownHostnames": ["example.com", "bank.test"] },
		});
		await bg.flush();
		expect(bg.state.local["autofill.knownHostnames"]).toBeUndefined();
	});
});
