import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";
import { usePrefs } from "../../../hooks/usePrefs";
import { useVault } from "../../../hooks/useVault";
import { useVaultRegistry } from "../../../hooks/useVaultRegistry";
import { formatAgo } from "../../../util/format-date";
import { passwordGroups } from "../../../vault/password-reuse";
import { displayLabel } from "../../../vault/vault-registry";
import { BrambleGlyph } from "../../components/BrambleGlyph";
import { EntryTile } from "../../components/EntryTile";
import { FormSectionHeading } from "../../components/ui/form-section";
import { usePasswordScores } from "../../hooks/usePasswordScores";
import { useSyncSummary } from "../../hooks/useSyncSummary";
import { SYNC_LOG_SEARCH } from "../Settings/settings-search";
import { EmptyVault } from "./EmptyVault";
import { toListItem } from "./list-item";
import { isAtRisk } from "./vault-search";

/** How many recently used items the overview lists. */
const RECENT = 5;

/**
 * The right pane with nothing open, at two-pane widths: in an empty vault, the ways to fill it.
 * Otherwise the vault's name, how much is in it, how
 * many logins are at risk (a button that narrows the list to them), its sync, and what was used
 * last. Nothing opens by itself: the "first" item depends on the sort, and opening one would put
 * a login on screen unasked.
 */
export function VaultOverview() {
	const navigate = useNavigate();
	const { t } = useLingui();
	const { entries, ready } = useVault();
	const { activeId, vaults } = useVaultRegistry();
	const { prefs } = usePrefs();
	const scores = usePasswordScores(entries);
	const sync = useSyncSummary();

	const items = useMemo(() => {
		const groups = passwordGroups(entries);
		return entries.map((entry) =>
			toListItem(entry, prefs.breachCheckEnabled, {
				reuseGroup: groups.get(entry.id),
				score: scores.get(entry.id),
			}),
		);
	}, [entries, prefs.breachCheckEnabled, scores]);
	const live = items.filter((item) => !item.archived);
	// Named as in the status bar, so the two share one message ("# items").
	const count = live.length;
	const atRisk = live.filter(isAtRisk).length;
	const recent = live
		.filter((item) => item.lastUsedAt !== undefined)
		.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
		.slice(0, RECENT);

	const index = vaults.findIndex((v) => v.id === activeId);
	const vault = vaults[index];
	const open = (entryId: string) =>
		navigate({ to: "/vault/$entryId", params: { entryId }, search: true });

	// Until it has decrypted, the vault reads as empty; the overview's numbers would be as wrong.
	if (!ready) return null;
	if (entries.length === 0)
		return (
			<main className="flex-1 min-h-0 overflow-y-auto">
				<EmptyVault
					glyph
					onCreate={(type) =>
						void navigate({ to: "/vault/new/$type", params: { type }, search: true })
					}
				/>
			</main>
		);

	return (
		<main className="flex-1 min-h-0 overflow-y-auto">
			<div className="max-w-[34rem] mx-auto px-8 pt-16 pb-10">
				<BrambleGlyph className="size-14 text-tint-ink" />
				<h2 className="font-heading text-3xl mt-4">{vault ? displayLabel(vault, index) : null}</h2>
				<p className="mt-1 text-sm text-muted-foreground">
					<Plural value={count} one="# item" other="# items" />
					{sync && (
						<>
							{" · "}
							{sync.kind === "local" ? (
								<Trans>This device only</Trans>
							) : (
								<button
									type="button"
									onClick={() => void navigate({ to: "/settings", search: SYNC_LOG_SEARCH })}
									title={t`Show the sync log`}
									className="rounded-md text-sm font-normal hover:underline underline-offset-2"
								>
									{sync.kind === "stopped" ? (
										<Trans>Not syncing</Trans>
									) : sync.at !== undefined ? (
										<Trans>Synced {formatAgo(sync.at)}</Trans>
									) : (
										<Trans>Synced</Trans>
									)}
								</button>
							)}
						</>
					)}
				</p>
				{atRisk > 0 && (
					<button
						type="button"
						onClick={() =>
							void navigate({ to: "/vault", search: (prev) => ({ ...prev, health: "atRisk" }) })
						}
						className="mt-5 inline-flex items-center gap-2 rounded-xl bg-destructive/10 px-3.5 py-2 text-sm font-medium text-destructive hover:bg-destructive/15"
					>
						<span aria-hidden className="size-1.5 rounded-full bg-destructive" />
						<Trans>{atRisk} at risk</Trans>
					</button>
				)}
				{recent.length > 0 && (
					<div className="mt-8">
						<FormSectionHeading title={<Trans>Recently used</Trans>} />
						<ul className="-mx-2">
							{recent.map(({ icon: Icon, ...item }) => (
								<li key={item.id}>
									<button
										type="button"
										onClick={() => void open(item.id)}
										className="w-full flex items-center gap-3 rounded-lg px-2 py-2 text-start hover:bg-muted"
									>
										<EntryTile
											name={item.name}
											site={item.site}
											icon={item.savedIcon}
											className="icon-sized flex items-center justify-center w-7 h-7 rounded-full shrink-0 text-[0.66rem] font-semibold"
										>
											{item.initials ?? <Icon className="w-3.5 h-3.5" />}
										</EntryTile>
										<span className="min-w-0 flex-1">
											<span className="block text-sm font-semibold truncate">{item.name}</span>
											<span className="block text-xs text-muted-foreground truncate">
												{item.secondary}
											</span>
										</span>
										<span className="shrink-0 text-xs text-muted-foreground">
											{formatAgo(item.lastUsedAt ?? 0, Date.now(), "narrow")}
										</span>
									</button>
								</li>
							))}
						</ul>
					</div>
				)}
			</div>
		</main>
	);
}
