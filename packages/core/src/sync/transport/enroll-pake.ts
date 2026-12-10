// Pairing proves the master password (docs/p2p-sync-revocation-hardening.md, "Pairing proves the
// password"): CPace in the Rust core, keyed by the enrollment's Noise session. The frames it rides.
// The joiner's first message goes in its hello; these carry the inviter's answer and the joiner's
// confirmation, then its record.

import { z } from "../../zod";
import { AdmissionRecordSchema } from "../admission";
import type { Awaitable } from "./handshake";

/** The exchange, in the crypto host. Tags are made and checked there. */
export interface PakeWasm {
	pairing_pake_start(
		sessionId: number,
		password: string,
		saltB64: string,
		ownStaticB64: string,
		initiator: boolean,
	): Awaitable<string>;
	pairing_pake_finish(sessionId: number, peerMessageB64: string): Awaitable<string>;
	pairing_pake_verify(sessionId: number, peerTagB64: string): Awaitable<boolean>;
}

/** The joiner's notice that the inviter's confirmation didn't check out. */
export const PASSWORD_MISMATCH = "bramble/enroll/password-mismatch";

export const PakeAnswerSchema = z.object({
	kind: z.literal("bramble/enroll/pake"),
	message: z.string().min(1),
	confirm: z.string().min(1),
});
export type PakeAnswer = z.infer<typeof PakeAnswerSchema>;

export const PakeConfirmSchema = z.object({
	kind: z.literal("bramble/enroll/confirm"),
	confirm: z.string().min(1),
	record: AdmissionRecordSchema.optional(),
});
export type PakeConfirm = z.infer<typeof PakeConfirmSchema>;

function parseFrame<T>(schema: z.ZodType<T>, frame: string): T | null {
	try {
		const parsed = schema.safeParse(JSON.parse(frame));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/** The inviter's answer: its message and its confirmation. Null for any other frame. */
export const parsePakeAnswer = (frame: string) => parseFrame(PakeAnswerSchema, frame);

/** The joiner's confirmation, with the record it signed. Null for any other frame. */
export const parsePakeConfirm = (frame: string) => parseFrame(PakeConfirmSchema, frame);
