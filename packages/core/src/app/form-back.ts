import type { RouterHistory } from "@tanstack/react-router";
import { createContext } from "react";

// The router needs the login id to keep a stale proposal reachable, never its contents.
export const PasswordFormContext = createContext<((id?: string) => void) | null>(null);

// Memory history runs blockers only on push and replace, so a form gets first refusal of Back.
const handlers = new WeakMap<RouterHistory, () => void>();

export function onFormBack(history: RouterHistory, back: () => void) {
	handlers.set(history, back);
	return () => {
		if (handlers.get(history) === back) handlers.delete(history);
	};
}

export function tryFormBack(history: RouterHistory): boolean {
	const back = handlers.get(history);
	if (!back) return false;
	back();
	return true;
}
