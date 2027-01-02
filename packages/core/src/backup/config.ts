import { TRANSFER_INTERRUPTED } from "../adapters/http";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import { isPlainHttp } from "../util/url";
import type { AttachmentListCache, BackupBlocked, ReadList } from "./archive";
import type { SnapshotRecord } from "./orchestrator";
import type { ProviderConfig } from "./types";

// Device-local backup targets, per vault. Non-secret fields are stored in the clear via
// storage.setMeta; credentials are VEK-wrapped (see useBackup). Never synced.
// See docs/cloud-storage-backups.md.

/** Legacy device-global list, shared by every vault. Migration input only (see
 * migrateBackupTargetsToVaults); live reads go through backupTargetsKeyFor. */
export const BACKUP_TARGETS_KEY = "backup.targets";
// Legacy single-target key, folded into the array by the same migration (unreleased format).
export const BACKUP_CONFIG_KEY = "backup.config";

/** Where one vault's targets live: `backup.targets:<vaultId>`, mirroring the sync keys. */
export function backupTargetsKeyFor(vaultId: string): string {
	return `${BACKUP_TARGETS_KEY}:${vaultId}`;
}

/** True for any vault's target-list key, for storage-change watchers that can't name the id. */
export function isBackupTargetsKey(key: string): boolean {
	return key.startsWith(`${BACKUP_TARGETS_KEY}:`);
}

export type BackupFrequency = "off" | "daily" | "weekly" | "monthly";

/** Secret credential fields sealed under the vault key. `wrap` is absent on every target
 * written before the desktop's OS-held option existed, so absent reads as "vek". */
export interface WrappedCreds {
	wrap?: "vek";
	iv: string;
	ciphertext: string;
}

/** Not here at all: the desktop keeps this target's credentials in the OS credential store and
 * authenticates in its own process, so nothing secret is in the config. See
 * adapters/backup-creds.ts and docs/cloud-storage-backups.md. */
export interface OsHeldCreds {
	wrap: "os";
}

export type TargetCreds = WrappedCreds | OsHeldCreds;

export function credsAreOsHeld(creds: TargetCreds): creds is OsHeldCreds {
	return creds.wrap === "os";
}

/** One configured backup destination. The vault can have many, each on its own schedule. Its
 * `snapshots` and `olderSnapshots` are what a prune may delete (see SnapshotRecord). */
export interface BackupTargetConfig extends SnapshotRecord {
	id: string;
	providerId: string; // provider tile id (drives the icon/name), e.g. "backblaze"
	provider: "s3" | "webdav" | "dropbox" | "gdrive";
	/** The user's own name for it, shown in place of the provider's (issue #353). */
	name?: string;
	endpoint?: string;
	region?: string;
	bucket?: string;
	prefix?: string;
	serverUrl?: string;
	path?: string;
	frequency: BackupFrequency;
	/** Also back up after a save, whatever the frequency (see on-save.ts). */
	onSave?: boolean;
	keep: number;
	creds: TargetCreds; // VEK-wrapped secret fields, or a marker that the OS holds them
	/** The account a one-click sign-in was approved for, as its provider names it. */
	account?: string;
	/** Adopted from the pre-per-vault device-global list, so its snapshots keep the old shared
	 * folder layout (see targetPrefixFor). Cleared once the user picks a folder for this vault. */
	sharedFolder?: boolean;
	lastBackupAt?: number;
	lastVaultHash?: string;
	lastError?: string;
	/** Set when a due backup was not made because the vault could not be backed up whole, and
	 * why (see BackupBlocked). Nothing partial is ever uploaded instead, so the target stays due
	 * and this says what it is waiting for. Cleared by the next backup that is made. */
	waiting?: BackupBlocked;
	/** Consecutive failures, cleared by any success. Drives the retry backoff (see schedule.ts).
	 * Optional and absent until a target first fails, so an older stored list reads fine and an
	 * older build simply retries every tick the way it always did. */
	failures?: number;
	/** When the last failure happened. The backoff is measured from here rather than from
	 * `lastBackupAt`, which a failure deliberately does not advance and which a target that has
	 * never succeeded does not have at all. */
	failedAt?: number;
}

