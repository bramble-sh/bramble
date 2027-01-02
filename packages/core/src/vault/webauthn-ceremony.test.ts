import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SecurityKeyError } from "../adapters/security-key";
import { clearOverrides, setOverride } from "../dev-flags";
import { OLD_UNLOCK_RP_ID, UNLOCK_RP_ID } from "./reserved-rp";
import {
	allowKey,
	askableRpId,
	browserBackend,
	createPrfCredential,
	getPrfSecret,
	getPrfSecretAcrossRpIds,
	rpIdFor,
	setWebauthnBackend,
	setWebauthnInterceptionPauser,
	setWebauthnRpId,
	slotRpId,
	stopAskingForKeys,
	unlockRpIdOrder,
	type WebauthnBackend,
	webauthnUnlockPossible,
} from "./webauthn-ceremony";

const RAW_ID = new Uint8Array([1, 2, 3, 4]).buffer;
const SECRET = new Uint8Array(32).fill(7).buffer;

/** User present + user verified: what a key with a PIN reports once its PIN was entered. */
const UP_UV = 0x05;

/** authData is 32 bytes rpIdHash then flags; UV (0x04) marks a PIN or biometric, BS (0x10) a
 * synced credential. */
function authData(flags: number): ArrayBuffer {
	const bytes = new Uint8Array(37);
	bytes[32] = flags;
	return bytes.buffer;
}

type ExtResults = { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } } };

/** create() answers through getAuthenticatorData(), get() through authenticatorData. */
function credential(ext: ExtResults, flags = UP_UV, authenticatorAttachment?: string) {
	return {
		rawId: RAW_ID,
		authenticatorAttachment,
		response: { getAuthenticatorData: () => authData(flags), authenticatorData: authData(flags) },
		getClientExtensionResults: () => ext,
	};
}

