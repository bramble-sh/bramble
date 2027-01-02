import { clearOverrides, setOverride } from "@core/dev-flags";
import type { IndexEntry } from "@core/index";
import { PREF_AUTOFILL_QUICKTYPE } from "@core/vault/own-switches";
import { VAULT_REGISTRY_KEY } from "@core/vault/vault-registry";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Everything setIndex touches: the native bridge, the VEK crypto, and the meta store the
// QuickType opt-in lives in. sync-manager is stubbed too (importing it would drag in the
// whole WebRTC/wasm stack for one constant).
const { app, bridge, meta, platform, readVaultBlob } = vi.hoisted(() => ({
	/** The vaults open in the app, and its return to the front. */
	app: { open: [] as string[], resume: () => {} },
	bridge: {
		sync: vi.fn(async (_payload: unknown) => {}),
		clear: vi.fn(),
		setKeepUnlocked: vi.fn(async (_payload: unknown) => {}),
		lock: vi.fn(async (_payload?: unknown) => {}),
		opened: vi.fn(async (_payload: unknown) => {}),
		setVaultIdentity: vi.fn(async (_payload: unknown) => {}),
		setSeveralVaults: vi.fn(async (_payload: unknown) => {}),
	},
	meta: new Map<string, unknown>(),
	platform: { value: "ios" },
	// No blob in the test store: readPasswordSlot swallows the throw and returns undefined.
	readVaultBlob: vi.fn(async (_vaultId?: string): Promise<Uint8Array> => {
		throw new Error("no vault stored");
	}),
}));

vi.mock("@capacitor/core", () => ({
	Capacitor: { getPlatform: () => platform.value, isNativePlatform: () => true },
	registerPlugin: () => bridge,
}));
vi.mock("@capacitor/app", () => ({
	App: {
		addListener: async (event: string, cb: () => void) => {
			if (event === "resume") app.resume = cb;
			return {
				remove: async () => {
					app.resume = () => {};
				},
			};
		},
	},
}));
vi.mock("../native-crypto", () => ({
	loadNativeCrypto: async () => ({ open_vaults: async () => [...app.open] }),
}));
vi.mock("@capacitor/device", () => ({ Device: { getInfo: async () => ({ osVersion: "18.0" }) } }));
vi.mock("../sync/sync-manager", () => ({ ACTIVE_VAULT_KEY: "active-vault" }));
vi.mock("./crypto", () => ({
	cryptoFor: (vaultId: string) => ({
		encryptWithVek: async (plaintext: string) => ({ iv: `IV-${vaultId}`, ciphertext: plaintext }),
	}),
}));
vi.mock("./storage", () => ({
	mobileStorage: { getMeta: async (k: string) => meta.get(k), readVaultBlob },
}));

const { mobileAutofill, startAutofillLockSync, startSeveralVaultsSync } = await import(
	"./autofill"
);
const personal = () => mobileAutofill.withVault?.("v1") ?? mobileAutofill;
const { closed, opened } = await import("./vault-session");

function login(over: Partial<IndexEntry> = {}): IndexEntry {
	return {
		type: "login",
		id: "e1",
		name: "GitHub",
		username: "me@example.com",
		password: "pw",
		hostnames: ["github.com"],
		...over,
	} as IndexEntry;
}

/** The `sync` payload from the last setIndex call. */
function lastSync() {
	const call = bridge.sync.mock.calls.at(-1);
	if (!call) throw new Error("sync was not called");
	return call[0] as {
		vaultId?: string;
		vaultColor?: string;
		vaultName?: string;
		listedVaultIds?: string[];
		suggestLogins?: boolean;
		identities?: { recordId: string; username: string; service: string }[];
		oneTimeCodeIdentities?: { recordId: string; label: string; service: string }[];
		ciphertext: string;
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	meta.clear();
	app.open = [];
});