/**
 * A one-click sign-in waiting for the user to approve the account it names. Nothing is backed up
 * with it until then: a sign-in's code is bound to its state and PKCE challenge, both readable in
 * the consent URL, and never to who signed in. `targetId` is the target a Reconnect is for.
 */
export interface PendingSignIn {
	/** This sign-in, as against a newer one that may replace it: settling names it, so what is kept
	 * is what the user was shown. */
	id: string;
	provider: "dropbox" | "gdrive";
	account: string;
	targetId?: string;
}

/** `list` with an approved sign-in applied: target `id` gets the new credentials and account, or,
 * with no such target, is added for them. */
export function applySignIn(
	list: BackupTargetConfig[],
	id: string,
	signIn: { provider: PendingSignIn["provider"]; account: string; creds: TargetCreds },
): BackupTargetConfig[] {
	const { provider, account, creds } = signIn;
	if (list.some((t) => t.id === id)) {
		return list.map((t) =>
			t.id === id ? { ...clearBackoff(t), creds, account, lastError: undefined } : t,
		);
	}
	return [
		...list,
		{ id, providerId: provider, provider, frequency: "daily", keep: 30, creds, account },
	];
}

/** What one target's backup attempt produced: a vault hash on success, a message on failure. */
export interface BackupOutcome {
	/** The vault the run uploaded, or, alongside an error, the one it was trying to. */
	hash?: string;
	/** What the folder holds of this device's snapshots after a success (see SnapshotRecord). */
	record?: SnapshotRecord;
	error?: string;
	/** Not attempted: the vault cannot be backed up whole yet. Neither a success nor a failure. */
	blocked?: BackupBlocked;
}

/**
 * Fold outcomes into the stored targets, by id. The rule both callers need: success stamps
 * the time and hash and CLEARS the previous error, failure records the error and leaves the
 * last-good stamps alone, and a target with no outcome is untouched (the list can change
 * while uploads run). Kept in one place because two copies of it drift into two different
 * ideas of when a target is "up to date".
 *
 * A failure also advances the retry counter and a success clears it, which is what makes the
 * backoff work; both callers get that for free by folding through here. Note a *skipped* target
 * (locked vault, no resident VEK) produces no outcome at all, so it never counts as a failure.
 */
export function applyBackupOutcomes(
	targets: BackupTargetConfig[],
	outcomes: Map<string, BackupOutcome>,
	now: number,
): BackupTargetConfig[] {
	return targets.map((t) => {
		const r = outcomes.get(t.id);
		if (!r) return t;
		// Waiting is not failing: no backoff, and the last good backup still stands.
		if (r.blocked) return { ...t, waiting: r.blocked };
		// The app was left before the upload finished. Shown, so nobody assumes it landed, but not
		// counted as a failure: backoff exists to spare a provider that is refusing, and this one
		// was not, so the next open has to retry rather than wait out a delay it did not earn.
		if (r.error === TRANSFER_INTERRUPTED) {
			// Nothing was lost if this target already holds exactly that vault, as when a repeat of a
			// backup that had just finished was cut off. Saying "interrupted" then would be a false alarm.
			if (r.hash !== undefined && r.hash === t.lastVaultHash) return t;
			return { ...t, lastError: r.error };
		}
		return r.error !== undefined
			? { ...t, lastError: r.error, failedAt: now, failures: (t.failures ?? 0) + 1 }
			: {
					...t,
					...(r.record && {
						snapshots: r.record.snapshots,
						olderSnapshots: r.record.olderSnapshots,
						passwordOnly: r.record.passwordOnly,
					}),
					lastBackupAt: now,
					lastVaultHash: r.hash,
					lastError: undefined,
					waiting: undefined,
					failedAt: undefined,
					failures: undefined,
				};
	});
}

/**
 * Reset a target's failure state, so it is due at the next trigger rather than mid-backoff.
 *
 * Called whenever the user edits a target, because the edit is usually the fix: without this, a
 * corrected password would sit unused for as long as the accumulated backoff, and the fix would
 * look like it had not worked. Cheap to be wrong about, since the worst case is one extra attempt.
 */
