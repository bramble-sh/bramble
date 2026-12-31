import type { Entry, EntryData, VisibleEntryType } from "../hooks/useVault";

/** The list never includes an entry's secrets, notes or full URLs. */
export interface DesktopEntryRow {
	id: string;
	type: VisibleEntryType;
	name: string;
	secondary: string;
	hosts: string[];
	tags?: string[];
	createdAt?: number;
	updatedAt?: number;
	lastUsedAt?: number;
	archived: boolean;
}

export interface DesktopVault {
	id: string;
	name: string;
	color?: string;
	rows: DesktopEntryRow[];
}

export type DesktopEntryAction =
	| { kind: "list" }
	| { kind: "read"; vault: string; id: string }
	| { kind: "add"; vault: string; data: EntryData }
	| { kind: "edit"; vault: string; id: string; revision: string; data: EntryData };

export type DesktopEntryResult =
	| { kind: "list"; vaults: DesktopVault[] }
	| { kind: "entry"; entry: Entry; revision: string }
	| { kind: "saved" }
	| { kind: "changed" | "unavailable" | "tooLarge" };
