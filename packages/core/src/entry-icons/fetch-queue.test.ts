import { afterEach, describe, expect, it, vi } from "vitest";
import type { FetchedIcon } from "./fetch";
import {
	clearIconFetches,
	dropIconFetches,
	type IconResult,
	iconFetchSite,
	onIconQueue,
	PREF_ICON_FETCH,
	queuedIconFetches,
	queueIconFetch,
	runIconFetches,
	savedWantsIcon,
} from "./fetch-queue";

const ICON: FetchedIcon = { type: "image/png", data: "iVBORw0KGgo=" };
const login = (url: string, icon?: unknown) => ({
	type: "login",
	urls: [url],
	...(icon ? { icon } : {}),
});

/** A device's meta store, with fetching on unless said otherwise. */
function meta(on = true) {
	const data = new Map<string, unknown>(on ? [[PREF_ICON_FETCH, true]] : []);
	return {
		data,
		getMeta: async <T>(key: string) => data.get(key) as T | undefined,
		setMeta: async <T>(key: string, value: T) => void data.set(key, value),
	};
}

afterEach(() => vi.useRealTimers());

describe("which saves want an icon", () => {
	it("a login for a public site the pack doesn't cover", () => {
		expect(iconFetchSite(login("https://tiny-shop.example/login"))).toBe("tiny-shop.example");
		expect(iconFetchSite(login("https://github.com/login"))).toBeNull();
		expect(iconFetchSite(login("https://192.168.1.1/"))).toBeNull();
		expect(iconFetchSite({ type: "note" })).toBeNull();
		expect(
			iconFetchSite(
				login("https://tiny-shop.example", { source: "user", type: "image/png", data: "AAAA" }),
			),
		).toBeNull();
		expect(
			iconFetchSite(login("https://tiny-shop.example", { source: "builtin", key: "github.com" })),
		).toBeNull();
	});

	it("when it's new, has no icon, or now names another site", () => {
		const fetched = { source: "fetched", ...ICON };
		const shop = login("https://tiny-shop.example");
		expect(savedWantsIcon(shop)).toBe(true);
		expect(savedWantsIcon(shop, shop)).toBe(true);
		expect(savedWantsIcon(login("https://tiny-shop.example", fetched), shop)).toBe(false);
		expect(
			savedWantsIcon(
				login("https://other-shop.example", fetched),
				login("https://tiny-shop.example"),
			),
		).toBe(true);
	});
});

describe("the list", () => {
	it("holds ids only while fetching is on, each once", async () => {
		const off = meta(false);
		expect(await queueIconFetch(off, ["a"])).toBe(0);
		expect(await queuedIconFetches(off)).toEqual([]);

		const m = meta();
		expect(await queueIconFetch(m, ["a", "b", "a"])).toBe(2);
		expect(await queueIconFetch(m, ["b", "c"])).toBe(1);
		expect(await queuedIconFetches(m)).toEqual(["a", "b", "c"]);
		await dropIconFetches(m, ["b"]);
		expect(await queuedIconFetches(m)).toEqual(["a", "c"]);
		await clearIconFetches(m);
		expect(await queuedIconFetches(m)).toEqual([]);
	});

	it("forgets an id after 30 days, and tells this page when it grows", async () => {
		vi.useFakeTimers({ now: 0 });
		const m = meta();
		const heard = vi.fn();
		const stop = onIconQueue(heard);
		await queueIconFetch(m, ["old"]);
		vi.setSystemTime(31 * 24 * 60 * 60 * 1000);
		await queueIconFetch(m, ["new"]);
		stop();
		expect(await queuedIconFetches(m)).toEqual(["new"]);
		expect(heard).toHaveBeenCalledTimes(2);
	});

	it("ignores whatever else is stored under its key", async () => {
		const m = meta();
		m.data.set("iconFetch.queue", [{ id: 1 }, "x", null, { id: "ok", at: Date.now() }]);
		expect(await queuedIconFetches(m)).toEqual(["ok"]);
	});
});

describe("runIconFetches", () => {
	function vault(entries: (ReturnType<typeof login> & { id: string })[]) {
		const saved: IconResult[][] = [];
		const fetch = vi.fn(async (site: string) => (site === "dead.example" ? null : ICON));
		return {
			saved,
			fetch,
			deps: {
				entries: () => entries,
				fetch,
				save: async (results: IconResult[]) => void saved.push(results),
			},
		};
	}

	it("fetches each site once and takes what it saved off the list", async () => {
		const m = meta();
		const v = vault([
			{ id: "a", ...login("https://tiny-shop.example/a") },
			{ id: "b", ...login("https://tiny-shop.example/b") },
			{ id: "c", ...login("https://dead.example") },
		]);
		await queueIconFetch(m, ["a", "b", "c", "elsewhere"]);
		await runIconFetches(m, { cancelled: false }, v.deps);
		expect(v.fetch.mock.calls).toEqual([["tiny-shop.example"], ["dead.example"]]);
		expect(v.saved.flat()).toEqual([
			{ id: "a", site: "tiny-shop.example", icon: ICON },
			{ id: "b", site: "tiny-shop.example", icon: ICON },
			{ id: "c", site: "dead.example", icon: null },
		]);
		// Another vault's entry waits for that vault.
		expect(await queuedIconFetches(m)).toEqual(["elsewhere"]);
	});

	it("drops an entry that no longer wants one, without fetching", async () => {
		const m = meta();
		const v = vault([{ id: "a", ...login("https://github.com") }]);
		await queueIconFetch(m, ["a"]);
		await runIconFetches(m, { cancelled: false }, v.deps);
		expect(v.fetch).not.toHaveBeenCalled();
		expect(await queuedIconFetches(m)).toEqual([]);
	});

	it("saves ten at a time", async () => {
		const m = meta();
		const entries = Array.from({ length: 23 }, (_, i) => ({
			id: `e${i}`,
			...login(`https://shop${i}.example`),
		}));
		const v = vault(entries);
		await queueIconFetch(
			m,
			entries.map((e) => e.id),
		);
		await runIconFetches(m, { cancelled: false }, v.deps);
		expect(v.saved.map((batch) => batch.length)).toEqual([10, 10, 3]);
	});

	it("stops when cancelled, leaving the rest for next time", async () => {
		const m = meta();
		const run = { cancelled: false };
		const v = vault([
			{ id: "a", ...login("https://one.example") },
			{ id: "b", ...login("https://two.example") },
		]);
		v.fetch.mockImplementationOnce(async () => {
			run.cancelled = true;
			return ICON;
		});
		await queueIconFetch(m, ["a", "b"]);
		await runIconFetches(m, run, v.deps);
		expect(v.saved).toEqual([]);
		expect(await queuedIconFetches(m)).toEqual(["a", "b"]);
	});
});
