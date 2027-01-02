// Checks that a hosted service on app1 runs what this repository says it deployed, for its public
// check (docs/hosted-service-transparency.md): what the service says it runs (/version) is the
// newest deploy on the `deploys` branch; that line was written by a successful server-deploy.yml
// run from main, of a commit on main; and GitHub attests that the image's digest was built by that
// workflow from that commit. With --rebuild, the commit's image is also built here, every timestamp
// the commit's, and must come out with the same digest.
//
//   node scripts/server-watch.ts <service>             the hourly check (GH_TOKEN, gh on PATH)
//   node scripts/server-watch.ts <service> --rebuild   and the daily rebuild (docker buildx)
//   node scripts/server-watch.ts --on-app1             the services on app1, a JSON list
//
// What it can't see: the server reports its own image, so a server lying about it would pass;
// the rebuild shows what the image holds, not that app1 runs it. The doc says so.
// Exits 1 on any finding. The report names no person or address.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = process.env.GITHUB_REPOSITORY ?? "bramble-sh/bramble";
const WORKFLOW = ".github/workflows/server-deploy.yml";

export const SERVERS: Record<string, { host: string; context: string; file: string }> = {
	mailbox: { host: "mailbox.bramble.sh", context: ".", file: "services/mailbox/Dockerfile" },
	relay: {
		host: "relay.bramble.sh",
		context: "services/nostr-relay/node",
		file: "services/nostr-relay/node/Dockerfile",
	},
};

/** SOURCE_DATE_EPOCH for a published image, the same in server-deploy.yml: every timestamp in it.
 * Not the commit's time, which can be later than the deploy's build, and BuildKit only lowers later
 * times to it. */
export const IMAGE_EPOCH = "0";

/** The hosted services that run on app1 rather than Cloudflare: each is added as it moves. */
export const ON_APP1: string[] = ["mailbox", "relay"];

export interface Deploy {
	time: string;
	service: string;
	image: string;
	commit: string;
	run: string;
}

export function parseLog(text: string): Deploy[] {
	return text
		.split("\n")
		.filter((line) => line.trim())
		.map((line, i) => {
			const d = JSON.parse(line) as Deploy;
			for (const k of ["time", "service", "image", "commit", "run"] as const) {
				if (typeof d[k] !== "string") throw new Error(`deploys.jsonl line ${i + 1}: no ${k}`);
			}
			return d;
		});
}

export function newest(log: Deploy[], service: string): Deploy | null {
	return log.filter((d) => d.service === service).at(-1) ?? null;
}

/** What the service says it runs against the newest deploy on the log. */
export function versionFindings(
	service: string,
	said: { image: unknown; commit: unknown },
	latest: Deploy | null,
): string[] {
	const name = `ghcr.io/bramble-sh/${service}@sha256:`;
	const out: string[] = [];
	if (
		typeof said.image !== "string" ||
		!said.image.startsWith(name) ||
		!/^[0-9a-f]{64}$/.test(said.image.slice(name.length))
	)
		out.push(`/version names no ghcr.io/bramble-sh/${service} image by digest`);
	if (typeof said.commit !== "string" || !/^[0-9a-f]{40}$/.test(said.commit))
		out.push("/version names no commit");
	if (!latest) return [...out, `the deploys branch has no deploy of ${service}`];
	if (said.image !== latest.image) out.push("what runs isn't the newest deploy on the log");
	if (said.commit !== latest.commit) out.push("the commit isn't the newest deploy's");
	return out;
}

/** The run that wrote a deploy line: server-deploy.yml, from main, that commit, and it succeeded. */
export function runFindings(
	run: { path?: string; head_branch?: string; head_sha?: string; conclusion?: string | null },
	commit: string,
): string[] {
	const out: string[] = [];
	if (run.path !== WORKFLOW) out.push(`the deploy came from ${run.path}, not ${WORKFLOW}`);
	if (run.head_branch !== "main") out.push(`the deploy ran from ${run.head_branch}, not main`);
	if (run.head_sha !== commit) out.push("the deploy's run built another commit");
	if (run.conclusion !== "success") out.push(`the deploy's run ended ${run.conclusion}`);
	return out;
}

