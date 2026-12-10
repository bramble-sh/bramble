// Fakes for the short-code courier: an in-memory room every member of which is linked to every
// other, and a crypto core whose Noise is a three-message stand-in and whose PAKE messages and tags
// are opaque tokens, so no frame ever carries the password.

import { vi } from "vitest";
import { makeChannel } from "../sync/transport/channel";
import type { PeerSession } from "../sync/transport/mesh";
import type { PeerSource } from "../sync/transport/peer-session";
import type { CourierWasm } from "../sync/transport/short-code-courier";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";

interface Member {
	onPeer: (peer: PeerSession) => void;
	links: (() => void)[];
	stopped: boolean;
}

export function fakeRoom() {
	const members: Member[] = [];
	/** Every frame any member sent, in order. */
	const sent: string[] = [];
	let names = 0;

	const link = (a: Member, b: Member) => {
		let closed = false;
		const close = () => {
			closed = true;
		};
		let toA: (d: string) => void = () => {};
		let toB: (d: string) => void = () => {};
		const ca = makeChannel((d) => {
			if (closed) return;
			sent.push(d);
			toB(d);
		});
		const cb = makeChannel((d) => {
			if (closed) return;
			sent.push(d);
			toA(d);
		});
		toA = ca.push;
		toB = cb.push;
		a.links.push(close);
		b.links.push(close);
		const nameA = `m${names++}`;
		const nameB = `m${names++}`;
		b.onPeer({ remotePubkey: nameA, initiator: false, channel: cb.channel, close });
		a.onPeer({ remotePubkey: nameB, initiator: true, channel: ca.channel, close });
	};

	const join = (onPeer: (peer: PeerSession) => void): Member => {
		const me: Member = { onPeer, links: [], stopped: false };
		const others = members.filter((m) => !m.stopped);
		members.push(me);
		for (const other of others) link(me, other);
		return me;
	};

	const source: PeerSource = async ({ onPeer }) => {
		const me = join(onPeer);
		return {
			stop() {
				me.stopped = true;
				for (const close of me.links) close();
			},
		};
	};

	/** A member the test drives by hand: each peer that links to it arrives from next(). */
	const raw = () => {
		const queue: PeerSession[] = [];
		let waiting: ((p: PeerSession) => void) | null = null;
		join((peer) => {
			if (waiting) {
				const resolve = waiting;
				waiting = null;
				resolve(peer);
			} else queue.push(peer);
		});
		return {
			next: (): Promise<PeerSession> =>
				new Promise((resolve) => {
					const p = queue.shift();
					if (p) resolve(p);
					else waiting = resolve;
				}),
		};
	};

	return { source, raw, sent };
}

/** PAKE state both sides of a test share, standing in for the math that makes tags agree. */
export function sharedPake() {
	let n = 0;
	const messages = new Map<string, string>();
	const tags = new Map<string, { password: string; initiator: boolean }>();
	return { next: () => ++n, messages, tags };
}

const TAG_BYTES = 18;

/** A key or KEM ciphertext of ML-KEM-768's size whose first bytes are `tag`. */
function sized(tag: Uint8Array, bytes: number): string {
	const out = new Uint8Array(bytes);
	out.set(tag);
	return bytesToBase64(out);
}

const reversed = (text: string) => [...text].reverse().join("");

/**
 * A stand-in for the core's ML-KEM seal, sizes included. A key and the KEM ciphertexts made for it
 * share a random tag, the seal is the text reversed and base64'd, and a session's key opens once.
 */
export function fakeShortCodeKem(live: (sid: number) => unknown = () => undefined) {
	const keys = new Map<number, string>();
	const tagOf = (b64: string) => b64.slice(0, (TAG_BYTES / 3) * 4);
	return {
		short_code_kem_keypair: vi.fn((sid: number) => {
			live(sid);
			const ek = sized(crypto.getRandomValues(new Uint8Array(TAG_BYTES)), 1184);
			keys.set(sid, ek);
			return ek;
		}),
		short_code_kem_seal: vi.fn((sid: number, ek: string, plaintext: string) => {
			live(sid);
			if (base64ToBytes(ek).length !== 1184) throw new Error("short code: bad key");
			const tag = base64ToBytes(ek).slice(0, TAG_BYTES);
			return {
				kem: sized(tag, 1088),
				sealed: bytesToBase64(new TextEncoder().encode(reversed(plaintext))),
			};
		}),
		short_code_kem_open: vi.fn((sid: number, kem: string, sealed: string) => {
			const ek = keys.get(sid);
			keys.delete(sid);
			live(sid);
			if (!ek || kem.length !== 1452 || tagOf(kem) !== tagOf(ek))
				throw new Error("short code: seal does not open");
			return reversed(new TextDecoder().decode(base64ToBytes(sealed)));
		}),
	};
}

