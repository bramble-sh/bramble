import { describe, expect, it, vi } from "vitest";

const { calls, stub } = vi.hoisted(() => {
	const calls: unknown[][] = [];
	const stub = {
		unlock_with_vek: (vek: string) => calls.push(["load", vek]),
		export_vek: () => "vek:out",
		two_factor_unlock: (password: string, ...rest: string[]) => {
			calls.push(["unlock", password, ...rest]);
			return password === "pw";
		},
		two_factor_password_matches: (...args: string[]) => {
			calls.push(["matches", ...args]);
			return undefined;
		},
		two_factor_rekey: (password: string, payloads: string[]) => {
			calls.push(["rekey", password, ...payloads]);
			return payloads.map((p) => (p === "bad" ? null : `new:${p}`));
		},
		two_factor_make: (password: string, factors: { factor: number }[]) => {
			calls.push(["make", password, factors]);
			return factors.map((f) => `made:${f.factor}`);
		},
		open_portable_vault: (...args: unknown[]) => {
			calls.push(["open", ...args]);
			return "[]";
		},
	};
	return { calls, stub };
});

vi.mock("./wasm-loader", () => ({ loadWasm: async () => stub }));

import { handleHostMessage } from "./offscreen-core";

describe("offscreen two-factor slots", () => {
	it("hands the recovered key to the background, and nothing for wrong halves", async () => {
		const slot = { payloadB64: "P", secretB64: "S" };
		expect(
			await handleHostMessage("CRYPTO_UNWRAP_TWO_FACTOR_SLOT", { password: "pw", ...slot }),
		).toEqual({ ok: true, data: { ok: true, vekB64: "vek:out" } });
		expect(
			await handleHostMessage("CRYPTO_UNWRAP_TWO_FACTOR_SLOT", { password: "no", ...slot }),
		).toEqual({ ok: true, data: { ok: false } });
	});

	it("loads the vault's key before the calls that need it", async () => {
		calls.length = 0;
		expect(
			await handleHostMessage("CRYPTO_VERIFY_TWO_FACTOR_PASSWORD", {
				password: "pw",
				payloadB64: "P",
				vekB64: "v1",
			}),
		).toEqual({ ok: true, data: null });
		expect(
			await handleHostMessage("CRYPTO_REWRAP_TWO_FACTOR_SLOTS", {
				password: "pw",
				payloadsB64: ["P", "bad"],
				vekB64: "v2",
			}),
		).toEqual({ ok: true, data: ["new:P", null] });
		const factors = [{ factor: 3, paramsB64: "I", secretB64: "S" }];
		expect(
			await handleHostMessage("CRYPTO_MAKE_TWO_FACTOR_SLOTS", {
				password: "pw",
				factors,
				vekB64: "v3",
			}),
		).toEqual({ ok: true, data: ["made:3"] });
		expect(calls).toEqual([
			["load", "v1"],
			["matches", "pw", "P"],
			["load", "v2"],
			["rekey", "pw", "P", "bad"],
			["load", "v3"],
			["make", "pw", factors],
		]);
	});

	it("passes a backup's second factor on to the core", async () => {
		calls.length = 0;
		const blank = { slotId: "", salt: "", verifier: "", wrapIv: "", wrappedVek: "" };
		const file = {
			...blank,
			entriesIv: "iv",
			entriesCiphertext: "ct",
			twoFactor: { payload: "P", secret: "S" },
		};
		await handleHostMessage("CRYPTO_OPEN_PORTABLE_VAULT", {
			password: "pw",
			file,
			magicVersion: [1],
		});
		expect(calls[0]?.[2]).toEqual(file);
	});
});
