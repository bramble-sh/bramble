// Golden vectors for the combine rules (docs/sync-conflicts.md, Phase B). Two builds that combine the
// same inputs must write the same version, so these outputs are frozen for COMBINE_RULES_VERSION 6:
// changing any expected value here means changing the rules, which means bumping the version.

import { describe, expect, it } from "vitest";
import { COMBINE_RULES_VERSION, combineSiblings, type Sibling } from "./combine";

// Inputs are plain JSON, as they arrive decrypted: partial passkeys and unknown fields included.
const CASES: Record<string, { inputs: unknown[]; output: unknown }> = {
	loginPasswordAndNotes: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					vv: {
						a: {
							wall: 20,
							counter: 0,
							node: "a",
						},
					},
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com"],
					username: "u",
					password: "px",
					notes: "n0",
					tags: ["a", "b"],
					partStamps: {
						credential: {
							wall: 20,
							counter: 0,
							node: "a",
						},
						name: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						notes: {
							wall: 10,
							counter: 0,
							node: "a",
						},
					},
					itemStamps: {
						urls: {
							"https://github.com": {
								wall: 10,
								counter: 0,
								node: "a",
							},
						},
						tags: {
							a: {
								wall: 10,
								counter: 0,
								node: "a",
							},
							b: {
								wall: 10,
								counter: 0,
								node: "a",
							},
						},
					},
					partStampsAt: {
						wall: 20,
						counter: 0,
						node: "a",
					},
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 30,
						counter: 0,
						node: "b",
					},
					vv: {
						a: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						b: {
							wall: 30,
							counter: 0,
							node: "b",
						},
					},
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com"],
					username: "u",
					password: "p",
					notes: "ny",
					tags: ["a", "b"],
					partStamps: {
						credential: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						name: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						notes: {
							wall: 30,
							counter: 0,
							node: "b",
						},
					},
					itemStamps: {
						urls: {
							"https://github.com": {
								wall: 10,
								counter: 0,
								node: "a",
							},
						},
						tags: {
							a: {
								wall: 10,
								counter: 0,
								node: "a",
							},
							b: {
								wall: 10,
								counter: 0,
								node: "a",
							},
						},
					},
					partStampsAt: {
						wall: 30,
						counter: 0,
						node: "b",
					},
				},
			},
		],
		output: {
			data: {
				type: "login",
				name: "GitHub",
				urls: ["https://github.com"],
				username: "u",
				password: "px",
				notes: "ny",
				tags: ["a", "b"],
				partStamps: {
					credential: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					name: {
						wall: 10,
						counter: 0,
						node: "a",
					},
					notes: {
						wall: 30,
						counter: 0,
						node: "b",
					},
				},
				itemStamps: {
					urls: {
						"https://github.com": {
							wall: 10,
							counter: 0,
							node: "a",
						},
					},
					tags: {
						a: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						b: {
							wall: 10,
							counter: 0,
							node: "a",
						},
					},
				},
				partStampsAt: {
					wall: 30,
					counter: 6,
					node: "~merge:LAS313DK8yJ0hYTksrnJsw",
				},
				passwordChangelog: [
					{
						value: "p",
						changedAt: 20,
					},
				],
			},
			hlc: {
				wall: 30,
				counter: 6,
				node: "~merge:LAS313DK8yJ0hYTksrnJsw",
			},
			causal: {
				vv: {
					a: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					b: {
						wall: 30,
						counter: 0,
						node: "b",
					},
					"~merge:LAS313DK8yJ0hYTksrnJsw": {
						wall: 30,
						counter: 6,
						node: "~merge:LAS313DK8yJ0hYTksrnJsw",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 30,
						counter: 0,
						node: "b",
					},
					vv: {
						a: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						b: {
							wall: 30,
							counter: 0,
							node: "b",
						},
					},
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					vv: {
						a: {
							wall: 20,
							counter: 0,
							node: "a",
						},
					},
				},
			],
		},
	},
	tagsAddAndRemove: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					vv: {
						a: {
							wall: 20,
							counter: 0,
							node: "a",
						},
					},
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com"],
					username: "u",
					password: "p",
					notes: "n0",
					tags: ["b"],
					partStamps: {
						credential: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						name: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						notes: {
							wall: 10,
							counter: 0,
							node: "a",
						},
					},
					itemStamps: {
						urls: {
							"https://github.com": {
								wall: 10,
								counter: 0,
								node: "a",
							},
						},
						tags: {
							b: {
								wall: 10,
								counter: 0,
								node: "a",
							},
						},
					},
					partStampsAt: {
						wall: 20,
						counter: 0,
						node: "a",
					},
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 30,
						counter: 0,
						node: "b",
					},
					vv: {
						a: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						b: {
							wall: 30,
							counter: 0,
							node: "b",
						},
					},
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com"],
					username: "u",
					password: "p",
					notes: "n0",
					tags: ["a", "b", "c"],
					partStamps: {
						credential: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						name: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						notes: {
							wall: 10,
							counter: 0,
							node: "a",
						},
					},
					itemStamps: {
						urls: {
							"https://github.com": {
								wall: 10,
								counter: 0,
								node: "a",
							},
						},
						tags: {
							a: {
								wall: 10,
								counter: 0,
								node: "a",
							},
							b: {
								wall: 10,
								counter: 0,
								node: "a",
							},
							c: {
								wall: 30,
								counter: 0,
								node: "b",
							},
						},
					},
					partStampsAt: {
						wall: 30,
						counter: 0,
						node: "b",
					},
				},
			},
		],
		output: {
			data: {
				type: "login",
				name: "GitHub",
				urls: ["https://github.com"],
				username: "u",
				password: "p",
				notes: "n0",
				tags: ["b", "c"],
				partStamps: {
					credential: {
						wall: 10,
						counter: 0,
						node: "a",
					},
					name: {
						wall: 10,
						counter: 0,
						node: "a",
					},
					notes: {
						wall: 10,
						counter: 0,
						node: "a",
					},
				},
				itemStamps: {
					urls: {
						"https://github.com": {
							wall: 10,
							counter: 0,
							node: "a",
						},
					},
					tags: {
						b: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						c: {
							wall: 30,
							counter: 0,
							node: "b",
						},
					},
				},
				partStampsAt: {
					wall: 30,
					counter: 6,
					node: "~merge:LAS313DK8yJ0hYTksrnJsw",
				},
			},
			hlc: {
				wall: 30,
				counter: 6,
				node: "~merge:LAS313DK8yJ0hYTksrnJsw",
			},
			causal: {
				vv: {
					a: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					b: {
						wall: 30,
						counter: 0,
						node: "b",
					},
					"~merge:LAS313DK8yJ0hYTksrnJsw": {
						wall: 30,
						counter: 6,
						node: "~merge:LAS313DK8yJ0hYTksrnJsw",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 30,
						counter: 0,
						node: "b",
					},
					vv: {
						a: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						b: {
							wall: 30,
							counter: 0,
							node: "b",
						},
					},
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					vv: {
						a: {
							wall: 20,
							counter: 0,
							node: "a",
						},
					},
				},
			],
		},
	},
	cardNumberAndName: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					vv: {
						a: {
							wall: 20,
							counter: 0,
							node: "a",
						},
					},
				},
				data: {
					type: "card",
					name: "Visa",
					cardholderName: "A",
					number: "5555",
					expMonth: "01",
					expYear: "30",
					cvv: "123",
					partStamps: {
						card: {
							wall: 20,
							counter: 0,
							node: "a",
						},
						name: {
							wall: 10,
							counter: 0,
							node: "a",
						},
					},
					itemStamps: {},
					partStampsAt: {
						wall: 20,
						counter: 0,
						node: "a",
					},
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 30,
						counter: 0,
						node: "b",
					},
					vv: {
						a: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						b: {
							wall: 30,
							counter: 0,
							node: "b",
						},
					},
				},
				data: {
					type: "card",
					name: "Mine",
					cardholderName: "A",
					number: "4111",
					expMonth: "01",
					expYear: "30",
					cvv: "123",
					partStamps: {
						card: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						name: {
							wall: 30,
							counter: 0,
							node: "b",
						},
					},
					itemStamps: {},
					partStampsAt: {
						wall: 30,
						counter: 0,
						node: "b",
					},
				},
			},
		],
		output: {
			data: {
				type: "card",
				name: "Mine",
				cardholderName: "A",
				number: "5555",
				expMonth: "01",
				expYear: "30",
				cvv: "123",
				partStamps: {
					card: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					name: {
						wall: 30,
						counter: 0,
						node: "b",
					},
				},
				itemStamps: {},
				partStampsAt: {
					wall: 30,
					counter: 6,
					node: "~merge:LAS313DK8yJ0hYTksrnJsw",
				},
			},
			hlc: {
				wall: 30,
				counter: 6,
				node: "~merge:LAS313DK8yJ0hYTksrnJsw",
			},
			causal: {
				vv: {
					a: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					b: {
						wall: 30,
						counter: 0,
						node: "b",
					},
					"~merge:LAS313DK8yJ0hYTksrnJsw": {
						wall: 30,
						counter: 6,
						node: "~merge:LAS313DK8yJ0hYTksrnJsw",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 30,
						counter: 0,
						node: "b",
					},
					vv: {
						a: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						b: {
							wall: 30,
							counter: 0,
							node: "b",
						},
					},
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					vv: {
						a: {
							wall: 20,
							counter: 0,
							node: "a",
						},
					},
				},
			],
		},
	},
	bothChangedPassword: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "a" },
					vv: { a: { wall: 20, counter: 0, node: "a" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com"],
					username: "u",
					password: "px",
					notes: "n0",
					partStampsAt: { wall: 20, counter: 0, node: "a" },
					partStamps: {
						name: { wall: 10, counter: 0, node: "a" },
						notes: { wall: 10, counter: 0, node: "a" },
					},
					itemStamps: { urls: { "https://github.com": { wall: 10, counter: 0, node: "a" } } },
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com"],
					username: "u",
					password: "py",
					notes: "n0",
					partStampsAt: { wall: 30, counter: 0, node: "b" },
					partStamps: {
						name: { wall: 10, counter: 0, node: "a" },
						notes: { wall: 10, counter: 0, node: "a" },
					},
					itemStamps: { urls: { "https://github.com": { wall: 10, counter: 0, node: "a" } } },
				},
			},
		],
		output: null,
	},
	threeFoldOneLeftOut: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "a" },
					vv: { a: { wall: 20, counter: 0, node: "a" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com"],
					username: "u",
					password: "px",
					notes: "n0",
					partStampsAt: { wall: 20, counter: 0, node: "a" },
					partStamps: {
						name: { wall: 10, counter: 0, node: "a" },
						notes: { wall: 10, counter: 0, node: "a" },
					},
					itemStamps: { urls: { "https://github.com": { wall: 10, counter: 0, node: "a" } } },
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com"],
					username: "u",
					password: "p",
					notes: "ny",
					partStampsAt: { wall: 30, counter: 0, node: "b" },
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
					},
					itemStamps: { urls: { "https://github.com": { wall: 10, counter: 0, node: "a" } } },
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 40, counter: 0, node: "c" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, c: { wall: 40, counter: 0, node: "c" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com"],
					username: "u",
					password: "pz",
					notes: "n0",
					partStampsAt: { wall: 40, counter: 0, node: "c" },
					partStamps: {
						name: { wall: 10, counter: 0, node: "a" },
						notes: { wall: 10, counter: 0, node: "a" },
					},
					itemStamps: { urls: { "https://github.com": { wall: 10, counter: 0, node: "a" } } },
				},
			},
		],
		output: {
			data: {
				type: "login",
				name: "GitHub",
				urls: ["https://github.com"],
				username: "u",
				password: "pz",
				notes: "ny",
				partStampsAt: { wall: 40, counter: 6, node: "~merge:KTDk5XGpbTRQYNipPUmobw" },
				partStamps: {
					credential: { wall: 40, counter: 0, node: "c" },
					name: { wall: 10, counter: 0, node: "a" },
					notes: { wall: 30, counter: 0, node: "b" },
				},
				itemStamps: { urls: { "https://github.com": { wall: 10, counter: 0, node: "a" } } },
				passwordChangelog: [{ value: "p", changedAt: 40 }],
			},
			hlc: { wall: 40, counter: 6, node: "~merge:KTDk5XGpbTRQYNipPUmobw" },
			causal: {
				vv: {
					a: { wall: 10, counter: 0, node: "a" },
					c: { wall: 40, counter: 0, node: "c" },
					b: { wall: 30, counter: 0, node: "b" },
					"~merge:KTDk5XGpbTRQYNipPUmobw": {
						wall: 40,
						counter: 6,
						node: "~merge:KTDk5XGpbTRQYNipPUmobw",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 40, counter: 0, node: "c" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, c: { wall: 40, counter: 0, node: "c" } },
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
			],
		},
	},
	passkeyAndUnknownField: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "a" },
					vv: { a: { wall: 20, counter: 0, node: "a" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com"],
					username: "u",
					password: "p",
					notes: "n0",
					partStampsAt: { wall: 20, counter: 0, node: "a" },
					passkeys: [{ credentialId: "k1", rpId: "github.com", privateKey: "sk" }],
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
						notes: { wall: 10, counter: 0, node: "a" },
					},
					itemStamps: { urls: { "https://github.com": { wall: 10, counter: 0, node: "a" } } },
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com"],
					username: "u",
					password: "p",
					notes: "n0",
					partStampsAt: { wall: 30, counter: 0, node: "b" },
					futureField: { x: 1 },
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
						notes: { wall: 10, counter: 0, node: "a" },
					},
					itemStamps: { urls: { "https://github.com": { wall: 10, counter: 0, node: "a" } } },
				},
			},
		],
		output: {
			data: {
				type: "login",
				name: "GitHub",
				urls: ["https://github.com"],
				username: "u",
				password: "p",
				notes: "n0",
				partStampsAt: { wall: 30, counter: 6, node: "~merge:LAS313DK8yJ0hYTksrnJsw" },
				futureField: { x: 1 },
				partStamps: {
					credential: { wall: 10, counter: 0, node: "a" },
					futureField: { wall: 30, counter: 0, node: "b" },
					name: { wall: 10, counter: 0, node: "a" },
					notes: { wall: 10, counter: 0, node: "a" },
				},
				itemStamps: {
					urls: { "https://github.com": { wall: 10, counter: 0, node: "a" } },
					passkeys: { k1: { wall: 20, counter: 0, node: "a" } },
				},
				passkeys: [{ credentialId: "k1", rpId: "github.com", privateKey: "sk" }],
			},
			hlc: { wall: 30, counter: 6, node: "~merge:LAS313DK8yJ0hYTksrnJsw" },
			causal: {
				vv: {
					a: { wall: 20, counter: 0, node: "a" },
					b: { wall: 30, counter: 0, node: "b" },
					"~merge:LAS313DK8yJ0hYTksrnJsw": {
						wall: 30,
						counter: 6,
						node: "~merge:LAS313DK8yJ0hYTksrnJsw",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "a" },
					vv: { a: { wall: 20, counter: 0, node: "a" } },
				},
			],
		},
	},
	olderBuildClearStays: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "a" },
					vv: { a: { wall: 30, counter: 0, node: "a" }, t: { wall: 20, counter: 0, node: "t" } },
				},
				data: {
					type: "login",
					name: "renamed",
					urls: ["https://github.com"],
					username: "u",
					password: "p",
					partStampsAt: { wall: 30, counter: 0, node: "a" },
					partStamps: { credential: { wall: 20, counter: 0, node: "t" } },
					itemStamps: { urls: { "https://github.com": { wall: 20, counter: 0, node: "t" } } },
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 25, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 25, counter: 0, node: "b" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com", "https://gh.example"],
					username: "u",
					password: "p",
					notes: "codes",
					partStampsAt: { wall: 25, counter: 0, node: "b" },
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
						notes: { wall: 10, counter: 0, node: "a" },
					},
					itemStamps: { urls: { "https://github.com": { wall: 10, counter: 0, node: "a" } } },
				},
			},
		],
		output: {
			data: {
				type: "login",
				name: "renamed",
				urls: ["https://github.com", "https://gh.example"],
				username: "u",
				password: "p",
				partStampsAt: { wall: 30, counter: 6, node: "~merge:k9FJ4C0xPhWkDhaqZPc_3w" },
				partStamps: {
					credential: { wall: 20, counter: 0, node: "t" },
					name: { wall: 30, counter: 0, node: "a" },
				},
				itemStamps: {
					urls: {
						"https://github.com": { wall: 20, counter: 0, node: "t" },
						"https://gh.example": { wall: 25, counter: 0, node: "b" },
					},
				},
			},
			hlc: { wall: 30, counter: 6, node: "~merge:k9FJ4C0xPhWkDhaqZPc_3w" },
			causal: {
				vv: {
					a: { wall: 30, counter: 0, node: "a" },
					t: { wall: 20, counter: 0, node: "t" },
					b: { wall: 25, counter: 0, node: "b" },
					"~merge:k9FJ4C0xPhWkDhaqZPc_3w": {
						wall: 30,
						counter: 6,
						node: "~merge:k9FJ4C0xPhWkDhaqZPc_3w",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "a" },
					vv: { a: { wall: 30, counter: 0, node: "a" }, t: { wall: 20, counter: 0, node: "t" } },
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 25, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 25, counter: 0, node: "b" } },
				},
			],
		},
	},
	olderBuildNotesAndNewerUrl: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 40, counter: 0, node: "t" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, t: { wall: 40, counter: 0, node: "t" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com"],
					username: "u",
					password: "p",
					tags: ["t0"],
					partStampsAt: { wall: 10, counter: 0, node: "a" },
					notes: "older",
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 20, counter: 0, node: "b" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com", "https://x.example"],
					username: "u",
					password: "p",
					tags: ["t0"],
					partStampsAt: { wall: 20, counter: 0, node: "b" },
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
					},
					itemStamps: {
						urls: { "https://github.com": { wall: 10, counter: 0, node: "a" } },
						tags: { t0: { wall: 10, counter: 0, node: "a" } },
					},
				},
			},
		],
		output: {
			data: {
				type: "login",
				name: "GitHub",
				urls: ["https://github.com", "https://x.example"],
				username: "u",
				password: "p",
				tags: ["t0"],
				partStampsAt: { wall: 40, counter: 6, node: "~merge:ACy4efc0Tv4Eofy-GXXwwg" },
				notes: "older",
				partStamps: {
					credential: { wall: 40, counter: 0, node: "t" },
					name: { wall: 40, counter: 0, node: "t" },
					notes: { wall: 40, counter: 0, node: "t" },
				},
				itemStamps: {
					urls: {
						"https://github.com": { wall: 10, counter: 0, node: "a" },
						"https://x.example": { wall: 20, counter: 0, node: "b" },
					},
					tags: { t0: { wall: 10, counter: 0, node: "a" } },
				},
			},
			hlc: { wall: 40, counter: 6, node: "~merge:ACy4efc0Tv4Eofy-GXXwwg" },
			causal: {
				vv: {
					a: { wall: 10, counter: 0, node: "a" },
					t: { wall: 40, counter: 0, node: "t" },
					b: { wall: 20, counter: 0, node: "b" },
					"~merge:ACy4efc0Tv4Eofy-GXXwwg": {
						wall: 40,
						counter: 6,
						node: "~merge:ACy4efc0Tv4Eofy-GXXwwg",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 40, counter: 0, node: "t" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, t: { wall: 40, counter: 0, node: "t" } },
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 20, counter: 0, node: "b" } },
				},
			],
		},
	},
	// Rules version 2: an icon both sides changed (docs/entry-icons.md).
	iconUserBeatsAutomatic: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "a" },
					vv: { a: { wall: 30, counter: 0, node: "a" } },
				},
				data: {
					id: "e",
					type: "login",
					name: "GitHub",
					urls: [],
					username: "u",
					password: "p",
					partStampsAt: { wall: 30, counter: 0, node: "a" },
					icon: { source: "fetched", type: "image/webp", data: "AAAA" },
					notes: "x",
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
					},
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 20, counter: 0, node: "b" } },
				},
				data: {
					id: "e",
					type: "login",
					name: "GitHub",
					urls: [],
					username: "u",
					password: "p",
					partStampsAt: { wall: 20, counter: 0, node: "b" },
					icon: { source: "user", type: "image/png", data: "BBBB" },
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
					},
				},
			},
		],
		output: {
			data: {
				type: "login",
				name: "GitHub",
				urls: [],
				username: "u",
				password: "p",
				partStampsAt: { wall: 30, counter: 6, node: "~merge:y8NphqqG_yZZ-8DnJGjokQ" },
				icon: { source: "user", type: "image/png", data: "BBBB" },
				notes: "x",
				partStamps: {
					credential: { wall: 10, counter: 0, node: "a" },
					icon: { wall: 20, counter: 0, node: "b" },
					name: { wall: 10, counter: 0, node: "a" },
					notes: { wall: 30, counter: 0, node: "a" },
				},
				itemStamps: {},
			},
			hlc: { wall: 30, counter: 6, node: "~merge:y8NphqqG_yZZ-8DnJGjokQ" },
			causal: {
				vv: {
					a: { wall: 30, counter: 0, node: "a" },
					b: { wall: 20, counter: 0, node: "b" },
					"~merge:y8NphqqG_yZZ-8DnJGjokQ": {
						wall: 30,
						counter: 6,
						node: "~merge:y8NphqqG_yZZ-8DnJGjokQ",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "a" },
					vv: { a: { wall: 30, counter: 0, node: "a" } },
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 20, counter: 0, node: "b" } },
				},
			],
		},
	},
	// Rules version 2: an icon both sides changed (docs/entry-icons.md).
	iconLaterUserWins: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "a" },
					vv: { a: { wall: 20, counter: 0, node: "a" } },
				},
				data: {
					id: "e",
					type: "login",
					name: "GitHub",
					urls: [],
					username: "u",
					password: "p",
					partStampsAt: { wall: 20, counter: 0, node: "a" },
					icon: { source: "builtin", key: "github.com" },
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
					},
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
				data: {
					id: "e",
					type: "login",
					name: "GitHub",
					urls: [],
					username: "u",
					password: "p",
					partStampsAt: { wall: 30, counter: 0, node: "b" },
					icon: { source: "user", type: "image/webp", data: "BBBB" },
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
					},
				},
			},
		],
		output: {
			data: {
				type: "login",
				name: "GitHub",
				urls: [],
				username: "u",
				password: "p",
				partStampsAt: { wall: 30, counter: 6, node: "~merge:LAS313DK8yJ0hYTksrnJsw" },
				icon: { source: "user", type: "image/webp", data: "BBBB" },
				partStamps: {
					credential: { wall: 10, counter: 0, node: "a" },
					icon: { wall: 30, counter: 0, node: "b" },
					name: { wall: 10, counter: 0, node: "a" },
				},
				itemStamps: {},
			},
			hlc: { wall: 30, counter: 6, node: "~merge:LAS313DK8yJ0hYTksrnJsw" },
			causal: {
				vv: {
					a: { wall: 20, counter: 0, node: "a" },
					b: { wall: 30, counter: 0, node: "b" },
					"~merge:LAS313DK8yJ0hYTksrnJsw": {
						wall: 30,
						counter: 6,
						node: "~merge:LAS313DK8yJ0hYTksrnJsw",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "a" },
					vv: { a: { wall: 20, counter: 0, node: "a" } },
				},
			],
		},
	},
	recoveryCodesUsedMarks: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					vv: {
						a: {
							wall: 20,
							counter: 0,
							node: "a",
						},
					},
				},
				data: {
					id: "e",
					type: "login",
					name: "GitHub",
					urls: [],
					username: "u",
					password: "p",
					customFields: [
						{
							key: "Codes",
							value: "a1\nb2\nc3",
							hidden: true,
							type: "codes",
							used: ["a1"],
						},
					],
					partStampsAt: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					partStamps: {
						credential: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						name: {
							wall: 10,
							counter: 0,
							node: "a",
						},
					},
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 30,
						counter: 0,
						node: "b",
					},
					vv: {
						a: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						b: {
							wall: 30,
							counter: 0,
							node: "b",
						},
					},
				},
				data: {
					id: "e",
					type: "login",
					name: "GitHub",
					urls: [],
					username: "u",
					password: "p",
					customFields: [
						{
							key: "Codes",
							value: "a1\nb2\nc3",
							hidden: true,
							type: "codes",
							used: ["c3"],
						},
					],
					partStampsAt: {
						wall: 30,
						counter: 0,
						node: "b",
					},
					notes: "ny",
					partStamps: {
						credential: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						name: {
							wall: 10,
							counter: 0,
							node: "a",
						},
					},
				},
			},
		],
		output: {
			data: {
				type: "login",
				name: "GitHub",
				urls: [],
				username: "u",
				password: "p",
				customFields: [
					{
						key: "Codes",
						value: "a1\nb2\nc3",
						hidden: true,
						type: "codes",
						used: ["a1", "c3"],
					},
				],
				partStampsAt: {
					wall: 30,
					counter: 6,
					node: "~merge:LAS313DK8yJ0hYTksrnJsw",
				},
				notes: "ny",
				partStamps: {
					credential: {
						wall: 10,
						counter: 0,
						node: "a",
					},
					customFields: {
						wall: 30,
						counter: 0,
						node: "b",
					},
					name: {
						wall: 10,
						counter: 0,
						node: "a",
					},
					notes: {
						wall: 30,
						counter: 0,
						node: "b",
					},
				},
				itemStamps: {},
			},
			hlc: {
				wall: 30,
				counter: 6,
				node: "~merge:LAS313DK8yJ0hYTksrnJsw",
			},
			causal: {
				vv: {
					a: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					b: {
						wall: 30,
						counter: 0,
						node: "b",
					},
					"~merge:LAS313DK8yJ0hYTksrnJsw": {
						wall: 30,
						counter: 6,
						node: "~merge:LAS313DK8yJ0hYTksrnJsw",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 30,
						counter: 0,
						node: "b",
					},
					vv: {
						a: {
							wall: 10,
							counter: 0,
							node: "a",
						},
						b: {
							wall: 30,
							counter: 0,
							node: "b",
						},
					},
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: {
						wall: 20,
						counter: 0,
						node: "a",
					},
					vv: {
						a: {
							wall: 20,
							counter: 0,
							node: "a",
						},
					},
				},
			],
		},
	},
	// Rules version 4: accepted risks both sides changed (docs/accept-risk.md).
	riskAcceptedLaterWins: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "a" },
					vv: { a: { wall: 20, counter: 0, node: "a" } },
				},
				data: {
					id: "e",
					type: "login",
					name: "Bank",
					urls: [],
					username: "u",
					password: "1234",
					partStampsAt: { wall: 20, counter: 0, node: "a" },
					riskAccepted: {
						kinds: ["weak"],
						fingerprint: "03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4",
						at: 20,
					},
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
					},
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
				data: {
					id: "e",
					type: "login",
					name: "Bank",
					urls: [],
					username: "u",
					password: "1234",
					partStampsAt: { wall: 30, counter: 0, node: "b" },
					riskAccepted: {
						kinds: ["breached", "weak"],
						fingerprint: "03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4",
						at: 30,
					},
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
					},
				},
			},
		],
		output: {
			data: {
				type: "login",
				name: "Bank",
				urls: [],
				username: "u",
				password: "1234",
				partStampsAt: { wall: 30, counter: 6, node: "~merge:LAS313DK8yJ0hYTksrnJsw" },
				riskAccepted: {
					kinds: ["breached", "weak"],
					fingerprint: "03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4",
					at: 30,
				},
				partStamps: {
					credential: { wall: 10, counter: 0, node: "a" },
					name: { wall: 10, counter: 0, node: "a" },
					riskAccepted: { wall: 30, counter: 0, node: "b" },
				},
				itemStamps: {},
			},
			hlc: { wall: 30, counter: 6, node: "~merge:LAS313DK8yJ0hYTksrnJsw" },
			causal: {
				vv: {
					a: { wall: 20, counter: 0, node: "a" },
					b: { wall: 30, counter: 0, node: "b" },
					"~merge:LAS313DK8yJ0hYTksrnJsw": {
						wall: 30,
						counter: 6,
						node: "~merge:LAS313DK8yJ0hYTksrnJsw",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "a" },
					vv: { a: { wall: 20, counter: 0, node: "a" } },
				},
			],
		},
	},
	// Rules version 5: a remembered strength score is the device's own work, never a part, so it
	// rides along with the version that comes first and is checked against the password on use.
	strengthIsNotAPart: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "a" },
					vv: { a: { wall: 20, counter: 0, node: "a" } },
				},
				data: {
					id: "e",
					type: "login",
					name: "Bank",
					urls: [],
					username: "u",
					password: "1234",
					partStampsAt: { wall: 20, counter: 0, node: "a" },
					strength: { score: 0, fingerprint: "FP" },
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
					},
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
				data: {
					id: "e",
					type: "login",
					name: "Bank account",
					urls: [],
					username: "u",
					password: "1234",
					partStampsAt: { wall: 30, counter: 0, node: "b" },
					strength: { score: 1, fingerprint: "an-older-password" },
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 30, counter: 0, node: "b" },
					},
				},
			},
		],
		output: {
			data: {
				type: "login",
				name: "Bank account",
				urls: [],
				username: "u",
				password: "1234",
				partStampsAt: { wall: 30, counter: 6, node: "~merge:LAS313DK8yJ0hYTksrnJsw" },
				strength: { score: 1, fingerprint: "an-older-password" },
				partStamps: {
					credential: { wall: 10, counter: 0, node: "a" },
					name: { wall: 30, counter: 0, node: "b" },
				},
				itemStamps: {},
			},
			hlc: { wall: 30, counter: 6, node: "~merge:LAS313DK8yJ0hYTksrnJsw" },
			causal: {
				vv: {
					a: { wall: 20, counter: 0, node: "a" },
					b: { wall: 30, counter: 0, node: "b" },
					"~merge:LAS313DK8yJ0hYTksrnJsw": {
						wall: 30,
						counter: 6,
						node: "~merge:LAS313DK8yJ0hYTksrnJsw",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "a" },
					vv: { a: { wall: 20, counter: 0, node: "a" } },
				},
			],
		},
	},
	websitesReordered: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "a" },
					vv: { a: { wall: 20, counter: 0, node: "a" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://c.test", "https://a.test", "https://b.test"],
					username: "u",
					password: "p",
					notes: "n0",
					tags: ["t1", "t2"],
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
						notes: { wall: 10, counter: 0, node: "a" },
						"order:urls": { wall: 20, counter: 0, node: "a" },
					},
					itemStamps: {
						tags: { t1: { wall: 10, counter: 0, node: "a" } },
						urls: {
							"https://a.test": { wall: 10, counter: 0, node: "a" },
							"https://b.test": { wall: 10, counter: 0, node: "a" },
							"https://c.test": { wall: 10, counter: 0, node: "a" },
						},
					},
					partStampsAt: { wall: 20, counter: 0, node: "a" },
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://a.test", "https://b.test", "https://c.test", "https://d.test"],
					username: "u",
					password: "p",
					notes: "ny",
					tags: ["t1", "t3"],
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
					},
					itemStamps: {
						tags: { t1: { wall: 10, counter: 0, node: "a" } },
						urls: {
							"https://a.test": { wall: 10, counter: 0, node: "a" },
							"https://b.test": { wall: 10, counter: 0, node: "a" },
							"https://c.test": { wall: 10, counter: 0, node: "a" },
						},
					},
					partStampsAt: { wall: 30, counter: 0, node: "b" },
				},
			},
		],
		output: {
			data: {
				type: "login",
				name: "GitHub",
				urls: ["https://c.test", "https://a.test", "https://b.test", "https://d.test"],
				username: "u",
				password: "p",
				notes: "ny",
				tags: ["t1", "t3", "t2"],
				partStamps: {
					credential: { wall: 10, counter: 0, node: "a" },
					name: { wall: 10, counter: 0, node: "a" },
					notes: { wall: 30, counter: 0, node: "b" },
					"order:urls": { wall: 20, counter: 0, node: "a" },
				},
				itemStamps: {
					tags: {
						t1: { wall: 10, counter: 0, node: "a" },
						t3: { wall: 30, counter: 0, node: "b" },
						t2: { wall: 20, counter: 0, node: "a" },
					},
					urls: {
						"https://c.test": { wall: 10, counter: 0, node: "a" },
						"https://a.test": { wall: 10, counter: 0, node: "a" },
						"https://b.test": { wall: 10, counter: 0, node: "a" },
						"https://d.test": { wall: 30, counter: 0, node: "b" },
					},
				},
				partStampsAt: { wall: 30, counter: 6, node: "~merge:LAS313DK8yJ0hYTksrnJsw" },
			},
			hlc: { wall: 30, counter: 6, node: "~merge:LAS313DK8yJ0hYTksrnJsw" },
			causal: {
				vv: {
					a: { wall: 20, counter: 0, node: "a" },
					b: { wall: 30, counter: 0, node: "b" },
					"~merge:LAS313DK8yJ0hYTksrnJsw": {
						wall: 30,
						counter: 6,
						node: "~merge:LAS313DK8yJ0hYTksrnJsw",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "a" },
					vv: { a: { wall: 20, counter: 0, node: "a" } },
				},
			],
		},
	},
	urlMatchesLaterWins: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "a" },
					vv: { a: { wall: 20, counter: 0, node: "a" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com"],
					username: "u",
					password: "p",
					urlMatches: { "https://github.com": "exact" },
					partStampsAt: { wall: 20, counter: 0, node: "a" },
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
						urlMatches: { wall: 20, counter: 0, node: "a" },
					},
					itemStamps: { urls: { "https://github.com": { wall: 10, counter: 0, node: "a" } } },
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 20, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: ["https://github.com"],
					username: "u",
					password: "p",
					urlMatches: { "https://github.com": "startsWith" },
					partStampsAt: { wall: 30, counter: 0, node: "b" },
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
						urlMatches: { wall: 30, counter: 0, node: "b" },
					},
					itemStamps: { urls: { "https://github.com": { wall: 10, counter: 0, node: "a" } } },
				},
			},
		],
		output: {
			data: {
				type: "login",
				name: "GitHub",
				urls: ["https://github.com"],
				username: "u",
				password: "p",
				urlMatches: { "https://github.com": "startsWith" },
				partStampsAt: { wall: 30, counter: 6, node: "~merge:ApdLC25Ys5WPhNUmLOR5og" },
				partStamps: {
					credential: { wall: 10, counter: 0, node: "a" },
					name: { wall: 10, counter: 0, node: "a" },
					urlMatches: { wall: 30, counter: 0, node: "b" },
				},
				itemStamps: { urls: { "https://github.com": { wall: 10, counter: 0, node: "a" } } },
			},
			hlc: { wall: 30, counter: 6, node: "~merge:ApdLC25Ys5WPhNUmLOR5og" },
			causal: {
				vv: {
					a: { wall: 20, counter: 0, node: "a" },
					b: { wall: 30, counter: 0, node: "b" },
					"~merge:ApdLC25Ys5WPhNUmLOR5og": {
						wall: 30,
						counter: 6,
						node: "~merge:ApdLC25Ys5WPhNUmLOR5og",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "b" },
					vv: { a: { wall: 20, counter: 0, node: "a" }, b: { wall: 30, counter: 0, node: "b" } },
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "a" },
					vv: { a: { wall: 20, counter: 0, node: "a" } },
				},
			],
		},
	},
	itemAddedApart: {
		inputs: [
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "p" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, p: { wall: 20, counter: 0, node: "p" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: [],
					username: "u",
					password: "p",
					tags: ["t"],
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
					},
					partStampsAt: { wall: 20, counter: 0, node: "p" },
				},
			},
			{
				envelope: {
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "l" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, l: { wall: 30, counter: 0, node: "l" } },
				},
				data: {
					type: "login",
					name: "GitHub",
					urls: [],
					username: "u",
					password: "p",
					tags: ["t"],
					partStamps: {
						credential: { wall: 10, counter: 0, node: "a" },
						name: { wall: 10, counter: 0, node: "a" },
					},
					partStampsAt: { wall: 30, counter: 0, node: "l" },
				},
			},
		],
		output: {
			data: {
				type: "login",
				name: "GitHub",
				urls: [],
				username: "u",
				password: "p",
				tags: ["t"],
				partStamps: {
					credential: { wall: 10, counter: 0, node: "a" },
					name: { wall: 10, counter: 0, node: "a" },
					'added:["tags","t","p"]': { wall: 20, counter: 0, node: "p" },
				},
				partStampsAt: { wall: 30, counter: 6, node: "~merge:h-ZfiBBQ4_HvX_oCunqF3A" },
				itemStamps: { tags: { t: { wall: 30, counter: 0, node: "l" } } },
			},
			hlc: { wall: 30, counter: 6, node: "~merge:h-ZfiBBQ4_HvX_oCunqF3A" },
			causal: {
				vv: {
					a: { wall: 10, counter: 0, node: "a" },
					l: { wall: 30, counter: 0, node: "l" },
					p: { wall: 20, counter: 0, node: "p" },
					"~merge:h-ZfiBBQ4_HvX_oCunqF3A": {
						wall: 30,
						counter: 6,
						node: "~merge:h-ZfiBBQ4_HvX_oCunqF3A",
					},
				},
			},
			replaces: [
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 30, counter: 0, node: "l" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, l: { wall: 30, counter: 0, node: "l" } },
				},
				{
					id: "e",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 20, counter: 0, node: "p" },
					vv: { a: { wall: 10, counter: 0, node: "a" }, p: { wall: 20, counter: 0, node: "p" } },
				},
			],
		},
	},
};

describe("combine golden vectors", () => {
	it("are pinned to rules version 6", () => {
		expect(COMBINE_RULES_VERSION).toBe(6);
	});

	it.each(Object.entries(CASES))("%s", async (_name, { inputs, output }) => {
		expect(await combineSiblings(inputs as Sibling[])).toEqual(output);
	});
});
