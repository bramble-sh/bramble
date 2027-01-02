import { describe, expect, it } from "vitest";
import { ALIAS_PROVIDERS, clientForConfig, serverOf } from "./index";
import type { AliasProviderId } from "./types";

/** The server `provider`'s first request goes to, when the synced config names one. */
async function serverAsked(provider: AliasProviderId): Promise<string | undefined> {
	const asked: string[] = [];
	const config = {
		provider,
		baseUrl: "https://alias.example.com",
		options: { domain: "a.example" },
	};
	const client = clientForConfig(config, "key", {
		send: async ({ url }) => {
			asked.push(new URL(url).origin);
			throw new Error("offline");
		},
	});
	await client.create({ description: "Bramble" }).catch(() => {});
	return asked[0];
}

describe("the server a provider is asked at", () => {
	const hosted = ALIAS_PROVIDERS.filter((p) => p.needsApiKey);

	it.each(hosted.filter((p) => p.selfHostable))(
		"$label: the config's, which its settings show",
		async ({ id }) => {
			expect(await serverAsked(id)).toBe("https://alias.example.com");
		},
	);

	it.each(hosted.filter((p) => !p.selfHostable))(
		"$label: always its own, since no setting shows another",
		async ({ id, defaultBaseUrl }) => {
			expect(await serverAsked(id)).toBe(new URL(defaultBaseUrl).origin);
		},
	);

	it.each(hosted)("$label: its own address typed in is still its own", ({ id, defaultBaseUrl }) => {
		expect(serverOf(id, defaultBaseUrl)).toBeUndefined();
		expect(serverOf(id, `${defaultBaseUrl}/`)).toBeUndefined();
	});
});
