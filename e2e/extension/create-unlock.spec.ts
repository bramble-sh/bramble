import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	backgroundWorker,
	createVault,
	expectUnlocked,
	lock,
	openPopup,
	optionsUrl,
	savedToList,
	unlock,
} from "./helpers";

// Increment 3: the common path through the real UI - create a vault, then lock and unlock it.
test("create a vault, then lock and unlock it", async ({ context, extensionId }) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	// Creation cached the VEK in session storage, so the popup opens unlocked.
	await expectUnlocked(popup);
	await expect(popup.getByText(/Your vault is empty/i)).toBeVisible();

	await lock(popup);
	// The unlock screen names the vault it's unlocking, in the top-left.
	await expect(popup.getByTestId("active-vault-label")).toHaveText("Vault 1");
	// Wrong password is rejected.
	await popup.locator('input[type="password"]').first().fill("not-the-password");
	await popup.getByRole("button", { name: "Unlock Vault" }).click();
	await expect(popup.getByText(/Incorrect master password/i)).toBeVisible();

	// The real password unlocks, and the header names the (only) vault.
	await unlock(popup);
	await expect(popup.getByTestId("active-vault-label")).toHaveText("Vault 1");
});

// The colour is picked before there is a vault, in another page than the one that creates it.
test("the first vault takes the color picked on the welcome screen", async ({
	context,
	extensionId,
}) => {
	const tint = (page: Page) => page.evaluate(() => document.documentElement.dataset.tint);
	const welcome = await context.newPage();
	await openPopup(welcome, extensionId);
	await expect(welcome.getByRole("heading", { name: /^Welcome to/ })).toBeVisible();
	await welcome.getByRole("radio", { name: "Teal" }).click();
	await expect.poll(() => tint(welcome)).toBe("teal");

	const opened = context.waitForEvent("page");
	await welcome.getByRole("button", { name: "Add a vault", exact: true }).click();
	const setup = await opened;
	await expect(setup.getByRole("button", { name: /^Create a new vault/ })).toBeVisible();
	await expect.poll(() => tint(setup)).toBe("teal");
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await expect.poll(() => tint(popup)).toBe("teal");
	// The vault's own now, not what was left over from the welcome screen.
	await expect
		.poll(() => popup.evaluate(() => localStorage.getItem("vault-first-color")))
		.toBeNull();
	await lock(popup);
	await expect.poll(() => tint(popup)).toBe("teal");
});

/** The space above the setup screen's title and under its last button. */
const space = (page: Page) =>
	page.evaluate(() => {
		const title = document.querySelector("h1")?.getBoundingClientRect().top ?? 0;
		const buttons = [...document.querySelectorAll("button")];
		const end = Math.max(...buttons.map((b) => b.getBoundingClientRect().bottom));
		return { above: title, under: window.innerHeight - end };
	});

test("setup's screens sit in the middle of the tab, and stay put while a password is typed", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	const back = setup.getByRole("button", { name: "Back" });
	const offCenter = async () => {
		const { above, under } = await space(setup);
		return Math.abs(above - under);
	};
	await setup.goto(optionsUrl(extensionId));
	await expect(setup.getByRole("button", { name: /^Join a device/ })).toBeVisible();
	await expect.poll(offCenter).toBeLessThan(20);
	await setup.getByRole("button", { name: /^Join a device/ }).click();
	await expect(setup.getByRole("button", { name: "Join vault" })).toBeVisible();
	await expect.poll(offCenter).toBeLessThan(20);
	await back.click();
	await setup.getByRole("button", { name: /^Create a new vault/ }).click();
	await expect(setup.getByRole("button", { name: "Create vault" })).toBeVisible();
	await expect.poll(offCenter).toBeLessThan(20);

	const field = setup.getByLabel("Master password", { exact: true });
	const before = await field.boundingBox();
	await field.fill("password1");
	await expect(setup.getByText(/^This password is weak/)).toBeVisible();
	expect((await field.boundingBox())?.y).toBe(before?.y);
});