// The seed rides the VEK-encrypted bundle (the extension generates the digits itself); only
// the identity metadata is ever cleartext, and only behind the opt-in.
describe("setIndex one-time-code identities", () => {
	it("publishes a code identity per host for logins with a TOTP key", async () => {
		meta.set(PREF_AUTOFILL_QUICKTYPE, true);
		await personal().setIndex([
			login({
				totp: "otpauth://totp/x?secret=GEZDGNBVGY3TQOJQ",
				hostnames: ["github.com", "www.gist.github.com"],
			}),
		]);
		expect(lastSync().oneTimeCodeIdentities).toEqual([
			{ recordId: "e1", label: "me@example.com", service: "github.com" },
			{ recordId: "e1", label: "me@example.com", service: "gist.github.com" },
		]);
	});

	it("omits logins with no TOTP key, while still publishing their password identity", async () => {
		meta.set(PREF_AUTOFILL_QUICKTYPE, true);
		await personal().setIndex([login()]);
		const sent = lastSync();
		expect(sent.oneTimeCodeIdentities).toEqual([]);
		expect(sent.identities).toHaveLength(1);
	});

	// The toggle is the privacy contract: with it off, nothing about which sites have 2FA
	// may reach the OS store in the clear.
	it("publishes nothing when the keyboard-suggestions opt-in is off", async () => {
		await personal().setIndex([login({ totp: "GEZDGNBVGY3TQOJQ" })]);
		const sent = lastSync();
		expect(sent.oneTimeCodeIdentities).toEqual([]);
		expect(sent.identities).toEqual([]);
	});

	it("goes by the vault's own opt-in, not another vault's", async () => {
		meta.set(VAULT_REGISTRY_KEY, {
			vaults: [
				{ id: "v1", label: "Personal", createdAt: 1 },
				{ id: "v2", label: "Work", createdAt: 2 },
			],
		});
		meta.set(`${PREF_AUTOFILL_QUICKTYPE}:v2`, true);
		await personal().setIndex([login()]);
		expect(lastSync().identities).toEqual([]);
		// Off here, but the other vault's stay in the store: only with every vault off do all go.
		expect(lastSync().suggestLogins).toBe(true);

		meta.set(`${PREF_AUTOFILL_QUICKTYPE}:v2`, false);
		await personal().setIndex([login()]);
		expect(lastSync().suggestLogins).toBe(false);

		meta.set(`${PREF_AUTOFILL_QUICKTYPE}:v1`, true);
		await personal().setIndex([login()]);
		expect(lastSync().identities).toHaveLength(1);
		expect(lastSync().suggestLogins).toBe(true);
	});

	it("falls back to the entry name when the login has no username", async () => {
		meta.set(PREF_AUTOFILL_QUICKTYPE, true);
		await personal().setIndex([login({ username: "", totp: "GEZDGNBVGY3TQOJQ" })]);
		expect(lastSync().oneTimeCodeIdentities).toEqual([
			{ recordId: "e1", label: "GitHub", service: "github.com" },
		]);
	});

	it("sends the seed inside the encrypted bundle, never as identity metadata", async () => {
		meta.set(PREF_AUTOFILL_QUICKTYPE, true);
		await personal().setIndex([login({ totp: "GEZDGNBVGY3TQOJQ" })]);
		const sent = lastSync();
		expect(sent.ciphertext).toContain("GEZDGNBVGY3TQOJQ");
		expect(JSON.stringify(sent.oneTimeCodeIdentities)).not.toContain("GEZDGNBVGY3TQOJQ");
	});
});

