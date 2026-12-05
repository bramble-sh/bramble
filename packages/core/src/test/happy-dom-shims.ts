// happy-dom has no HTMLSelectElement.size or HTMLOptionElement.defaultSelected. react-hook-form
// reads both to tell whether a select changed before the form was ready, and without them it takes
// every select for edited and keeps its first option over the stored value. These are the standard
// properties, as browsers have them.
if (typeof HTMLSelectElement !== "undefined" && !("size" in HTMLSelectElement.prototype)) {
	Object.defineProperty(HTMLSelectElement.prototype, "size", {
		configurable: true,
		get(this: HTMLSelectElement) {
			return Number(this.getAttribute("size")) || 0;
		},
	});
}
if (
	typeof HTMLOptionElement !== "undefined" &&
	!("defaultSelected" in HTMLOptionElement.prototype)
) {
	Object.defineProperty(HTMLOptionElement.prototype, "defaultSelected", {
		configurable: true,
		get(this: HTMLOptionElement) {
			return this.hasAttribute("selected");
		},
	});
}