function stubCredentials(over: { create?: unknown; get?: unknown } = {}) {
	const create = vi.fn(async () => credential({ prf: { results: { first: SECRET } } }));
	const get = vi.fn(async () => credential({ prf: { results: { first: SECRET } } }));
	const api = { create: over.create ?? create, get: over.get ?? get };
	vi.stubGlobal("navigator", { credentials: api });
	return api as { create: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
}

/** The options object handed to navigator.credentials.create/get on the nth call. */
function publicKeyArg(fn: ReturnType<typeof vi.fn>, call = 0) {
	return (fn.mock.calls[call]![0] as any).publicKey;
}

afterEach(() => {
	clearOverrides();
	vi.unstubAllGlobals();
	setWebauthnInterceptionPauser((run) => run());
	setWebauthnRpId(undefined);
	setWebauthnBackend(browserBackend);
});

describe("createPrfCredential ceremony options", () => {
	it("makes a platform key discoverable and user-verified, which Apple Passwords requires", async () => {
		const api = stubCredentials();
		await createPrfCredential("Touch ID", { kind: "platform" });

		expect(publicKeyArg(api.create).authenticatorSelection).toEqual({
			authenticatorAttachment: "platform",
			residentKey: "required",
			userVerification: "required",
		});
	});

	it("names the credential after the key, so the passkey sheet and Bramble Desktop can tell keys apart", async () => {
		const api = stubCredentials();
		await createPrfCredential("Brave · Personal", { kind: "platform" });

		expect(publicKeyArg(api.create).user).toMatchObject({
			name: "Brave · Personal",
			displayName: "Brave · Personal",
		});
	});

	it("keeps a security key non-discoverable so it does not burn a resident slot", async () => {
		const api = stubCredentials();
		await createPrfCredential("YubiKey", { kind: "securityKey" });

		const selection = publicKeyArg(api.create).authenticatorSelection;
		expect(selection.residentKey).toBe("discouraged");
	});

	it("asks for a roaming authenticator, so this machine's own can't answer for a security key", async () => {
		const api = stubCredentials();
		await createPrfCredential("YubiKey", { kind: "securityKey" });
		expect(publicKeyArg(api.create).authenticatorSelection.authenticatorAttachment).toBe(
			"cross-platform",
		);
	});

	it("reports a key as roaming only when a roaming authenticator answered and nothing backs it up", async () => {
		const made = (attachment: string | undefined, flags = UP_UV) => {
			stubCredentials({
				create: vi.fn(async () =>
					credential({ prf: { results: { first: SECRET } } }, flags, attachment),
				),
			});
			return createPrfCredential("YubiKey", { kind: "securityKey" });
		};
		expect((await made("cross-platform")).roaming).toBe(true);
		expect((await made("platform")).roaming).toBe(false);
		expect((await made(undefined)).roaming).toBe(false);
		// The backup flag: a passkey store answered, so the credential lives in an account.
		expect((await made("cross-platform", UP_UV | 0x10)).roaming).toBe(false);
	});

	it("reports what answered an unlock, for a key whose label never recorded it", async () => {
		stubCredentials({
			get: vi.fn(async () =>
				credential({ prf: { results: { first: SECRET } } }, UP_UV, "cross-platform"),
			),
		});
		const got = await getPrfSecret([{ credentialId: new Uint8Array([1]) }], new Uint8Array(32));
		expect(got.roaming).toBe(true);
	});

	it("says nothing of what answered an unlock whose browser didn't say", async () => {
		// Recorded as false, the key could never travel, even once the browser starts saying.
		stubCredentials();
		const got = await getPrfSecret([{ credentialId: new Uint8Array([1]) }], new Uint8Array(32));
		expect(got.roaming).toBeUndefined();
	});

	it("defaults to the security-key options, so existing callers are unchanged", async () => {
		const api = stubCredentials();
		await createPrfCredential("YubiKey");

		expect(publicKeyArg(api.create).authenticatorSelection.residentKey).toBe("discouraged");
	});
});

describe("explicit rpID (Firefox)", () => {
	it("sets rp.id on create and carries it into the fallback get", async () => {
		// No PRF at create forces the second ceremony, which must target the same rpID.
		const create = vi.fn(async () => credential({ prf: { enabled: true } }));
		const api = stubCredentials({ create });
		await createPrfCredential("Touch ID", { kind: "platform", rpId: "bramble.sh" });

		expect(publicKeyArg(api.create).rp).toEqual({ name: "Vault", id: "bramble.sh" });
		expect(publicKeyArg(api.get).rpId).toBe("bramble.sh");
	});

	it("omits rp.id entirely on Chromium, which must keep its implicit extension rpID", async () => {
		const api = stubCredentials();
		await createPrfCredential("Touch ID", { kind: "platform" });

		expect(publicKeyArg(api.create).rp).toEqual({ name: "Vault" });
		expect("rpId" in publicKeyArg(api.create)).toBe(false);
	});

	it("uses the rpID the platform installed, so callers do not thread it", async () => {
		const api = stubCredentials();
		setWebauthnRpId("bramble.sh");
		await createPrfCredential("Touch ID", { kind: "platform" });

		expect(publicKeyArg(api.create).rp).toEqual({ name: "Vault", id: "bramble.sh" });
	});

	it("keeps Chromium's security keys on the implicit rpID while keys don't travel", async () => {
		setOverride("securityKeySync", false);
		const api = stubCredentials();
		setWebauthnRpId("bramble.sh");
		await createPrfCredential("YubiKey", { kind: "securityKey" });

		expect(publicKeyArg(api.create).rp).toEqual({ name: "Vault" });
	});

	it("registers security keys under the shared rpID too, so their slots can travel", async () => {
		// Chrome's older keys stay under the implicit rpID and keep unlocking there; new ones go
		// where every other device asks (docs/security-key-sync.md).
		setOverride("securityKeySync", true);
		const api = stubCredentials();
		setWebauthnRpId("bramble.sh");
		await createPrfCredential("YubiKey", { kind: "securityKey" });

		expect(publicKeyArg(api.create).rp).toEqual({ name: "Vault", id: "bramble.sh" });
	});

	it("translates an old browser's refusal without naming only one of them", async () => {
		const create = vi.fn(async () => {
			throw Object.assign(new Error("The operation is insecure."), { name: "SecurityError" });
		});
		stubCredentials({ create });
		setWebauthnRpId("bramble.sh");

		await expect(createPrfCredential("Touch ID", { kind: "platform" })).rejects.toThrow(
			/Chrome 122 or later, with Bramble allowed on all sites/,
		);
	});

	it("points Firefox at its site access, since a Firefox too old for the rpID never gets here (#361)", async () => {
		// Firefox before 150 is given no rpID, so the section hides. From 150 a refusal means the
		// extension's access to bramble.sh is switched off in about:addons or blocked by policy.
		const create = vi.fn(async () => {
			throw Object.assign(new Error("The operation is insecure."), { name: "SecurityError" });
		});
		vi.stubGlobal("navigator", {
			credentials: { create, get: vi.fn() },
			userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0",
		});
		setWebauthnRpId("bramble.sh", { implicitUsable: false });

		for (const kind of ["securityKey", "platform"] as const) {
			await expect(createPrfCredential("Key", { kind })).rejects.toThrow(
				/Firefox didn't let Bramble register a key\. In about:addons/,
			);
		}
	});

	it("lets a SecurityError through untranslated on Chromium, where no rpID is in play", async () => {
		const create = vi.fn(async () => {
			throw Object.assign(new Error("The operation is insecure."), { name: "SecurityError" });
		});
		stubCredentials({ create });

		await expect(createPrfCredential("Touch ID", { kind: "platform" })).rejects.toThrow(
			/operation is insecure/,
		);
	});

	it("passes rpId through getPrfSecret for unlock", async () => {
		const api = stubCredentials();
		await getPrfSecret([{ credentialId: new Uint8Array([9]) }], new Uint8Array(32), {
			rpId: "bramble.sh",
		});

		expect(publicKeyArg(api.get).rpId).toBe("bramble.sh");
	});
});

describe("several keys, one prompt", () => {
	it("hands each credential its own salt, so tapping any of them needs no second prompt", async () => {
		const api = stubCredentials();
		const a = { credentialId: new Uint8Array([0xfb, 0xff]), salt: new Uint8Array(32).fill(1) };
		const b = { credentialId: new Uint8Array([0x01]), salt: new Uint8Array(32).fill(2) };
		await getPrfSecret([a, b], a.salt, { forUnlock: true });

		const prf = publicKeyArg(api.get).extensions.prf;
		// Keys are base64url, as WebAuthn requires: "+/" here would be a SyntaxError.
		expect(Object.keys(prf.evalByCredential)).toEqual(["-_8", "AQ"]);
		expect(prf.evalByCredential["-_8"].first).toEqual(a.salt);
		expect(prf.evalByCredential.AQ.first).toEqual(b.salt);
		expect(api.get).toHaveBeenCalledOnce();
	});

	it("sends no per-credential map when the caller has no salts to give", async () => {
		const api = stubCredentials();
		await getPrfSecret([{ credentialId: new Uint8Array([9]) }], new Uint8Array(32));

		expect(publicKeyArg(api.get).extensions.prf.evalByCredential).toBeUndefined();
	});

	// Apple's code gives whichever security key answers the salt of the first key named, on iOS and
	// for Firefox on a Mac, so the order decides whether one prompt is enough.
	describe("names first the key most likely to answer", () => {
		const slot = (n: number) => ({
			credentialId: new Uint8Array([n]),
			salt: new Uint8Array(32).fill(n),
		});
		const key = (label: { kind: "platform" | "securityKey"; rpId?: string }) => ({
			label: "",
			addedAt: 1,
			...label,
		});
		const asked = (get: ReturnType<typeof vi.fn>, call = 0) => {
			const { allowCredentials, extensions } = publicKeyArg(get, call);
			return {
				ids: allowCredentials.map((c: { id: Uint8Array }) => c.id[0]),
				salt: extensions.prf.eval.first[0],
			};
		};

		it("puts security keys before this machine's own", async () => {
			const api = stubCredentials();
			setWebauthnRpId(UNLOCK_RP_ID);
			const allow = [
				allowKey(slot(1), key({ kind: "platform", rpId: UNLOCK_RP_ID })),
				allowKey(slot(2), key({ kind: "securityKey", rpId: UNLOCK_RP_ID })),
			];
			await getPrfSecretAcrossRpIds(allow, allow[0]!.salt!, [UNLOCK_RP_ID]);

			expect(asked(api.get)).toEqual({ ids: [2, 1], salt: 2 });
		});

		it("puts the keys added under the rpID being asked for before the rest", async () => {
			const get = vi
				.fn(async () => credential({ prf: { results: { first: SECRET } } }))
				.mockRejectedValueOnce(Object.assign(new Error(""), { name: "NotAllowedError" }));
			stubCredentials({ get });
			setWebauthnRpId(UNLOCK_RP_ID);
			const allow = [
				allowKey(slot(1), key({ kind: "securityKey", rpId: OLD_UNLOCK_RP_ID })),
				allowKey(slot(2), undefined),
				allowKey(slot(3), key({ kind: "platform", rpId: UNLOCK_RP_ID })),
			];
			await getPrfSecretAcrossRpIds(allow, allow[0]!.salt!, [UNLOCK_RP_ID, OLD_UNLOCK_RP_ID]);

			expect(asked(get, 0)).toEqual({ ids: [3, 2, 1], salt: 3 });
			expect(asked(get, 1)).toEqual({ ids: [1, 2, 3], salt: 1 });
		});

		it("keeps the order of keys nothing tells apart", async () => {
			const api = stubCredentials();
			await getPrfSecretAcrossRpIds([slot(3), slot(1), slot(2)], slot(3).salt, [undefined]);

			expect(asked(api.get)).toEqual({ ids: [3, 1, 2], salt: 3 });
		});
	});
});

describe("how a key is reached", () => {
	const FIREFOX_ON_MAC =
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:162.0) Gecko/20100101 Firefox/162.0";
	const CHROME_ON_MAC =
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36";
	const slot = { credentialId: new Uint8Array([1]), salt: new Uint8Array(32) };
	const held = { ...slot, credentialId: new Uint8Array([0x42, 0x52, 0x4d, 0x55, 1]) };
	const label = (over: object) => ({ label: "", addedAt: 1, ...over });
	const SECURITY_KEY = label({ kind: "securityKey", roaming: true });

	async function transportsAsked(userAgent: string, ...keys: Parameters<typeof allowKey>[]) {
		const api = stubCredentials();
		vi.stubGlobal("navigator", { credentials: api, userAgent });
		await getPrfSecret(
			keys.map((k) => allowKey(...k)),
			slot.salt,
		);
		return publicKeyArg(api.get).allowCredentials.map(
			(c: { transports?: string[] }) => c.transports,
		);
	}

	it("says a security key is one, so the browser doesn't offer a QR code for it", async () => {
		for (const browser of [FIREFOX_ON_MAC, CHROME_ON_MAC]) {
			expect(await transportsAsked(browser, [slot, SECURITY_KEY])).toEqual([["usb", "nfc", "ble"]]);
		}
	});

	it("says nothing of a key that something else may have answered for, or that nothing describes", async () => {
		expect(
			await transportsAsked(
				FIREFOX_ON_MAC,
				[slot, label({ kind: "securityKey", roaming: false })],
				[slot, label({ kind: "securityKey" })],
				[slot, undefined],
			),
		).toEqual([undefined, undefined, undefined]);
	});

	it("says this machine's own key is one only to Firefox on a Mac, which would offer the QR code", async () => {
		const own = label({ kind: "platform", synced: false });
		const inBramble = label({ kind: "platform", synced: true });
		expect(await transportsAsked(FIREFOX_ON_MAC, [slot, own], [held, inBramble])).toEqual([
			["internal"],
			["internal"],
		]);
		expect(await transportsAsked(CHROME_ON_MAC, [slot, own], [held, inBramble])).toEqual([
			undefined,
			undefined,
		]);
	});

	it("leaves the QR code for a passkey Apple syncs, which an iPhone can answer for", async () => {
		expect(
			await transportsAsked(FIREFOX_ON_MAC, [slot, label({ kind: "platform", synced: true })]),
		).toEqual([undefined]);
	});

	it("asks a new security key for its secret as one", async () => {
		const create = vi.fn(async () =>
			credential({ prf: { enabled: true } }, UP_UV, "cross-platform"),
		);
		const api = stubCredentials({ create });
		await createPrfCredential("K");

		expect(publicKeyArg(api.get).allowCredentials[0].transports).toEqual(["usb", "nfc", "ble"]);
	});
});

