import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { ExternalLink, Loader2, Upload } from "lucide-react";
import {
	createContext,
	type DragEvent,
	type KeyboardEvent,
	type ReactNode,
	useContext,
	useMemo,
	useRef,
	useState,
} from "react";
import { useFormContext } from "react-hook-form";
import { useCan, usePlatform } from "../../context/PlatformContext";
import { packName, searchPack } from "../../entry-icons/builtin";
import { encodeIcon, IconUploadError } from "../../entry-icons/encode";
import { type EntryIcon, entryIcon, isUserIcon } from "../../entry-icons/saved";
import { searchVaultIcons, vaultIcons } from "../../entry-icons/vault-icons";
import { useVaultState } from "../../hooks/useVault";
import { EntryTile } from "../components/EntryTile";
import { Button } from "../components/ui/button";
import { Modal, ModalHeader } from "../components/ui/modal";
import { Segmented, SegmentedTab } from "../components/ui/segmented";
import { TextField } from "../components/ui/text-field";
import { cn } from "../components/ui/utils";
import { usePopOut } from "../hooks/usePopOut";

/** Top-level form-values key for the entry's icon, shared by the editor and the form host. */
export const ICON_NAME = "icon";

/** Seed the editor from a stored entry: the icon as stored, or null. */
export function iconToForm(icon: unknown): EntryIcon | null {
	return entryIcon(icon);
}

/** Collapse the form value to a stored icon; `undefined` clears it, as with custom fields. */
export function formToIcon(value: unknown): EntryIcon | undefined {
	return entryIcon(value) ?? undefined;
}

const TILE =
	"icon-sized flex items-center justify-center rounded-full shrink-0 forced-colors:border";

/** The icon button the form host hands to its mode's name field. */
const IconSlot = createContext<ReactNode>(null);
export const IconSlotProvider = IconSlot.Provider;

/** A mode's name field, with the entry's icon at its left when the form has one to show. */
export function NameRow({ children }: { children: ReactNode }) {
	const slot = useContext(IconSlot);
	if (!slot) return children;
	return (
		<div className="flex items-center gap-3">
			{slot}
			<div className="flex-1 min-w-0">{children}</div>
		</div>
	);
}

interface Preview {
	/** The entry as the form has it now, so the tile matches the list. */
	name: string;
	site?: string;
	/** What the coloured tile shows when there's no icon: initials or the type icon. */
	fallback: ReactNode;
}

/**
 * The entry's tile, which opens the icon picker. Must render inside the host's <FormProvider>.
 * See docs/entry-icons.md, "Picking an icon yourself".
 */
export function IconButton(preview: Preview) {
	const { watch, setValue } = useFormContext();
	const { t } = useLingui();
	const [open, setOpen] = useState(false);
	const icon = entryIcon(watch(ICON_NAME));
	return (
		<>
			{/* The tile under the button, not in it: its letters aren't the button's name, which a
			    voice command would otherwise have to say. */}
			<div className="relative shrink-0">
				<EntryTile {...preview} icon={icon} className={`${TILE} w-11 h-11`}>
					{preview.fallback}
				</EntryTile>
				<button
					type="button"
					aria-label={t`Change icon`}
					onClick={() => setOpen(true)}
					className="group absolute inset-0 rounded-full"
				>
					<span
						aria-hidden
						className="absolute inset-0 rounded-full flex items-center justify-center bg-black/55 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
					>
						<Upload className="w-4 h-4" />
					</span>
					{/* No hover on a touchscreen, so a small badge says the tile does something. */}
					<span
						aria-hidden
						className="hidden pointer-coarse:flex absolute -inset-e-0.5 -bottom-0.5 w-4.5 h-4.5 rounded-full items-center justify-center bg-primary text-primary-foreground"
					>
						<Upload className="w-2.5 h-2.5" />
					</span>
				</button>
			</div>
			{open && (
				<IconPicker
					{...preview}
					current={icon}
					onClose={() => setOpen(false)}
					onSet={(next) => {
						setValue(ICON_NAME, next, { shouldDirty: true });
						setOpen(false);
					}}
				/>
			)}
		</>
	);
}

