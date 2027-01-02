import type { PendingNewLogin } from "../adapters/shell";
import type { Entry, LoginEntryData } from "../hooks/useVault";
import { androidPackageOf, extractHostname } from "./autofill-index";

export interface PendingLoginPlan {
	/** Logins to add, each with the queue key to remove once it is saved. */
	add: { key: string; data: LoginEntryData }[];
	/** New passwords for logins in the vault. Updating moves the old one into the login's history. */
	update: { key: string; entryId: string; password: string }[];
	/** Queue keys with nothing left to do: already in the vault (an earlier drain saved them but
	 * stopped before removing them), or told again by a later record (`replaces`). */
	done: string[];
}

/** A captured login's urls. The website goes first: it is the address the login is known by. */
export function capturedUrls(p: { url: string; website?: string }): string[] {
	return [p.website ?? "", p.url.trim()].filter((u) => u !== "");
}

function sameLogin(
	a: { username: string; password: string },
	b: { username: string; password: string },
) {
	return a.password !== "" && a.password === b.password && a.username === b.username;
}

/** Saved for this site already, as a drain stopped between add and remove leaves it. One with no
 * site (an app the provider couldn't name) is saved wherever it is. */
function savedFor(urls: readonly string[], p: PendingNewLogin) {
	const host = extractHostname(p.url);
	const app = androidPackageOf(p.url);
	return (
		p.url === "" ||
		urls.some(
			(u) =>
				u === p.url ||
				(host !== "" && extractHostname(u) === host) ||
				(app !== null && androidPackageOf(u) === app),
		)
	);
}

function sameUser(a: string, b: string) {
	return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** The same login told again with as much or more, such as a password filled into a form and then
 * the form sent with its username: same site and password, `earlier`'s username empty or the same,
 * and nothing of `earlier`'s lost: its website, the login it updates, or its name (one typed in New login) unless
 * `later` updates a login. The records decide, since iOS reuses its form ids across pages
 * (PendingLogin.replaces). */
function replaces(later: PendingNewLogin, earlier: PendingNewLogin) {
	return (
		later.url === earlier.url &&
		later.password === earlier.password &&
		(earlier.website === undefined || earlier.website === later.website) &&
		(earlier.username.trim() === "" || sameUser(earlier.username, later.username)) &&
		(earlier.entryId === undefined || earlier.entryId === later.entryId) &&
		(later.name === earlier.name || later.entryId !== undefined)
	);
}

/** What to do with the logins the autofill provider queued, oldest first. */
export function planPendingLogins(entries: Entry[], pending: PendingNewLogin[]): PendingLoginPlan {
	const plan: PendingLoginPlan = { add: [], update: [], done: [] };
	for (const [i, p] of pending.entries()) {
		if (pending.slice(i + 1).some((later) => replaces(later, p))) {
			plan.done.push(p.key);
			continue;
		}
		const target = p.entryId
			? entries.find((e) => e.id === p.entryId && e.type === "login")
			: undefined;
		// A login deleted since is saved as a new one: the password is on the site either way.
		if (target?.type === "login") {
			if (target.password === p.password) plan.done.push(p.key);
			else plan.update.push({ key: p.key, entryId: target.id, password: p.password });
			continue;
		}
		const saved =
			entries.some((e) => e.type === "login" && sameLogin(e, p) && savedFor(e.urls, p)) ||
			plan.add.some((a) => sameLogin(a.data, p) && savedFor(a.data.urls, p));
		if (saved) {
			plan.done.push(p.key);
			continue;
		}
		const url = p.url.trim();
		const name = p.name.trim() || (url ? extractHostname(url) : "") || p.username;
		plan.add.push({
			key: p.key,
			data: {
				type: "login",
				name,
				urls: capturedUrls(p),
				username: p.username,
				password: p.password,
			},
		});
	}
	return plan;
}
