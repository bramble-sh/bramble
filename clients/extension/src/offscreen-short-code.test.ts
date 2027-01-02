import { ShortCodeClaimError } from "@core/sync/transport/short-code-courier";
import { afterEach, describe, expect, it, vi } from "vitest";

// The sync host's half of the short code: the invite serves it and reports wrong tries to the
// popup, and a claim runs the courier on the host's own crypto.

const sent = vi.hoisted(() => {
	const sent: { type?: string; payload?: unknown }[] = [];
	vi.stubGlobal("chrome", {
		runtime: { sendMessage: async (m: { type?: string; payload?: unknown }) => void sent.push(m) },
	});
	return sent;
});

vi.mock("./wasm-loader", () => ({ loadWasm: async () => ({ marker: "host wasm" }) }));

type Captured = Partial<import("@core/sync/transport/enroll-host").EnrollOptions>;
const captured = vi.hoisted(() => ({ opts: null as Captured | null }));
vi.mock("@core/sync/transport/enroll-host", async (importOriginal) => ({
	...(await importOriginal<typeof import("@core/sync/transport/enroll-host")>()),
	startEnroll: async (_role: string, opts: Captured) => {
		captured.opts = opts;
		return { stop: () => {} };
	},
}));

const courier = vi.hoisted(() => ({ claimShortCode: vi.fn() }));
vi.mock("@core/sync/transport/short-code-courier", async (importOriginal) => ({
	...(await importOriginal<typeof import("@core/sync/transport/short-code-courier")>()),
	claimShortCode: courier.claimShortCode,
}));

import { handleHostMessage } from "./offscreen-core";

const CODE = { room: "4821", secret: "73914562830", relayUrl: null };
const events = () => sent.filter((m) => m.type === "SYNC_EVENT").map((m) => m.payload);

afterEach(() => {
	courier.claimShortCode.mockReset();
	sent.length = 0;
});

describe("the short code on the extension's sync host", () => {
	it("serves the invite's short code and tells the popup about wrong tries and its end", async () => {
		const shortCode = { code: CODE, pairingCode: "bramble-pair-1.e30=" };
		await handleHostMessage("SYNC_ENROLL_INVITE", {
			vaultId: "vault-a",
			relayUrl: "wss://relay.invalid",
			groupKeyB64: "k",
			psk: "psk",
			devicePrivB64: "priv",
			roster: { devices: [], revoked: [] },
			entries: { entries: [], tombstones: [] },
			shortCode,
		});
		expect(captured.opts?.shortCode).toEqual(shortCode);
		captured.opts?.onShortCodeWrongTry?.(3);
		captured.opts?.onShortCodeWithdrawn?.();
		captured.opts?.onShortCodeEnded?.(true);
		expect(events()).toEqual([
			{ kind: "short-code-wrong-try", triesLeft: 3 },
			{ kind: "short-code-withdrawn" },
			{ kind: "short-code-ended", claimed: true },
		]);
	});

	it("claims a short code with the host's crypto", async () => {
		courier.claimShortCode.mockResolvedValue("bramble-pair-1.e30=");
		expect(await handleHostMessage("SYNC_SHORT_CODE_CLAIM", CODE)).toEqual({
			ok: true,
			data: "bramble-pair-1.e30=",
		});
		expect(courier.claimShortCode).toHaveBeenCalledWith(
			expect.objectContaining({ code: CODE, wasm: { marker: "host wasm" } }),
		);
	});

	it("answers a failed claim with the message for the user", async () => {
		courier.claimShortCode.mockRejectedValue(new ShortCodeClaimError("mismatch"));
		expect(await handleHostMessage("SYNC_SHORT_CODE_CLAIM", CODE)).toEqual({
			ok: false,
			error: "That code didn't work. Check it and try again.",
		});
	});

	it("refuses a malformed code without trying it", async () => {
		const res = await handleHostMessage("SYNC_SHORT_CODE_CLAIM", { ...CODE, secret: "1" });
		expect(res.ok).toBe(false);
		expect(courier.claimShortCode).not.toHaveBeenCalled();
	});
});