// The active-vault setting still names the last vault partway through an unlock: a bundle built
// from it pairs this vault's logins with another vault's password slot.
describe("setIndex vault", () => {
	it("writes the bundle for its own vault, whatever the active-vault setting says", async () => {
		meta.set("active-vault", "v0");
		await personal().setIndex([login()]);
		expect(lastSync().vaultId).toBe("v1");
		expect(readVaultBlob.mock.calls.map(([id]) => id)).toEqual(["v1"]);
	});

	it("sends the vault's colour, so the extension is in its tint, and none for a vault without", async () => {
		meta.set(VAULT_REGISTRY_KEY, {
			vaults: [{ id: "v1", label: "Personal", createdAt: 1, color: "leaf" }],
		});
		await personal().setIndex([login()]);
		expect(lastSync().vaultColor).toBe("leaf");
		meta.set(VAULT_REGISTRY_KEY, { vaults: [{ id: "v1", label: "Personal", createdAt: 1 }] });
		await personal().setIndex([login()]);
		expect(lastSync().vaultColor).toBeUndefined();
	});

	it("names the vault as the app does, so the sheets say where a login goes", async () => {
		meta.set(VAULT_REGISTRY_KEY, {
			vaults: [
				{ id: "v1", label: "Personal", createdAt: 1 },
				{ id: "v2", label: "", createdAt: 2, number: 2 },
			],
		});
		await personal().setIndex([login()]);
		expect(lastSync().vaultName).toBe("Personal");
		await mobileAutofill.withVault?.("v2").setIndex([login()]);
		expect(lastSync().vaultName).toBe("Vault 2");
	});

	it("tells the copy which vaults the picker lists, so the others' copies go", async () => {
		meta.set(VAULT_REGISTRY_KEY, {
			vaults: [
				{ id: "v1", label: "Personal", createdAt: 1 },
				{ id: "v2", label: "Old", createdAt: 2, hidden: { at: 3, blobHash: "h", into: "v1" } },
				{ id: "v3", label: "Work", createdAt: 4 },
			],
		});
		await personal().setIndex([login()]);
		expect(lastSync().listedVaultIds).toEqual(["v1", "v3"]);
	});

	it("tells the copy whether keyboard suggestions are on, so off clears every vault's", async () => {
		await personal().setIndex([login()]);
		expect(lastSync().suggestLogins).toBe(false);
		meta.set(PREF_AUTOFILL_QUICKTYPE, true);
		await personal().setIndex([login()]);
		expect(lastSync().suggestLogins).toBe(true);
	});

	it("sends a rename or a new colour on iOS only", async () => {
		await mobileAutofill.setVaultIdentity?.("v1", { name: "Family", color: "sky" });
		expect(bridge.setVaultIdentity).toHaveBeenCalledWith({
			vaultId: "v1",
			vaultName: "Family",
			vaultColor: "sky",
		});
		platform.value = "android";
		vi.resetModules();
		try {
			const { mobileAutofill: android } = await import("./autofill");
			bridge.setVaultIdentity.mockClear();
			await android.setVaultIdentity?.("v1", { name: "Family" });
			expect(bridge.setVaultIdentity).not.toHaveBeenCalled();
		} finally {
			platform.value = "ios";
		}
	});

	it("writes no bundle without a vault to write it for", async () => {
		meta.set("active-vault", "v1");
		await mobileAutofill.setIndex([login()]);
		expect(bridge.sync).not.toHaveBeenCalled();
	});

	// Android's screens read the vault file themselves; they only need to know where to start.
	it("tells Android's autofill screens the vault it opened, and copies nothing", async () => {
		platform.value = "android";
		vi.resetModules();
		try {
			const { mobileAutofill: android } = await import("./autofill");
			await android.withVault?.("v2").setIndex([login()]);
			expect(bridge.opened).toHaveBeenCalledExactlyOnceWith({ vaultId: "v2" });
			await android.setIndex([login()]);
			expect(bridge.opened).toHaveBeenCalledTimes(1);
			expect(bridge.sync).not.toHaveBeenCalled();
		} finally {
			platform.value = "ios";
		}
	});

	it("records no opened vault on iOS, where the copy says it", async () => {
		await personal().setIndex([login()]);
		expect(bridge.opened).not.toHaveBeenCalled();
	});

	// The web build (the sync e2e's phone) has no AutofillBridge: calling it throws, failing the save.
	it("leaves the bridge alone in the web build, which has none", async () => {
		platform.value = "web";
		vi.resetModules();
		try {
			const { mobileAutofill: web } = await import("./autofill");
			await web.withVault?.("v2").setIndex([login()]);
			expect(bridge.opened).not.toHaveBeenCalled();
			expect(bridge.sync).not.toHaveBeenCalled();
		} finally {
			platform.value = "ios";
		}
	});
});

describe("setIndex login bundle", () => {
	// The iOS provider narrows its matches with it, as the extension does.
	it("carries a login's subdomain match setting", async () => {
		await personal().setIndex([
			login({ subdomainMatch: "exact" }),
			login({ id: "e2", hostnames: ["gitlab.com"] }),
		]);
		const [exact, unset] = JSON.parse(lastSync().ciphertext);
		expect(exact.subdomainMatch).toBe("exact");
		expect(unset).not.toHaveProperty("subdomainMatch");
	});
});

describe("setIndex passkey bundle", () => {
	// The credential provider evaluates PRF from this bundle; without the secrets it can't answer.
	it("carries a passkey's PRF secrets into the encrypted passkey bundle", async () => {
		const prf = { credWithUV: "S0VZVVY=", credWithoutUV: "S0VZTk9VVg==" };
		await personal().setIndex([
			login({
				passkeys: [
					{
						credentialId: "Q0lE",
						rpId: "github.com",
						userHandle: "dXNlcg==",
						userName: "me",
						alg: -7,
						publicKeyCose: "UEs=",
						privateKey: "U0s=",
						signCount: 0,
						createdAt: 1,
						prf,
					},
				],
			} as Partial<IndexEntry>),
		]);
		const sent = bridge.sync.mock.calls.at(-1)?.[0] as {
			passkeyCiphertext: string;
			passkeyIdentities: unknown[];
		};
		expect(JSON.parse(sent.passkeyCiphertext)[0]?.prf).toEqual(prf);
		expect(JSON.stringify(sent.passkeyIdentities)).not.toContain("S0VZ");
	});
});

