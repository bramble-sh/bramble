import { describe, expect, it, vi } from "vitest";
import { ed25519Signer, fakeMailboxCrypto } from "../../test/mailbox-fakes";
import { memoryBlobStore } from "../../test/memory-blob-store";
import type { RosterPayload } from "../roster";
import { type MailboxApi, MailboxApiError } from "./api";
import type { InboxResponse } from "./protocol";
import { freshState } from "./state";
import { mailboxSync } from "./sync";
import type { MailboxVaultPort } from "./vault-port";

const MAILBOX = "M".repeat(43);
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const page = (over: Partial<InboxResponse>): InboxResponse => ({
	messages: [],
	blobs: [],
	wanted: [],
	wantedMore: false,
	markers: [],
	more: false,
	retentionDays: 365,
	usedBytes: 0,
	quotaBytes: null,
	serverTime: 0,
	...over,
});

describe("a mailbox round against a server that fabricates rows", () => {
	it("fabricated senders' rows post no snapshot request", async () => {
		const me = await ed25519Signer();
		const roster: RosterPayload = {
			devices: [
				{
					id: "laptop",
					publicKey: "pk",
					label: "laptop",
					addedAt: 1,
					hlc: { wall: 1, counter: 0, node: "laptop" },
					sigKey: me.sigKey,
				},
			],
			revoked: [],
		};
		const vault: MailboxVaultPort = {
			readLocal: async () => ({ entries: { entries: [], tombstones: [] }, roster }),
			previewRoster: async () => roster,
			apply: async () => ({ setAside: false, refused: [] }),
			flush: async () => true,
			quarantine: async () => {},
			current: () => true,
		};
		const strangers = Array.from({ length: 100 }, () => btoa(String.fromCharCode(...random(32))));
		let served = false;
		const posts: { to?: string[] }[] = [];
		const api = {
			mailboxId: MAILBOX,
			account: null,
			serverNow: () => Date.now(),
			ack: vi.fn(async () => {}),
			activate: vi.fn(async () => ({ members: [] })),
			members: vi.fn(async () => ({
				members: [{ sigKey: me.sigKey, status: "active", lastCheckedDay: 1 }],
			})),
			changeMembers: vi.fn(async () => ({ members: [] })),
			post: vi.fn(async (_id: string, _body: Uint8Array, to?: string[]) => {
				posts.push({ to });
				return { stored: true, recipients: 0 };
			}),
			inbox: vi.fn(async () => {
				if (served) return page({});
				served = true;
				return page({
					messages: strangers.map((sender, i) => ({
						id: `${i}`.padStart(22, "a"),
						sender,
						size: 1,
						createdAt: 0,
					})),
				});
			}),
			message: vi.fn(async () => null),
			wants: vi.fn(async () => {}),
		} as unknown as MailboxApi;
		const state = freshState(random);
		state.active = true;
		const engine = mailboxSync({
			api,
			crypto: fakeMailboxCrypto(MAILBOX, me),
			vault,
			blobs: {
				store: memoryBlobStore().store,
				mover: {
					upload: async () => ({ stored: true, recipients: 0 }),
					download: async () => "stored",
				},
			},
			groupKeyB64: "G",
			sigKey: me.sigKey,
			state: { load: async () => state, save: async () => {} },
		});
		await engine.sync();
		expect(posts.filter((p) => p.to)).toHaveLength(0);
		expect(posts.filter((p) => !p.to).length).toBeLessThanOrEqual(1);
		expect(state.gaps).toEqual([]);
		expect(Object.keys(state.senders)).toEqual([]);
	});
});

