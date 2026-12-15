import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { usePlatform } from "../../context/PlatformContext";
import type { VaultColor } from "../../vault/vault-colors";
import { reducedMotion } from "../display";
import {
	applyPalette,
	lastPalette,
	PALETTES,
	type Palette,
	type PaletteId,
	rememberPalette,
} from "../palettes";
import { showTint as drawTint, lastTint, showLastTint } from "../tint";

const STORAGE_KEY = "vault-theme";

export type ThemeMode = "light" | "dark" | "system";

interface ThemeContextValue {
	themeMode: ThemeMode;
	setThemeMode: (mode: ThemeMode) => void;
	/** Draw with this palette: the shown vault's, or Bramble's where no vault is (useShowVaultPalette). */
	showPalette: (id: PaletteId) => void;
	/** Tint with the shown vault's colour, or Bramble's own for one with none (useShowVaultPalette). */
	showTint: (color: VaultColor | undefined) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function readMode(): ThemeMode {
	if (typeof window === "undefined") return "system";
	const stored = localStorage.getItem(STORAGE_KEY);
	return stored === "light" || stored === "dark" ? stored : "system";
}

/** `remember`: start with the palette last drawn and keep the one drawn now for next time. The
 * app's root does; the setup view, which has no vault, doesn't. */
export function ThemeProvider({
	children,
	remember = false,
}: {
	children: ReactNode;
	remember?: boolean;
}) {
	const [themeMode, setThemeModeState] = useState<ThemeMode>(readMode);
	const [palette, showPalette] = useState<PaletteId>(() => {
		if (!remember) return "bramble";
		showLastTint();
		return lastPalette();
	});
	const [tint, setTint] = useState<VaultColor | undefined>(() =>
		remember ? lastTint() : undefined,
	);
	const [systemDark, setSystemDark] = useState(
		() =>
			typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches,
	);

	// Keep "system" live by tracking the OS scheme.
	useEffect(() => {
		const mql = window.matchMedia("(prefers-color-scheme: dark)");
		const onChange = () => setSystemDark(mql.matches);
		mql.addEventListener("change", onChange);
		return () => mql.removeEventListener("change", onChange);
	}, []);

	const darkMode = themeMode === "system" ? systemDark : themeMode === "dark";
	const { shell } = usePlatform();

	// Before paint, so the first frame is already in these colors. A change after that fades in.
	const drawn = useRef<string | null>(null);
	useLayoutEffect(() => {
		const root = document.documentElement;
		const draw = () => {
			root.classList.toggle("dark", darkMode);
			// Native popups (a select's list, the date picker, scrollbars) follow color-scheme, not
			// `.dark`. Left to the page's "light dark" they follow the OS, which picking Dark or Light
			// overrides: a select's list then opened light with the app's light text on it.
			root.style.colorScheme = darkMode ? "dark" : "light";
			applyPalette(palette, darkMode);
		};
		const look = `${palette}:${darkMode}`;
		if (drawn.current !== null && drawn.current !== look && canFade()) {
			document.startViewTransition(draw);
		} else {
			draw();
		}
		drawn.current = look;
		// Disarm the pre-mount OS-scheme background (theme.css); the .dark class now owns it.
		root.classList.add("theme-ready");
		shell.setSystemBarsDark?.(darkMode);
	}, [darkMode, palette, shell]);

	useEffect(() => {
		if (remember) rememberPalette(palette);
	}, [remember, palette]);

	// The app's root hands what it draws with to the extension's autofill menu.
	useEffect(() => {
		if (!remember) return;
		const { light, dark }: Palette = PALETTES[palette];
		// Legacy has no tint: the menu's links and focus are black and white, as the app's are.
		const shown = palette === "legacy" ? "mono" : tint;
		shell.shareColors?.({ mode: themeMode, light, dark, ...(shown && { tint: shown }) });
	}, [remember, palette, themeMode, tint, shell]);

	const showTint = useCallback((color: VaultColor | undefined) => {
		drawTint(color);
		setTint(color);
	}, []);

	const setThemeMode = (mode: ThemeMode) => {
		setThemeModeState(mode);
		localStorage.setItem(STORAGE_KEY, mode);
	};

	return (
		<ThemeContext.Provider value={{ themeMode, setThemeMode, showPalette, showTint }}>
			{children}
		</ThemeContext.Provider>
	);
}

export function useTheme(): ThemeContextValue {
	const ctx = useContext(ThemeContext);
	if (!ctx) throw new Error("useTheme called outside ThemeProvider");
	return ctx;
}

const canFade = () => typeof document.startViewTransition === "function" && !reducedMotion();
