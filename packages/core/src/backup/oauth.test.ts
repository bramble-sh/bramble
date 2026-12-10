import { afterEach, describe, expect, it, vi } from "vitest";
import { bytesToBase64Url } from "../util/bytes";
import {
	exchangeCodeForTokens,
	fetchOAuthAccount,
	generatePkce,
	isOAuthConfigured,
	OAUTH_ACCOUNT_UNKNOWN,
	OAUTH_PROVIDERS,
	refreshAccessToken,
} from "./oauth";

const DROPBOX_TOKEN = "https://api.dropboxapi.com/oauth2/token";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status });
}

describe("PKCE", () => {
	it("derives the challenge as the base64url S256 of the verifier; both are url-safe", async () => {
		const { verifier, challenge } = await generatePkce();
		expect(verifier).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
		expect(challenge).toBe(bytesToBase64Url(new Uint8Array(digest)));
	});

	it("generates a fresh verifier each call", async () => {
		const a = await generatePkce();
		const b = await generatePkce();
		expect(a.verifier).not.toBe(b.verifier);
	});
});

describe("exchangeCodeForTokens", () => {
	it("posts an authorization_code grant with the PKCE verifier + redirect and returns both tokens", async () => {
		const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) =>
			jsonResponse({ access_token: "AT", refresh_token: "RT" }),
		);
		vi.stubGlobal("fetch", fetchMock);

		const tokens = await exchangeCodeForTokens({
			providerId: "dropbox",
			code: "CODE",
			codeVerifier: "VER",
			redirectUri: "https://ext.chromiumapp.org/",
		});
		expect(tokens).toEqual({ accessToken: "AT", refreshToken: "RT" });

		const [url, init] = fetchMock.mock.calls[0]!;
		expect(url).toBe(DROPBOX_TOKEN);
		expect(init?.method).toBe("POST");
		const body = init?.body as URLSearchParams;
		expect(body.get("grant_type")).toBe("authorization_code");
		expect(body.get("code")).toBe("CODE");
		expect(body.get("code_verifier")).toBe("VER");
		expect(body.get("redirect_uri")).toBe("https://ext.chromiumapp.org/");
		expect(body.get("client_id")).toBeTruthy();
	});

	it("throws when the provider omits a refresh token", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ access_token: "AT" })),
		);
		await expect(
			exchangeCodeForTokens({
				providerId: "dropbox",
				code: "c",
				codeVerifier: "v",
				redirectUri: "r",
			}),
		).rejects.toThrow(/refresh token/i);
	});

	it("throws on a non-2xx token response", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ error: "invalid_grant" }, 400)),
		);
		await expect(
			exchangeCodeForTokens({
				providerId: "dropbox",
				code: "c",
				codeVerifier: "v",
				redirectUri: "r",
			}),
		).rejects.toThrow(/400/);
	});

	it("surfaces the provider's error_description on a failed exchange", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				jsonResponse({ error: "invalid_grant", error_description: "code expired" }, 400),
			),
		);
		await expect(
			exchangeCodeForTokens({
				providerId: "dropbox",
				code: "c",
				codeVerifier: "v",
				redirectUri: "r",
			}),
		).rejects.toThrow(/code expired/);
	});
});

describe("refreshAccessToken", () => {
	it("posts a refresh_token grant and returns the fresh access token", async () => {
		const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) =>
			jsonResponse({ access_token: "NEW" }),
		);
		vi.stubGlobal("fetch", fetchMock);

		expect(await refreshAccessToken("dropbox", "RT")).toBe("NEW");
		const body = fetchMock.mock.calls[0]![1]?.body as URLSearchParams;
		expect(body.get("grant_type")).toBe("refresh_token");
		expect(body.get("refresh_token")).toBe("RT");
		expect(body.get("client_id")).toBeTruthy();
	});

	it("throws (asking to reconnect) on a failed refresh", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ error: "expired_access_token" }, 401)),
		);
		await expect(refreshAccessToken("dropbox", "RT")).rejects.toThrow(/reconnect/i);
	});

	it("rejects a malformed (non-string) access token a truthiness check would accept", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse({ access_token: 12345 })),
		);
		await expect(refreshAccessToken("dropbox", "RT")).rejects.toThrow(/no access token/i);
	});
});