describe("a mailbox round on a collect-only account", () => {
	it("a changed wants list still reads collect_only, not unreachable", async () => {
		const me = await ed25519Signer();
		const roster: RosterPayload = {
			devices: [
				{
					id: "laptop",
					publicKey: "pk",
					label: "laptop",
					addedAt: 1,
					hlc: { wall: 1, counter: 0, node: "laptop" },
					sigKey: me.sigKey,
				},
			],
			revoked: [],
		};
		const vault: MailboxVaultPort = {
			readLocal: async () => ({ entries: { entries: [], tombstones: [] }, roster }),
			previewRoster: async () => roster,
			apply: async () => ({ setAside: false, refused: [] }),
			flush: async () => true,
			quarantine: async () => {},
			current: () => true,
		};
		const refuse = async () => {
			throw new MailboxApiError(402, "collect_only");
		};
		const api = {
			mailboxId: MAILBOX,
			account: null,
			serverNow: () => Date.now(),
			ack: vi.fn(async () => {}),
			activate: vi.fn(async () => ({ members: [] })),
			members: vi.fn(async () => ({
				members: [{ sigKey: me.sigKey, status: "active", lastCheckedDay: 1 }],
			})),
			changeMembers: vi.fn(async () => ({ members: [] })),
			post: vi.fn(refuse),
			inbox: vi.fn(async () => page({})),
			message: vi.fn(async () => null),
			wants: vi.fn(refuse),
		} as unknown as MailboxApi;
		const state = freshState(random);
		state.active = true;
		state.wants = ["a".repeat(64)];
		const engine = mailboxSync({
			api,
			crypto: fakeMailboxCrypto(MAILBOX, me),
			vault,
			blobs: {
				store: memoryBlobStore().store,
				mover: {
					upload: async () => ({ stored: true, recipients: 0 }),
					download: async () => "stored",
				},
			},
			groupKeyB64: "G",
			sigKey: me.sigKey,
			state: { load: async () => state, save: async () => {} },
		});
		expect(await engine.sync()).toBe("collect_only");
	});
});

describe("a mailbox round every request of which fails the same way", () => {
	async function roundFailingWith(failure: unknown) {
		const me = await ed25519Signer();
		const roster: RosterPayload = {
			devices: [
				{
					id: "laptop",
					publicKey: "pk",
					label: "laptop",
					addedAt: 1,
					hlc: { wall: 1, counter: 0, node: "laptop" },
					sigKey: me.sigKey,
				},
			],
			revoked: [],
		};
		const vault: MailboxVaultPort = {
			readLocal: async () => ({ entries: { entries: [], tombstones: [] }, roster }),
			previewRoster: async () => roster,
			apply: async () => ({ setAside: false, refused: [] }),
			flush: async () => true,
			quarantine: async () => {},
			current: () => true,
		};
		const refuse = async () => {
			throw failure;
		};
		const known: Record<string, unknown> = {
			mailboxId: MAILBOX,
			account: null,
			serverNow: () => Date.now(),
		};
		const api = new Proxy(known, {
			get: (target, key) => (typeof key === "string" && key in target ? target[key] : refuse),
		}) as unknown as MailboxApi;
		const engine = mailboxSync({
			api,
			crypto: fakeMailboxCrypto(MAILBOX, me),
			vault,
			blobs: {
				store: memoryBlobStore().store,
				mover: {
					upload: async () => ({ stored: true, recipients: 0 }),
					download: async () => "stored",
				},
			},
			groupKeyB64: "G",
			sigKey: me.sigKey,
			state: { load: async () => freshState(random), save: async () => {} },
		});
		return engine.sync();
	}

	it("a missing or wrong token reads token_required, not unreachable", async () => {
		// A private server refuses every /v1 request before its signature is even read.
		expect(await roundFailingWith(new MailboxApiError(403, "token_required"))).toBe(
			"token_required",
		);
	});

	it("a server this device's OS refuses to reach says why, not unreachable (#296)", async () => {
		const refused = (code: string) => Object.assign(new Error("refused"), { code });
		expect(await roundFailingWith(refused("https_required"))).toBe("https_required");
		expect(await roundFailingWith(refused("untrusted_certificate"))).toBe("untrusted_certificate");
	});

	it("any other failure is retried", async () => {
		expect(await roundFailingWith(new Error("The request timed out."))).toBe("retry");
	});
});

