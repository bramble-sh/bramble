// vault create --import: a vault made from another app's export, as the apps' setup makes one on
// its "Restore or import" tab (packages/core/src/app/OptionsApp.tsx, ImportShell with `into`). An
// export with several vaults makes one of each, all under one master password and one emergency
// code. See docs/setup-import.md and docs/cli.md, "Vaults".

import {
	keptVaults,
	plannedVaults,
	splitEachVault,
} from "@core/app/screens/Import/util/source-vaults";
import { tallyByType } from "@core/import";
import { tagImport } from "@core/import/tag-import";
import type { ImportResult, SourceVault } from "@core/import/types";
import { importTag as importTagFor } from "@core/vault/tags";
import type { I18n } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import { CliError, errorText } from "../i18n";
import type { VaultSummary } from "../session/vaults";
import { shellWord } from "../shell";
import { type Context, newMasterPassword, type Result } from "./context";
import { cliName, type ExportFile, leftBehind, parse, refuseEmpty, which } from "./import";

export type FromExportArgs = ExportFile & { name?: string; skipVault?: string[] };

const entryCount = (i18n: I18n, entries: number) =>
	i18n._(msg`${plural(entries, { one: "# entry", other: "# entries" })}`);

const fold = (name: string) => name.trim().toLowerCase();

/** The export's vaults left out: those `--skip-vault` names, or the ones a terminal said no to. */
async function leftOut(
	ctx: Context,
	vaults: SourceVault[],
	skip: string[] | undefined,
): Promise<Set<number>> {
	const i18n = ctx.i18n;
	if (vaults.length === 0) return new Set();
	if (skip?.length) {
		const skipped = new Set(skip.map(fold));
		const unknown = skip.find((s) => !vaults.some((v) => fold(v.name) === fold(s)));
		if (unknown !== undefined) {
			const vaultName = unknown;
			const names = vaults.map((v) => v.name).join(", ");
			throw new CliError(msg`The export has no vault called ${vaultName}. Its vaults: ${names}.`);
		}
		return new Set(vaults.flatMap((v, i) => (skipped.has(fold(v.name)) ? [i] : [])));
	}
	if (!ctx.ui.interactive) return new Set();
	const vaultCount = vaults.length;
	await ctx.ui.say(
		[
			i18n._(msg`This export has ${vaultCount} vaults:`),
			...vaults.map((v) => `  ${v.name}  ${entryCount(i18n, v.items.length)}`),
		].join("\n"),
	);
	if (await ctx.ui.confirm(i18n._(msg`Make a vault of each?`), "--skip-vault")) return new Set();
	const left = new Set<number>();
	for (const [i, v] of vaults.entries()) {
		const vaultName = v.name;
		const entries = entryCount(i18n, v.items.length);
		if (
			!(await ctx.ui.confirm(
				i18n._(msg`Make a vault of ${vaultName} (${entries})?`),
				"--skip-vault",
			))
		)
			left.add(i);
	}
	return left;
}

export async function createFromExport(ctx: Context, args: FromExportArgs): Promise<Result> {
	const i18n = ctx.i18n;
	const from = await which(ctx, args, (file) => `bramble vault create --import ${file}`, "bramble");
	// A backup is restored as the vault it was, under its own master password: not an export.
	if (from === "bramble") {
		const file = shellWord(args.file);
		throw new CliError(
			msg`A Bramble file makes a vault with \`bramble vault create --backup-file ${file}\`.`,
		);
	}
	const parsed = await parse(ctx, args, from);
	refuseEmpty(parsed);
	// The new vaults hold nothing yet: only a copy within one of the export's vaults is left out.
	const split = splitEachVault(parsed);
	const result: ImportResult = {
		...parsed,
		imported: split.fresh,
		byType: tallyByType(split.fresh),
	};
	const left = await leftOut(ctx, result.vaults ?? [], args.skipVault);
	const plan = plannedVaults(keptVaults(result, [], left).result, []);
	if (plan.length === 0) {
		throw new CliError(msg`Every vault in the export was left out, so nothing was created.`);
	}
	const vaultCount = plan.length;
	if (vaultCount > 1 && args.name !== undefined) {
		throw new CliError(
			msg`This export has ${vaultCount} vaults, each named as it is in the export: leave out --name.`,
		);
	}
	// One vault takes the name given, else the export's, else one typed (empty keeps "Vault N").
	const only =
		vaultCount === 1
			? (args.name ??
				plan[0]?.name ??
				(ctx.ui.pickers
					? (await ctx.ui.text(i18n._(msg`Vault name (optional):`), "--name")).trim()
					: ""))
			: undefined;
	const password = await newMasterPassword(ctx);

	// One time for every vault's tag, so one search finds the whole import in each.
	const now = new Date();
	const tag = importTagFor(now);
	let emergencyCode: string | undefined;
	const made: { vault: VaultSummary; imported: number }[] = [];
	for (const [i, part] of plan.entries()) {
		const name = only ?? part.name ?? "";
		try {
			const created = await ctx.session.create(name, password, emergencyCode);
			emergencyCode = created.emergencyCode;
			await ctx.session.importMany(tagImport(part.items, [], now).items);
			made.push({ vault: created.vault, imported: part.items.length });
		} catch (e) {
			// Nothing made yet: nothing to tell but the reason.
			if (emergencyCode === undefined) throw e;
			const vaultName = name;
			const step = i + 1;
			const reason = errorText(e, i18n);
			const code = emergencyCode;
			throw new CliError(
				msg`Stopped at ${vaultName}, vault ${step} of ${vaultCount}: ${reason} The vaults made so far are under the master password you set, and this emergency code opens each of them. It is shown only now: write it down. ${code}`,
			);
		}
	}

	// A left-out vault's files were left out with it, not lost to the CLI.
	const out = new Set((result.vaults ?? []).flatMap((v, i) => (left.has(i) ? v.items : [])));
	const notKept = (parsed.attachments ?? []).filter(
		(a) => typeof a.entry === "string" || !out.has(a.entry),
	).length;
	const unreadable = parsed.leftOut?.items ?? 0;
	const importTag = `#${tag}`;
	const last = made[made.length - 1];
	const lastName = last?.vault.name ?? "";
	const entries = last?.imported ?? 0;
	const summary =
		made.length === 1
			? [
					i18n._(
						msg`${plural(entries, {
							one: `Created ${lastName} with # entry, tagged ${importTag}. It's selected and unlocked.`,
							other: `Created ${lastName} with # entries, tagged ${importTag}. It's selected and unlocked.`,
						})}`,
					),
				]
			: [
					i18n._(msg`Created ${vaultCount} vaults from the export, tagged ${importTag}:`),
					...made.map((m) => `  ${m.vault.name}  ${entryCount(i18n, m.imported)}`),
					i18n._(msg`${lastName} is selected and unlocked.`),
				];
	const lines = [
		...summary,
		...leftBehind(i18n, notKept, unreadable, parsed.warnings),
		"",
		made.length === 1
			? i18n._(
					msg`Your emergency code. It opens this vault if you forget the master password, and it is shown only now: write it down and keep it somewhere safe.`,
				)
			: i18n._(
					msg`Your emergency code. It opens each of these vaults if you forget the master password, and it is shown only now: write it down and keep it somewhere safe.`,
				),
		"",
		`  ${emergencyCode}`,
	];
	return {
		data: {
			vault: last?.vault,
			vaults: made,
			emergencyCode,
			from: cliName(from),
			tag,
			alreadyThere: split.duplicates,
			attachmentsNotKept: notKept,
			unreadable,
			warnings: parsed.warnings,
		},
		text: lines.join("\n"),
	};
}