// The whole vault is rewritten from memory on every change, and a reopened popup has nothing in
// memory yet. A named vault's name used to be published right then, and its entries were gone.
test("a named vault keeps its entries when the popup reopens on it", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /^Login Add a new login/ }).click();
	await popup.getByLabel(/^Name$/).fill("Keep me");
	await popup.getByLabel(/Username or email/i).fill("me@example.com");
	await popup.locator('input[type="password"]').first().fill("Keep-me-pw-123");
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await savedToList(popup);
	await expect(popup.getByText("Keep me")).toBeVisible();
	await popup.getByRole("button", { name: "Settings" }).click();
	await popup.getByRole("button", { name: "General", exact: true }).click();
	await popup.getByLabel("Vault name").fill("Personal");
	await popup.getByLabel("Vault name").blur();
	// The name shows on the list, as its switcher; Settings has its own title.
	await popup.getByRole("button", { name: "Go to vault" }).click();
	await expect(popup.getByTestId("active-vault-label")).toHaveText("Personal");
	await popup.close();

	for (let i = 0; i < 3; i++) {
		const again = await context.newPage();
		await openPopup(again, extensionId);
		await expectUnlocked(again);
		await again.getByRole("button", { name: "Go to vault" }).click();
		await expect(again.getByText("Keep me")).toBeVisible();
		await again.close();
	}
});

// Regression: an unlocked vault must land on its home screen, not the vault picker. Creating a
// second vault leaves it active + unlocked, so a freshly opened popup opens straight on it.
test("a newly created second vault opens directly, not the picker", async ({
	context,
	extensionId,
}) => {
	const s1 = await context.newPage();
	await createVault(s1, extensionId);
	const s2 = await context.newPage();
	await createVault(s2, extensionId);

	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await expect(popup.getByRole("heading", { name: /Choose a vault/i })).toHaveCount(0);
	// The header names the open vault when more than one exists (the second is "Vault 2").
	await expect(popup.getByTestId("active-vault-label")).toHaveText("Vault 2");
});

// A field's label rests inside it. With an icon, as the master password has, it goes once the
// field has a value. That keys off the INPUT, not the group's :focus-within: the password reveal
// button lives in the same group, and focusing the eye of an empty field once moved the label.
test("the reveal button doesn't move the master-password label", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await lock(popup);

	// Read off real layout (CSS-driven, so jsdom can't see it).
	const shown = () =>
		popup.evaluate(() => {
			const input = document.querySelector<HTMLInputElement>(
				'input[type="password"], input[type="text"]',
			);
			const group = input?.closest(".group") as HTMLElement;
			return getComputedStyle(group.querySelector("label") as HTMLElement).opacity === "1";
		});

	// Poll: the label animates (150ms), so assert the settled state.
	await popup.locator('input[type="password"]').first().click();
	await expect.poll(shown).toBe(true);

	// Focus moves to the eye, off the (empty) input: the label stays.
	await popup.getByRole("button", { name: /Show password/i }).click();
	await expect.poll(shown).toBe(true);

	// With a value, it stays gone even while the eye holds focus.
	await popup.locator('input[type="text"], input[type="password"]').first().fill("hunter2");
	await popup
		.getByRole("button", { name: /password/i })
		.first()
		.click();
	await expect.poll(shown).toBe(false);
});

