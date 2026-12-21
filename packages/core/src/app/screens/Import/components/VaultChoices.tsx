import { Plural, useLingui } from "@lingui/react/macro";
import type { SourceVault } from "../../../../import/types";
import { Checkbox } from "../../../components/ui/checkbox";

/**
 * The vaults an export keeps its items in, each kept or left out. Setup makes each kept one a
 * vault of its own; an import into an open vault takes the kept ones' items into it.
 */
export function VaultChoices({
	vaults,
	offered,
	left,
	onChange,
	intoNew,
	disabled,
}: {
	vaults: SourceVault[];
	/** What the preview offers, so a vault's count leaves out what the open vault already has. */
	offered: ReadonlySet<unknown>;
	left: ReadonlySet<number>;
	onChange: (left: ReadonlySet<number>) => void;
	intoNew: boolean;
	disabled?: boolean;
}) {
	const { t } = useLingui();
	const vaultCount = vaults.length;
	return (
		<fieldset className="space-y-2" disabled={disabled}>
			<legend className="text-xs text-muted-foreground mb-2">
				{intoNew
					? t`This export has ${vaultCount} vaults. Each one you keep becomes a vault of its own.`
					: t`This export has ${vaultCount} vaults. What you keep of them goes into this vault.`}
			</legend>
			{vaults.map((vault, i) => {
				const count = vault.items.filter((e) => offered.has(e)).length;
				return (
					<Checkbox
						// The export's order and names, which can repeat across accounts.
						// biome-ignore lint/suspicious/noArrayIndexKey: the list is fixed for this file
						key={i}
						checked={!left.has(i)}
						onChange={(keep) => {
							const next = new Set(left);
							if (keep) next.delete(i);
							else next.add(i);
							onChange(next);
						}}
						className="gap-3"
					>
						<span className="text-sm">{vault.name}</span>
						<span className="text-xs text-muted-foreground">
							<Plural value={count} one="# item" other="# items" />
						</span>
					</Checkbox>
				);
			})}
		</fieldset>
	);
}
