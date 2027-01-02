// The self-hosted server's environment, validated with zod. A bad value stops the server before it
// listens, and the message names the variable, never its value (one of them is a secret).

import { readFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { z } from "zod";
import { plainAddress } from "../hosted/address.ts";

/** Whether an address is one of `list`'s addresses or networks (`10.0.0.0/8`); null if any entry is
 * neither. */
function addressList(list: string): ((ip: string) => boolean) | null {
	const listed = new BlockList();
	for (const entry of list.split(",")) {
		const [ip = "", bits, ...rest] = entry.trim().split("/");
		const version = isIP(ip);
		const widest = version === 4 ? 32 : 128;
		const prefix = bits === undefined ? widest : /^\d+$/.test(bits) ? Number(bits) : -1;
		if (version === 0 || rest.length > 0 || prefix < 0 || prefix > widest) return null;
		listed.addSubnet(ip, prefix, version === 4 ? "ipv4" : "ipv6");
	}
	return (address) => {
		const ip = plainAddress(address);
		const version = isIP(ip);
		return version !== 0 && listed.check(ip, version === 4 ? "ipv4" : "ipv6");
	};
}

export const ConfigSchema = z.object({
	PORT: z.coerce.number().int().min(0).max(65535).default(7401),
	DATA_DIR: z.string().min(1).default("./data"),
	/** The app's rule (packages/core/src/sync/mailbox/config.ts): at least 16 of A-Z a-z 0-9 _ -. */
	MAILBOX_TOKEN: z
		.string()
		.regex(/^[A-Za-z0-9_-]{16,}$/)
		.optional(),
	RETENTION_MAX_DAYS: z.coerce.number().int().min(1).max(3650).default(365),
	/** "1" while the data moves to another server: read-only, and no sweep. */
	FROZEN: z.enum(["0", "1"]).default("0"),
	QUOTA_BYTES: z.coerce.number().int().positive().optional(),
	// Hosted mode, set by ACCOUNT_KEY: mailboxes belong to paid accounts (src/hosted), and billing
	// reaches them through the accounts API on ACCOUNTS_PORT with ACCOUNTS_TOKEN.
	/** 32 random bytes, base64: keys the hash an account number is stored as. */
	ACCOUNT_KEY: z
		.string()
		.regex(/^[A-Za-z0-9+/]{43}=$/)
		.optional(),
	ACCOUNTS_TOKEN: z
		.string()
		.regex(/^[A-Za-z0-9_-]{32,}$/)
		.optional(),
	ACCOUNTS_PORT: z.coerce.number().int().min(0).max(65535).default(7402),
	/** The address the accounts API listens on: this machine alone unless set, e.g. to the address
	 * on the network only billing shares. */
	ACCOUNTS_HOST: z.string().min(1).default("127.0.0.1"),
	ACCOUNT_QUOTA_BYTES: z.coerce.number().int().positive().default(1_000_000_000),
	ACCOUNT_MAX_MAILBOXES: z.coerce.number().int().positive().default(20),
	/** The header the reverse proxy names the requester's address in. */
	ADDRESS_HEADER: z.string().min(1).default("x-forwarded-for"),
	/** Who may name it: the proxy's address or network, comma-separated. By default this machine and
	 * private networks, where a proxy sits; anyone else is limited as their own socket's address. */
	TRUST_PROXY: z
		.string()
		.default("127.0.0.0/8,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7")
		.transform((list, ctx) => {
			const trusts = addressList(list);
			if (!trusts) ctx.addIssue("not addresses");
			return trusts ?? z.NEVER;
		}),
});

/** Secrets that can also come from a file, `<NAME>_FILE`, so they stay out of the environment. */
const FILE_SECRETS = ["MAILBOX_TOKEN", "ACCOUNT_KEY", "ACCOUNTS_TOKEN"] as const;

export interface Config {
	port: number;
	dataDir: string;
	token: string | null;
	retentionMaxDays: number;
	frozen: boolean;
	quotaBytes: number | null;
	/** Hosted mode: accounts, their limits, and billing's API. Null on a self-hosted server. */
	hosted: {
		accountKey: string;
		accountsToken: string;
		accountsPort: number;
		accountsHost: string;
		quotaBytes: number;
		maxMailboxes: number;
		addressHeader: string;
		trustsProxy: (address: string) => boolean;
	} | null;
}

export class ConfigError extends Error {
	/** `detail` is an error code such as EACCES: never a value, which may be the secret. */
	constructor(variable: string, problem = "Invalid", detail?: string) {
		super(`${problem} ${variable}${detail ? ` (${detail})` : ""}; see services/mailbox/README.md`);
		this.name = "ConfigError";
	}
}

/** A Node error's code (ENOENT, EACCES), for a message that says why without saying what. */
export function errorCode(err: unknown): string | undefined {
	const code = (err as { code?: unknown } | null)?.code;
	return typeof code === "string" && /^E[A-Z]+$/.test(code) ? code : undefined;
}

export function parseConfig(
	env: Record<string, string | undefined>,
	readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): Config {
	// An empty variable means unset, as it does to a shell.
	const set = (k: string) => (env[k] === "" ? undefined : env[k]);
	const present: Record<string, string> = {};
	for (const k of Object.keys(ConfigSchema.shape)) {
		const v = set(k);
		if (v !== undefined) present[k] = v;
	}
	for (const name of FILE_SECRETS) {
		const path = set(`${name}_FILE`);
		if (path === undefined) continue;
		if (present[name] !== undefined)
			throw new ConfigError(`${name} and ${name}_FILE`, "Set only one of");
		let contents: string;
		try {
			contents = readFile(path);
		} catch (err) {
			throw new ConfigError(`${name}_FILE`, "Unreadable", errorCode(err));
		}
		// The newline `echo` and most editors end a file with.
		const value = contents.replace(/\r?\n$/, "");
		if (!ConfigSchema.shape[name].safeParse(value).success)
			throw new ConfigError(
				`${name}_FILE`,
				name === "ACCOUNT_KEY" ? "Invalid key in" : "Invalid token in",
			);
		present[name] = value;
	}
	const parsed = ConfigSchema.safeParse(present);
	if (!parsed.success)
		throw new ConfigError(String(parsed.error.issues[0]?.path[0] ?? "configuration"));
	const c = parsed.data;
	if (c.ACCOUNT_KEY && !c.ACCOUNTS_TOKEN)
		throw new ConfigError("ACCOUNTS_TOKEN", "Hosted mode needs");
	if (c.ACCOUNTS_TOKEN && !c.ACCOUNT_KEY) throw new ConfigError("ACCOUNT_KEY", "Hosted mode needs");
	// Hosted, mailboxes are paid for by accounts, and a shared token would let anyone past that.
	if (c.ACCOUNT_KEY && c.MAILBOX_TOKEN)
		throw new ConfigError("MAILBOX_TOKEN", "Hosted mode takes no");
	if (c.ACCOUNT_KEY && c.ACCOUNTS_PORT !== 0 && c.ACCOUNTS_PORT === c.PORT)
		throw new ConfigError("ACCOUNTS_PORT", "Same as PORT:");
	return {
		port: c.PORT,
		dataDir: c.DATA_DIR,
		token: c.MAILBOX_TOKEN ?? null,
		retentionMaxDays: c.RETENTION_MAX_DAYS,
		frozen: c.FROZEN === "1",
		quotaBytes: c.QUOTA_BYTES ?? null,
		hosted:
			c.ACCOUNT_KEY && c.ACCOUNTS_TOKEN
				? {
						accountKey: c.ACCOUNT_KEY,
						accountsToken: c.ACCOUNTS_TOKEN,
						accountsPort: c.ACCOUNTS_PORT,
						accountsHost: c.ACCOUNTS_HOST,
						quotaBytes: c.ACCOUNT_QUOTA_BYTES,
						maxMailboxes: c.ACCOUNT_MAX_MAILBOXES,
						addressHeader: c.ADDRESS_HEADER,
						trustsProxy: c.TRUST_PROXY,
					}
				: null,
	};
}
