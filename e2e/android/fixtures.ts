import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
	type Browser,
	type BrowserContext,
	test as base,
	chromium,
	type Page,
} from "@playwright/test";

/**
 * Drives the REAL app on a REAL Android device, over the WebView's devtools socket.
 *
 * Capacitor turns on WebView remote debugging for debuggable builds, so the running app exposes
 * an abstract unix socket (`webview_devtools_remote_<pid>`). Forward that to a TCP port and
 * Playwright can attach with connectOverCDP, giving the same API as the desktop e2e — except the
 * code underneath is the shipped one: the uniffi Rust core, Capacitor's native Filesystem and
 * Preferences, the real `.bak` rotation. That's the layer a browser-hosted mobile app can't reach.
 *
 * Limits worth knowing: CDP only sees the WebView DOM. Native UI — the Android autofill sheet,
 * biometric prompts, the system file picker — is invisible here and needs Espresso or Maestro.
 */

const PORT = Number(process.env.ANDROID_CDP_PORT ?? 9222);
export const APP_ID = process.env.ANDROID_APP_ID ?? "app.bramble.mobile";

function adbPath(): string {
	const candidates = [
		process.env.ADB,
		process.env.ANDROID_HOME && path.join(process.env.ANDROID_HOME, "platform-tools/adb"),
		path.join(homedir(), "Library/Android/sdk/platform-tools/adb"),
		"/usr/local/bin/adb",
	].filter((c): c is string => Boolean(c));
	const found = candidates.find((c) => existsSync(c));
	if (found) return found;
	try {
		return execFileSync("/bin/sh", ["-c", "command -v adb"], { encoding: "utf8" }).trim();
	} catch {
		throw new Error("adb not found — set ADB or ANDROID_HOME");
	}
}

/** Run an adb command. Exported for the specs that must drive the phone around CDP, which
 * only ever reaches the WebView. */
export const adb = (args: string[]): string =>
	execFileSync(adbPath(), args, { encoding: "utf8" }).trim();

export const adbShell = (cmd: string): string => adb(["shell", cmd]);

function requireDevice(): void {
	const lines = adb(["devices"]).split("\n").slice(1).filter(Boolean);
	const ready = lines.filter((l) => l.endsWith("\tdevice"));
	if (ready.length === 0) throw new Error("no Android device attached (check `adb devices`)");
	// adb itself goes to the one ANDROID_SERIAL names, however many are attached.
	const serial = process.env.ANDROID_SERIAL;
	if (serial) {
		if (!ready.some((l) => l.startsWith(`${serial}\t`)))
			throw new Error(`${serial} isn't attached`);
		return;
	}
	if (ready.length > 1) {
		throw new Error("several devices attached; set ANDROID_SERIAL to pick one");
	}
}

/** Pid of the running app, launching it first if needed. */
function appPid(): string {
	const read = () => adb(["shell", "pidof", APP_ID]).trim();
	let pid = "";
	try {
		pid = read();
	} catch {
		pid = "";
	}
	if (pid) return pid;
	adb(["shell", "monkey", "-p", APP_ID, "-c", "android.intent.category.LAUNCHER", "1"]);
	for (let i = 0; i < 20; i++) {
		try {
			pid = read();
		} catch {
			pid = "";
		}
		if (pid) return pid;
		execFileSync("/bin/sh", ["-c", "sleep 0.5"]);
	}
	throw new Error(`${APP_ID} did not start (is it installed and debuggable?)`);
}

/** Forward the app's devtools socket to a local TCP port; returns a cleanup. */
function forwardDevtools(pid: string): () => void {
	adb(["forward", `tcp:${PORT}`, `localabstract:webview_devtools_remote_${pid}`]);
	return () => {
		try {
			adb(["forward", "--remove", `tcp:${PORT}`]);
		} catch {
			// the device may already be gone; nothing to clean up
		}
	};
}

/**
 * Route the DEVICE's `localhost:<port>` back to this machine's, so the phone can reach a relay
 * running here. It also means a pairing code containing `ws://localhost:7400` is valid verbatim on
 * both peers — no rewriting, and the code the inviter really produced is the one the joiner uses.
 */
export function adbReverse(port: number): () => void {
	adb(["reverse", `tcp:${port}`, `tcp:${port}`]);
	return () => {
		try {
			adb(["reverse", "--remove", `tcp:${port}`]);
		} catch {
			// device already gone; nothing to undo
		}
	};
}

