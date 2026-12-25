import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Event = { id: number; data?: string; code?: number; message?: string };
const listeners = new Map<string, (e: Event) => void>();
const native = {
	connect: vi.fn(async (_o: { url: string }) => ({ id: 7 })),
	send: vi.fn(async (_o: { id: number; data: string }) => {}),
	close: vi.fn(async (_o: { id: number }) => {}),
	addListener: vi.fn(async (name: string, cb: (e: Event) => void) => {
		listeners.set(name, cb);
		return { remove: async () => {} };
	}),
};
let platform = "android";
vi.mock("@capacitor/core", () => ({
	Capacitor: { getPlatform: () => platform },
	registerPlugin: () => native,
}));

const { isYggdrasilUrl, openRelaySocket } = await import("./relay-socket");

type Sock = {
	readyState: number;
	onopen: ((e: unknown) => void) | null;
	onmessage: ((e: { data: string }) => void) | null;
	onclose: ((e: { code: number }) => void) | null;
	onerror: ((e: unknown) => void) | null;
	send(d: string): void;
	close(): void;
};
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("isYggdrasilUrl", () => {
	it.each([
		"ws://[200::1]:7400/",
		"ws://[203:5ab7:e02f:dc29:4d7b:65b2:4edc:a11c]:7400/?token=t",
		"http://[300:1:2::3]:7401/health",
		"ws://[3ff:ffff::1]/",
	])("takes %s", (url) => expect(isYggdrasilUrl(url)).toBe(true));

	it.each([
		"wss://relay.example/",
		"ws://192.168.1.10:7400/",
		"ws://[::1]:7400/",
		"ws://[2001:db8::1]/",
		"ws://[400::1]/",
		"ws://[1ff::1]/",
		"ws://[fe80::1]/",
		"ws://200.1.2.3/",
		"nonsense",
	])("refuses %s", (url) => expect(isYggdrasilUrl(url)).toBe(false));
});

describe("openRelaySocket", () => {
	const RealWebSocket = globalThis.WebSocket;
	const browser = vi.fn();

	beforeEach(() => {
		platform = "android";
		native.connect.mockClear();
		native.send.mockClear();
		native.close.mockClear();
		browser.mockClear();
		(globalThis as { WebSocket: unknown }).WebSocket = class {
			constructor(url: string) {
				browser(url);
			}
		};
	});
	afterEach(() => {
		(globalThis as { WebSocket: unknown }).WebSocket = RealWebSocket;
	});

	it("keeps the WebView's socket for any other relay", () => {
		openRelaySocket("wss://relay.example/");
		expect(browser).toHaveBeenCalledWith("wss://relay.example/");
		expect(native.connect).not.toHaveBeenCalled();
	});

	it("keeps the WebView's socket off Android, Yggdrasil or not", () => {
		platform = "ios";
		openRelaySocket("ws://[200::1]:7400/");
		expect(browser).toHaveBeenCalledOnce();
		expect(native.connect).not.toHaveBeenCalled();
	});

	it("opens, carries text both ways and closes like a browser socket", async () => {
		const s = openRelaySocket("ws://[200::1]:7400/?token=t") as unknown as Sock;
		const seen: string[] = [];
		s.onopen = () => seen.push("open");
		s.onmessage = (e) => seen.push(`msg ${e.data}`);
		s.onclose = (e) => seen.push(`close ${e.code}`);
		expect(browser).not.toHaveBeenCalled();
		expect(native.connect).toHaveBeenCalledWith({ url: "ws://[200::1]:7400/?token=t" });
		expect(() => s.send("early")).toThrow();
		await tick();
		listeners.get("open")?.({ id: 7 });
		expect(s.readyState).toBe(1);
		s.send("ping");
		expect(native.send).toHaveBeenCalledWith({ id: 7, data: "ping" });
		listeners.get("message")?.({ id: 7, data: "pong" });
		listeners.get("message")?.({ id: 8, data: "someone else's" });
		s.close();
		expect(native.close).toHaveBeenCalledWith({ id: 7 });
		listeners.get("close")?.({ id: 7, code: 1000 });
		listeners.get("close")?.({ id: 7, code: 1000 });
		expect(seen).toEqual(["open", "msg pong", "close 1000"]);
		expect(s.readyState).toBe(3);
	});

	it("closes a socket closed before the native side answered", async () => {
		const s = openRelaySocket("ws://[200::1]:7400/");
		s.close();
		await tick();
		expect(native.close).toHaveBeenCalledWith({ id: 7 });
	});

	it("reports a refused connect as an error and an abnormal close", async () => {
		native.connect.mockRejectedValueOnce(new Error("https_required"));
		const s = openRelaySocket("ws://[200::1]:7400/") as unknown as Sock;
		const seen: string[] = [];
		s.onerror = () => seen.push("error");
		s.onclose = (e) => seen.push(`close ${e.code}`);
		await tick();
		expect(seen).toEqual(["error", "close 1006"]);
	});

	it("registers the plugin's listeners once", () => {
		openRelaySocket("ws://[200::1]:7400/");
		openRelaySocket("ws://[200::2]:7400/");
		expect(native.addListener).toHaveBeenCalledTimes(4);
	});
});
