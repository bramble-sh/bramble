import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { axeViolations, OPEN_NEW_MENU } from "./a11y";
import { expect, test } from "./fixtures";
import { createVault, entryRow, optionsUrl, popupUrl, savedToList } from "./helpers";
import { layoutProblems } from "./text-size-walk";

// WCAG 2.2 A and AA (axe) and the layout checks over the main screens in the right-to-left
// languages, Arabic and Persian. Set RTL_SHOTS to a folder to keep a screenshot of each screen.

type Rtl = "ar" | "fa";

/** The app's word for `id` in `locale`, read from its catalog; the English while it has none. */
function tr(locale: Rtl, id: string): string {
	const po = readFileSync(
		join(import.meta.dirname, `../../packages/core/src/locales/${locale}/messages.po`),
		"utf8",
	);
	const quoted = JSON.stringify(id);
	const block = po
		.split(/\n\n+/)
		.find((b) => b.includes(`\nmsgid ${quoted}\n`) || b.startsWith(`msgid ${quoted}\n`));
	const str = block?.match(/^msgstr ((?:"(?:\\.|[^"\\])*"\s*)+)/m)?.[1];
	const text = str
		? [...str.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((m) => JSON.parse(`"${m[1]}"`)).join("")
		: "";
	return text || id;
}

const exactly = (text: string) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

// Names in the page's script beside Latin ones, and passwords ending in symbols: a password shown
// in the page's direction would have its trailing symbols moved to the front.
const SHARED = "Vb2Tn-9wRx-4z8Kq!";
const LOGINS = [
	{ name: "البنك الإلكتروني", password: SHARED },
	{ name: "فروشگاه آنلاین", password: SHARED },
	{ name: "GitHub", password: "letr0237" },
	{ name: "Amazon", password: "Zx9-mQ2-vLp7-wK4-tR8#" },
];

async function setLanguage(page: Page, locale: Rtl | null) {
	await page.evaluate((l) => {
		if (l) localStorage.setItem("bramble-language", l);
		else localStorage.removeItem("bramble-language");
	}, locale);
	await page.reload();
	await expect(page.locator("#root")).not.toBeEmpty();
	await expect(page.locator("html")).toHaveAttribute("lang", locale ?? "en");
	await expect(page.locator("html")).toHaveAttribute("dir", locale ? "rtl" : "ltr");
}

async function audit(page: Page, locale: Rtl, screen: string, within?: string) {
	await test.step(screen, async () => {
		expect.soft(await axeViolations(page, within), `axe on ${screen}`).toEqual([]);
		expect.soft(await layoutProblems(page, false), `layout on ${screen}`).toEqual([]);
		const dir = process.env.RTL_SHOTS;
		if (dir)
			await page.screenshot({ path: join(dir, `${locale}-${screen.replace(/\W+/g, "-")}.png`) });
	});
}

/** Whether the last shown secret's numbered characters run left to right, 1 leftmost. */
function leftToRight(page: Page): Promise<boolean> {
	return page.evaluate((length) => {
		const shown = (n: number) =>
			[...document.querySelectorAll(`[data-pos="${n}"]`)]
				.filter((el) => el.getClientRects().length > 0)
				.at(-1);
		const first = shown(1)?.getBoundingClientRect();
		const last = shown(length)?.getBoundingClientRect();
		return !!first && !!last && first.left < last.left;
	}, SHARED.length);
}

async function addLogins(page: Page) {
	for (const { name, password } of LOGINS) {
		await page.getByRole("button", { name: /Add New/i }).click();
		await page
			.getByRole("button", { name: /^Login/ })
			.first()
			.click();
		await page.getByLabel(/^Name$/).fill(name);
		await page.getByLabel(/Username or email/i).fill("ama.owusu@example.com");
		await page
			.getByLabel(/^Password$/)
			.first()
			.fill(password);
		await page.getByRole("button", { name: /Save Login/i }).click();
		await savedToList(page);
		await expect(page.getByText(name, { exact: true })).toBeVisible();
	}
}

test.beforeEach(({ context }) => {
	context.setDefaultTimeout(15_000);
});

for (const locale of ["ar", "fa"] as const) {
	test(`the popup's screens pass axe right to left (${locale})`, async ({
		context,
		extensionId,
	}) => {
		const setup = await context.newPage();
		await setup.goto(optionsUrl(extensionId));
		await setLanguage(setup, locale);
		await audit(setup, locale, "add a vault");
		for (const id of ["Create a new vault", "Join a device", "Restore or import"]) {
			const choice = tr(locale, id);
			await setup.getByRole("button", { name: new RegExp(`^${choice}`) }).click();
			await expect(setup.getByRole("heading", { name: choice })).toBeVisible();
			await audit(setup, locale, id);
			await setup.getByRole("button", { name: tr(locale, "Back"), exact: true }).click();
		}
		await setLanguage(setup, null);
		await createVault(setup, extensionId);

		const popup = await context.newPage();
		await popup.goto(popupUrl(extensionId));
		await expect(popup.locator("#root")).not.toBeEmpty();
		await addLogins(popup);
		await setLanguage(popup, locale);

		await audit(popup, locale, "vault list");
		await popup
			.getByRole("button", {
				name: exactly(tr(locale, "{atRisk} at risk").replace("{atRisk}", "3")),
			})
			.click();
		await audit(popup, locale, "logins at risk");

		await entryRow(popup, LOGINS[0].name).click();
		const edit = popup.getByRole("button", { name: tr(locale, "Edit entry") });
		await expect(edit).toBeVisible();
		await test.step("a revealed password reads left to right", async () => {
			await popup.getByRole("button", { name: tr(locale, "Show password"), exact: true }).click();
			expect.soft(await leftToRight(popup), "revealed in place").toBe(true);
			await audit(popup, locale, "login");
			const large = tr(locale, "Show {0} in large type").replace(
				"{0}",
				tr(locale, "Password").toLowerCase(),
			);
			await popup.getByRole("button", { name: large }).click();
			expect.soft(await leftToRight(popup), "in large type").toBe(true);
			await audit(popup, locale, "large type");
			await popup.getByRole("button", { name: tr(locale, "Done") }).click();
		});
		await edit.click();
		await expect(popup.getByRole("button", { name: tr(locale, "Cancel") })).toBeVisible();
		await audit(popup, locale, "login form");
		await popup.getByRole("button", { name: tr(locale, "Cancel") }).click();
		await popup.getByRole("button", { name: tr(locale, "Back") }).click();

		await popup.getByRole("button", { name: tr(locale, "Add New") }).click();
		await audit(popup, locale, "new item menu", OPEN_NEW_MENU);
		await popup.keyboard.press("Escape");

		await popup.getByRole("button", { name: tr(locale, "Settings") }).click();
		for (const id of ["General", "Security", "Backups", "Aliases", "Sync", "About"]) {
			const tab = popup.getByRole("button", { name: tr(locale, id), exact: true });
			await tab.click();
			await expect(tab).toHaveAttribute("aria-current", "true");
			await audit(popup, locale, `settings ${id}`);
		}

		await popup.getByRole("button", { name: tr(locale, "Lock vault"), exact: true }).click();
		await expect(popup.getByLabel(tr(locale, "Master password"), { exact: true })).toBeVisible();
		await audit(popup, locale, "unlock");
	});

	test(`two panes pass axe right to left (${locale})`, async ({ context, extensionId }) => {
		await createVault(await context.newPage(), extensionId);
		const page = await context.newPage();
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.goto(`${popupUrl(extensionId)}?detached=1`);
		await expect(page.locator("#root")).not.toBeEmpty();
		await addLogins(page);
		await setLanguage(page, locale);
		await audit(page, locale, "list and overview");
		await entryRow(page, LOGINS[0].name).click();
		await expect(page.getByRole("button", { name: tr(locale, "Edit entry") })).toBeVisible();
		await audit(page, locale, "list beside a login");
		// The list is on the right: dragging the line between the panes leftwards widens it.
		const line = page.getByRole("separator", { name: tr(locale, "Resize list") });
		const before = Number(await line.getAttribute("aria-valuenow"));
		const box = await line.boundingBox();
		if (!box) throw new Error("no splitter");
		expect(box.x, "the list sits on the right").toBeGreaterThan(640);
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
		await page.mouse.down();
		await page.mouse.move(box.x - 60, box.y + box.height / 2, { steps: 5 });
		await page.mouse.up();
		await expect
			.poll(async () => Number(await line.getAttribute("aria-valuenow")))
			.toBeGreaterThan(before);
	});
}
