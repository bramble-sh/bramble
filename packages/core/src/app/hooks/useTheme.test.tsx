/** @vitest-environment happy-dom */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { ThemeProvider, useTheme } from "./useTheme";

// The OS draws the status bar icons, so it has to be told the app's theme: an explicit
// light/dark choice in Settings can disagree with the OS scheme (github issue #173).

const setSystemBarsDark = vi.fn();
const shareColors = vi.fn();
const platform = { shell: { setSystemBarsDark, shareColors } } as unknown as Platform;

let setMode: ReturnType<typeof useTheme>["setThemeMode"] = () => {};
let showPalette: ReturnType<typeof useTheme>["showPalette"] = () => {};
let showTint: ReturnType<typeof useTheme>["showTint"] = () => {};
function Probe() {
	({ setThemeMode: setMode, showPalette, showTint } = useTheme());
	return null;
}

const mount = (remember = false) =>
	render(
		<PlatformProvider platform={platform}>
			<ThemeProvider remember={remember}>
				<Probe />
			</ThemeProvider>
		</PlatformProvider>,
	);

const background = () => document.documentElement.style.getPropertyValue("--background");

afterEach(() => {
	cleanup();
	localStorage.clear();
	setSystemBarsDark.mockClear();
	shareColors.mockClear();
	const root = document.documentElement;
	root.removeAttribute("style");
	root.removeAttribute("data-reduce-motion");
	root.removeAttribute("data-tint");
	root.removeAttribute("data-palette");
	Reflect.deleteProperty(document, "startViewTransition");
});

it("tells the shell the theme the user picked, not the OS's", () => {
	localStorage.setItem("vault-theme", "dark");
	mount();
	expect(setSystemBarsDark).toHaveBeenLastCalledWith(true);

	act(() => setMode("light"));
	expect(setSystemBarsDark).toHaveBeenLastCalledWith(false);
});

it("sets color-scheme to the picked theme, so native popups match it", () => {
	localStorage.setItem("vault-theme", "dark");
	mount();
	expect(document.documentElement.style.colorScheme).toBe("dark");

	act(() => setMode("light"));
	expect(document.documentElement.style.colorScheme).toBe("light");
});

it("follows the OS scheme under the system setting", () => {
	const osDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
	mount();
	expect(setSystemBarsDark).toHaveBeenLastCalledWith(osDark);
});

describe("the palette", () => {
	it("starts with the one last drawn at the app's root, and keeps the new one for next time", () => {
		localStorage.setItem("vault-palette-last", "catppuccin-mocha");
		mount(true);
		expect(background()).not.toBe("");
		act(() => showPalette("bramble"));
		expect(background()).toBe("");
		expect(localStorage.getItem("vault-palette-last")).toBeNull();
	});

	it("starts with Bramble's in the setup view, and remembers nothing there", () => {
		localStorage.setItem("vault-palette-last", "catppuccin-mocha");
		mount();
		expect(background()).toBe("");
		act(() => showPalette("catppuccin-frappe"));
		expect(localStorage.getItem("vault-palette-last")).toBe("catppuccin-mocha");
	});

	it("fades into a change, but not into the first frame, and not under Reduce Motion", () => {
		const fade = vi.fn((draw: () => void) => draw());
		Object.assign(document, { startViewTransition: fade });
		mount();
		expect(fade).not.toHaveBeenCalled();
		act(() => showPalette("catppuccin-mocha"));
		expect(fade).toHaveBeenCalledTimes(1);
		expect(background()).not.toBe("");

		document.documentElement.setAttribute("data-reduce-motion", "");
		act(() => showPalette("bramble"));
		expect(fade).toHaveBeenCalledTimes(1);
		expect(background()).toBe("");
	});
});

// The extension's autofill menu draws in the colours the app draws with (content/menu-colors.ts).
describe("the shared colours", () => {
	it("hands the Theme setting and the palette's colours to the shell from the app's root", () => {
		localStorage.setItem("vault-theme", "dark");
		mount(true);
		expect(shareColors).toHaveBeenLastCalledWith({
			mode: "dark",
			light: undefined,
			dark: undefined,
		});

		act(() => showPalette("catppuccin-mocha"));
		const shared = shareColors.mock.lastCall?.[0];
		expect(shared?.mode).toBe("dark");
		expect(shared?.dark?.card).toBe("#313244");
		expect(shared?.light?.card).toBe("#eff1f5");

		act(() => setMode("system"));
		expect(shareColors.mock.lastCall?.[0]?.mode).toBe("system");
	});

	it("hands over the shown vault's tint, and none for a vault with no colour", () => {
		mount(true);
		expect(shareColors.mock.lastCall?.[0]).not.toHaveProperty("tint");

		act(() => showTint("sky"));
		expect(shareColors.mock.lastCall?.[0]?.tint).toBe("sky");
		expect(document.documentElement.dataset.tint).toBe("sky");

		act(() => showTint(undefined));
		expect(shareColors.mock.lastCall?.[0]).not.toHaveProperty("tint");
		expect(document.documentElement.dataset.tint).toBeUndefined();
	});

	it("hands over black and white under Legacy, whatever the vault's colour", () => {
		mount(true);
		act(() => showTint("sky"));
		act(() => showPalette("legacy"));
		expect(shareColors.mock.lastCall?.[0]?.tint).toBe("mono");
		expect(shareColors.mock.lastCall?.[0]?.light?.card).toBe("#ffffff");
		act(() => showPalette("bramble"));
		expect(shareColors.mock.lastCall?.[0]?.tint).toBe("sky");
	});

	it("starts from the tint last shown, so the menu keeps it across a reload", () => {
		localStorage.setItem("vault-tint-last", "leaf");
		mount(true);
		expect(shareColors.mock.lastCall?.[0]?.tint).toBe("leaf");
	});

	it("shares nothing from the setup view, which draws no vault's colours", () => {
		mount();
		act(() => showPalette("catppuccin-frappe"));
		expect(shareColors).not.toHaveBeenCalled();
	});
});
