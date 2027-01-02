import type { Page } from "@playwright/test";
import { entryRow, savedToList, toAppHeader } from "../extension/helpers";
import { createVault, expect, PW, test } from "./fixtures";

// Android's "Save to Bramble?" hands each captured sign-in to the app as its own file under
// autofill_pending_saves/ (PendingSave.kt), and the app opens a prefilled add-login form for each
// in turn. Here for the mobile SPA this suite already serves: in a browser, Capacitor's Filesystem
// keeps Directory.Data in IndexedDB, so the test writes the files the provider would and raises
// `resume` as Android does when the provider launches the app. See docs/mobile-port.md.

interface Capture {
	name: string;
	url: string;
	username: string;
	password: string;
}

type Plugins = Record<string, Record<string, (o: unknown) => Promise<unknown>>>;

async function writeCapture(page: Page, name: string, capture: Capture): Promise<void> {
	await page.evaluate(
		async ({ name, capture }) => {
			const fs = (window as unknown as { Capacitor: { Plugins: Plugins } }).Capacitor.Plugins
				.Filesystem!;
			await fs.writeFile!({
				path: `autofill_pending_saves/${name}`,
				data: JSON.stringify({ ...capture, at: Date.now() }),
				directory: "DATA",
				encoding: "utf8",
				recursive: true,
			});
		},
		{ name, capture },
	);
}

/** The captures still on disk. */
async function queued(page: Page): Promise<string[]> {
	return page.evaluate(async () => {
		const fs = (window as unknown as { Capacitor: { Plugins: Plugins } }).Capacitor.Plugins
			.Filesystem!;
		try {
			const { files } = (await fs.readdir!({
				path: "autofill_pending_saves",
				directory: "DATA",
			})) as { files: { name: string }[] };
			return files.map((f) => f.name).sort();
		} catch {
			return [];
		}
	});
}

async function appEvent(page: Page, event: string, data: unknown): Promise<void> {
	await page.evaluate(
		async ([name, payload]) => {
			const app = (window as unknown as { Capacitor: { Plugins: Plugins } }).Capacitor.Plugins
				.App as unknown as {
				notifyListeners: (event: string, data: unknown) => Promise<void>;
			};
			await app.notifyListeners(name as string, payload);
		},
		[event, data] as const,
	);
}

/** What Android raises when the provider brings the app forward. */
async function resume(page: Page): Promise<void> {
	await appEvent(page, "resume", {});
}

/** A trip to another app and back, which the default auto-lock locks on. */
async function leaveAndReturn(page: Page): Promise<void> {
	await appEvent(page, "appStateChange", { isActive: false });
	await appEvent(page, "pause", {});
	await appEvent(page, "resume", {});
	await appEvent(page, "appStateChange", { isActive: true });
}

async function freshVault(page: Page): Promise<void> {
	await createVault(page);
	await expect(page.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible();
}

async function unlock(page: Page): Promise<void> {
	await page.locator('input[type="password"]').first().fill(PW);
	await page.getByRole("button", { name: "Unlock Vault" }).click();
}

const nameField = (page: Page) => page.getByLabel("Name", { exact: true });

async function expectForm(page: Page, c: Capture): Promise<void> {
	await expect(nameField(page)).toHaveValue(c.name);
	const link = c.url.startsWith("androidapp:") ? "Linked app" : "Website URL";
	await expect(page.getByLabel(link, { exact: true })).toHaveValue(c.url);
	await expect(page.getByLabel("Username or email", { exact: true })).toHaveValue(c.username);
	await expect(page.getByLabel("Password", { exact: true })).toHaveValue(c.password);
}

const A = {
	name: "a.example",
	url: "https://a.example",
	username: "alice",
	password: "pw-a-Kq2-Lm7x",
};
// From an app rather than a browser.
const B = {
	name: "Bank",
	url: "androidapp://com.bank.app",
	username: "bob",
	password: "pw-b-Vb3n-Pz2m",
};

test("every captured sign-in opens its own form in turn, and none comes back", async ({
	mobile,
}) => {
	const { page } = mobile;
	await freshVault(page);

	// Two captures while locked: nothing is taken until a form can open.
	await page.getByRole("button", { name: "Lock vault", exact: true }).click();
	await writeCapture(page, "1700000000001-a.json", A);
	await writeCapture(page, "1700000000002-b.json", B);
	await resume(page);
	await unlock(page);

	// The first, then the second once the first is saved: the second neither replaced the
	// first's form nor was dropped. Each stays on disk until its form is closed.
	await expectForm(page, A);
	await expect.poll(() => queued(page)).toEqual(["1700000000001-a.json", "1700000000002-b.json"]);

	// Leaving the app locks it with the form open: the form and what it held come back.
	await leaveAndReturn(page);
	await expect(nameField(page)).toHaveCount(0);
	await unlock(page);
	await expectForm(page, A);

	await page.getByRole("button", { name: /Save Login/i }).click();
	await expectForm(page, B);
	await expect.poll(() => queued(page)).toEqual(["1700000000002-b.json"]);
	await page.getByRole("button", { name: /Save Login/i }).click();
	await savedToList(page);
	await expect.poll(() => queued(page)).toEqual([]);
	await expect(entryRow(page, "Bank")).toBeVisible();
	await expect(entryRow(page, "a.example")).toBeVisible();

	// Leaving for Import and back remounts the app: no capture reopens.
	await toAppHeader(page);
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page.getByRole("button", { name: "Backups", exact: true }).click();
	await page.getByRole("button", { name: "Import from another manager" }).click();
	await page.getByRole("button", { name: "Close import" }).click();
	await expect(page.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible();
	await expect(nameField(page)).toHaveCount(0);

	// A capture arriving later opens too, past the lock that coming back sets off.
	await writeCapture(page, "1700000000003-c.json", { ...A, name: "c.example" });
	await resume(page);
	await unlock(page);
	await expect(nameField(page)).toHaveValue("c.example");
});

test("after a lock midway through a new login, back from the saved one is the list", async ({
	mobile,
}) => {
	const { page } = mobile;
	await freshVault(page);
	await page.getByRole("button", { name: /Add New/i }).click();
	await page
		.getByRole("button", { name: /^Login/ })
		.first()
		.click();
	await expect(nameField(page)).toBeVisible();
	await leaveAndReturn(page);
	await expect(nameField(page)).toHaveCount(0);
	await unlock(page);

	await nameField(page).fill("Typed by hand");
	await page.getByLabel("Password", { exact: true }).fill("pw-c-Tz5q-Rn8w");
	await page.getByRole("button", { name: /Save Login/i }).click();
	await expect(page.getByRole("button", { name: "Edit entry" })).toBeVisible();
	await page.getByRole("button", { name: "Go back", exact: true }).click();
	await expect(entryRow(page, "Typed by hand")).toBeVisible();
	await expect(nameField(page)).toHaveCount(0);
});