// A detached pop-out lives in its own popup-type window whose only tab is the extension page,
// so `tabs.query({currentWindow:true})` finds no web page and every site-aware feature (the
// current-site float-to-top, the new-entry URL prefill) silently went dead there - which also
// made a just-saved login impossible to spot in a long list. It must fall back to the active
// tab of a normal window.
test("a detached pop-out still floats the current site to the top", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);

	const addLogin = async (name: string, url: string) => {
		await popup.getByRole("button", { name: /Add New/i }).click();
		await popup.getByRole("button", { name: /Add a new login/i }).click();
		await popup.getByLabel("Name", { exact: true }).fill(name);
		await popup.getByRole("button", { name: /Add URL/i }).click();
		await popup.getByLabel("Website URL", { exact: true }).fill(url);
		await popup.getByLabel("Username or email", { exact: true }).fill("user@example.com");
		await popup.getByLabel("Password", { exact: true }).fill("pw-123456");
		await popup.getByRole("button", { name: /Save Login/i }).click();
		await savedToList(popup);
		await expect(popup.getByText(name)).toBeVisible();
	};
	// "Zebra" sorts last under Name A-Z, so it can only lead by matching the current tab.
	await addLogin("Aaa Other", "https://other.test");
	await addLogin("Zebra Example", "https://example.com");

	// The page the user is actually on, in a normal browser window.
	const site = await context.newPage();
	await site
		.context()
		.route(/example\.com/, (r) =>
			r.fulfill({ body: "<h1>site</h1>", headers: { "content-type": "text/html" } }),
		);
	await site.goto("https://example.com/");
	await site.bringToFront();

	// Pop out exactly as the background does (windows.create, popup type).
	const sw = await backgroundWorker(context);
	await sw.evaluate(async (id) => {
		await chrome.windows.create({
			url: `chrome-extension://${id}/popup.html?detached=1`,
			type: "popup",
			focused: true,
			width: 500,
			height: 600,
		});
	}, extensionId);

	await expect
		.poll(
			async () => {
				const pop = context.pages().find((p) => p.url().includes("detached=1"));
				if (!pop) return null;
				return pop.evaluate(() =>
					Array.from(document.querySelectorAll("li, [role='listitem'], button"))
						.map((e) => (e.textContent ?? "").trim())
						.filter((t) => t.includes("Zebra Example") || t.includes("Aaa Other"))
						.map((t) => (t.includes("Zebra") ? "Zebra" : "Aaa"))
						.slice(0, 2),
				);
			},
			{ timeout: 15_000 },
		)
		.toEqual(["Zebra", "Aaa"]);
});

// The list virtualizer positions every row with a transform, so each row is its own stacking
// context and the row dropdowns' z-50 could not clear the rows BELOW them: those painted over
// the menu and swallowed its clicks (elementFromPoint on "Edit" hit the next row). The row with
// an open menu has to be lifted above its siblings.
test("an open row menu is not covered by the rows below it", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	for (const name of ["Aaa One", "Bbb Two", "Ccc Three"]) {
		await popup.getByRole("button", { name: /Add New/i }).click();
		await popup.getByRole("button", { name: /Add a new login/i }).click();
		await popup.getByLabel("Name", { exact: true }).fill(name);
		await popup.getByLabel("Username or email", { exact: true }).fill("u@e.com");
		await popup.getByLabel("Password", { exact: true }).fill("pw-123456");
		await popup.getByRole("button", { name: /Save Login/i }).click();
		await savedToList(popup);
		await expect(popup.getByText(name)).toBeVisible();
	}

	// Open the first row's overflow menu: it overlaps the rows beneath it.
	await popup
		.getByRole("button", { name: /More options/i })
		.first()
		.click();
	const edit = popup.getByRole("button", { name: "Edit", exact: true });
	await expect(edit).toBeVisible();

	// Hit-test the menu item: the topmost element there must be the item itself, not a later row.
	const hit = await popup.evaluate(() => {
		const item = Array.from(document.querySelectorAll("button")).find(
			(b) => (b.textContent ?? "").trim() === "Edit",
		);
		if (!item) return "no-edit-item";
		const r = item.getBoundingClientRect();
		const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
		return top === item || item.contains(top as Node)
			? "menu"
			: `covered: ${top?.textContent?.trim().slice(0, 24)}`;
	});
	expect(hit).toBe("menu");

	// And it is genuinely clickable (the covered menu used to route the click to the row below).
	await edit.click();
	await expect(popup.getByRole("button", { name: /Save Login/i })).toBeVisible();
});
