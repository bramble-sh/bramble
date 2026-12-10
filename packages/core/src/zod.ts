// Every schema in core is built from this z. Built with Zod's JIT on, a schema probes
// `new Function`, which the apps' policies (no 'unsafe-eval') report as a violation.
import { type ZodType, z } from "zod";

z.config({ jitless: true });

export { type ZodType, z };
