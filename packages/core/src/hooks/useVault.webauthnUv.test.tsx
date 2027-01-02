/** @vitest-environment happy-dom */
import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "../context/PlatformContext";
import { mountVault } from "../test/vault-harness";
import { bytesToBase64 } from "../util/bytes";
import type { StoredKeyLabel } from "../vault/slot-policy";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import { browserBackend, setWebauthnBackend } from "../vault/webauthn-ceremony";
import {
	LEN_HMAC_SECRET_SALT,
	LEN_SALT,
	LEN_SLOT_ID,
	LEN_VERIFIER,
	LEN_WRAP_IV,
	LEN_WRAPPED_VEK,
	SLOT_KIND_PASSWORD,
	SLOT_KIND_WEBAUTHN,
} from "../vault-format";

// A key returns a different secret with and without its PIN. New keys always use theirs; an
// older key is asked the way it was first read, and one already broken by a PIN set later gets
// one retry without it. See docs/security-keys-desktop-firefox.md, "Keys use their PIN".

const LABELS = "pref.securityKeyLabels";
const CRED = new Uint8Array([7, 7, 7]);
const KEY_SLOT_ID = new Uint8Array(LEN_SLOT_ID).fill(2);
const KEY = bytesToBase64(KEY_SLOT_ID);
const NEW_SLOT_ID = bytesToBase64(new Uint8Array(LEN_SLOT_ID).fill(9));
const WITH_PIN = new Uint8Array(32).fill(1);
const WITHOUT_PIN = new Uint8Array(32).fill(2);

const zeros = (n: number) => new Uint8Array(n);
// Adding a key asks for the master password again; useVault.reauth.test.tsx covers a wrong one.
const MASTER = { password: "master-pw" };

// A second key, for vaults holding more than one.
const OTHER_SLOT_ID = new Uint8Array(LEN_SLOT_ID).fill(3);
const OTHER = bytesToBase64(OTHER_SLOT_ID);
const extra = vi.hoisted(() => ({ slots: [] as object[] }));

vi.mock("../vault-format", async (importOriginal) => ({
	...(await importOriginal<typeof import("../vault-format")>()),
	decodeVaultBlob: () => ({
		slots: [
			{
				kind: SLOT_KIND_PASSWORD,
				slotId: new Uint8Array(LEN_SLOT_ID).fill(1),
				salt: zeros(LEN_SALT),
				verifier: zeros(LEN_VERIFIER),
				wrapIv: zeros(LEN_WRAP_IV),
				wrappedVek: zeros(LEN_WRAPPED_VEK),
			},
			{
				kind: SLOT_KIND_WEBAUTHN,
				slotId: KEY_SLOT_ID,
				credentialId: CRED,
				salt: new Uint8Array(LEN_HMAC_SECRET_SALT).fill(5),
				verifier: zeros(LEN_VERIFIER),
				wrapIv: zeros(LEN_WRAP_IV),
				wrappedVek: zeros(LEN_WRAPPED_VEK),
			},
			...extra.slots,
		],
		entriesIv: zeros(12),
		entriesCiphertext: zeros(0),
	}),
}));

afterEach(() => {
	cleanup();
	setWebauthnBackend(browserBackend);
	extra.slots = [];
});

/** The key's answers, one per read, in order. */
function installKey(answers: { uv: boolean; secret: Uint8Array }[]) {
	const get = vi.fn(async () => {
		const next = answers.shift();
		if (!next) throw new DOMException("no more answers", "NotAllowedError");
		return { rawId: CRED, prfFirst: next.secret, uv: next.uv };
	});
	const create = vi.fn(async () => ({
		rawId: new Uint8Array([9]),
		prfEnabled: true,
		uv: true,
		synced: false,
	}));
	setWebauthnBackend({ create, get });
	return { get, create };
}

