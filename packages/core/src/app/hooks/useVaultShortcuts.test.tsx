/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import type { Target } from "../../flags";
import type { EntryData } from "../../hooks/useVault";
import { EntryForm } from "../screens/CreateEntry/EntryForm";
import { useVaultShortcuts } from "./useVaultShortcuts";

const lock = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../hooks/useVault", () => ({
	useVaultState: () => ({ entries: [] }),
	useVaultActions: () => ({ lock }),
}));
vi.mock("./usePopOut", () => ({ usePopOut: () => ({ canPopOut: false, popOut: () => {} }) }));

const MAC =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.useRealTimers();
	lock.mockReset().mockResolvedValue(undefined);
});

function Vault({ children }: { children?: ReactNode }) {
	useVaultShortcuts();
	return children;
}

function mount(children?: ReactNode, target: Target = "chromium") {
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={{ target, shell: {} } as unknown as Platform}>
				<Vault>{children}</Vault>
			</PlatformProvider>
		</I18nProvider>,
	);
}

/** Press Ctrl and a letter where the focus is. False when the page kept it from the browser. */
const ctrl = (letter: string, init: KeyboardEventInit = {}) =>
	fireEvent.keyDown(document.activeElement ?? document.body, {
		key: letter,
		code: `Key${letter.toUpperCase()}`,
		ctrlKey: true,
		...init,
	});

/** A new note's form, saving through `onSave`. */
function openForm(onSave: (data: EntryData) => Promise<void> = async () => {}) {
	const save = vi.fn(onSave);
	const onSaved = vi.fn();
	mount(<EntryForm type="note" onBack={() => {}} onSaved={onSaved} onSave={save} />);
	return { save, onSaved };
}

/** A save the test ends itself. */
function deferred() {
	let resolve = () => {};
	let reject = (_: Error) => {};
	const promise = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Let everything already settled run on. */
const settle = () => new Promise((resolve) => setTimeout(resolve));

describe("Ctrl/Cmd+L", () => {
	it.each(["chromium", "firefox", "safari", "desktop"] as const)(
		"locks the vault: %s",
		async (target) => {
			mount(undefined, target);
			expect(ctrl("l")).toBe(false);
			await vi.waitFor(() => expect(lock).toHaveBeenCalledTimes(1));
		},
	);

	it("is Cmd on a Mac, where Ctrl+L stays the system's", async () => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(MAC);
		mount();
		expect(ctrl("l")).toBe(true);
		await settle();
		expect(lock).not.toHaveBeenCalled();
		expect(ctrl("l", { ctrlKey: false, metaKey: true })).toBe(false);
		await vi.waitFor(() => expect(lock).toHaveBeenCalledTimes(1));
	});

	it.each(["android", "ios"] as const)("is left to the phone: %s", async (target) => {
		mount(undefined, target);
		expect(ctrl("l")).toBe(true);
		await settle();
		expect(lock).not.toHaveBeenCalled();
	});

	it("locks once while the keys are held", async () => {
		mount();
		ctrl("l");
		expect(ctrl("l", { repeat: true })).toBe(false);
		await settle();
		expect(lock).toHaveBeenCalledTimes(1);
	});

	it("is left to a control that takes the keys itself, as recording a shortcut does", async () => {
		mount(<button type="button" onKeyDown={(e) => e.preventDefault()} />);
		screen.getByRole("button").focus();
		ctrl("l");
		await settle();
		expect(lock).not.toHaveBeenCalled();
	});

	it("is left to an input method composing a character", async () => {
		mount();
		expect(ctrl("l", { isComposing: true })).toBe(true);
		expect(ctrl("l", { keyCode: 229 })).toBe(true);
		await settle();
		expect(lock).not.toHaveBeenCalled();
	});

	it("goes back to the browser once the vault has closed", () => {
		mount();
		cleanup();
		expect(ctrl("l")).toBe(true);
	});
});