describe("providers that cannot unlock the vault", () => {
	it("fails immediately when the provider reports prf disabled, without asking for a second tap", async () => {
		const create = vi.fn(async () => credential({ prf: { enabled: false } }));
		const api = stubCredentials({ create });

		await expect(createPrfCredential("Touch ID", { kind: "platform" })).rejects.toThrow(
			/choose iCloud Keychain or Windows Hello/,
		);
		expect(api.get).not.toHaveBeenCalled();
	});

	it("names the Windows version when Windows Hello returns no PRF (#336)", async () => {
		const windows =
			"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/150.0 Edg/150.0";
		for (const prf of [{ enabled: false }, {}]) {
			const create = vi.fn(async () => credential({ prf }));
			const get = vi.fn(async () => credential({}));
			vi.stubGlobal("navigator", { credentials: { create, get }, userAgent: windows });
			await expect(createPrfCredential("Windows Hello", { kind: "platform" })).rejects.toThrow(
				/needs Windows 11 version 25H2/,
			);
		}
	});

	it("names the security-key remedy on the security-key path", async () => {
		const create = vi.fn(async () => credential({ prf: { enabled: false } }));
		stubCredentials({ create });

		await expect(createPrfCredential("YubiKey", { kind: "securityKey" })).rejects.toThrow(
			/YubiKey 5\+/,
		);
	});

	it("names the macOS version when Firefox on a Mac returns no PRF", async () => {
		// Firefox reaches a key through Apple's API on a Mac, which reads its secret only from
		// macOS 26.4 (Mozilla bug 2036607). The UA cannot tell which macOS it is, so say what it needs.
		const create = vi.fn(async () => credential({ prf: { enabled: false } }));
		vi.stubGlobal("navigator", {
			credentials: { create, get: vi.fn() },
			userAgent:
				"Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:161.0) Gecko/20100101 Firefox/161.0",
		});

		await expect(createPrfCredential("YubiKey", { kind: "securityKey" })).rejects.toThrow(
			"Firefox on a Mac needs macOS 26.4 or later to unlock with a security key.",
		);
	});

	it("still takes a second tap when create is merely silent about prf", async () => {
		// An older key that ignores eval-at-create says nothing, rather than enabled: false.
		const create = vi.fn(async () => credential({}));
		const api = stubCredentials({ create });

		const result = await createPrfCredential("YubiKey", { kind: "securityKey" });
		expect(api.get).toHaveBeenCalledOnce();
		expect(result.hmacSecret).toEqual(new Uint8Array(SECRET));
	});
});

