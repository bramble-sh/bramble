// Pairing proves the master password (docs/p2p-sync-revocation-hardening.md, "Pairing proves the
// password") with the iOS app in a simulator, so the exchange runs in the iOS native core through
// the Swift plugin, over the native WebRTC shim. One case per run, on a freshly installed app:
//
//   CASE=join          the extension invites, the app joins
//   CASE=wrong         the extension invites, the app types the wrong master password
//   CASE=invite        the app invites, the extension joins
//   CASE=short-join    the extension invites, the app types the short code
//   CASE=short-invite  the app invites, the extension types the short code
//
// Same setup as sync-on-simulator.mjs: a Debug build launched on a booted simulator, the proxy
// serving its pages, and the HOSTED relay (App Transport Security refuses a local cleartext one).
// Build it signed (DEVELOPMENT_TEAM=BHGR3PP64J CODE_SIGN_IDENTITY=-), not with CODE_SIGNING_ALLOWED=NO:
// unsigned, the app has no keychain group and a join fails with an OS error (-34018).
//
//   BRAMBLE_EXTENSION=<dist-chromium> IOS_INSPECT_PORT=9322 CASE=join \
//     node e2e/ios/pair-proves-password-on-simulator.mjs

import { rmSync } from "node:fs";
import { connectApp, fullCode, launchExtension, shortCode } from "./simulator.mjs";

const PW = "Zx9-mQ2-vLp7-wK4-tR8";
const WRONG_PW = "Not-the-same-password-9!";
const EXTENSION = process.env.BRAMBLE_EXTENSION;
const CASE = process.env.CASE;
if (!EXTENSION) throw new Error("set BRAMBLE_EXTENSION to a dist-chromium");
const CASES = ["join", "wrong", "invite", "short-join", "short-invite"];
if (!CASES.includes(CASE)) throw new Error(`set CASE to one of ${CASES.join(", ")}`);
// The hosted relay is the default, so a short code names none.
const SHORT = /^\d{4}-\d{4}-\d{4}-\d{4}$/;
const log = (m) => console.log(`[ios ${CASE}] ${m}`);

/** A vault on the extension, and an invite over the hosted relay: the full code or the short one. */
async function extensionInvites(ext, short = false) {
	const page = await ext.context.newPage();
	await page.goto(`chrome-extension://${ext.id}/options.html`);
	const pw = page.locator('input[type="password"]');
	await pw.nth(0).fill(PW);
	await pw.nth(1).fill(PW);
	await page.getByRole("button", { name: "Create vault" }).click();
	await page.getByRole("button", { name: /I've saved it/i }).click();
	await page.goto(`chrome-extension://${ext.id}/popup.html`);
	await page.getByRole("button", { name: "Settings" }).click();
	await page.getByRole("button", { name: "Sync", exact: true }).click();
	await page.getByRole("button", { name: /^Devices/ }).click();
	await page.getByRole("button", { name: /^Add a device$/i }).last().click();
	await page.locator('input[type="password"]').first().fill(PW);
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	const code = short ? await shortCode(page) : await fullCode(page);
	if (short && !SHORT.test(code)) throw new Error(`not a short code: ${code}`);
	return { page, code };
}

async function appJoins(app, code, password) {
	if (await app.call("has", "Create your vault")) await app.call("click", "Create your vault");
	await app.clickWhenThere("^Join a device");
	if (await app.call("has", "Enter code instead")) await app.call("click", "Enter code instead");
	await app.until("the code field", () => app.call("fill", "Type the 16-digit code", code));
	await app.until("the password field", () => app.call("fill", "Master password", password));
	await app.clickWhenThere("^Join vault");
}

const appSays = (app, what) => async () => (await app.call("text")).includes(what);

const ext = await launchExtension(EXTENSION);
const app = await connectApp();
try {
	if (CASE === "join" || CASE === "short-join") {
		const { page, code } = await extensionInvites(ext, CASE === "short-join");
		await appJoins(app, code, PW);
		await page.getByText(/Is this your device\?/i).waitFor({ timeout: 120_000 });
		await page.getByRole("button", { name: /They match, approve/i }).click();
		await app.until("the joined vault", () => app.call("has", "^Lock vault"), 120_000);
	} else if (CASE === "wrong") {
		const { page, code } = await extensionInvites(ext);
		await appJoins(app, code, WRONG_PW);
		await page
			.getByText("That device's master password doesn't match this one. Nothing was sent.")
			.waitFor({ timeout: 120_000 });
		await app.until(
			"the joiner's copy",
			appSays(app, "That doesn't match your other device's master password."),
			60_000,
		);
		if (await page.getByText(/Is this your device\?/i).count()) throw new Error("the inviter asked");
	} else {
		// The app makes a vault, then invites over the hosted relay it uses by default.
		await app.clickWhenThere("Create your vault");
		await app.until("the password fields", () => app.call("fill", "^Master password", PW));
		await app.call("fill", "Confirm master password", PW);
		await app.clickWhenThere("^Create vault");
		await app.clickWhenThere("I've saved it");
		await app.until("the vault", () => app.call("has", "^Lock vault"), 60_000);
		await app.clickWhenThere("^Settings");
		await app.clickWhenThere("^Sync$");
		await app.clickWhenThere("^Devices");
		await app.clickWhenThere("^Add a device$");
		await app.until("the invite password", () => app.call("fillPassword", PW));
		await app.clickWhenThere("^Continue$");
		let code = null;
		const read = CASE === "short-invite" ? "shortCode" : "readonly";
		await app.until("the code", async () => Boolean((code = await app.call(read))), 60_000);
		if (CASE === "short-invite" && !SHORT.test(code)) throw new Error(`not a short code: ${code}`);

		const page = await ext.context.newPage();
		await page.goto(`chrome-extension://${ext.id}/options.html`);
		await page.getByRole("button", { name: /Join a device/i }).click();
		const paste = page.getByRole("button", { name: /Enter code instead/i });
		if (await paste.isVisible().catch(() => false)) await paste.click();
		await page.getByPlaceholder(/Type the 16-digit code/i).fill(code);
		await page.getByLabel(/Master password/i).fill(PW);
		await page.getByRole("button", { name: /Join vault/i }).click();

		// The app answers the exchange in its native core and checks the confirmation before asking.
		await app.until("the confirm prompt", appSays(app, "Is this your device?"), 120_000);
		await app.clickWhenThere("They match, approve");
		const popup = await ext.context.newPage();
		await popup.goto(`chrome-extension://${ext.id}/popup.html`);
		await popup.getByRole("button", { name: "Lock vault", exact: true }).waitFor({ timeout: 120_000 });
	}
	log("PASS");
} catch (e) {
	log(`FAIL: ${e.message}`);
	process.exitCode = 1;
} finally {
	app.close();
	await ext.context.close();
	rmSync(ext.profileDir, { recursive: true, force: true });
}
