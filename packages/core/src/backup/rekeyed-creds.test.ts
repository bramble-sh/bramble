import { expect, it } from "vitest";
import {
	type BackupTargetConfig,
	backupTargetsKeyFor,
	FOREIGN_CREDS_ERROR,
	sealedSecrets,
	type WrappedCreds,
} from "./config";
import { openCredsToRekey, putRekeyedCreds, sealRekeyedCreds } from "./rekeyed-creds";

const SECRETS = { username: "me", password: "app password" };
const SERVER = { provider: "webdav" as const, serverUrl: "https://dav.example" };

/** One key at a time, as the app has; a ciphertext names the key it is under. */
function setup() {
	const meta = new Map<string, unknown>();
	let key = "old";
	const seal = async (plaintext: string): Promise<WrappedCreds> => ({
		iv: "iv",
		ciphertext: `${key}|${plaintext}`,
	});
	const open = async ({ ciphertext }: WrappedCreds) => {
		if (!ciphertext.startsWith(`${key}|`)) throw new Error("aes decrypt: aead::Error");
		return ciphertext.slice(key.length + 1);
	};
	const target = async (
		id: string,
		creds: BackupTargetConfig["creds"] | null = null,
		extra: Partial<BackupTargetConfig> = {},
	): Promise<BackupTargetConfig> => ({
		id,
		providerId: "custom",
		...SERVER,
		frequency: "daily",
		keep: 30,
		creds: creds ?? (await seal(sealedSecrets(SECRETS, SERVER))),
		...extra,
	});
	return {
		store: {
			getMeta: async <T>(k: string) => meta.get(k) as T | undefined,
			setMeta: async (k: string, v: unknown) => void meta.set(k, v),
		},
		crypto: { open, seal },
		target,
		changeKey: () => {
			key = "new";
		},
		keep: (vaultId: string, targets: BackupTargetConfig[]) =>
			void meta.set(backupTargetsKeyFor(vaultId), targets),
		list: (vaultId: string) => meta.get(backupTargetsKeyFor(vaultId)) as BackupTargetConfig[],
	};
}

/** The key changes, with `meanwhile` between the last look at the old one and the write. */
async function rekey(s: ReturnType<typeof setup>, vaultIds: string[], meanwhile = () => {}) {
	const opened = await openCredsToRekey(s.store, vaultIds, s.crypto.open);
	s.changeKey();
	const sealed = await sealRekeyedCreds(opened, s.crypto.seal);
	meanwhile();
	await putRekeyedCreds(s.store, sealed);
}

it("puts what the old key opened under the new one, in every vault's list, and nothing else", async () => {
	const s = setup();
	const other = await s.target("other", { iv: "iv", ciphertext: "another|x" });
	const held = await s.target("held", { wrap: "os" });
	s.keep("v1", [await s.target("own"), other, held]);
	s.keep("v2", [await s.target("carried")]);
	await rekey(s, ["v1", "v2", "v3"]);

	const [own, ...rest] = s.list("v1");
	const plaintext = sealedSecrets(SECRETS, SERVER);
	expect(await s.crypto.open(own!.creds as WrappedCreds)).toBe(plaintext);
	expect(await s.crypto.open(s.list("v2")[0]!.creds as WrappedCreds)).toBe(plaintext);
	expect(rest).toEqual([other, held]);
	expect(s.list("v3")).toBeUndefined();
});

it("leaves credentials alone that no backup may use as they are", async () => {
	const s = setup();
	// From before addresses went in, and sealed for another address: sealing either again under a new
	// ciphertext would lose the record that a copy of it is refused (old-form-creds.ts).
	const old = await s.target("old", await s.crypto.seal(JSON.stringify(SECRETS)));
	const moved = await s.target("moved", null, { serverUrl: "https://elsewhere.example" });
	s.keep("v1", [old, moved]);
	await rekey(s, ["v1"]);
	expect(s.list("v1")).toEqual([old, moved]);
});

it("keeps what was changed meanwhile", async () => {
	const s = setup();
	s.keep("v1", [await s.target("edited"), await s.target("removed"), await s.target("renamed")]);
	const edited = await s.target("edited", { iv: "iv", ciphertext: "new|typed again" });
	const renamed = { ...s.list("v1")[2]!, label: "Home server" };
	await rekey(s, ["v1"], () => s.keep("v1", [edited, renamed]));
	expect(s.list("v1")).toEqual([
		edited,
		{ ...renamed, creds: { iv: "iv", ciphertext: `new|${sealedSecrets(SECRETS, SERVER)}` } },
	]);
});

it("takes back a failure from a run that met the new key first, and no other", async () => {
	const s = setup();
	const failed = { failures: 2, failedAt: 5 };
	s.keep("v1", [
		await s.target("met", null, { lastError: FOREIGN_CREDS_ERROR, ...failed }),
		await s.target("down", null, { lastError: "HTTP 503", ...failed }),
	]);
	await rekey(s, ["v1"]);
	const [met, down] = s.list("v1");
	expect(met).toMatchObject({ lastError: undefined, failures: undefined, failedAt: undefined });
	expect(down).toMatchObject({ lastError: "HTTP 503", ...failed });
});

it("passes over a list or a target that is damaged, and still does the rest", async () => {
	const s = setup();
	const damaged = [{ id: "none" }, { id: "odd", creds: "?" }] as unknown as BackupTargetConfig[];
	s.keep("v1", [...damaged, await s.target("own")]);
	s.keep("v2", { not: "a list" } as unknown as BackupTargetConfig[]);
	const { getMeta } = s.store;
	s.store.getMeta = async (k) => {
		if (k === backupTargetsKeyFor("v3")) throw new Error("unreadable");
		return getMeta(k);
	};
	await rekey(s, ["v3", "v2", "v1"]);
	expect(s.list("v1").slice(0, 2)).toEqual(damaged);
	expect(await s.crypto.open(s.list("v1")[2]!.creds as WrappedCreds)).toBe(
		sealedSecrets(SECRETS, SERVER),
	);
	expect(s.list("v2")).toEqual({ not: "a list" });
});
