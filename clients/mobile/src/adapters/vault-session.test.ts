import { beforeEach, describe, expect, it, vi } from "vitest";

const { core, open } = vi.hoisted(() => {
	const open = new Set<string>();
	return {
		open,
		core: {
			lock: vi.fn(async () => open.clear()),
			close_vault: vi.fn(async (id?: string) => void (id && open.delete(id))),
			open_vaults: async () => [...open],
		},
	};
});

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => true } }));
vi.mock("../native-crypto", () => ({ loadNativeCrypto: async () => core }));
vi.mock("../wasm-loader", () => ({ loadWasm: async () => core }));

const {
	closed,
	dropJoiningKey,
	lockForLifecycle,
	onExternalLock,
	onVaultClosed,
	onVaultStateChange,
} = await import("./vault-session");

beforeEach(() => {
	open.clear();
	open.add("v1").add("v2");
	vi.clearAllMocks();
});

// Autofill tells the two apart: an auto-lock leaves its own timer running, any other lock ends it.
describe("lock cause", () => {
	it("reports an auto-lock as auto and every other lock as user", async () => {
		const seen: unknown[] = [];
		const stop = onVaultStateChange((locked, cause) => seen.push([locked, cause]));
		await lockForLifecycle("away");
		closed();
		stop();
		expect(core.lock).toHaveBeenCalledTimes(1);
		expect(seen).toEqual([
			[true, "auto"],
			[true, "user"],
		]);
	});

	// The app's own unlock screen tells them apart: leaving the app returns to the screen it left.
	it("hands the UI the cause of an auto-lock", async () => {
		const seen: unknown[] = [];
		const stop = onExternalLock((cause) => seen.push(cause));
		await lockForLifecycle("away");
		await lockForLifecycle("idle");
		stop();
		expect(seen).toEqual(["away", "idle"]);
	});
});

it("lets go of a joining device's key without a word, as no vault closed", async () => {
	const seen: unknown[] = [];
	const stops = [
		onVaultStateChange((locked) => seen.push(locked)),
		onVaultClosed((id) => seen.push(id)),
		onExternalLock(() => seen.push("window")),
	];
	await dropJoiningKey();
	for (const stop of stops) stop();
	expect(core.close_vault).toHaveBeenCalledExactlyOnceWith();
	expect(seen).toEqual([]);
	expect(open.size).toBe(2);
});

describe("one vault's auto-lock", () => {
	it("closes that vault and says so, and says the app is locked once the last one goes", async () => {
		const seen: string[] = [];
		const stops = [
			onVaultStateChange((locked, cause) => seen.push(`${locked ? "locked" : "open"} ${cause}`)),
			onVaultClosed((id) => seen.push(`closed ${id}`)),
			onExternalLock(() => seen.push("v1's window"), "v1"),
			onExternalLock(() => seen.push("v2's window"), "v2"),
		];
		await lockForLifecycle("idle", "v2");
		expect(seen).toEqual(["closed v2", "v2's window"]);
		await lockForLifecycle("idle", "v1");
		expect(seen.slice(2)).toEqual(["locked auto", "v1's window"]);
		for (const stop of stops) stop();
		expect(core.lock).not.toHaveBeenCalled();
	});
});
