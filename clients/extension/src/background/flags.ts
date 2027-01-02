/// <reference types="chrome" />

import { DEV_FLAGS_KEY, hydrateOverrides } from "@core/dev-flags";
import { api } from "../platform-api";
import { extensionStorage } from "../storage";

// The flags panel sets its overrides from a page; they reach the background here.

export const flagsHydration: Promise<void> = extensionStorage
	.getMeta(DEV_FLAGS_KEY)
	.then(hydrateOverrides)
	.catch(() => {});

api.storage.onChanged.addListener((changes, area) => {
	const change = area === "local" ? changes[DEV_FLAGS_KEY] : undefined;
	if (change) hydrateOverrides(change.newValue ?? {});
});
