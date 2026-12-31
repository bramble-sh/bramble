// The quick-access panel's webview entry. Slice 1 is the shell: this proves the window,
// the hotkey and the native backdrop. The combobox and its actions land next; see
// docs/desktop-port.md for the interaction model they implement.

import { EntryTile } from "@core/app/components/EntryTile";
import { followDisplay } from "@core/app/display";
import { showLastTint } from "@core/app/tint";
import { cardSite } from "@core/entry-icons/builtin";
import { vaultColorClass } from "@core/vault/vault-colors";
import { invoke } from "@tauri-apps/api/core";
import { ArrowDown, ArrowUp, CornerDownLeft, Search } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { reportActivity } from "./activity";
import "./styles/index.css";
import "./styles/spotlight.css";

/** Keep the window the same height as the panel, so it is a bare search field until there
 * is something to show. The window is transparent, so an oversized one is not empty space,
 * it is a pane of blur sitting over the desktop with nothing in it. `collapsed` says the panel
 * has nothing typed, which is the height the shell opens it at next. */
function useWindowTracksContent(
	ref: React.RefObject<HTMLElement | null>,
	collapsed: React.RefObject<boolean>,
) {
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		let frame = 0;
		const sync = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => {
				void invoke("spotlight_set_height", {
					height: el.offsetHeight,
					collapsed: collapsed.current,
				});
			});
		};
		const observer = new ResizeObserver(sync);
		observer.observe(el);
		sync();
		return () => {
			observer.disconnect();
			cancelAnimationFrame(frame);
		};
	}, [ref, collapsed]);
}

/**
 * The modifier this platform actually uses, as the symbol its users expect to see.
 *
 * A Mac showing "Ctrl" is wrong twice over: Control is a different key that exists on the same
 * keyboard, so the hint is not merely unidiomatic, it names the wrong thing to press.
 */
const MOD = /mac/i.test(navigator.userAgent) ? "\u2318" : "Ctrl";

/** macOS and Windows have a native backdrop. GTK paints the panel in the webview. */
const NATIVE_BACKDROP = /Macintosh|Windows/.test(navigator.userAgent);
const PANEL_SURFACE = NATIVE_BACKDROP
	? ""
	: " bg-popover rounded-2xl border border-white/10 overflow-hidden";

/** One key, drawn as a key. */
function Key({ children }: { children: React.ReactNode }) {
	return (
		<kbd className="inline-flex shrink-0 items-center justify-center min-w-5 h-5 px-1.5 rounded border border-white/15 bg-white/10 text-[0.7rem] font-medium leading-none text-foreground/80">
			{children}
		</kbd>
	);
}

/** A shortcut and what it does, on one line. One that `shrinks` cuts its label short rather than
 * push the rest off the row. */
function Hint({
	keys,
	label,
	shrinks = false,
}: {
	keys: React.ReactNode;
	label: string;
	shrinks?: boolean;
}) {
	return (
		<span className={`inline-flex items-center gap-1.5 ${shrinks ? "min-w-0" : "shrink-0"}`}>
			<span className="inline-flex shrink-0 items-center gap-0.5">{keys}</span>
			<span className="truncate text-foreground/70">{label}</span>
		</span>
	);
}

/** Metadata only. A result never carries a secret; acting on one asks for that separately. */
interface Match {
	/** The open vault it's in. */
	vaultId: string;
	id: string;
	name: string;
	secondary: string;
	/** A 2FA code can be copied for it. */
	hasTotp: boolean;
	/** A login's site, for its built-in icon (docs/entry-icons.md). */
	site?: string;
	/** A card's network, for the same. */
	brand?: string;
}

/** A vault the results are grouped under. */
interface VaultLabel {
	id: string;
	name: string;
	color?: string;
}

interface Results {
	/** In the order they are shown, each vault's together. */
	matches: Match[];
	/** The vaults they are in, in that order, when more than one is open. */
	vaults?: VaultLabel[];
}

const entryOf = ({ vaultId, id }: Match) => ({ vaultId, id });

/** The site whose built-in icon a result shows: a login's own, or a card's network's. */
const resultSite = (match: Match) =>
	match.site ?? (match.brand ? cardSite({ brand: match.brand, number: "" }) : undefined);

/** The shell dispatches this on the page each time the panel opens (src-tauri/src/spotlight.rs).
 * Not one of Tauri's events: a window allowed to listen to those gets all of them. */
const SHOWN_EVENT = "bramble:panel-shown";

/** Enough to fill the panel without turning it into a vault browser. */
const MAX_RESULTS = 8;

