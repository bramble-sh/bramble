// website/functions imports its modules without an extension, which Pages' bundler resolves and
// Node doesn't: a relative import with none is tried as a .ts file. Loaded with --import.
import { registerHooks } from "node:module";

registerHooks({
	resolve(specifier, context, next) {
		if (/^\.{1,2}\//.test(specifier) && !/\.[cm]?[jt]s$/.test(specifier)) {
			try {
				return next(`${specifier}.ts`, context);
			} catch {}
		}
		return next(specifier, context);
	},
});
