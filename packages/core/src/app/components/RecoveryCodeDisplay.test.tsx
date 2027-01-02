/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { RecoveryCodeDisplay } from "./RecoveryCodeDisplay";

// The saved file is the only copy of a code the app never persists, so what it is called and what
// it says are user-visible surface. Both once carried a retired product name (github issue: the
// download was `titanpass-recovery-code.txt`), which is why they are pinned here.

const saved: { name: string; body: string }[] = [];

/** Saves as a shell does: true once saved. */
const exportBytes = vi.fn(async (name: string, bytes: Uint8Array) => {
	saved.push({ name, body: new TextDecoder().decode(bytes) });
	return true;
});

const platform = { shell: { appName: "Bramble", exportBytes } } as unknown as Platform;

const mount = (on: Platform = platform) =>
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={on}>
				<RecoveryCodeDisplay code="ABCD-EFGH-IJKL" onContinue={vi.fn()} />
			</PlatformProvider>
		</I18nProvider>,
	);

const downloadButton = () => screen.getByRole("button", { name: /download/i }) as HTMLButtonElement;

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

afterEach(() => {
	cleanup();
	saved.length = 0;
	exportBytes.mockReset();
	vi.restoreAllMocks();
});

it("saves the code under the app's own name, not a retired one", async () => {
	mount();
	fireEvent.click(downloadButton());

	await waitFor(() => expect(saved).toHaveLength(1));
	const file = saved[0] as { name: string; body: string };
	expect(file.name).toBe("bramble-emergency-code.txt");
	expect(file.body).toContain("Bramble emergency code");
	expect(file.body).toContain("ABCD-EFGH-IJKL");
	expect(`${file.name}\n${file.body}`.toLowerCase()).not.toContain("titanpass");
});

// The button under it reads "I've saved it, continue", and the code is never shown again, so a
// save that failed has to say so. The code stays on screen to copy or write down.
it("says so when the file couldn't be saved, and keeps the code on screen", async () => {
	exportBytes.mockRejectedValueOnce(new Error("Couldn't write to that location"));
	mount();
	fireEvent.click(downloadButton());

	expect((await screen.findByRole("alert")).textContent).toBe("Couldn't write the file.");
	expect(screen.getByText("ABCD-EFGH-IJKL")).toBeTruthy();
});

// Backing out of the save dialog or the share sheet saved nothing, and failed at nothing.
it.each([
	["backs out of saving it", false],
	["saves it", true],
])("says nothing when the user %s", async (_, outcome) => {
	exportBytes.mockResolvedValueOnce(outcome);
	mount();
	fireEvent.click(downloadButton());

	await waitFor(() => expect(exportBytes).toHaveBeenCalledOnce());
	await waitFor(() => expect(downloadButton().getAttribute("aria-disabled")).toBeNull());
	expect(screen.queryByRole("alert")).toBeNull();
	expect(screen.getByText("ABCD-EFGH-IJKL")).toBeTruthy();
});

it("clears what it said once a later try goes through", async () => {
	exportBytes.mockRejectedValueOnce(new Error("disk full")).mockResolvedValueOnce(true);
	mount();
	fireEvent.click(downloadButton());
	await screen.findByRole("alert");

	fireEvent.click(downloadButton());
	await waitFor(() => expect(exportBytes).toHaveBeenCalledTimes(2));
	await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

// Android's save dialog takes a moment to open, and each tap would stage and save the file again.
it("saves once however quickly Download is tapped again, and can save again after", async () => {
	let finish = (_saved: boolean) => {};
	exportBytes.mockImplementationOnce(() => new Promise<boolean>((r) => (finish = r)));
	mount();
	fireEvent.click(downloadButton());
	fireEvent.click(downloadButton());
	expect(exportBytes).toHaveBeenCalledOnce();
	expect(downloadButton().getAttribute("aria-disabled")).toBe("true");

	finish(true);
	await waitFor(() => expect(downloadButton().getAttribute("aria-disabled")).toBeNull());
	fireEvent.click(downloadButton());
	await waitFor(() => expect(exportBytes).toHaveBeenCalledTimes(2));
});

// A focused button that turns disabled drops keyboard focus to the page. So Download stays
// focusable while it saves, and a screen reader hears that it's saving.
it("keeps focus on Download while it saves, and says it's saving", async () => {
	let finish = (_saved: boolean) => {};
	exportBytes.mockImplementationOnce(() => new Promise<boolean>((r) => (finish = r)));
	mount();
	const button = downloadButton();
	button.focus();
	expect(screen.getByRole("status").textContent).toBe("");

	fireEvent.click(button);
	expect(button.getAttribute("aria-disabled")).toBe("true");
	expect(button.disabled).toBe(false);
	expect(document.activeElement).toBe(button);
	expect(screen.getByRole("status").textContent).toBe("Saving…");

	finish(true);
	await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
	expect(document.activeElement).toBe(button);
	expect(screen.getByRole("status").textContent).toBe("");
});

// A shell with no way to save files gets a plain browser download, which can't say whether it was
// saved. It can still fail to start.
it("says so when a plain download can't start either", async () => {
	vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
		throw new Error("blocked");
	});
	mount({ shell: { appName: "Bramble" } } as unknown as Platform);
	fireEvent.click(downloadButton());

	expect((await screen.findByRole("alert")).textContent).toBe("Couldn't write the file.");
	expect(screen.getByText("ABCD-EFGH-IJKL")).toBeTruthy();
});

// It opens the vault on its own, so it is copied like a password: cleared once the time is up.
it("copies the code through the shell's clipboard, which clears it later", async () => {
	const copy = vi.fn(async () => {});
	mount({ ...platform, clipboard: { copy } } as unknown as Platform);
	fireEvent.click(screen.getByRole("button", { name: /copy/i }));

	expect(await screen.findByRole("button", { name: /copied/i })).toBeTruthy();
	expect(copy).toHaveBeenCalledWith("ABCD-EFGH-IJKL");
});
