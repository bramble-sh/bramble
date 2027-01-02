/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../context/PlatformContext";
import canvasIcons from "../../../entry-icons/canvas-icons.fixture.json";
import type { EntryData } from "../../../hooks/useVault";
import { EntryForm } from "./EntryForm";

const vault = vi.hoisted(() => ({ entries: [] as unknown[] }));
vi.mock("../../../hooks/useVault", () => ({ useVaultState: () => vault }));
vi.mock("../../hooks/usePopOut", () => ({
	usePopOut: () => ({ canPopOut: false, popOut: () => {} }),
}));
const encodeIcon = vi.hoisted(() => vi.fn());
vi.mock("../../../entry-icons/encode", async (actual) => ({
	...(await actual<typeof import("../../../entry-icons/encode")>()),
	encodeIcon,
}));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vault.entries = [];
});

function renderForm(onSave: () => Promise<void>, pendingNativeCalls?: () => string[]) {
	const platform = { shell: { pendingNativeCalls } } as unknown as Platform;
	const wrapper = ({ children }: { children: ReactNode }) => (
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>{children}</PlatformProvider>
		</I18nProvider>
	);
	render(<EntryForm type="note" submitLabel="Save note" onBack={() => {}} onSave={onSave} />, {
		wrapper,
	});
}

describe("EntryForm: a save that doesn't finish", () => {
	it("says so after 15 seconds, with the native calls it is waiting on", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		renderForm(
			() => new Promise<void>(() => {}),
			() => ["NativeWebRTC.send 42s"],
		);

		fireEvent.click(screen.getByRole("button", { name: "Save note" }));
		await screen.findByRole("button", { name: "Saving…" });
		expect(screen.queryByText(/taking longer than it should/)).toBeNull();

		await act(() => vi.advanceTimersByTimeAsync(15_000));
		expect(screen.getByText(/taking longer than it should/)).toBeTruthy();
		expect(screen.getByText("NativeWebRTC.send 42s")).toBeTruthy();
	});

	it("shows nothing for a save that finishes in time", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const onSave = vi.fn(async () => {});
		renderForm(onSave, () => ["NativeWebRTC.send 42s"]);

		fireEvent.click(screen.getByRole("button", { name: "Save note" }));
		await vi.waitFor(() => expect(onSave).toHaveBeenCalled());
		await act(() => vi.advanceTimersByTimeAsync(20_000));
		expect(screen.queryByText(/taking longer than it should/)).toBeNull();
	});
});

describe("EntryForm: a save that fails", () => {
	// The desktop's shell rejects with a plain string.
	it.each([new Error("disk full"), "disk full"])("says why", async (cause) => {
		renderForm(() => Promise.reject(cause));
		fireEvent.click(screen.getByRole("button", { name: "Save note" }));
		expect(await screen.findByText("disk full")).toBeTruthy();
	});
});

