import { describe, expect, it } from "vitest";
import type { Entry, EntryData, LoginEntryData, LoginRisk } from "../hooks/useVault";
import { withPartStamps } from "../vault/parts";
import { acceptedRisks, acceptRisks } from "../vault/risk-acceptance";
import type { EncryptedEntry } from "../vault-format";
import { isAncestor, nextCausal, type Versioned } from "./causal";
import {
	COMBINE_RULES_VERSION,
	type CombineCrypto,
	type Combined,
	combinePayload,
	combineSiblings,
	type Sibling,
} from "./combine";
import type { Hlc } from "./hlc";
import { mergeEntriesPayload } from "./vault-merge";

const at = (wall: number, node: string): Hlc => ({ wall, counter: 0, node });

function envelope(id: string, version: Versioned): EncryptedEntry {
	return {
		id,
		wrappedDek: "w",
		dekIv: "d",
		ciphertext: "c",
		iv: "i",
		...version,
	} as EncryptedEntry;
}

/** A first version written by a build that records histories and part stamps. */
function created(data: EntryData, stamp: Hlc): Sibling {
	const causal = nextCausal({ hlc: stamp, bases: [], held: [] });
	const withStamps = withPartStamps({ id: "e", ...data } as Entry, undefined, stamp);
	return { envelope: envelope("e", { hlc: stamp, ...causal }), data: withStamps };
}

/** A version an older build wrote: no history, no part stamps. */
function legacy(data: EntryData, stamp: Hlc): Sibling {
	return { envelope: envelope("e", { hlc: stamp }), data: { ...data } };
}

/** A Phase A build's edit: it keeps a history but copies the part-stamp fields verbatim (stale). */
function phaseAEdit(prev: Sibling, changes: Record<string, unknown>, stamp: Hlc): Sibling {
	const causal = nextCausal({ hlc: stamp, bases: [prev.envelope], held: [prev.envelope] });
	const data = { ...prev.data, ...changes } as Record<string, unknown>;
	for (const [k, v] of Object.entries(changes)) if (v === undefined) delete data[k];
	return { envelope: envelope("e", { hlc: stamp, ...causal }), data: data as unknown as EntryData };
}

/** An edit of `prev` at `stamp`, the way EntryMutations writes one. */
function edit(prev: Sibling, changes: Record<string, unknown>, stamp: Hlc): Sibling {
	const causal = nextCausal({ hlc: stamp, bases: [prev.envelope], held: [prev.envelope] });
	const next = { ...prev.data, ...changes } as Entry;
	for (const [k, v] of Object.entries(changes)) if (v === undefined) delete (next as never)[k];
	const data = withPartStamps(
		{ ...next, id: "e" },
		{ data: prev.data, version: prev.envelope },
		stamp,
	);
	return { envelope: envelope("e", { hlc: stamp, ...causal }), data };
}

/** A "keep" resolution of `kept` over `dropped`, the way EntryMutations.resolve writes one. */
function resolveKeep(kept: Sibling, dropped: Sibling[], stamp: Hlc): Sibling {
	const bases = [kept.envelope, ...dropped.map((d) => d.envelope)];
	const causal = nextCausal({ hlc: stamp, bases, held: bases });
	const data = withPartStamps(
		{ ...kept.data, id: "e" } as Entry,
		{ data: kept.data, version: kept.envelope },
		stamp,
		dropped.map((d) => d.data),
	);
	return { envelope: envelope("e", { hlc: stamp, ...causal }), data };
}

const login = (over: Record<string, unknown> = {}): EntryData =>
	({ type: "login", name: "GitHub", urls: [], username: "u", password: "p", ...over }) as EntryData;
const as = (c: Combined | null) => c?.data as Record<string, unknown> | undefined;

