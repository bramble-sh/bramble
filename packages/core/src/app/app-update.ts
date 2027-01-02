// Telling a mobile install that a newer version exists. See docs/mobile-update-notice.md.
//
// The desktop updates itself (shell.updates); the apps cannot, so they only point at where the
// update is: the App Store listing on iOS, the signed APK on GitHub on Android.

import type { Target } from "../flags";
import { REPO_URL } from "./repo";

const HOUR_MS = 3_600_000;

/** At most one answered check a day, however often the app is opened. */
export const UPDATE_CHECK_INTERVAL_MS = 24 * HOUR_MS;

/** After a failed check, so being offline does not cost a request on every visit. */
export const UPDATE_RETRY_MS = HOUR_MS;

/** A slow network must not leave a request hanging for the life of the session. */
const FETCH_TIMEOUT_MS = 10_000;

/**
 * Per target. Presence here IS the capability, as with STORE_REVIEW_URL. Android's is a committed
 * file read from GitHub, so every install gets the same one (updates/README.md). iOS's reports what
 * the App Store has live, which needs a server to ask Apple.
 */
export const UPDATE_MANIFEST_URL: Partial<Record<Target, string>> = {
	ios: "https://bramble.sh/ios/latest.json",
	android: `${REPO_URL.replace("https://github.com/", "https://raw.githubusercontent.com/")}/main/updates/android/latest.json`,
};

/** Opens the App Store app rather than a web page. */
export const APP_STORE_URL = "https://apps.apple.com/app/id6783071787";

/** Only an APK from our own releases is ever offered, whatever the manifest says. */
const APK_PREFIX = `${REPO_URL}/releases/download/`;

/** What follows it: one tag and one file, no query, fragment or escaped character. */
const APK_PATH = /^[\w.-]+\/[\w.-]+\.apk$/;

/** The address as the browser will read it, `..` resolved, or null if that isn't one of our APKs. */
function releaseApk(raw: string): string | null {
	try {
		const { href } = new URL(raw);
		return href.startsWith(APK_PREFIX) && APK_PATH.test(href.slice(APK_PREFIX.length))
			? href
			: null;
	} catch {
		return null;
	}
}

export interface AvailableUpdate {
	version: string;
	/** Where "Update now" goes. */
	url: string;
}

export interface AppUpdateState {
	/** Last successful check. */
	checkedAt?: number;
	/** What that check found, kept so the card survives a restart without a second request. */
	latest?: AvailableUpdate;
	/** The version the card was closed for. A newer one shows it again. */
	dismissed?: string;
}

const VERSION = /^\d+(\.\d+){0,2}$/;

/** "1.24.0 (1234)" -> "1.24.0". Null for the dev placeholder, which would always look outdated. */
export function installedVersion(shellVersion: string): string | null {
	const v = shellVersion.match(/^\d+(\.\d+){0,2}/)?.[0];
	return v && !/^0(\.0)*$/.test(v) ? v : null;
}

/** Numeric, segment by segment; a missing segment is 0. */
export function isNewer(candidate: string, current: string): boolean {
	const a = candidate.split(".").map(Number);
	const b = current.split(".").map(Number);
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const d = (a[i] ?? 0) - (b[i] ?? 0);
		if (d !== 0) return d > 0;
	}
	return false;
}

/** A time in the future (the clock was wrong) has passed, or it would never check again. */
function passed(since: number | undefined, interval: number, now: number): boolean {
	return since === undefined || since > now || now - since >= interval;
}

/** `failedAt` is this session's last failed check. Shared with the desktop's updates-prompt.ts. */
export function isCheckDue(
	{ checkedAt }: Pick<AppUpdateState, "checkedAt">,
	now: number,
	failedAt?: number,
): boolean {
	return passed(checkedAt, UPDATE_CHECK_INTERVAL_MS, now) && passed(failedAt, UPDATE_RETRY_MS, now);
}

/** Field by field, like normalizeReviewNudgeState: stored values may come from another build. */
export function normalizeAppUpdateState(raw: unknown): AppUpdateState {
	if (!raw || typeof raw !== "object") return {};
	const r = raw as Record<string, unknown>;
	const latest = r.latest as Record<string, unknown> | undefined;
	const url =
		latest?.url === APP_STORE_URL
			? APP_STORE_URL
			: typeof latest?.url === "string" && releaseApk(latest.url);
	return {
		checkedAt: typeof r.checkedAt === "number" ? r.checkedAt : undefined,
		latest:
			latest && typeof latest.version === "string" && url
				? { version: latest.version, url }
				: undefined,
		dismissed: typeof r.dismissed === "string" ? r.dismissed : undefined,
	};
}

/** The update to offer, or null. */
export function pendingUpdate(state: AppUpdateState, current: string): AvailableUpdate | null {
	const latest = state.latest;
	if (!latest || latest.version === state.dismissed) return null;
	return isNewer(latest.version, current) ? latest : null;
}

/** Read a manifest from the endpoint. Throws on anything unusable, so the caller retries later. */
export function parseManifest(target: Target, raw: unknown): AvailableUpdate {
	const m = (raw ?? {}) as Record<string, unknown>;
	if (typeof m.version !== "string" || !VERSION.test(m.version))
		throw new Error("manifest: bad version");
	if (target === "ios") return { version: m.version, url: APP_STORE_URL };
	const url = typeof m.url === "string" && releaseApk(m.url);
	if (!url) throw new Error("manifest: bad url");
	return { version: m.version, url };
}

/** One plain GET, no cookies, nothing about the vault or the device. */
export async function fetchLatest(target: Target): Promise<AvailableUpdate> {
	const url = UPDATE_MANIFEST_URL[target];
	if (!url) throw new Error(`no update manifest for ${target}`);
	// A timer rather than AbortSignal.timeout, which iOS 15 WebViews lack.
	const abort = new AbortController();
	const timer = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS);
	try {
		const res = await fetch(url, { credentials: "omit", cache: "no-store", signal: abort.signal });
		if (!res.ok) throw new Error(`manifest: ${res.status}`);
		return parseManifest(target, await res.json());
	} finally {
		clearTimeout(timer);
	}
}
