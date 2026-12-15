import { registerPlugin } from "@capacitor/core";
import type {
	AppStorePlan,
	AppStorePort,
	AppStoreSubscription,
	AppStoreTransaction,
} from "@core/sync/mailbox/app-store";

// The hosted mailbox's App Store subscription (ios/App/App/MailboxStore.swift,
// docs/mailbox-app-store.md): StoreKit's plans, purchase, current subscription and transactions,
// as core's AppStorePort. iOS only.

interface MailboxStorePlugin {
	products(options: { ids: readonly string[] }): Promise<{ products: AppStorePlan[] }>;
	purchase(options: {
		productId: string;
		token: string;
	}): Promise<{ status: "purchased" | "pending" | "cancelled"; jws?: string; id?: string }>;
	current(options: { ids: readonly string[] }): Promise<{
		subscription?: AppStoreTransaction & {
			expires: number | null;
			renews: boolean;
			retrying: boolean;
		};
	}>;
	unfinished(): Promise<{ transactions: AppStoreTransaction[] }>;
	finish(options: { id: string }): Promise<void>;
	sync(): Promise<void>;
	manage(): Promise<void>;
	addListener(
		event: "transaction",
		listener: (tx: AppStoreTransaction) => void,
	): Promise<{ remove(): Promise<void> }>;
}

const Native = registerPlugin<MailboxStorePlugin>("MailboxStore");

export const mailboxStore: AppStorePort = {
	async plans(ids) {
		return (await Native.products({ ids })).products;
	},
	async purchase(productId, token) {
		const result = await Native.purchase({ productId, token });
		if (result.status === "purchased" && result.jws && result.id)
			return { status: "purchased", transaction: { id: result.id, jws: result.jws } };
		return { status: result.status === "pending" ? "pending" : "cancelled" };
	},
	async current(ids): Promise<AppStoreSubscription | null> {
		return (await Native.current({ ids })).subscription ?? null;
	},
	async unfinished() {
		return (await Native.unfinished()).transactions;
	},
	onTransaction(listener) {
		const handle = Native.addListener("transaction", listener);
		return () => void handle.then((h) => h.remove());
	},
	finish: (id) => Native.finish({ id }),
	sync: () => Native.sync(),
	manage: () => Native.manage(),
};
