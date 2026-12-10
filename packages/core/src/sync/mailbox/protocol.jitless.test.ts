import { expect, it, vi } from "vitest";

// The mailbox server runs protocol.ts without src/zod.ts, so the file turns Zod's eval probe off
// itself. Its own test file: nothing may load zod before the spy is in place.
it("builds its schemas without trying eval", async () => {
	const probe = vi.spyOn(globalThis, "Function");
	const { AckBodySchema } = await import("./protocol");
	expect(AckBodySchema.safeParse({}).success).toBe(true);
	expect(probe).not.toHaveBeenCalled();
});
