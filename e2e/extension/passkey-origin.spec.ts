import type { Frame, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { actOnPasskeyCard, createVault } from "./helpers";

// The proxy request carries no tab, and the provider used to take the origin from whichever tab
// was in front: a background page under the same rpId got an assertion signed with the focused
// page's origin after one approval there. Two localhost ports stand in for two subdomains of one
// rpId. Only a real Chrome shows that it stamps the requester and that we refuse a background one.

const VICTIM = "http://localhost:4719/";
const OTHER = "http://localhost:4720/";

function create(page: Page) {
	return page.evaluate(async () => {
		const cred = (await navigator.credentials.create({
			publicKey: {
				rp: { id: "localhost", name: "Origin test" },
				user: { id: new Uint8Array([7]), name: "ada", displayName: "Ada" },
				challenge: new Uint8Array(32),
				pubKeyCredParams: [{ type: "public-key", alg: -7 }],
			},
		})) as PublicKeyCredential;
		return cred.id;
	});
}

/** A sign-in from `page`: the origin its assertion was signed for, or the error it got. */
function signIn(page: Page | Frame) {
	return page.evaluate(async () => {
		try {
			const cred = (await navigator.credentials.get({
				publicKey: { rpId: "localhost", challenge: new Uint8Array(32) },
			})) as PublicKeyCredential;
			const response = cred.response as AuthenticatorAssertionResponse;
			return { origin: JSON.parse(new TextDecoder().decode(response.clientDataJSON)).origin };
		} catch (e) {
			return { error: (e as Error).name };
		}
	});
}

test("a background page under the same rpId is refused, not signed as the focused page", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	await setup.evaluate(() =>
		chrome.runtime.sendMessage({
			type: "PASSKEY_PROVIDER_SET_ENABLED",
			payload: { enabled: true },
		}),
	);
	await context.route(/^http:\/\/localhost:47(19|20)\//, (route) =>
		route.fulfill({
			body: "<!doctype html><title>t</title>",
			headers: { "content-type": "text/html" },
		}),
	);

	const victim = await context.newPage();
	await victim.goto(VICTIM);
	const other = await context.newPage();
	await other.goto(OTHER);

	await victim.bringToFront();
	await actOnPasskeyCard(victim, "passkey-approve", () => create(victim));

	// The background page asks while the victim is in front: refused, and no card on the victim.
	expect(await signIn(other)).toEqual({ error: "NotAllowedError" });
	await expect(victim.locator("#bramble-corner-prompt")).toHaveCount(0);

	// In front, the same page is served, and signed as itself.
	await other.bringToFront();
	expect(await actOnPasskeyCard(other, "passkey-pick", () => signIn(other))).toEqual({
		origin: "http://localhost:4720",
	});
});

// A cross-origin frame carries its own origin in Chrome's stamp, but nothing says which tab it is
// in. It is served only when the focused tab holds a frame of that origin.
test("a frame in a background tab is refused; the same frame in the focused page is served", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	await setup.evaluate(() =>
		chrome.runtime.sendMessage({
			type: "PASSKEY_PROVIDER_SET_ENABLED",
			payload: { enabled: true },
		}),
	);
	const FRAME = "http://localhost:4720/frame";
	const embedding = `<!doctype html><title>t</title><iframe src="${FRAME}" allow="publickey-credentials-get *; publickey-credentials-create *"></iframe>`;
	await context.route(/^http:\/\/localhost:47(19|20|21)\//, (route) =>
		route.fulfill({
			body: route.request().url().endsWith("/embed")
				? embedding
				: "<!doctype html><title>t</title>",
			headers: { "content-type": "text/html" },
		}),
	);
	const frameIn = async (page: Page) => {
		await expect.poll(() => page.frames().some((f) => f.url() === FRAME)).toBe(true);
		return page.frames().find((f) => f.url() === FRAME) as Frame;
	};

	const victim = await context.newPage();
	await victim.goto(VICTIM);
	await victim.bringToFront();
	await actOnPasskeyCard(victim, "passkey-approve", () => create(victim));

	// The frame sits in another site's page in a background tab and asks while the victim is in
	// front: refused, and no card on the victim.
	const elsewhere = await context.newPage();
	await elsewhere.goto("http://localhost:4721/embed");
	const background = await frameIn(elsewhere);
	await victim.bringToFront();
	expect(await signIn(background)).toEqual({ error: "NotAllowedError" });
	await expect(victim.locator("#bramble-corner-prompt")).toHaveCount(0);

	// Embedded in the page in front, the same frame is served, and signed as itself.
	await victim.goto(`${VICTIM}embed`);
	const embedded = await frameIn(victim);
	expect(await actOnPasskeyCard(victim, "passkey-pick", () => signIn(embedded))).toEqual({
		origin: "http://localhost:4720",
	});
});
