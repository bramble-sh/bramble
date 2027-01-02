// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import uiSource from "../../autofill-ui.ts?raw";

// Vault text in the page-side UI is drawn by `[data-tp-text]::before`, never held in a text node,
// so the page's text search and selection can't reach it. See docs/autofill.md, "UI isolation".

beforeEach(() => {
	vi.resetModules();
	vi.stubGlobal("chrome", { i18n: { getMessage: (k: string) => k } });
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.resetModules();
});

function render(markup: string): HTMLElement {
	const el = document.createElement("div");
	el.innerHTML = markup;
	return el;
}

/** The text each `[data-tp-text]` draws, in document order. */
const drawn = (el: HTMLElement) =>
	[...el.querySelectorAll<HTMLElement>("[data-tp-text]")].map((e) => e.dataset.tpText);

/** Assert `texts` are drawn and none of them, nor any part of them, is a text node. */
function expectDrawnOnly(el: HTMLElement, texts: string[]): void {
	for (const text of texts) {
		expect(drawn(el)).toContain(text);
		expect(el.textContent).not.toContain(text);
	}
	for (const e of el.querySelectorAll("[data-tp-text]")) expect(e.childNodes).toHaveLength(0);
}

describe("the picker's shadow rows", () => {
	it("draw a card's name, initials and last four", async () => {
		const { dropdownItem } = await import("./dropdown-item");
		const el = render(dropdownItem({ id: "a", name: "My Visa", secondary: "•••• 1234" }));
		expectDrawnOnly(el, ["My Visa", "MV", "•••• 1234"]);
		expect(el.textContent).not.toContain("1234");
	});

	it("draw a login's name and username", async () => {
		const { dropdownItem } = await import("./dropdown-item");
		const el = render(dropdownItem({ id: "a", name: "GitHub", secondary: "octocat" }));
		expectDrawnOnly(el, ["GitHub", "GI", "octocat"]);
	});

	it("draw the name of the vault they are in", async () => {
		const { rowsByVault } = await import("./dropdown-vault");
		const vaults = [{ name: "Personal", color: "leaf" }, { name: "Family" }];
		const rows = [
			{ id: "v1/a", name: "One", secondary: "", vault: 0 },
			{ id: "v2/a", name: "Two", secondary: "", vault: 1 },
		];
		const el = render(rowsByVault(rows, vaults, (m) => `<i data-entry-id="${m.id}"></i>`).join(""));
		expectDrawnOnly(el, ["Personal", "Family"]);
		const groups = [...el.querySelectorAll('[role="group"]')];
		expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual(["Personal", "Family"]);
		expect(groups.map((g) => g.querySelectorAll("[data-entry-id]").length)).toEqual([1, 1]);
		expect(groups.map((g) => g.className)).toEqual([
			"tp-vault tp-tinted tp-tint-leaf",
			"tp-vault tp-tinted",
		]);
	});

	it("draw a suggested password", async () => {
		const { dropdownSuggest } = await import("./dropdown-suggest");
		expectDrawnOnly(render(dropdownSuggest("Xk9-pLm2-vQ7")), ["Xk9-pLm2-vQ7"]);
	});

	it("draw an alias provider's error message", async () => {
		const { dropdownAlias } = await import("./dropdown-alias");
		const message = "No alias allowance left on the free plan.";
		expectDrawnOnly(render(dropdownAlias({ state: "error", message })), [message]);
	});

	it("keep hostile text inert in the attribute", async () => {
		const { dropdownItem } = await import("./dropdown-item");
		const el = render(dropdownItem({ id: "a", name: '"><img src=x>', secondary: "x" }));
		expect(el.querySelector("img")).toBeNull();
		expect(drawn(el)).toContain('"><img src=x>');
	});
});