describe("EntryForm: a card's brand", () => {
	// Imported as Interac, whose debit numbers start with a 4 like Visa's.
	const interac = {
		type: "card",
		name: "Debit",
		cardholderName: "",
		number: "4506 0000 0000 0001",
		brand: "Interac",
		expMonth: "",
		expYear: "",
		cvv: "",
	} as EntryData;

	function editCard(onSave: (data: EntryData) => Promise<void>) {
		render(
			<I18nProvider i18n={i18n}>
				<PlatformProvider platform={{ shell: {} } as unknown as Platform}>
					<EntryForm
						type="card"
						initialEntry={interac}
						submitLabel="Save card"
						onBack={() => {}}
						onSave={onSave}
					/>
				</PlatformProvider>
			</I18nProvider>,
		);
	}

	it("stays as saved when the number doesn't change", async () => {
		const onSave = vi.fn(async (_: EntryData) => {});
		editCard(onSave);
		fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Chequing" } });
		fireEvent.click(screen.getByRole("button", { name: "Save card" }));
		await vi.waitFor(() => expect(onSave).toHaveBeenCalled());
		expect(onSave.mock.calls[0]?.[0]).toMatchObject({ name: "Chequing", brand: "Interac" });
	});

	it("follows a new number", async () => {
		const onSave = vi.fn(async (_: EntryData) => {});
		editCard(onSave);
		fireEvent.change(screen.getByLabelText("Card number"), {
			target: { value: "5555 5555 5555 4444" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save card" }));
		await vi.waitFor(() => expect(onSave).toHaveBeenCalled());
		expect(onSave.mock.calls[0]?.[0]).toMatchObject({ brand: "Mastercard" });
	});
});

describe("EntryForm: the entry's icon", () => {
	const note = (icon?: unknown) => ({ type: "note", name: "Code", notes: "", icon }) as EntryData;

	async function save(initialEntry: EntryData, act: () => void | Promise<void> = () => {}) {
		const onSave = vi.fn(async (_: EntryData) => {});
		render(
			<I18nProvider i18n={i18n}>
				<PlatformProvider platform={{ shell: {} } as unknown as Platform}>
					<EntryForm
						type="note"
						initialEntry={initialEntry}
						submitLabel="Save note"
						onBack={() => {}}
						onSave={onSave}
					/>
				</PlatformProvider>
			</I18nProvider>,
		);
		await act();
		fireEvent.click(screen.getByRole("button", { name: "Save note" }));
		await vi.waitFor(() => expect(onSave).toHaveBeenCalled());
		return onSave.mock.calls[0]![0];
	}

	const openPicker = () => fireEvent.click(screen.getByRole("button", { name: "Change icon" }));
	const set = () => fireEvent.click(screen.getByRole("button", { name: "Set" }));
	const dropZone = () => screen.getByLabelText("Drop an image here, or choose one");

	it("sits beside the name field", () => {
		render(
			<I18nProvider i18n={i18n}>
				<PlatformProvider platform={{ shell: {} } as unknown as Platform}>
					<EntryForm type="note" onBack={() => {}} onSave={async () => {}} />
				</PlatformProvider>
			</I18nProvider>,
		);
		const row = screen.getByRole("button", { name: "Change icon" }).parentElement?.parentElement;
		expect(row?.contains(screen.getByLabelText("Title"))).toBe(true);
	});

	it("saves a built-in icon picked from the collection", async () => {
		const saved = await save(note(), () => {
			openPicker();
			fireEvent.click(screen.getByRole("button", { name: "Built-in" }));
			// The whole collection shows before anything is typed.
			expect(screen.getByRole("radio", { name: "github.com" })).toBeTruthy();
			fireEvent.change(screen.getByLabelText("Search icons"), { target: { value: "gitlab" } });
			fireEvent.click(screen.getByRole("radio", { name: "gitlab.com" }));
			set();
		});
		expect(saved.icon).toEqual({ source: "builtin", key: "gitlab.com" });
	});

	it("saves an uploaded image, re-encoded", async () => {
		encodeIcon.mockResolvedValueOnce({ type: "image/png", data: "AAAA" });
		const saved = await save(note(), async () => {
			openPicker();
			const file = new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" });
			fireEvent.change(dropZone(), { target: { files: [file] } });
			// Said aloud, as the focus is still on the box.
			await screen.findByText("Your image", { selector: "[role=status]" });
			set();
		});
		expect(encodeIcon).toHaveBeenCalledWith(expect.objectContaining({ name: "logo.svg" }));
		expect(saved.icon).toEqual({ source: "user", type: "image/png", data: "AAAA" });
	});

	it("takes an image dropped on the box", async () => {
		encodeIcon.mockResolvedValueOnce({ type: "image/webp", data: "BBBB" });
		const saved = await save(note(), async () => {
			openPicker();
			const file = new File(["x"], "logo.png", { type: "image/png" });
			const label = dropZone().closest("label") as HTMLElement;
			fireEvent.drop(label, { dataTransfer: { files: [file] } });
			await screen.findByText("Your image", { selector: "[role=status]" });
			set();
		});
		expect(saved.icon).toEqual({ source: "user", type: "image/webp", data: "BBBB" });
	});

	it("changes nothing until Set", async () => {
		const saved = await save(note({ source: "builtin", key: "github.com" }), () => {
			openPicker();
			fireEvent.click(screen.getByRole("radio", { name: "gitlab.com" }));
			fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
		});
		expect(saved.icon).toEqual({ source: "builtin", key: "github.com" });
	});

	it("says why an image can't be used, and keeps the icon it had", async () => {
		const { IconUploadError } = await import("../../../entry-icons/encode");
		encodeIcon.mockRejectedValueOnce(new IconUploadError("too-detailed"));
		const saved = await save(note({ source: "builtin", key: "github.com" }), async () => {
			openPicker();
			fireEvent.click(screen.getByRole("button", { name: "Upload" }));
			const file = new File(["x"], "photo.png", { type: "image/png" });
			fireEvent.change(dropZone(), { target: { files: [file] } });
			expect((await screen.findByRole("alert")).textContent).toMatch(/too much detail/);
			expect((screen.getByRole("button", { name: "Set" }) as HTMLButtonElement).disabled).toBe(
				true,
			);
		});
		expect(saved.icon).toEqual({ source: "builtin", key: "github.com" });
	});

	it("keeps an icon the form didn't touch, automatic ones too", async () => {
		const fetched = { source: "fetched", type: "image/png", data: "BBBB" };
		const saved = await save(note(fetched), () => {
			openPicker();
			// Nothing to remove: it is already automatic.
			expect(screen.queryByRole("button", { name: "Remove image" })).toBeNull();
			fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
		});
		expect(saved.icon).toEqual(fetched);
	});

	it("clears the user's icon on Remove image", async () => {
		const saved = await save(
			note({ source: "user", type: "image/png", data: "AAAA" }),
			async () => {
				openPicker();
				fireEvent.click(screen.getByRole("button", { name: "Remove image" }));
				// The button goes, so focus moves on to Set rather than dropping to the page.
				expect(screen.getByText("No image", { selector: "[role=status]" })).toBeTruthy();
				const setButton = screen.getByRole("button", { name: "Set" });
				await vi.waitFor(() => expect(document.activeElement).toBe(setButton));
				set();
			},
		);
		// Present but undefined, so saving the edit clears the stored icon.
		expect(saved).toHaveProperty("icon", undefined);
	});

	it("is a dialog named by its title", async () => {
		await save(note(), () => {
			openPicker();
			expect(screen.getByRole("dialog", { name: "Icon" })).toBeTruthy();
			fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
		});
	});

	it("is one Tab stop in the icons, and the arrow keys pick", async () => {
		let second: string | undefined;
		const saved = await save(note({ source: "builtin", key: "github.com" }), () => {
			openPicker();
			const radios = screen.getAllByRole("radio");
			// The picked one is where Tab lands; the rest are reached with the arrows.
			expect(radios.filter((r) => r.tabIndex === 0)).toEqual([
				screen.getByRole("radio", { name: "github.com" }),
			]);
			const first = radios[0] as HTMLElement;
			const last = radios.at(-1) as HTMLElement;
			fireEvent.keyDown(screen.getByRole("radio", { name: "github.com" }), { key: "End" });
			expect(last.getAttribute("aria-checked")).toBe("true");
			expect(document.activeElement).toBe(last);
			fireEvent.keyDown(last, { key: "Home" });
			expect(first.getAttribute("aria-checked")).toBe("true");
			fireEvent.keyDown(first, { key: "ArrowRight" });
			expect(document.activeElement).toBe(radios[1]);
			second = (radios[1] as HTMLElement).dataset.key;
			set();
		});
		expect(saved.icon).toEqual({ source: "builtin", key: second });
	});

	it("says how many icons match the search", async () => {
		await save(note(), () => {
			openPicker();
			fireEvent.click(screen.getByRole("button", { name: "Built-in" }));
			const search = screen.getByLabelText("Search icons");
			fireEvent.change(search, { target: { value: "gitlab" } });
			expect(screen.getByText(/^\d+ icons?$/, { selector: "[role=status]" })).toBeTruthy();
			fireEvent.change(search, { target: { value: "no such icon anywhere" } });
			expect(
				screen.getByText("No built-in icon matches.", { selector: "[role=status]" }),
			).toBeTruthy();
			fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
		});
	});

	describe("already in the vault", () => {
		const png = { type: "image/png", data: canvasIcons["chromium-png-opaque-32"].data };
		const webp = { type: "image/webp", data: canvasIcons["firefox-webp-opaque"].data };
		const inVault = (...icons: [name: string, icon: unknown][]) => {
			vault.entries = icons.map(([name, icon], i) => ({ id: `${i}`, type: "note", name, icon }));
		};
		const openTab = () => {
			openPicker();
			fireEvent.click(screen.getByRole("button", { name: "In this vault" }));
		};
		const isPicked = (radio: HTMLElement) => radio.getAttribute("aria-checked") === "true";
		const cancel = () =>
			fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));

		it("is copied to this entry as the user's own, a fetched one too", async () => {
			inVault(["Panel", { source: "fetched", ...png }], ["Router", { source: "user", ...webp }]);
			const saved = await save(note(), () => {
				openTab();
				fireEvent.click(screen.getByRole("radio", { name: "Panel" }));
				expect(isPicked(screen.getByRole("radio", { name: "Panel" }))).toBe(true);
				expect(within(screen.getByRole("dialog")).getByText("Your image")).toBeTruthy();
				set();
			});
			expect(saved.icon).toEqual({ source: "user", ...png });
		});

		it("shows once however many entries use it, and is found by any of their names", async () => {
			const icon = { source: "user", ...png };
			inVault(["Alpha", icon], ["Beta", icon], ["Gamma", icon], ["Delta", icon]);
			await save(note(), () => {
				openTab();
				expect(screen.getByRole("radio").getAttribute("aria-label")).toBe("Alpha, Beta, 2 more");
				const search = screen.getByLabelText("Search by entry name");
				fireEvent.change(search, { target: { value: "gam" } });
				expect(screen.getByRole("radio").getAttribute("aria-label")).toBe("Gamma, Alpha, 2 more");
				fireEvent.change(search, { target: { value: "router" } });
				expect(screen.queryByRole("radio")).toBeNull();
				expect(
					screen.getByText("No icon in this vault matches.", { selector: "[role=status]" }),
				).toBeTruthy();
				cancel();
			});
		});

		it("marks the image the entry has, not one it only fetched", async () => {
			inVault(["Panel", { source: "fetched", ...png }], ["Router", { source: "user", ...webp }]);
			await save(note({ source: "user", ...webp }), () => {
				openTab();
				const picked = screen.getAllByRole("radio").filter(isPicked);
				expect(picked).toEqual([screen.getByRole("radio", { name: "Router" })]);
				cancel();
			});
			cleanup();
			await save(note({ source: "fetched", ...png }), () => {
				openTab();
				expect(screen.getAllByRole("radio").some(isPicked)).toBe(false);
				cancel();
			});
		});

		it("says so when the vault has none", async () => {
			inVault(["GitHub", { source: "builtin", key: "github.com" }]);
			await save(note(), () => {
				openTab();
				expect(screen.getByText("No images in this vault yet.")).toBeTruthy();
				expect(screen.queryByLabelText("Search by entry name")).toBeNull();
				cancel();
			});
		});
	});
});
