// The relay socket on Android, for a relay at a Yggdrasil address.
//
// Some WebViews (CalyxOS, after Bromite) refuse `new WebSocket` to an IP literal from a page whose
// own address is not one, and a relay inside Yggdrasil has nothing but an address. Such a socket
// is opened by the NativeWebSocket plugin (OkHttp) instead, behind the slice of the WebSocket API
// the signalling client uses. Every other relay keeps the WebView's own socket.
// See NativeWebSocketPlugin.kt and YggdrasilCleartext.kt.

import { Capacitor, registerPlugin } from "@capacitor/core";
import type { SocketLike } from "@core/sync/signaling-client";

interface NativeWebSocketPlugin {
	connect(o: { url: string }): Promise<{ id: number }>;
	send(o: { id: number; data: string }): Promise<void>;
	close(o: { id: number }): Promise<void>;
	addListener(
		eventName: string,
		cb: (data: { id: number; data?: string; code?: number; message?: string }) => void,
	): Promise<{ remove: () => Promise<void> }>;
}

/** Registered at the first native socket, so importing this module touches no plugin. */
let plugin: NativeWebSocketPlugin | null = null;
const Native = () => {
	plugin ??= registerPlugin<NativeWebSocketPlugin>("NativeWebSocket");
	return plugin;
};

/**
 * Whether a URL's host is a Yggdrasil address (200::/7). Such an address is derived from the
 * node's key, so the overlay authenticates the peer and encrypts the link: the same reason a
 * browser trusts localhost without TLS.
 */
export function isYggdrasilUrl(url: string): boolean {
	let host: string;
	try {
		host = new URL(url).hostname;
	} catch {
		return false;
	}
	if (!host.startsWith("[") || !host.endsWith("]")) return false;
	const first = host.slice(1, -1).split(":")[0];
	if (!first || !/^[0-9a-f]{1,4}$/i.test(first)) return false;
	// The URL parser has already normalised the address, so the first group is its top 16 bits.
	return Number.parseInt(first, 16) >> 9 === 0x01;
}

type Handler<E> = ((ev: E) => void) | null;

class NativeSocket implements SocketLike {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	readyState = NativeSocket.CONNECTING;
	onopen: Handler<unknown> = null;
	onmessage: Handler<{ data: string }> = null;
	onclose: Handler<unknown> = null;
	onerror: Handler<unknown> = null;
	private id: number | null = null;

	constructor(
		readonly url: string,
		private readonly plugin: NativeWebSocketPlugin,
		private readonly live: Map<number, NativeSocket>,
	) {
		plugin.connect({ url }).then(
			({ id }) => {
				this.id = id;
				if (this.readyState === NativeSocket.CLOSING) void plugin.close({ id });
				else live.set(id, this);
			},
			(e: unknown) => {
				this.onerror?.({ message: String(e) });
				this.closed(1006);
			},
		);
	}

	send(data: string): void {
		if (this.readyState !== NativeSocket.OPEN || this.id === null) {
			throw new Error("WebSocket is not open");
		}
		void this.plugin.send({ id: this.id, data }).catch(() => {});
	}

	close(): void {
		if (this.readyState >= NativeSocket.CLOSING) return;
		this.readyState = NativeSocket.CLOSING;
		if (this.id !== null) void this.plugin.close({ id: this.id });
	}

	opened(): void {
		if (this.readyState !== NativeSocket.CONNECTING) return;
		this.readyState = NativeSocket.OPEN;
		this.onopen?.({});
	}

	closed(code: number): void {
		if (this.readyState === NativeSocket.CLOSED) return;
		this.readyState = NativeSocket.CLOSED;
		if (this.id !== null) this.live.delete(this.id);
		this.onclose?.({ code });
	}
}

/** Native sockets by plugin handle. Listeners go on at the first one, so other platforms and
 * other relays never touch the plugin. */
let live: Map<number, NativeSocket> | null = null;

function nativeSockets(): Map<number, NativeSocket> {
	if (live) return live;
	const sockets = new Map<number, NativeSocket>();
	const native = Native();
	void native.addListener("open", (e) => sockets.get(e.id)?.opened());
	void native.addListener("message", (e) => sockets.get(e.id)?.onmessage?.({ data: e.data ?? "" }));
	void native.addListener("error", (e) => sockets.get(e.id)?.onerror?.({ message: e.message }));
	void native.addListener("close", (e) => sockets.get(e.id)?.closed(e.code ?? 1006));
	live = sockets;
	return sockets;
}

/** The relay socket for `url`: native on Android for a Yggdrasil address, else the WebView's. */
export function openRelaySocket(url: string): SocketLike {
	if (Capacitor.getPlatform() === "android" && isYggdrasilUrl(url)) {
		return new NativeSocket(url, Native(), nativeSockets());
	}
	return new WebSocket(url) as unknown as SocketLike;
}
