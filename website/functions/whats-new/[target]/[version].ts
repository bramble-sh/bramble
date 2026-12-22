import { type PagesContext, RELEASES_URL } from "../../api/_github";
import { whatsNewLocation } from "../_location";

// The blog is built from the marketing pages' repository, so its index is fetched from bramble.sh,
// whose router serves /blog from there (docs/website-split.md).
const BLOG_INDEX = "https://bramble.sh/blog/releases.json";

/** The blog's tag-to-post index, or none: a missing index still has somewhere to send people. */
async function posts(): Promise<Record<string, string>> {
	try {
		const res = await fetch(BLOG_INDEX, { signal: AbortSignal.timeout(10_000) });
		return res.ok ? ((await res.json()) as Record<string, string>) : {};
	} catch {
		return {};
	}
}

export const onRequest = async (context: PagesContext): Promise<Response> => {
	const location = whatsNewLocation(
		String(context.params.target ?? ""),
		String(context.params.version ?? ""),
		await posts(),
		RELEASES_URL,
	);
	return new Response(null, {
		status: 302,
		headers: {
			Location: new URL(location, context.request.url).toString(),
			// Short: a release's post can appear a few days after the release.
			"Cache-Control": "public, max-age=300",
		},
	});
};
