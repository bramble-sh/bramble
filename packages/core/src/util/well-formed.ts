// JSON for a decoder that refuses broken Unicode. JSON.stringify writes a lone surrogate as a
// `\udXXX` escape, which Apple's credential-exchange decoder and serde_json both reject, so one
// such character in any entry would fail a whole transfer or export. Each is replaced with U+FFFD,
// which is what the same text becomes anywhere it is shown.

/** `s` with every lone surrogate replaced by U+FFFD. */
export function wellFormed(s: string): string {
	if (!/[\uD800-\uDFFF]/.test(s)) return s;
	let out = "";
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c >= 0xd800 && c <= 0xdbff) {
			const next = s.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				out += s.slice(i, i + 2);
				i++;
				continue;
			}
			out += "�";
		} else if (c >= 0xdc00 && c <= 0xdfff) out += "�";
		else out += s[i];
	}
	return out;
}

/** JSON.stringify with every string, keys included, made well formed. */
export function wellFormedJson(value: unknown): string {
	return JSON.stringify(value, (_key, v: unknown) => {
		if (typeof v === "string") return wellFormed(v);
		if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
		const proto = Object.getPrototypeOf(v);
		if (proto !== Object.prototype && proto !== null) return v;
		return Object.fromEntries(Object.entries(v).map(([k, inner]) => [wellFormed(k), inner]));
	});
}