/** One result. Hovering highlights it, so pointer and keyboard drive the same selection rather
 * than each having their own idea of what is current. The highlighted row is the app's open entry:
 * a fill, and a bar in the tint. */
function ResultRow({
	match,
	selected,
	onPoint,
	onChoose,
}: {
	match: Match;
	selected: boolean;
	onPoint: () => void;
	onChoose?: (match: Match) => void;
}) {
	const row = useRef<HTMLButtonElement>(null);
	// Several vaults' rows and names can be taller than the list.
	useEffect(() => {
		if (selected) row.current?.scrollIntoView({ block: "nearest" });
	}, [selected]);
	return (
		<li>
			<button
				ref={row}
				type="button"
				onMouseMove={onPoint}
				onClick={onChoose ? () => onChoose(match) : undefined}
				className={`relative w-full flex items-center gap-3 rounded-lg px-3 py-1.5 text-left ${onChoose ? "cursor-pointer" : ""} ${
					selected
						? "bg-white/10 before:absolute before:left-0 before:top-2 before:bottom-2 before:w-[3px] before:rounded-full before:bg-tint-ink"
						: ""
				}`}
			>
				<EntryTile
					name={match.name}
					site={resultSite(match)}
					className="flex-none size-7 rounded-full flex items-center justify-center text-[0.62rem] font-semibold"
				>
					{match.name.slice(0, 2).toUpperCase()}
				</EntryTile>
				<span className="min-w-0 flex items-baseline gap-3">
					<span className="text-sm font-semibold truncate">{match.name}</span>
					<span className="text-xs text-foreground/70 truncate">{match.secondary}</span>
				</span>
			</button>
		</li>
	);
}

/** The results. With more than one vault open each vault's are together, under its name and on a
 * wash of its colour. */
function ResultList({
	results: { matches, vaults },
	selected,
	onSelect,
	onChoose,
}: {
	results: Results;
	selected: number;
	onSelect: (index: number) => void;
	onChoose?: (match: Match) => void;
}) {
	const rows = (of: Match[]) =>
		of.map((match) => {
			const at = matches.indexOf(match);
			return (
				<ResultRow
					key={`${match.vaultId} ${match.id}`}
					match={match}
					selected={at === selected}
					onPoint={() => onSelect(at)}
					onChoose={onChoose}
				/>
			);
		});
	return (
		<ul className={`max-h-80 overflow-y-auto ${vaults ? "space-y-1.5" : ""}`}>
			{vaults
				? vaults.map(({ id, name, color }) => (
						<li key={id} className={`rounded-xl p-1 ${vaultColorClass(color).wash}`}>
							<p className="px-3 pt-1 pb-0.5 text-xs font-semibold text-tint-ink truncate">
								{name}
							</p>
							<ul aria-label={name}>{rows(matches.filter((m) => m.vaultId === id))}</ul>
						</li>
					))
				: rows(matches)}
		</ul>
	);
}

const NOTHING: Results = { matches: [] };