describe("combineSiblings", () => {
	const base = created(login({ notes: "n0" }), at(10, "a"));

	it("password on one side, notes on the other: combines", async () => {
		const x = edit(base, { password: "px" }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		const c = await combineSiblings([x, y]);
		expect(as(c)).toMatchObject({ password: "px", notes: "ny", username: "u" });
		expect(c!.replaces).toEqual([y.envelope, x.envelope]);
		expect(c!.data.partStampsAt).toEqual(c!.hlc);
	});

	it("both changed the password: no combine", async () => {
		const x = edit(base, { password: "px" }, at(20, "a"));
		const y = edit(base, { password: "py" }, at(30, "b"));
		expect(await combineSiblings([x, y])).toBeNull();
	});

	it("username on one, password on the other: no combine", async () => {
		const x = edit(base, { username: "ux" }, at(20, "a"));
		const y = edit(base, { password: "py" }, at(30, "b"));
		expect(await combineSiblings([x, y])).toBeNull();
	});

	it("archive on one, edit on the other: combines archived", async () => {
		const x = edit(base, { archivedAt: 20 }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		expect(as(await combineSiblings([x, y]))).toMatchObject({ archivedAt: 20, notes: "ny" });
	});

	it("both add the same tag in different case: one tag, the higher stamp's spelling", async () => {
		const x = edit(base, { tags: ["work"] }, at(20, "a"));
		const y = edit(base, { tags: ["Work"] }, at(30, "b"));
		expect(as(await combineSiblings([x, y]))?.tags).toEqual(["Work"]);
	});

	it("a removal the other side saw wins; an addition it never saw doesn't lose", async () => {
		const tagged = edit(base, { tags: ["a", "b"] }, at(15, "a"));
		const x = edit(tagged, { tags: ["b"] }, at(20, "a"));
		const y = edit(tagged, { tags: ["a", "b", "c"] }, at(30, "b"));
		expect(as(await combineSiblings([x, y]))?.tags).toEqual(["b", "c"]);
	});

	it("a re-added item survives a concurrent removal", async () => {
		const tagged = edit(base, { tags: ["a"] }, at(15, "a"));
		const x = edit(tagged, { tags: undefined }, at(20, "a"));
		const removed = edit(tagged, { tags: undefined }, at(25, "b"));
		const y = edit(removed, { tags: ["a"] }, at(30, "b"));
		expect(as(await combineSiblings([x, y]))?.tags).toEqual(["a"]);
	});

	// The user kept one version over another; an edit of the dropped one that never saw the
	// resolution must not bring the dropped value back.
	it("a resolution's choice survives a combine with an edit of the version it dropped", async () => {
		const dropped = edit(base, { notes: "nx" }, at(20, "a"));
		const kept = edit(base, { password: "py" }, at(30, "b"));
		const resolved = resolveKeep(kept, [dropped], at(40, "b"));
		const later = edit(dropped, { name: "nz" }, at(50, "a"));
		expect(as(await combineSiblings([resolved, later]))).toMatchObject({
			notes: "n0",
			password: "py",
			name: "nz",
		});
	});

	it("a tag a resolution kept survives a combine with an edit of the version that removed it", async () => {
		const tagged = edit(base, { tags: ["a"] }, at(15, "a"));
		const dropped = edit(tagged, { tags: undefined }, at(20, "a"));
		const kept = edit(tagged, { password: "py" }, at(30, "b"));
		const resolved = resolveKeep(kept, [dropped], at(40, "b"));
		const later = edit(dropped, { name: "nz" }, at(50, "a"));
		expect(as(await combineSiblings([resolved, later]))?.tags).toEqual(["a"]);
	});

	// Each side's stamp for the part is in the other's history, yet the values differ: only a write
	// that kept a value without restamping it gets here, and the higher stamp isn't the answer.
	it("both sides saw each other's change to a part yet differ: no combine", async () => {
		const named = created(login({ name: "n1" }), at(10, "laptop"));
		const renamed = edit(named, { name: "n3" }, at(20, "laptop"));
		const later = edit(renamed, { notes: "tab" }, at(30, "tablet"));
		const renamedAgain = edit(renamed, { name: "n6" }, at(40, "laptop"));
		const tomb = {
			hlc: at(50, "laptop"),
			...nextCausal({
				hlc: at(50, "laptop"),
				bases: [renamedAgain.envelope],
				held: [renamedAgain.envelope],
			}),
		};
		const phone = edit(named, { password: "p9" }, at(45, "phone"));
		// Kept over the delete without restamping what it kept.
		const kHlc = at(60, "laptop");
		const kept: Sibling = {
			envelope: envelope("e", {
				hlc: kHlc,
				...nextCausal({ hlc: kHlc, bases: [phone.envelope, tomb], held: [phone.envelope, tomb] }),
			}),
			data: withPartStamps(
				{ ...phone.data, id: "e" } as Entry,
				{ data: phone.data, version: phone.envelope },
				kHlc,
			),
		};
		expect(await combineSiblings([kept, later])).toBeNull();
	});

	it("a value an older build cleared stays cleared under a newer build's edit", async () => {
		const withNotes = created(login({ notes: "recovery codes" }), at(10, "laptop"));
		const cleared = phaseAEdit(withNotes, { notes: undefined }, at(20, "tablet"));
		const renamed = edit(cleared, { name: "renamed" }, at(30, "laptop"));
		const other = edit(withNotes, { urls: ["https://example.com"] }, at(25, "phone"));
		const c = await combineSiblings([renamed, other]);
		expect(as(c)?.notes).toBeUndefined();
		expect(as(c)).toMatchObject({ name: "renamed", urls: ["https://example.com"] });
	});

	// An older build's item can't be told apart from one the other side removed: it carries no
	// stamp of its own.
	it("an older build's version holding an item the other side lacks: no combine", async () => {
		const both = created(
			login({ urls: ["https://old.example", "https://new.example"] }),
			at(10, "a"),
		);
		const removed = edit(both, { urls: ["https://new.example"] }, at(20, "a"));
		const older = phaseAEdit(both, { name: "renamed" }, at(30, "b"));
		expect(await combineSiblings([removed, older])).toBeNull();
		const keys = created(
			login({ passkeys: [{ credentialId: "K1" }, { credentialId: "K2" }] }),
			at(10, "a"),
		);
		const dropped = edit(keys, { passkeys: [{ credentialId: "K2" }] }, at(20, "a"));
		const olderNotes = phaseAEdit(keys, { notes: "nB" }, at(30, "b"));
		expect(await combineSiblings([dropped, olderNotes])).toBeNull();
	});

	// An older build's copy claims every item as added at its own stamp; a combine must not pass
	// that claim on as the real add, or a removal that saw the real add no longer applies.
	it("an older build's claim on an item doesn't outlive the combine", async () => {
		const tagged = created(login({ tags: ["t0"] }), at(10, "a"));
		const older = phaseAEdit(tagged, { notes: "older" }, at(40, "tablet"));
		const withUrl = edit(tagged, { urls: ["https://x.example"] }, at(20, "b"));
		const removed = edit(tagged, { tags: undefined }, at(30, "c"));
		const c = (await combineSiblings([older, withUrl]))!;
		expect(as(c)).toMatchObject({ notes: "older", tags: ["t0"], urls: ["https://x.example"] });
		const combined: Sibling = {
			envelope: envelope("e", { hlc: c.hlc, ...c.causal }),
			data: c.data,
		};
		expect(as(await combineSiblings([combined, removed]))?.tags).toBeUndefined();
	});

	it("two versions an older build wrote don't combine, even when they agree", async () => {
		const both = created(login({ notes: "n0", tags: ["t0"] }), at(10, "a"));
		const x = phaseAEdit(both, { notes: "same" }, at(20, "tablet"));
		const y = phaseAEdit(both, { notes: "same" }, at(30, "tablet2"));
		expect(await combineSiblings([x, y])).toBeNull();
	});

	// An old relay strips a version's history; its part stamps are still a newer build's, so an
	// older build's last-writer-wins floor on the other side can't count as having seen them.
	it("a copy stripped of its history keeps its stamps' seen restriction", async () => {
		const bNotes = edit(base, { notes: "nb" }, at(15, "b"));
		const x = edit(bNotes, { name: "na" }, at(20, "a"));
		const stripped: Sibling = { envelope: envelope("e", { hlc: x.envelope.hlc }), data: x.data };
		const older = legacy(login({ notes: "n0" }), at(17, "o"));
		const v = edit(older, { notes: "nv" }, at(25, "n"));
		expect(await combineSiblings([stripped, v])).toBeNull();
	});

	it("a combined login with no URLs keeps its urls list", async () => {
		const x = edit(base, { password: "px" }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		expect(as(await combineSiblings([x, y]))?.urls).toEqual([]);
	});

	// A field named like a group (a future field called `credential`) is a part of its own.
	it("a field named like a group doesn't take the group's place", async () => {
		const withField = created(login({ credential: "f0" }), at(10, "a"));
		const x = edit(withField, { credential: "f1" }, at(20, "a"));
		const y = edit(withField, { password: "py" }, at(30, "b"));
		expect(as(await combineSiblings([x, y]))).toMatchObject({ credential: "f1", password: "py" });
	});

	it("two items under one key: no combine", async () => {
		const dup = created(login({ urls: ["https://x.example", "https://x.example"] }), at(10, "a"));
		const x = edit(dup, { notes: "nx" }, at(20, "a"));
		const y = edit(dup, { name: "ny" }, at(30, "b"));
		expect(await combineSiblings([x, y])).toBeNull();
	});

	it("both edit custom fields: no combine", async () => {
		const x = edit(base, { customFields: [{ key: "PIN", value: "1" }] }, at(20, "a"));
		const y = edit(base, { customFields: [{ key: "PIN", value: "2" }] }, at(30, "b"));
		expect(await combineSiblings([x, y])).toBeNull();
	});

	// docs/custom-fields.md, "Sync": a used mark is never lost to a conflict.
	it("both mark recovery codes used: every mark is kept", async () => {
		const field = { key: "Codes", value: "a1\nb2\nc3", hidden: true, type: "codes" };
		const withCodes = edit(base, { customFields: [field] }, at(15, "a"));
		const x = edit(withCodes, { customFields: [{ ...field, used: ["a1"] }] }, at(20, "a"));
		const y = edit(
			withCodes,
			{ customFields: [{ ...field, used: ["c3"] }], notes: "ny" },
			at(30, "b"),
		);
		expect(as(await combineSiblings([x, y]))).toMatchObject({
			customFields: [{ ...field, used: ["a1", "c3"] }],
			notes: "ny",
		});
	});

	it("marks used on one side, another field edited on the other: no combine", async () => {
		const field = { key: "Codes", value: "a1\nb2", hidden: true, type: "codes" };
		const withCodes = edit(
			base,
			{ customFields: [field, { key: "PIN", value: "1" }] },
			at(15, "a"),
		);
		const x = edit(
			withCodes,
			{
				customFields: [
					{ ...field, used: ["a1"] },
					{ key: "PIN", value: "1" },
				],
			},
			at(20, "a"),
		);
		const y = edit(withCodes, { customFields: [field, { key: "PIN", value: "2" }] }, at(30, "b"));
		expect(await combineSiblings([x, y])).toBeNull();
	});

	it("bumped the rules version for used marks, since older builds leave them a conflict", () => {
		expect(COMBINE_RULES_VERSION).toBeGreaterThanOrEqual(3);
	});

	// The builder-check scenario: an older build's notes edit, stamped later, can't count as having
	// seen a passkey a newer build added.
	it("an older build's edit can't drop a passkey a newer build added", async () => {
		const old = legacy(login({ notes: "n0" }), at(5, "o0"));
		const withKey = edit(old, { passkeys: [{ credentialId: "k1" }] }, at(10, "a"));
		const newer = edit(withKey, { tags: ["t"] }, at(30, "a"));
		const olderEdit = legacy(login({ notes: "older" }), at(20, "o1"));
		const c = await combineSiblings([newer, olderEdit]);
		expect(as(c)).toMatchObject({
			notes: "older",
			tags: ["t"],
			passkeys: [{ credentialId: "k1" }],
		});
	});

	it("an older build's edit against a newer build's password change: no combine", async () => {
		const old = legacy(login({ notes: "n0" }), at(5, "o0"));
		const newer = edit(old, { password: "new" }, at(10, "a"));
		const olderEdit = legacy(login({ notes: "older" }), at(20, "o1"));
		expect(await combineSiblings([newer, olderEdit])).toBeNull();
	});

	it("card, SSH key and note entries combine by their own parts", async () => {
		const card = created(
			{
				type: "card",
				name: "Visa",
				cardholderName: "A",
				number: "4111",
				expMonth: "01",
				expYear: "30",
				cvv: "123",
			},
			at(10, "a"),
		);
		expect(
			as(
				await combineSiblings([
					edit(card, { number: "5555" }, at(20, "a")),
					edit(card, { name: "Mine" }, at(30, "b")),
				]),
			),
		).toMatchObject({ number: "5555", name: "Mine", cvv: "123" });
		const key = created(
			{ type: "ssh-key", name: "k", publicKey: "pub", privateKey: "priv" },
			at(10, "a"),
		);
		expect(
			as(
				await combineSiblings([
					edit(key, { passphrase: "pp" }, at(20, "a")),
					edit(key, { notes: "n" }, at(30, "b")),
				]),
			),
		).toMatchObject({ passphrase: "pp", notes: "n" });
		const note = created({ type: "note", name: "N", notes: "x" }, at(10, "a"));
		expect(
			as(
				await combineSiblings([
					edit(note, { notes: "y" }, at(20, "a")),
					edit(note, { name: "M" }, at(30, "b")),
				]),
			),
		).toMatchObject({ notes: "y", name: "M" });
	});

	it("different types: no combine", async () => {
		const x = edit(base, { notes: "x" }, at(20, "a"));
		const y = edit(base, { type: "note" }, at(30, "b"));
		expect(await combineSiblings([x, y])).toBeNull();
	});

	it("three siblings, two combinable: two fold, the third is left out", async () => {
		const x = edit(base, { password: "px" }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		const z = edit(base, { password: "pz" }, at(40, "c"));
		const c = await combineSiblings([x, y, z]);
		expect(c!.replaces).toEqual([z.envelope, y.envelope]);
		expect(as(c)).toMatchObject({ password: "pz", notes: "ny" });
	});

	it("the combined stamp is deterministic and sorts after every input", async () => {
		const x = edit(base, { password: "px" }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		const one = await combineSiblings([x, y]);
		const two = await combineSiblings([y, x]);
		expect(two).toEqual(one);
		expect(one!.hlc).toMatchObject({ wall: 30, counter: COMBINE_RULES_VERSION });
		expect(one!.hlc.node.startsWith("~merge:")).toBe(true);
		const version = { hlc: one!.hlc, ...one!.causal };
		expect(isAncestor(x.envelope, version)).toBe(true);
		expect(isAncestor(y.envelope, version)).toBe(true);
	});

	it("a higher rules version's result descends from a lower one's", async () => {
		const x = edit(base, { password: "px" }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		const v1 = (await combineSiblings([x, y], 1))!;
		const v2 = (await combineSiblings([x, y], 2))!;
		expect(isAncestor({ hlc: v1.hlc, ...v1.causal }, { hlc: v2.hlc, ...v2.causal })).toBe(true);
	});

	it("password history keeps every superseded password", async () => {
		const x = edit(base, { password: "px" }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		const c = await combineSiblings([x, y]);
		// Dated when px replaced it (x's change at 20), not when the versions were combined.
		expect(as(c)?.passwordChangelog).toEqual([{ value: "p", changedAt: 20 }]);
	});

	it("a stripped copy of a combined version is still an ancestor of its descendants", async () => {
		const x = edit(base, { password: "px" }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		const c = (await combineSiblings([x, y]))!;
		const combined: Sibling = {
			envelope: envelope("e", { hlc: c.hlc, ...c.causal }),
			data: c.data,
		};
		const later = edit(combined, { name: "later" }, at(40, "d"));
		expect(isAncestor({ hlc: c.hlc }, later.envelope)).toBe(true);
	});
});

describe("an item two devices each added", () => {
	const base = created(login(), at(10, "a"));
	const phone = edit(base, { tags: ["t"], urls: ["https://t.test"] }, at(20, "p"));
	const laptop = edit(base, { tags: ["t"], urls: ["https://t.test"] }, at(30, "l"));
	const sibling = (c: Combined | null): Sibling => ({
		envelope: envelope("e", { hlc: c!.hlc, ...c!.causal }),
		data: c!.data,
	});
	const lists = (c: Combined | null) => ({ tags: as(c)?.tags, urls: as(c)?.urls });
	const kept = { tags: ["t"], urls: ["https://t.test"] };
	const gone = { tags: undefined, urls: [] };

	it("stays when a device that saw only one of the adds removes it", async () => {
		const both = sibling(await combineSiblings([phone, laptop]));
		for (const [seen, stamp] of [
			[phone, at(40, "x")],
			[laptop, at(40, "x")],
		] as const) {
			const removed = edit(seen, gone, stamp);
			expect(lists(await combineSiblings([both, removed]))).toEqual(kept);
		}
	});

	it("goes when the device that removes it saw both", async () => {
		const both = sibling(await combineSiblings([phone, laptop]));
		const removed = edit(both, gone, at(40, "x"));
		const other = edit(both, { notes: "ny" }, at(50, "y"));
		expect(lists(await combineSiblings([removed, other]))).toEqual(gone);
	});

	it("remembers both adds through edits and a third combine", async () => {
		const both = sibling(await combineSiblings([phone, laptop]));
		const edited = edit(both, { notes: "ny" }, at(40, "y"));
		const named = edit(both, { name: "nz" }, at(41, "z"));
		const again = sibling(await combineSiblings([edited, named]));
		const removed = edit(laptop, gone, at(50, "x"));
		expect(lists(await combineSiblings([again, removed]))).toEqual(kept);
	});

	it("remembers the add of a version a resolution dropped", async () => {
		const x = edit(phone, { password: "px" }, at(35, "p"));
		const y = edit(laptop, { password: "py" }, at(36, "l"));
		const resolved = resolveKeep(y, [x], at(40, "l"));
		const removed = edit(laptop, gone, at(50, "x"));
		expect(lists(await combineSiblings([resolved, removed]))).toEqual(kept);
	});

	it("a tag named like an object's own property is stamped like any other", async () => {
		const named = edit(base, { tags: ["constructor", "__proto__"] }, at(20, "a"));
		const later = edit(named, { notes: "ny" }, at(30, "a"));
		const other = edit(named, { name: "nz" }, at(40, "b"));
		expect(as(await combineSiblings([later, other]))?.tags).toEqual(["constructor", "__proto__"]);
		const removed = edit(named, { tags: undefined }, at(50, "c"));
		expect(as(await combineSiblings([later, removed]))?.tags).toBeUndefined();
	});
});

describe("website order", () => {
	const [A, B, C, D] = ["https://a.test", "https://b.test", "https://c.test", "https://d.test"];
	const base = created(login({ notes: "n0", urls: [A, B, C] }), at(10, "a"));
	const urls = async (...s: Sibling[]) => as(await combineSiblings(s))?.urls;

	it("a reorder survives a later edit of something else", async () => {
		const x = edit(base, { urls: [C, A, B] }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		const c = await combineSiblings([x, y]);
		expect(as(c)).toMatchObject({ urls: [C, A, B], notes: "ny" });
	});

	it("both reorder: never a conflict, the later one wins", async () => {
		const x = edit(base, { urls: [C, A, B] }, at(20, "a"));
		const y = edit(base, { urls: [B, A, C] }, at(30, "b"));
		expect(await urls(x, y)).toEqual([B, A, C]);
		expect(await urls(y, x)).toEqual([B, A, C]);
	});

	it("keeps the other device's added and removed websites", async () => {
		const x = edit(base, { urls: [C, A, B] }, at(20, "a"));
		const y = edit(base, { urls: [B, C, D] }, at(30, "b"));
		expect(await urls(x, y)).toEqual([C, B, D]);
	});

	it("a website added at the top stays there", async () => {
		const x = edit(base, { urls: [D, A, B, C] }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		expect(await urls(x, y)).toEqual([D, A, B, C]);
	});

	it("a reorder of an order the other device had already changed wins", async () => {
		const first = edit(base, { urls: [C, A, B] }, at(20, "a"));
		const again = edit(first, { urls: [B, C, A] }, at(25, "a"));
		const other = edit(first, { notes: "ny" }, at(30, "b"));
		expect(await urls(again, other)).toEqual([B, C, A]);
	});

	it("an order a resolution kept survives an edit of the version it dropped", async () => {
		const dropped = edit(base, { urls: [C, A, B], password: "px" }, at(20, "a"));
		const kept = edit(base, { password: "py" }, at(30, "b"));
		const resolved = resolveKeep(kept, [dropped], at(40, "b"));
		const later = edit(dropped, { name: "nz" }, at(50, "a"));
		expect(await urls(resolved, later)).toEqual([A, B, C]);
	});

	it("leaves the order of tags to the later version, as before", async () => {
		const tagged = created(login({ urls: [A, B, C], tags: ["t1"] }), at(10, "a"));
		const x = edit(tagged, { urls: [C, A, B], tags: ["t1", "t2"] }, at(20, "a"));
		const y = edit(tagged, { tags: ["t1", "t3"] }, at(30, "b"));
		const c = await combineSiblings([x, y]);
		expect(as(c)).toMatchObject({ urls: [C, A, B], tags: ["t1", "t3", "t2"] });
	});

	it("a third version folded in still sees the reorder", async () => {
		const x = edit(base, { urls: [C, A, B] }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		const z = edit(base, { name: "nz" }, at(40, "c"));
		expect(await urls(x, y, z)).toEqual([C, A, B]);
	});

	it("an older build's edit doesn't count as a reorder", async () => {
		const x = edit(base, { urls: [C, A, B] }, at(20, "a"));
		const y = phaseAEdit(base, {}, at(30, "b"));
		expect(await urls(x, y)).toEqual([C, A, B]);
	});
});

describe("combinePayload", () => {
	const base = created(login({ notes: "n0" }), at(10, "a"));
	/** Ciphertext is the plaintext, so sealing and opening are visible. */
	const sealed = (sib: Sibling): EncryptedEntry => ({
		...sib.envelope,
		ciphertext: `ct:${JSON.stringify(sib.data)}`,
	});
	const crypto = (): CombineCrypto & { opened: number } => {
		const c = {
			opened: 0,
			decryptEntries: async (ps: { ciphertext: string }[]) => {
				c.opened += ps.length;
				return ps.map((p) => (p.ciphertext.startsWith("ct:") ? p.ciphertext.slice(3) : null));
			},
			encryptEntry: async (json: string) => ({
				ciphertext: `ct:${json}`,
				iv: "i",
				wrappedDek: "w",
				dekIv: "d",
			}),
		};
		return c;
	};

	it("one entry that can't be combined doesn't stop the others", async () => {
		const x = edit(base, { password: "px" }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		const broken = (sib: Sibling): EncryptedEntry => ({
			...sib.envelope,
			id: "f",
			ciphertext: `ct:${JSON.stringify({ ...sib.data, tags: [5] })}`,
		});
		const out = await combinePayload(
			{
				entries: [sealed(y), broken(y)],
				tombstones: [],
				conflicts: [sealed(x), broken(x)],
			},
			crypto(),
		);
		expect(out.stamps).toHaveLength(1);
		expect(out.payload.conflicts?.map((e) => e.id)).toEqual(["f"]);
	});

	// Sealing under a key that has since changed (mobile's one global key) must not replace
	// readable versions with an unreadable one.
	it("a combined version that doesn't open again isn't written", async () => {
		const x = edit(base, { password: "px" }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		const payload = { entries: [sealed(y)], tombstones: [], conflicts: [sealed(x)] };
		const c = crypto();
		c.encryptEntry = async (json: string) => ({
			ciphertext: `other-key:${json}`,
			iv: "i",
			wrappedDek: "w",
			dekIv: "d",
		});
		const out = await combinePayload(payload, c);
		expect(out.payload).toBe(payload);
		expect(out.stamps).toEqual([]);
	});

	it("a payload with no siblings is returned as is without decrypting", async () => {
		const c = crypto();
		const payload = { entries: [sealed(base)], tombstones: [] };
		const out = await combinePayload(payload, c);
		expect(out.payload).toBe(payload);
		expect(out.stamps).toEqual([]);
		expect(c.opened).toBe(0);
	});

	it("combinePayload leaves ids outside `only` unopened", async () => {
		const x = edit(base, { password: "px" }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		const c = crypto();
		const payload = { entries: [sealed(y)], tombstones: [], conflicts: [sealed(x)] };
		const out = await combinePayload(payload, c, new Set(["other"]));
		expect(out.payload).toBe(payload);
		expect(c.opened).toBe(0);
	});

	// A combined version is a pure function of its inputs: whoever saw them all has seen it.
	it("a delete that saw every input of a combined version deletes it", async () => {
		const x = edit(base, { password: "px" }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		const both = mergeEntriesPayload(
			{ entries: [sealed(x)], tombstones: [] },
			{ entries: [sealed(y)], tombstones: [] },
		);
		const combined = await combinePayload(both, crypto());
		expect(combined.stamps).toHaveLength(1);
		const tHlc = at(40, "z");
		const inputs = [x.envelope, y.envelope];
		const tomb = { id: "e", hlc: tHlc, ...nextCausal({ hlc: tHlc, bases: inputs, held: inputs }) };
		const merged = mergeEntriesPayload(combined.payload, { entries: [], tombstones: [tomb] });
		expect(merged.entries).toEqual([]);
		expect(merged.conflicts).toBeUndefined();
	});

	it("a version that saw only some inputs doesn't supersede the combined one", async () => {
		const x = edit(base, { password: "px" }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		const c = (await combineSiblings([x, y]))!;
		const combined = { hlc: c.hlc, ...c.causal };
		const sawX = edit(x, { name: "later" }, at(40, "a"));
		expect(isAncestor(combined, sawX.envelope)).toBe(false);
		const r = at(50, "z");
		const sawBoth = {
			hlc: r,
			...nextCausal({ hlc: r, bases: [x.envelope, y.envelope], held: [] }),
		};
		expect(isAncestor(combined, sawBoth)).toBe(true);
	});

	it("combinePayload replaces combinable siblings with one sealed version", async () => {
		const x = edit(base, { password: "px" }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		const out = await combinePayload(
			{ entries: [sealed(y)], tombstones: [], conflicts: [sealed(x)] },
			crypto(),
		);
		expect(out.payload.conflicts).toBeUndefined();
		expect(out.payload.entries).toHaveLength(1);
		const [only] = out.payload.entries;
		expect(only!.hlc.node.startsWith("~merge:")).toBe(true);
		expect(JSON.parse(only!.ciphertext.slice(3))).toMatchObject({ password: "px", notes: "ny" });
		expect(out.stamps).toEqual([only!.hlc]);
	});
});

describe("identities", () => {
	const identity = {
		type: "identity",
		name: "Personal",
		email: "a@b",
		address: { street: "1 Main St", city: "Toronto" },
	} as unknown as EntryData;
	const base = created(identity, at(10, "a"));

	it("a street changed on one device and a city on another stay a conflict", async () => {
		const x = edit(base, { address: { street: "2 Side St", city: "Toronto" } }, at(20, "a"));
		const y = edit(base, { address: { street: "1 Main St", city: "Ottawa" } }, at(30, "b"));
		expect(await combineSiblings([x, y])).toBeNull();
	});

	it("an email on one side and the address on the other combine", async () => {
		const x = edit(base, { email: "x@b" }, at(20, "a"));
		const y = edit(base, { address: { street: "1 Main St", city: "Ottawa" } }, at(30, "b"));
		expect(as(await combineSiblings([x, y]))).toMatchObject({
			email: "x@b",
			address: { street: "1 Main St", city: "Ottawa" },
		});
	});

	it("needed no change to the combine rules", () => {
		// Identities shipped under rules version 1; version 2 is the icon rule, below.
		expect(COMBINE_RULES_VERSION).toBeGreaterThanOrEqual(1);
	});
});

// docs/entry-icons.md: an icon changed on both sides never makes the entry a conflict.
describe("icons", () => {
	const user = (data: string) => ({ source: "user", type: "image/webp", data });
	const fetched = (data: string) => ({ source: "fetched", type: "image/webp", data });
	const base = created(login(), at(10, "a"));

	it("the user's icon beats an automatic one, even an older one", async () => {
		const x = edit(base, { icon: fetched("AAAA") }, at(30, "a"));
		const y = edit(base, { icon: user("BBBB") }, at(20, "b"));
		expect(as(await combineSiblings([x, y]))?.icon).toEqual(user("BBBB"));
	});

	it("a built-in pick counts as the user's", async () => {
		const x = edit(base, { icon: fetched("AAAA") }, at(30, "a"));
		const y = edit(base, { icon: { source: "builtin", key: "github.com" } }, at(20, "b"));
		expect(as(await combineSiblings([x, y]))?.icon).toEqual({
			source: "builtin",
			key: "github.com",
		});
	});

	it("between two of the same kind, the later one wins", async () => {
		const x = edit(base, { icon: user("AAAA") }, at(20, "a"));
		const y = edit(base, { icon: user("BBBB") }, at(30, "b"));
		expect(as(await combineSiblings([x, y]))?.icon).toEqual(user("BBBB"));
	});

	it("a reset and an automatic icon: the later one wins", async () => {
		const withIcon = edit(base, { icon: user("AAAA") }, at(15, "a"));
		const reset = edit(withIcon, { icon: undefined }, at(30, "a"));
		const grabbed = edit(withIcon, { icon: fetched("CCCC") }, at(20, "b"));
		expect(as(await combineSiblings([reset, grabbed]))).not.toHaveProperty("icon");
	});

	it("combines with other changes, and a password conflict still conflicts", async () => {
		const x = edit(base, { icon: user("AAAA"), notes: "x" }, at(20, "a"));
		const y = edit(base, { icon: user("BBBB"), username: "v" }, at(30, "b"));
		expect(as(await combineSiblings([x, y]))).toMatchObject({
			icon: user("BBBB"),
			notes: "x",
			username: "v",
		});
		const p = edit(base, { icon: user("AAAA"), password: "p1" }, at(20, "a"));
		const q = edit(base, { icon: user("BBBB"), password: "p2" }, at(30, "b"));
		expect(await combineSiblings([p, q])).toBeNull();
	});

	it("bumped the rules version, since older builds leave these a conflict", () => {
		expect(COMBINE_RULES_VERSION).toBeGreaterThanOrEqual(2);
	});
});

// docs/accept-risk.md: an acceptance syncs like any other part, and two devices changing it never
// make the login a conflict.
describe("accepted risks", () => {
	const base = created(login(), at(10, "a"));
	const accepted = (kinds: LoginRisk[], when: number, password = "p") =>
		acceptRisks({ password }, kinds, when);

	it("an accept on one device and an edit on the other both survive", async () => {
		const x = edit(base, { riskAccepted: accepted(["weak"], 20) }, at(20, "a"));
		const y = edit(base, { notes: "ny" }, at(30, "b"));
		expect(as(await combineSiblings([x, y]))).toMatchObject({
			riskAccepted: accepted(["weak"], 20),
			notes: "ny",
		});
	});

	it("an accept beside another device's new password doesn't accept the new password", async () => {
		const x = edit(base, { riskAccepted: accepted(["weak"], 20) }, at(20, "a"));
		const y = edit(base, { password: "new" }, at(30, "b"));
		const c = as(await combineSiblings([x, y])) as unknown as LoginEntryData;
		expect(c.password).toBe("new");
		expect([...acceptedRisks(c)]).toEqual([]);
	});

	it("both devices accepting: never a conflict, the later one wins", async () => {
		const x = edit(base, { riskAccepted: accepted(["weak"], 20) }, at(20, "a"));
		const y = edit(base, { riskAccepted: accepted(["weak", "reused"], 30) }, at(30, "b"));
		expect(as(await combineSiblings([x, y]))?.riskAccepted).toEqual(
			accepted(["weak", "reused"], 30),
		);
		expect(as(await combineSiblings([y, x]))?.riskAccepted).toEqual(
			accepted(["weak", "reused"], 30),
		);
	});

	it("Warn me again on one device after an accept on the other: the later one wins", async () => {
		const withAccept = edit(base, { riskAccepted: accepted(["weak"], 15) }, at(15, "a"));
		const warned = edit(withAccept, { riskAccepted: undefined }, at(30, "a"));
		const reaccepted = edit(withAccept, { riskAccepted: accepted(["weak"], 20) }, at(20, "b"));
		expect(as(await combineSiblings([warned, reaccepted]))).not.toHaveProperty("riskAccepted");
	});

	it("a password conflict still conflicts", async () => {
		const p = edit(base, { riskAccepted: accepted(["weak"], 20), password: "p1" }, at(20, "a"));
		const q = edit(base, { riskAccepted: accepted(["weak"], 30), password: "p2" }, at(30, "b"));
		expect(await combineSiblings([p, q])).toBeNull();
	});
});
