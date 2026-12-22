import { expect, it } from "vitest";
import type { EntryData } from "../../../../hooks/useVault";
import type { ImportResult, PlacedAttachment } from "../../../../import";
import { loginEntry } from "../../../../test/vault-fixtures";
import { keptVaults, plannedVaults, splitEachVault } from "./source-vaults";

const tagged = (name: string, ...tags: string[]): EntryData => ({ ...loginEntry(name), tags });
const file = (item: EntryData, name: string): PlacedAttachment => ({
	name,
	mime: "text/plain",
	size: 1,
	source: { kind: "blob", blob: new Blob(["x"]) },
	onto: { item },
});

function exportOf(): { result: ImportResult; attachments: PlacedAttachment[]; bank: EntryData } {
	const bank = tagged("Bank", "Personal", "money");
	const diary = tagged("Diary", "Personal");
	const vpn = tagged("VPN", "Work");
	return {
		bank,
		result: {
			imported: [bank, diary, vpn],
			byType: { login: 3 },
			skipped: 0,
			warnings: [],
			vaults: [
				{ name: "Personal", items: [bank, diary], tag: "Personal" },
				{ name: "Work", items: [vpn] },
			],
		},
		attachments: [file(bank, "statement.pdf"), file(vpn, "vpn.conf")],
	};
}

it("leaves out a vault's items and files, and keeps a file for an entry already here", () => {
	const { result, attachments } = exportOf();
	const toExisting: PlacedAttachment = {
		...file(loginEntry("x"), "old.txt"),
		onto: { entryId: "e1" },
	};
	const kept = keptVaults(result, [...attachments, toExisting], new Set([0]));
	expect(kept.result.imported.map((e) => e.name)).toEqual(["VPN"]);
	expect(kept.result.byType).toEqual({ login: 1 });
	expect(kept.attachments.map((a) => a.name)).toEqual(["vpn.conf", "old.txt"]);
});

it("plans a vault per kept vault, its tag off its items and its files on the copies", () => {
	const { result, attachments } = exportOf();
	const plan = plannedVaults(result, attachments);
	expect(plan.map((v) => [v.name, v.items.map((e) => [e.name, e.tags])])).toEqual([
		[
			"Personal",
			[
				["Bank", ["money"]],
				["Diary", undefined],
			],
		],
		["Work", [["VPN", ["Work"]]]],
	]);
	const [personal, work] = plan;
	expect(personal?.attachments.map((a) => a.name)).toEqual(["statement.pdf"]);
	// The file rides on the copy that is written, not the item as parsed.
	expect(personal?.attachments[0]?.onto).toEqual({ item: personal?.items[0] });
	expect(work?.attachments.map((a) => a.name)).toEqual(["vpn.conf"]);
});

it("plans one vault for an export without vaults, and none when nothing is kept", () => {
	const { result, attachments } = exportOf();
	const flat = { ...result, vaults: undefined };
	expect(plannedVaults(flat, attachments)).toEqual([{ items: result.imported, attachments }]);
	expect(plannedVaults({ ...result, imported: [] }, [])).toEqual([]);
});

it("keeps a copy in each vault it was in, and drops one repeated inside a vault", () => {
	const bank = loginEntry("Bank");
	const inWork = loginEntry("Bank");
	const again = loginEntry("Bank");
	const vpn = loginEntry("VPN");
	const split = splitEachVault({
		imported: [bank, again, inWork, vpn],
		byType: { login: 4 },
		skipped: 0,
		warnings: [],
		vaults: [
			{ name: "Personal", items: [bank, again] },
			{ name: "Work", items: [inWork, vpn] },
		],
	});
	expect(split.fresh).toEqual([bank, inWork, vpn]);
	expect(split.fresh[1]).toBe(inWork);
	expect(split.duplicates).toBe(1);
	expect(split.sameAs.get(again)).toBe(bank);
});

it("splits an export without vaults as one", () => {
	const bank = loginEntry("Bank");
	const split = splitEachVault({
		imported: [bank, loginEntry("Bank")],
		byType: { login: 2 },
		skipped: 0,
		warnings: [],
	});
	expect(split.fresh).toEqual([bank]);
	expect(split.duplicates).toBe(1);
});
