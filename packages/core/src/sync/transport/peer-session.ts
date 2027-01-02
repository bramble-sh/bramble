// One authenticated mesh session: join the group's relay room, hand each connected
// peer to onPeer, and tear the whole thing down (plus any caller cleanup) on stop().
// Enrollment and ongoing sync are each a configuration of this. The session is
// returned as a handle the caller holds, not a module-level singleton, so both
// flows stay testable with a fake mesh. See docs/p2p-sync.md.

import { base64ToBytes } from "../../util/bytes";
import { fetchIceServers, type IceAnswer, iceOrDefault, sameHost } from "./ice";
import { iceCredentials } from "./ice-cache";
import { joinMesh, type Mesh, type MeshOptions, type PeerSession } from "./mesh";
import { makeNostr, type NostrWasm } from "./nostr-signer";
import { relayOrDefault } from "./relay-url";

/** The slice of the mesh a session drives: just teardown. */
export interface Stoppable {
	stop(): void;
}

/**
 * Where peers come from. The relay mesh is the default and the only one that finds devices it
 * has never met; a host that ALREADY holds an authenticated pipe to a peer supplies its own.
 *
 * The desktop app and a browser extension on the same machine are the case this exists for: they
 * are joined by a native-messaging pipe, so routing their traffic out to a relay and back through
 * WebRTC is a round trip through the internet between two processes that can already talk. A
 * local source also works with no network at all.
 *
 * Everything above this line is unchanged either way. A peer is a Channel plus an identity, and
 * roster-auth, the Noise KK handshake and the envelope exchange all run on top of it, so a local
 * peer is authenticated and revocable by exactly the same rules as a remote one.
 */
export type PeerSource = (handlers: {
	onPeer: (peer: PeerSession) => void;
	report: (status: string) => void;
}) => Promise<Stoppable>;

export interface MeshSession {
	/** Tear down the mesh and run the caller's onStop. Safe to call more than once. */
	stop(): void;
	/** Push this device's current payload to all peers now, rather than waiting for the rebroadcast
	 * tick. Populated by roster-sync (ongoing sync); enrollment sessions omit it. */
	broadcastNow?(): Promise<void>;
	/** See Mesh.turningAway. Absent for a local peer source, which turns nobody away for a time. */
	turningAway?(): boolean;
	/** See Mesh.letBack. */
	letBack?(roster: number): void;
}

type Joined = Stoppable & Partial<Pick<Mesh, "turningAway" | "letBack">>;

export interface MeshSessionOptions {
	relayUrl: string;
	groupKeyB64: string;
	/** Separate rooms keep enrollment and ongoing sync from colliding. */
	roomLabel: string;
	/** Empty/undefined derives the ICE endpoint from the relay URL. */
	iceUrl?: string;
	wasm: NostrWasm;
	report: (status: string) => void;
	/** Rotate the room per epoch (ongoing sync); off for the brief enrollment room. */
	epochRooms?: boolean;
	/** WebRTC only, direct or by TURN, never relay-forwarded through the signalling relay. For
	 * the blob session. See MeshOptions.webrtcOnly. */
	webrtcOnly?: boolean;
	/** See MeshOptions.relayOnly. Also skips the ICE fetch, which would mint TURN for nothing. */
	relayOnly?: boolean;
	/** See MeshOptions.onPeerState. */
	onPeerState?: MeshOptions["onPeerState"];
	/** Handle one authenticated peer (run the handshake + the role's phase). */
	onPeer: (peer: PeerSession) => Promise<void>;
	/** Caller cleanup beyond the mesh, e.g. a re-broadcast timer. Run once on stop(). */
	onStop?: () => void;
	/** The mesh joiner; overridden in tests with a fake. */
	join?: (opts: MeshOptions) => Promise<Joined>;
	fetchIce?: (iceUrl: string, ticket?: string | null) => Promise<IceAnswer>;
	/** Take peers from here instead of the relay mesh. `relayUrl`, `groupKeyB64`, `iceUrl` and
	 * `roomLabel` are then unused: there is no room to join and no signalling to do. */
	peerSource?: PeerSource;
}

/** Storage key of this device's "Relay only" switch (Settings → Sync → Advanced). */
export const RELAY_ONLY_PREF_KEY = "pref.relayOnly";

/** This device's own "Relay only" switch, read at each session start. Never synced: it describes
 * this device's network, and another device may well reach the same peers directly. */
let deviceRelayOnly: () => boolean | Promise<boolean> = () => false;
export function setDeviceRelayOnly(read: () => boolean | Promise<boolean>): void {
	deviceRelayOnly = read;
}

export async function startMeshSession(opts: MeshSessionOptions): Promise<MeshSession> {
	// A supplied source already has its peers, so nothing below applies: no ICE to fetch, no room
	// to join, no group key on the wire. Returned before any of it runs rather than after, so a
	// local session never touches the network.
	if (opts.peerSource) {
		const source = await opts.peerSource({
			onPeer: (peer) =>
				void opts.onPeer(peer).catch((e) => opts.report(`peer error: ${String(e)}`)),
			report: opts.report,
		});
		let sourceStopped = false;
		return {
			stop() {
				if (sourceStopped) return;
				sourceStopped = true;
				opts.onStop?.();
				source.stop();
			},
		};
	}
	const join: (opts: MeshOptions) => Promise<Joined> = opts.join ?? joinMesh;
	const relayOnly = opts.relayOnly || (await deviceRelayOnly());
	const fetchIce = opts.fetchIce ?? fetchIceServers;
	// Every way in passes here, pairing codes from older versions included.
	const relayUrl = relayOrDefault(opts.relayUrl);
	const iceFor = iceCredentials(async (ticket) => {
		const iceUrl = iceOrDefault(opts.iceUrl, relayUrl);
		// The ticket is the relay's; an ICE endpoint elsewhere has no use for it.
		const answer = await fetchIce(iceUrl, sameHost(iceUrl, relayUrl) ? ticket : null);
		opts.report(answer.servers.length ? "ICE: relay servers ready" : "ICE: direct (host) only");
		return answer;
	});
	const mesh = await join({
		relayUrl,
		groupKey: base64ToBytes(opts.groupKeyB64),
		roomLabel: opts.roomLabel,
		signer: await makeNostr(opts.wasm, relayUrl),
		// Asked for at each new connection, reconnects included: the inviter may wait longer than a
		// credential lives, and a mesh outlives many. Per session and per peer, a young answer is
		// reused for that peer's next connection (ice-cache.ts).
		getIceServers: relayOnly ? undefined : iceFor,
		epochRooms: opts.epochRooms,
		webrtcOnly: opts.webrtcOnly,
		relayOnly,
		onPeerState: opts.onPeerState,
		onStatus: opts.report,
		onPeer: (peer) => void opts.onPeer(peer).catch((e) => opts.report(`peer error: ${String(e)}`)),
	});
	let stopped = false;
	return {
		stop() {
			if (stopped) return;
			stopped = true;
			opts.onStop?.();
			mesh.stop();
		},
		turningAway: mesh.turningAway?.bind(mesh),
		letBack: mesh.letBack?.bind(mesh),
	};
}

export type { Mesh, PeerSession };
