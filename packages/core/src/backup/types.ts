// Types for the cloud backup storage layer. A BackupTarget is the minimal
// object-store surface the orchestrator needs; S3 and WebDAV both implement it.
// See docs/cloud-storage-backups.md.

import type { HttpRequest, HttpResponse, HttpTransport } from "../adapters/http";

export interface BackupObject {
	key: string;
	size: number;
	lastModified?: string;
}

/** A backup's bytes, read on demand: providers upload it in parts, never whole in memory. */
export interface BackupUpload {
	size: number;
	read(offset: number, length: number): Promise<Uint8Array>;
}

export interface BackupTarget {
	/** Write a snapshot, so that it appears under `key` whole or not at all. */
	put(key: string, body: BackupUpload, contentType?: string): Promise<void>;
	get(key: string): Promise<Uint8Array>;
	list(prefix: string): Promise<BackupObject[]>;
	remove(key: string): Promise<void>;
	/** Abandon uploads in parts that a run started and never finished, older than the stale
	 * window and scoped by `own`. Absent where an unfinished upload holds nothing. */
	sweepIncomplete?(prefix: string, now: Date, own: (key: string) => boolean): Promise<void>;
}

/** Parts of this size or above go up in pieces; anything smaller goes up in one request. Under
 * every provider's single-request limit, and small enough that a part is never a memory risk. */
export const PART_SIZE = 16 * 1024 * 1024;

/** A folder listing pages through at most this many pages: far past any keep-last-N folder, and
 * a server that never says the last page can't keep a backup listing forever. */
export const MAX_LIST_PAGES = 100;

/** Read a whole upload, for one that fits in a single request. */
export async function readAll(body: BackupUpload): Promise<Uint8Array> {
	return body.read(0, body.size);
}

export type BackupHttpRequest = HttpRequest;
export type BackupHttpResponse = HttpResponse;

/**
 * How a provider's requests actually reach the network, and who authenticates them.
 *
 * The platform's `HttpTransport` under a name that says what it carries, plus one rule the
 * generic one does not have: a backup transport OWNS the credentials. A provider builds an
 * unauthenticated request and the transport adds the auth.
 *
 * That is what lets the desktop pass its own, which hands the request to Rust: its webview
 * cannot reach a provider at all (no S3 endpoint or WebDAV server grants CORS to
 * `tauri://localhost`) and its credentials live in the OS credential store, so the only place
 * that CAN authenticate a request is the Rust side. Signing in JS and sending over a native
 * transport is the other valid split, for a platform that cannot reach a provider but has no
 * credential store to keep its secrets out of the webview either.
 */
export type BackupTransport = HttpTransport;

/**
 * A configured server address as requests go out under it: its origin and path, as WHATWG reads
 * them, which is how the credentials were bound to it (credsOriginOf). Handed on as typed, a `\`
 * or a user part can make another parser see another host: Foundation, on iOS, reads
 * `https://a.example\@b.example` as b.example.
 */
export function requestBase(address: string): string {
	const url = new URL(address);
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** Headers with `Authorization: Bearer`, unless there is no token (the transport adds its own). */
export function withBearer(
	headers: Record<string, string> | undefined,
	token: string | null,
): Record<string, string> {
	return token ? { ...headers, Authorization: `Bearer ${token}` } : { ...headers };
}

/** Decode a response body as text (XML listings, error documents). */
export function responseText(res: BackupHttpResponse): string {
	return new TextDecoder().decode(res.body);
}

export interface S3Config {
	kind: "s3";
	endpoint: string; // e.g. https://s3.us-west-002.backblazeb2.com
	region: string;
	bucket: string;
	prefix?: string;
	accessKeyId: string;
	secretAccessKey: string;
}

export interface WebdavConfig {
	kind: "webdav";
	serverUrl: string; // e.g. https://host/remote.php/dav/files/me/
	// No folder field: the user's folder is the object-key prefix (see backupPrefix),
	// so it arrives in the keys rather than being baked into the base URL.
	username: string;
	password: string;
}

export interface DropboxConfig {
	kind: "dropbox";
	/** Long-lived; mints access tokens on demand. Absent: the transport authenticates (desktop). */
	refreshToken?: string;
	accessToken?: string; // optional warm token, else minted lazily from the refresh token
	path?: string; // optional subfolder within the connected app folder
}

export interface GdriveConfig {
	kind: "gdrive";
	/** Long-lived; mints access tokens on demand. Absent: the transport authenticates (desktop). */
	refreshToken?: string;
	accessToken?: string; // optional warm token, else minted lazily from the refresh token
	path?: string; // optional subfolder within the Bramble folder in My Drive
}

export type ProviderConfig = S3Config | WebdavConfig | DropboxConfig | GdriveConfig;
