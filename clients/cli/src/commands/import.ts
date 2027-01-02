// import: another manager's export, a KeePass database, or a Bramble export or backup, added to the
// open vault as the apps' Import screen adds one (packages/core/src/app/screens/Import): parsed by
// core's importers, exact copies left out, look-alikes held back unless asked for, what comes in
// tagged with the day. Attachments are counted and left out: this app keeps none yet. See
// docs/cli.md, "Import and export".

import { kdbxErrorMessage } from "@core/app/screens/Import/util/kdbx-error";
import type { BackupKey } from "@core/backup/open-with";
import { type PickFailure, readPickedBackup } from "@core/backup/restore";
import type { EntryData } from "@core/hooks/useVault";
import { IMPORT_PROVIDERS, kdbxEntriesToResult, parseImport, tallyByType } from "@core/import";
import { BrambleFileError } from "@core/import/bramble";
import { tagImport } from "@core/import/tag-import";
import type { ImportProvider, ImportResult } from "@core/import/types";
import { splitAlreadyImported } from "@core/vault/entry-identity";
import { importTag as importTagFor } from "@core/vault/tags";
import { z } from "@core/zod";
import type { I18n, MessageDescriptor } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import { invoke } from "../host";
import { CliError } from "../i18n";
import { WrongEmergencyCodeError } from "../session/session";
import { shellWord } from "../shell";
import type { Context, Result } from "./context";
import { askEmergencyCode, emergencyCodeArg, openVault, secondFactorFor } from "./context";
import { openFile, readWhole } from "./files";
import { tip } from "./pick";

/** The providers' ids, by the names the command line gives them (src-rust/src/cli.rs, ImportFrom). */
const CLI_NAMES = {
	bitwarden: "bitwarden",
	onepassword: "1password",
	protonpass: "proton-pass",
	lastpass: "lastpass",
	dashlane: "dashlane",
	nordpass: "nordpass",
	enpass: "enpass",
	roboform: "roboform",
	msecure: "msecure",
	aliasvault: "aliasvault",
	"keepass-kdbx": "keepass",
	keepass: "keepass-xml",
	apple: "apple",
	google: "google",
	firefox: "firefox",
	bramble: "bramble",
} as const;

type From = keyof typeof CLI_NAMES;
const FROM = Object.keys(CLI_NAMES) as [From, ...From[]];

/** Where the file's name says which app it came from; a .csv, .json or .zip could be several. */
const BY_NAME: [RegExp, From][] = [
	[/\.(1pux|1pif)$/i, "onepassword"],
	[/\.kdbx$/i, "keepass-kdbx"],
	[/\.xml$/i, "keepass"],
	[/\.bramble$/i, "bramble"],
];

/** As the apps cap a file read whole; a Bramble backup is read a piece at a time instead. */
const MAX_FILE_MB = 50;

export const importArgs = z.object({
	/** Absolute: the client resolved it, and granted it for reading. */
	file: z.string(),
	from: z.enum(FROM).optional(),
	keyFile: z.string().optional(),
	filePassword: z.string().optional(),
	emergencyCode: emergencyCodeArg,
	similar: z.boolean().optional(),
});
type Args = z.infer<typeof importArgs>;
/** What reading an export takes, for `import` and for `vault create --import`. */
export type ExportFile = Pick<Args, "file" | "from" | "keyFile" | "filePassword" | "emergencyCode">;
export { FROM };

/** `line` starts the command that names the file, as `bramble import <file>`; `except` is an app
 * that command doesn't take. */
export async function which(
	ctx: Context,
	args: ExportFile,
	line: (file: string) => string,
	except?: From,
): Promise<From> {
	if (args.from) return args.from;
	const named = BY_NAME.find(([pattern]) => pattern.test(args.file))?.[1];
	if (named) return named;
	const taken = (id: string) => id in CLI_NAMES && id !== except;
	if (!ctx.ui.pickers) {
		const names = Object.entries(CLI_NAMES)
			.filter(([id]) => taken(id))
			.map(([, name]) => name)
			.join(", ");
		const usage = `${line("<file>")} --from <app>`;
		throw new CliError(msg`Say which app the file is from: \`${usage}\` (${names}).`);
	}
	const choices = IMPORT_PROVIDERS.filter((p) => taken(p.id)).map((p) => ({
		label: p.label,
		detail: p.blurb,
		value: p.id,
	}));
	const from = (await ctx.ui.select(
		ctx.i18n._(msg`Which app is it from?`),
		choices,
		"--from",
	)) as From;
	await tip(ctx, `${line(shellWord(args.file))} --from ${CLI_NAMES[from]}`);
	return from;
}

