/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { type SyncedSettingsAccess, SyncedSettingsContext } from "../../hooks/synced-settings";
import type { FileRecord } from "../../sync";
import type { FileTransferStatus } from "../../sync/transport/blob-sync";
import { deviceNameKey } from "../hooks/useDeviceNames";
import { AttachmentsDetail } from "./attachments";

// The line under an attachment that isn't on this device yet: what the file session says, asked
// once per look for every missing file of the entry.

const h = vi.hoisted(() => ({
	files: [] as FileRecord[],
	held: new Set<string>(),
	status: {} as Record<string, FileTransferStatus>,
	asked: [] as string[][],
	canSaveFiles: false,
	saved: [] as string[],
	fileError: null as unknown,
	scrubPref: true,
	attached: [] as unknown[],
	outcome: null as string | null,
	presented: undefined as "shown" | undefined,
}));

vi.mock("../../hooks/usePrefs", () => ({
	usePrefs: () => ({ prefs: { scrubFileMetadata: h.scrubPref }, loaded: true, update: vi.fn() }),
}));

vi.mock("../../hooks/useVault", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useVault")>()),
	useVaultState: () => ({
		files: h.files,
		canAttachFiles: true,
		canOpenFiles: true,
		canSaveFiles: h.canSaveFiles,
		canPickFiles: false,
	}),
	useVaultActions: () => actions,
}));

const actions = {
	hasFile: async (r: FileRecord) => h.held.has(r.hash),
	fileStatus: async (hashes: string[]) => {
		h.asked.push(hashes);
		return h.status;
	},
	describeFile: async () => ({ name: "passport.pdf", mime: "application/pdf" }),
	openFile: async () => {
		if (h.fileError) throw h.fileError;
		return h.presented;
	},
	saveFile: async (r: FileRecord) => {
		h.saved.push(r.hash);
		if (h.fileError) throw h.fileError;
		return true;
	},
	detachFile: async () => {
		if (h.fileError) throw h.fileError;
	},
	attachFile: async (input: unknown) => {
		h.attached.push(input);
		if (h.fileError) throw h.fileError;
		return h.outcome;
	},
	pickFile: async () => null,
};

const navigate = vi.fn();
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => navigate,
}));

vi.mock("../hooks/usePopOut", () => ({
	usePopOut: () => ({ canPopOut: false, popOut: () => {} }),
}));

const platformFor = (target: string, paired?: boolean) =>
	({
		target,
		shell: {},
		desktopLink:
			paired === undefined ? undefined : { status: async () => ({ paired, permitted: true }) },
	}) as unknown as Platform;

const LAPTOP = { id: "node-laptop", label: "Laptop" };
const STAMP = { wall: 5, counter: 0, node: "phone" };

const record = (n: number): FileRecord =>
	({
		id: `f${n}`,
		entryId: "e1",
		hash: String(n).repeat(64),
		size: 1000,
		hlc: { wall: n, counter: 0, node: "x" },
	}) as unknown as FileRecord;

function mount(target = "chromium", paired?: boolean) {
	return render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platformFor(target, paired)}>
				<AttachmentsDetail entryId="e1" />
			</PlatformProvider>
		</I18nProvider>,
	);
}

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

beforeEach(() => {
	h.files = [record(1)];
	h.held = new Set();
	h.status = {};
	h.asked = [];
	h.canSaveFiles = false;
	h.saved = [];
	h.fileError = null;
	h.scrubPref = true;
	h.attached = [];
	h.outcome = null;
	h.presented = undefined;
	navigate.mockClear();
});

