import type { Page } from "@playwright/test";
import { framesPass, lock, popupUrl, unlock } from "../extension/helpers";
import {
	APPROVE,
	APPROVE_QUESTION,
	createVault,
	enterCode,
	expect,
	gotoSync,
	invite,
	type Peer,
	PW,
	test,
	useLocalRelay,
} from "./fixtures";
import {
	MAILBOX,
	mailboxRound,
	SYNCED,
	syncUntil,
	toMailboxPage,
	useLocalMailbox,
} from "./mailbox-helpers";

// A browser that was away while the vault's colors changed several times on another device
// catches up through the mailbox. Its open window draws where the changes ended, once, rather than
// playing each one back: the catch-up writes a page of messages together (mailbox/receive.ts).

type ExtPeer = Peer & { extensionId: string };

async function popup(peer: ExtPeer): Promise<Page> {
	const page = await peer.context.newPage();
	await page.goto(`${popupUrl(peer.extensionId)}?detached=1`);
	await expect(page.locator("#root")).not.toBeEmpty();
	return page;
}

test("a catch-up through the mailbox draws the vault's colors once", async ({ ext, ext2 }) => {
	await createVault(ext.page);
	const a = await popup(ext);
	await expect(a.getByRole("button", { name: /Add New/i })).toBeVisible();
	await ext.page.goto(popupUrl(ext.extensionId));
	await gotoSync(ext.page);
	await useLocalRelay(ext.page);
	const code = await invite(ext.page);
	await ext2.page.getByRole("button", { name: /Join a device/i }).click();
	await enterCode(ext2.page, code);
	await expect(ext.page.getByText(APPROVE_QUESTION)).toBeVisible({ timeout: 90_000 });
	await ext.page.getByRole("button", { name: APPROVE }).click();
	const joined = await popup(ext2);
	await expect(joined.getByRole("button", { name: /Add New/i })).toBeVisible({ timeout: 90_000 });
	await joined.close();

	await ext.page.goto(popupUrl(ext.extensionId));
	await gotoSync(ext.page);
	await useLocalMailbox(ext.page);
	await ext2.page.goto(popupUrl(ext2.extensionId));
	await gotoSync(ext2.page);
	await toMailboxPage(ext2.page);
	await expect(ext2.page.getByText(MAILBOX)).toBeVisible({ timeout: 90_000 });
	await syncUntil(ext2.page, () => expect(ext2.page.getByText(SYNCED)).toBeVisible());
	await syncUntil(ext.page, () => expect(ext.page.getByText(SYNCED)).toBeVisible());

	// The second browser goes away. The first tries colors, posting after each change.
	await lock(ext2.page);
	await a.reload();
	await a.getByRole("button", { name: "Settings", exact: true }).click();
	const colors = a.getByLabel("Colors");
	const tries = ["catppuccin-mocha", "bramble", "catppuccin-mocha", "bramble", "catppuccin-mocha"];
	for (const id of tries) {
		await colors.selectOption(id);
		await expect(colors).toHaveValue(id);
		await mailboxRound(ext.page);
	}

	// The first goes away. The second comes back in a window watched from its first paint, and
	// unlocking there starts the catch-up.
	await lock(ext.page);
	const b = await ext2.context.newPage();
	await b.addInitScript(() => {
		const drawn: string[] = [];
		(window as unknown as { __drawn: string[] }).__drawn = drawn;
		const note = () => {
			const look = document.documentElement?.style.getPropertyValue("--background")
				? "catppuccin"
				: "bramble";
			if (drawn.at(-1) !== look) drawn.push(look);
		};
		note();
		new MutationObserver(note).observe(document, {
			attributes: true,
			subtree: true,
			attributeFilter: ["style"],
		});
	});
	await b.goto(`${popupUrl(ext2.extensionId)}?detached=1`);
	await unlock(b, PW);
	await ext2.page.goto(popupUrl(ext2.extensionId));
	await gotoSync(ext2.page);
	await mailboxRound(ext2.page);
	await expect
		.poll(() => b.evaluate(() => document.documentElement.style.getPropertyValue("--background")))
		.not.toBe("");
	// The round has merged what it brought in one write, and the window draws it a frame on: a
	// playback of earlier steps would have drawn them by now.
	await framesPass(b);

	const drawn = await b.evaluate(() => (window as unknown as { __drawn: string[] }).__drawn);
	expect(drawn).toEqual(["bramble", "catppuccin"]);
});
