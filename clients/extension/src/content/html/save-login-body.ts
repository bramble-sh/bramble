import { t } from "../i18n";
import { html, nest } from "../template";
import type { PromptVault } from "../types";
import { vaultField } from "./card-vault";

export function saveLoginBody({
	hostname,
	username,
	password,
	primaryAction,
	primaryLabel,
	elsewhere = false,
	vault,
}: {
	hostname: string;
	username: string;
	password: string;
	primaryAction: string;
	primaryLabel: string;
	/** On a page other than the one that captured the login: no values in this document. */
	elsewhere?: boolean;
	/** Where it goes, once there is a choice. */
	vault?: PromptVault;
}) {
	const passwordRow = elsewhere
		? ""
		: html`
		<div class="tp-row">
			<label class="tp-label" for="tp-password">${t("fieldPassword")}</label>
			<div class="tp-password-wrap">
				<input class="tp-input" id="tp-password" type="password" value="${password}" autocomplete="off" readonly />
				<button class="tp-password-toggle" data-tp-action="toggle-password">${t("toggleShow")}</button>
			</div>
		</div>
	`;
	return html`
		<div class="tp-head">
			<div>
				<div class="tp-title">${t("saveNewLogin")}</div>
				<div class="tp-host">${hostname}</div>
			</div>
			<button class="tp-close" data-tp-action="dismiss" aria-label="Dismiss">×</button>
		</div>
		<div class="tp-row">
			<label class="tp-label" for="tp-username">${t("fieldUsername")}</label>
			<input class="tp-input" id="tp-username" type="text" value="${elsewhere ? "" : username}" autocomplete="off" readonly ${elsewhere ? "hidden" : ""} />
		</div>
		${nest(passwordRow)}
		${nest(vaultField(vault))}
		<div class="tp-actions">
			<button class="tp-overflow" data-tp-action="toggle-menu" aria-label="More">⋯</button>
			<button class="tp-btn tp-btn-text" data-tp-action="dismiss">${t("notNow")}</button>
			<button class="tp-btn tp-btn-primary" data-tp-action="${primaryAction}">${primaryLabel}</button>
		</div>
	`;
}