describe("cancellation copy", () => {
	it("does not tell a platform user about two taps, because registering is one", async () => {
		const create = vi.fn(async () => {
			throw Object.assign(new Error("cancelled"), { name: "NotAllowedError" });
		});
		stubCredentials({ create });

		await expect(createPrfCredential("Touch ID", { kind: "platform" })).rejects.toThrow(
			/cancelled or timed out\. Please try again\./,
		);
	});

	it("explains the two taps on the security-key path", async () => {
		const create = vi.fn(async () => {
			throw Object.assign(new Error("cancelled"), { name: "NotAllowedError" });
		});
		stubCredentials({ create });

		await expect(createPrfCredential("YubiKey", { kind: "securityKey" })).rejects.toThrow(
			/takes two taps/,
		);
	});
});

describe("synced flag", () => {
	it("reports a backed-up credential as synced (Apple Passwords)", async () => {
		const create = vi.fn(async () => credential({ prf: { results: { first: SECRET } } }, 0x10));
		stubCredentials({ create });

		expect((await createPrfCredential("Touch ID", { kind: "platform" })).synced).toBe(true);
	});

	it("reports a device-bound credential as not synced (Windows Hello)", async () => {
		const create = vi.fn(async () => credential({ prf: { results: { first: SECRET } } }, 0x00));
		stubCredentials({ create });

		expect((await createPrfCredential("Touch ID", { kind: "platform" })).synced).toBe(false);
	});

	it("does not claim synced when the response cannot report authenticator data", async () => {
		const create = vi.fn(async () => ({
			rawId: RAW_ID,
			response: {},
			getClientExtensionResults: () => ({ prf: { results: { first: SECRET } } }),
		}));
		stubCredentials({ create });

		expect((await createPrfCredential("Touch ID", { kind: "platform" })).synced).toBe(false);
	});
});

describe("passkey-provider interception", () => {
	it("runs both ceremonies inside the pauser, or the extension eats its own request", async () => {
		// Skipping this is why the spike first read as "no PRF support": an attached proxy
		// rejects an extension-originated request with "no resolvable tab origin".
		const create = vi.fn(async () => credential({ prf: { enabled: true } }));
		stubCredentials({ create });
		const order: string[] = [];
		setWebauthnInterceptionPauser(async (run) => {
			order.push("pause");
			try {
				return await run();
			} finally {
				order.push("resume");
			}
		});

		await createPrfCredential("Touch ID", { kind: "platform", rpId: "bramble.sh" });

		expect(order).toEqual(["pause", "resume", "pause", "resume"]);
	});
});

describe("a second request right after the first", () => {
	/** A page that loses focus to the system's key dialog, and a browser that refuses it until the
	 * dialog has gone, as Firefox does. */
	function pageBehindADialog() {
		const page = { focused: true, refocus: () => {} };
		vi.stubGlobal("document", { hasFocus: () => page.focused });
		const target = new EventTarget();
		vi.stubGlobal("window", target);
		page.refocus = () => {
			page.focused = true;
			target.dispatchEvent(new Event("focus"));
		};
		const refused = new DOMException(
			"CredentialsContainer request is not allowed.",
			"NotAllowedError",
		);
		const request = (answer: () => unknown) =>
			vi.fn(async () => {
				if (!page.focused) throw refused;
				page.focused = false;
				return answer();
			});
		return { page, request };
	}

	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	const read = () => credential({ prf: { results: { first: SECRET } } });

	it("waits for the page to have focus again before a new key's second tap", async () => {
		const { page, request } = pageBehindADialog();
		const api = stubCredentials({
			create: request(() => credential({ prf: { enabled: true } })),
			get: request(read),
		});
		const added = createPrfCredential("YubiKey", { kind: "securityKey" });
		await vi.advanceTimersByTimeAsync(300);
		expect(api.get).not.toHaveBeenCalled();

		page.refocus();
		await expect(added).resolves.toMatchObject({ uv: true });
		expect(api.get).toHaveBeenCalledOnce();
	});

	it("waits before asking under the next rpID too", async () => {
		const { page, request } = pageBehindADialog();
		const miss = new DOMException("nothing matched", "NotAllowedError");
		const answers = [() => Promise.reject(miss), read];
		const api = stubCredentials({ get: request(() => answers.shift()?.()) });
		const unlocked = getPrfSecretAcrossRpIds(
			[{ credentialId: new Uint8Array(RAW_ID) }],
			new Uint8Array(32),
			[UNLOCK_RP_ID, OLD_UNLOCK_RP_ID],
		);
		await vi.advanceTimersByTimeAsync(300);
		expect(api.get).toHaveBeenCalledOnce();

		page.refocus();
		await expect(unlocked).resolves.toMatchObject({ rpId: OLD_UNLOCK_RP_ID });
	});

	it("asks anyway when focus never comes back, so the browser has the last word", async () => {
		const { request } = pageBehindADialog();
		stubCredentials({
			create: request(() => credential({ prf: { enabled: true } })),
			get: request(read),
		});
		const added = expect(createPrfCredential("YubiKey", { kind: "securityKey" })).rejects.toThrow(
			/cancelled or timed out/,
		);
		await vi.advanceTimersByTimeAsync(60_000);
		await added;
	});

	it("doesn't hold up a request that follows no other", async () => {
		const { page } = pageBehindADialog();
		await vi.advanceTimersByTimeAsync(60_000);
		page.focused = false;
		const api = stubCredentials();
		await getPrfSecret([{ credentialId: new Uint8Array(RAW_ID) }], new Uint8Array(32));
		expect(api.get).toHaveBeenCalledOnce();
	});
});

