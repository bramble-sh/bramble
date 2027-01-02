// What every command gets, and what it gives back. See docs/cli.md, "Output".

import type { StorageAdapter } from "@core/adapters/storage";
import type { BackupAsks, BackupKey } from "@core/backup/open-with";
import type { SecondFactor } from "@core/vault/two-factor";
import { z } from "@core/zod";
import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { CliError } from "../i18n";
import { type VaultSession, WrongPasswordError } from "../session/session";
import { findVault, readVaults, selectedVault } from "../session/vaults";
import type { CliSync } from "../sync/host";
import type { Ui } from "../ui";
import { openFile, readWhole } from "./files";
import { pickVault } from "./pick";

export interface Context {
	session: VaultSession;
	storage: StorageAdapter;
	ui: Ui;
	/** The command's messages, in its terminal's language. */
	i18n: I18n;
	/** `--vault`: the vault for this one command. */
	vault?: string;
	/** `--master-password` (or its stdin and environment forms), when given. */
	password?: string;
	/** `--key-file`, or `BRAMBLE_KEY_FILE`: the path of the key file for the vault or backup opened. */
	keyFile?: string;
	/** The `max-unlock` the open vault is under, in seconds: the shortest since its unlock, which the
	 * agent keeps. */
	maxUnlock?: number;
	/** Whether another process (the desktop app) wrote a vault since this one last read it. */
	changedElsewhere?: () => Promise<boolean>;
	/** The data dir in use, and whether it is the desktop app's. */
	where?: () => Promise<{ dataDir: string; sharedWithDesktop: boolean }>;
	/** The agent's sync host. */
	sync?: CliSync;
}

/** `data` is what `--json` prints after `"success": true`; `text` is what a person reads. */
export interface Result {
	data: Record<string, unknown>;
	text: string;
	/** `text` is one value to paste or capture (a password, a code): into a pipe or a file it goes
	 * with no newline after it, so `| pbcopy` copies the value alone. */
	bare?: true;
}

export const PASSWORD_FLAG = "--master-password";

/** How many times a terminal is asked for the master password before giving up, as sudo does. */
const TRIES = 3;

/** A new vault's master password: from the flags, or typed twice on the terminal. */
export async function newMasterPassword(ctx: Context): Promise<string> {
	let password = ctx.password;
	if (password === undefined) {
		password = await ctx.ui.secret(ctx.i18n._(msg`New master password:`), PASSWORD_FLAG);
		const again = await ctx.ui.secret(
			ctx.i18n._(
				msg({ message: "Type it again:", comment: "Asks for the new password a second time" }),
			),
			PASSWORD_FLAG,
		);
		if (again !== password) {
			throw new CliError(msg`The passwords didn't match. Nothing was created.`);
		}
	}
	if (password.length === 0) throw new CliError(msg`The master password can't be empty.`);
	return password;
}

/** The master password from the flags, or asked for on the terminal. */
export async function masterPassword(ctx: Context, prompt: string): Promise<string> {
	return ctx.password ?? (await ctx.ui.secret(prompt, PASSWORD_FLAG));
}

/** Longer than any key file: one is a few lines of text. */
const MAX_KEY_FILE = 4096;

/** The second factor a vault or a backup wants beside its master password, if it wants one. Fails
 * before the password is asked for where that couldn't open it. */
export async function secondFactorFor(
	asks: BackupAsks,
	keyFile: string | undefined,
	what: "vault" | "backup",
): Promise<SecondFactor | undefined> {
	const vault = what === "vault";
	if (!asks.password) {
		if (!asks.emergencyCode) throw new CliError(msg`This vault has no master password set.`);
		throw new CliError(
			vault
				? msg`Only its emergency code opens this vault here: \`bramble unlock --emergency-code\`.`
				: msg`Only its emergency code opens this backup here: pass --emergency-code.`,
		);
	}
	if (!asks.secondFactors) return undefined;
	// The password may be one that needs nothing more, which only trying it tells.
	const { notForAll } = asks.secondFactors;
	if (notForAll && (keyFile === undefined || !asks.secondFactors.keyFile)) return undefined;
	if (!asks.secondFactors.keyFile) {
		throw new CliError(
			vault
				? msg`This vault's second factor doesn't work in the terminal. Its emergency code does: \`bramble unlock --emergency-code\`.`
				: msg`This backup's second factor doesn't work in the terminal. Its emergency code does: pass --emergency-code.`,
		);
	}
	if (keyFile === undefined) {
		throw new CliError(
			vault
				? msg`This vault also needs its key file: \`bramble unlock --key-file <file>\`.`
				: msg`This backup also needs its key file: pass --key-file <file>.`,
		);
	}
	const source = await openFile(keyFile);
	const text = source.size > MAX_KEY_FILE ? "" : new TextDecoder().decode(await readWhole(source));
	return { kind: "key-file", text };
}

/** `--emergency-code`: the code piped in, or true to ask for it. */
export const emergencyCodeArg = z.union([z.literal(true), z.string()]).optional();

export async function askEmergencyCode(
	ctx: Context,
	given: string | true,
	asks: BackupAsks,
	what: "vault" | "backup",
): Promise<BackupKey> {
	if (!asks.emergencyCode) {
		throw new CliError(
			what === "vault"
				? msg`This vault has no emergency code.`
				: msg`This backup has no emergency code.`,
		);
	}
	const code =
		given === true
			? await ctx.ui.secret(ctx.i18n._(msg`Emergency code:`), "--emergency-code")
			: given;
	return { emergencyCode: code };
}

/** The vault `--vault` names, else the selected one, else one picked (or the error saying how). */
export async function vaultFor(ctx: Context, named = ctx.vault, command = "bramble select %") {
	const vaults = await readVaults(ctx.storage);
	if (named) return findVault(vaults, named);
	return (await selectedVault(ctx.storage)) ?? pickVault(ctx, vaults, undefined, command);
}

/** The vault this command acts on, unlocked: asks for its master password when it isn't open. */
export async function openVault(ctx: Context) {
	const vault = await vaultFor(ctx);
	if (ctx.session.open?.id === vault.id) {
		// The desktop app may have written it while it sat open here.
		if (await ctx.changedElsewhere?.()) await ctx.session.reload();
		return vault;
	}
	const factor = await secondFactorFor(await ctx.session.asks(vault), ctx.keyFile, "vault");
	const tries = ctx.password === undefined && ctx.ui.interactive ? TRIES : 1;
	for (let i = 0; i < tries; i++) {
		const vaultName = vault.name;
		const password = await masterPassword(ctx, ctx.i18n._(msg`Master password for ${vaultName}:`));
		if (await ctx.session.unlock(vault, { password, factor })) return vault;
		if (i < tries - 1) await ctx.ui.say(ctx.i18n._(msg`Incorrect master password. Try again.`));
	}
	throw new WrongPasswordError();
}
