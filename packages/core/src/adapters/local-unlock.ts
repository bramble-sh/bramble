/** Device-local, never part of a vault, export or sync message. */
export interface LocalOptions {
	anchor: string;
	browsers: string[];
	editors?: string[];
	untilQuit: boolean;
}

export interface LocalStatus {
	platform: "linux" | "windows" | "macos";
	biometry: "windowsHello" | "touchId" | "appleWatch" | "touchIdOrWatch" | null;
	quick: boolean;
	ids: string[];
	options: LocalOptions;
	browsers: { vaultId: string; publicKey: string; label: string; pairedAt: number }[];
}

export interface LocalRequest {
	token: string;
	ids: string[];
	edit: boolean;
	confirm: boolean;
	browser: string;
	/** Null for a request to unlock without choosing or filling a login. */
	host: string | null;
}

export interface LocalUnlock {
	onRequest(callback: (request: LocalRequest | null) => void): () => void;
	continueFill(token: string): Promise<void>;
	status(): Promise<LocalStatus>;
	enroll(
		credentials: { id: string; password: string }[],
		password: string,
		previous: string,
		options: LocalOptions,
		quick: boolean,
	): Promise<void>;
	/** A native prompt is only started by an explicit action in the desktop window. */
	open(
		password: string,
		activeId: string | null,
		unlockRequest?: string,
		quick?: boolean,
	): Promise<string[]>;
	cancel(): Promise<void>;
	reset(): Promise<void>;
}