describe("unlock failures across browsers", () => {
	it("explains that keys are per browser when nothing matched, while keys don't travel", async () => {
		setOverride("securityKeySync", false);
		// A vault synced between Chrome and Firefox holds slots under two different rpIDs, so
		// the local authenticator can match none of them. WebAuthn reports that identically to
		// a dismissed prompt, so the message has to cover both.
		const get = vi.fn(async () => {
			throw Object.assign(new Error(""), { name: "NotAllowedError" });
		});
		stubCredentials({ get });

		await expect(
			getPrfSecret([{ credentialId: new Uint8Array([9]) }], new Uint8Array(32), {
				forUnlock: true,
			}),
		).rejects.toThrow(/registered per browser/);
	});

	it("says a key from another device works once this one has synced, when keys travel", async () => {
		setOverride("securityKeySync", true);
		stubCredentials({
			get: vi.fn(async () => {
				throw Object.assign(new Error(""), { name: "NotAllowedError" });
			}),
		});

		await expect(
			getPrfSecret([{ credentialId: new Uint8Array([9]) }], new Uint8Array(32), {
				forUnlock: true,
			}),
		).rejects.toThrow(/synced while unlocked/);
	});

	it("points at Bramble Desktop when it holds the key, since a key removed there fails the same way", async () => {
		const get = vi.fn(async () => {
			throw Object.assign(new Error(""), { name: "NotAllowedError" });
		});
		stubCredentials({ get });
		const held = new Uint8Array([0x42, 0x52, 0x4d, 0x55, 1, 2, 3]);

		await expect(
			getPrfSecret([{ credentialId: held }], new Uint8Array(32), { forUnlock: true }),
		).rejects.toThrow(/removed .* in Bramble Desktop, remove it here too/);
	});

	it("leaves registration's fallback get alone, where a refusal means something else", async () => {
		// The credential was created moments earlier, so it will match; a NotAllowedError here
		// is a real cancellation and must not be dressed up as a cross-browser problem.
		const get = vi.fn(async () => {
			throw Object.assign(new Error("cancelled"), { name: "NotAllowedError" });
		});
		stubCredentials({ get });

		await expect(
			getPrfSecret([{ credentialId: new Uint8Array([9]) }], new Uint8Array(32)),
		).rejects.toThrow(/^cancelled$/);
	});

	it("treats a null credential on unlock the same way", async () => {
		const get = vi.fn(async () => null);
		stubCredentials({ get });

		await expect(
			getPrfSecret([{ credentialId: new Uint8Array([9]) }], new Uint8Array(32), {
				forUnlock: true,
			}),
		).rejects.toThrow(/No key was used to unlock/);
	});
});

// #364: Search refuses WebAuthn in a pop-out window, which is one of its tabs.
describe("a browser that refuses passkeys in this window", () => {
	const refused = () => new DOMException("Passkeys need a secure page.", "NotAllowedError");
	const IN_TOOLBAR = /only allows Tap to unlock from the Bramble icon/;

	it("says so on unlock, without asking under the other rpID", async () => {
		const get = vi.fn(async () => {
			throw refused();
		});
		stubCredentials({ get });
		const error = await getPrfSecretAcrossRpIds(
			[{ credentialId: new Uint8Array([9]) }],
			new Uint8Array(32),
			[undefined, "bramble.sh"],
		).catch((e) => e);
		expect(error.message).toMatch(IN_TOOLBAR);
		expect((error.cause as { name?: string })?.name).toBe("NotAllowedError");
		expect(get).toHaveBeenCalledOnce();
	});

	it("says so when adding a key", async () => {
		const create = vi.fn(async () => {
			throw refused();
		});
		stubCredentials({ create });
		await expect(createPrfCredential("Key", { kind: "securityKey" })).rejects.toThrow(IN_TOOLBAR);
	});
});

