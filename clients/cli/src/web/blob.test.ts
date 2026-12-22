import { describe, expect, it } from "vitest";
import { useTestHost } from "../testing/node-host";
import { CliBlob } from "./blob";

useTestHost();

describe("Blob", () => {
	it("holds its parts' bytes in order: bytes, a view's own range, text, another blob", async () => {
		const view = new Uint8Array([0, 1, 2, 3]).subarray(1, 3);
		const blob = new CliBlob([new Uint8Array([9]), view, "é", new CliBlob(["!"])], {
			type: "Text/Plain",
		});
		expect(blob.size).toBe(6);
		expect(blob.type).toBe("text/plain");
		expect([...(await blob.bytes())]).toEqual([9, 1, 2, 195, 169, 33]);
		expect(new Uint8Array(await blob.arrayBuffer())).toEqual(await blob.bytes());
	});

	it("slices as Blob.slice does, and reads as UTF-8 text", async () => {
		const blob = new CliBlob(["fake readme"]);
		expect(await blob.slice(5).text()).toBe("readme");
		expect(await blob.slice(-6, -3).text()).toBe("rea");
		expect(new CliBlob().size).toBe(0);
	});
});
