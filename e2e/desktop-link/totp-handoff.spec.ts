import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { desk, expect, test } from "./fixtures";

// A 2FA setup link macOS hands Bramble under Set Up Codes In (src-tauri/src/otpauth.rs). Nothing
// makes macOS open one for this bare binary, so the debug build takes it from a file the test
// writes, once the window is told one is waiting, as the shell tells it. See
// docs/totp-uri-handler.md.

test.use({ ownApp: "totp-handoff" });

const LINK_FILE = path.join(tmpdir(), `bramble-e2e-otpauth-${process.pid}`);
process.env.BRAMBLE_E2E_OTPAUTH_FILE = LINK_FILE;
const LINK = "otpauth://totp/GitHub:octocat?secret=JBSWY3DPEHPK3PXP&issuer=GitHub";

async function openLink(): Promise<void> {
	writeFileSync(LINK_FILE, LINK);
	await desk(`
		await front();
		await window.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: "totp-handoff", payload: null });
	`);
}

const HEADING = `[...document.querySelectorAll("h1,h2,h3")].some((h) => h.textContent === "Add 2FA code")`;

async function expectSetupScreen(): Promise<void> {
	await desk(`await waitFor(() => ${HEADING}).catch(missing("2FA setup screen"));`);
}

/** Given a moment to open, which it would do within one. */
async function expectNoSetupScreen(): Promise<void> {
	expect(await desk<boolean>(`await sleep(1500); return ${HEADING};`)).toBe(false);
}

test("a setup screen backed out of stays closed after the app remounts", async ({ desktop }) => {
	test.skip(process.platform !== "darwin", "macOS only");
	expect(desktop.home).toBeTruthy();

	await openLink();
	await expectSetupScreen();
	// Two panes: leaving it is picking something else in the list.
	await desk('await front(); await click(/GitHub/, "[data-row-open]");');
	await expectNoSetupScreen();

	// Import shows in place of the app, which mounts afresh when it closes.
	await desk(`
		await front();
		await click(/^Settings$/);
		await click(/^Backups$/);
		await click(/^Import from another manager$/);
		await click(/^Close import$/);
		await waitFor(() => find(/^Add New$/));
	`);
	await expectNoSetupScreen();

	// A link opened after that still opens.
	await openLink();
	await expectSetupScreen();
});
