import { useNavigate, useSearch } from "@tanstack/react-router";
import { useCallback } from "react";
import { z } from "../../../zod";

const SETTINGS_TABS = ["general", "security", "backups", "aliases", "sync", "about"] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

/** The Sync tab's pages: the tab itself lists them, one row each. */
export const SYNC_PAGES = ["devices", "mailbox", "desktop", "browsers"] as const;
export type SyncPage = (typeof SYNC_PAGES)[number];

const SETTINGS_HIGHLIGHTS = [
	"master-password",
	"recovery-code",
	"rotate-secret",
	"sync-log",
] as const;
export type SettingsHighlight = (typeof SETTINGS_HIGHLIGHTS)[number];

/** The Devices page with Advanced open, where the sync log is: one click from a sync line (#385). */
export const SYNC_LOG_SEARCH = { tab: "sync", page: "devices", highlight: "sync-log" } as const;

/** Security with the Rotate secret form open, after a device was removed. */
export const ROTATE_SECRET_SEARCH = { tab: "security", highlight: "rotate-secret" } as const;

// The active tab lives in the route's search params so it survives navigating away
// and closing/reopening the popup (the app stashes location.href, search included).
// An unknown or absent tab falls back to General.
export const settingsSearchSchema = z.object({
	tab: z.enum(SETTINGS_TABS).default("general").catch("general"),
	// A row to draw the eye to, e.g. the master password after a recovery-code unlock.
	highlight: z.enum(SETTINGS_HIGHLIGHTS).optional().catch(undefined),
	// One of the Sync tab's pages, open in place of its list.
	page: z.enum(SYNC_PAGES).optional().catch(undefined),
});

/** The highlighted Settings row, and a setter that swaps it without stacking history. */
export function useSettingsHighlight() {
	const { highlight } = useSearch({ from: "/_app/settings" });
	const navigate = useNavigate();
	const setHighlight = useCallback(
		(next: SettingsHighlight | undefined) =>
			navigate({
				to: "/settings",
				search: (prev) => ({ ...prev, highlight: next }),
				replace: true,
			}),
		[navigate],
	);
	return [highlight, setHighlight] as const;
}
