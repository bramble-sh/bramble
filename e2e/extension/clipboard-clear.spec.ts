import { expect, test } from "./fixtures";
import { backgroundWorker, openExampleLogin } from "./helpers";

const ALARM = "vault:clipboard-clear";

// The clear runs in the offscreen document, which never has focus, and Chrome refuses some
// clipboard calls there. So this reads the clipboard itself, not what the extension reports.
test("a copied password leaves the clipboard when its time is up", async ({
	context,
	extensionId,
}) => {
	const popup = await openExampleLogin(context, extensionId);
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	const clipboard = () => popup.evaluate(() => navigator.clipboard.readText());

	await popup.getByRole("button", { name: "Copy password", exact: true }).click();
	await expect.poll(clipboard).toBe("s3cr3t-pw-01");

	// The copy sets the alarm after it writes. Set now, before that one, ours would be replaced.
	const sw = await backgroundWorker(context);
	await expect
		.poll(() => sw.evaluate(async (name) => Boolean(await chrome.alarms.get(name)), ALARM))
		.toBe(true);
	await sw.evaluate((name) => chrome.alarms.create(name, { when: Date.now() }), ALARM);

	await expect.poll(clipboard).toBe("");
});
