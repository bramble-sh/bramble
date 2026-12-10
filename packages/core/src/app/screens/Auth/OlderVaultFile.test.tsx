/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

const openOlderVaultFile = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../../hooks/useVault", () => ({ useVaultActions: () => ({ openOlderVaultFile }) }));

const { OlderVaultFile } = await import("./OlderVaultFile");

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(cleanup);

const mount = () =>
	render(
		<I18nProvider i18n={i18n}>
			<OlderVaultFile />
		</I18nProvider>,
	);

it("says what an older file can mean, and opens it only when asked", async () => {
	mount();
	expect(screen.getByText("This vault's file is older than expected")).toBeTruthy();
	expect(screen.getByText(/bring back a password or security key you replaced/)).toBeTruthy();
	expect(openOlderVaultFile).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole("button", { name: "Open it anyway" }));
	await waitFor(() => expect(openOlderVaultFile).toHaveBeenCalledTimes(1));
	expect(screen.queryByText("Couldn't open it. Try again.")).toBeNull();
});

it("says so when it couldn't open it, and can try again", async () => {
	openOlderVaultFile.mockRejectedValueOnce(new Error("keychain"));
	mount();
	fireEvent.click(screen.getByRole("button", { name: "Open it anyway" }));
	expect(await screen.findByText("Couldn't open it. Try again.")).toBeTruthy();
	expect(
		(screen.getByRole("button", { name: "Open it anyway" }) as HTMLButtonElement).disabled,
	).toBe(false);
});
