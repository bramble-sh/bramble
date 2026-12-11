import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface FakePort {
	posted: unknown[];
	drop: () => void;
}

const ports: FakePort[] = [];

async function load() {
	vi.resetModules();
	ports.length = 0;
	vi.stubGlobal("chrome", {
		runtime: {
			connect: () => {
				let open = true;
				const listeners: Array<() => void> = [];
				const port: FakePort = {
					posted: [],
					drop: () => {
						open = false;
						for (const fn of listeners) fn();
					},
				};
				ports.push(port);
				return {
					postMessage: (message: unknown) => {
						if (!open) throw new Error("Attempting to use a disconnected port object");
						port.posted.push(message);
					},
					onDisconnect: { addListener: (fn: () => void) => listeners.push(fn) },
				};
			},
		},
	});
	return import("./view-port");
}

describe("the port a view holds open", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("says once that a setup tab has finished", async () => {
		const { connectViewPort, finishView } = await load();
		connectViewPort();
		expect(ports[0]?.posted).toEqual([]);
		finishView();
		expect(ports[0]?.posted).toEqual(["finished"]);
	});

	// The background forgets every port when it restarts under an open tab.
	it("says so again after the background restarts", async () => {
		const { connectViewPort, finishView } = await load();
		connectViewPort();
		finishView();
		ports[0]?.drop();
		await vi.advanceTimersByTimeAsync(500);
		expect(ports[1]?.posted).toEqual(["finished"]);
	});

	it("says so on reconnecting when it finished while the background was away", async () => {
		const { connectViewPort, finishView } = await load();
		connectViewPort();
		ports[0]?.drop();
		finishView();
		await vi.advanceTimersByTimeAsync(500);
		expect(ports[1]?.posted).toEqual(["finished"]);
	});
});