describe("rpID selection", () => {
	it("routes platform keys to the shared rpID and security keys to the implicit one, keys not travelling", () => {
		setOverride("securityKeySync", false);
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(rpIdFor("platform")).toBe(UNLOCK_RP_ID);
		expect(rpIdFor("securityKey")).toBeUndefined();
	});

	it("routes every new key to the shared rpID, Chrome's security keys included", () => {
		setOverride("securityKeySync", true);
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(rpIdFor("platform")).toBe(UNLOCK_RP_ID);
		expect(rpIdFor("securityKey")).toBe(UNLOCK_RP_ID);
	});

	it("reads a slot's rpID off its label, and Chrome's older security keys as the implicit one", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(slotRpId({ kind: "securityKey", rpId: UNLOCK_RP_ID })).toBe(UNLOCK_RP_ID);
		expect(slotRpId({ kind: "platform", rpId: OLD_UNLOCK_RP_ID })).toBe(OLD_UNLOCK_RP_ID);
		expect(slotRpId({ kind: "securityKey" })).toBeUndefined();
		expect(slotRpId({})).toBeUndefined();
		expect(slotRpId(undefined)).toBeNull();
	});

	it("reads a label from before rpIDs were recorded as the rpID of that time", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(slotRpId({ kind: "platform" })).toBe(OLD_UNLOCK_RP_ID);
		setWebauthnRpId(UNLOCK_RP_ID, { implicitUsable: false });
		expect(slotRpId({ kind: "securityKey" })).toBe(OLD_UNLOCK_RP_ID);
	});

	it("claims no rpID for such a label where the browser can claim none", () => {
		setWebauthnRpId(undefined);
		expect(slotRpId({ kind: "platform" })).toBeUndefined();
	});

	it("asks for an older key under its own rpID alone", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(unlockRpIdOrder([OLD_UNLOCK_RP_ID])).toEqual([OLD_UNLOCK_RP_ID]);
	});

	it("asks for the newest first in a vault with keys of every age", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(unlockRpIdOrder([undefined, OLD_UNLOCK_RP_ID, UNLOCK_RP_ID])).toEqual([
			UNLOCK_RP_ID,
			OLD_UNLOCK_RP_ID,
			undefined,
		]);
	});

	it("asks once when every slot says where it lives", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(unlockRpIdOrder([UNLOCK_RP_ID, UNLOCK_RP_ID])).toEqual([UNLOCK_RP_ID]);
		expect(unlockRpIdOrder([undefined])).toEqual([undefined]);
	});

	it("tries the shared rpID first in a vault holding both, then Chrome's older keys", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(unlockRpIdOrder([undefined, UNLOCK_RP_ID])).toEqual([UNLOCK_RP_ID, undefined]);
	});

	it("tries each for a slot nothing describes, the older one first: most such keys have it", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(unlockRpIdOrder([null])).toEqual([OLD_UNLOCK_RP_ID, UNLOCK_RP_ID, undefined]);
	});

	it("tries what a label names before guessing for a slot without one", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(unlockRpIdOrder([null, UNLOCK_RP_ID])).toEqual([
			UNLOCK_RP_ID,
			OLD_UNLOCK_RP_ID,
			undefined,
		]);
	});

	it("asks for a key a file names under either rpID, and no other", () => {
		setWebauthnRpId(UNLOCK_RP_ID, { implicitUsable: false });
		expect(askableRpId(UNLOCK_RP_ID)).toEqual({ rpId: UNLOCK_RP_ID });
		expect(askableRpId(OLD_UNLOCK_RP_ID)).toEqual({ rpId: OLD_UNLOCK_RP_ID });
		expect(askableRpId("www.bramble.sh")).toBeUndefined();
		setWebauthnRpId(undefined);
		expect(askableRpId(OLD_UNLOCK_RP_ID)).toBeUndefined();
	});

	it("never offers Firefox an rpID it is refused outright", () => {
		// Firefox rejects its own moz-extension:// origin as an RP with SecurityError - a hard
		// refusal, not a miss - so offering it is not a cheap wrong guess. It has no security keys
		// registered under an implicit rpID either, so there is nothing to lose by dropping it.
		setWebauthnRpId(UNLOCK_RP_ID, { implicitUsable: false });
		expect(unlockRpIdOrder([null])).toEqual([OLD_UNLOCK_RP_ID, UNLOCK_RP_ID]);
		expect(unlockRpIdOrder([UNLOCK_RP_ID])).toEqual([UNLOCK_RP_ID]);
	});

	it("falls back to the implicit rpID when no explicit one is installed", () => {
		// Otherwise a platform that installs nothing would be left with an empty candidate list
		// and could never unlock at all.
		setWebauthnRpId(undefined, { implicitUsable: false });
		expect(unlockRpIdOrder([null])).toEqual([undefined]);
	});

	it("never prompts twice for the same rpID when none is installed", () => {
		setWebauthnRpId(undefined);
		expect(unlockRpIdOrder([null])).toEqual([undefined]);
		expect(unlockRpIdOrder([undefined, null])).toEqual([undefined]);
	});
});

describe("unlocking across both rpIDs", () => {
	const ALLOW = [{ credentialId: new Uint8Array([9]) }];
	const SALT = new Uint8Array(32);
	const notAllowed = () => Object.assign(new Error(""), { name: "NotAllowedError" });

	/** get() that only answers for one rpID, as a real authenticator does. */
	function getForRpId(match: string | undefined) {
		return vi.fn(async (arg: { publicKey: { rpId?: string } }) => {
			if (arg.publicKey.rpId !== match) throw notAllowed();
			return credential({ prf: { results: { first: SECRET } } });
		});
	}

	it("falls through to the second rpID and reports which one worked", async () => {
		const get = getForRpId("bramble.sh");
		stubCredentials({ get });

		const r = await getPrfSecretAcrossRpIds(ALLOW, SALT, [undefined, "bramble.sh"]);
		expect(r.rpId).toBe("bramble.sh");
		expect(get).toHaveBeenCalledTimes(2);
	});

	it("stops at the first rpID that answers, so a single-kind vault costs one prompt", async () => {
		const get = getForRpId(undefined);
		stubCredentials({ get });

		const r = await getPrfSecretAcrossRpIds(ALLOW, SALT, [undefined, "bramble.sh"]);
		expect(r.rpId).toBeUndefined();
		expect(get).toHaveBeenCalledOnce();
	});

	it("does not blame the user for an intermediate miss", async () => {
		// The first rpID failing means "no credential here", not "you dismissed it". Surfacing
		// that would accuse the user of cancelling a prompt they are about to be shown.
		const get = getForRpId("bramble.sh");
		stubCredentials({ get });

		await getPrfSecretAcrossRpIds(ALLOW, SALT, [undefined, "bramble.sh"]);
		const firstCall = get.mock.calls[0]![0] as { publicKey: { rpId?: string } };
		expect(firstCall.publicKey.rpId).toBeUndefined();
	});

	it("says no key was used only once every rpID has been tried", async () => {
		const get = vi.fn(async () => {
			throw notAllowed();
		});
		stubCredentials({ get });

		await expect(getPrfSecretAcrossRpIds(ALLOW, SALT, [undefined, "bramble.sh"])).rejects.toThrow(
			/No key was used to unlock/,
		);
		expect(get).toHaveBeenCalledTimes(2);
	});

	it("rethrows a real fault immediately instead of burning the second prompt on it", async () => {
		// A detached passkey proxy or a dead authenticator is not "wrong rpID"; retrying would
		// show a second doomed prompt and then hide the actual cause behind the generic message.
		const get = vi.fn(async () => {
			throw Object.assign(new Error("proxy detached"), { name: "InvalidStateError" });
		});
		stubCredentials({ get });

		await expect(getPrfSecretAcrossRpIds(ALLOW, SALT, [undefined, "bramble.sh"])).rejects.toThrow(
			/proxy detached/,
		);
		expect(get).toHaveBeenCalledOnce();
	});

	it("asks nothing more once the app calls the request off, and asks as before the next time", async () => {
		const get = getForRpId("bramble.sh");
		stubCredentials({ get });

		const calledOff = getPrfSecretAcrossRpIds(ALLOW, SALT, [undefined, "bramble.sh"]);
		stopAskingForKeys();
		await expect(calledOff).rejects.toMatchObject({ name: "NotAllowedError" });
		expect(get).toHaveBeenCalledOnce();

		const next = await getPrfSecretAcrossRpIds(ALLOW, SALT, [undefined, "bramble.sh"]);
		expect(next.rpId).toBe("bramble.sh");
	});

	it("handles a single candidate", async () => {
		const get = getForRpId(undefined);
		stubCredentials({ get });

		const r = await getPrfSecretAcrossRpIds(ALLOW, SALT, [undefined]);
		expect(r.rpId).toBeUndefined();
	});
});

