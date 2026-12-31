import { execFileSync } from "node:child_process";
import { enableSeveralVaults, optionsUrl, waitOutPickerClickGuard } from "../extension/helpers";
import { DESKTOP_PW, desk, expect, test } from "./fixtures";
import {
	desktopAddLogin,
	desktopAddVaultBeside,
	desktopApprove,
	desktopConnect,
	desktopOpenVaults,
	desktopSwitchTo,
	desktopSymbols,
	joinFromSetup,
	linkFromSetup,
	setSeveralVaults,
} from "./steps";

test.use({ ownApp: "common-password" });
test.skip(
	process.platform !== "linux" || !process.env.BRAMBLE_TEST_BUS,
	"Requires the isolated Linux desktop harness",
);

const passwords = [DESKTOP_PW, "Family-4KBp-q8na", "Shop-6rk4-9wc2"];
const common = "Cedar-rain-52-brook";
const lock = () =>
	desk(`
		await front();
		await click(/^Lock all vaults$/);
		await waitFor(() => find(/^Unlock all vaults with common password$/));
	`);
const unlock = (password: string) =>
	desk(`
		await front();
		await click(/^Unlock all vaults with common password$/);
		await fillLabel(/^Common password$/, ${JSON.stringify(password)});
		await click(/^Unlock selected vaults$/);
		await waitFor(() => find(/^Add New$/) || document.querySelector("[role=alert]")).catch(
			missing("unlock"),
		);
		return document.querySelector("[role=alert]")?.textContent ?? "";
	`);

