// The save card's Username box. An extension-origin document, so nothing typed here crosses the
// page; it reaches the card over extension messaging only. See docs/autofill.md ("Typing on the
// card"). Self-contained so the bundle stays flat.

import type { SharedColors } from "@core/app/palettes";

type Reply = { ok?: boolean; data?: { value?: string } } | undefined;
type Api = {
	i18n: { getMessage(key: string): string };
	runtime: { sendMessage(message: unknown): Promise<unknown> };
	storage?: {
		local: { get(key: string): Promise<Record<string, unknown>> };
		onChanged: {
			addListener(
				cb: (changes: Record<string, { newValue?: unknown }>, area: string) => void,
			): void;
		};
	};
};
const g = globalThis as { browser?: Api; chrome?: Api };
const api = (g.browser ?? g.chrome) as Api;

// Names the card this box belongs to. The card made it up; nothing else in the tab knows it.
const id = new URLSearchParams(location.search).get("id") ?? "";
const input = document.querySelector("input") as HTMLInputElement;
input.setAttribute("aria-label", api.i18n.getMessage("fieldUsername"));

// Settings' Text size, as the card around this box is drawn at: the step chosen in the popup, else
// the browser's font size. Twin of content/text-scale.ts (docs/display-accessibility.md).
function applyTextScale(chosen: unknown): void {
	let scale = typeof chosen === "number" && chosen > 0 && chosen <= 3.5 ? chosen : null;
	if (scale === null) {
		const px = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
		scale = px > 0 ? Math.min(3.5, Math.max(0.75, px / 16)) : 1;
	}
	document.documentElement.style.setProperty("--tp-text-scale", String(scale));
}
applyTextScale(null);
api.storage?.local.get("display.textSize").then(
	(stored) => applyTextScale(stored["display.textSize"]),
	() => {},
);
api.storage?.onChanged.addListener((changes, area) => {
	if (area === "local" && "display.textSize" in changes) {
		applyTextScale(changes["display.textSize"]?.newValue);
	}
});

// Settings > Appearance: Theme and the vault's palette, which the popup leaves in storage, as the
// card around this box is drawn in. Twin of content/theme-colors.ts.
const COLORS_KEY = "display.colors";

/** The menu's colour properties and the palette token each one is drawn from. */
const COLOR_TOKENS = [
	["--tp-surface", "card"],
	["--tp-foreground", "card-foreground"],
	["--tp-muted", "muted-foreground"],
	["--tp-border", "border"],
	["--tp-primary", "primary"],
	["--tp-on-primary", "primary-foreground"],
	["--tp-danger", "destructive"],
] as const;

/** Paint `box` in the shared colours: dark or light by the Theme setting (System follows the OS),
 *  with the palette's colours for that scheme over Bramble's, in the vault's tint. Twin of
 *  content/theme-colors.ts's. */
function paintColors(box: HTMLElement, colors: SharedColors | null): void {
	const dark =
		colors?.mode === "dark" ||
		(colors?.mode !== "light" &&
			window.matchMedia?.("(prefers-color-scheme: dark)").matches === true);
	box.classList.toggle("tp-dark", dark);
	// The shown vault's tint, a class per colour (theme-tokens.ts). None is Bramble's own.
	for (const name of [...box.classList]) {
		if (name.startsWith("tp-tint-")) box.classList.remove(name);
	}
	const tint = colors?.tint;
	if (typeof tint === "string" && /^[a-z]+$/.test(tint)) box.classList.add(`tp-tint-${tint}`);
	const set: Record<string, unknown> = (dark ? colors?.dark : colors?.light) ?? {};
	for (const [prop, token] of COLOR_TOKENS) {
		const value = set[token];
		// Hex only, as palettes are: nothing else reaches a declaration.
		if (typeof value === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) {
			box.style.setProperty(prop, value);
		} else box.style.removeProperty(prop);
	}
}

/** A stored value, or null for Bramble's own colours under the OS scheme. */
function sharedColors(raw: unknown): SharedColors | null {
	const mode = (raw as { mode?: unknown } | null)?.mode;
	return mode === "light" || mode === "dark" || mode === "system" ? (raw as SharedColors) : null;
}

let colors: SharedColors | null = null;
const repaint = () => paintColors(input, colors);
repaint();
window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", repaint);
api.storage?.local.get(COLORS_KEY).then(
	(stored) => {
		colors = sharedColors(stored[COLORS_KEY]);
		repaint();
	},
	() => {},
);
api.storage?.onChanged.addListener((changes, area) => {
	if (area !== "local" || !(COLORS_KEY in changes)) return;
	colors = sharedColors(changes[COLORS_KEY]?.newValue);
	repaint();
});

function send(payload: Record<string, unknown>): Promise<Reply> {
	try {
		return api.runtime.sendMessage({ type: "CORNER_FIELD", payload: { id, ...payload } }).then(
			(reply) => reply as Reply,
			() => undefined,
		);
	} catch {
		// The extension was reloaded under this page.
		return Promise.resolve(undefined);
	}
}

/** Tell the card what the box holds; `flush` echoes the count of the save that asked. */
function report(flush?: number): void {
	void send({ op: "value", value: input.value, ...(flush === undefined ? {} : { flush }) });
}

let typed = false;
input.addEventListener("input", () => {
	typed = true;
	report();
});

// The card asks for the latest text as it saves. The ask is only a count and the answer goes to
// the card alone, so it does not matter who else can post here.
window.addEventListener("message", (e) => {
	const msg = e.data as { type?: string; n?: unknown } | undefined;
	if (e.source !== window.parent || msg?.type !== "CORNER_FIELD_FLUSH") return;
	if (typeof msg.n === "number") report(msg.n);
});

void send({ op: "open" }).then((reply) => {
	if (!reply?.ok) return;
	if (!typed) input.value = reply.data?.value ?? "";
	// The card shows this box on its first report.
	report();
});
