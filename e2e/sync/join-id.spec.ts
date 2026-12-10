import { backgroundWorker } from "../extension/helpers";
import { expect, pairWithPhone, test } from "./fixtures";

// A device that joins takes an id bound to its own key (sync/device-clock.ts keyBoundId), and the
// inviter lets it in under that id. See docs/p2p-sync.md, "A joiner's id is bound to its key".

test("a joining device takes an id bound to its key, and the inviter lists it", async ({
	ext,
	mobile,
}) => {
	await pairWithPhone(ext, mobile);

	const joined = await mobile.page.evaluate(() => {
		const key = Object.keys(localStorage).find((k) => k.includes("meta:sync.deviceId"));
		return key ? (JSON.parse(localStorage.getItem(key) as string) as string) : null;
	});
	expect(joined).toMatch(/^k1-[0-9a-f]{24}-[0-9a-f]{32}$/);

	const sw = await backgroundWorker(ext.context);
	await expect
		.poll(() =>
			sw.evaluate(async () => {
				const all = await chrome.storage.local.get(null);
				const key = Object.keys(all).find((k) => k.startsWith("sync.group"));
				const group = key ? (all[key] as { roster: { devices: { id: string }[] } }) : null;
				return group?.roster.devices.map((d) => d.id) ?? [];
			}),
		)
		.toContain(joined);
});