async function mountReady(opts: {
	label?: StoredKeyLabel;
	otherLabel?: StoredKeyLabel;
	opens?: Uint8Array;
	unlocked?: boolean;
}) {
	let locked = !opts.unlocked;
	const opens = bytesToBase64(opts.opens ?? WITH_PIN);
	const meta = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: "v1", label: "", createdAt: 1 }] }],
	]);
	if (opts.label) {
		meta.set(LABELS, {
			[KEY]: opts.label,
			...(opts.otherLabel ? { [OTHER]: opts.otherLabel } : {}),
		});
	}
	const platform = {
		target: "chromium",
		storage: {
			getMeta: async (k: string) => meta.get(k),
			setMeta: async (k: string, v: unknown) => void meta.set(k, v),
			removeMeta: async (k: string) => void meta.delete(k),
			hasVault: async () => true,
			readVaultBlob: async () => new Uint8Array([1]),
			writeVaultBlob: async () => {},
		},
		crypto: {
			isLocked: async () => locked,
			onExternalLock: () => () => {},
			onExternalChange: () => () => {},
			unwrapVekWebauthn: async (i: { hmacSecretB64: string }) => {
				if (i.hmacSecretB64 === opens) locked = false;
				return !locked;
			},
			wrapVekWebauthn: async () => ({
				verifier: bytesToBase64(zeros(LEN_VERIFIER)),
				wrapIv: bytesToBase64(zeros(LEN_WRAP_IV)),
				wrappedVek: bytesToBase64(zeros(LEN_WRAPPED_VEK)),
			}),
			generateSlotId: async () => NEW_SLOT_ID,
			verifyPasswordSlot: async () => true,
			decryptEntries: async () => [],
			lock: async () => {
				locked = true;
			},
		},
		autofill: { clearIndex: async () => {}, setIndex: async () => {} },
		shell: {
			setActiveVault: async () => {},
			onSyncStatus: () => () => {},
			flushPendingCornerCapture: async () => false,
		},
		clipboard: {},
	} as unknown as Platform;
	const vault = mountVault(platform);
	await waitFor(() => expect(vault.state().ready).toBe(true));
	const labels = () => meta.get(LABELS) as Record<string, StoredKeyLabel>;
	return { ...vault, labels };
}

const securityKey = (uv?: boolean): StoredKeyLabel => ({
	label: "YubiKey",
	addedAt: 1,
	kind: "securityKey",
	...(uv === undefined ? {} : { uv }),
});

describe("adding a key", () => {
	it("records uv: true when a key is added", async () => {
		installKey([{ uv: true, secret: WITH_PIN }]);
		const { actions, labels } = await mountReady({ unlocked: true });

		await act(() => actions().registerWebauthnKey("Key", "securityKey", MASTER));

		expect(labels()[NEW_SLOT_ID]).toMatchObject({ kind: "securityKey", uv: true });
	});

	it("uses the salt of the key this vault already has, so one prompt can ask for both", async () => {
		const key = installKey([{ uv: true, secret: WITH_PIN }]);
		const { actions } = await mountReady({ unlocked: true });

		await act(() => actions().registerWebauthnKey("Key", "securityKey", MASTER));

		expect(key.create).toHaveBeenCalledWith(
			expect.objectContaining({ salt: new Uint8Array(LEN_HMAC_SECRET_SALT).fill(5) }),
		);
	});

	it("names the keys this vault already has, so the same key isn't added twice", async () => {
		const key = installKey([{ uv: true, secret: WITH_PIN }]);
		const { actions } = await mountReady({ unlocked: true });

		await act(() => actions().registerWebauthnKey("Key", "securityKey", MASTER));

		expect(key.create).toHaveBeenCalledWith(expect.objectContaining({ exclude: [CRED] }));
	});
});

