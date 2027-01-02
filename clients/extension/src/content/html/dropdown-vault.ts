import { html, nest } from "../template";
import type { MatchSummary, VaultLabel } from "../types";

/** One vault's rows under its name, in its colour (twin of autofill-ui.ts's vaultGroup). */
function dropdownVault({ name, color }: VaultLabel, rows: string[]): string {
	const tint = color && /^[a-z]+$/.test(color) ? ` tp-tint-${color}` : "";
	return html`
		<div class="tp-vault tp-tinted${tint}" role="group" aria-label="${name}">
			<div class="tp-vault-name" aria-hidden="true" data-tp-text="${name}"></div>
			${nest(...rows)}
		</div>
	`;
}

/** Each match drawn by `row`, grouped by vault when there is more than one open. */
export function rowsByVault(
	matches: MatchSummary[],
	vaults: VaultLabel[] | undefined,
	row: (match: MatchSummary) => string,
): string[] {
	if (!vaults) return matches.map(row);
	const groups = new Map<number | undefined, string[]>();
	for (const m of matches) groups.set(m.vault, [...(groups.get(m.vault) ?? []), row(m)]);
	return [...groups].map(([at, rows]) => {
		const vault = at === undefined ? undefined : vaults[at];
		return vault ? dropdownVault(vault, rows) : rows.join("");
	});
}
