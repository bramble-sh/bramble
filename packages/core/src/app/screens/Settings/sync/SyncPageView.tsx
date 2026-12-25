import { useEffect, useState } from "react";
import { usePlatform } from "../../../../context/PlatformContext";
import { useVaultRegistry } from "../../../../hooks/useVaultRegistry";
import { BrowserPairingSection } from "../components/BrowserPairingSection";
import { DesktopLinkSection } from "../components/DesktopLinkSection";
import { MailboxSection } from "../components/MailboxSection";
import { SyncConnectSection } from "../components/SyncConnectSection";
import type { SyncPage } from "../settings-search";

/** One of the Sync tab's pages, where its part is set up and looked after. `showLog` opens the
 * Devices page's Advanced, where the sync log is. */
export function SyncPageView({ page, showLog }: { page: SyncPage; showLog?: boolean }) {
	switch (page) {
		case "devices":
			return <SyncConnectSection showLog={showLog} />;
		case "mailbox":
			return <MailboxPage />;
		case "desktop":
			return <DesktopLinkSection />;
		case "browsers":
			return <BrowserPairingSection />;
	}
}

/** The mailbox is set up for a sync group, so it waits until this vault is in one. */
function MailboxPage() {
	const inGroup = useInSyncGroup();
	// Not until the group has been read, or it would show disabled for a moment.
	if (inGroup === undefined) return null;
	return <MailboxSection connected={inGroup} />;
}

/** Whether this vault is in a sync group (paired, or waiting for its first device); undefined
 * until read. */
function useInSyncGroup(): boolean | undefined {
	const { storage } = usePlatform();
	const { syncKey } = useVaultRegistry();
	const [inGroup, setInGroup] = useState<boolean>();
	useEffect(() => {
		const key = syncKey("sync.group");
		let live = true;
		const read = () =>
			void storage
				.getMeta(key)
				.then((group) => live && setInGroup(group != null))
				.catch(() => live && setInGroup(false));
		read();
		const off = storage.subscribeMeta?.(key, read);
		return () => {
			live = false;
			off?.();
		};
	}, [storage, syncKey]);
	return inGroup;
}