export function clearBackoff(t: BackupTargetConfig): BackupTargetConfig {
	if (t.failedAt === undefined && t.failures === undefined) return t;
	return { ...t, failedAt: undefined, failures: undefined };
}

type S3Secrets = { accessKeyId: string; secretAccessKey: string };
type WebdavSecrets = { username: string; password: string };
/** Dropbox and Google Drive: an OAuth refresh token. */
type DropboxSecrets = { refreshToken: string };
export type BackupSecrets = S3Secrets | WebdavSecrets | DropboxSecrets;

type CredsBinding = Pick<BackupTargetConfig, "provider" | "endpoint" | "serverUrl">;

/** The one origin a target's credentials may be sent to: its S3 endpoint's or its WebDAV server's.
 * Null for Dropbox and Google Drive, which reach only their own fixed APIs, and for an address
 * that does not parse. */
export function credsOriginOf(t: CredsBinding): string | null {
	const raw = t.provider === "s3" ? t.endpoint : t.provider === "webdav" ? t.serverUrl : undefined;
	try {
		return raw ? new URL(raw).origin : null;
	} catch {
		return null;
	}
}

/** Whether what a target sends, its sign-in included, crosses the network unencrypted. */
export function sendsInTheClear(t: CredsBinding): boolean {
	return isPlainHttp(credsOriginOf(t) ?? "");
}

/**
 * What goes under the vault key for a target's credentials: the secrets, and the provider and
 * origin they are for.
 *
 * The target's address is stored in the clear beside its sealed credentials, so anything that can
 * write that storage could otherwise point the next backup, and the credentials, at its own
 * server. Sealed with them, the address cannot be changed without the vault key: `openSealedSecrets`
 * refuses credentials whose sealed address is not the target's.
 */
export function sealedSecrets(secrets: BackupSecrets, t: CredsBinding): string {
	return JSON.stringify({ provider: t.provider, origin: credsOriginOf(t), secrets });
}

/** `lastError` for credentials sealed for another address or provider than the target now names.
 * A code, like FOREIGN_CREDS_ERROR, so the panel can say it in the reader's language. */
export const MOVED_CREDS_ERROR = "backup/moved-creds";

/**
 * Open the plaintext of a target's vault-sealed credentials, refusing (MOVED_CREDS_ERROR) any
 * sealed for another address or provider. `legacy` marks credentials sealed before the address
 * went in with them, which no backup uses: only `bindOldFormCreds` takes them, once, under the
 * unlocked vault.
 */
export function openSealedSecrets(
	plaintext: string,
	t: CredsBinding,
): { secrets: BackupSecrets; legacy: boolean } {
	const sealed: unknown = JSON.parse(plaintext);
	if (typeof sealed !== "object" || sealed === null) throw new Error("Unreadable credentials");
	if (!("secrets" in sealed) || typeof sealed.secrets !== "object" || sealed.secrets === null) {
		return { secrets: sealed as BackupSecrets, legacy: true };
	}
	const { provider, origin } = sealed as { provider?: unknown; origin?: unknown };
	if (provider !== t.provider || origin !== credsOriginOf(t)) {
		throw new Error(MOVED_CREDS_ERROR);
	}
	return { secrets: sealed.secrets as BackupSecrets, legacy: false };
}

/** Credentials opened in their pre-address form, by target id: sealed again with the address
 * (`to`), or refused as a copy put back after that (no `to`). */
export type Resealed = Map<string, { from: WrappedCreds; to?: WrappedCreds }>;

/** Put re-sealed credentials in place of the ones they were opened from, and mark refused ones,
 * unless a target's credentials were changed since (an edit wins). */
export function applyResealed(
	targets: BackupTargetConfig[],
	resealed: Resealed,
): BackupTargetConfig[] {
	return targets.map((t) => {
		const r = resealed.get(t.id);
		const unchanged =
			r &&
			!credsAreOsHeld(t.creds) &&
			t.creds.iv === r.from.iv &&
			t.creds.ciphertext === r.from.ciphertext;
		if (!unchanged) return t;
		return r.to ? { ...t, creds: r.to } : { ...t, lastError: MOVED_CREDS_ERROR };
	});
}

