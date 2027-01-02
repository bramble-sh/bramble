// Lists that draw on several open vaults. See docs/multiple-vaults.md, "Autofill from every open
// vault". The native apps' copy of the rule is packages/core-rust/src/vault_rows.rs.

/** How many rows each vault shows in a list with `room` for that many, given how many each has, in
 * the order the vaults are listed. They take a row each in turn, so none is pushed out by a longer
 * one, and what one leaves goes to the others. */
export function rowsEach(counts: readonly number[], room: number): number[] {
	const shown = counts.map(() => 0);
	let left = room;
	while (left > 0) {
		const before = left;
		counts.forEach((has, i) => {
			if (left > 0 && shown[i]! < has) {
				shown[i]!++;
				left--;
			}
		});
		if (left === before) break;
	}
	return shown;
}
