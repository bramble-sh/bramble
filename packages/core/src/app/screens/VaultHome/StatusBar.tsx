import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { forwardRef } from "react";
import { formatAgo } from "../../../util/format-date";
import type { VaultSyncSummary } from "../../../vault/sync-summary";
import { cn } from "../../components/ui/utils";

interface StatusBarProps {
	/** The items listed, after search and filters. */
	count: number;
	atRisk: number;
	/** The list is narrowed to the logins at risk. */
	showingAtRisk: boolean;
	onToggleAtRisk: () => void;
	/** The vault's sync; absent until it has been read. */
	sync?: VaultSyncSummary;
	/** At a large text size, where the screen scrolls as one: stays at the bottom of the screen
	 * rather than at the end of the list. */
	pinned: boolean;
}

/**
 * The bar pinned under the list: how many items it lists, how many logins are at risk (a button that
 * narrows the list to them, in place of the old Overview cards), and the vault's sync. Narrowed, the
 * count says so and the button says how to go back, so it never reads as a switch to work out.
 */
export const StatusBar = forwardRef<HTMLElement, StatusBarProps>(function StatusBar(
	{ count, atRisk, showingAtRisk, onToggleAtRisk, sync, pinned },
	ref,
) {
	const { t } = useLingui();
	const riskDot = <span aria-hidden className="size-1.5 rounded-full bg-destructive" />;
	return (
		<footer
			ref={ref}
			className={cn(
				"shrink-0 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border px-4 py-1.5 text-xs text-muted-foreground",
				pinned && "text-large:sticky text-large:bottom-0 text-large:z-20 text-large:bg-background",
			)}
		>
			{showingAtRisk ? (
				<span className="inline-flex items-center gap-1.5 text-foreground">
					{riskDot}
					<Trans>{count} at risk</Trans>
				</span>
			) : (
				<span>
					<Plural value={count} one="# item" other="# items" />
				</span>
			)}
			{/* One button either way, so focus stays on it when its words change. */}
			{(atRisk > 0 || showingAtRisk) && (
				<button
					type="button"
					onClick={onToggleAtRisk}
					title={showingAtRisk ? undefined : t`Show the logins at risk`}
					className={cn(
						"inline-flex items-center gap-1.5 rounded-md text-xs hover:underline underline-offset-2",
						showingAtRisk ? "text-tint-ink" : "text-foreground",
					)}
				>
					{showingAtRisk ? (
						<Trans>Show all items</Trans>
					) : (
						<>
							{riskDot}
							<Trans>{atRisk} at risk</Trans>
						</>
					)}
				</button>
			)}
			<span className="ml-auto">
				{sync === undefined ? null : sync.kind === "local" ? (
					<Trans>This device only</Trans>
				) : sync.kind === "stopped" ? (
					<span className="inline-flex items-center gap-1.5 text-warning">
						<span aria-hidden className="size-1.5 rounded-full bg-warning" />
						<Trans>Not syncing</Trans>
					</span>
				) : sync.at !== undefined ? (
					<span className="inline-flex items-center gap-1.5">
						<span aria-hidden className="size-1.5 rounded-full bg-success" />
						<Trans>Synced {formatAgo(sync.at)}</Trans>
					</span>
				) : (
					<Trans>Synced</Trans>
				)}
			</span>
		</footer>
	);
});
