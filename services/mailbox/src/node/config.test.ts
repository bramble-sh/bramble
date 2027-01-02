import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, parseConfig } from "./config.ts";

describe("parseConfig", () => {
	it("defaults to port 7401, ./data, 365 days, no token, not frozen and no quota", () => {
		expect(parseConfig({})).toEqual({
			port: 7401,
			dataDir: "./data",
			token: null,
			retentionMaxDays: 365,
			frozen: false,
			quotaBytes: null,
			hosted: null,
		});
	});

	it("reads every variable", () => {
		expect(
			parseConfig({
				PORT: "9000",
				DATA_DIR: "/var/lib/mailbox",
				MAILBOX_TOKEN: "a-private-token-0123",
				RETENTION_MAX_DAYS: "30",
				FROZEN: "1",
				QUOTA_BYTES: "1073741824",
			}),
		).toEqual({
			port: 9000,
			dataDir: "/var/lib/mailbox",
			token: "a-private-token-0123",
			retentionMaxDays: 30,
			frozen: true,
			quotaBytes: 1073741824,
			hosted: null,
		});
	});

	it("takes FROZEN as 0 or 1 only", () => {
		expect(() => parseConfig({ FROZEN: "yes" })).toThrow(ConfigError);
	});

	it("treats an empty variable as unset", () => {
		expect(parseConfig({ QUOTA_BYTES: "", MAILBOX_TOKEN: "" }).quotaBytes).toBeNull();
	});

	it("refuses a short token without echoing it", () => {
		expect(() => parseConfig({ MAILBOX_TOKEN: "short-secret" })).toThrow(ConfigError);
		try {
			parseConfig({ MAILBOX_TOKEN: "short-secret" });
		} catch (e) {
			expect(String(e)).toContain("MAILBOX_TOKEN");
			expect(String(e)).not.toContain("short-secret");
		}
	});

	it("refuses a retention outside 1 to 3650 days and a non-numeric quota", () => {
		expect(() => parseConfig({ RETENTION_MAX_DAYS: "0" })).toThrow(ConfigError);
		expect(() => parseConfig({ RETENTION_MAX_DAYS: "3651" })).toThrow(ConfigError);
		expect(() => parseConfig({ QUOTA_BYTES: "lots" })).toThrow(/QUOTA_BYTES/);
	});
	describe("MAILBOX_TOKEN_FILE", () => {
		const files = (map: Record<string, string>) => (path: string) => {
			const contents = map[path];
			if (contents === undefined) throw new Error(`ENOENT: ${path}`);
			return contents;
		};

		it("reads the token from the file, without the newline it ends with", () => {
			const read = files({ "/run/secrets/mailbox-token": "a-private-token-0123\n" });
			expect(parseConfig({ MAILBOX_TOKEN_FILE: "/run/secrets/mailbox-token" }, read).token).toBe(
				"a-private-token-0123",
			);
		});

		it("reads a real file", () => {
			const dir = mkdtempSync(join(tmpdir(), "mailbox-config-"));
			const path = join(dir, "token");
			writeFileSync(path, "a-private-token-0123\r\n");
			try {
				expect(parseConfig({ MAILBOX_TOKEN_FILE: path }).token).toBe("a-private-token-0123");
			} finally {
				rmSync(dir, { recursive: true });
			}
		});

		it("refuses both at once", () => {
			const read = files({ "/t": "a-private-token-0123" });
			expect(() =>
				parseConfig({ MAILBOX_TOKEN: "a-private-token-4567", MAILBOX_TOKEN_FILE: "/t" }, read),
			).toThrow(/Set only one of MAILBOX_TOKEN and MAILBOX_TOKEN_FILE/);
		});

		it("refuses a missing file, naming the variable and why", () => {
			expect(() => parseConfig({ MAILBOX_TOKEN_FILE: "/nowhere/mailbox-token" })).toThrow(
				/Unreadable MAILBOX_TOKEN_FILE \(ENOENT\)/,
			);
		});

		it("refuses a bad token in the file without echoing it", () => {
			for (const contents of [
				"short-secret",
				"",
				"a-private-token-0123\n\n",
				" a-private-token-0123",
				"\uFEFFa-private-token-0123",
				"\n",
			]) {
				const read = files({ "/t": contents });
				expect(() => parseConfig({ MAILBOX_TOKEN_FILE: "/t" }, read)).toThrow(
					/Invalid token in MAILBOX_TOKEN_FILE/,
				);
				try {
					parseConfig({ MAILBOX_TOKEN_FILE: "/t" }, read);
				} catch (e) {
					if (contents.trim()) expect(String(e)).not.toContain(contents.trim());
				}
			}
		});

		it("treats an empty MAILBOX_TOKEN_FILE as unset", () => {
			expect(parseConfig({ MAILBOX_TOKEN_FILE: "" }, files({})).token).toBeNull();
		});
	});
});

