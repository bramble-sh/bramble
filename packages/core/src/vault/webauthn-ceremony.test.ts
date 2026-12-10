import { afterEach, describe, expect, it, vi } from "vitest";
import { SecurityKeyError } from "../adapters/security-key";
import {
	browserBackend,
	createPrfCredential,
	getPrfSecret,
	getPrfSecretAcrossRpIds,
	rpIdFor,
	setWebauthnBackend,
	setWebauthnInterceptionPauser,
	setWebauthnRpId,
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
function credential(ext: ExtResults, flags = UP_UV) {
	return {
		rawId: RAW_ID,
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
		expect(selection.authenticatorAttachment).toBeUndefined();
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

	it("leaves security keys on the implicit rpID even once a shared one is installed", async () => {
		// Moving them would invalidate every already-registered key, and buys nothing: Firefox
		// has no PRF for external keys, so there is no roaming to gain.
		const api = stubCredentials();
		setWebauthnRpId("bramble.sh");
		await createPrfCredential("YubiKey", { kind: "securityKey" });

		expect(publicKeyArg(api.create).rp).toEqual({ name: "Vault" });
	});

	it("translates an old browser's refusal without naming only one of them", async () => {
		const create = vi.fn(async () => {
			throw Object.assign(new Error("The operation is insecure."), { name: "SecurityError" });
		});
		stubCredentials({ create });
		setWebauthnRpId("bramble.sh");

		await expect(createPrfCredential("Touch ID", { kind: "platform" })).rejects.toThrow(
			/Chrome 122 or Firefox 150/,
		);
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

describe("unlock failures across browsers", () => {
	it("explains that keys are per browser when nothing matched", async () => {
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
		).rejects.toThrow(/registered per browser/);
	});
});

describe("rpID selection", () => {
	it("routes platform keys to the shared rpID and security keys to the implicit one", () => {
		setWebauthnRpId("bramble.sh");
		expect(rpIdFor("platform")).toBe("bramble.sh");
		expect(rpIdFor("securityKey")).toBeUndefined();
	});

	it("tries the platform rpID first when this device registered a platform key", () => {
		setWebauthnRpId("bramble.sh");
		expect(unlockRpIdOrder(true)).toEqual(["bramble.sh", undefined]);
	});

	it("tries the implicit rpID first otherwise, so existing security-key users keep one prompt", () => {
		setWebauthnRpId("bramble.sh");
		expect(unlockRpIdOrder(false)).toEqual([undefined, "bramble.sh"]);
	});

	it("never offers Firefox an rpID it is refused outright", () => {
		// Firefox rejects its own moz-extension:// origin as an RP with SecurityError - a hard
		// refusal, not a miss - so offering it is not a cheap wrong guess. It has no security keys
		// registered under an implicit rpID either, so there is nothing to lose by dropping it.
		setWebauthnRpId("bramble.sh", { implicitUsable: false });
		expect(unlockRpIdOrder(true)).toEqual(["bramble.sh"]);
		expect(unlockRpIdOrder(false)).toEqual(["bramble.sh"]);
	});

	it("still offers the implicit rpID where it works, for existing security keys", () => {
		setWebauthnRpId("bramble.sh", { implicitUsable: true });
		expect(unlockRpIdOrder(false)).toEqual([undefined, "bramble.sh"]);
	});

	it("falls back to the implicit rpID when no explicit one is installed", () => {
		// Otherwise a platform that installs nothing would be left with an empty candidate list
		// and could never unlock at all.
		setWebauthnRpId(undefined, { implicitUsable: false });
		expect(unlockRpIdOrder(true)).toEqual([undefined]);
	});

	it("never prompts twice for the same rpID when none is installed", () => {
		// Mobile and desktop install nothing; both entries would collapse to undefined.
		setWebauthnRpId(undefined);
		expect(unlockRpIdOrder(true)).toEqual([undefined]);
		expect(unlockRpIdOrder(false)).toEqual([undefined]);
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

	it("reports the cross-browser message only once every rpID has been tried", async () => {
		const get = vi.fn(async () => {
			throw notAllowed();
		});
		stubCredentials({ get });

		await expect(getPrfSecretAcrossRpIds(ALLOW, SALT, [undefined, "bramble.sh"])).rejects.toThrow(
			/registered per browser/,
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

	it("handles a single candidate, which is every non-extension platform", async () => {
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

	it("registers a security key under the shared rpID where the implicit one is unusable", async () => {
		setWebauthnRpId("bramble.sh", { implicitUsable: false });
		const firefox = twoTaps();
		await createPrfCredential("YubiKey", { kind: "securityKey" });
		expect(publicKeyArg(firefox.create).rp.id).toBe("bramble.sh");
		expect(publicKeyArg(firefox.get).rpId).toBe("bramble.sh");

		setWebauthnRpId("bramble.sh", { implicitUsable: true });
		const chromium = twoTaps();
		await createPrfCredential("YubiKey", { kind: "securityKey" });
		expect(publicKeyArg(chromium.create).rp.id).toBeUndefined();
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
				selection: { residentKey: "discouraged", userVerification: "required" },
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
