// Relay signaling + peer discovery + WebRTC, role-agnostic. Discovers group peers
// in the room derived from the group key (signed, group-key-encrypted hello/SDP/ICE
// events), opens a data channel to each, and hands the open channel to onPeer. The
// lower pubkey initiates the offer so there's no glare. See docs/p2p-sync.md.

import { withTimeout } from "../../util/with-timeout";
import {
	buildSignalEvent,
	clockAheadMinutes,
	connectSignaling,
	decryptSignal,
	deriveRoomId,
	encryptSignal,
	type NostrEvent,
	type SignalingClient,
	type SocketLike,
	verifyEvent,
} from "..";
import { type Channel, makeChannel } from "./channel";
import type { SignerPair } from "./nostr-signer";
import {
	chunkMessage,
	type DataFrame,
	makeReassembler,
	padMessage,
	unpadMessage,
} from "./relay-channel";
import { isRelayUrl } from "./relay-url";
import { createPeer, type Peer, type PeerSignal } from "./webrtc-peer";

export interface PeerSession {
	remotePubkey: string;
	/** True if we created the offer (vs. answered one). */
	initiator: boolean;
	channel: Channel;
	close(): void;
	/** Close it and leave it alone: for the session when it is reachable on the local link, or for
	 * `forMs` when it was turned away, `roster` being the fingerprint of the roster that decided. A
	 * plain close lets its next hello reconnect, which for a skipped peer is a relay round trip every
	 * few seconds. */
	skip?(forMs?: number, roster?: number): void;
	/** Hear that the peer has gone, from a source that can tell. A relay peer has no such signal
	 * and is dropped for going silent; a local one's host knows the moment its pipe dies. */
	onGone?(cb: () => void): void;
	/** The sync handshake the peer's build speaks, from the `kk` on its relay payloads: 2 or more is
	 * KKpsk2, 1 a build from before it. Set by the mesh on every session it hands out. */
	peerKk?(): number;
	/** A pipe on this machine, the desktop link: off the mesh, no flag, plain KK. A session with
	 * neither this nor peerKk fails its handshake rather than run plain KK unsaid. */
	local?: true;
}

export interface MeshOptions {
	relayUrl: string;
	groupKey: Uint8Array;
	/** Room-id label, so enrollment and ongoing sync occupy separate rooms. */
	roomLabel: string;
	signer: SignerPair;
	iceServers?: RTCIceServer[];
	/** ICE servers for each new WebRTC connection to `remote`, overriding iceServers. Gets the relay
	 * socket's ticket, which its ICE endpoint asks for before handing out TURN. */
	getIceServers?: (ticket: string | null, remote: string) => Promise<RTCIceServer[]>;
	onStatus: (status: string) => void;
	onPeer: (session: PeerSession) => void;
	/** Rotate the room id per epoch (neighbours subscribed too) so no single permanent room id
	 *  identifies the group forever. This is hygiene, NOT relay-unlinkability: a live relay still
	 *  links epochs via the persistent socket + source IP, the reused subscription id, and the
	 *  stable per-session author pubkey on every event (see A2 in docs/sec-audit-7726.md). Off
	 *  (stable room) for the brief enrollment room. */
	epochRooms?: boolean;
	/**
	 * WebRTC data channels only, direct or relayed by TURN: a peer without WebRTC is reported and
	 * left, never relay-forwarded through the signalling relay. For file bytes, which the relay's
	 * small messages were never meant to carry. See docs/file-attachments.md (Transfer).
	 */
	webrtcOnly?: boolean;
	/** Relay-forwarded only, never WebRTC: no SDP or ICE candidates, so a room whose key is public
	 * shows no one's IP addresses. The short-code room. See docs/short-pairing-code.md. */
	relayOnly?: boolean;
	/** A device's hello arrived ("found"), or its WebRTC connection opened or closed. Lets a
	 * session tell "nobody is online" from "someone is, but can't be reached". */
	onPeerState?: (remote: string, state: "found" | "open" | "closed") => void;
}

/** Opens the relay socket. A host replaces it where the webview's own WebSocket can't reach a
 * relay (Android, for a relay at a Yggdrasil address: see clients/mobile/src/relay-socket.ts). */