// The provider keeps its own copy of the VEK for the keep-unlocked window. Locking the app has to
// end it, or autofill keeps filling without auth after the user locked.
describe("provider lock", () => {
	it("locks the provider when the app locks, and for one vault when only that is locked", () => {
		const stop = startAutofillLockSync();
		opened("v1");
		opened("v2");
		closed({ vaultId: "v2", othersOpen: true });
		expect(bridge.lock.mock.calls).toEqual([[{ vaultId: "v2" }]]);
		closed();
		expect(bridge.lock.mock.calls).toEqual([[{ vaultId: "v2" }], []]);
		stop();
		opened("v1");
		closed({ vaultId: "v2", othersOpen: true });
		closed();
		expect(bridge.lock).toHaveBeenCalledTimes(2);
	});

	it("ends one vault's session when it was the last one open in the app", () => {
		// Others may still be open in autofill, which has its own unlock.
		const stop = startAutofillLockSync();
		closed({ vaultId: "v2", othersOpen: false });
		expect(bridge.lock.mock.calls).toEqual([[{ vaultId: "v2" }]]);
		stop();
	});

	it("leaves the provider unlocked when the app auto-locks", () => {
		// The provider keeps its own timer, which fills keep alive; the app's can't see them.
		const stop = startAutofillLockSync();
		opened("v1");
		closed({ vaultId: "v2", othersOpen: true, cause: "auto" });
		closed({ cause: "auto" });
		expect(bridge.lock).not.toHaveBeenCalled();
		closed({ cause: "user" });
		expect(bridge.lock).toHaveBeenCalledTimes(1);
		stop();
	});

	// "Until app closes" has no timer to end the session, which outlives the app's process.
	it("locks a vault with no timeout that the app has locked, at start and each time it comes back", async () => {
		meta.set(VAULT_REGISTRY_KEY, {
			vaults: ["v1", "v2", "v3"].map((id) => ({ id, label: id, createdAt: 1 })),
		});
		meta.set("pref.autoLockMinutes", 0);
		meta.set("pref.autoLockMinutes:v2", 60);
		const stop = startAutofillLockSync();
		// v2 has a timeout, and its session runs on its own timer.
		await vi.waitFor(() =>
			expect(bridge.lock.mock.calls).toEqual([[{ vaultId: "v1" }], [{ vaultId: "v3" }]]),
		);
		bridge.lock.mockClear();
		app.open = ["v1"];
		app.resume();
		await vi.waitFor(() => expect(bridge.lock.mock.calls).toEqual([[{ vaultId: "v3" }]]));
		stop();
	});

	it("erases only the deleted vault's copy on iOS", async () => {
		await mobileAutofill.withVault?.("v2").clearProviderData?.();
		expect(bridge.clear).toHaveBeenCalledWith({ vaultId: "v2" });
	});

	it("locks the provider on Android when the vault is deleted", async () => {
		platform.value = "android";
		vi.resetModules();
		try {
			const { mobileAutofill: android } = await import("./autofill");
			await android.withVault?.("v1").clearProviderData?.();
			expect(bridge.lock.mock.calls).toEqual([[{ vaultId: "v1" }]]);
			expect(bridge.clear).not.toHaveBeenCalled();
		} finally {
			platform.value = "ios";
		}
	});
});

describe("several open vaults", () => {
	it("tells the autofill screens at start, and again when the flags panel changes it", () => {
		const stop = startSeveralVaultsSync();
		setOverride("severalVaults", true);
		stop();
		clearOverrides();
		expect(bridge.setSeveralVaults.mock.calls).toEqual([[{ on: false }], [{ on: true }]]);
	});
});

describe("how long the extension stays unlocked", () => {
	it("follows the device's timeout, and each vault's own", async () => {
		meta.set(VAULT_REGISTRY_KEY, {
			vaults: ["v1", "v2", "v3"].map((id) => ({ id, label: id, createdAt: 1 })),
		});
		meta.set("pref.autoLockMinutes", 0);
		meta.set("pref.autoLockMinutes:v2", 5);
		meta.set("pref.autoLockMinutes:v3", -1);
		await mobileAutofill.autoLockChanged?.();
		// -1 never ends it, 0 asks every time.
		expect(bridge.setKeepUnlocked).toHaveBeenCalledExactlyOnceWith({
			minutes: -1,
			vaults: { v2: 5, v3: 0 },
		});
	});

	it("ends the sessions of the vaults that now lock at once on Android, which reads the rest itself", async () => {
		meta.set(VAULT_REGISTRY_KEY, {
			vaults: ["v1", "v2", "v3"].map((id) => ({ id, label: id, createdAt: 1 })),
		});
		meta.set("pref.autoLockMinutes:v2", 5);
		meta.set("pref.autoLockMinutes:v3", -1);
		platform.value = "android";
		vi.resetModules();
		try {
			const { mobileAutofill: android } = await import("./autofill");
			meta.set("pref.autoLockMinutes", -1);
			await android.autoLockChanged?.();
			expect(bridge.lock.mock.calls).toEqual([[{ vaultId: "v1" }], [{ vaultId: "v3" }]]);
			bridge.lock.mockClear();
			meta.set("pref.autoLockMinutes", 0);
			await android.autoLockChanged?.();
			expect(bridge.lock.mock.calls).toEqual([[{ vaultId: "v3" }]]);
			expect(bridge.setKeepUnlocked).not.toHaveBeenCalled();
		} finally {
			platform.value = "ios";
		}
	});
});
