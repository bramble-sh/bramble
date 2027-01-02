import { t } from "../i18n";
import { html, nest } from "../template";
import type { PromptLogin } from "../types";
import { vaultTag } from "./card-vault";

export function updateLoginBody({
	title,
	hostname,
	primaryAction,
	primaryLabel,
	candidates,
	newUsername,
}: {
	title: string;
	hostname: string;
	primaryAction: string;
	primaryLabel: string;
	candidates: PromptLogin[];
	newUsername?: string;
}) {
	let candidatesBody = html`
		<div class="tp-row">
			<div class="tp-label">${t("fieldAccount")}</div>
			<div><span data-tp-text="${candidates[0]?.name ?? ""}"></span>${candidates[0]?.username ? nest(html` <span class="tp-dim" data-tp-text="(${candidates[0].username})"></span>`) : ""}</div>
			${nest(vaultTag(candidates[0]?.vault))}
			<input type="hidden" name="tp-update-target" value="${candidates[0]?.id ?? ""}" />
		</div>
	`;

	// Several logins: none is chosen for the user. A password-change page has no username to
	// tell them apart, and the wrong pick overwrites another account's password.
	if (candidates.length > 1) {
		candidatesBody = html`
			<div class="tp-candidates">
				${nest(
					...candidates.map(
						(c) => html`
						<label class="tp-candidate">
							<input type="radio" name="tp-update-target" value="${c.id}" />
							<div>
								<span class="tp-cand-name" data-tp-text="${c.name}"></span>
								<span class="tp-cand-user" data-tp-text="${c.username}"></span>
								${nest(vaultTag(c.vault))}
							</div>
						</label>
					`,
					),
				)}
			</div>
		`;
	}

	// Shown only when the update would change a username.
	const usernameRow =
		newUsername && candidates.some((c) => c.username !== newUsername)
			? html`
				<div class="tp-row">
					<div class="tp-label">${t("fieldUsername")}</div>
					<div data-tp-text="${newUsername}"></div>
				</div>
			`
			: "";

	// candidatesBody is nested html: a bare string would be escaped (rendering the markup as
	// text), so it goes through nest(), the only way markup joins verbatim.
	return html`
		<div class="tp-head">
			<div>
				<div class="tp-title">${title}</div>
				<div class="tp-host">${hostname}</div>
			</div>
			<button class="tp-close" data-tp-action="dismiss" aria-label="Dismiss">×</button>
		</div>
		${nest(candidatesBody)}
		${nest(usernameRow)}
		<div class="tp-actions">
			<button class="tp-overflow" data-tp-action="toggle-menu" aria-label="More">⋯</button>
			<button class="tp-btn" data-tp-action="save-new" title="${t("saveAsNewHint")}">${t("saveAsNew")}</button>
			<button class="tp-btn tp-btn-primary" data-tp-action="${primaryAction}" ${candidates.length > 1 ? "disabled" : ""}>${primaryLabel}</button>
		</div>
	`;
}
