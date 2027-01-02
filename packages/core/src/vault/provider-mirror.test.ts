import { describe, expect, it } from "vitest";
import type { IndexEntry } from "../adapters/autofill";
import { buildProviderMirror } from "./provider-mirror";

function login(over: Partial<IndexEntry> = {}): IndexEntry {
	return {
		type: "login",
		id: "e1",
		name: "GitHub",
		username: "me@example.com",
		password: "pw",
		hostnames: ["www.github.com", "gist.github.com"],
		...over,
	} as IndexEntry;
}

const passkey = (rpId: string) => ({
	credentialId: `${rpId}-id`,
	rpId,
	userName: "me",
	userHandle: "dXNlcg",
	privateKey: "sk",
	alg: -7,
	publicKeyCose: "pk",
	signCount: 0,
	createdAt: 0,
});

describe("buildProviderMirror", () => {
	it("publishes a code identity per host for logins with a TOTP key", () => {
		const m = buildProviderMirror([login({ totp: "JBSWY3DPEHPK3PXP" })], { quickType: true });
		expect(m.oneTimeCodeIdentities).toEqual([
			{ recordId: "e1", label: "me@example.com", service: "github.com" },
			{ recordId: "e1", label: "me@example.com", service: "gist.github.com" },
		]);
		expect(m.identities.map((i) => i.service)).toEqual(["github.com", "gist.github.com"]);
		expect(m.credentials[0]?.totp).toBe("JBSWY3DPEHPK3PXP");
	});

	// macOS shows a site's highest-ranked login under the field and folds the rest away.
	it("ranks a site's logins and codes by when each was last used, the latest highest", () => {
		const m = buildProviderMirror(
			[
				login({ id: "old", lastUsedAt: 1_000_000 } as Partial<IndexEntry>),
				login({ id: "new", lastUsedAt: 5_000_000, totp: "X" } as Partial<IndexEntry>),
				login({ id: "never" }),
			],
			{ quickType: true },
		);
		const rank = (id: string) => m.identities.find((i) => i.recordId === id)?.rank;
		expect(rank("new")).toBe(5000);
		expect(rank("old")).toBe(1000);
		expect(rank("never")).toBeUndefined();
		expect(m.oneTimeCodeIdentities.find((i) => i.recordId === "new")?.rank).toBe(5000);
	});

	it("emits no QuickType identities without the opt-in, but always the passkey ones", () => {
		const m = buildProviderMirror(
			[login({ totp: "X", passkeys: [passkey("github.com")] } as Partial<IndexEntry>)],
			{ quickType: false },
		);
		expect(m.identities).toEqual([]);
		expect(m.oneTimeCodeIdentities).toEqual([]);
		expect(m.passkeyIdentities.map((p) => p.rpId)).toEqual(["github.com"]);
	});

	it("never mirrors a bramble.sh passkey", () => {
		const m = buildProviderMirror(
			[login({ passkeys: [passkey("bramble.sh"), passkey("github.com")] } as Partial<IndexEntry>)],
			{ quickType: true },
		);
		expect(m.passkeys.map((p) => p.rpId)).toEqual(["github.com"]);
		expect(m.passkeyIdentities.map((p) => p.rpId)).toEqual(["github.com"]);
	});

	// Bramble Desktop from before the unlock keys' own rpID saves one as an ordinary login, and the
	// browser it unlocks may have no other way in once that Mac updates.
	it("mirrors an unlock key kept on a login for the Mac alone, and never an older one", () => {
		const kept = login({
			passkeys: [passkey("unlock.bramble.sh"), passkey("bramble.sh")],
		} as Partial<IndexEntry>);
		const mac = buildProviderMirror([kept], { quickType: false, includeUnlockKeys: true });
		expect(mac.passkeys.map((p) => p.rpId)).toEqual(["unlock.bramble.sh"]);
		expect(mac.passkeyIdentities.map((p) => p.rpId)).toEqual(["unlock.bramble.sh"]);
		expect(buildProviderMirror([kept], { quickType: false }).passkeys).toEqual([]);
	});

	// The AutoFill extensions read the list as a whole: one number they can't would lose them all.
	it("leaves out a passkey whose algorithm no signer can read, and keeps the others", () => {
		const algs = [2 ** 31, 4_294_967_289, 1.5, 1e300, Number.NaN];
		const passkeys = [
			...algs.map((alg) => ({ ...passkey("bad.test"), alg })),
			{ ...passkey("ed.test"), alg: -8 },
			passkey("github.com"),
		];
		const m = buildProviderMirror([login({ passkeys } as Partial<IndexEntry>)], {
			quickType: true,
		});
		expect(m.passkeys.map((p) => p.rpId)).toEqual(["ed.test", "github.com"]);
		expect(m.passkeyIdentities.map((p) => p.rpId)).toEqual(["ed.test", "github.com"]);
	});

	it("gives no rank to a login last used at a time no clock tells", () => {
		const m = buildProviderMirror([login({ lastUsedAt: 1e300 } as Partial<IndexEntry>)], {
			quickType: true,
		});
		expect(m.identities[0]).not.toHaveProperty("rank");
	});

	it("keeps a passkey-only login's passkeys and lists no password for it", () => {
		const m = buildProviderMirror(
			[login({ password: "", passkeys: [passkey("github.com")] } as Partial<IndexEntry>)],
			{ quickType: true },
		);
		expect(m.credentials).toEqual([]);
		expect(m.passkeys).toHaveLength(1);
	});

	it("serves unlock keys only when the platform asks, without the reserved-rpID filter", () => {
		const unlock = {
			type: "unlock-key",
			id: "u",
			passkey: passkey("bramble.sh"),
		} as unknown as IndexEntry;
		const mac = buildProviderMirror([login(), unlock], {
			quickType: false,
			includeUnlockKeys: true,
		});
		expect(mac.passkeys.map((p) => p.rpId)).toEqual(["bramble.sh"]);
		expect(mac.passkeyIdentities.map((p) => p.rpId)).toEqual(["bramble.sh"]);
		const unreadable = { ...unlock, passkey: { ...passkey("bramble.sh"), alg: 2 ** 31 } };
		const without = buildProviderMirror([unreadable as IndexEntry, unlock], {
			quickType: false,
			includeUnlockKeys: true,
		});
		expect(without.passkeys).toHaveLength(1);
		const phone = buildProviderMirror([login(), unlock], { quickType: false });
		expect(phone.passkeys).toEqual([]);
	});

	describe("for iOS Insert", () => {
		it("carries a login's custom fields by their names, and none when it has none", () => {
			const m = buildProviderMirror(
				[
					login({
						customFields: [
							{ key: "PIN", value: "1234" },
							{ key: "Empty", value: " " },
						],
					} as Partial<IndexEntry>),
					login({ id: "e2" }),
				],
				{ quickType: false },
			);
			expect(m.credentials[0]?.fields).toEqual([{ key: "custom", value: "1234", label: "PIN" }]);
			expect(m.credentials[1]).not.toHaveProperty("fields");
		});

		it("lists a card's values, its expiry as MM/YY, and leaves out what is blank", () => {
			const card = {
				type: "card",
				id: "c1",
				name: "Visa",
				cardholderName: "Ada Lovelace",
				number: "4111111111111111",
				expMonth: "4",
				expYear: "2029",
				cvv: "",
			} as IndexEntry;
			expect(buildProviderMirror([card], { quickType: false }).items).toEqual([
				{
					recordId: "c1",
					kind: "card",
					name: "Visa",
					fields: [
						{ key: "cardholder", value: "Ada Lovelace" },
						{ key: "number", value: "4111111111111111" },
						{ key: "expiry", value: "04/29" },
					],
				},
			]);
		});

		it("lists an identity's name whole and its street on one line", () => {
			const person = {
				type: "identity",
				id: "i1",
				name: "Me",
				person: { first: "Ada", last: "Lovelace" },
				email: "ada@example.com",
				address: { street: "12 Main St\nApt 4", city: "London", country: "GB" },
				birthday: "1815-12-10",
			} as IndexEntry;
			const [item] = buildProviderMirror([person], { quickType: false }).items;
			expect(item?.kind).toBe("identity");
			expect(item?.fields).toEqual([
				{ key: "name", value: "Ada Lovelace" },
				{ key: "email", value: "ada@example.com" },
				{ key: "street", value: "12 Main St, Apt 4" },
				{ key: "city", value: "London" },
				{ key: "country", value: "GB" },
				{ key: "birthday", value: "1815-12-10" },
			]);
		});

		it("leaves out an item with nothing to insert, and never lists a login as one", () => {
			const empty = { type: "identity", id: "i2", name: "Blank" } as IndexEntry;
			expect(buildProviderMirror([empty, login()], { quickType: false }).items).toEqual([]);
		});
	});
});
