/// <reference types="chrome" />

// One-click backup provider OAuth connect, run entirely in the background service
// worker. Doing it here (not the popup) is what makes it reliable: launchWebAuthFlow
// opens a provider window that steals focus, which closes the popup and destroys any
// context awaiting the result. The background survives that, and a keepalive holds it
// across the (possibly minutes-long, 2FA) sign-in. The resulting refresh token is
// VEK-wrapped via the offscreen host and kept, with the account the provider says signed in, as
// the vault's pending sign-in until the user approves that account in the Backups panel, which
// is when it becomes a target. A provider whose client takes only loopback redirects
// (Google Drive) signs in through oauth-redirect.ts instead: a loopback launchWebAuthFlow on
// Firefox, a tab on Chromium. See docs/cloud-storage-backups.md.

import {
	applySignIn,
	type PendingSignIn,
	sealedSecrets,
	type WrappedCreds,
} from "@core/backup/config";
import {
	exchangeCodeForTokens,
	fetchOAuthAccount,
	generatePkce,
	OAUTH_PROVIDERS,
	type OAuthProviderId,
} from "@core/backup/oauth";
import { changeTargets } from "@core/backup/target-list";
import { withVaultWriteLock } from "@core/vault/write-lock";
import { api } from "../platform-api";
import { extensionStorage } from "../storage";
import { openCreds, sealCreds } from "./backup";
import { keepAwake } from "./event-page-keepalive";
import {
	captureRedirectFromTab,
	isGeckoRedirect,
	loopbackRedirectUri,
	randomPort,
	type TabsLike,
} from "./oauth-redirect";
import { extensionOnly, type MessageEnvelope, on } from "./router";
import { getActiveVaultId, vaultLocked } from "./session";

/** The newest sign-in started. One it replaced still finishing (left open in its window or tab)
 * keeps nothing, so the sign-in waiting for approval is always the last one the user began. */
let latestSignIn: string | undefined;

const REPLACED = "Sign-in was replaced by a newer one.";
/** Settling a sign-in that is no longer the pending one, e.g. a newer one has replaced it. */
const GONE = "That sign-in is gone. Connect again.";
const LOCKED = "Unlock Bramble first.";
const BUSY = "Bramble is still writing another change to this vault. Try again in a moment.";
/** As long as a save waits for its turn (the shell's saveWaitMs). */
const SETTLE_WAIT_MS = 10_000;

async function connectOAuth(message: {
	payload?: { providerId?: string; targetId?: string };
}): Promise<MessageEnvelope> {
	const providerId = message.payload?.providerId as OAuthProviderId | undefined;
	const targetId = message.payload?.targetId;
	if (!providerId || !OAUTH_PROVIDERS[providerId]) return { ok: false, error: "Unknown provider." };
	// Wrapping the refresh token needs the VEK, so the vault must be unlocked.
	if (vaultLocked()) return { ok: false, error: "Unlock Bramble first, then connect." };

	const signInId = crypto.randomUUID();
	latestSignIn = signInId;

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

	const stop = keepAwake();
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

	let tokens: Awaited<ReturnType<typeof exchangeCodeForTokens>>;
	let account: string;
	try {
		tokens = await exchangeCodeForTokens({
			providerId,
			code,
			codeVerifier: pkce.verifier,
			redirectUri,
		});
		account = await fetchOAuthAccount(providerId, tokens.accessToken);
	} catch (e) {
		return { ok: false, error: (e as Error).message };
	}

	// The target will belong to the vault that connected it (unlocked, so there is an active id).
	const activeVaultId = getActiveVaultId();
	if (!activeVaultId) return { ok: false, error: "Unlock Bramble first, then connect." };
	// Under that vault's key, which openCreds tries first.
	const creds = await sealCreds(
		activeVaultId,
		sealedSecrets({ refreshToken: tokens.refreshToken }, { provider: providerId }),
	);
	if (latestSignIn !== signInId) return { ok: false, error: REPLACED };
	const pending: StoredSignIn = { id: signInId, provider: providerId, account, targetId, creds };
	await api.storage.session.set({ [pendingKey(activeVaultId)]: pending });
	return { ok: true };
}

/** A sign-in waiting for the user to approve its account. Session storage: an unapproved token
 * does not outlive the browser, and nothing outside the extension's own pages can read it. */
type StoredSignIn = PendingSignIn & { creds: WrappedCreds };
const pendingKey = (vaultId: string) => `backup.pendingSignIn:${vaultId}`;

async function storedSignIn(vaultId: string): Promise<StoredSignIn | undefined> {
	const key = pendingKey(vaultId);
	return (await api.storage.session.get(key))[key] as StoredSignIn | undefined;
}

const vaultOf = (payload?: { vaultId?: string }) => payload?.vaultId ?? getActiveVaultId();

on(
	"BACKUP_OAUTH_CONNECT",
	extensionOnly((message) => connectOAuth(message as Parameters<typeof connectOAuth>[0])),
);

on(
	"BACKUP_OAUTH_PENDING",
	extensionOnly(async (message) => {
		const vaultId = vaultOf((message as { payload?: { vaultId?: string } }).payload);
		const stored = vaultId ? await storedSignIn(vaultId) : undefined;
		if (!stored) return { ok: true, data: null };
		const { id, provider, account, targetId } = stored;
		return { ok: true, data: { id, provider, account, targetId } satisfies PendingSignIn };
	}),
);

on(
	"BACKUP_OAUTH_SETTLE",
	extensionOnly(async (message) => {
		const payload = (message as { payload?: { id?: string; use?: boolean; vaultId?: string } })
			.payload;
		const vaultId = vaultOf(payload);
		if (!vaultId || vaultLocked()) return { ok: false, error: LOCKED };
		const settle = async (): Promise<MessageEnvelope> => {
			const stored = await storedSignIn(vaultId);
			// Only the sign-in the user was shown: a newer one that took its place waits for its own say.
			if (!stored || stored.id !== payload?.id) {
				return payload?.use === true ? { ok: false, error: GONE } : { ok: true };
			}
			const drop = () => api.storage.session.remove(pendingKey(vaultId));
			if (payload.use !== true) {
				await drop();
				return { ok: true };
			}
			try {
				if (!(await openCreds(vaultId, stored.creds))) return { ok: false, error: LOCKED };
			} catch {
				// Sealed before the vault's key changed: it would take the place of ones that open.
				await drop();
				return { ok: false, error: GONE };
			}
			await drop();
			await changeTargets(extensionStorage, vaultId, (list) =>
				applySignIn(list, stored.targetId ?? crypto.randomUUID(), stored),
			);
			return { ok: true };
		};
		// In turn with a change of the vault's key, for the credentials to be under the one it has after.
		return withVaultWriteLock(settle, { ms: SETTLE_WAIT_MS, refused: () => new Error(BUSY) }).catch(
			(e: Error) => ({ ok: false, error: e.message }),
		);
	}),
);
