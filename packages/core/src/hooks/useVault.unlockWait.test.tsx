/** @vitest-environment happy-dom */
// Android counts wrong master-password tries and makes the next one wait (UnlockAttempts.kt); its
// adapter rejects with UnlockWaitError. The unlock screens render the rejection's message as is,
// so it has to say when to try again, in the user's language.
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { UnlockWaitError } from "../adapters/crypto";
import type { Platform } from "../context/PlatformContext";
import { mountVault } from "../test/vault-harness";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";

afterEach(cleanup);

const slot = (kind: number) => ({
	kind,
	slotId: new Uint8Array(16),
	salt: new Uint8Array(16),
	verifier: new Uint8Array(32),
	wrapIv: new Uint8Array(12),
	wrappedVek: new Uint8Array(32),
});

vi.mock("../vault-format", async (importOriginal) => {
	const real = await importOriginal<typeof import("../vault-format")>();
	return {
		...real,
		decodeVaultBlob: () => ({
			slots: [slot(real.SLOT_KIND_PASSWORD), slot(real.SLOT_KIND_RECOVERY)],
			entriesIv: new Uint8Array(12),
			entriesCiphertext: new Uint8Array([1]),
		}),
	};
});

function platform(unwrap: () => Promise<boolean>): Platform {
	const meta = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: "vault-1", label: "", createdAt: 1 }] }],
	]);
	return {
		target: "android",
		storage: {
			getMeta: async (k: string) => meta.get(k),
			setMeta: async (k: string, v: unknown) => void meta.set(k, v),
			removeMeta: async (k: string) => void meta.delete(k),
			hasVault: async () => true,
			readVaultBlob: async () => new Uint8Array([1]),
			writeVaultBlob: async () => {},
			restoreVaultFromBackup: async () => false,
			readQuarantine: async () => null,
			writeQuarantine: async () => {},
		},
		crypto: {
			isLocked: async () => true,
			onExternalLock: () => () => {},
			onExternalChange: () => () => {},
			unwrapVekPassword: unwrap,
			lock: async () => {},
		},
		autofill: { clearIndex: async () => {}, setIndex: async () => {} },
		shell: {
			setActiveVault: async () => {},
			onSyncStatus: () => () => {},
			flushPendingCornerCapture: async () => false,
		},
		clipboard: {},
	} as unknown as Platform;
}

async function mounted(unwrap: () => Promise<boolean>) {
	const m = mountVault(platform(unwrap));
	await waitFor(() => expect(m.actions().unlock).toBeTypeOf("function"));
	return m;
}

it("says when to try the password again", async () => {
	const m = await mounted(async () => {
		throw new UnlockWaitError(30_000);
	});
	await expect(m.actions().unlock("pw")).rejects.toThrow("Too many tries. Try again in 1 minute.");
	expect(m.state().isLocked).toBe(true);
});

it("says when to try an emergency code again", async () => {
	const m = await mounted(async () => {
		throw new UnlockWaitError(240_000);
	});
	await expect(m.actions().unlockWithRecoveryCode("AAAA-BBBB")).rejects.toThrow(
		"Too many tries. Try again in 4 minutes.",
	);
});

it("leaves every other failure as it was", async () => {
	const m = await mounted(async () => {
		throw new Error("disk full");
	});
	await expect(m.actions().unlock("pw")).rejects.toThrow("disk full");
});
