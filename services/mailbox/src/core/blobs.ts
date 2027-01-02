// Content-addressed file blobs and wants (docs/mailbox-service.md, "Files"). Uploads stream
// straight into the BodyStore, which checks the bytes against their hash; the server never
// buffers a blob.

import {
	BlobDeliverBodySchema,
	BlobHashSchema,
	BlobPutQuerySchema,
	MAX_BLOB_BYTES,
	MailboxIdSchema,
	type PostResponse,
	WantsBodySchema,
} from "@vault/core/src/sync/mailbox/protocol.ts";
import { and, count, eq, exists, inArray, ne, notExists, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AppDeps, Env } from "./app.ts";
import { HttpError, param, query, signedJson } from "./auth.ts";
import { blobKey } from "./bodies.ts";
import { deleteUndelivered } from "./cleanup.ts";
import { mailboxParam, requireMember } from "./mailboxes.ts";
import { DELIVERY_BYTES, ROW_BYTES, withinQuota } from "./quota.ts";
import { blobDeliveries, blobs, blobWants, members } from "./schema.ts";
import { chunk, rowsPerInsert } from "./sql.ts";
import { DAY_MS } from "./time.ts";
import { declaredLength, storeUpload } from "./upload.ts";

/** MAX_WANTS hashes of 66 JSON bytes each, with room to spare. */
const WANTS_JSON_BYTES = 1024 * 1024;
const DELIVER_JSON_BYTES = 64 * 1024;

