// Blob, which QuickJS lacks: core's importers wrap each attachment in one (a 1Password or Proton
// Pass export's files). This app keeps no attachments, so a Blob here only has to hold its bytes
// and give them back.

import { toArrayBuffer, toBytes } from "./bytes";
import { CliTextDecoder, CliTextEncoder } from "./encoding";

type Part = CliBlob | string | ArrayBuffer | ArrayBufferView;

export class CliBlob {
	readonly #bytes: Uint8Array;
	readonly type: string;

	constructor(parts: Iterable<Part> = [], options: { type?: string } = {}) {
		const pieces = [...parts].map((p) =>
			p instanceof CliBlob
				? p.#bytes
				: typeof p === "string"
					? new CliTextEncoder().encode(p)
					: toBytes(p),
		);
		this.#bytes = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0));
		let at = 0;
		for (const p of pieces) {
			this.#bytes.set(p, at);
			at += p.length;
		}
		this.type = (options.type ?? "").toLowerCase();
	}

	get size(): number {
		return this.#bytes.length;
	}

	slice(start?: number, end?: number, type?: string): CliBlob {
		return new CliBlob([this.#bytes.slice(start, end)], { type: type ?? "" });
	}

	async bytes(): Promise<Uint8Array> {
		return this.#bytes.slice();
	}

	async arrayBuffer(): Promise<ArrayBuffer> {
		return toArrayBuffer(this.#bytes.slice());
	}

	async text(): Promise<string> {
		return new CliTextDecoder().decode(this.#bytes);
	}
}