function Spotlight() {
	const input = useRef<HTMLInputElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	const [query, setQuery] = useState("");
	const [request, setRequest] = useState<{ token: string; host: string }>();
	const pick = request?.token;
	const [results, setResults] = useState<Results>(NOTHING);
	const [selected, setSelected] = useState(0);
	/** The page a fill would land on, as the browser last reported it. */
	const [activeTab, setActiveTab] = useState<string | null>(null);
	const target = request?.host ?? activeTab;
	/** What the last Enter actually did. Silence here cost an evening: a fill that found no
	 * browser, no field, or a page the entry is not for looked identical to one that worked. */
	const [outcome, setOutcome] = useState<string | null>(null);
	/** The current results, for the key handler. It is bound once, so reading state directly
	 * would close over whatever was on screen when the window opened. */
	const latest = useRef<Match[]>([]);
	latest.current = results.matches;
	/** The highlighted index, for the same reason. */
	const selectedRef = useRef(0);
	selectedRef.current = selected;

	const collapsed = useRef(true);
	collapsed.current = !pick && query.length === 0 && outcome === null;
	useWindowTracksContent(panel, collapsed);
	// Using the panel is using the vault, so it holds off the auto-lock.
	useEffect(() => reportActivity(), []);

	// Search on every keystroke, in every open vault. The index lives in the Rust process and is
	// metadata only, so this is a lookup over a few hundred rows rather than an unlock.
	useEffect(() => {
		let cancelled = false;
		void invoke<Results>("spotlight_search", { query, limit: MAX_RESULTS, pick })
			.then((found) => {
				if (cancelled) return;
				setResults(found);
				// Back to the top on every new search: the old highlight belonged to a list that
				// no longer exists, and leaving it would act on whatever happened to slide under it.
				setSelected(0);
			})
			.catch(() => {
				if (!cancelled) setResults(NOTHING);
			});
		return () => {
			cancelled = true;
		};
	}, [query, pick]);

	const choose = useCallback(
		async (match: Match) => {
			if (!pick) return;
			try {
				await invoke("spotlight_request_fill", { ...entryOf(match), pick });
				await invoke("spotlight_hide");
			} catch {
				setOutcome("The page or vault changed. Ask the browser to fill again.");
			}
		},
		[pick],
	);

	useEffect(() => {
		if (!pick) return;
		const timer = window.setTimeout(() => void invoke("spotlight_hide"), 60000);
		return () => window.clearTimeout(timer);
	}, [pick]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				void invoke("spotlight_hide");
				return;
			}
			if (e.key === "ArrowDown" || e.key === "ArrowUp") {
				// Held rather than left to the input, which would otherwise move the caret.
				e.preventDefault();
				const count = latest.current.length;
				if (count === 0) return;
				setSelected((i) => {
					const next = e.key === "ArrowDown" ? i + 1 : i - 1;
					// Wraps, because a list this short is faster to cycle than to reverse out of.
					return (next + count) % count;
				});
				return;
			}
			if (e.key === "Enter") {
				e.preventDefault();
				const match = latest.current[selectedRef.current];
				if (!match) return;
				void (async () => {
					if (pick) return choose(match);
					// The copy always happens: the browser refuses a page the entry is not for, and
					// there may be no browser at all, so this is what keeps Enter from sometimes
					// doing nothing. The secret never comes back here; the shell reads it from its
					// own index and writes the clipboard itself.
					const copied = await invoke("spotlight_copy_password", entryOf(match))
						.then(() => true)
						.catch(() => false);
					// The reason matters here, not just the failure: a mismatched page is a
					// different thing from no browser at all.
					const filled = await invoke("spotlight_request_fill", entryOf(match))
						.then(() => true as const)
						.catch((e) => {
							const message = typeof e === "string" ? e : String(e);
							return message.startsWith("that entry is not for") ? message : false;
						});
					if (filled === true) {
						// The browser still has the last word: it needs a field to put this in.
						// Saying "asked" rather than "filled" is the honest claim from this side.
						void invoke("spotlight_hide");
						return;
					}
					setOutcome(
						// The refusal is worth repeating verbatim: "that entry is not for
						// github.com" tells the user what happened, where "could not fill" starts
						// an investigation.
						typeof filled === "string"
							? `${filled[0]?.toUpperCase()}${filled.slice(1)}. Password copied instead.`
							: copied
								? "No browser to fill. Password copied instead."
								: "Could not copy: is the vault still unlocked?",
					);
				})();
				return;
			}
			// The modifier is whichever this platform uses, matching what the hints show.
			const mod = MOD === "Ctrl" ? e.ctrlKey : e.metaKey;
			if (mod && e.key.toLowerCase() === "t") {
				e.preventDefault();
				const match = latest.current[selectedRef.current];
				if (!match?.hasTotp) return;
				// Made and copied by the shell, so the key never reaches this window.
				void invoke("spotlight_copy_totp", entryOf(match))
					.then(() => invoke("spotlight_hide"))
					.catch(() => setOutcome("Could not copy: is the vault still unlocked?"));
				return;
			}
			if (mod && e.key.toLowerCase() === "o") {
				e.preventDefault();
				const match = latest.current[selectedRef.current];
				// The same key applied to whatever is in focus: an entry if one is highlighted,
				// otherwise the app itself.
				if (match) void invoke("spotlight_open_entry", entryOf(match));
				else void invoke("spotlight_open_main");
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [pick, choose]);

	// The panel is shown and hidden rather than created and destroyed, so its React tree
	// survives between openings and a mount-time focus would only ever fire once. Reset on every
	// opening instead, so it always opens empty and ready to type.
	useEffect(() => {
		const onShown = (event?: Event) => {
			const request = event instanceof CustomEvent ? event.detail : undefined;
			setRequest(request);
			setResults(NOTHING);
			setQuery("");
			setOutcome(null);
			// The open vault's tint, which the main window keeps in the storage the two share. The
			// vault may have changed while the panel was hidden.
			showLastTint();
			input.current?.focus();
			// Re-read on every appearance. Tabs are switched while the panel is hidden, so a
			// target read once would name a page the fill is not going to.
			if (request) return;
			setActiveTab(null);
			void invoke<string | null>("spotlight_active_tab")
				.then(setActiveTab)
				.catch(() => setActiveTab(null));
		};
		// The window can turn key after the opening was announced; the field takes focus then too.
		const onFocus = () => input.current?.focus();
		window.addEventListener(SHOWN_EVENT, onShown);
		window.addEventListener("focus", onFocus);
		onShown();
		return () => {
			window.removeEventListener(SHOWN_EVENT, onShown);
			window.removeEventListener("focus", onFocus);
		};
	}, []);

	const current = results.matches[selected];

	return (
		// No taller than the window may get (MAX_HEIGHT in spotlight.rs): the results give up their
		// room first, so the hints under them stay in sight at any text size.
		<div
			ref={panel}
			className={`flex flex-col max-h-[560px] text-foreground${PANEL_SURFACE}`}
			// GTK can keep the panel at its initial size. Scroll the matches within it.
			style={pick && !NATIVE_BACKDROP ? { maxHeight: "min(100vh, 560px)" } : undefined}
		>
			<div className="flex shrink-0 items-center gap-5 px-5 h-16">
				<Search className="w-5 h-5 shrink-0 text-foreground/40" aria-hidden />
				<input
					ref={input}
					type="text"
					value={query}
					onChange={(e) => {
						setQuery(e.target.value);
						setOutcome(null);
					}}
					placeholder={pick ? `Choose a login for ${target}` : "Search your vault"}
					aria-label={pick ? "Search matching logins" : "Search your vault"}
					autoComplete="off"
					spellCheck={false}
					// The placeholder is dimmer than the text it stands in for, so it reads as a
					// prompt rather than as content already entered. Typed text keeps full
					// foreground, which is the contrast that actually matters on a blurred
					// backdrop.
					className="flex-1 bg-transparent border-0 outline-none text-xl font-medium placeholder:text-foreground/60 placeholder:font-medium"
				/>
			</div>
			{/* Only once there is a query. An empty results area is dead space the user has to
			    look past, and on a transparent window it is worse than dead: it is a pane of
			    blur over whatever they were reading. */}
			{(pick || query.length > 0) && (
				<div className="flex min-h-0 flex-col border-t border-white/10 p-2">
					{results.matches.length === 0 ? (
						<p className="px-3 py-3 text-sm text-foreground/70">No matches</p>
					) : (
						<ResultList
							results={results}
							selected={selected}
							onSelect={setSelected}
							onChoose={pick ? choose : undefined}
						/>
					)}
				</div>
			)}
			{/* What the last Enter did, above the hints rather than among them, on one line. */}
			{outcome && (
				<p className="shrink-0 border-t border-white/10 px-5 py-2 text-xs text-foreground/70 truncate">
					{outcome}
				</p>
			)}
			{/* What you can do from here, on its own rule. Always visible: the panel opens with an
			    empty field and no results, which is exactly when someone needs telling what it can
			    do, and a hint that appears only after you have already worked it out is no hint. */}
			<div className="shrink-0 border-t border-white/10 px-5 h-11 flex items-center gap-4 whitespace-nowrap text-[0.7rem] select-none">
				<Hint
					keys={
						<>
							<Key>
								<ArrowUp className="w-3 h-3" aria-hidden />
							</Key>
							<Key>
								<ArrowDown className="w-3 h-3" aria-hidden />
							</Key>
						</>
					}
					label="Navigate"
				/>
				{/* Names the page a fill would land on, so nobody commits to one blind. Falls back
				    to the clipboard wording when no browser has reported a page, which is the
				    honest label for what Enter can still do then. */}
				<Hint
					keys={
						<Key>
							<CornerDownLeft className="w-3 h-3" aria-hidden />
						</Key>
					}
					label={target ? `Fill on ${target}` : "Copy password"}
					shrinks
				/>
				<Hint
					keys={
						<>
							<Key>{MOD}</Key>
							<Key>O</Key>
						</>
					}
					label="Open in Bramble"
				/>
				{/* Last, so the hints before it stay put as the highlight moves on and off entries
				    with a code. */}
				{current?.hasTotp && (
					<Hint
						keys={
							<>
								<Key>{MOD}</Key>
								<Key>T</Key>
							</>
						}
						label="Copy 2FA code"
					/>
				)}
			</div>
		</div>
	);
}

// Settings' Text size and Increase contrast, and the OS's, which the main window keeps.
followDisplay();

const el = document.getElementById("root");
if (el) {
	// Keep the root on the window rather than making one per module evaluation. Vite re-runs
	// this file on every edit, and a second createRoot against the same container is an error
	// React reports and then renders through anyway, which is noise that hides real ones.
	const host = window as typeof window & { __spotlightRoot?: ReturnType<typeof createRoot> };
	host.__spotlightRoot ??= createRoot(el);
	host.__spotlightRoot.render(<Spotlight />);
}
