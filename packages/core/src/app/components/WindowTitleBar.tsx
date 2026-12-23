// Windows mounts this with the window controls; on macOS it is the spacer that keeps content
// clear of the native traffic lights (overlay titlebar), with no controls of our own. Tauri's
// injected drag script honours only elements that carry data-tauri-drag-region themselves, and
// already turns a double-click on the region into a toggle-maximize, so no handler here: it
// would race.

import { useLingui } from "@lingui/react/macro";
import { createContext, type ReactNode, useContext, useLayoutEffect } from "react";
import { cn } from "./ui/utils";

export type CaptionChromeMode = "none" | "windows" | "macos";

const CaptionChromeContext = createContext<{
	mode: CaptionChromeMode;
	setIntegrated: (on: boolean) => void;
}>({
	mode: "none",
	setIntegrated: () => {},
});

export function CaptionChromeProvider({
	mode,
	onIntegratedChange,
	children,
}: {
	mode: CaptionChromeMode;
	onIntegratedChange: (on: boolean) => void;
	children: ReactNode;
}) {
	return (
		<CaptionChromeContext.Provider value={{ mode, setIntegrated: onIntegratedChange }}>
			{children}
		</CaptionChromeContext.Provider>
	);
}

export function useCaptionChrome(): CaptionChromeMode {
	return useContext(CaptionChromeContext).mode;
}

export function useIntegratedCaption(active: boolean): void {
	const { mode, setIntegrated } = useContext(CaptionChromeContext);
	useLayoutEffect(() => {
		if (mode === "none" || !active) return;
		setIntegrated(true);
		return () => setIntegrated(false);
	}, [mode, active, setIntegrated]);
}

type GlyphKind = "minimize" | "maximize" | "restore" | "close";

const GLYPHS = {
	minimize: <path d="M0.5 5h9" />,
	maximize: <rect x="0.5" y="0.5" width="9" height="9" rx="0.5" />,
	restore: (
		<>
			<path d="M7.5 0.5H0.5V7.5" />
			<rect x="2.5" y="2.5" width="7" height="7" />
		</>
	),
	close: <path d="M0.5 0.5l9 9M9.5 0.5l-9 9" />,
} satisfies Record<GlyphKind, ReactNode>;

// Cursor is reset to the arrow: theme.css points every button, and a hand on window chrome
// reads as a webpage.
const BUTTON_BASE =
	"group relative grid h-[32px] w-[46px] cursor-default place-items-center focus-visible:outline-none";

const PILL_BASE =
	"absolute inset-x-[4px] inset-y-[3px] rounded-lg border border-transparent transition-all";

const PILL_VISIBLE =
	"group-hover:border-border group-hover:bg-primary/10 group-active:scale-[0.95] forced-colors:group-hover:border-[Highlight]";

const PILL_DESTRUCTIVE =
	"group-hover:bg-destructive group-active:scale-[0.98] forced-colors:forced-color-adjust-none forced-colors:group-hover:border-[Highlight] forced-colors:group-hover:bg-[Highlight]";

const PILL_FOCUS = "group-focus-visible:ring-2 group-focus-visible:ring-ring";

// Window controls are not Tab stops natively, on either OS; tabIndex={-1} keeps them out here too.
function CaptionButton({
	label,
	kind,
	destructive,
	onClick,
}: {
	label: string;
	kind: GlyphKind;
	destructive?: boolean;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			aria-label={label}
			title={label}
			tabIndex={-1}
			className={BUTTON_BASE}
		>
			<span
				aria-hidden="true"
				className={cn(PILL_BASE, PILL_FOCUS, destructive ? PILL_DESTRUCTIVE : PILL_VISIBLE)}
			/>
			<svg
				width="10"
				height="10"
				viewBox="0 0 10 10"
				fill="none"
				stroke="currentColor"
				strokeWidth="1"
				aria-hidden="true"
				className={cn(
					"relative",
					destructive &&
						"group-hover:text-destructive-foreground forced-colors:group-hover:text-[HighlightText]",
				)}
			>
				{GLYPHS[kind]}
			</svg>
		</button>
	);
}

export function WindowTitleBar({
	controls,
	overlay = false,
	isMaximized = false,
	onMinimize = () => {},
	onToggleMaximize = () => {},
	onClose = () => {},
}: {
	controls: boolean;
	overlay?: boolean;
	isMaximized?: boolean;
	onMinimize?: () => void;
	onToggleMaximize?: () => void;
	onClose?: () => void;
}) {
	const { t } = useLingui();
	if (overlay && !controls) return null;
	const buttons = controls && (
		<>
			<CaptionButton label={t`Minimize`} kind="minimize" onClick={onMinimize} />
			<CaptionButton
				label={isMaximized ? t`Restore` : t`Maximize`}
				kind={isMaximized ? "restore" : "maximize"}
				onClick={onToggleMaximize}
			/>
			<CaptionButton label={t`Close`} kind="close" destructive onClick={onClose} />
		</>
	);
	if (overlay) {
		return (
			<div className="absolute top-0 right-0 z-[60] flex h-[32px] items-stretch bg-background">
				{buttons}
			</div>
		);
	}
	// z-60 over Modal's fixed z-50 portal: dialogs dim the content, never the window controls.
	return (
		<div
			className="relative z-[60] flex h-[32px] shrink-0 items-stretch bg-background"
			data-tauri-drag-region
		>
			<div className="min-w-0 flex-1" data-tauri-drag-region />
			{buttons}
		</div>
	);
}