/** The name the command line gives an app. */
export const cliName = (from: From) => CLI_NAMES[from];

async function filePassword(
	ctx: Context,
	args: ExportFile,
	prompt: MessageDescriptor,
): Promise<string> {
	return args.filePassword ?? (await ctx.ui.secret(ctx.i18n._(prompt), "--file-password"));
}

const BRAMBLE_FAILURES: Record<PickFailure, MessageDescriptor> = {
	damaged: msg`This file can't be read. It may be damaged, or not a Bramble file.`,
	"no-way-in": msg`This backup has no master password or emergency code, so it can't be opened.`,
	"not-a-backup": msg`That doesn't look like a Bramble export (.bramble) file.`,
};

export async function parse(ctx: Context, args: ExportFile, from: From): Promise<ImportResult> {
	const source = await openFile(args.file);
	if (from === "bramble") {
		const read = await readPickedBackup(source);
		if (!read.ok) throw new CliError(BRAMBLE_FAILURES[read.reason]);
		let key: BackupKey;
		if (args.emergencyCode !== undefined)
			key = await askEmergencyCode(ctx, args.emergencyCode, read.picked.asks, "backup");
		else {
			const factor = await secondFactorFor(read.picked.asks, args.keyFile, "backup");
			const password = await filePassword(ctx, args, msg`Password for the .bramble file:`);
			key = { password, factor };
		}
		let opened: ImportResult | null;
		try {
			opened = await ctx.session.openBramble(source, key);
		} catch (e) {
			throw e instanceof BrambleFileError ? new CliError(BRAMBLE_FAILURES[e.reason]) : e;
		}
		if (opened !== null) return opened;
		if (args.emergencyCode !== undefined) throw new WrongEmergencyCodeError();
		throw new CliError(msg`That password didn't open the file.`);
	}
	if (source.size > MAX_FILE_MB * 1024 * 1024) {
		throw new CliError(msg`This file is too large to import (over ${MAX_FILE_MB} MB).`);
	}
	const context = ctx.session.importContext();
	if (from === "keepass-kdbx") {
		const password = await filePassword(ctx, args, msg`Password for the KeePass file:`);
		let opened: { entries: never[]; attachments: number[] };
		try {
			opened = await invoke("fs_open_kdbx", {
				path: args.file,
				password,
				...(args.keyFile && { keyFile: args.keyFile }),
			});
		} catch (e) {
			throw new Error(kdbxErrorMessage(e));
		}
		// Stand-ins, never read: what comes back is only counted.
		const attachments = opened.attachments.map((size) => ({
			source: { kind: "bytes" as const, bytes: new Uint8Array() },
			size,
		}));
		return kdbxEntriesToResult({ entries: opened.entries, attachments }, context);
	}
	const provider = IMPORT_PROVIDERS.find((p) => p.id === from);
	const bytes = await readWhole(source);
	const raw = provider?.reads === "text" ? new TextDecoder().decode(bytes) : bytes;
	return parseImport(from as ImportProvider, raw, context);
}

/** A file with nothing in it to import. */
export function refuseEmpty(result: ImportResult): void {
	if (result.imported.length > 0 || result.alreadyHere || result.attachments?.length) return;
	const skipped = result.skipped;
	throw new CliError(
		skipped > 0
			? msg`${plural(skipped, {
					one: "This file held # item, but it didn't match a supported format.",
					other: "This file held # items, but none matched a supported format.",
				})}`
			: msg`No importable items were found in this file.`,
	);
}

/** What an import says after what it added: files and items it couldn't keep, and the parser's
 * own warnings. */