describe("a mailbox round on a server that never lists this device as active", () => {
	it("activates once more, sends nothing, and leaves the rest to the next round", async () => {
		const [me, phone] = [await ed25519Signer(), await ed25519Signer()];
		const roster: RosterPayload = {
			devices: [me, phone].map(({ sigKey }, i) => ({
				id: `d${i}`,
				publicKey: `pk${i}`,
				label: `d${i}`,
				addedAt: 1,
				hlc: { wall: 1, counter: 0, node: `d${i}` },
				sigKey,
			})),
			revoked: [],
		};
		const vault: MailboxVaultPort = {
			readLocal: async () => ({ entries: { entries: [], tombstones: [] }, roster }),
			previewRoster: async () => roster,
			apply: async () => ({ setAside: false, refused: [] }),
			flush: async () => true,
			quarantine: async () => {},
			current: () => true,
		};
		const calls: string[] = [];
		const known: Record<string, unknown> = {
			mailboxId: MAILBOX,
			server: "https://mailbox.test",
			account: "12345 67890 12345 67890 12345",
			serverNow: () => Date.now(),
		};
		const api = new Proxy(known, {
			get: (target, key) => {
				if (typeof key === "string" && key in target) return target[key];
				return async () => {
					calls.push(String(key));
					if (key === "activate") return { members: [] };
					throw new MailboxApiError(404, "not_found");
				};
			},
		}) as unknown as MailboxApi;
		const state = freshState(random);
		state.active = true;
		const engine = mailboxSync({
			api,
			crypto: fakeMailboxCrypto(MAILBOX, me),
			vault,
			groupKeyB64: "G",
			sigKey: me.sigKey,
			state: { load: async () => state, save: async () => {} },
		});
		expect(await engine.sync()).toBe("retry");
		expect(calls).toEqual(["attach", "activate", "attach"]);
		expect(state).toMatchObject({ active: false, toAnswer: { [phone.sigKey]: null } });
	});
});

describe("fetching on a collect-only account", () => {
	it("a round that was refused earlier still fetches a blob the mailbox holds", async () => {
		const me = await ed25519Signer();
		const phone = await ed25519Signer();
		const roster: RosterPayload = {
			devices: [
				{
					id: "laptop",
					publicKey: "pk",
					label: "laptop",
					addedAt: 1,
					hlc: { wall: 1, counter: 0, node: "laptop" },
					sigKey: me.sigKey,
				},
				{
					id: "phone",
					publicKey: "pk-phone",
					label: "phone",
					addedAt: 1,
					hlc: { wall: 1, counter: 0, node: "phone" },
					sigKey: phone.sigKey,
				},
			],
			revoked: [],
		};
		const entries = {
			entries: [],
			tombstones: [],
			files: [
				{
					id: "f1",
					hlc: { wall: 1, counter: 0, node: "laptop" },
					hash: "b".repeat(64),
					size: 10,
					wrappedFek: "x",
					fekIv: "x",
					noncePrefix: "x",
					metaBlob: "x",
					metaIv: "x",
				},
			],
		};
		const vault = {
			readLocal: async () => ({ entries, roster }),
			previewRoster: async () => roster,
			apply: async () => ({ setAside: false, refused: [] }),
			flush: async () => true,
			quarantine: async () => {},
			current: () => true,
		} as unknown as MailboxVaultPort;
		const refuse = async () => {
			throw new MailboxApiError(402, "collect_only");
		};
		const api = {
			mailboxId: MAILBOX,
			account: null,
			serverNow: () => Date.now(),
			ack: vi.fn(async () => {}),
			activate: vi.fn(async () => ({ members: [] })),
			members: vi.fn(async () => ({
				members: [{ sigKey: me.sigKey, status: "active", lastCheckedDay: 1 }],
			})),
			changeMembers: vi.fn(async () => ({ members: [] })),
			post: vi.fn(refuse),
			inbox: vi.fn(async () => page({})),
			message: vi.fn(async () => null),
			wants: vi.fn(refuse),
			blobRequest: vi.fn(async () => ({ url: "u", headers: {} })),
		} as unknown as MailboxApi;
		const download = vi.fn(async () => "stored" as const);
		const state = freshState(random);
		state.active = true;
		// Refused before the wants step: a device first active after the account lapsed.
		state.catchUp = true;
		const engine = mailboxSync({
			api,
			crypto: fakeMailboxCrypto(MAILBOX, me),
			vault,
			blobs: {
				store: memoryBlobStore().store,
				mover: { upload: async () => ({ stored: true, recipients: 0 }), download },
			},
			groupKeyB64: "G",
			sigKey: me.sigKey,
			state: { load: async () => state, save: async () => {} },
		});
		expect(await engine.sync()).toBe("collect_only");
		expect(download).toHaveBeenCalledTimes(1);
	});
});
