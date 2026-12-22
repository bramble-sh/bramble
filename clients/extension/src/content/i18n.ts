import { api } from "./content-api";

// Localized UI string from the extension's _locales catalog. Keys off the browser
// locale (the same one LocaleGate resolves for the app) and auto-falls back to the
// `en` default_locale when a locale lacks the key. getMessage is synchronous and
// available to content scripts without a permission, so this stays flat (no chunk).
export function t(key: string, substitutions?: string | string[]): string {
	return api.i18n.getMessage(key, substitutions);
}

/** Which way the UI's language runs ("rtl" in Arabic, Persian, Hebrew), for a card's `dir`. */
export function uiDir(): "rtl" | "ltr" {
	return t("@@bidi_dir") === "rtl" ? "rtl" : "ltr";
}
