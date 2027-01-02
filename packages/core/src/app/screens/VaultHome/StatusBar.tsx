import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { forwardRef, type ReactNode } from "react";
import { formatAgo } from "../../../util/format-date";
import type { VaultSyncSummary } from "../../../vault/sync-summary";
import { cn } from "../../components/ui/utils";
import { VaultKeyHints } from "../../components/VaultKeyHints";
import { useTwoPane } from "../../hooks/useTwoPane";

interface StatusBarProps {
	/** The items listed, after search and filters. */
	count: number;
	atRisk: number;
	/** The list is narrowed to the logins at risk. */
	showingAtRisk: boolean;
	onToggleAtRisk: () => void;
	/** The vault's sync; absent until it has been read. */
	sync?: VaultSyncSummary;
	/** Opens the sync log, from the sync line. */
	onOpenSync?: () => void;
	/** At a large text size, where the screen scrolls as one: stays at the bottom of the screen
	 * rather than at the end of the list. */
	pinned: boolean;
}

/**
 * The bar pinned under the list: how many items it lists, how many logins are at risk (a button that
 * narrows the list to them, in place of the old Overview cards), and the vault's sync. Narrowed, the
 * count says so and the button says how to go back, so it never reads as a switch to work out.
 * It keeps to one line, cutting the sync short, except at a large text size.
 */
export const StatusBar = forwardRef<HTMLElement, StatusBarProps>(function StatusBar(
	{ count, atRisk, showingAtRisk, onToggleAtRisk, sync, onOpenSync, pinned },
	ref,
) {
	const { t } = useLingui();
	const twoPane = useTwoPane();
	const riskDot = <span aria-hidden className="shrink-0 size-1.5 rounded-full bg-destructive" />;
	return (
		<footer
			ref={ref}
			className={cn(
				"shrink-0 flex text-large:flex-wrap items-center gap-x-4 gap-y-1 border-t border-border px-4 py-1.5 text-xs text-muted-foreground",
				pinned && "text-large:sticky text-large:bottom-0 text-large:z-20 text-large:bg-background",
			)}
		>
			{showingAtRisk ? (
				<span className="shrink-0 whitespace-nowrap inline-flex items-center gap-1.5 text-foreground">
					{riskDot}
					<Trans>{count} at risk</Trans>
				</span>
			) : (
				<span className="shrink-0 whitespace-nowrap">
					<Plural value={count} one="# item" other="# items" />
				</span>
			)}
			{/* One button either way, so focus stays on it when its words change. */}
			{(atRisk > 0 || showingAtRisk) && (
				<button
					type="button"
					onClick={onToggleAtRisk}
					title={showingAtRisk ? t`Show all items` : t`Show the logins at risk`}
					className={cn(
						"min-w-0 inline-flex items-center gap-1.5 rounded-md text-xs hover:underline underline-offset-2",
						showingAtRisk ? "text-tint-ink" : "text-foreground",
					)}
				>
					{showingAtRisk ? (
						<span className="truncate">
							<Trans>Show all items</Trans>
						</span>
					) : (
						<>
							{riskDot}
							<span className="truncate">
								<Trans>{atRisk} at risk</Trans>
							</span>
						</>
					)}
				</button>
			)}
			{/* Gives way before the button does: a smaller ratio takes a sliver off it, enough for an ellipsis. */}
			<span className="flex min-w-0 shrink-[99999] last:ms-auto">
				{sync === undefined ? null : sync.kind === "local" ? (
					<span className="truncate" title={t`This device only`}>
						<Trans>This device only</Trans>
					</span>
				) : (
					<SyncState
						stopped={sync.kind === "stopped"}
						at={sync.kind === "synced" ? sync.at : undefined}
						onOpen={onOpenSync}
					/>
				)}
			</span>
			{/* In two panes they are under the other one (VaultLayout). -ms-4 takes back this bar's gap,
			    which alone could push them to a line of their own. */}
			{!twoPane && <VaultKeyHints className="-ms-4" />}
		</footer>
	);
});

/** Synced or not syncing: a button to the sync log, which says what happened (#385). */
function SyncState({
	stopped,
	at,
	onOpen,
}: {
	stopped: boolean;
	at?: number;
	onOpen?: () => void;
}) {
	const { t } = useLingui();
	const label = stopped
		? t`Not syncing`
		: at !== undefined
			? t`Synced ${formatAgo(at)}`
			: t`Synced`;
	const className = cn("inline-flex min-w-0 items-center gap-1.5", stopped && "text-warning");
	const content: ReactNode = (
		<>
			{(stopped || at !== undefined) && (
				<span
					aria-hidden
					className={cn("shrink-0 size-1.5 rounded-full", stopped ? "bg-warning" : "bg-success")}
				/>
			)}
			<span className="truncate">{label}</span>
		</>
	);
	if (!onOpen) {
		return (
			<span className={className} title={label}>
				{content}
			</span>
		);
	}
	return (
		<button
			type="button"
			onClick={onOpen}
			// The whole line too, for when it is cut short.
			title={`${label}\n${t`Show the sync log`}`}
			className={cn(className, "rounded-md text-xs hover:underline underline-offset-2")}
		>
			{content}
		</button>
	);
}