describe("whether webauthn unlock is offerable at all", () => {
	it("is off when no rpID is usable, so old Firefox hides instead of failing", () => {
		// Firefox refuses its own moz-extension:// origin as an RP, and only learned to claim one
		// from host_permissions in 150. The manifest supports 128+, so those users exist and would
		// otherwise get "The operation is insecure" on every tap. The shell installs no rpID there.
		setWebauthnRpId(undefined, { implicitUsable: false });
		expect(webauthnUnlockPossible()).toBe(false);
	});

	it("is on for Firefox 150+, which can claim the shared rpID", () => {
		setWebauthnRpId("bramble.sh", { implicitUsable: false });
		expect(webauthnUnlockPossible()).toBe(true);
	});

	it("is on for Chromium, whose implicit rpID works even with no explicit one", () => {
		setWebauthnRpId(undefined, { implicitUsable: true });
		expect(webauthnUnlockPossible()).toBe(true);
	});
});

// A key computes a different secret with and without its PIN, so a key added without one stops
// unlocking once a PIN is set. New keys therefore always use theirs. See
// docs/security-keys-desktop-firefox.md, "Keys use their PIN".
describe("new security keys use their PIN", () => {
	/** create() without a secret, so the second ceremony runs and its flags decide. */
	function twoTaps(getFlags = UP_UV) {
		const create = vi.fn(async () => credential({ prf: { enabled: true } }));
		const get = vi.fn(async () => credential({ prf: { results: { first: SECRET } } }, getFlags));
		return stubCredentials({ create, get });
	}

	it("asks a security key for its PIN when it is added", async () => {
		const api = twoTaps();
		await createPrfCredential("YubiKey", { kind: "securityKey" });

		expect(publicKeyArg(api.create).authenticatorSelection).toEqual({
			authenticatorAttachment: "cross-platform",
			residentKey: "discouraged",
			userVerification: "required",
		});
		expect(publicKeyArg(api.get).userVerification).toBe("required");
	});

	it("refuses a security key whose read skipped the PIN", async () => {
		twoTaps(0x01);
		await expect(createPrfCredential("YubiKey", { kind: "securityKey" })).rejects.toThrow(
			"This key didn't ask for its PIN, so it can't unlock your vault. Try again and enter its PIN.",
		);
	});

	it("reports uv from the read that produced the secret", async () => {
		twoTaps(UP_UV);
		expect((await createPrfCredential("YubiKey", { kind: "securityKey" })).uv).toBe(true);
	});

	/** A read that carries the secret but no response to take flags from. */
	const bareRead = () =>
		vi.fn(async () => ({
			rawId: RAW_ID,
			getClientExtensionResults: () => ({ prf: { results: { first: SECRET } } }),
		}));

	it("takes the secret from a read with no authenticator data, as not verified", async () => {
		stubCredentials({ get: bareRead() });
		const got = await getPrfSecret([{ credentialId: new Uint8Array([1]) }], new Uint8Array(32));
		expect(got.hmacSecret).toEqual(new Uint8Array(SECRET));
		expect(got.uv).toBe(false);
	});

	it("refuses a security key whose read has no authenticator data to show its PIN", async () => {
		stubCredentials({
			create: vi.fn(async () => credential({ prf: { enabled: true } })),
			get: bareRead(),
		});
		await expect(createPrfCredential("YubiKey", { kind: "securityKey" })).rejects.toThrow(
			"This key didn't ask for its PIN, so it can't unlock your vault. Try again and enter its PIN.",
		);
	});

	it("registers a security key under the shared rpID whether or not the implicit one works", async () => {
		setOverride("securityKeySync", true);
		setWebauthnRpId("bramble.sh", { implicitUsable: false });
		const firefox = twoTaps();
		await createPrfCredential("YubiKey", { kind: "securityKey" });
		expect(publicKeyArg(firefox.create).rp.id).toBe("bramble.sh");
		expect(publicKeyArg(firefox.get).rpId).toBe("bramble.sh");

		setWebauthnRpId("bramble.sh", { implicitUsable: true });
		const chromium = twoTaps();
		await createPrfCredential("YubiKey", { kind: "securityKey" });
		expect(publicKeyArg(chromium.create).rp.id).toBe("bramble.sh");
		expect(publicKeyArg(chromium.get).rpId).toBe("bramble.sh");
	});

	it("tells the browser which keys the vault already has", async () => {
		const api = twoTaps();
		const known = new Uint8Array([4, 2]);
		await createPrfCredential("YubiKey", { kind: "securityKey", exclude: [known] });
		expect(publicKeyArg(api.create).excludeCredentials).toEqual([
			{ type: "public-key", id: known },
		]);
	});

	it("says a key is already added when the browser refuses it as one the vault has", async () => {
		stubCredentials({
			create: vi.fn(async () => {
				throw new DOMException("excluded", "InvalidStateError");
			}),
		});
		const added = await createPrfCredential("YubiKey", { kind: "securityKey" }).catch((e) => e);
		expect(added).toBeInstanceOf(SecurityKeyError);
		expect(added).toMatchObject({ trouble: "already-added" });
	});

	it("passes the requested userVerification to get", async () => {
		const api = stubCredentials();
		await getPrfSecret([{ credentialId: new Uint8Array([1]) }], new Uint8Array(32), {
			userVerification: "discouraged",
		});
		expect(publicKeyArg(api.get).userVerification).toBe("discouraged");
	});

	it("routes ceremonies through an installed backend", async () => {
		vi.stubGlobal("navigator", {
			credentials: {
				create: () => {
					throw new Error("navigator.credentials must not be touched");
				},
				get: () => {
					throw new Error("navigator.credentials must not be touched");
				},
			},
		});
		const fake = {
			create: vi.fn(async () => ({
				rawId: new Uint8Array([9]),
				prfEnabled: true,
				uv: true,
				synced: false,
			})),
			get: vi.fn(async () => ({
				rawId: new Uint8Array([9]),
				prfFirst: new Uint8Array(32).fill(3),
				uv: true,
			})),
		} satisfies WebauthnBackend;
		setWebauthnBackend(fake);

		const made = await createPrfCredential("YubiKey", { kind: "securityKey" });

		expect(fake.create).toHaveBeenCalledOnce();
		expect(fake.create).toHaveBeenCalledWith(
			expect.objectContaining({
				userName: "YubiKey",
				selection: {
					authenticatorAttachment: "cross-platform",
					residentKey: "discouraged",
					userVerification: "required",
				},
			}),
		);
		expect(fake.get).toHaveBeenCalledOnce();
		expect(fake.get).toHaveBeenCalledWith(
			expect.objectContaining({ userVerification: "required" }),
		);
		expect(made).toMatchObject({ credentialId: new Uint8Array([9]), uv: true, synced: false });
		expect(made.hmacSecret).toEqual(new Uint8Array(32).fill(3));
	});
});

