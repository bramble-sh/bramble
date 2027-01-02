/** @vitest-environment happy-dom */
import { cleanup, render, screen } from "@testing-library/react";
import { Archive } from "lucide-react";
import { afterEach, describe, expect, it } from "vitest";
import { StateScreen } from "./StateScreen";

afterEach(cleanup);

describe("StateScreen", () => {
	it("names itself with a heading, its icon left out for a screen reader", () => {
		const { container } = render(
			<StateScreen
				icon={Archive}
				title="No browsers linked"
				text="Link one."
				actions={<button />}
			/>,
		);
		expect(screen.getByRole("heading", { name: "No browsers linked" })).toBeTruthy();
		expect(container.querySelector("svg")?.closest("[aria-hidden]")).toBeTruthy();
	});

	it("has no heading where there is only a line, as in an empty list", () => {
		render(<StateScreen quiet text="Nothing is archived." />);
		expect(screen.queryByRole("heading")).toBeNull();
		expect(screen.getByText("Nothing is archived.")).toBeTruthy();
	});

	it("puts what there is to compare between the title and the line about it", () => {
		const { container } = render(
			<StateScreen title="Check these match" content="🐧 🍌" text="Approve only if they do." />,
		);
		expect(container.textContent).toBe("Check these match🐧 🍌Approve only if they do.");
	});
});