type Tab = "upload" | "builtin" | "vault";

function IconPicker({
	current,
	onSet,
	onClose,
	...preview
}: Preview & {
	current: EntryIcon | null;
	onSet: (icon: EntryIcon | null) => void;
	onClose: () => void;
}) {
	const { t } = useLingui();
	const [tab, setTab] = useState<Tab>(current?.source === "builtin" ? "builtin" : "upload");
	// Undefined until something is chosen here; null is "use automatic".
	const [pending, setPending] = useState<EntryIcon | null | undefined>(undefined);
	const shown = pending === undefined ? current : pending;
	const own = isUserIcon(shown) ? shown : null;
	const status = !own ? t`No image` : own.source === "builtin" ? packName(own.key) : t`Your image`;
	// What a screen reader hears when the icon changes away from the focus: an upload, or Remove
	// image. A pick from a grid says itself as it's focused.
	const [said, setSaid] = useState("");
	const setButton = useRef<HTMLButtonElement>(null);

	return (
		// A column the dialog's height caps, where only the icon grid gives way, so Set stays in sight
		// in a short popup.
		<Modal open onClose={onClose} className="max-w-md flex flex-col">
			<div className="px-4.5 pt-4 pb-4.5 flex flex-col gap-3 min-h-0">
				<ModalHeader title={<Trans>Icon</Trans>} onClose={onClose} />
				{/* Remove image goes to a line of its own before it squeezes the status. */}
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
					<div className="flex items-center gap-3 min-w-0 grow">
						<EntryTile {...preview} icon={shown} className={`${TILE} w-11 h-11`}>
							{preview.fallback}
						</EntryTile>
						<span className="text-sm text-muted-foreground truncate min-w-0">{status}</span>
					</div>
					{own && (
						<Button
							variant="text"
							size="none"
							className="text-sm"
							onClick={() => {
								setPending(null);
								setSaid(t`No image`);
								// The button goes with the image, so focus goes on to Set, not to the page.
								requestAnimationFrame(() => setButton.current?.focus());
							}}
						>
							<Trans>Remove image</Trans>
						</Button>
					)}
					<span role="status" className="sr-only">
						{said}
					</span>
				</div>
				{/* Three tabs are wider than a small phone in some languages, and a short dialog must not
				    squash the second line. */}
				<Segmented className="flex-wrap shrink-0">
					<SegmentedTab active={tab === "upload"} onClick={() => setTab("upload")}>
						<Trans>Upload</Trans>
					</SegmentedTab>
					<SegmentedTab active={tab === "builtin"} onClick={() => setTab("builtin")}>
						<Trans>Built-in</Trans>
					</SegmentedTab>
					<SegmentedTab active={tab === "vault"} onClick={() => setTab("vault")}>
						<Trans>In this vault</Trans>
					</SegmentedTab>
				</Segmented>
				{tab === "upload" ? (
					<UploadTab
						onPicked={(icon) => {
							setPending(icon);
							setSaid(t`Your image`);
						}}
					/>
				) : tab === "builtin" ? (
					<BuiltinTab selected={own} onPick={setPending} />
				) : (
					<VaultTab selected={own} onPick={setPending} />
				)}
				<div className="flex flex-wrap items-center justify-end gap-2 pt-1 text-large:*:grow">
					<Button variant="text" size="sm" onClick={onClose}>
						<Trans>Cancel</Trans>
					</Button>
					<Button
						ref={setButton}
						variant="primary"
						size="sm"
						disabled={pending === undefined}
						onClick={() => pending !== undefined && onSet(pending)}
					>
						<Trans>Set</Trans>
					</Button>
				</div>
			</div>
		</Modal>
	);
}

