import { useCallback, useEffect, useRef, useState } from "react";
import type { StorageAdapter } from "../adapters/storage";

/**
 * Something the vault has to tell its owner, kept in the device's settings until dismissed and not
 * in this window: the window that learned it may not be the one the user unlocks in.
 */
export function useVaultNotice<T>(
	storage: Pick<StorageAdapter, "getMeta" | "setMeta" | "removeMeta" | "subscribeMeta">,
	key: string | null,
): { notice: T | null; show(value: T): void; dismiss(): void } {
	const [notice, setNotice] = useState<T | null>(null);
	// Bumped by this window's own change, so a read that started before it can't undo it.
	const changes = useRef(0);
	useEffect(() => {
		setNotice(null);
		if (!key) return;
		let live = true;
		const read = () => {
			const change = changes.current;
			void storage
				.getMeta<T>(key)
				.then((value) => {
					if (live && change === changes.current) setNotice(value ?? null);
				})
				.catch(() => {});
		};
		read();
		const off = storage.subscribeMeta?.(key, read);
		return () => {
			live = false;
			off?.();
		};
	}, [storage, key]);
	const show = useCallback(
		(value: T) => {
			changes.current++;
			setNotice(value);
			if (key) void storage.setMeta(key, value).catch(() => {});
		},
		[storage, key],
	);
	const dismiss = useCallback(() => {
		changes.current++;
		setNotice(null);
		if (key) void storage.removeMeta(key).catch(() => {});
	}, [storage, key]);
	return { notice, show, dismiss };
}