export function leftBehind(
	i18n: I18n,
	attachments: number,
	unreadable: number,
	warnings: string[],
): string[] {
	return [
		...(attachments > 0
			? [
					i18n._(
						msg`${plural(attachments, {
							one: "# attachment wasn't kept: the command-line app doesn't store attachments yet. Import the file in the desktop app to keep it.",
							other:
								"# attachments weren't kept: the command-line app doesn't store attachments yet. Import the file in the desktop app to keep them.",
						})}`,
					),
				]
			: []),
		...(unreadable > 0
			? [
					i18n._(
						msg`${plural(unreadable, {
							one: "# item in the file couldn't be opened.",
							other: "# items in the file couldn't be opened.",
						})}`,
					),
				]
			: []),
		...warnings,
	];
}

/** How many of a type, as "3 logins". */
function ofType(i18n: I18n, type: string, n: number): string {
	switch (type) {
		case "login":
			return i18n._(msg`${plural(n, { one: "# login", other: "# logins" })}`);
		case "card":
			return i18n._(msg`${plural(n, { one: "# card", other: "# cards" })}`);
		case "note":
			return i18n._(msg`${plural(n, { one: "# note", other: "# notes" })}`);
		case "identity":
			return i18n._(msg`${plural(n, { one: "# identity", other: "# identities" })}`);
		case "ssh-key":
			return i18n._(msg`${plural(n, { one: "# SSH key", other: "# SSH keys" })}`);
		default:
			return `${n} ${type}`;
	}
}

export async function importFile(ctx: Context, args: Args): Promise<Result> {
	const t = (m: MessageDescriptor) => ctx.i18n._(m);
	const vault = await openVault(ctx);
	const vaultName = vault.name;
	const from = await which(ctx, args, (file) => `bramble import ${file}`);
	const result = await parse(ctx, args, from);
	refuseEmpty(result);
	const split = splitAlreadyImported(ctx.session.entries(), result.imported);
	let similar = args.similar ?? false;
	const lookAlike = split.likelyDuplicates.length;
	if (!similar && lookAlike > 0 && ctx.ui.interactive) {
		similar = await ctx.ui.confirm(
			t(
				msg`${plural(lookAlike, {
					one: `# entry looks like one already in ${vaultName}, in another app's shape. Add it too?`,
					other: `# entries look like ones already in ${vaultName}, in another app's shape. Add them too?`,
				})}`,
			),
			"--include-similar",
		);
	}
	const adding: EntryData[] = [...split.fresh, ...(similar ? split.likelyDuplicates : [])];
	const now = new Date();
	const tag = importTagFor(now);
	if (adding.length > 0) await ctx.session.importMany(tagImport(adding, [], now).items);

	const already = split.duplicates + (result.alreadyHere ?? 0);
	const leftSimilar = similar ? 0 : split.likelyDuplicates.length;
	const attachments = result.attachments?.length ?? 0;
	const unreadable = result.leftOut?.items ?? 0;
	const byType = tallyByType(adding);
	const kinds = Object.entries(byType)
		.map(([type, n]) => ofType(ctx.i18n, type, n))
		.join(", ");
	const added = adding.length;
	// A value, not in the message: in a plural's branches `#` is the count.
	const importTag = `#${tag}`;
	const lines = [
		added > 0
			? t(
					msg`${plural(added, {
						one: `Imported # entry into ${vaultName} (${kinds}), tagged ${importTag}.`,
						other: `Imported # entries into ${vaultName} (${kinds}), tagged ${importTag}.`,
					})}`,
				)
			: t(msg`Nothing new: everything in this file is already in ${vaultName}.`),
		...(already > 0 && added > 0
			? [
					t(
						msg`${plural(already, {
							one: "# was already there.",
							other: "# were already there.",
						})}`,
					),
				]
			: []),
		...(leftSimilar > 0
			? [
					t(
						msg`${plural(leftSimilar, {
							one: "# entry looks like one already there and was left out; `--include-similar` adds it.",
							other:
								"# entries look like ones already there and were left out; `--include-similar` adds them.",
						})}`,
					),
				]
			: []),
		...leftBehind(ctx.i18n, attachments, unreadable, result.warnings),
	];
	return {
		data: {
			vault,
			from: CLI_NAMES[from],
			imported: adding.length,
			byType,
			alreadyThere: already,
			similarLeftOut: leftSimilar,
			attachmentsNotKept: attachments,
			unreadable,
			warnings: result.warnings,
			tag: adding.length > 0 ? tag : null,
		},
		text: lines.join("\n"),
	};
}
