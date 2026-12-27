// The public checks bramble.sh/transparency shows, read from the runs of three workflows: the daily
// rebuild of every release (verify-releases.yml), the hourly check of the hosted services
// (server-watch.yml), and bramble-attest's daily comparison of the volunteers' results with Sigsum
// (daily.yml), with the volunteers themselves. Underscore-prefixed, so Pages treats this as a
// module rather than a route.

export type CheckId =
	| "chromium"
	| "firefox"
	| "android"
	| "desktop-amd64"
	| "desktop-arm64"
	| "desktop-windows"
	| "sigsum"
	| "mailbox"
	| "relay"
	| "attest";

/** Where volunteers' results come from (bramble-sh/bramble-attest; docs/volunteer-attestation.md). */
export const ATTEST_REPO = "bramble-sh/bramble-attest";

/** Each check is one job of a workflow, known by the job's name; `repo` when it isn't this one. */
export const CHECKS: { id: CheckId; workflow: string; job: string; repo?: string }[] = [
	{ id: "chromium", workflow: "verify-releases.yml", job: "Rebuild chromium" },
	{ id: "firefox", workflow: "verify-releases.yml", job: "Rebuild firefox" },
	{ id: "android", workflow: "verify-releases.yml", job: "Rebuild android" },
	{ id: "desktop-amd64", workflow: "verify-releases.yml", job: "Rebuild desktop (Linux amd64)" },
	{ id: "desktop-arm64", workflow: "verify-releases.yml", job: "Rebuild desktop (Linux arm64)" },
	{ id: "desktop-windows", workflow: "verify-releases.yml", job: "Rebuild desktop (Windows)" },
	{ id: "sigsum", workflow: "verify-releases.yml", job: "Monitor the Sigsum logs" },
	{ id: "mailbox", workflow: "server-watch.yml", job: "Check the hosted mailbox" },
	{ id: "relay", workflow: "server-watch.yml", job: "Check the hosted relay" },
	{ id: "attest", workflow: "daily.yml", job: "Compare the logs", repo: ATTEST_REPO },
];

/** `none`: the check has no finished run yet. */
export type Check = { id: CheckId; status: "pass" | "fail" | "none"; at?: string; url?: string };

type Run = {
	id: number;
	event?: string;
	repository?: { full_name?: string };
	head_repository?: { full_name?: string };
};

/** Only the repository's own runs: a pull request from a fork runs the fork's version of the
 * workflow, which could report anything under the job's name. */
const OWN_EVENTS = new Set(["schedule", "workflow_dispatch", "push"]);
const own = (run: Run) =>
	OWN_EVENTS.has(run.event ?? "") &&
	!!run.repository?.full_name &&
	run.head_repository?.full_name === run.repository.full_name;

type Job = {
	name?: string;
	conclusion?: string | null;
	completed_at?: string | null;
	html_url?: string;
};

/** Runs read per workflow before giving up on a check, newest first. A cancelled or skipped job
 * says nothing, so an older run answers for it. */
const RUNS = 5;

/** `get` answers a path under a repository's API (this one's, unless `repo` names another) with
 * its JSON, or null for a 404 (a workflow that isn't on main yet). */
export type Get = (path: string, repo?: string) => Promise<unknown>;

export async function readChecks(get: Get): Promise<Check[]> {
	const found = new Map<CheckId, Check>();
	const sources = new Map(CHECKS.map((c) => [`${c.repo ?? ""} ${c.workflow}`, c]));
	for (const { repo, workflow } of sources.values()) {
		const wanted = CHECKS.filter((c) => c.workflow === workflow && c.repo === repo);
		const runs = (await get(
			`/actions/workflows/${workflow}/runs?branch=main&status=completed&per_page=${RUNS}`,
			repo,
		)) as { workflow_runs?: Run[] } | null;
		for (const run of (runs?.workflow_runs ?? []).filter(own)) {
			if (wanted.every((c) => found.has(c.id))) break;
			const { jobs = [] } = ((await get(`/actions/runs/${run.id}/jobs?per_page=100`, repo)) ??
				{}) as {
				jobs?: Job[];
			};
			for (const check of wanted) {
				if (found.has(check.id)) continue;
				const job = jobs.find(
					(j) =>
						j.name === check.job &&
						(j.conclusion === "success" ||
							j.conclusion === "failure" ||
							j.conclusion === "timed_out"),
				);
				if (job)
					found.set(check.id, {
						id: check.id,
						status: job.conclusion === "success" ? "pass" : "fail",
						at: job.completed_at ?? undefined,
						url: job.html_url,
					});
			}
		}
	}
	return CHECKS.map((c) => found.get(c.id) ?? { id: c.id, status: "none" });
}

/** A volunteer, as the page names them, and their key's 32 bytes in hex, as their results carry it. */
export type Volunteer = { key: string; name: string };

/** bramble-attest's volunteers.json; none while the repository or the file isn't there. */
export async function readVolunteers(get: Get): Promise<Volunteer[]> {
	const file = (await get("/contents/volunteers.json?ref=main", ATTEST_REPO)) as {
		content?: string;
	} | null;
	if (!file?.content) return [];
	const list = JSON.parse(new TextDecoder().decode(bytes(file.content))) as {
		name: string;
		key: string;
		display?: string | null;
		retired?: boolean;
	}[];
	// A retired volunteer's results still check (check_log.py), but they have no row.
	return list.flatMap((v) => {
		if (v.retired) return [];
		const key = ed25519Hex(v.key);
		return key ? [{ key, name: v.display || v.name }] : [];
	});
}

/** The key of an "ssh-ed25519 AAAA..." line, in hex; null for anything else. */
export function ed25519Hex(line: string): string | null {
	try {
		const blob = bytes(line.split(/\s+/)[1] ?? "");
		const view = new DataView(blob.buffer);
		const kindLength = view.getUint32(0);
		const kind = new TextDecoder().decode(blob.subarray(4, 4 + kindLength));
		const keyLength = view.getUint32(4 + kindLength);
		const key = blob.subarray(8 + kindLength, 8 + kindLength + keyLength);
		if (kind !== "ssh-ed25519" || keyLength !== 32 || key.length !== 32) return null;
		return [...key].map((b) => b.toString(16).padStart(2, "0")).join("");
	} catch {
		return null;
	}
}

const bytes = (base64: string): Uint8Array =>
	Uint8Array.from(atob(base64.replace(/\s/g, "")), (c) => c.charCodeAt(0));
