import { REBROADCAST_MS } from "../../packages/core/src/sync/transport/sync-timing";
import { popupUrl, savedToList } from "../extension/helpers";
import {
	APPROVE,
	APPROVE_QUESTION,
	createVault,
	enterCode,
	expect,
	gotoSync,
	invite,
	phoneTicks,
	relayedBytes,
	syncSettled,
	test,
	useLocalRelay,
	wireMark,
	withoutWebRTC,
} from "./fixtures";

/** A minute of the phone's sync ticks. */
const IDLE_TICKS = 60_000 / REBROADCAST_MS;

// An idle vault costs the relay almost nothing: peers send the whole envelope only when it changed,
// and a heartbeat on the other ticks (docs/sync-rebroadcast.md). The phone has no WebRTC, so its
// entries are forwarded by the relay, whose /stats counts every byte it carried. The vault holds
// one large note, so a single whole envelope stands out from the heartbeats and hellos.

const NOTE = "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(2600);

test("an idle vault costs the relay less than one envelope a minute", async ({ ext, mobile }) => {
	await withoutWebRTC(mobile.page);

	await createVault(ext.page);
	const popup = await ext.context.newPage();
	await popup.goto(`${popupUrl(ext.extensionId)}?detached=1`);
	await expect(popup.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible();
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup
		.getByRole("button", { name: /^Login/ })
		.first()
		.click();
	await popup.getByLabel(/^Name$/).fill("Big note");
	await popup.getByLabel(/Username or email/i).fill("me@example.com");
	await popup.getByLabel(/Notes/i).fill(NOTE);
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await savedToList(popup);
	await expect(popup.getByText("Big note")).toBeVisible();

	await ext.page.goto(popupUrl(ext.extensionId));
	await gotoSync(ext.page);
	await useLocalRelay(ext.page);
	const code = await invite(ext.page);
	await mobile.page.getByRole("button", { name: "Add a vault", exact: true }).click();
	await mobile.page.getByRole("button", { name: /Join a device/i }).click();
	await enterCode(mobile.page, code);
	await expect(ext.page.getByText(APPROVE_QUESTION)).toBeVisible({ timeout: 90_000 });
	await ext.page.getByRole("button", { name: APPROVE }).click();
	await expect(mobile.page.getByText("Big note")).toBeVisible({ timeout: 90_000 });

	// Let the first exchanges after joining settle, then watch a quiet minute of the app's ticks.
	await syncSettled(mobile.page);
	const before = await relayedBytes();
	await phoneTicks(mobile.page, await wireMark(mobile.page), IDLE_TICKS);
	const relayed = (await relayedBytes()) - before;
	console.log(`[e2e] an idle minute cost the relay ${relayed} bytes`);
	// Every 4 s both ways, as before, this would be about 30 envelopes.
	expect(relayed).toBeLessThan(NOTE.length);
});