describe("Google Drive (gdrive)", () => {
	const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";

	it("asks for drive.file only, offline access and a fresh consent, so a refresh token comes back", () => {
		const meta = OAUTH_PROVIDERS.gdrive;
		expect(meta.authUrl).toBe("https://accounts.google.com/o/oauth2/v2/auth");
		expect(meta.tokenUrl).toBe(GOOGLE_TOKEN);
		expect(meta.scopes).toEqual(["https://www.googleapis.com/auth/drive.file"]);
		expect(meta.authParams).toEqual({ access_type: "offline", prompt: "consent" });
	});

	it("sends its client secret with the code exchange and every refresh", async () => {
		vi.spyOn(OAUTH_PROVIDERS.gdrive, "clientSecret", "get").mockReturnValue("SECRET");
		const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) =>
			jsonResponse({ access_token: "AT", refresh_token: "RT" }),
		);
		vi.stubGlobal("fetch", fetchMock);

		await exchangeCodeForTokens({
			providerId: "gdrive",
			code: "CODE",
			codeVerifier: "VER",
			redirectUri: "http://127.0.0.1:4711/",
		});
		await refreshAccessToken("gdrive", "RT");

		for (const [url, init] of fetchMock.mock.calls) {
			expect(url).toBe(GOOGLE_TOKEN);
			const body = init?.body as URLSearchParams;
			expect(body.get("client_id")).toBe(OAUTH_PROVIDERS.gdrive.clientId);
			expect(body.get("client_secret")).toBe("SECRET");
		}
	});

	it("never sends a client secret for Dropbox, a public client", async () => {
		const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) =>
			jsonResponse({ access_token: "NEW" }),
		);
		vi.stubGlobal("fetch", fetchMock);
		await refreshAccessToken("dropbox", "RT");
		const body = fetchMock.mock.calls[0]![1]?.body as URLSearchParams;
		expect(body.has("client_secret")).toBe(false);
	});
});

describe("fetchOAuthAccount", () => {
	it("asks each provider whose a token is, with the token, and names the account", async () => {
		const cases = [
			{
				provider: "gdrive" as const,
				url: "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)",
				method: "GET",
				body: { user: { emailAddress: "alice@example.com", displayName: "Alice" } },
				label: "alice@example.com",
			},
			{
				provider: "gdrive" as const,
				url: "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)",
				method: "GET",
				body: { user: { displayName: "Alice" } },
				label: "Alice",
			},
			{
				provider: "dropbox" as const,
				url: "https://api.dropboxapi.com/2/users/get_current_account",
				method: "POST",
				body: { email: "bob@example.com", name: { display_name: "Bob" } },
				label: "bob@example.com",
			},
			{
				provider: "dropbox" as const,
				url: "https://api.dropboxapi.com/2/users/get_current_account",
				method: "POST",
				body: { email: " ", name: { display_name: "Bob" } },
				label: "Bob",
			},
		];
		for (const c of cases) {
			const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) =>
				jsonResponse(c.body),
			);
			vi.stubGlobal("fetch", fetchMock);
			expect(await fetchOAuthAccount(c.provider, "AT")).toBe(c.label);
			const [url, init] = fetchMock.mock.calls[0]!;
			expect(String(url)).toBe(c.url);
			expect(init?.method ?? "GET").toBe(c.method);
			expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer AT");
		}
	});

	it("fails when the provider names no account or refuses", async () => {
		for (const res of [
			jsonResponse({ user: {} }),
			jsonResponse({ user: { emailAddress: "" } }),
			new Response("not json"),
			jsonResponse({ user: { emailAddress: "a@example.com" } }, 401),
		]) {
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => res),
			);
			await expect(fetchOAuthAccount("gdrive", "AT")).rejects.toThrow(OAUTH_ACCOUNT_UNKNOWN);
		}
	});

	it("asks Dropbox for the scope that names the account", () => {
		expect(OAUTH_PROVIDERS.dropbox.scopes).toContain("account_info.read");
	});
});

describe("isOAuthConfigured", () => {
	it("is false while a provider that needs a secret has none", () => {
		const meta = OAUTH_PROVIDERS.gdrive;
		expect(isOAuthConfigured("gdrive")).toBe(meta.clientSecret !== "");
	});
});
