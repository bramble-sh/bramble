/** @vitest-environment happy-dom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import type { Target } from "../../flags";
import { setWebauthnRpId } from "../../vault/webauthn-ceremony";
import { useWebauthnUnlock } from "./useWebauthnUnlock";

function Probe() {
	return <output>{String(useWebauthnUnlock())}</output>;
}

function offered(target: Target): boolean {
	render(
		<PlatformProvider platform={{ target } as unknown as Platform}>
			<Probe />
		</PlatformProvider>,
	);
	const value = screen.getByRole("status").textContent === "true";
	cleanup();
	return value;
}

afterEach(() => setWebauthnRpId(undefined));

describe("useWebauthnUnlock", () => {
	it("is offered where a platform key or a security key can be added", () => {
		expect(offered("chromium")).toBe(true);
		expect(offered("firefox")).toBe(true);
		// The phones add security keys through their native plugin, under the shared rpID.
		expect(offered("android")).toBe(true);
		expect(offered("ios")).toBe(true);
	});

	it("is not offered where no rpID can be claimed, whatever the target allows", () => {
		// Firefox before 150: its own origin is refused and it cannot claim the shared rpID.
		setWebauthnRpId(undefined, { implicitUsable: false });
		expect(offered("firefox")).toBe(false);
	});
});