function UploadTab({ onPicked }: { onPicked: (icon: EntryIcon) => void }) {
	const { t } = useLingui();
	const { shell } = usePlatform();
	const { canPopOut, popOut } = usePopOut();
	// The attached popup closes under the file picker, as with attachments.
	const needsWindow = useCan("filePickerNeedsWindow") && canPopOut;
	const [busy, setBusy] = useState(false);
	const [over, setOver] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const upload = async (file: File) => {
		setBusy(true);
		setError(null);
		try {
			onPicked({ source: "user", ...(await encodeIcon(file)) });
		} catch (err) {
			const reason = err instanceof IconUploadError ? err.reason : null;
			setError(
				reason === "too-large"
					? t`That image is over 10 MB.`
					: reason === "too-detailed"
						? t`That image has too much detail for an icon. Try a simpler one.`
						: t`Couldn't read that image.`,
			);
		} finally {
			setBusy(false);
		}
	};

	const onDrop = (e: DragEvent) => {
		e.preventDefault();
		setOver(false);
		const file = e.dataTransfer.files[0];
		if (file && !busy) void upload(file);
	};

	const box =
		"flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed px-4 py-8 text-center";

	if (needsWindow) {
		return (
			<div className={cn(box, "border-input-border")}>
				<Button variant="text" size="none" className="gap-1.5 text-sm" onClick={() => popOut()}>
					<ExternalLink className="w-4 h-4" />
					<Trans>Popout to window to upload</Trans>
				</Button>
			</div>
		);
	}
	return (
		<div>
			<label
				onDragOver={(e) => {
					e.preventDefault();
					setOver(true);
				}}
				onDragLeave={() => setOver(false)}
				onDrop={onDrop}
				className={cn(
					box,
					"transition-colors",
					over ? "border-tint-ink bg-muted" : "border-input-border",
					busy ? "opacity-60" : "cursor-pointer hover:bg-muted/60",
					// The file input is hidden, so the box shows where the keys are.
					"has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring",
				)}
			>
				<input
					type="file"
					accept="image/*"
					className="sr-only"
					disabled={busy}
					onClick={() => shell.notifyFilePickerOpening?.()}
					onChange={async (e) => {
						const input = e.currentTarget;
						const file = input.files?.[0];
						input.value = ""; // so picking the same file again fires change again
						if (file) await upload(file);
					}}
				/>
				{busy ? (
					<Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
				) : (
					<Upload className="w-6 h-6 text-muted-foreground" />
				)}
				<span className="text-sm font-medium">
					<Trans>Drop an image here, or choose one</Trans>
				</span>
			</label>
			{error && (
				<p role="alert" className="text-xs text-destructive mt-1.5">
					{error}
				</p>
			)}
		</div>
	);
}

interface PickerTabProps {
	/** The icon the user has or just picked; null for an automatic one. */
	selected: EntryIcon | null;
	onPick: (icon: EntryIcon) => void;
}

function BuiltinTab({ selected, onPick }: PickerTabProps) {
	const { t } = useLingui();
	const [query, setQuery] = useState("");
	return (
		<IconChoices
			label={t`Built-in icons`}
			searchLabel={t`Search icons`}
			noMatch={t`No built-in icon matches.`}
			query={query}
			onQuery={setQuery}
			choices={searchPack(query).map((key) => ({
				key,
				label: packName(key),
				icon: { source: "builtin", key },
			}))}
			picked={selected?.source === "builtin" ? selected.key : null}
			onPick={onPick}
		/>
	);
}

/** How many of the entries using an icon its label names. */
const NAMES_SHOWN = 2;

function VaultTab({ selected, onPick }: PickerTabProps) {
	const { t } = useLingui();
	const { entries } = useVaultState();
	const all = useMemo(() => vaultIcons(entries), [entries]);
	const [query, setQuery] = useState("");
	if (all.length === 0) {
		return (
			<p className="text-sm text-muted-foreground py-2">
				<Trans>No images in this vault yet.</Trans>
			</p>
		);
	}
	const label = (names: string[]) => {
		const hidden = names.length - NAMES_SHOWN;
		const shown = names.slice(0, NAMES_SHOWN);
		return (hidden > 0 ? [...shown, t`${hidden} more`] : shown).join(", ") || t`Your image`;
	};
	const image = selected && selected.source !== "builtin" ? selected : null;
	return (
		<IconChoices
			label={t`Icons in this vault`}
			searchLabel={t`Search by entry name`}
			noMatch={t`No icon in this vault matches.`}
			query={query}
			onQuery={setQuery}
			choices={searchVaultIcons(all, query).map(({ id, icon, names }) => ({
				key: id,
				label: label(names),
				icon,
			}))}
			picked={
				all.find(({ icon }) => icon.data === image?.data && icon.type === image.type)?.id ?? null
			}
			onPick={onPick}
		/>
	);
}

