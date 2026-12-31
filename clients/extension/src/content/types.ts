// Shared content-script types. These mirror `@core/adapters/autofill` but are
// duplicated here to keep the content script a flat bundle with no cross-package
// runtime imports.

import type { SiteIconVars } from "@core/entry-icons/builtin";
import type { IdentityFillValues } from "@core/identity/fill-values";
import type { AutofillDensity } from "@core/util/autofill-density";
import type { AutofillTrigger } from "@core/util/autofill-trigger";

/** A vault's name and colour over its rows. */
export interface VaultLabel {
	name: string;
	color?: string;
}

export interface MatchSummary {
	id: string;
	name: string;
	// Username for a login, masked "•••• 1234" for a card.
	secondary: string;
	autofillEnabled?: boolean;
	autoSubmit?: boolean;
	// The built-in icon, for the iframe menu only (docs/entry-icons.md).
	icon?: SiteIconVars;
	// With more than one vault open, the row's vault: a place in the result's `vaults`.
	vault?: number;
	// In `otps`, a login with no TOTP key: listed, with nothing to fill.
	noCode?: true;
}

export interface CustomFieldData {
	key: string;
	value: string;
}

export interface QueryResult {
	// Logins matching this page's hostname.
	logins: MatchSummary[];
	// Every stored card (offered on any payment form).
	cards: MatchSummary[];
	// The card last filled in this tab, shown first and marked so the other frames of a
	// hosted-fields checkout default to it. Absent from an older background.
	carriedCardId?: string;
	// The login last filled on this site, shown first and marked. Always an id `logins` already
	// carries; absent from an older background or when there is no carry.
	carriedLoginId?: string;
	// The login the fill shortcut last filled in this tab, for a sign-in's next step. Always an id
	// this response already carries; absent from an older background.
	shortcutLoginId?: string;
	// Hostname-matched logins, for a one-time-code field: the ones with a TOTP key first, the rest
	// marked `noCode`.
	otps: MatchSummary[];
	// Every identity, the one last used on this site first, when the page asked and the vault is
	// unlocked. Absent otherwise and from an older background.
	identities?: MatchSummary[];
	// The identity last filled on this site, when it is one of `identities`.
	carriedIdentityId?: string;
	// The open vaults, in the order their rows come, when there is more than one. Absent from an
	// older background.
	vaults?: VaultLabel[];
	locked: boolean;
	// A locked browser can offer Quick Access. Never carries desktop matches.
	desktopPick?: boolean;
	// The user turned page autofill off: show nothing and stop querying.
	disabled?: boolean;
	// A password shaped by the user's generator settings, for a signup form's suggestion.
	// Absent when the page has no login field, or when an older background didn't send one.
	generated?: string;
	// An alias provider is configured for the active vault, so the alias row may be offered.
	// Absent when there is none, when the vault is locked, or from an older background.
	aliasReady?: boolean;
	// The asking frame is the same site as its tab's top page, so the top page may host its login
	// picker. Absent from an older background, which reads as no.
	sameSiteAsTop?: boolean;
	// This tab holds a launch grant this frame could spend. Absent from an older background.
	launch?: boolean;
	// What a click into a login field should do. Absent from an older background, where the
	// content script falls back to the quiet default.
	trigger?: AutofillTrigger;
	// The in-page list's row layout. Absent from an older background, where the content script
	// falls back to the comfortable rows.
	density?: AutofillDensity;
	// Show the one-time "what is this mark?" hint. Absent once it has been seen.
	hint?: boolean;
}

/** Fill instruction from the background, discriminated by `kind`. `isAuto` echoes whether the fill was user-initiated. */
export type FillPayload =
	| {
			kind: "login";
			username: string;
			password: string;
			// Live one-time code, present when the login has a TOTP key.
			totp?: string;
			customFields?: CustomFieldData[];
			autoSubmit?: boolean;
			isAuto?: boolean;
			// Fill only the page's one-time-code field (the 2FA step), not the
			// username/password.
			otpOnly?: boolean;
	  }
	| {
			kind: "card";
			cardholderName: string;
			number: string;
			expMonth: string;
			expYear: string;
			cvv: string;
			customFields?: CustomFieldData[];
			isAuto?: boolean;
	  }
	| {
			kind: "identity";
			// Only the details the section asked for.
			values: IdentityFillValues;
			customFields?: undefined;
	  };

export type AutofillQueryResponse = { ok: true; data: QueryResult } | { ok: false; error: string };

/** Reply to ALIAS_CREATE. `error` carries the provider's own words when it gave any, which the
 * row renders as plain text; it is the only thing that says whether to fix a key, a plan or an
 * allowance. */
export type AliasCreateResponse =
	| { ok: true; data: { address: string } }
	| { ok: false; error: string };

export type AutofillSelectResponse =
	| {
			ok: true;
			data: {
				payload: FillPayload;
				isAuto: boolean;
				otpOnly: boolean;
				sessionGeneration: number;
				// An identity pick's leave to ask again for fields that appear after it.
				pickToken?: string;
			};
	  }
	| { ok: false; error: string };

export type AutofillSubmitRevalidationResponse =
	| { ok: true; data: { sessionGeneration: number } }
	| { ok: false; error: string };

// Type-only, so it is erased from the build and the content script stays a flat bundle.
export type { CornerPromptPayload, PromptLogin, PromptVault } from "@core/adapters/autofill";