const gh = (args: string[]) =>
	execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function check(service: string, rebuild: boolean): string[] {
	const server = SERVERS[service];
	if (!server) return [`no service ${service}`];
	const lines: string[] = [];
	const say = (ok: boolean, text: string) => lines.push(`${ok ? "ok  " : "FAIL"} ${text}`);

	let said: { image: unknown; commit: unknown };
	try {
		said = JSON.parse(
			execFileSync("curl", ["-fsS", "--max-time", "20", `https://${server.host}/version`], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			}),
		);
	} catch {
		say(false, `https://${server.host}/version didn't answer`);
		return lines;
	}
	const log = parseLog(
		gh([
			"api",
			`repos/${REPO}/contents/deploys.jsonl?ref=deploys`,
			"-H",
			"Accept: application/vnd.github.raw",
		]),
	);
	const latest = newest(log, service);
	const found = versionFindings(service, said, latest);
	for (const f of found) say(false, f);
	if (found.length || !latest) return lines;
	say(true, `${service} runs ${latest.image}, deployed ${latest.time} from ${latest.commit}`);

	const runId = /\/actions\/runs\/(\d+)$/.exec(latest.run)?.[1];
	const run = runId ? JSON.parse(gh(["api", `repos/${REPO}/actions/runs/${runId}`])) : {};
	const runFound = runFindings(run, latest.commit);
	for (const f of runFound) say(false, f);
	if (!runFound.length) say(true, `deployed by ${WORKFLOW}, run ${runId}`);

	// Only the status: the whole answer carries every diff, and outgrows execFileSync's 1 MB buffer.
	const status = gh([
		"api",
		`repos/${REPO}/compare/${latest.commit}...main`,
		"--jq",
		".status",
	]).trim();
	const onMain = status === "ahead" || status === "identical";
	say(onMain, onMain ? "its commit is on main" : "its commit isn't on main");

	try {
		gh([
			"attestation",
			"verify",
			`oci://${latest.image}`,
			"--repo",
			REPO,
			"--signer-workflow",
			`${REPO}/${WORKFLOW}`,
			"--source-ref",
			"refs/heads/main",
			"--source-digest",
			latest.commit,
			"--deny-self-hosted-runners",
		]);
		say(true, "GitHub attests the image was built by that workflow from that commit");
	} catch {
		say(false, "no attestation that the image was built by that workflow from that commit");
	}

	if (rebuild) {
		const digest = rebuilt(server, latest.commit);
		const same = latest.image.endsWith(`@${digest}`);
		say(
			same,
			same ? "rebuilt here, the same digest" : `rebuilt here as ${digest}, a different one`,
		);
	}
	return lines;
}

/** The commit's image built here as server-deploy.yml builds it; its manifest's digest. */
function rebuilt(server: { context: string; file: string }, commit: string): string {
	const dir = mkdtempSync(join(tmpdir(), "server-rebuild-"));
	try {
		const src = join(dir, "src");
		execFileSync("git", ["-C", ROOT, "worktree", "add", "--detach", src, commit], {
			stdio: "ignore",
		});
		const out = join(dir, "image.tar");
		execFileSync(
			"docker",
			[
				"buildx",
				"build",
				"--no-cache",
				"--platform",
				"linux/amd64",
				"--provenance=false",
				"--sbom=false",
				"-f",
				join(src, server.file),
				"--output",
				`type=oci,dest=${out},rewrite-timestamp=true`,
				join(src, server.context),
			],
			{ stdio: "inherit", env: { ...process.env, SOURCE_DATE_EPOCH: IMAGE_EPOCH } },
		);
		const index = JSON.parse(
			execFileSync("tar", ["-xOf", out, "index.json"], { encoding: "utf8" }),
		);
		execFileSync("git", ["-C", ROOT, "worktree", "remove", "--force", src], { stdio: "ignore" });
		return index.manifests[0].digest as string;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [service, flag] = process.argv.slice(2);
	if (service === "--on-app1") {
		console.log(JSON.stringify(ON_APP1));
	} else if (service && (!flag || flag === "--rebuild")) {
		const lines = check(service, flag === "--rebuild");
		console.log(lines.join("\n"));
		if (lines.some((l) => l.startsWith("FAIL"))) process.exit(1);
	} else {
		console.error(
			`usage: server-watch.ts <${Object.keys(SERVERS).join("|")}> [--rebuild] | --on-app1`,
		);
		process.exit(2);
	}
}
