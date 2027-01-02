import { t } from "../i18n";
import { html, nest } from "../template";
import type { PromptVault, VaultLabel } from "../types";

// A vault on the corner card: a login's own, or the menu that picks a new one's.

const lock = `<svg class="tp-vault-lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="10.5" width="16" height="10" rx="2.4"></rect><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"></path></svg>`;
const chevron = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"></path></svg>`;
const check = `<svg class="tp-vault-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"></path></svg>`;

/** The classes that give an element a vault's colour. */
export const vaultTint = ({ color }: VaultLabel): string =>
	color && /^[a-z]+$/.test(color) ? `tp-tinted tp-tint-${color}` : "tp-tinted";

/** The vault a login on the card is in, or nothing with one vault. */
export const vaultTag = (vault: VaultLabel | undefined): string =>
	vault
		? html`<span class="tp-vault-tag ${vaultTint(vault)}" data-tp-text="${vault.name}"></span>`
		: "";

/** Where a new login goes, as a button that opens the menu. */
export const vaultField = (vault: PromptVault | undefined): string =>
	vault
		? html`
		<div class="tp-row tp-vault-row">
			<div class="tp-label" id="tp-vault-label">${t("fieldVault")}</div>
			<button type="button" class="tp-vault-pick ${vaultTint(vault)}" data-tp-action="toggle-vaults" aria-expanded="false" aria-labelledby="tp-vault-label tp-vault-name">
				<span id="tp-vault-name" data-tp-text="${vault.name}"></span>${nest(chevron)}
			</button>
		</div>
	`
		: "";

/** The menu's vaults; a locked one says so. */
export const vaultMenu = (vaults: PromptVault[], picked: string): string =>
	html`${nest(
		...vaults.map(
			(v) => html`
			<button type="button" data-tp-action="pick-vault" data-tp-value="${v.id}" aria-current="${String(v.id === picked)}">
				<span class="tp-vault-dot ${vaultTint(v)}"></span>
				<span class="tp-vault-option" data-tp-text="${v.name}"></span>
				${v.locked ? nest(html`<span class="tp-vault-state" role="img" aria-label="${t("vaultLocked")}">${nest(lock)}</span>`) : ""}
				${v.id === picked ? nest(check) : ""}
			</button>
		`,
		),
	)}`;
