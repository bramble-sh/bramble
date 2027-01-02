// GET /api/checks: the latest result of each public check, for bramble.sh/transparency. Read here
// rather than in the browser, so a visitor's address reaches no one but this site.
import { edgeCached } from "./_cache";
import { readChecks, readVolunteers } from "./_checks";
import { githubHeaders, json, type PagesContext, REPO } from "./_github";

/** Hourly checks are worth showing within a quarter hour; seven calls a refresh keeps an
 * unauthenticated client well inside GitHub's limit. */
const FRESH_MS = 15 * 60 * 1000;
/** The page calls an hourly check old after 4 hours, so a copy past an hour waits for GitHub. */
const OLDEST_MS = 60 * 60 * 1000;

export const onRequest = async (context: PagesContext): Promise<Response> => {
	const headers = githubHeaders(context.env);
	const get = async (path: string, repo = REPO): Promise<unknown> => {
		const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
			headers,
			signal: AbortSignal.timeout(10_000),
		});
		if (response.status === 404) return null;
		if (!response.ok) throw new Error(`github ${response.status}`);
		return response.json();
	};
	const latest = await edgeCached(
		context,
		"checks-v2",
		async () => ({ checks: await readChecks(get), volunteers: await readVolunteers(get) }),
		FRESH_MS,
		OLDEST_MS,
	);
	if (!latest) return json({ error: "unavailable" }, 503, "no-store");
	return json(latest, 200, "public, max-age=300");
};