/** Combine a target's non-secret config with unwrapped secrets into a ProviderConfig. */
export function toProviderConfig(cfg: BackupTargetConfig, secrets: BackupSecrets): ProviderConfig {
	if (cfg.provider === "s3") {
		const s = secrets as S3Secrets;
		return {
			kind: "s3",
			endpoint: cfg.endpoint ?? "",
			region: cfg.region ?? "",
			bucket: cfg.bucket ?? "",
			prefix: cfg.prefix,
			accessKeyId: s.accessKeyId,
			secretAccessKey: s.secretAccessKey,
		};
	}
	if (cfg.provider === "dropbox" || cfg.provider === "gdrive") {
		const s = secrets as DropboxSecrets;
		return { kind: cfg.provider, refreshToken: s.refreshToken, path: cfg.path };
	}
	const s = secrets as WebdavSecrets;
	return {
		kind: "webdav",
		serverUrl: cfg.serverUrl ?? "",
		username: s.username,
		password: s.password,
	};
}

/**
 * A config for a transport that authenticates itself (the desktop's, in Rust): an OAuth target's
 * tokens are left out, so the target neither mints its own nor adds a second Authorization.
 */
export function forAuthenticatingTransport(cfg: ProviderConfig): ProviderConfig {
	if (cfg.kind !== "dropbox" && cfg.kind !== "gdrive") return cfg;
	const { refreshToken: _r, accessToken: _a, ...rest } = cfg;
	return rest;
}

/**
 * The folder backups live under, else "bramble". This is the user's own folder field:
 * `prefix` on S3, `path` on WebDAV (where it used to be baked into the base URL, which
 * nested snapshots one level deeper than the user asked for). Dropbox and Google Drive are
 * excluded: their `path` is a container folder inside the app's own folder and keeps the
 * "bramble" subfolder.
 */
export function backupPrefix(cfg: BackupTargetConfig): string {
	const folder = cfg.provider === "webdav" ? cfg.path : cfg.prefix;
	return folder?.trim().replace(/^\/+|\/+$/g, "") || "bramble";
}

/** The folder a target's snapshots go to. Its record of what this device wrote is only for it. */
export function targetFolder(cfg: BackupTargetConfig): string {
	return JSON.stringify([
		cfg.provider,
		cfg.endpoint,
		cfg.bucket,
		cfg.serverUrl,
		backupPrefix(cfg),
		cfg.sharedFolder === true,
	]);
}

/**
 * Where a SHARED target's snapshots live under its base prefix. The default (first) vault keeps
 * the un-suffixed base so existing backups keep going; every other vault gets a SIBLING
 * `<base>-<id>` namespace — a sibling, not a `<base>/<id>` subfolder, so the base's prefix listing
 * (`<base>/`) can't sweep up other vaults' files during keep-N retention. Only reached for targets
 * carried over from the device-global list; see targetPrefixFor.
 */
export function vaultBackupPrefix(base: string, vaultId: string, isDefault: boolean): string {
	return isDefault ? base : `${base}-${vaultId}`;
}

/**
 * The object-key prefix one vault's snapshots use for a target. Targets are per-vault now, so a
 * vault's own target uses exactly the folder the user typed. A target inherited from the old
 * device-global list (`sharedFolder`) instead keeps the derived per-vault layout it has been
 * writing to, so an upgrade never strands or collides with existing snapshots. Used by both the
 * manual "Back up now" and the scheduled run, so their files land in the same place.
 */
export function targetPrefixFor(
	cfg: BackupTargetConfig,
	vaultId: string,
	isDefault: boolean,
): string {
	const base = backupPrefix(cfg);
	return cfg.sharedFolder ? vaultBackupPrefix(base, vaultId, isDefault) : base;
}

/**
 * The vault id to stamp into this target's object keys, or undefined to leave them untagged.
 *
 * Untagged is right for a target carried over from the device-global list: its folder is already
 * exclusive to one vault (`<base>` for the default vault, `<base>-<id>` for the rest), and its
 * existing snapshots have no tag, so tagging new ones would leave the old ones unprunable. Every
 * other target shares its folder with whatever else the user pointed there, including another
 * vault, so its keys carry the marker that keeps retention from crossing vaults.
 */
