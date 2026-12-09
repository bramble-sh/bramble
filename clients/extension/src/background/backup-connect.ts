/// <reference types="chrome" />

// One-click backup provider OAuth connect, run entirely in the background service
// worker. Doing it here (not the popup) is what makes it reliable: launchWebAuthFlow
// opens a provider window that steals focus, which closes the popup and destroys any
// context awaiting the result. The background survives that, and a keepalive holds it
// across the (possibly minutes-long, 2FA) sign-in. The resulting refresh token is
// VEK-wrapped via the offscreen host and persisted as a backup target, so it shows up
// whenever the popup is next opened. A provider whose client takes only loopback redirects
// (Google Drive) signs in through oauth-redirect.ts instead: a loopback launchWebAuthFlow on
// Firefox, a tab on Chromium. See docs/cloud-storage-backups.md.

import { type BackupTargetConfig, backupTargetsKeyFor, sealedSecrets } from "@core/backup/config";
import {
	exchangeCodeForTokens,
	generatePkce,
	OAUTH_PROVIDERS,
	type OAuthProviderId,
} from "@core/backup/oauth";
import { api } from "../platform-api";
import { extensionStorage } from "../storage";
import { sealCreds } from "./backup";
import {
	captureRedirectFromTab,
	isGeckoRedirect,
	loopbackRedirectUri,
	randomPort,
	type TabsLike,
} from "./oauth-redirect";
import { extensionOnly, type MessageEnvelope, on } from "./router";
import { getActiveVaultId, vaultLocked } from "./session";

// Reset the SW idle timer while an interactive auth is pending (under the 30s cutoff).
function keepAlive(): () => void {
	const id = setInterval(() => void api.runtime.getPlatformInfo().catch(() => {}), 20_000);
	return () => clearInterval(id);
}

async function connectOAuth(message: {
	payload?: { providerId?: string; targetId?: string };
}): Promise<MessageEnvelope> {
	const providerId = message.payload?.providerId as OAuthProviderId | undefined;
	const targetId = message.payload?.targetId;
	if (!providerId || !OAUTH_PROVIDERS[providerId]) return { ok: false, error: "Unknown provider." };
	// Wrapping the refresh token needs the VEK, so the vault must be unlocked.
	if (vaultLocked()) return { ok: false, error: "Unlock Bramble first, then connect." };

	const meta = OAUTH_PROVIDERS[providerId];
	const identityRedirect = api.identity.getRedirectURL();
	const redirectUri = meta.loopbackRedirect
		? loopbackRedirectUri(identityRedirect, randomPort())
		: identityRedirect;
	// Chromium's launchWebAuthFlow can't return to a loopback, so that sign-in runs in a tab.
	const inTab = meta.loopbackRedirect === true && !isGeckoRedirect(identityRedirect);
	const pkce = await generatePkce();
	const state = crypto.randomUUID();

	const url = new URL(meta.authUrl);
	const p = url.searchParams;
	p.set("client_id", meta.clientId);
	p.set("response_type", "code");
	p.set("redirect_uri", redirectUri);
	p.set("scope", meta.scopes.join(" "));
	p.set("code_challenge", pkce.challenge);
	p.set("code_challenge_method", "S256");
	p.set("state", state);
	for (const [k, v] of Object.entries(meta.authParams ?? {})) p.set(k, v);

	const stop = keepAlive();
	let redirect: string | undefined;
	try {
		redirect = inTab
			? await captureRedirectFromTab(api.tabs as unknown as TabsLike, url.toString(), redirectUri)
			: await api.identity.launchWebAuthFlow({ url: url.toString(), interactive: true });
	} catch (e) {
		return { ok: false, error: `Sign-in was cancelled or failed: ${(e as Error).message}` };
	} finally {
		stop();
	}
	if (!redirect) return { ok: false, error: "Sign-in was cancelled." };

	const back = new URL(redirect);
	// Providers return the code in the query; fall back to the fragment just in case.
	const params =
		back.searchParams.has("code") || back.searchParams.has("error")
			? back.searchParams
			: new URLSearchParams(back.hash.replace(/^#/, ""));
	const err = params.get("error_description") || params.get("error");
	if (err) return { ok: false, error: `Sign-in failed: ${err}` };
	if (params.get("state") !== state) {
		return { ok: false, error: "Sign-in could not be verified (state mismatch)." };
	}
	const code = params.get("code");
	if (!code) return { ok: false, error: "No authorization code was returned." };

	const tokens = await exchangeCodeForTokens({
		providerId,
		code,
		codeVerifier: pkce.verifier,
		redirectUri,
	});
	// Under the active vault's key, which openCreds tries first.
	const creds = await sealCreds(
		getActiveVaultId() ?? undefined,
		sealedSecrets({ refreshToken: tokens.refreshToken }, { provider: providerId }),
	);

	// The target belongs to the vault that connected it (unlocked, so there is an active id).
	const activeVaultId = getActiveVaultId();
	if (!activeVaultId) return { ok: false, error: "Unlock Bramble first, then connect." };
	const targetsKey = backupTargetsKeyFor(activeVaultId);

	// Add a new target, or re-wrap an existing one's creds (reconnect).
	const list = (await extensionStorage.getMeta<BackupTargetConfig[]>(targetsKey)) ?? [];
	if (targetId && list.some((t) => t.id === targetId)) {
		await extensionStorage.setMeta(
			targetsKey,
			list.map((t) => (t.id === targetId ? { ...t, creds, lastError: undefined } : t)),
		);
		return { ok: true, data: { targetId } };
	}
	const id = crypto.randomUUID();
	const target: BackupTargetConfig = {
		id,
		providerId,
		provider: providerId,
		frequency: "daily",
		keep: 30,
		creds,
	};
	await extensionStorage.setMeta(targetsKey, [...list, target]);
	return { ok: true, data: { targetId: id } };
}

on(
	"BACKUP_OAUTH_CONNECT",
	extensionOnly((message) => connectOAuth(message as Parameters<typeof connectOAuth>[0])),
);