describe("Ctrl/Cmd+S", () => {
	it("saves the entry being created or edited", async () => {
		const { save, onSaved } = openForm();
		fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Wi-Fi" } });
		expect(ctrl("s")).toBe(false);
		await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
		expect(save.mock.calls).toEqual([[expect.objectContaining({ name: "Wi-Fi" })]]);
	});

	it("saves a tag still being typed, as the Save button does", async () => {
		const { save } = openForm();
		const tag = screen.getByLabelText("Add a tag");
		tag.focus();
		fireEvent.change(tag, { target: { value: "home" } });
		ctrl("s");
		await vi.waitFor(() => expect(save).toHaveBeenCalled());
		expect(save.mock.calls[0]?.[0].tags).toEqual(["home"]);
	});

	it("saves once, however often it is pressed", async () => {
		const running = deferred();
		const { save, onSaved } = openForm(() => running.promise);
		ctrl("s");
		await screen.findByRole("button", { name: "Saving…" });
		ctrl("s");
		running.resolve();
		await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
		await settle();
		expect(save).toHaveBeenCalledTimes(1);
	});

	it("doesn't save under a dialog, whose own changes aren't in the form yet", async () => {
		const { save } = openForm();
		fireEvent.click(screen.getByRole("button", { name: "Change icon" }));
		expect(ctrl("s")).toBe(false);
		await settle();
		expect(save).not.toHaveBeenCalled();
	});

	it("never opens the browser's Save Page, even with nothing to save", () => {
		mount();
		expect(ctrl("s")).toBe(false);
	});
});

describe("Ctrl/Cmd+L with an entry form open", () => {
	/** Press Ctrl+S, then Ctrl+L while that save still runs. */
	async function saveThenLock() {
		const running = deferred();
		const { onSaved } = openForm(() => running.promise);
		ctrl("s");
		await screen.findByRole("button", { name: "Saving…" });
		ctrl("l");
		await settle();
		expect(lock).not.toHaveBeenCalled();
		return { running, onSaved };
	}

	it("locks once a running save is through, since it needs the key", async () => {
		const { running, onSaved } = await saveThenLock();
		running.resolve();
		await vi.waitFor(() => expect(lock).toHaveBeenCalledTimes(1));
		expect(onSaved).toHaveBeenCalledBefore(lock);
	});

	it("stays open when that save fails, so the entry isn't lost", async () => {
		const { running } = await saveThenLock();
		running.reject(new Error("No space left"));
		await screen.findByText("No space left");
		await settle();
		expect(lock).not.toHaveBeenCalled();

		// Asked again, with the error in view, it locks.
		ctrl("l");
		await vi.waitFor(() => expect(lock).toHaveBeenCalledTimes(1));
	});

	it("stops waiting for a save that is stuck", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		openForm(() => new Promise(() => {}));
		ctrl("s");
		await screen.findByRole("button", { name: "Saving…" });
		ctrl("l");
		await act(() => vi.advanceTimersByTimeAsync(10_000));
		expect(lock).not.toHaveBeenCalled();
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		expect(lock).toHaveBeenCalledTimes(1);
	});

	it("doesn't wait for edits nobody saved", async () => {
		const { save } = openForm();
		fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Wi-Fi" } });
		ctrl("l");
		await vi.waitFor(() => expect(lock).toHaveBeenCalledTimes(1));
		expect(save).not.toHaveBeenCalled();
	});
});

describe("the Save button's tooltip", () => {
	const note = <EntryForm type="note" submitLabel="Save note" onBack={() => {}} onSave={vi.fn()} />;
	const title = () => screen.getByRole("button", { name: "Save note" }).title;

	it("names the keys as the platform writes them", () => {
		mount(note);
		expect(title()).toBe("Save note (\u200eCtrl+S)");
		cleanup();
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(MAC);
		mount(note);
		expect(title()).toBe("Save note (\u200e⌘S)");
	});

	it("names no keys on a phone", () => {
		mount(note, "android");
		expect(title()).toBe("Save note");
	});
});