export type RelaySocketOpener = (url: string) => SocketLike;
let openRelaySocket: RelaySocketOpener = (url) => new WebSocket(url) as unknown as SocketLike;
export function setRelaySocketOpener(open: RelaySocketOpener): void {
	openRelaySocket = open;
}

/** First retry delay after a dropped relay socket; doubles up to the cap. */
const RECONNECT_BASE_MS = 1000;
/** The ceiling, so an offline machine retries about twice a minute rather than never. */
const RECONNECT_MAX_MS = 30_000;
/** Candidates kept per peer while its offer is on the way: a connection gathers a handful. */
const MAX_EARLY_CANDIDATES = 32;
/** How long stop() waits for frames still being sealed before it closes the socket anyway. */
const STOP_FLUSH_MS = 5_000;
/** The sync handshake this build speaks, said on every payload: 2 is KKpsk2. See
 * docs/post-quantum.md. */
const KK = 2;

const nowSec = (): number => Math.floor(Date.now() / 1000);
const short = (pubkey: string): string => pubkey.slice(0, 8);
const relayHost = (url: string): string => {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
};

// WebRTC availability in THIS runtime context: absent in the Firefox extension background
// (and disabled browser-wide in hardened Firefoxes), present in the Chrome offscreen
// document and mobile webviews. Cached. A data-channel peer is only attempted when both
// sides advertise it (hello caps); otherwise, or when it doesn't open, we relay-forward.
// See docs/firefox-port.md.
let webrtcCache: boolean | null = null;
function webrtcAvailable(): boolean {
	if (webrtcCache !== null) return webrtcCache;
	try {
		if (typeof RTCPeerConnection === "undefined") {
			webrtcCache = false;
		} else {
			const probe = new RTCPeerConnection();
			probe.close();
			webrtcCache = true;
		}
	} catch {
		webrtcCache = false;
	}
	return webrtcCache;
}
// A connect that never reaches the relay (firewall/VPN/no network access, or a
// loopback URL that only resolves on the inviter's machine) should say so instead
// of stalling silently; the relay handshake is a sub-second affair on any reachable
// network, so anything past this is a reachability failure, not slowness.
const CONNECT_TIMEOUT_MS = 10_000;

// Rotate the sync room id hourly so no single permanent room id identifies the group. Hygiene, not
// relay-unlinkability: a live relay still links epochs (persistent socket + IP, reused subId, stable
// per-session author pubkey). Subscribe to the previous and next hours as well: each device moves on
// by its own clock and only every ROLL_CHECK_MS, so around every hour one has moved and the other
// has not. See A2 in docs/sec-audit-7726.md.
const EPOCH_MS = 60 * 60 * 1000;
const ROLL_CHECK_MS = 60 * 1000;
const epochNow = (): number => Math.floor(Date.now() / EPOCH_MS);

// Re-announce this often. The relay stores nothing, so a hello published while the other side's
// socket was down is simply gone, and the two devices then sit in the same room indefinitely, each
// believing it already discovered the other. Frequent socket drops used to paper over this by
// producing a fresh hello every minute or two; now that the keepalive holds sockets open, this is
// what rediscovers a peer whose channel died without saying so.
const ANNOUNCE_MS = 30 * 1000;

// How long a WebRTC connection gets to open before the pair moves to the relay: well past a slow
// TURN setup. A WebRTC-only session has nothing to move to, so it keeps the connection's own deadline.
const DIRECT_WAIT_MS = 20_000;

/** How often an offer from a device left alone is answered with `away` again: one that started its
 * session over has forgotten the first. */
const REMIND_MS = 60_000;

/** The longest a device is left alone: a change this session never hears about takes effect within
 * the hour. */
export const AWAY_MS = 60 * 60_000;