test("a browser unlocks only its two linked vaults out of three", async ({ ext, desktop }) => {
	test.setTimeout(240_000);
	await enableSeveralVaults(ext.context);
	await desktopConnect();
	const shown = await linkFromSetup(ext.page);
	expect(await desktopSymbols()).toBe(shown);
	await ext.page.getByRole("button", { name: "They match" }).click();
	await desktopApprove();
	await joinFromSetup(ext.page);
	await desk("await click(/^Go to vault$/);");
	const approved = () =>
		ext.page.evaluate(async () => {
			const response = await chrome.runtime.sendMessage({ type: "DESKTOP_LINK_PICK", check: true });
			return response?.data === true;
		});
	expect(await approved()).toBe(false);
	const settings = await ext.popup();
	await settings.getByRole("button", { name: "Settings" }).click();
	await settings.getByRole("button", { name: "Security", exact: true }).click();
	await expect(settings.getByText("Common password", { exact: true })).toBeVisible();
	await expect(settings.getByText(/In the desktop app, go to Settings › Security/)).toBeVisible();
	await expect(settings.getByLabel("Common password", { exact: true })).toHaveCount(0);
	await desktopAddLogin("Personal supplies", {
		username: "personal@example.com",
		password: "Laptop-Test-834",
		url: "https://fill.example.com",
	});
	await desktopAddVaultBeside("Family", passwords[1]);
	await desktopAddLogin("Family groceries", {
		username: "family@example.com",
		password: "Basket-Test-427",
		url: "https://fill.example.com",
	});
	// A second independent pairing, with its own sync group and browser key.
	await ext.page.goto(optionsUrl(ext.extensionId));
	await desktopConnect(passwords[1]);
	expect(await linkFromSetup(ext.page)).toBe(await desktopSymbols());
	await ext.page.getByRole("button", { name: "They match" }).click();
	await desktopApprove();
	await joinFromSetup(ext.page, passwords[1]);
	expect(await ext.storedKeys("desktopLink:")).toHaveLength(2);
	await desk("await click(/^Go to vault$/);");
	await desktopAddVaultBeside("Shop", passwords[2]);
	await desktopAddLogin("Shop supplies", {
		username: "shop@example.com",
		password: "Cart-Test-346",
		url: "https://fill.example.com",
	});
	await desktopSwitchTo("Vault 1");
	await desk(`
		await front();
		await click(/^Settings$/);
		await click(/^Security$/);
		await click(/^Set up$/);
		await click(/^Select all$/, "label");
		const pw = ${JSON.stringify(passwords)};
		const labels = ["Vault 1", "Family", "Shop"];
		for (let i = 0; i < 3; i++)
			await fillLabel(new RegExp("^Master password for " + labels[i] + "$"), pw[i]);
		await fillLabel(/^Common password$/, ${JSON.stringify(common)});
		await fillLabel(/^Confirm common password$/, ${JSON.stringify(common)});
		await click(/Keep unlocked until Bramble quits/, "label");
		const checks = [...document.querySelectorAll("form input[type=checkbox]")];
		if (checks.length !== 7)
			throw new Error("expected two vault links, found " + checks.length + " choices");
		for (const [index, link] of checks.slice(-2).entries()) {
			link.click();
			await waitFor(
				() =>
					document.querySelectorAll("form input[type=checkbox]").length === checks.length + index + 1,
			);
		}
		const editing = [...document.querySelectorAll("form input[type=checkbox]")].filter(
			(el) => !el.checked,
		);
		if (editing.length !== 2) throw new Error("both permissions must start off");
		for (const checkbox of editing) checkbox.click();
		await click(/^Save common password$/);
		await waitFor(() => find(/^Manage$/) || document.querySelector("[role=alert]"), 20000).catch(
			missing("save"),
		);
		if (!find(/^Manage$/)) throw new Error(document.querySelector("[role=alert]")?.textContent);
		await click(/^Go to vault$/);
	`);
	await expect.poll(approved).toBe(true);
	await settings.evaluate(() => window.dispatchEvent(new Event("focus")));
	await expect(settings.getByText(/This browser is approved/)).toBeVisible();
	await settings.close();
	await lock();
	await setSeveralVaults(false);
	await expect.poll(approved).toBe(false);
	expect(await desk("return !!find(/^Unlock all vaults with common password$/);")).toBe(false);
	expect(await desktopOpenVaults()).toEqual([]);
	await setSeveralVaults(true);
	await expect.poll(approved).toBe(true);
	expect(await desktopOpenVaults()).toEqual([]);
	await desk(`
		await click(/^Unlock all vaults with common password$/);
		await fillLabel(/^Common password$/, ${JSON.stringify(common)});
		find(/^Unlock selected vaults$/).click();
		await waitFor(() => find(/^Unlocking…$/));
		find(/^Close$/, "[role=dialog] button").click();
		await sleep(900);
	`);
	expect(await desktopOpenVaults()).toEqual([]);
	expect(await unlock("Not-the-local-password")).toContain("Incorrect common password");
	expect(await desktopOpenVaults()).toEqual([]);
	await desk("await click(/^Close$/);");
	expect(await unlock(common)).toBe("");
	expect(await desktopOpenVaults()).toEqual(["Family", "Shop", "Vault 1"]);
	await ext.restart();
	const beforeRestart = await ext.popup();
	await beforeRestart.getByRole("button", { name: "Unlock browser vaults", exact: true }).click();
	await desk("await click(/^Approve$/);");
	await expect(beforeRestart.getByText("Family groceries", { exact: true })).toBeVisible();
	// The ordinary extension lock must also revoke access when no browser key is open.
	const revoked = await beforeRestart.evaluate(async () => {
		const { data: session } = await chrome.runtime.sendMessage({
			type: "DESKTOP_LINK_PICK",
			session: true,
		});
		if (!session?.startsWith("manage:")) return false;
		const lock = await chrome.runtime.sendMessage({ type: "CRYPTO_LOCK" });
		const stale = await chrome.runtime.sendMessage({
			type: "DESKTOP_LINK_ENTRIES",
			session,
			action: { kind: "list" },
		});
		return lock?.ok === true && stale?.ok === false && stale.error === "unavailable";
	});
	expect(revoked).toBe(true);
	await expect(beforeRestart.getByText("Family groceries")).toHaveCount(0);
	expect(await desktopOpenVaults()).toEqual(["Family", "Shop", "Vault 1"]);
	await beforeRestart.getByRole("button", { name: "Unlock browser vaults", exact: true }).click();
	await desk("await click(/^Approve$/);");
	await expect(beforeRestart.getByText("Family groceries", { exact: true })).toBeVisible();
	// Hide and restore a vault between polls, leaving its desktop keys open.
	await desk(`
		const { desktopStorage } = await import("/src/adapters/storage.ts");
		const registry = await desktopStorage.getMeta("vault.registry");
		const into = registry.vaults.find(v => v.label === "Shop").id;
		const vaults = registry.vaults.map(v => v.label === "Family"
			? { ...v, hidden: { at: Date.now(), blobHash: "demo", into } }
			: v);
		await desktopStorage.setMeta("vault.registry", { ...registry, vaults });
		await desktopStorage.setMeta("vault.registry", registry);
	`);
	await expect(beforeRestart.getByText("Family groceries")).toHaveCount(0);
	expect(await desktopOpenVaults()).toEqual(["Family", "Shop", "Vault 1"]);
	await beforeRestart.getByRole("button", { name: "Unlock browser vaults", exact: true }).click();
	await desk("await click(/^Approve$/);");
	await expect(beforeRestart.getByText("Family groceries", { exact: true })).toBeVisible();
	await ext.restart();
	expect(await desktopOpenVaults()).toEqual(["Family", "Shop", "Vault 1"]);
	const popup = await ext.popup();
	const lockButton = popup.getByRole("button", { name: "Lock vault", exact: true });
	await expect(
		lockButton.or(popup.getByRole("button", { name: "Fill from desktop" })).first(),
	).toBeVisible();
	if (await lockButton.isVisible()) await lockButton.click();
	const pick = popup.getByRole("button", { name: "Fill from desktop" });
	await expect(pick).toBeVisible();
	const ready = popup.getByText("Unlocked on this computer", { exact: true });
	const unlockFromBrowser = popup.getByRole("button", {
		name: "Unlock selected vaults with common password",
		exact: true,
	});
	const requestAccess = popup.getByRole("button", { name: "Unlock browser vaults", exact: true });
	await expect(requestAccess).toBeVisible();
	await expect(ready).toHaveCount(0);
	await expect(popup.getByText("Family groceries")).toHaveCount(0);
	await requestAccess.click();
	await desk(`
		await waitFor(() => find(/^Approve$/)).catch(missing("desktop confirmation"));
		const dialog = document.querySelector("[role=dialog]");
		if (
			!dialog ||
			dialog.querySelector("input[type=password]") ||
			dialog.textContent.includes("Shop") ||
			!dialog.textContent.includes("Family") ||
			!dialog.textContent.includes("Vault 1")
		)
			throw new Error("wrong confirmation scope");
		await click(/^Close$/);
	`);
	await popup.bringToFront();
	await expect(ready).toHaveCount(0);
	await requestAccess.click();
	await desk("await click(/^Approve$/);");
	await popup.bringToFront();
	await expect(ready).toBeVisible();
	await expect(popup.locator('input[type="password"]')).toHaveCount(0);
	for (const name of ["Personal supplies", "Family groceries"])
		await expect(popup.getByText(name, { exact: true })).toBeVisible();
	await expect(popup.getByText(/Shop/)).toHaveCount(0);
	// Use a real entry and its current revision. Only the desktop fixture can look them up.
	const outside = await desk<{ vault: string; id: string; revision: string }>(`
		const { desktopStorage } = await import("/src/adapters/storage.ts");
		const { serveOperation } = await import("/src/adapters/desktop-entries.ts");
		const vault = (await desktopStorage.getMeta("vault.registry")).vaults.find(
			(v) => v.label === "Shop",
		).id;
		const read = (action) => serveOperation({ ticket: 0, ids: [vault], action });
		const list = await read({ kind: "list" });
		const id = list.vaults[0].rows.find((r) => r.name === "Shop supplies").id;
		const { revision } = await read({ kind: "read", id, vault });
		if (!revision) throw Error("Missing test entry revision");
		return { vault, id, revision };
	`);
	const denied = await popup.evaluate(async ({ vault, id, revision }) => {
		const { data: session } = await chrome.runtime.sendMessage({
			type: "DESKTOP_LINK_PICK",
			session: true,
		});
		if (!session?.startsWith("manage:")) return false;
		const list = await chrome.runtime.sendMessage({
			type: "DESKTOP_LINK_ENTRIES",
			session,
			action: { kind: "list" },
		});
		if (
			!list?.ok ||
			list.data?.kind !== "list" ||
			list.data.vaults.length !== 2 ||
			list.data.vaults.some((v: { id: string }) => v.id === vault)
		)
			return false;
		const data = {
			type: "login",
			name: "Should never exist",
			username: "test@example.com",
			password: "Example-only-45",
			urls: [],
		};
		for (const action of [
			{ kind: "read", id, vault },
			{ kind: "add", vault, data },
			{ kind: "edit", id, revision, vault, data },
		]) {
			const result = await chrome.runtime.sendMessage({
				type: "DESKTOP_LINK_ENTRIES",
				session,
				action,
			});
			if (result?.ok !== false || result.error !== "unavailable") return false;
		}
		return true;
	}, outside);
	expect(denied).toBe(true);
	const search = popup.getByLabel("Search vault", { exact: true });
	await search.fill("family@example.com");
	await expect(popup.getByText("Personal supplies", { exact: true })).toHaveCount(0);
	await expect(popup.getByText("Family groceries", { exact: true })).toBeVisible();
	await search.fill("");
	await popup.getByRole("button", { name: "Add New" }).click();
	await popup.getByRole("button", { name: /Secure note Store sensitive text/ }).click();
	await popup
		.getByRole("dialog")
		.getByRole("button", { name: /Family/ })
		.click();
	await popup.locator("input[name=name]").fill("Shared list");
	await popup.locator("textarea[name=notes]").fill("Fictional groceries");
	await popup.getByRole("button", { name: "Save Secure note" }).click();
	await popup.getByText("Shared list", { exact: true }).click();
	await expect(popup.getByText("Fictional groceries", { exact: true })).toBeVisible();
	await popup.getByRole("button", { name: "Edit entry" }).click();
	await popup.locator("input[name=name]").fill("Updated list");
	await popup.getByRole("button", { name: "Save Secure note" }).click();
	await expect(popup.getByText("Updated list", { exact: true })).toBeVisible();
	await desktopSwitchTo("Family");
	await desk('await waitFor(()=>text().includes("Updated list")).catch(missing("desktop edit"));');
	// A stale browser edit must never overwrite a later desktop edit.
	await popup.bringToFront();
	await popup.getByText("Updated list", { exact: true }).click();
	await popup.getByRole("button", { name: "Edit entry" }).click();
	await popup.locator("input[name=name]").fill("Stale list");
	await desk(`
		await front();
		await click(/^Updated list$/, "h4");
		await click(/^Edit entry$/);
		await fill("input[name=name]", "Latest list");
		await click(/^Save Secure note$/);
		await waitFor(() => text().includes("Latest list")).catch(missing("concurrent edit"));
		await click(/^Go to vault$/);
	`);
	await popup.bringToFront();
	await popup.getByRole("button", { name: "Save Secure note" }).click();
	await expect(popup.getByText("This entry has changed. Reopen it before editing.")).toBeVisible();
	await popup.getByRole("button", { name: "Cancel" }).click();
	await expect(popup.getByText("Stale list", { exact: true })).toHaveCount(0);
	await popup.getByText("Latest list", { exact: true }).click();
	await expect(popup.getByText("Fictional groceries", { exact: true })).toBeVisible();
	await desktopSwitchTo("Vault 1");
	await lock();
	await expect(ready).toHaveCount(0);
	await expect(popup.getByText("Fictional groceries", { exact: true })).toHaveCount(0);
	await expect(unlockFromBrowser).toBeVisible();
	// No vault selected on the desktop, no sign-in page open in the browser.
	await desk(`
		document.querySelector("[data-testid=active-vault-label]")?.click();
		await waitFor(() => text().includes("Choose a vault to unlock"));
	`);
	await popup.bringToFront();
	await unlockFromBrowser.click();
	await desk(`
		await waitFor(() => find(/^Unlock selected vaults$/)).catch(missing("browser unlock"));
		await click(/^Close$/);
	`);
	expect(await desktopOpenVaults()).toEqual([]);
	await popup.bringToFront();
	await unlockFromBrowser.click();
	await desk(`
		await waitFor(() => find(/^Unlock selected vaults$/)).catch(missing("browser unlock"));
		await fillLabel(/^Common password$/, ${JSON.stringify(common)});
		await click(/^Unlock selected vaults$/);
		await waitFor(() => find(/^Add New$/));
	`);
	expect(await desktopOpenVaults()).toEqual(["Family", "Vault 1"]);
	await popup.bringToFront();
	await expect(ready).toBeVisible();
	await expect(unlockFromBrowser).toHaveCount(0);
	// Exercise the field menu as well as the toolbar in this disposable profile.
	await popup.evaluate(() => chrome.storage.local.set({ "pref.autofillTrigger": "focus" }));
	const site = await ext.context.newPage();
	await site.route("https://fill.example.com/**", (route) =>
		route.fulfill({
			contentType: "text/html",
			body: '<form><input id="user" autocomplete="username"><input id="pass" type="password" autocomplete="current-password"><button>Sign in</button></form>',
		}),
	);
	const xdo = (...args: string[]) =>
		execFileSync("xdotool", args, { encoding: "utf8", stdio: "pipe" }).trim();
	const panel = () => {
		try {
			return xdo("search", "--onlyvisible", "--name", "Bramble Quick Access");
		} catch {
			return "";
		}
	};
	expect(panel()).toBe("");
	const select = async (term: string, step?: "navigate" | "unlock" | "inline" | "blocked") => {
		await site.goto("https://fill.example.com/login");
		await site.bringToFront();
		if (step === "inline") {
			await site.locator("#user").click();
			const frame = () => site.frames().find((f) => f.url().includes("autofill-ui.html"));
			await expect.poll(frame).toBeDefined();
			const row = frame()!.getByText("Fill from desktop", { exact: true });
			await expect(row).toBeVisible();
			await waitOutPickerClickGuard(site);
			await row.click();
		} else {
			await site.locator("#user").focus();
			// A toolbar popup leaves the site active. Keep it in front in the test too.
			await pick.evaluate((button) => (button as HTMLButtonElement).click());
		}
		if (step === "unlock") {
			await desk(`
				await waitFor(() => find(/^Unlock selected vaults$/)).catch(missing("browser unlock"));
				await fillLabel(/^Common password$/, ${JSON.stringify(common)});
				await click(/^Unlock selected vaults$/);
			`);
		}
		await expect.poll(panel, { timeout: 10000 }).not.toBe("");
		const chooser = panel();
		xdo("windowactivate", "--sync", chooser);
		// Quick Access is a separate WebKit window outside Playwright's browser.
		await expect.poll(() => xdo("getactivewindow")).toBe(chooser);
		await site.waitForTimeout(500);
		xdo("type", "--delay", "60", term.toLowerCase());
		await site.waitForTimeout(750);
		if (step === "navigate") {
			await site.goto("https://fill.example.com/different");
			await expect.poll(panel).toBe("");
			return;
		}
		xdo("key", "Return");
		if (step === "blocked") {
			await site.waitForTimeout(500);
			await expect(site.locator("#user")).toHaveValue("");
			await expect(site.locator("#pass")).toHaveValue("");
			expect(panel()).not.toBe("");
			xdo("key", "Escape");
		}
		await expect.poll(panel, { message: `Quick Access after searching for ${term}` }).toBe("");
	};
	await select("groceries", "navigate");
	await site.waitForTimeout(500);
	await expect(site.locator("#pass")).toHaveValue("");
	for (const [term, username, password] of [
		["groceries", "family@example.com", "Basket-Test-427"],
		["Personal", "personal@example.com", "Laptop-Test-834"],
	] as const) {
		await select(term, term === "Personal" ? "inline" : undefined);
		await expect(site.locator("#user")).toHaveValue(username);
		await expect(site.locator("#pass")).toHaveValue(password);
	}
	await popup.bringToFront();
	await expect(ready).toBeVisible();
	await popup.getByRole("button", { name: "Lock browser vaults", exact: true }).click();
	await expect(ready).toHaveCount(0);
	await expect(requestAccess).toBeVisible();
	expect(await desktopOpenVaults()).toEqual(["Family", "Vault 1"]);
	await lock();
	expect(await unlock(common)).toBe("");
	expect(await desktopOpenVaults()).toEqual(["Family", "Shop", "Vault 1"]);
	await popup.bringToFront();
	await expect(requestAccess).toBeVisible();
	await select("Shop", "blocked");
	await select("groceries");
	await expect(site.locator("#user")).toHaveValue("family@example.com");
	await popup.bringToFront();
	await expect(ready).toHaveCount(0);
	await lock();
	await expect(unlockFromBrowser).toBeVisible();
	await select("groceries", "unlock");
	await expect(site.locator("#user")).toHaveValue("family@example.com");
	await expect(site.locator("#pass")).toHaveValue("Basket-Test-427");
	await popup.bringToFront();
	await expect(ready).toHaveCount(0);
	expect(await desktopOpenVaults()).toEqual(["Family", "Vault 1"]);
	// Losing the other vault's sync membership must end even a live approval.
	await requestAccess.click();
	await desk("await click(/^Approve$/);");
	await expect(ready).toBeVisible();
	const primary = await ext.stored("vault.lastOpenedId");
	const links = await ext.storedKeys("desktopLink:");
	expect(links).toHaveLength(2);
	expect(links).toContain(`desktopLink:${primary}`);
	const other = links.find((key) => key !== `desktopLink:${primary}`)!.slice("desktopLink:".length);
	await popup.evaluate(async (key) => chrome.storage.local.remove(key), `sync.group:${other}`);
	await expect(ready).toHaveCount(0);
	await expect(requestAccess).toBeVisible();
	await requestAccess.click();
	await desk("await click(/^Approve$/);");
	await expect(ready).toBeVisible();
	const restricted = await popup.evaluate(async (excluded) => {
		const { data: session } = await chrome.runtime.sendMessage({
			type: "DESKTOP_LINK_PICK",
			session: true,
		});
		const list = await chrome.runtime.sendMessage({
			type: "DESKTOP_LINK_ENTRIES",
			session,
			action: { kind: "list" },
		});
		return list?.ok && list.data.vaults.length === 1 && list.data.vaults[0].id !== excluded;
	}, outside.vault);
	expect(restricted).toBe(true);
	expect(await desktopOpenVaults()).toEqual(["Family", "Vault 1"]);
	await desktop.restart();
	expect(await desktopOpenVaults()).toEqual([]);
	expect(await unlock(common)).toBe("");
	expect(await desktopOpenVaults()).toEqual(["Family", "Shop", "Vault 1"]);
	await desk(`
		await waitFor(() => find(/^Add New$/));
		await click(/^Settings$/);
		await click(/^Security$/);
		await click(/^Manage$/);
		await click(/^Remove common password$/);
		await waitFor(() => !find(/^Save common password$/));
		await click(/^Remove common password$/);
		await waitFor(() => find(/^Unlock Vault$/));
	`);
	expect(await desktopOpenVaults()).toEqual([]);
	expect(await desk("return !!find(/^Unlock all vaults with common password$/);")).toBe(false);
	await desk(`
		await fillPasswords(${JSON.stringify(DESKTOP_PW)});
		await click(/^Unlock Vault$/);
		await waitFor(() => find(/^Add New$/));
	`);
	expect(await desktopOpenVaults()).toEqual(["Vault 1"]);
});