export function blobRoutes(deps: AppDeps) {
	const { db } = deps;
	const hashParam = param(z.object({ id: MailboxIdSchema, hash: BlobHashSchema }));
	const r = new Hono<Env>();

	/** The active members the uploader names, never the uploader: the server's list never decides. */
	function targets(mailboxId: string, caller: string, to: string[]) {
		return and(
			eq(members.mailboxId, mailboxId),
			eq(members.status, "active"),
			ne(members.sigKey, caller),
			inArray(members.sigKey, to),
		);
	}

	async function countOf(where: ReturnType<typeof targets>): Promise<number> {
		return (await db.select({ n: count() }).from(members).where(where).get())?.n ?? 0;
	}

	/** How many of the targets have no delivery of `hash` yet: the rows `deliver` would add. */
	async function missing(mailboxId: string, hash: string, where: ReturnType<typeof targets>) {
		const delivered = db
			.select({ one: sql`1` })
			.from(blobDeliveries)
			.where(
				and(
					eq(blobDeliveries.mailboxId, mailboxId),
					eq(blobDeliveries.hash, hash),
					eq(blobDeliveries.member, members.sigKey),
				),
			);
		return countOf(and(where, notExists(delivered)));
	}

	/**
	 * Deliver `hash` to the targets as they are now, in one statement, as messages do; running it
	 * again fills in what an earlier attempt never wrote. The targets' wants for it are answered.
	 */
	async function deliver(mailboxId: string, hash: string, where: ReturnType<typeof targets>) {
		// Null once the blob is gone, which the insert refuses: never "stored" with nothing written.
		const sentAt = db
			.select({ at: blobs.createdAt })
			.from(blobs)
			.where(and(eq(blobs.mailboxId, mailboxId), eq(blobs.hash, hash)));
		await db
			.insert(blobDeliveries)
			.select(
				db
					.select({
						mailboxId: sql<string>`${mailboxId}`.as("mailbox_id"),
						hash: sql<string>`${hash}`.as("hash"),
						member: members.sigKey,
						createdAt: sql<number>`(${sentAt})`.as("created_at"),
					})
					.from(members)
					.where(where),
			)
			.onConflictDoNothing();
		await db
			.delete(blobWants)
			.where(
				and(
					eq(blobWants.mailboxId, mailboxId),
					eq(blobWants.hash, hash),
					inArray(
						blobWants.member,
						db.select({ sigKey: members.sigKey }).from(members).where(where),
					),
				),
			);
		return countOf(where);
	}

	/** Whether `caller` holds `hash`: it uploaded the blob or was delivered it. */
	async function holds(mailboxId: string, hash: string, caller: string, uploader: string) {
		if (uploader === caller) return true;
		const delivered = await db
			.select({ hash: blobDeliveries.hash })
			.from(blobDeliveries)
			.where(
				and(
					eq(blobDeliveries.mailboxId, mailboxId),
					eq(blobDeliveries.hash, hash),
					eq(blobDeliveries.member, caller),
				),
			)
			.get();
		return delivered !== undefined;
	}

	r.put("/:id/blobs/:hash", hashParam, query(BlobPutQuerySchema), async (c) => {
		const { id: mailboxId, hash } = c.req.valid("param");
		const { to } = c.req.valid("query");
		const caller = c.var.sigKey;
		// The signature covers contentSha256; the store checks the bytes against the same hash.
		if (c.var.contentSha256 !== hash) throw new HttpError(400, "hash_mismatch");
		const declared = declaredLength(c, MAX_BLOB_BYTES);
		const { retentionDays } = await requireMember(deps, mailboxId, caller, "active");
		if (!(await deps.entitlement.canPost(mailboxId))) throw new HttpError(402, "collect_only");
		const where = targets(mailboxId, caller, to);

		const present = await db
			.select({ hash: blobs.hash, uploader: blobs.uploader })
			.from(blobs)
			.where(and(eq(blobs.mailboxId, mailboxId), eq(blobs.hash, hash)))
			.get();
		if (present) {
			// Held already: make sure every target has a delivery. The body is read and checked against
			// the hash unless the caller uploaded the blob or was delivered it, so knowing a hash alone
			// gets nobody a copy for a key of their choosing.
			const holder = await holds(mailboxId, hash, caller, present.uploader);
			const adding =
				(await missing(mailboxId, hash, where)) * DELIVERY_BYTES + (holder ? 0 : declared);
			const recipients = await withinQuota(deps, mailboxId, adding, async () => {
				if (!holder) {
					await storeUpload(
						deps,
						c,
						blobKey(mailboxId, hash),
						declared,
						hash,
						new HttpError(400, "hash_mismatch"),
					);
				}
				return deliver(mailboxId, hash, where);
			});
			return c.json({ stored: true, recipients } satisfies PostResponse);
		}
		const reached = await countOf(where);
		if (reached === 0) return c.json({ stored: false, recipients: 0 } satisfies PostResponse);
		const adding = declared + ROW_BYTES + reached * DELIVERY_BYTES;
		const recipients = await withinQuota(deps, mailboxId, adding, async () => {
			// Body, then row, then deliveries, as for messages.
			const size = await storeUpload(
				deps,
				c,
				blobKey(mailboxId, hash),
				declared,
				hash,
				new HttpError(400, "hash_mismatch"),
			);
			const now = deps.now();
			await db
				.insert(blobs)
				.values({
					mailboxId,
					hash,
					size,
					uploader: caller,
					createdAt: now,
					expiresAt: now + retentionDays * DAY_MS,
				})
				.onConflictDoNothing();
			const recipients = await deliver(mailboxId, hash, where);
			if (recipients === 0) {
				// Everyone it was for left while it was being written.
				await deleteUndelivered(deps, mailboxId, { messages: [], blobs: [hash] });
			}
			return recipients;
		});
		return c.json({ stored: recipients > 0, recipients } satisfies PostResponse);
	});

	r.get("/:id/blobs/:hash", hashParam, async (c) => {
		const { id: mailboxId, hash } = c.req.valid("param");
		const caller = c.var.sigKey;
		await requireMember(deps, mailboxId, caller, "active");
		// Only a member it was delivered to: listing alone gets nobody a blob.
		const present = await db
			.select({ hash: blobDeliveries.hash })
			.from(blobDeliveries)
			.where(
				and(
					eq(blobDeliveries.mailboxId, mailboxId),
					eq(blobDeliveries.hash, hash),
					eq(blobDeliveries.member, caller),
				),
			)
			.get();
		const found = present ? await deps.bodies.get(blobKey(mailboxId, hash)) : null;
		if (!found) throw new HttpError(404, "not_found");
		return new Response(found.body, {
			headers: { "content-type": "application/octet-stream", "content-length": String(found.size) },
		});
	});

	// A holder sends a held blob on to more members without its bytes. Anyone else, or a blob the
	// server lacks, gets not_found and sends the body with a PUT, which is checked against the hash.
	r.post(
		"/:id/blobs/:hash/deliveries",
		hashParam,
		...signedJson(BlobDeliverBodySchema, DELIVER_JSON_BYTES),
		async (c) => {
			const { id: mailboxId, hash } = c.req.valid("param");
			const { to } = c.req.valid("json");
			const caller = c.var.sigKey;
			await requireMember(deps, mailboxId, caller, "active");
			if (!(await deps.entitlement.canPost(mailboxId))) throw new HttpError(402, "collect_only");
			const present = await db
				.select({ uploader: blobs.uploader })
				.from(blobs)
				.where(and(eq(blobs.mailboxId, mailboxId), eq(blobs.hash, hash)))
				.get();
			if (!present || !(await holds(mailboxId, hash, caller, present.uploader))) {
				throw new HttpError(404, "not_found");
			}
			const where = targets(mailboxId, caller, to);
			const adding = (await missing(mailboxId, hash, where)) * DELIVERY_BYTES;
			const recipients = await withinQuota(deps, mailboxId, adding, () =>
				deliver(mailboxId, hash, where),
			);
			return c.json({ stored: true, recipients } satisfies PostResponse);
		},
	);

	r.put("/:id/wants", mailboxParam, ...signedJson(WantsBodySchema, WANTS_JSON_BYTES), async (c) => {
		const { id: mailboxId } = c.req.valid("param");
		const caller = c.var.sigKey;
		await requireMember(deps, mailboxId, caller, "active");
		// Metadata like any other post: a collect-only mailbox takes no new rows, and each one counts.
		// A list that doesn't grow is always taken, so collecting keeps working.
		const fresh = new Set(c.req.valid("json").hashes).size;
		const [held] = await db
			.select({ n: count() })
			.from(blobWants)
			.where(and(eq(blobWants.mailboxId, mailboxId), eq(blobWants.member, caller)));
		const adding = Math.max(0, fresh - (held?.n ?? 0));
		if (adding > 0 && !(await deps.entitlement.canPost(mailboxId))) {
			throw new HttpError(402, "collect_only");
		}
		await withinQuota(deps, mailboxId, adding * ROW_BYTES, async () => {
			await db
				.delete(blobWants)
				.where(and(eq(blobWants.mailboxId, mailboxId), eq(blobWants.member, caller)));
			const now = deps.now();
			const rows = [...new Set(c.req.valid("json").hashes)].map((hash) => ({
				mailboxId,
				member: caller,
				hash,
				createdAt: now,
			}));
			for (const part of chunk(rows, rowsPerInsert(4))) await db.insert(blobWants).values(part);
			// One already waiting for the caller isn't wanted from anyone, so the inbox never has to read
			// past it.
			await db.delete(blobWants).where(
				and(
					eq(blobWants.mailboxId, mailboxId),
					eq(blobWants.member, caller),
					exists(
						db
							.select({ one: sql`1` })
							.from(blobDeliveries)
							.where(
								and(
									eq(blobDeliveries.mailboxId, blobWants.mailboxId),
									eq(blobDeliveries.hash, blobWants.hash),
									eq(blobDeliveries.member, blobWants.member),
								),
							),
					),
				),
			);
		});
		return c.body(null, 204);
	});

	return r;
}