/** Stop the app outright, the way swiping it away or the system reclaiming it would. */
export function stopApp(): void {
	adb(["shell", "am", "force-stop", APP_ID]);
}

/**
 * Attach to the app's WebView, launching the app if it isn't running. For a spec that restarts
 * the app: a new process is a new devtools socket, so it attaches again after each restart. The
 * first attach after a cold start can time out while the WebView comes up, so it retries.
 */
export async function attachApp(): Promise<{ page: Page; detach: () => Promise<void> }> {
	requireDevice();
	const stopForward = forwardDevtools(appPid());
	let browser: Browser | undefined;
	for (let attempt = 0; !browser; attempt++) {
		try {
			browser = await chromium.connectOverCDP(`http://localhost:${PORT}`, { noDefaults: true });
		} catch (e) {
			if (attempt >= 10) throw e;
			await new Promise((resolve) => setTimeout(resolve, 1000));
		}
	}
	const page = browser.contexts()[0]?.pages()[0];
	if (!page) throw new Error("the app's WebView has no page");
	await page.locator("#root").waitFor();
	const attached = browser;
	return {
		page,
		detach: async () => {
			await attached.close();
			stopForward();
		},
	};
}

export const test = base.extend<{ browser: Browser; context: BrowserContext; page: Page }>({
	// biome-ignore lint/correctness/noEmptyPattern: Playwright requires the fixtures destructuring param.
	browser: async ({}, use) => {
		requireDevice();
		const stopForward = forwardDevtools(appPid());
		// noDefaults: the WebView rejects the browser-wide defaults (setDownloadBehavior et al.).
		const browser = await chromium.connectOverCDP(`http://localhost:${PORT}`, { noDefaults: true });
		await use(browser);
		// Disconnects from the WebView. Deliberately does NOT stop the app: this is the user's
		// device, and a test run should leave it as it found it.
		await browser.close();
		stopForward();
	},
	context: async ({ browser }, use) => {
		const ctx = browser.contexts()[0];
		if (!ctx) throw new Error("no browser context on the device WebView");
		await use(ctx);
	},
	page: async ({ context }, use) => {
		const page = context.pages()[0];
		if (!page) throw new Error("the app's WebView has no page");
		await use(page);
	},
});

export const expect = test.expect;

/** From wherever the app is, to Add a vault's choices. */
export async function toAddVault(device: Page): Promise<void> {
	await device.reload();
	await device.locator("#root").waitFor();
	const lock = device.getByRole("button", { name: "Lock vault", exact: true });
	const switchLink = device.getByRole("button", { name: /Choose a different vault/i });
	const add = device.getByRole("button", { name: "Add a vault", exact: true });
	// The root renders before the screen in it does: wait for one of the three.
	await expect(lock.or(switchLink).or(add).first()).toBeVisible();
	if (await lock.isVisible()) {
		await lock.click();
		await expect(switchLink.or(add).first()).toBeVisible();
	}
	if (await switchLink.isVisible()) await switchLink.click();
	await add.click();
}

/** From wherever the app is, to the form for a new, empty vault. */
export async function toCreateForm(device: Page): Promise<void> {
	await toAddVault(device);
	await device.getByRole("button", { name: /^Create a new vault/ }).click();
}

/** Delete the vault a spec made, the active one, unlocking it again if it locked. */
export async function deleteActiveVault(device: Page, password: string): Promise<void> {
	try {
		await device.reload();
		await device.locator("#root").waitFor();
		const unlock = device.getByLabel(/Master password/i);
		if (await unlock.isVisible().catch(() => false)) {
			await unlock.fill(password);
			await device.keyboard.press("Enter");
		}
		await device.getByRole("button", { name: "Settings" }).click();
		await device.getByRole("button", { name: "General", exact: true }).click();
		await device
			.getByRole("button", { name: /Delete this vault/i })
			.first()
			.click();
		await device.getByLabel(/Master password/i).fill(password);
		await device
			.getByRole("button", { name: /Delete this vault/i })
			.last()
			.click();
		await expect(device.getByText(/Choose a vault|Welcome to Bramble/i).first()).toBeVisible();
	} catch {
		// Leave it rather than flailing: a stray e2e-* vault is obvious and harmless.
	}
}