export function keyVaultIdFor(cfg: BackupTargetConfig, vaultId: string): string | undefined {
	return cfg.sharedFolder ? undefined : vaultId;
}

/**
 * `lastError` for a credential this vault cannot open, rather than the crypto error itself.
 *
 * A target carried over from the device-global era is in every vault's list, but its secret was
 * sealed under whichever vault entered it, so only that one can unwrap it. The same goes for a key
 * change that couldn't seal it again (rekeyed-creds.ts). Stored as a code and not a sentence: lastError is persisted, and a translated string would freeze the language it
 * was written in. The panel renders it (see BackupSection).
 */
export const FOREIGN_CREDS_ERROR = "backup/foreign-creds";

/** The metadata slice the target migration needs; the storage adapter satisfies it. */
export interface BackupMetaStore {
	getMeta<T>(key: string): Promise<T | undefined>;
	setMeta<T>(key: string, value: T): Promise<void>;
	removeMeta(key: string): Promise<void>;
}

/**
 * One-shot: hand the pre-per-vault device-global target list to every registered vault, then drop
 * the global keys. Every vault adopts the list (rather than only the default one) so no vault
 * silently stops being backed up by the upgrade; each copy is marked `sharedFolder` so its
 * snapshots stay in the folder that vault already uses. From here the lists are independent:
 * editing or removing a target in one vault leaves the others alone (issue #49).
 *
 * Idempotent and crash-safe: the per-vault writes land BEFORE the global keys are removed, so an
 * interrupted run simply repeats, and a vault that already has a list is never overwritten.
 */
export async function migrateBackupTargetsToVaults(
	store: BackupMetaStore,
	vaultIds: string[],
	newId: () => string,
): Promise<void> {
	if (vaultIds.length === 0) return; // registry not ready: nothing to migrate onto yet
	const shared = await store.getMeta<BackupTargetConfig[]>(BACKUP_TARGETS_KEY);
	// The even older single-target shape, if it never reached the array form.
	const legacy = shared
		? undefined
		: await store.getMeta<Omit<BackupTargetConfig, "id">>(BACKUP_CONFIG_KEY);
	if (!shared && !legacy) return;
	const list = (shared ?? [{ ...(legacy as Omit<BackupTargetConfig, "id">), id: newId() }]).map(
		(t) => ({ ...t, sharedFolder: true }),
	);
	for (const id of vaultIds) {
		const key = backupTargetsKeyFor(id);
		if ((await store.getMeta<BackupTargetConfig[]>(key)) !== undefined) continue;
		await store.setMeta(key, list);
	}
	await store.removeMeta(BACKUP_TARGETS_KEY);
	await store.removeMeta(BACKUP_CONFIG_KEY);
}

/**
 * Accept a full bucket URL pasted into the endpoint or bucket field and split it:
 * host -> endpoint, first path segment -> bucket, the rest -> prefix. A plain
 * bucket name plus a separate endpoint passes through unchanged.
 */
export function normalizeS3(input: { endpoint: string; bucket: string; prefix?: string }): {
	endpoint: string;
	bucket: string;
	prefix?: string;
} {
	const endpoint = input.endpoint.trim();
	const bucket = input.bucket.trim();
	const prefix = (input.prefix ?? "").trim().replace(/^\/+|\/+$/g, "");
	// A URL pasted into either field is authoritative; otherwise read the endpoint.
	const src = /^https?:\/\//i.test(bucket) ? bucket : endpoint;
	try {
		const u = new URL(src);
		const origin = `${u.protocol}//${u.host}`;
		const segs = u.pathname.split("/").filter(Boolean);
		if (segs.length === 0) return { endpoint: origin, bucket, prefix: prefix || undefined };
		const first = segs[0] ?? "";
		const merged = [segs.slice(1).join("/"), prefix].filter(Boolean).join("/");
		return { endpoint: origin, bucket: first, prefix: merged || undefined };
	} catch {
		return { endpoint, bucket, prefix: prefix || undefined };
	}
}