describe("unlocking", () => {
	it("asks with required when every key used its PIN", async () => {
		const key = installKey([{ uv: true, secret: WITH_PIN }]);
		const { actions, state } = await mountReady({ label: securityKey(true) });

		await act(() => actions().unlockWithWebauthnKey());

		expect(key.get).toHaveBeenCalledWith(expect.objectContaining({ userVerification: "required" }));
		expect(state().isLocked).toBe(false);
	});

	it("backfills uv on a label that has none after an unlock", async () => {
		const key = installKey([{ uv: true, secret: WITH_PIN }]);
		const { actions, labels } = await mountReady({ label: securityKey() });

		await act(() => actions().unlockWithWebauthnKey());

		expect(key.get).toHaveBeenCalledWith(
			expect.objectContaining({ userVerification: "preferred" }),
		);
		expect(labels()[KEY]).toMatchObject({ label: "YubiKey", uv: true });
	});

	it("retries once without the PIN when an older key's secret no longer matches", async () => {
		// Added before the PIN existed, so its slot holds the no-PIN secret; a PIN set later makes
		// "preferred" read the other one.
		const key = installKey([
			{ uv: true, secret: WITH_PIN },
			{ uv: false, secret: WITHOUT_PIN },
		]);
		const { actions, state, labels } = await mountReady({
			label: securityKey(),
			opens: WITHOUT_PIN,
		});

		await act(() => actions().unlockWithWebauthnKey());

		expect(state().isLocked).toBe(false);
		expect(key.get).toHaveBeenCalledTimes(2);
		expect(key.get).toHaveBeenLastCalledWith(
			expect.objectContaining({ userVerification: "discouraged" }),
		);
		expect(labels()[KEY]).toMatchObject({ uv: false });
	});

	it("does not retry a key whose uv is recorded", async () => {
		const key = installKey([{ uv: true, secret: WITH_PIN }]);
		const { actions, state } = await mountReady({ label: securityKey(true), opens: WITHOUT_PIN });

		await expect(act(() => actions().unlockWithWebauthnKey())).rejects.toThrow(
			"Security-key unlock failed (verifier mismatch).",
		);
		expect(key.get).toHaveBeenCalledTimes(1);
		expect(state().isLocked).toBe(true);
	});

	it("keeps verify-only taps on preferred", async () => {
		// A confirm-it's-you tap needs no secret, and a touch alone must not count as verified.
		const key = installKey([{ uv: true, secret: WITH_PIN }]);
		const { actions } = await mountReady({ label: securityKey(true), unlocked: true });

		expect(await actions().verifyWithWebauthnKey()).toBe(true);
		expect(key.get).toHaveBeenCalledWith(
			expect.objectContaining({ userVerification: "preferred" }),
		);
	});
});

describe("a PIN typed into Bramble", () => {
	it("goes with the unlock", async () => {
		const key = installKey([{ uv: true, secret: WITH_PIN }]);
		const { actions, state } = await mountReady({ label: securityKey(true) });

		await act(() => actions().unlockWithWebauthnKey({ pin: "1234" }));

		expect(key.get).toHaveBeenCalledWith(expect.objectContaining({ pin: "1234" }));
		expect(state().isLocked).toBe(false);
	});

	it("goes with the key being added, or a new PIN for a key without one", async () => {
		const key = installKey([{ uv: true, secret: WITH_PIN }]);
		const { actions } = await mountReady({ unlocked: true });

		await act(() =>
			actions().registerWebauthnKey("Key", "securityKey", MASTER, { newPin: "4321" }),
		);

		expect(key.create).toHaveBeenCalledWith(expect.objectContaining({ newPin: "4321" }));
	});
});