// The desktop app takes a key's PIN in its own field and sends it with the request; browsers ask
// for it themselves and never see one. See docs/security-keys-desktop-firefox.md, section 5.
describe("a PIN typed into Bramble", () => {
	function fakeBackend() {
		const fake = {
			create: vi.fn(async () => ({
				rawId: new Uint8Array([9]),
				prfFirst: new Uint8Array(32).fill(3),
				uv: true,
				synced: false,
			})),
			get: vi.fn(async () => ({
				rawId: new Uint8Array([9]),
				prfFirst: new Uint8Array(32).fill(3),
				uv: true,
			})),
		} satisfies WebauthnBackend;
		setWebauthnBackend(fake);
		return fake;
	}

	it("goes to the backend with the key it adds", async () => {
		const fake = fakeBackend();
		await createPrfCredential("YubiKey", { kind: "securityKey", pin: "1234" });
		expect(fake.create).toHaveBeenCalledWith(expect.objectContaining({ pin: "1234" }));

		await createPrfCredential("YubiKey", { kind: "securityKey", newPin: "4321" });
		expect(fake.create).toHaveBeenLastCalledWith(expect.objectContaining({ newPin: "4321" }));
	});

	it("goes to the backend with an unlock", async () => {
		const fake = fakeBackend();
		await getPrfSecretAcrossRpIds(
			[{ credentialId: new Uint8Array([9]) }],
			new Uint8Array(32),
			["bramble.sh"],
			"required",
			"1234",
		);
		expect(fake.get).toHaveBeenCalledWith(
			expect.objectContaining({ pin: "1234", userVerification: "required" }),
		);
	});

	it("is never sent when nobody typed one", async () => {
		const fake = fakeBackend();
		await getPrfSecret([{ credentialId: new Uint8Array([9]) }], new Uint8Array(32));
		expect(fake.get.mock.calls[0]).toEqual([
			expect.not.objectContaining({ pin: expect.anything() }),
		]);
	});
});

// The desktop words its own errors; it reads which WebAuthn failure was behind core's message.
describe("the WebAuthn error behind an explanation", () => {
	it("is kept as the cause when adding a key is cancelled or times out", async () => {
		const create = vi.fn(async () => {
			throw new DOMException("cancelled", "NotAllowedError");
		});
		stubCredentials({ create });
		const error = await createPrfCredential("YubiKey", { kind: "securityKey" }).catch((e) => e);
		expect((error.cause as { name?: string })?.name).toBe("NotAllowedError");
	});

	it("is kept as the cause when no key answers an unlock", async () => {
		const get = vi.fn(async () => {
			throw new DOMException("nothing", "NotAllowedError");
		});
		stubCredentials({ get });
		const error = await getPrfSecret([{ credentialId: new Uint8Array([1]) }], new Uint8Array(32), {
			forUnlock: true,
		}).catch((e) => e);
		expect((error.cause as { name?: string })?.name).toBe("NotAllowedError");
	});

	it("tells someone adding a key that it needs a PIN", async () => {
		// A key with no PIN yet may be refused by a browser that cannot set one (Firefox on Linux).
		const create = vi.fn(async () => {
			throw new DOMException("cancelled", "NotAllowedError");
		});
		stubCredentials({ create });
		await expect(createPrfCredential("YubiKey", { kind: "securityKey" })).rejects.toThrow(
			/needs a PIN/,
		);
	});
});
