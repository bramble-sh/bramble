import { useLingui } from "@lingui/react/macro";
import { useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";
import { useCan, usePlatform } from "../../../../context/PlatformContext";
import type { SyncPage } from "../settings-search";

/** The Sync tab's pages this platform has: Devices everywhere, the rest where their part exists. */
export function useSyncPages(): Set<SyncPage> {
	const { shell, desktopLink, pairing } = usePlatform();
	const mailbox = useCan("mailboxSync") && !!shell.mailboxSyncNow;
	const pages = new Set<SyncPage>(["devices"]);
	if (mailbox) pages.add("mailbox");
	if (desktopLink) pages.add("desktop");
	if (pairing) pages.add("browsers");
	return pages;
}

/** Each page's name: its row in the list, and the header's title while it is open. */
export function useSyncPageTitles(): Record<SyncPage, string> {
	const { t } = useLingui();
	return {
		devices: t`Devices`,
		mailbox: t`Mailbox`,
		desktop: t`Desktop app`,
		browsers: t`Browsers`,
	};
}

/** Open a page of the Sync tab, as a step of its own: back returns to the list. */
export function useOpenSyncPage(): (page: SyncPage) => void {
	const navigate = useNavigate();
	return useCallback(
		(page: SyncPage) => void navigate({ to: "/settings", search: { tab: "sync", page } }),
		[navigate],
	);
}
