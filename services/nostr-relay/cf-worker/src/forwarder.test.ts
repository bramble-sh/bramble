import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CLIENT_HEADER, forwarded, KEY_HEADER } from "./forwarder.ts";

const env = { UPSTREAM: "https://relay.bramble.sh", FORWARDER_KEY: "the-key" };

describe("forwarded", () => {
	it("goes to the relay's own address with the same path, query, method and headers", () => {
		const out = forwarded(
			new Request("https://bramble-relay.flythenimbus.workers.dev/ice-servers?token=t", {
				method: "POST",
				headers: { "content-type": "application/json", upgrade: "websocket" },
				body: "{}",
			}),
			env,
		);
		assert.equal(out.url, "https://relay.bramble.sh/ice-servers?token=t");
		assert.equal(out.method, "POST");
		assert.equal(out.headers.get("content-type"), "application/json");
		assert.equal(out.headers.get("upgrade"), "websocket");
	});

	it("says who asked, with the key, and drops what a requester claimed for either", () => {
		const out = forwarded(
			new Request("https://bramble-relay.flythenimbus.workers.dev/", {
				headers: {
					"cf-connecting-ip": "203.0.113.7",
					[CLIENT_HEADER]: "198.51.100.1",
					[KEY_HEADER]: "a-guess",
				},
			}),
			env,
		);
		assert.equal(out.headers.get(CLIENT_HEADER), "203.0.113.7");
		assert.equal(out.headers.get(KEY_HEADER), "the-key");
	});
});