describe("a vault with more than one key", () => {
	it("still unlocks with a key read without its PIN since, once another key is there", async () => {
		// Key A was pinned to uv: false (added, or repaired, while it had no PIN) and has a PIN now;
		// key B uses its PIN. One prompt asks "preferred", so A answers with its PIN and the other
		// secret: it gets the retry without the PIN, as an unknown label would.
		extra.slots = [
			{
				kind: SLOT_KIND_WEBAUTHN,
				slotId: OTHER_SLOT_ID,
				credentialId: new Uint8Array([8, 8, 8]),
				salt: new Uint8Array(LEN_HMAC_SECRET_SALT).fill(6),
				verifier: zeros(LEN_VERIFIER),
				wrapIv: zeros(LEN_WRAP_IV),
				wrappedVek: zeros(LEN_WRAPPED_VEK),
			},
		];
		const key = installKey([
			{ uv: true, secret: WITH_PIN },
			{ uv: false, secret: WITHOUT_PIN },
		]);
		const { actions, state } = await mountReady({
			label: securityKey(false),
			otherLabel: securityKey(true),
			opens: WITHOUT_PIN,
		});

		await act(() => actions().unlockWithWebauthnKey());

		expect(key.get).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ userVerification: "preferred" }),
		);
		expect(key.get).toHaveBeenLastCalledWith(
			expect.objectContaining({ userVerification: "discouraged" }),
		);
		expect(state().isLocked).toBe(false);
	});

	// #387: iPhones with several keys failed every unlock with "verifier mismatch". A key takes one
	// salt per request, and asked for several keys at once, iOS gave the answering key the request's
	// shared salt rather than its own. Asked for that key alone, it gets its own.
	describe("when the platform gives the answering key the wrong salt", () => {
		const OTHER_CRED = new Uint8Array([8, 8, 8]);
		const OTHER_SALT = 6;

		function installSaltMixingKey() {
			const get = vi.fn(async (req: { allow: { salt?: Uint8Array }[]; salt: Uint8Array }) => {
				const salt = req.allow.length > 1 ? req.salt : (req.allow[0]?.salt ?? req.salt);
				return { rawId: OTHER_CRED, prfFirst: new Uint8Array(32).fill(salt[0]!), uv: true };
			});
			setWebauthnBackend({ create: vi.fn(), get });
			return get;
		}

		const twoKeys = () => {
			extra.slots = [
				{
					kind: SLOT_KIND_WEBAUTHN,
					slotId: OTHER_SLOT_ID,
					credentialId: OTHER_CRED,
					salt: new Uint8Array(LEN_HMAC_SECRET_SALT).fill(OTHER_SALT),
					verifier: zeros(LEN_VERIFIER),
					wrapIv: zeros(LEN_WRAP_IV),
					wrappedVek: zeros(LEN_WRAPPED_VEK),
				},
			];
		};

		it("asks the key that answered once more, alone, and unlocks", async () => {
			twoKeys();
			const get = installSaltMixingKey();
			const { actions, state } = await mountReady({
				label: securityKey(true),
				otherLabel: securityKey(true),
				opens: new Uint8Array(32).fill(OTHER_SALT),
			});

			await act(() => actions().unlockWithWebauthnKey());

			expect(state().isLocked).toBe(false);
			expect(get).toHaveBeenCalledTimes(2);
			expect(get).toHaveBeenLastCalledWith(
				expect.objectContaining({
					allow: [expect.objectContaining({ credentialId: OTHER_CRED })],
					userVerification: "required",
				}),
			);
		});

		it("asks once when only one of them is a security key, whichever was added first", async () => {
			twoKeys();
			const get = installSaltMixingKey();
			const { actions, state } = await mountReady({
				label: { ...securityKey(true), kind: "platform" },
				otherLabel: securityKey(true),
				opens: new Uint8Array(32).fill(OTHER_SALT),
			});

			await act(() => actions().unlockWithWebauthnKey());

			expect(state().isLocked).toBe(false);
			expect(get).toHaveBeenCalledOnce();
		});

		it("asks only once more, then reports the mismatch", async () => {
			twoKeys();
			const get = installSaltMixingKey();
			const { actions, state } = await mountReady({
				label: securityKey(true),
				otherLabel: securityKey(true),
				opens: WITHOUT_PIN,
			});

			await expect(act(() => actions().unlockWithWebauthnKey())).rejects.toThrow(
				"Security-key unlock failed (verifier mismatch).",
			);
			expect(get).toHaveBeenCalledTimes(2);
			expect(state().isLocked).toBe(true);
		});
	});
});
