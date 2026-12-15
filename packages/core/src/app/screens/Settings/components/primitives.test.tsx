/** @vitest-environment happy-dom */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Section } from "./primitives";

afterEach(cleanup);

let setShown: (shown: boolean) => void = () => {};

/** A row that renders itself away, and comes or goes without its group rendering again. */
function LateRow({ start }: { start: boolean }) {
	const [shown, set] = useState(start);
	setShown = set;
	return shown ? <p>pCloud</p> : null;
}

function mount(start: boolean) {
	const { container } = render(
		<Section title="Cloud backups">
			<LateRow start={start} />
		</Section>,
	);
	return container.querySelector("section") as HTMLElement;
}

describe("a Settings group", () => {
	it("is hidden while it has no rows, and shown once one arrives (#363)", async () => {
		const group = mount(false);
		expect(group.hidden).toBe(true);

		act(() => setShown(true));
		await waitFor(() => expect(group.hidden).toBe(false));
		expect(group.textContent).toContain("pCloud");
	});

	it("goes again with its last row", async () => {
		const group = mount(true);
		expect(group.hidden).toBe(false);

		act(() => setShown(false));
		await waitFor(() => expect(group.hidden).toBe(true));
	});
});