class Mesh {
	private readonly peers = new Map<string, Peer>();
	/** Offers and candidates share the pending setup while ICE credentials are fetched. */
	private readonly pendingPeers = new Map<string, Promise<Peer | undefined>>();
	private readonly relayPeers = new Map<
		string,
		{ receive: (f: DataFrame) => void; close: () => void }
	>();
	private readonly known = new Set<string>();
	/** Peers the caller skipped, until when, against which roster, and when a later offer was last
	 * answered with `away`. See PeerSession.skip. */
	private readonly skipped = new Map<
		string,
		{ until: number; roster?: number; remindedAt?: number }
	>();
	/** Devices that told this one to stay away, and until when. See holdBack. */
	private readonly heldBack = new Map<string, number>();
	/** Devices let back before their skip ran out, and when it would have: named in every hello until
	 * they connect, so a hello lost on the way doesn't keep one away. See letBack. */
	private readonly lettingBack = new Map<string, number>();
	/** Peers whose WebRTC connection didn't open, or that moved to the relay first: relay-forwarded
	 * for the rest of the session. */
	private readonly viaRelay = new Set<string>();
	/** Candidates that arrived before the offer they belong to, by peer. See routeSignal. */
	private readonly early = new Map<string, PeerSignal[]>();
	/** The highest `kk` each peer has said, so a replayed older payload can't talk it down. Kept for
	 * the mesh's life, past a peer's close and stop: relayInstead hands over a session with no new
	 * payload, and a handshake still under way reads it after stop. */
	private readonly kk = new Map<string, number>();
	private socket!: SocketLike;
	private client!: SignalingClient;
	private epoch = 0;
	private rooms: string[] = [];
	private publishRoom = "";
	private rollTimer: ReturnType<typeof setInterval> | undefined;
	private announceTimer: ReturnType<typeof setInterval> | undefined;
	private clockWarned = false;
	private rejectionWarned = false;
	/** Set by stop(), so a socket closing during teardown is not treated as a drop. */
	private stopped = false;
	/** Publishes still being sealed. stop() waits for them, or a channel's last frame never leaves. */
	private readonly sealing = new Set<Promise<void>>();
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	/** Consecutive failed attempts, for the backoff. Reset by a connection that opens. */
	private attempts = 0;

	constructor(private readonly opts: MeshOptions) {}

	// Resolve the room(s) for now: the current epoch's and both its neighbours' when rotating, else
	// the stable room. Publishes go to publishRoom; we subscribe to `rooms`.
	private async roll(): Promise<void> {
		const { groupKey, roomLabel, epochRooms } = this.opts;
		if (epochRooms) {
			this.epoch = epochNow();
			this.publishRoom = await deriveRoomId(groupKey, roomLabel, this.epoch);
			this.rooms = [
				this.publishRoom,
				await deriveRoomId(groupKey, roomLabel, this.epoch - 1),
				await deriveRoomId(groupKey, roomLabel, this.epoch + 1),
			];
		} else {
			this.publishRoom = await deriveRoomId(groupKey, roomLabel);
			this.rooms = [this.publishRoom];
		}
	}

	async start(): Promise<void> {
		const url = this.opts.relayUrl;
		if (!isRelayUrl(url)) throw new Error("the relay URL isn't valid: check it under Advanced");
		await this.roll();
		const host = relayHost(url);
		this.socket = openRelaySocket(url);
		let opened = false;
		// Report the outcome once: the close code distinguishes "couldn't reach the
		// relay" (1006/immediate close — network access, VPN, firewall, or a relay URL
		// only reachable from the inviter) from a relay-side reject, which is the one
		// fact this log was silently dropping. A clean teardown after we connected is
		// expected, not a failure.
		let settled = false;
		const settle = (msg: string) => {
			// Stopped, the mesh closed the socket itself. Every "Sync now" stops one, and these lines
			// read like the relay dropping the device (#386).
			if (settled || this.stopped) return;
			settled = true;
			this.opts.onStatus(msg);
		};
		const timer = setTimeout(() => {
			if (opened) return;
			settle(`relay unreachable — no response from ${host} (check this device's network access)`);
			try {
				this.socket.close();
			} catch {}
		}, CONNECT_TIMEOUT_MS);
		this.socket.onerror = () => {
			if (!opened) this.opts.onStatus(`relay connection error (${host})`);
		};
		this.socket.onclose = (ev) => {
			clearTimeout(timer);
			const code = (ev as CloseEvent | undefined)?.code;
			settle(
				opened
					? "relay disconnected"
					: `relay unreachable${code ? ` (code ${code})` : ""} — couldn't reach ${host}`,
			);
			// Sync used to end here. A dropped socket left the session alive but deaf: peers went
			// stale, nothing reconnected, and the next edit simply never arrived. Recovering meant
			// locking and unlocking, with nothing on screen suggesting it.
			this.scheduleReconnect();
		};
		this.client = connectSignaling(
			this.socket,
			this.rooms,
			(ev) => this.onEvent(ev),
			() => {
				opened = true;
				this.attempts = 0; // a connection that opens clears the backoff
				clearTimeout(timer);
				this.opts.onStatus(`relay connected (${host})`);
			},
			(reason) => {
				if (this.rejectionWarned) return;
				this.rejectionWarned = true;
				this.opts.onStatus(`relay refused an event: ${reason.slice(0, 200)}`);
			},
		);
		this.sendHello();
		// Armed once, not per connection: start() runs again on every reconnect, and these timers
		// belong to the session rather than to the socket. Re-arming leaked one of each per drop.
		if (this.opts.epochRooms && !this.rollTimer) {
			this.rollTimer = setInterval(() => void this.maybeRoll(), ROLL_CHECK_MS);
		}
		if (!this.announceTimer) {
			this.announceTimer = setInterval(() => this.announce(), ANNOUNCE_MS);
		}
	}

