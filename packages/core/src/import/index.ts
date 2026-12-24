import { parseAliasVault } from "./aliasvault";
import { parseBitwarden } from "./bitwarden";
import { parseApplePasswords, parseGooglePasswords } from "./csv";
import { parseDashlane } from "./dashlane";
import { parseEnpass } from "./enpass";
import { parseFirefox } from "./firefox";
import { parseKeePass } from "./keepass";
import { parseLastPass } from "./lastpass";
import { parseMsecure } from "./msecure";
import { parseNordPass } from "./nordpass";
import { parseOnePassword } from "./onepassword";
import { parseProtonPass } from "./protonpass";
import { parseRoboForm } from "./roboform";
import type { ImportParser, ImportParserContext, ImportProvider, ImportResult } from "./types";

export { kdbxEntriesToResult } from "./kdbx";
export { tallyByType } from "./shared";
export type {
	ImportAttachment,
	ImportParserContext,
	ImportProvider,
	ImportResult,
	PlacedAttachment,
	SealedSource,
} from "./types";
export {
	parseAliasVault,
	parseApplePasswords,
	parseBitwarden,
	parseDashlane,
	parseEnpass,
	parseFirefox,
	parseGooglePasswords,
	parseKeePass,
	parseLastPass,
	parseMsecure,
	parseNordPass,
	parseOnePassword,
	parseProtonPass,
	parseRoboForm,
};

// A Map: a plain object would also answer to names it inherits, like "constructor".
const PARSERS = new Map<string, ImportParser>(
	Object.entries({
		bitwarden: parseBitwarden,
		onepassword: parseOnePassword,
		protonpass: parseProtonPass,
		keepass: parseKeePass,
		lastpass: parseLastPass,
		dashlane: parseDashlane,
		nordpass: parseNordPass,
		enpass: parseEnpass,
		aliasvault: parseAliasVault,
		roboform: parseRoboForm,
		msecure: parseMsecure,
		apple: parseApplePasswords,
		google: parseGooglePasswords,
		firefox: parseFirefox,
	} satisfies Record<ImportProvider, ImportParser>),
);

/**
 * Provider id. `keepass-kdbx` has no synchronous parser (opened in WASM), and
 * `credential-exchange` has no file at all (the OS hands us the payload).
 */
type ImportProviderId = ImportProvider | "keepass-kdbx" | "bramble" | "credential-exchange";

/** UI-facing description of a supported import provider. Icons live in the UI layer. */
export interface ImportProviderInfo {
	id: ImportProviderId;
	label: string;
	blurb: string;
	/** Absent for providers that don't read a file. */
	accept?: string;
	reads?: "text" | "bytes";
	/** kdbx: prompt for credentials and open via CryptoAdapter.openKdbx, not parseImport. */
	needsCredential?: boolean;
	/** No file picker: the payload arrives from the OS. Gated on the `credentialExchange` capability. */
	viaSystem?: boolean;
}

export const IMPORT_PROVIDERS: readonly ImportProviderInfo[] = [
	{
		// First because it is the best route where it exists: passkeys come across too, and
		// nothing is written to disk. Hidden unless the platform supports it.
		id: "credential-exchange",
		label: "Another app on this device",
		blurb: "Passwords, passkeys and codes, with no file in between",
		viaSystem: true,
	},
	{
		// Bramble's own format, so it is the only file import that keeps passkeys and
		// password history. An export is sealed under the password chosen for it, a backup
		// under its vault's master password; both merge. Offered only on the "Import a backup"
		// screen, never beside the other managers.
		id: "bramble",
		label: "Bramble (.bramble)",
		blurb: "A Bramble export or backup, merged into this vault, passkeys included",
		accept: ".bramble",
		reads: "bytes",
		needsCredential: true,
	},
	{
		id: "bitwarden",
		label: "Bitwarden",
		blurb: "Unencrypted .json export",
		accept: ".json,application/json",
		reads: "text",
	},
	{
		id: "onepassword",
		label: "1Password",
		// 1Password 7 and earlier write a folder: data.1pif inside it, or the folder zipped with its
		// files.
		blurb: ".1pux export, or data.1pif from 1Password 7 or earlier",
		accept: ".1pux,.zip,.1pif",
		reads: "bytes",
	},
	{
		id: "protonpass",
		label: "Proton Pass",
		// Proton leaves files out of the export, unlisted, unless this is on.
		blurb: "Unencrypted .zip export, with file attachments turned on",
		accept: ".zip",
		reads: "bytes",
	},
	{
		id: "lastpass",
		label: "LastPass",
		blurb: "Unencrypted .csv export",
		accept: ".csv,text/csv",
		reads: "text",
	},
	{
		id: "dashlane",
		label: "Dashlane",
		// The .zip, or one CSV from it: Safari unzips downloads.
		blurb: "Unencrypted CSV export (.zip)",
		accept: ".zip,.csv,text/csv",
		reads: "bytes",
	},
	{
		id: "nordpass",
		label: "NordPass",
		blurb: "Settings → Export items (.csv, no passkeys or attachments)",
		accept: ".csv,text/csv",
		reads: "text",
	},
	{
		id: "enpass",
		label: "Enpass",
		blurb: "Unencrypted .json export",
		accept: ".json,application/json",
		reads: "text",
	},
	{
		id: "roboform",
		label: "RoboForm",
		// Identities, and the credit cards inside them, never reach RoboForm's CSV.
		blurb: "Account & Data → Export (.csv, no identities or cards)",
		accept: ".csv,text/csv",
		reads: "text",
	},
	{
		id: "msecure",
		label: "mSecure",
		// The phone apps can't export.
		blurb: "Export to CSV, from the Mac or Windows app",
		accept: ".csv,text/csv",
		reads: "text",
	},
	{
		id: "aliasvault",
		label: "AliasVault",
		// AliasVault's own wording, and its own caveat: the CSV is its lossy export.
		blurb: "Import / Export → Export to CSV (no passkeys or attachments)",
		accept: ".csv,text/csv",
		reads: "text",
	},
	{
		id: "keepass",
		label: "KeePass (XML)",
		blurb: "File → Export → KeePass 2.x XML",
		accept: ".xml,text/xml,application/xml",
		reads: "text",
	},
	{
		id: "keepass-kdbx",
		label: "KeePass (.kdbx)",
		blurb: "Encrypted .kdbx database (KDBX4)",
		accept: ".kdbx",
		reads: "bytes",
		needsCredential: true,
	},
	{
		id: "apple",
		label: "Apple Passwords",
		blurb: "Passwords → Export All Passwords (.csv)",
		accept: ".csv,text/csv",
		reads: "text",
	},
	{
		id: "google",
		// Matches the label the CSV parser names in its "wrong file" error, so the message
		// points at a card the user can actually see.
		label: "Google Password Manager",
		blurb: "passwords.google.com → Export (.csv)",
		accept: ".csv,text/csv",
		reads: "text",
	},
	{
		id: "firefox",
		label: "Firefox",
		blurb: "about:logins → ⋯ → Export Passwords (.csv)",
		accept: ".csv,text/csv",
		reads: "text",
	},
];

/** Parse a provider export into normalized entries. Read the file as the provider's `reads` kind. */
export function parseImport(
	provider: ImportProvider,
	raw: string | Uint8Array,
	context: ImportParserContext,
): ImportResult | Promise<ImportResult> {
	const parser = PARSERS.get(provider);
	if (typeof parser !== "function") throw new TypeError(`No parser for ${provider}`);
	return parser(raw, context);
}