/** One device's core. Sessions closed with handshake_close refuse everything after. */
export function fakeCourierWasm(pake: ReturnType<typeof sharedPake>) {
	let keys = 0;
	let ids = 0;
	const sessions = new Map<
		number,
		{ initiator: boolean; pub: string; peerPub?: string; closed?: boolean }
	>();
	const pakes = new Map<number, { password: string; initiator: boolean; peerOk?: boolean }>();
	const live = (sid: number) => {
		const s = sessions.get(sid);
		if (!s || s.closed) throw new Error("no such session");
		return s;
	};
	const wasm = {
		...fakeShortCodeKem(live),
		nostr_generate_key: () => ({ secretKey: "AA==", publicKey: "AA==" }),
		nostr_sign: () => "AA==",
		nostr_verify: () => true,
		handshake_generate_keypair: vi.fn(() => {
			const k = `${++keys}-${Math.random().toString(36).slice(2, 8)}`;
			return { privateKey: `priv-${k}`, publicKey: `pub-${k}` };
		}),
		handshake_enroll_initiator: vi.fn((priv: string, _psk: string) => {
			const sid = ++ids;
			const pub = priv.replace("priv-", "pub-");
			sessions.set(sid, { initiator: true, pub });
			return { sessionId: sid, message: JSON.stringify({ n: 1, pub }) };
		}),
		handshake_enroll_responder: vi.fn((priv: string, _psk: string) => {
			const sid = ++ids;
			sessions.set(sid, { initiator: false, pub: priv.replace("priv-", "pub-") });
			return sid;
		}),
		handshake_read: vi.fn((sid: number, message: string) => {
			const s = live(sid);
			const m = JSON.parse(message) as { n: number; pub?: string };
			if (m.pub) s.peerPub = m.pub;
			if (!s.initiator && m.n === 1)
				return { message: JSON.stringify({ n: 2, pub: s.pub }), done: false };
			if (s.initiator && m.n === 2) return { message: JSON.stringify({ n: 3 }), done: true };
			if (!s.initiator && m.n === 3) return { done: true };
			throw new Error("out of order");
		}),
		handshake_remote_static: vi.fn((sid: number) => live(sid).peerPub ?? ""),
		handshake_encrypt: vi.fn((sid: number, pt: string) => {
			live(sid);
			return pt;
		}),
		handshake_decrypt: vi.fn((sid: number, ct: string) => {
			live(sid);
			return ct;
		}),
		handshake_close: vi.fn((sid: number) => {
			const s = sessions.get(sid);
			if (s) s.closed = true;
		}),
		pairing_pake_start: vi.fn(
			(sid: number, password: string, _salt: string, _own: string, initiator: boolean) => {
				live(sid);
				pakes.set(sid, { password, initiator });
				const token = `Y${pake.next()}`;
				pake.messages.set(token, password);
				return token;
			},
		),
		pairing_pake_finish: vi.fn((sid: number, peerMessage: string) => {
			const p = pakes.get(sid);
			if (!p) throw new Error("pake: not started");
			p.peerOk = pake.messages.get(peerMessage) === p.password;
			const tag = `T${pake.next()}`;
			pake.tags.set(tag, { password: p.password, initiator: p.initiator });
			return tag;
		}),
		pairing_pake_verify: vi.fn((sid: number, peerTag: string) => {
			const p = pakes.get(sid);
			pakes.delete(sid);
			const t = pake.tags.get(peerTag);
			return !!p?.peerOk && !!t && t.password === p.password && t.initiator !== p.initiator;
		}),
	};
	return wasm satisfies CourierWasm;
}

export type FakeCourierWasm = ReturnType<typeof fakeCourierWasm>;

/** Every argument any of these mocks was called with, flattened to strings. */
export function callArgs(wasm: FakeCourierWasm, except: (keyof FakeCourierWasm)[] = []): string[] {
	const out: string[] = [];
	for (const [name, fn] of Object.entries(wasm)) {
		if (except.includes(name as keyof FakeCourierWasm) || !vi.isMockFunction(fn)) continue;
		for (const call of fn.mock.calls) out.push(JSON.stringify(call));
	}
	return out;
}
