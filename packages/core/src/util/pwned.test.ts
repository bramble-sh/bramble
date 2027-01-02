import { afterEach, describe, expect, it, vi } from "vitest";
import { BREACH_RECHECK_MS, checkPasswordBreach, isBreachCheckDue } from "./pwned";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("checkPasswordBreach", () => {
	it("gives up on a request that never answers, rather than holding the save", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const fetch = vi.fn(
			(_url: string, init?: { signal?: AbortSignal }) =>
				new Promise((_resolve, reject) =>
					init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
				),
		);
		vi.stubGlobal("fetch", fetch);
		const result = checkPasswordBreach("hunter2");
		let settled = false;
		void result.then(() => {
			settled = true;
		});
		// The request starts after the hash, so wait for it before moving the clock.
		await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
		await vi.advanceTimersByTimeAsync(10_000);
		expect(settled).toBe(true);
		await expect(result).resolves.toBeUndefined();
	});

	it("reports a leaked password from the range response", async () => {
		// SHA-1("password") = 5BAA6 1E4C9B93F3F0682250B6CF8331B7EE68FD8
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("1E4C9B93F3F0682250B6CF8331B7EE68FD8:3861493\r\n")),
		);
		await expect(checkPasswordBreach("password")).resolves.toMatchObject({ leaked: true });
	});

	// An error page holds no hash, so it read as "not breached" and held that for a week.
	it("treats a refused request as a failed check, not a clean one", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("Too many requests", { status: 429 })),
		);
		await expect(checkPasswordBreach("password")).resolves.toBeUndefined();
	});

	describe("an answer that says yes but isn't a list of hashes", () => {
		const answer = (body: string) =>
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => new Response(body)),
			);
		const OTHER = "0018A45C4D1DEF81644B54AB7F969B88D65:10";

		it.each([
			["nothing", ""],
			["blank lines", "\r\n\r\n"],
			["a sign-in page", "<!doctype html><title>Sign in to Wi-Fi</title>"],
			["an error in JSON", '{"statusCode":500,"message":"try later"}'],
			["a list with something else in it", `${OTHER}\r\n<html>`],
			["a line cut short", `${OTHER}\r\n1E4C9B93F3F0682250B6CF83`],
		])("counts %s as not checked", async (_what, body) => {
			answer(body);
			await expect(checkPasswordBreach("password")).resolves.toBeUndefined();
		});

		it("believes a list, with or without a line break at its end", async () => {
			answer(OTHER);
			await expect(checkPasswordBreach("password")).resolves.toMatchObject({ leaked: false });
			answer(`${OTHER}\r\n`);
			await expect(checkPasswordBreach("password")).resolves.toMatchObject({ leaked: false });
		});

		it("doesn't take a padding line, which counts zero, for a breach", async () => {
			answer(`${OTHER}\r\n1E4C9B93F3F0682250B6CF8331B7EE68FD8:0`);
			await expect(checkPasswordBreach("password")).resolves.toMatchObject({ leaked: false });
		});
	});
});

describe("isBreachCheckDue", () => {
	const now = 10 * BREACH_RECHECK_MS;

	it("is due when never checked", () => {
		expect(isBreachCheckDue(undefined, now)).toBe(true);
	});

	it("holds a result for a week, then is due", () => {
		expect(isBreachCheckDue({ checkedAt: now - BREACH_RECHECK_MS }, now)).toBe(false);
		expect(isBreachCheckDue({ checkedAt: now - BREACH_RECHECK_MS - 1 }, now)).toBe(true);
	});

	// A result stamped by a clock that ran ahead would otherwise wait until the clock caught up.
	it("is due when the result is stamped in the future", () => {
		expect(isBreachCheckDue({ checkedAt: now + 1 }, now)).toBe(true);
	});
});
