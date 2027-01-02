import type { Page } from "@playwright/test";
import { axeViolations, OPEN_NEW_MENU } from "./a11y";
import { expect, test } from "./fixtures";
import { createVault, entryRow, optionsUrl, popupUrl, savedToList } from "./helpers";
import { layoutProblems } from "./text-size-walk";

// WCAG 2.2 A and AA (axe) over the main screens, in German: its long words ("Wiederverwendet",
// "Sicherungskopien") find the layouts that only fit English (#266).

const SHARED = "Vb2Tn-9wRx-4z8Kq-Lm7P";
const LOGINS = [
	{ name: "Amazon Visa Kreditkarte", password: SHARED },
	{ name: "Arbeitsagentur Online", password: SHARED },
	{ name: "Personalausweis Login", password: "letr0237" },
	{ name: "Krankenversicherung Mitgliederportal", password: "Zx9-mQ2-vLp7-wK4-tR8" },
];

/** The language the Settings picker stores (i18n.ts), shared by every page of the extension. */
async function setLanguage(page: Page, locale: "de" | null) {
	await page.evaluate((l) => {
		if (l) localStorage.setItem("bramble-language", l);
		else localStorage.removeItem("bramble-language");
	}, locale);
	await page.reload();
	await expect(page.locator("#root")).not.toBeEmpty();
	await expect(page.locator("html")).toHaveAttribute("lang", locale ?? "en");
}

/** Rows whose name is cut short with under 40% of the row to show it in, as "name: share". */
function squeezedNames(page: Page): Promise<string[]> {
	return page.locator("[data-entry-row]").evaluateAll((rows) =>
		rows.flatMap((row) => {
			const name = row.querySelector("h4");
			if (!name || name.scrollWidth <= name.clientWidth) return [];
			const share = name.clientWidth / row.clientWidth;
			return share < 0.4 ? [`${name.textContent}: ${Math.round(share * 100)}%`] : [];
		}),
	);
}

/** What a long translation breaks: the layout, and the names in the list. */
async function fits(page: Page, where: string) {
	expect.soft(await layoutProblems(page, false), `layout ${where}`).toEqual([]);
	expect.soft(await squeezedNames(page), `names ${where}`).toEqual([]);
}

async function audit(page: Page, screen: string, within?: string) {
	await test.step(screen, async () => {
		expect.soft(await axeViolations(page, within), `axe on ${screen}`).toEqual([]);
		await fits(page, `on ${screen}`);
	});
}

/** German, two months on, sorted by the last change: each row then ends in "vor 66 Tagen", the
 * longest its time gets, as in the report. */
async function inGermanTwoMonthsOn(page: Page) {
	await page.clock.setFixedTime(Date.now() + 66 * 86_400_000);
	await setLanguage(page, "de");
	await page.getByRole("combobox", { name: "Sortieren" }).selectOption("recent-updated");
	await expect(page.locator("[data-entry-row] time").first()).toHaveText("vor 66 Tagen");
}

async function addLogins(page: Page) {
	for (const { name, password } of LOGINS) {
		await page.getByRole("button", { name: /Add New/i }).click();
		await page
			.getByRole("button", { name: /^Login/ })
			.first()
			.click();
		await page.getByLabel(/^Name$/).fill(name);
		await page.getByLabel(/Username or email/i).fill("erika.mustermann@example.de");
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
	// A disabled button would otherwise hold a click for the whole test.
	context.setDefaultTimeout(15_000);
});

test("the popup's screens pass axe in German", async ({ context, extensionId }) => {
	const setup = await context.newPage();
	await setup.goto(optionsUrl(extensionId));
	await setLanguage(setup, "de");
	await audit(setup, "add a vault");
	for (const choice of [
		"Neuen Tresor erstellen",
		"Einem Gerät beitreten",
		"Wiederherstellen oder importieren",
	]) {
		await setup.getByRole("button", { name: new RegExp(`^${choice}`) }).click();
		await expect(setup.getByRole("heading", { name: choice })).toBeVisible();
		await audit(setup, choice);
		await setup.getByRole("button", { name: "Zurück", exact: true }).click();
	}
	await setLanguage(setup, null);
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	await popup.goto(popupUrl(extensionId));
	await expect(popup.locator("#root")).not.toBeEmpty();
	await addLogins(popup);
	await inGermanTwoMonthsOn(popup);

	await audit(popup, "vault list");
	await popup.getByRole("button", { name: "3 gefährdet" }).click();
	await audit(popup, "logins at risk");

	await entryRow(popup, "Amazon Visa Kreditkarte").click();
	await expect(popup.getByRole("button", { name: "Eintrag bearbeiten" })).toBeVisible();
	await audit(popup, "login");
	await popup.getByRole("button", { name: "Eintrag bearbeiten" }).click();
	await expect(popup.getByRole("button", { name: "Abbrechen" })).toBeVisible();
	await audit(popup, "login form");
	await popup.getByRole("button", { name: "Abbrechen" }).click();
	await popup.getByRole("button", { name: "Zurück" }).click();

	await popup.getByRole("button", { name: "Neu hinzufügen" }).click();
	await audit(popup, "new item menu", OPEN_NEW_MENU);
	await popup.keyboard.press("Escape");

	await popup.getByRole("button", { name: "Einstellungen" }).click();
	for (const tab of [
		"Allgemein",
		"Sicherheit",
		"Sicherungskopien",
		"Aliasse",
		"Synchronisierung",
		"Über",
	]) {
		await popup.getByRole("button", { name: tab, exact: true }).click();
		await expect(popup.getByRole("button", { name: tab, exact: true })).toHaveAttribute(
			"aria-current",
			"true",
		);
		await audit(popup, `settings: ${tab}`);
	}

	await popup.getByRole("button", { name: "Tresor sperren", exact: true }).click();
	await expect(popup.getByLabel("Master-Passwort", { exact: true })).toBeVisible();
	await audit(popup, "unlock");
});

test("two panes pass axe in German, and a flagged login's name keeps its room (#266)", async ({
	context,
	extensionId,
}) => {
	await createVault(await context.newPage(), extensionId);
	const page = await context.newPage();
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto(`${popupUrl(extensionId)}?detached=1`);
	await expect(page.locator("#root")).not.toBeEmpty();
	await addLogins(page);
	await inGermanTwoMonthsOn(page);

	await audit(page, "list and overview");
	await page.getByRole("button", { name: "3 gefährdet" }).first().click();
	await entryRow(page, "Arbeitsagentur Online").click();
	await expect(page.getByRole("button", { name: "Eintrag bearbeiten" })).toBeVisible();
	await audit(page, "logins at risk beside a login");

	for (const width of [1100, 900, 700]) {
		await page.setViewportSize({ width, height: 800 });
		await test.step(`${width}px`, () => fits(page, `at ${width}px`));
	}
});
