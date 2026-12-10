import { backgroundWorker } from "../extension/helpers";
import { expect, openAdvanced, pairWithPhone, test } from "./fixtures";

// The code an inviter asks the user to compare is shown in its prompt and nowhere else: the sync
// log under Advanced is kept and copied out, and the background mirrors every line to its console.

const CODE = /\d{4} \d{4} \d{4}/;

test("the inviter's sync log and console never hold the code it asks to compare", async ({
	ext,
	mobile,
}) => {
	const sw = await backgroundWorker(ext.context);
	const consoleLines: string[] = [];
	sw.on("console", (m) => consoleLines.push(m.text()));

	await pairWithPhone(ext, mobile);

	await openAdvanced(ext.page);
	const log = ext.page.getByRole("button", { name: "Copy log" }).locator("..");
	await expect(log).toContainText("waiting for this pairing to be approved");
	expect(await log.innerText()).not.toMatch(CODE);
	const synced = consoleLines.filter((l) => l.includes("[bramble:sync]"));
	expect(synced.some((l) => l.includes("waiting for this pairing to be approved"))).toBe(true);
	expect(synced.filter((l) => CODE.test(l))).toEqual([]);
});