// #217: Android's share sheet has no reliable "save to device", so it gets a Save of its own.
describe("saving an attachment", () => {
	it("offers Save where the platform can save, and saves that file", async () => {
		h.held = new Set([record(1).hash]);
		h.canSaveFiles = true;
		mount("android");
		(await screen.findByRole("button", { name: "Save attachment" })).click();
		await waitFor(() => expect(h.saved).toEqual([record(1).hash]));
	});

	// Android's save dialog opens one at a time, and only for an app on screen. A Save it turns
	// away says why under the file, as a failed copy does, rather than nothing at all.
	it("says why under the file when a Save fails, and can be tried again", async () => {
		h.held = new Set([record(1).hash]);
		h.canSaveFiles = true;
		h.fileError = new Error("Another save dialog was already open. Try again.");
		mount("android");
		const save = await screen.findByRole("button", { name: "Save attachment" });
		fireEvent.click(save);
		expect(
			await screen.findByText("Another save dialog was already open. Try again."),
		).toBeTruthy();
		await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
	});

	it("offers no Save elsewhere", async () => {
		h.held = new Set([record(1).hash]);
		mount("ios");
		expect(await screen.findByRole("button", { name: "Open attachment" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Save attachment" })).toBeNull();
	});

	it("offers no Save for a file that hasn't arrived", async () => {
		h.canSaveFiles = true;
		mount("android");
		await waitFor(() => expect(h.asked.length).toBeGreaterThan(0));
		expect(screen.queryByRole("button", { name: "Save attachment" })).toBeNull();
	});
});

afterEach(cleanup);

// The desktop opens only documents and pictures itself; anything else it shows in its folder.
describe("opening an attachment", () => {
	it("says so when the file was shown in its folder instead", async () => {
		h.held = new Set([record(1).hash]);
		h.presented = "shown";
		mount("desktop");
		fireEvent.click(await screen.findByRole("button", { name: "Open attachment" }));
		expect((await screen.findByRole("status")).textContent).toBe("Shown in its folder");
	});

	it("says nothing when it opened", async () => {
		h.held = new Set([record(1).hash]);
		mount("desktop");
		fireEvent.click(await screen.findByRole("button", { name: "Open attachment" }));
		await waitFor(() =>
			expect(screen.getByRole("button", { name: "Open attachment" })).not.toHaveProperty(
				"disabled",
				true,
			),
		);
		expect(screen.queryByText("Shown in its folder")).toBeNull();
	});
});

describe("a file not on this device yet", () => {
	const H = record(1).hash;

	it.each([
		[
			{ state: "downloading", from: LAPTOP, received: 40, size: 100 },
			"Downloading from Laptop, 40%",
		],
		[{ state: "downloading", from: null, received: 1, size: 3 }, "Downloading, 33%"],
		[{ state: "queued", from: LAPTOP }, "Laptop has it. Coming next."],
		[{ state: "retrying", from: null }, "A device has it. Trying again shortly."],
		[{ state: "unreachable" }, "A device is online but can't connect to this one."],
		[{ state: "not-on-connected" }, "None of your connected devices has it yet."],
		[{ state: "desktop-only" }, "This browser gets files only from the Bramble desktop app."],
	] as [FileTransferStatus, string][])("says %o as %s", async (status, line) => {
		h.status = { [H]: status };
		mount();
		expect(await screen.findByText(line)).toBeTruthy();
	});

	it("calls the device by the name it was given in the group", async () => {
		h.status = { [H]: { state: "queued", from: LAPTOP } };
		const named: SyncedSettingsAccess = {
			settings: { [deviceNameKey(LAPTOP.id)]: { hlc: STAMP, value: "Work laptop" } },
			ready: true,
			set: async () => {},
		};
		render(
			<I18nProvider i18n={i18n}>
				<PlatformProvider platform={platformFor("chromium")}>
					<SyncedSettingsContext.Provider value={named}>
						<AttachmentsDetail entryId="e1" />
					</SyncedSettingsContext.Provider>
				</PlatformProvider>
			</I18nProvider>,
		);
		expect(await screen.findByText("Work laptop has it. Coming next.")).toBeTruthy();
	});

	it("never shows 100% before the file is whole", async () => {
		h.status = { [H]: { state: "downloading", from: null, received: 100, size: 100 } };
		mount();
		expect(await screen.findByText("Downloading, 99%")).toBeTruthy();
	});

	it("says only that it isn't here yet where there is no session to ask", async () => {
		mount();
		expect(
			await screen.findByText("Not on this device yet. Waiting for a device that has it."),
		).toBeTruthy();
	});

	it("is asked about in one request for every missing file, and only the missing ones", async () => {
		h.files = [record(1), record(2), record(3)];
		h.held = new Set([record(2).hash]);
		mount();
		await waitFor(() => expect(h.asked.length).toBeGreaterThan(0));
		expect(h.asked[0]).toEqual([record(1).hash, record(3).hash]);
	});

	it("isn't asked about at all once every file is here", async () => {
		h.held = new Set([H]);
		mount();
		expect(await screen.findByRole("button", { name: "Open attachment" })).toBeTruthy();
		expect(h.asked).toEqual([]);
	});
});

// Firefox adds files only through the desktop link (flags.ts, `addFiles`): until it is linked, a
// file attached there might never reach another device. It says so where the files are, rather
// than leaving the section out.
describe("Firefox, which adds files only once linked to the desktop app", () => {
	const LINK_FIRST = { name: "Link the desktop app to attach files" };
	const linkFirst = () => screen.queryByRole("button", LINK_FIRST);

	it("unlinked, still lists and opens the entry's files, and says how to attach more", async () => {
		h.held = new Set([record(1).hash]);
		mount("firefox", false);
		expect(await screen.findByRole("button", { name: "Open attachment" })).toBeTruthy();
		expect(screen.queryByText("Attach a file")).toBeNull();
		expect(await screen.findByRole("button", LINK_FIRST)).toBeTruthy();
	});

	it("unlinked, shows the section for an entry without files, and the way to the link", async () => {
		h.files = [];
		mount("firefox", false);
		fireEvent.click(await screen.findByRole("button", LINK_FIRST));
		expect(screen.getByText("Attachments")).toBeTruthy();
		expect(navigate).toHaveBeenCalledWith({
			to: "/settings",
			search: { tab: "sync", page: "desktop" },
		});
	});

	it("without a desktop link at all, offers no attach and no way to one", async () => {
		h.held = new Set([record(1).hash]);
		mount("firefox");
		expect(await screen.findByRole("button", { name: "Open attachment" })).toBeTruthy();
		expect(screen.queryByText("Attach a file")).toBeNull();
		expect(linkFirst()).toBeNull();
	});

	it("without a desktop link at all, draws nothing for an entry without files", () => {
		h.files = [];
		const { container } = mount("firefox");
		expect(container.textContent).toBe("");
	});

	it("linked, offers attach like any other browser", async () => {
		h.files = [];
		mount("firefox", true);
		expect(await screen.findByText("Attach a file")).toBeTruthy();
		expect(linkFirst()).toBeNull();
	});
});

const pick = async () => {
	const input = (await waitFor(() => {
		const found = document.querySelector('input[type="file"]');
		if (!found) throw new Error("no file input yet");
		return found;
	})) as HTMLInputElement;
	const file = new File(["x"], "photo.jpg", { type: "image/jpeg" });
	Object.defineProperty(input, "files", { value: [file], configurable: true });
	fireEvent.change(input);
};

// The desktop's shell rejects with a plain string.
describe("a file action refused with a plain string", () => {
	it.each(["Open attachment", "Save attachment", "Remove attachment", "Attach a file"])(
		"says why after %s",
		async (action) => {
			h.held = new Set([record(1).hash]);
			h.canSaveFiles = true;
			h.fileError = "the disk is full";
			mount("desktop");
			if (action === "Attach a file") await pick();
			else fireEvent.click(await screen.findByRole("button", { name: action }));
			if (action === "Remove attachment") {
				fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
			}
			expect(await screen.findByText("the disk is full")).toBeTruthy();
		},
	);
});

describe("scrubbing metadata on attach", () => {
	it("attach sends the pref", async () => {
		for (const pref of [false, true]) {
			h.scrubPref = pref;
			h.attached = [];
			mount();
			await pick();
			await waitFor(() => expect(h.attached).toHaveLength(1));
			expect(h.attached[0]).toMatchObject({ scrub: pref, name: "photo.jpg" });
			cleanup();
		}
	});

	it("kept outcomes show their line under the button", async () => {
		const lines: Record<string, string | null> = {
			"kept-signed": "Metadata kept: the file is signed.",
			"kept-encrypted": "Metadata kept: the file is encrypted.",
			"kept-unreadable": "Metadata kept: couldn't read the file.",
			"kept-unsupported": "Metadata kept: this file type isn't supported yet.",
			scrubbed: null,
			clean: null,
			"not-applicable": null,
		};
		for (const [outcome, line] of Object.entries(lines)) {
			h.outcome = outcome;
			h.attached = [];
			mount();
			await pick();
			await waitFor(() => expect(h.attached).toHaveLength(1));
			if (line) {
				const shown = await screen.findByText(line);
				expect(shown.className).not.toContain("destructive");
			} else {
				await waitFor(() => expect(screen.getByText("Attach a file")).toBeTruthy());
				expect(screen.queryByText(/Metadata kept/)).toBeNull();
			}
			cleanup();
		}
	});
});