interface Choice {
	key: string;
	label: string;
	icon: EntryIcon;
}

/** A search field over a grid of icons to pick one from. */
function IconChoices({
	label,
	searchLabel,
	noMatch,
	query,
	onQuery,
	choices,
	picked,
	onPick,
}: {
	label: string;
	searchLabel: string;
	noMatch: string;
	query: string;
	onQuery: (query: string) => void;
	/** What matches the query. */
	choices: Choice[];
	/** The picked one's key. */
	picked: string | null;
	onPick: (icon: EntryIcon) => void;
}) {
	const group = useRef<HTMLDivElement>(null);
	// One Tab stop, on the icon picked; the arrow keys move between them and pick, as a radio group
	// does, Up and Down by a row of the grid.
	const focusable = choices.some((c) => c.key === picked) ? picked : choices[0]?.key;
	const move = (i: number, e: KeyboardEvent) => {
		const grid = group.current;
		const columns = grid
			? getComputedStyle(grid)
					.gridTemplateColumns.split(" ")
					.filter((track) => track.endsWith("px")).length || 1
			: 1;
		const to =
			e.key === "ArrowRight"
				? i + 1
				: e.key === "ArrowLeft"
					? i - 1
					: e.key === "ArrowDown"
						? i + columns
						: e.key === "ArrowUp"
							? i - columns
							: e.key === "Home"
								? 0
								: e.key === "End"
									? choices.length - 1
									: null;
		if (to === null) return;
		e.preventDefault();
		const next = Math.max(0, Math.min(choices.length - 1, to));
		const choice = choices[next];
		if (!choice || next === i) return;
		onPick(choice.icon);
		(grid?.children[next] as HTMLElement | undefined)?.focus();
	};
	return (
		// The grid gives way first; in a short popup at a large text size, search and all scrolls.
		// Padded for the focus outlines, as the grid is.
		<div className="flex flex-col gap-2 min-h-0 overflow-y-auto -m-1 p-1">
			<TextField
				label={searchLabel}
				type="text"
				autoComplete="off"
				value={query}
				onChange={(e) => onQuery(e.currentTarget.value)}
			/>
			{/* Says how many match as the search narrows; shown only when none do. */}
			<p
				role="status"
				className={cn("text-xs text-muted-foreground", choices.length > 0 && "sr-only")}
			>
				{choices.length === 0
					? noMatch
					: query.trim()
						? plural(choices.length, { one: "# icon", other: "# icons" })
						: null}
			</p>
			{choices.length > 0 && (
				<div
					ref={group}
					role="radiogroup"
					aria-label={label}
					// Padded so a focus outline at the edge isn't cut off by the scrolling.
					className="grid grid-cols-[repeat(auto-fill,minmax(2.75rem,1fr))] gap-1 p-1 min-h-24 max-h-60 overflow-y-auto"
				>
					{choices.map(({ key, label, icon }, i) => {
						const active = picked === key;
						return (
							<Button
								key={key}
								variant="ghost"
								size="none"
								role="radio"
								data-key={key}
								aria-checked={active}
								aria-label={label}
								title={label}
								tabIndex={key === focusable ? 0 : -1}
								onClick={() => onPick(icon)}
								onKeyDown={(e) => move(i, e)}
								// A Windows contrast theme drops the ring, so the picked one gets an outline.
								className={cn(
									"w-full aspect-square flex items-center justify-center",
									active &&
										"bg-muted ring-2 ring-tint-ink forced-colors:outline-2 forced-colors:outline-offset-2 forced-colors:outline-[CanvasText]",
								)}
							>
								<EntryTile name={label} icon={icon} className={`${TILE} w-7 h-7`}>
									{null}
								</EntryTile>
							</Button>
						);
					})}
				</div>
			)}
		</div>
	);
}
