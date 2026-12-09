import { afterEach, describe, expect, it, vi } from "vitest";

// savePasskeyBody -> t() -> api.i18n.getMessage; stub chrome and (re)import per test.
async function loadSavePasskeyBody() {
	vi.resetModules();
	vi.stubGlobal("chrome", { i18n: { getMessage: (k: string) => k } });
	return (await import("./save-passkey-body")).savePasskeyBody;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.resetModules();
});

const base = { rpId: "example.com", intent: "get" as const, primaryLabel: "Use" };

describe("savePasskeyBody: who is asking", () => {
	// The card renders on the focused page; a request from anywhere else must say where.
	it("names a requester that isn't the page the card is on, by its whole origin", async () => {
		const savePasskeyBody = await loadSavePasskeyBody();
		const out = savePasskeyBody({
			...base,
			requester: "https://evil.example.com",
			pageOrigin: "https://www.example.com",
		});
		expect(out).toContain("passkeyRequestedBy");
		expect(out).toContain("https://evil.example.com");
	});

	// Same host, another port: another site as far as the browser is concerned.
	it("names a requester on the page's host but another port", async () => {
		const savePasskeyBody = await loadSavePasskeyBody();
		const out = savePasskeyBody({
			...base,
			requester: "https://www.example.com:8443",
			pageOrigin: "https://www.example.com",
		});
		expect(out).toContain("https://www.example.com:8443");
	});

	it("adds nothing when the page itself is asking", async () => {
		const savePasskeyBody = await loadSavePasskeyBody();
		const out = savePasskeyBody({
			...base,
			requester: "https://www.example.com",
			pageOrigin: "https://www.example.com",
		});
		expect(out).not.toContain("passkeyRequestedBy");
	});
});
