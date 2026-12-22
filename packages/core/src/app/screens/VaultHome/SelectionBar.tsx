import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { X } from "lucide-react";
import { useState } from "react";
import { usePlatform } from "../../../context/PlatformContext";
import type { Entry, LoginRisk } from "../../../hooks/useVault";
import { useVaultRegistry } from "../../../hooks/useVaultRegistry";
import { availableBulkActions, type BulkAction, isBulkActionEnabled } from "../../bulk-actions";
import { Button } from "../../components/ui/button";
import { DropdownMenu, DropdownMenuItem } from "../../components/ui/dropdown-menu";

interface SelectionBarProps {
	/** The whole selection, including entries the filter is hiding. */
	selectedEntries: Entry[];
	/** How many of those the current filter hides; 0 when the selection is all on screen. */
	hiddenCount: number;
	allVisibleSelected: boolean;
	onSelectAll: () => void;
	/** Empties the selection but stays in selection mode; only `onExit` leaves it. */
	onDeselectAll: () => void;
	/** Leave selection mode and drop the selection. */
	onExit: () => void;
	/** An action finished: the selection is spent, but selection mode stays on. */
	onActionDone: () => void;
	/** A login's warnings now, accepted ones included, from the list's rows. */
	risksOf: (id: string) => readonly LoginRisk[];
}

/** Bulk-action toolbar; replaces the list header while selection mode is on. */
export function SelectionBar({
	selectedEntries,
	hiddenCount,
	allVisibleSelected,
	onSelectAll,
	onDeselectAll,
	onExit,
	onActionDone,
	risksOf,
}: SelectionBarProps) {
	const { t } = useLingui();
	const platform = usePlatform();
	const [running, setRunning] = useState<BulkAction | null>(null);

	const count = selectedEntries.length;
	const { vaults } = useVaultRegistry();
	const context = { vaultCount: vaults.length, risksOf };
	const actions = availableBulkActions(platform, context);
	const ids = selectedEntries.map((e) => e.id);
	// Rendered only while picked, so a dialog's own state resets between runs and an
	// action that isn't in use costs nothing.
	const Dialog = running?.Dialog;

	return (
		<div
			// Wraps rather than overflows: on a narrow phone the count plus three controls
			// don't fit on one line, and the translated labels are wider still
			// ("Désélectionner tout"). It takes the control line's place, at its height, so entering
			// selection mode doesn't shift the list.
			className="shrink-0 min-h-9 flex flex-wrap items-center gap-x-3 gap-y-1"
		>
			<div className="min-w-0">
				<p className="text-sm font-semibold whitespace-nowrap">
					<Plural value={count} one="# selected" other="# selected" />
				</p>
				{/* Bulk actions run on the whole selection, so an off-screen part of it
					can never go unmentioned. */}
				{hiddenCount > 0 && (
					<p className="text-[0.6875rem] text-muted-foreground truncate">
						<Plural
							value={hiddenCount}
							one="# hidden by the current filter"
							other="# hidden by the current filter"
						/>
					</p>
				)}
			</div>

			<div className="ms-auto flex items-center gap-2 shrink-0">
				<Button variant="text" size="sm" onClick={allVisibleSelected ? onDeselectAll : onSelectAll}>
					{allVisibleSelected ? <Trans>Deselect all</Trans> : <Trans>Select all</Trans>}
				</Button>
				{/* One menu over the bulk-action registry: a new action is a descriptor in
					app/bulk-actions, not another button competing for the toolbar. */}
				<DropdownMenu label={<Trans>Actions</Trans>} disabled={count === 0}>
					{actions.map((action) => {
						const Icon = action.icon;
						return (
							<DropdownMenuItem
								key={action.id}
								icon={
									<Icon
										className={`w-3 h-3 ${action.destructive ? "text-destructive" : "text-muted-foreground"}`}
									/>
								}
								destructive={action.destructive}
								disabled={!isBulkActionEnabled(action, selectedEntries, context)}
								onSelect={() => setRunning(action)}
							>
								{action.label}
							</DropdownMenuItem>
						);
					})}
				</DropdownMenu>
				{/* The only way out of selection mode, so it gets a full touch target on a
					coarse pointer (32px is under both the iOS and Android minimums). */}
				<Button
					variant="ghost"
					size="icon"
					onClick={onExit}
					aria-label={t`Done selecting`}
					className="p-1.5 pointer-coarse:p-3"
				>
					<X className="w-4 h-4" />
				</Button>
			</div>

			{Dialog && (
				<Dialog
					open
					onClose={() => setRunning(null)}
					onDone={() => {
						setRunning(null);
						onActionDone();
					}}
					ids={ids}
					entries={selectedEntries}
					hiddenCount={hiddenCount}
					context={context}
				/>
			)}
		</div>
	);
}