describe("the update card", () => {
	it("draws the one login it would update", async () => {
		const { updateLoginBody } = await import("./update-login-body");
		const el = render(
			updateLoginBody({
				title: "t",
				hostname: "github.com",
				primaryAction: "update",
				primaryLabel: "Update",
				candidates: [{ id: "a", name: "GitHub", username: "octocat" }],
			}),
		);
		expectDrawnOnly(el, ["GitHub", "(octocat)"]);
		expect(el.textContent).not.toContain("octocat");
	});

	it("draws every login it offers", async () => {
		const { updateLoginBody } = await import("./update-login-body");
		const el = render(
			updateLoginBody({
				title: "t",
				hostname: "github.com",
				primaryAction: "update",
				primaryLabel: "Update",
				candidates: [
					{ id: "a", name: "Work GitHub", username: "octo-work" },
					{ id: "b", name: "Home GitHub", username: "octo-home" },
				],
			}),
		);
		expectDrawnOnly(el, ["Work GitHub", "octo-work", "Home GitHub", "octo-home"]);
	});
});

describe("the passkey card", () => {
	it("draws the saved accounts it signs in with", async () => {
		const { savePasskeyBody } = await import("./save-passkey-body");
		const el = render(
			savePasskeyBody({
				rpId: "example.com",
				intent: "get",
				primaryLabel: "Use",
				passkeyChoices: [
					{ credentialId: "c1", label: "ada.lovelace@example.com" },
					{ credentialId: "c2", label: "charles" },
				],
			}),
		);
		expectDrawnOnly(el, ["ada.lovelace@example.com", "AL", "charles", "CH"]);
	});

	it("draws the logins a new passkey can join", async () => {
		const { savePasskeyBody } = await import("./save-passkey-body");
		const el = render(
			savePasskeyBody({
				rpId: "example.com",
				intent: "create",
				primaryLabel: "Save",
				candidates: [{ id: "l1", name: "Example Login", username: "alice@example.com" }],
			}),
		);
		expectDrawnOnly(el, ["Example Login", "alice@example.com"]);
	});

	it("draws the login a passkey is added to", async () => {
		const { savePasskeyBody } = await import("./save-passkey-body");
		const el = render(
			savePasskeyBody({
				rpId: "example.com",
				intent: "create",
				primaryLabel: "Add",
				existingLoginName: "Example Login",
			}),
		);
		expectDrawnOnly(el, ["Example Login"]);
	});
});

describe("the vaults on a card", () => {
	const family = { id: "v2", name: "Family", color: "sky", locked: false } as const;
	const work = { id: "v3", name: "Work", locked: true };

	it("are drawn where a new login goes, and in the menu that picks one", async () => {
		const { vaultField, vaultMenu } = await import("./card-vault");
		expectDrawnOnly(render(vaultField(family)), ["Family"]);
		expect(vaultField(undefined)).toBe("");
		expectDrawnOnly(render(vaultMenu([family, work], "v2")), ["Family", "Work"]);
	});

	it("are drawn by each login it could update", async () => {
		const { updateLoginBody } = await import("./update-login-body");
		const card = (candidates: Parameters<typeof updateLoginBody>[0]["candidates"]) =>
			render(
				updateLoginBody({
					title: "t",
					hostname: "github.com",
					primaryAction: "update",
					primaryLabel: "Update",
					candidates,
				}),
			);
		const one = { id: "v2/a", name: "GitHub", username: "octocat", vault: family };
		const two = { ...one, id: "v3/a", vault: work };
		expectDrawnOnly(card([one]), ["Family"]);
		expectDrawnOnly(card([one, two]), ["Family", "Work"]);
		expect(card([{ ...one, vault: undefined }]).querySelector(".tp-vault-tag")).toBeNull();
	});

	it("are drawn by each passkey, and by the login one is added to", async () => {
		const { savePasskeyBody } = await import("./save-passkey-body");
		const base = { rpId: "example.com", primaryLabel: "Use" };
		const passkeyChoices = [
			{ credentialId: "c1", label: "ama", vault: family },
			{ credentialId: "c2", label: "ama", vault: work },
		];
		expectDrawnOnly(render(savePasskeyBody({ ...base, intent: "get", passkeyChoices })), [
			"Family",
			"Work",
		]);
		const added = { existingLoginName: "Example Login", existingLoginVault: family };
		expectDrawnOnly(render(savePasskeyBody({ ...base, intent: "create", ...added })), ["Family"]);
	});

	it("keep a hostile name or colour inert", async () => {
		const { vaultField, vaultMenu } = await import("./card-vault");
		const text = '"><img src=x>';
		const color = 'x" onclick="y' as "sky";
		const bad = { id: text, name: text, color, locked: true };
		for (const markup of [vaultField(bad), vaultMenu([bad], "v2")]) {
			const el = render(markup);
			expect(el.querySelector('img, [onclick], [class*="onclick"]')).toBeNull();
			expect(drawn(el)).toContain(text);
		}
	});
});

