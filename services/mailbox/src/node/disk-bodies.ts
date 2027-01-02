// The self-hosted server's BodyStore: one file per body under a root directory, each key segment
// hex-encoded. Writes go to a sibling temp file and are renamed into place only once complete (and,
// with a sha256, verified), so a reader never sees a partial body.

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, type Dirent } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type BodyStore, HashMismatchError } from "../core/bodies.ts";

const SEGMENT = /^[A-Za-z0-9_-]+$/;
const TEMP = ".tmp-";

export function diskBodies(root: string): BodyStore {
	function pathOf(key: string): string {
		const segments = key.split("/");
		if (segments.length === 0 || !segments.every((s) => SEGMENT.test(s))) {
			throw new Error("invalid body key");
		}
		// Hex on disk: ids are case-sensitive and macOS and Windows filesystems are not, so two ids
		// differing only in case would otherwise be one file.
		return join(root, ...segments.map((s) => Buffer.from(s, "utf8").toString("hex")));
	}

	async function files(): Promise<Dirent[]> {
		try {
			const entries = await readdir(root, { recursive: true, withFileTypes: true });
			return entries.filter((entry) => entry.isFile());
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw err;
		}
	}

	return {
		async put(key, body, opts) {
			const path = pathOf(key);
			await mkdir(dirname(path), { recursive: true });
			const temp = `${path}${TEMP}${randomUUID()}`;
			const hash = createHash("sha256");
			const source =
				body instanceof Uint8Array ? Readable.from([body]) : Readable.fromWeb(body as never);
			const hashing = new Transform({
				transform(chunk, _enc, done) {
					hash.update(chunk);
					done(null, chunk);
				},
			});
			try {
				await pipeline(source, hashing, createWriteStream(temp));
				if (opts?.sha256 && hash.digest("hex") !== opts.sha256) throw new HashMismatchError();
				await rename(temp, path);
			} catch (err) {
				await rm(temp, { force: true });
				throw err;
			}
		},

		async get(key) {
			const path = pathOf(key);
			try {
				const { size } = await stat(path);
				return { body: Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>, size };
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw err;
			}
		},

		async delete(key) {
			await rm(pathOf(key), { force: true });
		},

		async deleteMany(keys) {
			for (const key of keys) await rm(pathOf(key), { force: true });
		},

		async *keys(startAfter) {
			// In key order, as the sweep's resume point needs: a directory lists in its own order.
			const found: { key: string; full: string }[] = [];
			for (const entry of await files()) {
				if (entry.name.includes(TEMP)) continue;
				const full = join(entry.parentPath, entry.name);
				const key = relative(root, full)
					.split(sep)
					.map((s) => Buffer.from(s, "hex").toString("utf8"))
					.join("/");
				if (startAfter === undefined || key > startAfter) found.push({ key, full });
			}
			found.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
			for (const { key, full } of found) {
				const { mtimeMs } = await stat(full);
				yield { key, modifiedAt: mtimeMs };
			}
		},

		async dropPartial(before) {
			let dropped = 0;
			for (const entry of await files()) {
				if (!entry.name.includes(TEMP)) continue;
				const full = join(entry.parentPath, entry.name);
				// Gone: a write still under way when it was listed, finished since.
				const found = await stat(full).catch(() => null);
				if (!found || found.mtimeMs > before) continue;
				await rm(full, { force: true });
				dropped++;
			}
			return dropped;
		},
	};
}
