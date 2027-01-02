import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { desk, expect, test } from "./fixtures";

// Google Drive sign-in in the desktop app. Rust runs it: the consent page would open in the system
// browser, Google sends the browser back to a loopback Rust listens on, and Rust trades the code
// and keeps the refresh token in the credential store. Google is faked in debug builds only: the
// app writes the consent URL to a file instead of opening a browser (BRAMBLE_E2E_OAUTH_URL_FILE),
// this test plays the browser coming back, and the token endpoint and Google's "who is this" are a
// local server (BRAMBLE_E2E_OAUTH_TOKEN_URL, BRAMBLE_E2E_OAUTH_ACCOUNT_URL). The app inherits them
// when it starts, so this spec has its own app.
test.use({ ownApp: "oauth" });

const TOKEN_PORT = Number(process.env.BRAMBLE_E2E_OAUTH_TOKEN_PORT ?? 47811);
const URL_FILE = path.join(tmpdir(), `bramble-e2e-oauth-${process.pid}.txt`);
process.env.BRAMBLE_E2E_OAUTH_URL_FILE = URL_FILE;
process.env.BRAMBLE_E2E_OAUTH_TOKEN_URL = `http://127.0.0.1:${TOKEN_PORT}/token`;
process.env.BRAMBLE_E2E_OAUTH_ACCOUNT_URL = `http://127.0.0.1:${TOKEN_PORT}/account`;

const REFRESH = "e2e-refresh-token";

interface FakeGoogle {
	forms: URLSearchParams[];
	/** The Authorization header of each "who is this" request. */
	asked: string[];
	/** The account Google says signed in. */
	account: { email: string };
	server: Server;
}

/** Google's token endpoint, handing out REFRESH, and its "who is this", naming `account`. */
async function fakeGoogle(): Promise<FakeGoogle> {
	const fake: Omit<FakeGoogle, "server"> = { forms: [], asked: [], account: { email: "" } };
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => {
			body += c;
		});
		req.on("end", () => {
			res.setHeader("Content-Type", "application/json");
			if (req.url === "/account") {
				fake.asked.push(req.headers.authorization ?? "");
				res.end(JSON.stringify({ user: { emailAddress: fake.account.email } }));
				return;
			}
			fake.forms.push(new URLSearchParams(body));
			res.end(JSON.stringify({ access_token: "AT", refresh_token: REFRESH, expires_in: 3599 }));
		});
	});
	await new Promise<void>((r) => server.listen(TOKEN_PORT, "127.0.0.1", r));
	return Object.assign(fake, { server });
}

/** Start a Google Drive sign-in in the window and play the browser coming back from consent. */
async function signIn(): Promise<URL> {
	rmSync(URL_FILE, { force: true });
	await desk(`
		await front();
		await click(/^Settings$/);
		await click(/^Backups$/);
		await click(/Google Drive/);
		await click(/^Connect Google Drive$/);
	`);
	await expect.poll(() => existsSync(URL_FILE), { timeout: 15_000 }).toBe(true);
	const consent = new URL(readFileSync(URL_FILE, "utf8"));
	const back = new URL(consent.searchParams.get("redirect_uri") ?? "");
	back.searchParams.set("state", consent.searchParams.get("state") ?? "");
	back.searchParams.set("code", "E2E-CODE");
	expect(await (await fetch(back)).text()).toContain("Signed in");
	return consent;
}

/** The first vault's backup targets, as the window keeps them. */
const targets = () =>
	desk<{ id: string; provider: string; creds: unknown; account?: string }[]>(`
		const { desktopStorage } = await import("/src/adapters/storage.ts");
		const reg = await desktopStorage.getMeta("vault.registry");
		return (await desktopStorage.getMeta("backup.targets:" + reg.vaults[0].id)) ?? [];
	`);

/** Wait for the window to ask about `account`, then answer with its button named `answer`. */
const approve = (account: string, answer: "Use this account" | "Cancel") =>
	desk(`
		const ask = await waitFor(
			() => [...document.querySelectorAll("p")].find((p) => p.textContent.startsWith("Signed in to Google Drive as ${account}")),
			15000,
		).catch(missing("the sign-in for ${account}"));
		[...ask.parentElement.querySelectorAll("button")].find((b) => b.textContent.trim() === "${answer}").click();
		await waitFor(() => !text().includes("Signed in to Google Drive as"), 15000);
	`);

test("connects Google Drive once its account is approved, keeping the refresh token out of the window", async ({
	desktop,
}) => {
	expect(desktop.home).toBeTruthy();
	const google = await fakeGoogle();
	try {
		// A sign-in to someone else's account, turned down: nothing is kept.
		google.account.email = "mallory@example.com";
		await signIn();
		await approve("mallory@example.com", "Cancel");
		expect(await targets()).toEqual([]);

		// The browser coming back: the redirect Rust named, with its state and a code.
		google.account.email = "alice@example.com";
		const consent = await signIn();
		expect(consent.origin + consent.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
		expect(consent.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/?$/);

		// The exchange: the code, the same redirect, PKCE, and the client's secret. Then Google is
		// asked who signed in, with the access token the exchange returned.
		await expect.poll(() => google.forms.length).toBe(2);
		const form = google.forms[1]!;
		expect(form.get("grant_type")).toBe("authorization_code");
		expect(form.get("code")).toBe("E2E-CODE");
		expect(form.get("redirect_uri")).toBe(consent.searchParams.get("redirect_uri"));
		expect(form.get("code_verifier")).toBeTruthy();
		expect(form.get("client_secret")).toMatch(/^GOCSPX-/);
		await expect.poll(() => google.asked).toEqual(["Bearer AT", "Bearer AT"]);

		// Nothing is a target until the account is approved.
		expect(await targets()).toEqual([]);
		await approve("alice@example.com", "Use this account");

		// One Google Drive target for that account, its credentials in the store, and the store
		// refusing the window.
		await expect.poll(async () => (await targets()).length, { timeout: 15_000 }).toBe(1);
		const [target] = await targets();
		expect(target).toMatchObject({
			provider: "gdrive",
			creds: { wrap: "os" },
			account: "alice@example.com",
		});
		expect(JSON.stringify(target)).not.toContain(REFRESH);
		const read = await desk<string>(`
			const { desktopStorage } = await import("/src/adapters/storage.ts");
			const reg = await desktopStorage.getMeta("vault.registry");
			try {
				return String(await window.__TAURI_INTERNALS__.invoke("secure_get", {
					key: "backup.creds:" + reg.vaults[0].id + ":${target!.id}",
				}));
			} catch (e) {
				return "refused: " + String(e);
			}
		`);
		expect(read).toMatch(/^refused: .*not readable or writable from here/);
	} finally {
		google.server.close();
		rmSync(URL_FILE, { force: true });
	}
});