describe("every stylesheet", () => {
	// The iframe renderer's alias row is the shadow one's twin (template-parity.test.ts).
	it("draws [data-tp-text] as generated content", async () => {
		const { dropdownStyles } = await import("./dropdown-styles");
		const { cornerStyles } = await import("./corner-styles");
		for (const css of [dropdownStyles, cornerStyles, uiSource]) {
			expect(css.replace(/\s+/g, " ")).toContain(
				"[data-tp-text]::before { content: attr(data-tp-text); }",
			);
		}
	});
});

describe("text nodes", () => {
	// t() answers with the message key here, so a text node is a label key, a symbol, or the page's
	// own words. Vault text below has spaces or punctuation, so it can't pass for a key.
	const PAGE = [
		"example.com",
		"Example Site (example.com)",
		"page-user",
		"https://other.example.com",
	];
	const allowed = (text: string) =>
		/^[a-z][A-Za-z]+$/.test(text) || ["×", "⋯"].includes(text) || PAGE.includes(text);

	function textNodes(el: HTMLElement): string[] {
		const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
		const out: string[] = [];
		for (let n = walker.nextNode(); n; n = walker.nextNode()) {
			if (n.parentElement?.closest("style")) continue;
			const text = n.textContent?.trim();
			if (text) out.push(text);
		}
		return out;
	}

	it("are only labels, symbols and the page's own words, in every page-side template", async () => {
		const { dropdownItem } = await import("./dropdown-item");
		const { dropdownSuggest } = await import("./dropdown-suggest");
		const { dropdownAlias } = await import("./dropdown-alias");
		const { dropdownLocked } = await import("./dropdown-locked");
		const { dropdownNewLogin } = await import("./dropdown-new-login");
		const { updateLoginBody } = await import("./update-login-body");
		const { savePasskeyBody } = await import("./save-passkey-body");
		const { saveLoginBody } = await import("./save-login-body");
		const login = { id: "l1", name: "Vault Login", username: "user@vault.test" };
		const other = { id: "l2", name: "Other Login", username: "other@vault.test" };
		const update = { title: "updateSavedTitle", hostname: "example.com", primaryAction: "update" };
		const passkey = { rpId: "example.com", rpName: "Example Site", primaryLabel: "passkeyUse" };
		const markup = [
			dropdownItem({ id: "a", name: "Vault Card", secondary: "•••• 4242", carried: true }),
			dropdownSuggest("Gen-Pw-1 x"),
			dropdownAlias({ state: "idle" }),
			dropdownAlias({ state: "busy" }),
			dropdownAlias({ state: "error" }),
			dropdownAlias({ state: "error", message: "Plan limit: 5 aliases." }),
			dropdownLocked(),
			dropdownNewLogin(),
			updateLoginBody({ ...update, primaryLabel: "actionUpdate", candidates: [login] }),
			updateLoginBody({ ...update, primaryLabel: "actionUpdate", candidates: [login, other] }),
			savePasskeyBody({
				...passkey,
				intent: "get",
				passkeyChoices: [{ credentialId: "c", label: "user@vault.test" }],
			}),
			savePasskeyBody({ ...passkey, intent: "create", candidates: [login] }),
			savePasskeyBody({
				...passkey,
				intent: "create",
				userName: "page-user",
				existingLoginName: "Vault Login",
				requester: "https://other.example.com",
				pageOrigin: "https://example.com",
			}),
			savePasskeyBody({ ...passkey, intent: "get", locked: true }),
			saveLoginBody({
				hostname: "example.com",
				username: "page-user",
				password: "page pw",
				primaryAction: "save",
				primaryLabel: "actionSave",
			}),
		];
		for (const out of markup) {
			const stray = textNodes(render(out)).filter((text) => !allowed(text));
			expect(stray).toEqual([]);
		}
	});
});