	/**
	 * Say hello again, having first forgotten every peer we hold no transport for.
	 *
	 * `known` exists to keep one hello from answering itself forever. Left alone it also suppresses
	 * the rediscovery of a peer whose channel is long dead — which relay-forward never reports, so
	 * the entry can only be cleared by the roster-sync reaper closing it. Pruning here means the next
	 * hello (ours or theirs) starts a fresh connection instead of being ignored as a duplicate.
	 */
	private announce(): void {
		for (const remote of this.known) {
			if (!this.peers.has(remote) && !this.pendingPeers.has(remote) && !this.relayPeers.has(remote))
				this.known.delete(remote);
		}
		this.sendHello();
	}

	// On an epoch boundary re-derive the room set, re-subscribe (same subId → the relay
	// swaps the filter), and re-announce so peers rediscover us in the new room.
	private async maybeRoll(): Promise<void> {
		if (!this.opts.epochRooms || epochNow() === this.epoch) return;
		await this.roll();
		this.client.resubscribe(this.rooms);
		this.sendHello();
	}

	/**
	 * Reconnect after a drop, backing off so a relay that is down or a machine that is offline is
	 * not hammered. Capped, because the recovery has to happen on its own: nobody watching a
	 * password manager knows that sync needs a lock and unlock to come back.
	 */
	private scheduleReconnect(): void {
		if (this.stopped || this.reconnectTimer) return;
		const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.attempts);
		this.attempts++;
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined;
			if (this.stopped) return;
			this.opts.onStatus("reconnecting to the relay…");
			// A failure here closes the new socket, which schedules the next attempt, so the retry
			// loop continues rather than ending on a throw nobody sees.
			void this.start().catch((e) => {
				this.opts.onStatus(`relay reconnect failed: ${String(e)}`);
				this.scheduleReconnect();
			});
		}, delay);
	}

	stop(): void {
		this.stopped = true;
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
		if (this.rollTimer) clearInterval(this.rollTimer);
		if (this.announceTimer) clearInterval(this.announceTimer);
		for (const peer of this.peers.values()) peer.close();
		for (const relay of this.relayPeers.values()) relay.close();
		const client = this.client;
		if (this.sealing.size === 0) {
			client?.close();
			return;
		}
		void withTimeout(Promise.allSettled(this.sealing), STOP_FLUSH_MS, "flush")
			.catch(() => {})
			.then(() => client?.close());
	}

	/** Resolves once everything handed to publish so far has been sealed and sent. */
	async sent(): Promise<void> {
		while (this.sealing.size) await Promise.allSettled([...this.sealing]);
	}

	/** Whether a device is being left alone for a time, forgetting those whose time ran out. */
	turningAway(): boolean {
		const now = Date.now();
		let timed = false;
		for (const [remote, { until }] of this.skipped) {
			if (until <= now) this.skipped.delete(remote);
			else if (until !== Infinity) timed = true;
		}
		return timed;
	}

	/** The roster changed: end the timed skips decided against another one, and let those devices
	 * back in the hellos. */
	letBack(roster: number): void {
		const now = Date.now();
		let told = false;
		for (const [remote, skip] of this.skipped) {
			if (skip.until === Infinity || (skip.until > now && skip.roster === roster)) continue;
			this.skipped.delete(remote);
			if (skip.until <= now) continue;
			this.lettingBack.set(remote, skip.until);
			told = true;
		}
		if (told) this.sendHello();
	}

	private leaveAlone(remote: string, forMs?: number, roster?: number): void {
		this.lettingBack.delete(remote);
		if (forMs === undefined) {
			this.skipped.set(remote, { until: Infinity });
			return;
		}
		this.skipped.set(remote, { until: Date.now() + forMs, roster });
		void this.publish({ kind: "away", to: remote, ms: forMs });
	}

	private isSkipped(remote: string): boolean {
		const until = this.skipped.get(remote)?.until;
		return until !== undefined && Date.now() < until;
	}

	/** Its `away` may not have arrived, or it started over: say it again to the first offer after
	 * it, and then at most once every REMIND_MS. */
	private remindAway(remote: string): void {
		const skip = this.skipped.get(remote);
		const now = Date.now();
		if (!skip || skip.until === Infinity) return;
		if (skip.remindedAt !== undefined && now - skip.remindedAt < REMIND_MS) return;
		skip.remindedAt = now;
		void this.publish({ kind: "away", to: remote, ms: skip.until - now });
	}

	/** The other side turned this device away: start nothing toward it for that long, and end what
	 * was starting without moving to the relay. Its offers and relay data are still answered. */
	private holdBack(remote: string, ms: unknown): void {
		if (typeof ms !== "number" || !(ms > 0)) return;
		const forMs = Math.min(ms, AWAY_MS);
		this.heldBack.set(remote, Date.now() + forMs);
		this.early.delete(remote);
		this.peers.get(remote)?.close();
		this.opts.onStatus(`${short(remote)}: asked to stay away for ${Math.ceil(forMs / 60_000)} min`);
	}

	/** Let back by a hello naming this device, which is then answered as usual. */
	private comeBack(remote: string): void {
		if (!this.isHeld(remote)) return;
		this.heldBack.delete(remote);
		this.opts.onStatus(`${short(remote)}: let back`);
	}

	private isHeld(remote: string): boolean {
		const until = this.heldBack.get(remote) ?? 0;
		if (until > Date.now()) return true;
		this.heldBack.delete(remote);
		return false;
	}

	private peerKk(remote: string): number {
		return this.kk.get(remote) ?? 1;
	}

	private publish(obj: object): Promise<void> {
		const sealed = this.sealAndPublish(obj);
		this.sealing.add(sealed);
		void sealed.finally(() => this.sealing.delete(sealed));
		return sealed;
	}

	private async sealAndPublish(obj: object): Promise<void> {
		try {
			const content = await encryptSignal(this.opts.groupKey, JSON.stringify({ ...obj, kk: KK }));
			const event = await buildSignalEvent(
				this.opts.signer.signer,
				this.publishRoom,
				content,
				nowSec(),
			);
			this.client.publish(event);
		} catch (e) {
			// Callers fire-and-forget this; surface failures (e.g. a native sign error)
			// instead of silently never announcing, which strands the peer at discovery.
			this.opts.onStatus(`publish failed: ${(e as Error).message}`);
		}
	}

	private sendHello(): void {
		// Names the peers this side relays to: one that never got an offer has no attempt to give up
		// on, and in pairing it may be the side that has to speak first.
		const relayTo = [...this.viaRelay].filter((remote) => this.relayPeers.has(remote));
		const now = Date.now();
		for (const [remote, until] of this.lettingBack) {
			if (until <= now) this.lettingBack.delete(remote);
		}
		const back = [...this.lettingBack.keys()];
		void this.publish({
			kind: "hello",
			rtc: !this.opts.relayOnly && webrtcAvailable(),
			...(relayTo.length ? { relayTo } : {}),
			...(back.length ? { back } : {}),
		});
	}

	// A verified peer event carries the peer's live wall time (created_at) — the relay stores nothing,
	// so it was just published. If our clock is far AHEAD of it, our own writes are future-stamped and
	// silently dropped by peers (isFutureStamp / sanitizeRemote*), so warn once so the user can fix
	// this device's date/time (the real remedy; a per-receiver clamp would break convergence). Only
	// the ahead (fast) side warns — the culprit whose entries get dropped. B4 in docs/sec-audit-7726.md.
	private checkClockSkew(ev: NostrEvent): void {
		if (this.clockWarned) return;
		const ahead = clockAheadMinutes(nowSec(), ev.created_at);
		if (ahead === null) return;
		this.clockWarned = true;
		this.opts.onStatus(
			`⚠ clock skew: this device is ~${ahead} min ahead of a peer — ` +
				"check its date & time, or your synced changes may be dropped",
		);
	}

	private onEvent(ev: NostrEvent): void {
		void this.handleEvent(ev);
	}

	private async handleEvent(ev: NostrEvent): Promise<void> {
		// A stopped mesh's socket stays open only to flush its last frames (see stop).
		if (this.stopped || ev.pubkey === this.opts.signer.pubkeyHex) return;
		if (!(await verifyEvent(this.opts.signer.verifier, ev))) {
			// A peer whose events fail verification never gets discovered; say so rather
			// than dropping it silently (e.g. a cross-impl sign/verify mismatch).
			this.opts.onStatus(`ignored bad-signature event from ${short(ev.pubkey)}`);
			return;
		}
		this.checkClockSkew(ev);
		let payload: {
			kind?: string;
			to?: string;
			rtc?: boolean;
			sdp?: string;
			candidate?: RTCIceCandidateInit;
			msgId?: number;
			idx?: number;
			total?: number;
			chunk?: string;
			relayTo?: unknown;
			back?: unknown;
			ms?: unknown;
			kk?: unknown;
		};
		try {
			payload = JSON.parse(await decryptSignal(this.opts.groupKey, ev.content));
		} catch {
			return; // not encrypted under our group key
		}
		if (this.stopped) return;
		// Before routing: a relayed frame may be the claim auth reads next.
		if (typeof payload.kk === "number" && payload.kk > this.peerKk(ev.pubkey)) {
			this.kk.set(ev.pubkey, payload.kk);
		}
		if (payload.kind === "hello") {
			if (Array.isArray(payload.back) && payload.back.includes(this.opts.signer.pubkeyHex)) {
				this.comeBack(ev.pubkey);
			}
			const relayTo = payload.relayTo;
			if (Array.isArray(relayTo) && relayTo.includes(this.opts.signer.pubkeyHex)) {
				this.followToRelay(ev.pubkey);
			}
			return this.discover(ev.pubkey, payload.rtc === true);
		}
		if (payload.to && payload.to !== this.opts.signer.pubkeyHex) return;
		if (payload.kind === "away") {
			if (payload.to) this.holdBack(ev.pubkey, payload.ms);
			return;
		}
		if (payload.kind === "data") {
			// Never accepted on a WebRTC-only mesh, so nothing can arrive through the relay either.
			if (this.opts.webrtcOnly) return;
			return this.routeData(ev.pubkey, payload as DataFrame);
		}
		await this.routeSignal(ev.pubkey, payload as PeerSignal);
	}

	// Deterministic role: lower pubkey offers. Re-announce once per new peer so a
	// late joiner still learns us over the store-nothing relay.
	private async discover(remote: string, remoteRtc: boolean): Promise<void> {
		if (this.known.has(remote) || this.isSkipped(remote) || this.isHeld(remote)) return;
		this.known.add(remote);
		this.opts.onPeerState?.(remote, "found");
		this.sendHello();
		const initiator = this.opts.signer.pubkeyHex < remote;
		// WebRTC only when both sides have it and it hasn't already failed to open this session;
		// otherwise relay-forward (Firefox, WebRTC disabled). See docs/firefox-port.md.
		if (!this.opts.relayOnly && webrtcAvailable() && remoteRtc && !this.viaRelay.has(remote)) {
			if (initiator) {
				this.opts.onStatus(`peer ${short(remote)} found — initiating (webrtc)`);
				try {
					await this.makePeer(remote, true);
				} catch (e) {
					// RTCPeerConnection / createDataChannel throwing here is otherwise swallowed
					// by the void-ed event handler and looks identical to a stuck "initiating".
					this.opts.onStatus(`peer setup failed: ${(e as Error).message}`);
				}
			} else {
				this.opts.onStatus(`peer ${short(remote)} found — awaiting offer (webrtc)`);
			}
		} else if (this.opts.webrtcOnly) {
			this.opts.onStatus(`peer ${short(remote)} found, but it needs a WebRTC connection`);
		} else {
			// No offer/answer: both sides open a relay channel now; role picks the Noise seat.
			this.opts.onStatus(`peer ${short(remote)} found — relay transport`);
			this.ensureRelayPeer(remote, initiator);
		}
	}

	private async routeSignal(remote: string, signal: PeerSignal): Promise<void> {
		if (this.opts.relayOnly) return;
		if (this.isSkipped(remote)) {
			if (signal.kind === "offer") this.remindAway(remote);
			return;
		}
		if (this.viaRelay.has(remote)) return;
		if (signal.kind === "offer") this.heldBack.delete(remote);
		let peer = this.peers.get(remote);
		// An offer means the other side started over, so whatever is held for it is finished.
		if (peer && signal.kind === "offer") {
			peer.close();
			peer = undefined;
		}
		if (!peer) {
			// Only an offer bootstraps a responder, but candidates arriving during its
			// ICE request must wait for that same peer rather than being discarded.
			if (signal.kind === "candidate" && !this.pendingPeers.has(remote)) {
				// Or ahead of the offer itself: the native engine (iOS, the Linux desktop) reports a
				// candidate while its setLocalDescription is still returning, so it goes out first.
				const held = this.early.get(remote) ?? [];
				if (held.length < MAX_EARLY_CANDIDATES) held.push(signal);
				this.early.set(remote, held);
				return;
			}
			if (signal.kind !== "offer" && !this.pendingPeers.has(remote)) return;
			this.known.add(remote);
			try {
				peer = await this.makePeer(remote, false);
			} catch (e) {
				this.opts.onStatus(`peer setup failed: ${(e as Error).message}`);
				return;
			}
		}
		if (this.stopped) return;
		await peer?.handleSignal(signal);
		if (signal.kind === "offer") {
			const held = this.early.get(remote) ?? [];
			this.early.delete(remote);
			for (const candidate of held) if (!this.stopped) await peer?.handleSignal(candidate);
		}
	}

	private makePeer(remote: string, initiator: boolean): Promise<Peer | undefined> {
		const existing = this.peers.get(remote);
		if (existing) return Promise.resolve(existing);
		const pending = this.pendingPeers.get(remote);
		if (pending) return pending;
		const setup = (async () => {
			if (this.stopped) return;
			const iceServers = this.opts.getIceServers
				? await this.opts.getIceServers((await this.client?.ticket()) ?? null, remote)
				: this.opts.iceServers;
			// The pair may have moved to the relay, or either side turned the other away, while the
			// credentials were on their way. Forgotten then unless something else carries the pair,
			// so the hello that lets it back starts the next connection.
			if (
				this.stopped ||
				this.viaRelay.has(remote) ||
				this.isSkipped(remote) ||
				this.isHeld(remote)
			) {
				if (!this.peers.has(remote) && !this.relayPeers.has(remote)) this.known.delete(remote);
				return;
			}
			return this.openPeer(remote, initiator, iceServers);
		})().finally(() => this.pendingPeers.delete(remote));
		this.pendingPeers.set(remote, setup);
		return setup;
	}

	private openPeer(remote: string, initiator: boolean, iceServers?: RTCIceServer[]): Peer {
		let opened = false;
		// Closed by the mesh itself (a newer offer, a skip, the relay, stopping): not a failure.
		let retired = false;
		let connection: Peer;
		const { channel, push } = makeChannel((data) => connection.send(data));
		connection = createPeer({
			initiator,
			iceServers,
			connectDeadlineMs: this.opts.webrtcOnly ? undefined : DIRECT_WAIT_MS,
			onSignal: (signal) => void this.publish({ to: remote, ...signal }),
			onMessage: push,
			onOpen: () => {
				opened = true;
				this.lettingBack.delete(remote);
				this.opts.onPeerState?.(remote, "open");
				this.opts.onPeer({
					remotePubkey: remote,
					initiator,
					channel,
					close: () => peer.close(),
					skip: (forMs, roster) => {
						this.leaveAlone(remote, forMs, roster);
						peer.close();
					},
					peerKk: () => this.peerKk(remote),
				});
			},
			onClose: () => {
				this.opts.onPeerState?.(remote, "closed");
				this.peers.delete(remote);
				// Evict from `known` so a peer that drops (suspend, network blip, reap) is re-discovered
				// on its next hello instead of being ignored until the whole mesh restarts.
				this.known.delete(remote);
				this.opts.onStatus(`channel closed with ${short(remote)}`);
				if (!opened && !retired) this.relayInstead(remote);
			},
			onState: (state) => this.opts.onStatus(`${short(remote)}: ${state}`),
		});
		const peer: Peer = {
			...connection,
			close: () => {
				retired = true;
				connection.close();
			},
		};
		this.peers.set(remote, peer);
		return peer;
	}

	/** Its WebRTC connection ended without ever opening, so the relay carries this pair for the rest
	 * of the session. The other side follows the first relayed frame, or the hello naming it. */
	private relayInstead(remote: string): void {
		if (this.opts.webrtcOnly || this.isSkipped(remote) || this.stopped) return;
		this.viaRelay.add(remote);
		this.known.add(remote);
		this.early.delete(remote);
		this.opts.onStatus(`${short(remote)}: no direct connection, using the relay`);
		this.ensureRelayPeer(remote, this.opts.signer.pubkeyHex < remote);
		this.sendHello();
	}

	/** The other side moved our pair to the relay: follow it, ending any WebRTC attempt of ours. */
	private followToRelay(remote: string): void {
		if (this.opts.webrtcOnly || this.isSkipped(remote) || this.isHeld(remote) || this.stopped)
			return;
		if (this.viaRelay.has(remote)) return;
		this.viaRelay.add(remote);
		this.early.delete(remote);
		this.peers.get(remote)?.close();
		this.ensureRelayPeer(remote, this.opts.signer.pubkeyHex < remote);
	}

	// Relay-forward: a peer we can't (or won't) reach over WebRTC. The Channel rides the
	// relay as chunked, group-key-encrypted "data" events; the relay only sees ciphertext.
	// Idempotent + lazy so it works whichever arrives first, a peer's hello or its data.
	private routeData(remote: string, frame: DataFrame): void {
		if (this.isSkipped(remote)) return;
		this.heldBack.delete(remote);
		this.lettingBack.delete(remote);
		this.followToRelay(remote);
		this.ensureRelayPeer(remote, this.opts.signer.pubkeyHex < remote).receive(frame);
	}

	private ensureRelayPeer(
		remote: string,
		initiator: boolean,
	): { receive: (f: DataFrame) => void; close: () => void } {
		const existing = this.relayPeers.get(remote);
		if (existing) return existing;
		let msgId = 0;
		const { channel, push } = makeChannel((data) => {
			const id = msgId++;
			// Pad to a size bucket before chunking so the relay can't read the true length.
			for (const frame of chunkMessage(id, padMessage(data))) {
				void this.publish({ kind: "data", to: remote, ...frame });
			}
		});
		const entry = {
			receive: makeReassembler((padded) => push(unpadMessage(padded))),
			close: () => {
				this.relayPeers.delete(remote);
				// See makePeer.onClose: re-discovery of a bounced relay peer needs `known` cleared.
				this.known.delete(remote);
			},
		};
		this.relayPeers.set(remote, entry);
		this.opts.onPeer({
			remotePubkey: remote,
			initiator,
			channel,
			close: entry.close,
			skip: (forMs, roster) => {
				this.leaveAlone(remote, forMs, roster);
				entry.close();
			},
			peerKk: () => this.peerKk(remote),
		});
		return entry;
	}
}

export type { Mesh };

/** Join the group's relay room and start discovering + connecting to peers. */
export async function joinMesh(opts: MeshOptions): Promise<Mesh> {
	const mesh = new Mesh(opts);
	await mesh.start();
	return mesh;
}