/** Where a vault's attachment list is cached between runs (see AttachmentListCache). */
function attachmentListKeyFor(vaultId: string): string {
	return `backup.attachments:${vaultId}`;
}

/**
 * The key that tags cached attachment lists, or null where there is none. Kept somewhere a process
 * that can only write the app's own storage cannot read: the OS credential store on the desktop,
 * session memory elsewhere.
 */
export type ListTagKey = () => Promise<CryptoKey | null>;

/** A ListTagKey kept in `store`: made on first use, then read back. A store that fails gives no
 * key, and is asked again next time. */
export function storedTagKey(store: {
	get(): Promise<string | null | undefined>;
	set(value: string): Promise<void>;
}): ListTagKey {
	let pending: Promise<CryptoKey | null> | undefined;
	return () => {
		if (!pending) {
			const loading = (async () => {
				try {
					let raw = await store.get();
					if (!raw) {
						raw = bytesToBase64(globalThis.crypto.getRandomValues(new Uint8Array(32)));
						await store.set(raw);
					}
					return await globalThis.crypto.subtle.importKey(
						"raw",
						new Uint8Array(base64ToBytes(raw)),
						{ name: "HMAC", hash: "SHA-256" },
						false,
						["sign", "verify"],
					);
				} catch {
					return null;
				}
			})();
			pending = loading;
			void loading.then((k) => {
				if (!k && pending === loading) pending = undefined;
			});
		}
		return pending;
	};
}

/** What a list's tag covers: the vault, the exact bytes it was read from, what it names, and
 * whether that vault's backups need a second factor. */
function listTagged(vaultId: string, list: ReadList): Uint8Array<ArrayBuffer> {
	return new TextEncoder().encode(
		JSON.stringify([
			"bramble.attachment-list",
			vaultId,
			list.vaultHash,
			list.hashes,
			...(list.twoFactor === undefined ? [] : [list.twoFactor]),
		]),
	);
}

/**
 * An AttachmentListCache in the platform's meta storage, scoped to one vault, and tagged.
 *
 * The meta storage is a plain file anything running as the user can rewrite, and a locked vault's
 * backup takes from this list what it carries: an empty list in its place would send up the vault
 * without its attachments, stamped a success, and keep-N would retire the complete snapshots. So a
 * list counts only with the tag this app gave it. Without a key nothing is cached, and a locked
 * vault waits until it is unlocked, as it would with no list at all.
 */
export function metaListCache(
	meta: {
		getMeta<T>(key: string): Promise<T | null | undefined>;
		setMeta(key: string, value: unknown): Promise<void>;
	},
	vaultId: string,
	tagKey: ListTagKey,
): AttachmentListCache {
	const key = attachmentListKeyFor(vaultId);
	return {
		get: async () => {
			const k = await tagKey();
			if (!k) return null;
			const stored = await meta.getMeta<Partial<Record<keyof ReadList | "tag", unknown>>>(key);
			if (
				!stored ||
				typeof stored.vaultHash !== "string" ||
				!Array.isArray(stored.hashes) ||
				!stored.hashes.every((h) => typeof h === "string") ||
				(stored.twoFactor !== undefined && typeof stored.twoFactor !== "boolean") ||
				typeof stored.tag !== "string"
			) {
				return null;
			}
			const list: ReadList = {
				vaultHash: stored.vaultHash,
				hashes: stored.hashes as string[],
				...(stored.twoFactor === undefined ? {} : { twoFactor: stored.twoFactor }),
			};
			let tag: Uint8Array<ArrayBuffer>;
			try {
				tag = new Uint8Array(base64ToBytes(stored.tag));
			} catch {
				return null;
			}
			const ok = await globalThis.crypto.subtle.verify("HMAC", k, tag, listTagged(vaultId, list));
			return ok ? list : null;
		},
		set: async (list) => {
			const k = await tagKey();
			if (!k) return;
			const tag = await globalThis.crypto.subtle.sign("HMAC", k, listTagged(vaultId, list));
			await meta.setMeta(key, { ...list, tag: bytesToBase64(new Uint8Array(tag)) });
		},
	};
}
