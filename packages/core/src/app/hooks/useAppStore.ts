import { useCallback, useEffect, useRef, useState } from "react";
import { fetchTransport } from "../../adapters/http";
import { useCan, usePlatform } from "../../context/PlatformContext";
import { usePrefs } from "../../hooks/usePrefs";
import {
	APP_STORE_PLANS,
	type AppStoreDeps,
	type AppStorePlan,
	type AppStorePort,
	deliver,
	deliverUnfinished,
} from "../../sync/mailbox/app-store";

/** One StoreKit lookup of the plans per launch, shared by everything that asks; a failed one is
 * asked again next time. */
const plansOf = new WeakMap<AppStorePort, Promise<AppStorePlan[]>>();

function loadPlans(store: AppStorePort): Promise<AppStorePlan[]> {
	let found = plansOf.get(store);
	if (!found) {
		const order = (id: string) => APP_STORE_PLANS.indexOf(id as (typeof APP_STORE_PLANS)[number]);
		found = store
			.plans(APP_STORE_PLANS)
			.then((plans) => [...plans].sort((a, b) => order(a.id) - order(b.id)));
		plansOf.set(store, found);
		found.catch(() => plansOf.delete(store));
	}
	return found;
}

/**
 * The plans the App Store sells here, in the order shown: null while they're read or where the App
 * Store isn't offered, and empty until App Store Connect offers them. Everything the App Store adds
 * to the app waits for some, so a build released before then looks as it did.
 */
export function useAppStorePlans(): AppStorePlan[] | null {
	const { shell } = usePlatform();
	const offered = useCan("mailboxAppStore");
	const store = offered ? shell.appStore : undefined;
	const [plans, setPlans] = useState<AppStorePlan[] | null>(null);
	useEffect(() => {
		if (!store) return;
		let live = true;
		loadPlans(store).then(
			(found) => live && setPlans(found),
			() => live && setPlans([]),
		);
		return () => {
			live = false;
		};
	}, [store]);
	return store ? plans : null;
}

/**
 * What the App Store flow runs on, for this vault (docs/mailbox-app-store.md): StoreKit, billing
 * over the platform's transport, and the vault's account number, which a new account updates at
 * once rather than when the prefs next render. Null where the App Store isn't offered.
 */
export function useAppStoreDeps(): (() => AppStoreDeps) | null {
	const { shell, http } = usePlatform();
	const { prefs, update } = usePrefs();
	const offered = useCan("mailboxAppStore") && !!shell.appStore;
	const number = useRef(prefs.mailboxAccount);
	number.current = prefs.mailboxAccount;
	const make = useCallback((): AppStoreDeps => {
		const store = shell.appStore;
		if (!store) throw new Error("no App Store here");
		let held = number.current ?? null;
		return {
			store,
			http: http ?? fetchTransport,
			number: () => held,
			saveNumber: async (next) => {
				held = next;
				await update("mailboxAccount", next);
			},
		};
	}, [shell, http, update]);
	return offered ? make : null;
}

/**
 * Hands billing every transaction StoreKit holds unfinished, once the vault is open, and each new
 * one as it arrives: a renewal, an approval that came later, a purchase from another device. One
 * that billing has credited refreshes the mailbox's account; one that fails waits for next time.
 */
export function useAppStoreTransactions(): void {
	const make = useAppStoreDeps();
	const { loaded } = usePrefs();
	const { shell } = usePlatform();
	useEffect(() => {
		if (!make || !loaded) return;
		let live = true;
		const credited = () => {
			if (live) void shell.mailboxSyncNow?.().catch(() => {});
		};
		void deliverUnfinished(make())
			.then((any) => any && credited())
			.catch(() => {});
		const stop = make().store.onTransaction((tx) => {
			void deliver(make(), tx)
				.then((r) => r.result === "credited" && credited())
				.catch(() => {});
		});
		return () => {
			live = false;
			stop();
		};
	}, [make, loaded, shell]);
}