describe("hosted mode", () => {
	const KEY = Buffer.from(new Uint8Array(32).fill(1)).toString("base64");
	const TOKEN = "a".repeat(32);

	it("is on with an account key and an accounts token, with the Worker's defaults", () => {
		expect(parseConfig({ ACCOUNT_KEY: KEY, ACCOUNTS_TOKEN: TOKEN }).hosted).toEqual({
			accountKey: KEY,
			accountsToken: TOKEN,
			accountsPort: 7402,
			accountsHost: "127.0.0.1",
			quotaBytes: 1_000_000_000,
			maxMailboxes: 20,
			addressHeader: "x-forwarded-for",
			trustsProxy: expect.any(Function),
		});
	});

	it("takes no mailbox token, and an accounts port of its own", () => {
		expect(() =>
			parseConfig({ ACCOUNT_KEY: KEY, ACCOUNTS_TOKEN: TOKEN, MAILBOX_TOKEN: "m".repeat(20) }),
		).toThrow(/Hosted mode takes no MAILBOX_TOKEN/);
		expect(() =>
			parseConfig({ ACCOUNT_KEY: KEY, ACCOUNTS_TOKEN: TOKEN, PORT: "7401", ACCOUNTS_PORT: "7401" }),
		).toThrow(/ACCOUNTS_PORT/);
		expect(
			parseConfig({ ACCOUNT_KEY: KEY, ACCOUNTS_TOKEN: TOKEN, ACCOUNTS_HOST: "172.31.0.10" }).hosted
				?.accountsHost,
		).toBe("172.31.0.10");
	});

	it("trusts the proxy's address header from this machine and private networks, unless told whose", () => {
		const trusts = (list?: string) => {
			const { hosted } = parseConfig({
				ACCOUNT_KEY: KEY,
				ACCOUNTS_TOKEN: TOKEN,
				...(list === undefined ? {} : { TRUST_PROXY: list }),
			});
			return (ip: string) => hosted?.trustsProxy(ip);
		};
		const byDefault = trusts();
		for (const ip of [
			"127.0.0.1",
			"::1",
			"::ffff:172.30.0.2",
			"10.1.2.3",
			"192.168.1.9",
			"fd30::2",
		])
			expect([ip, byDefault(ip)]).toEqual([ip, true]);
		for (const ip of ["203.0.113.9", "::ffff:203.0.113.9", "172.32.0.1", "2001:db8::1", "", "x"])
			expect([ip, byDefault(ip)]).toEqual([ip, false]);
		const one = trusts("172.30.0.2, fd30::/64");
		expect([one("172.30.0.2"), one("fd30::9"), one("172.30.0.3"), one("127.0.0.1")]).toEqual([
			true,
			true,
			false,
			false,
		]);
		expect(trusts("")("127.0.0.1")).toBe(true);
		for (const bad of ["caddy", "10.0.0.0/33", "10.0.0.0/", "10.0.0.0/8/8", ","])
			expect(() => trusts(bad), bad).toThrow(/TRUST_PROXY/);
	});

	it("needs both, and names what's missing", () => {
		expect(() => parseConfig({ ACCOUNT_KEY: KEY })).toThrow(/Hosted mode needs ACCOUNTS_TOKEN/);
		expect(() => parseConfig({ ACCOUNTS_TOKEN: TOKEN })).toThrow(/Hosted mode needs ACCOUNT_KEY/);
	});

	it("refuses a key that isn't 32 bytes of base64, without saying the key", () => {
		let message = "";
		try {
			parseConfig({ ACCOUNT_KEY: "short", ACCOUNTS_TOKEN: TOKEN });
		} catch (err) {
			message = (err as Error).message;
		}
		expect(message).toMatch(/Invalid ACCOUNT_KEY/);
		expect(message).not.toContain("short");
	});

	it("reads the key and token from files", () => {
		const dir = mkdtempSync(join(tmpdir(), "mailbox-config-"));
		try {
			writeFileSync(join(dir, "key"), `${KEY}\n`);
			writeFileSync(join(dir, "token"), TOKEN);
			const hosted = parseConfig({
				ACCOUNT_KEY_FILE: join(dir, "key"),
				ACCOUNTS_TOKEN_FILE: join(dir, "token"),
			}).hosted;
			expect(hosted?.accountKey).toBe(KEY);
			expect(hosted?.accountsToken).toBe(TOKEN);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
