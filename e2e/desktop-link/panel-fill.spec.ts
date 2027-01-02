import { desk, expect, test } from "./fixtures";
import {
	desktopApprove,
	desktopConnect,
	desktopSymbols,
	joinFromSetup,
	linkFromSetup,
} from "./steps";

// Enter in the quick-access panel fills the page the linked browser has in front: the login, and
// for an entry with an authenticator key, the code as of now. The app sends the code, never the
// key, and the extension fills what it is sent (docs/desktop-port.md, "Filling from the panel").

// Adds a login to the app's vault, which the other specs' counts don't expect.
test.use({ ownApp: "panel-fill" });

const KEY = "JBSWY3DPEHPK3PXP";
const PAGE = `<!doctype html><html><head><title>sign in</title></head><body><form>
	<input id="user" name="username" autocomplete="username" />
	<input id="pass" name="password" type="password" autocomplete="current-password" />
	<input id="otp" name="otp" autocomplete="one-time-code" inputmode="numeric" />
	<button type="submit">Sign in</button>
</form></body></html>`;

const invoke = (cmd: string, args: Record<string, unknown> = {}) =>
	`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`;

test("the panel fills the page in front with the login and its one-time code", async ({ ext }) => {
	await desktopConnect();
	const shown = await linkFromSetup(ext.page);
	expect(await desktopSymbols()).toBe(shown);
	await ext.page.getByRole("button", { name: "They match" }).click();
	await desktopApprove();
	await joinFromSetup(ext.page);

	await desk(`
		await front();
		await click(/^Go to vault$/);
		await click(/^Add New$/);
		await click(/^Login/);
		await fill("input[name=name]", "Panel fill");
		await fill("input[name=username]", "panel@example.com");
		await fill('input[type="password"]', "Panel-fill-pw-42");
		await fill("input[name=totp]", ${JSON.stringify(KEY)});
		await click(/^Save Login$/);
		await waitFor(() => text().includes("Panel fill"));
	`);

	await ext.context.route(/fill\.example\.com/, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({ body: PAGE, headers: { "content-type": "text/html" } })
			: route.fulfill({ status: 200, body: "" }),
	);
	const page = await ext.context.newPage();
	await page.goto("https://fill.example.com/login");
	await page.bringToFront();
	await expect
		.poll(() => desk<string | null>(`return await ${invoke("spotlight_active_tab")};`), {
			timeout: 20_000,
		})
		.toBe("fill.example.com");

	await desk(`
		const { matches } = await ${invoke("spotlight_search", { query: "Panel fill", limit: 5 })};
		const match = matches.find((m) => m.name === "Panel fill");
		if (!match) throw new Error("no Panel fill in " + JSON.stringify(matches));
		await window.__TAURI_INTERNALS__.invoke("spotlight_request_fill", { vaultId: match.vaultId, id: match.id });
	`);

	await expect(page.locator("#user")).toHaveValue("panel@example.com");
	await expect(page.locator("#pass")).toHaveValue("Panel-fill-pw-42");
	await expect(page.locator("#otp")).toHaveValue(/^\d{6}$/);
});
