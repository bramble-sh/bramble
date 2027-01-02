import { t } from "../i18n";
import { html, nest } from "../template";
import type { PromptLogin, PromptVault, VaultLabel } from "../types";
import { vaultField, vaultTag } from "./card-vault";

// The dropdown's New login plus (lucide plus): an action, not an account, so no initials.
const plus = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"></path><path d="M5 12h14"></path></svg>`;

// Right chevron (lucide chevron-right): each row is click-to-act, so it cues "pick me".
const chevron = `<svg class="tp-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>`;

/** Two initials for the avatar: first letters of the first two words, else the first two
 *  characters. Splits on spaces and the usual username separators, and skips a word's leading
 *  punctuation as the dropdown does: "Example (work)" reads EW, not E(. */
function initialsOf(label: string): string {
	const parts = label
		.trim()
		.split(/[\s._@+-]+/)
		.map((part) => part.replace(/^\p{P}+/u, ""))
		.filter(Boolean);
	const two =
		parts.length >= 2
			? (parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")
			: (parts[0] ?? label).slice(0, 2);
	return two.toUpperCase() || "?";
}

/** One account row. The whole row is a button: clicking it picks that account and acts
 *  immediately (sign in / attach), so there are no separate confirm buttons. `value` is the
 *  credentialId (get) or the login id / "new" (create); the content script reads it as `choice`. */
function choiceRow(value: string, primary: string, sub?: string, vault?: VaultLabel) {
	return html`<button type="button" class="tp-choice" data-tp-action="passkey-pick" data-tp-value="${value}">
		${value === "new" ? nest(`<span class="tp-avatar">${plus}</span>`) : nest(html`<span class="tp-avatar" data-tp-text="${initialsOf(primary)}"></span>`)}
		<span class="tp-choice-text">
			<span class="tp-choice-primary" data-tp-text="${primary}"></span>
			${sub ? nest(html`<span class="tp-choice-sub" data-tp-text="${sub}"></span>`) : ""}
			${nest(vaultTag(vault))}
		</span>
		${nest(chevron)}
	</button>`;
}

/** The passkey provider corner card: pick which account to sign in with / attach a new
 * passkey to (each row acts on click), or confirm a single save. Every stored passkey is
 * shown with an avatar + its account name so the user knows exactly who they're acting as. */
export function savePasskeyBody({
	rpId,
	rpName,
	userName,
	intent,
	existingLoginName,
	existingLoginVault,
	candidates,
	passkeyChoices,
	vault,
	primaryLabel,
	locked,
	requester,
	pageOrigin,
}: {
	rpId: string;
	rpName?: string;
	userName?: string;
	intent: "create" | "get";
	existingLoginName?: string;
	existingLoginVault?: VaultLabel;
	candidates?: PromptLogin[];
	passkeyChoices?: { credentialId: string; label: string; vault?: VaultLabel }[];
	/** Where a new login goes, once there is a choice. */
	vault?: PromptVault;
	primaryLabel: string;
	locked?: boolean;
	/** Origin of the page that made the request, and of the page this card is shown on. */
	requester?: string;
	pageOrigin?: string;
}) {
	// Avoid "x (x)" when the RP's display name equals its id.
	const site = rpName && rpName !== rpId ? `${rpName} (${rpId})` : rpId;
	const isCreatePicker = intent === "create" && !!candidates && candidates.length > 0;
	const isGetList = intent === "get" && !!passkeyChoices && passkeyChoices.length > 0;
	const hasList = isGetList || isCreatePicker;
	const title = isGetList
		? passkeyChoices.length > 1
			? t("passkeySignInWhich")
			: t("passkeyUseTitle")
		: isCreatePicker
			? t("passkeyAddToTitle")
			: intent === "get"
				? t("passkeyUseTitle")
				: existingLoginName
					? t("passkeyAddTitle")
					: t("passkeySaveTitle");

	// Nested html escapes interpolated values; only markup wrapped by nest() joins verbatim.
	let middle: string[] = [];
	if (locked) {
		// Locked: the vault can't be read yet, so say what unlocking is for before the popup.
		const note = intent === "get" ? t("passkeyUnlockUseNote") : t("passkeyUnlockSaveNote");
		middle = [html`<div class="tp-note">${note}</div>`];
	} else if (isGetList) {
		middle = [
			html`<div class="tp-choices">${nest(...passkeyChoices.map((c) => choiceRow(c.credentialId, c.label, undefined, c.vault)))}</div>`,
		];
	} else if (isCreatePicker) {
		const rows = (candidates ?? []).map((c) =>
			choiceRow(c.id, c.name, c.username || undefined, c.vault),
		);
		rows.push(choiceRow("new", t("passkeyCreateNewLogin")));
		middle = [html`<div class="tp-choices">${nest(...rows)}</div>`];
	} else {
		const rows: string[] = [];
		if (existingLoginName) {
			rows.push(
				html`<div class="tp-row"><div class="tp-label">${t("passkeyAddsTo")}</div><div data-tp-text="${existingLoginName}"></div>${nest(vaultTag(existingLoginVault))}</div>`,
			);
		}
		if (userName) {
			rows.push(
				html`<div class="tp-row"><div class="tp-label">${t("fieldAccount")}</div><div>${userName}</div></div>`,
			);
		}
		middle = rows;
	}

	// The card shows on the focused page; a request from any other page (an iframe) says where.
	const requesterRow =
		requester && requester !== pageOrigin
			? [
					html`<div class="tp-row"><div class="tp-label">${t("passkeyRequestedBy")}</div><div>${requester}</div></div>`,
				]
			: [];

	// A pickable list acts on row click, so it needs no confirm buttons (dismiss via the ×).
	// A single confirm (locked prompt, or a save with no ambiguity) keeps the button row.
	const actions = hasList
		? []
		: [
				html`<div class="tp-actions">
			<button class="tp-btn tp-btn-text" data-tp-action="passkey-dismiss">${t("notNow")}</button>
			<button class="tp-btn tp-btn-primary" data-tp-action="passkey-approve">${primaryLabel}</button>
		</div>`,
			];

	return html`
		<div class="tp-head">
			<div class="tp-head-main">
				<div class="tp-icon"><span class="tp-glyph"></span></div>
				<div>
					<div class="tp-title">${title}</div>
					<div class="tp-host">${site}</div>
				</div>
			</div>
			<button class="tp-close" data-tp-action="passkey-dismiss" aria-label="Dismiss">×</button>
		</div>
		${nest(...requesterRow)}
		${nest(...middle)}
		${nest(vaultField(vault))}
		${nest(...actions)}
	`;
}
