/** @vitest-environment happy-dom */
// Picking a file to import: what the user is told when its parse fails, and a parse that is no
// longer wanted (another file picked, or the screen left) ends and has no say.
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../context/PlatformContext";
import { ParseCrashed } from "../../../import/parse-off-thread";
import type { ImportResult } from "../../../import/types";
import { ImportShell } from "./ImportShell";

const { parseOffThread } = vi.hoisted(() => ({ parseOffThread: vi.fn() }));
vi.mock("../../../import/parse-off-thread", async (importOriginal) => ({
	...(await importOriginal<object>()),
	parseOffThread,
}));
vi.mock("../../../hooks/useVault", async (importOriginal) => ({
	...(await importOriginal<object>()),
	useVault: () => ({
		ready: true,
		hasVault: true,
		isLocked: false,
		vaultOpen: true,
		unlock: vi.fn(),
		switchVault: vi.fn(),
		importEntries: vi.fn(),
		openBrambleFile: vi.fn(),
		entries: [],
		files: [],
		describeFile: vi.fn(),
	}),
}));
vi.mock("../../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({
		activeId: "A",
		selectVault: () => {},
		vaults: [{ id: "A", label: "Personal", createdAt: 1, number: 1 }],
	}),
}));

const platform = {
	target: "chromium",
	shell: { appName: "Bramble" },
	storage: { getMeta: async () => undefined },
	crypto: {},
} as unknown as Platform;

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
beforeEach(() => parseOffThread.mockReset());
afterEach(cleanup);

function renderShell() {
	return render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<ImportShell onClose={() => {}} />
			</PlatformProvider>
		</I18nProvider>,
	);
}

/** Picks a Google Password Manager CSV. */
function pick(view: ReturnType<typeof render>) {
	const row = [...view.container.querySelectorAll("label")].find((l) =>
		l.textContent?.includes("Google Password Manager"),
	);
	const input = row?.querySelector("input[type=file]") as HTMLInputElement;
	const file = new File(["name,url,username,password,note\n"], "export.csv", { type: "text/csv" });
	fireEvent.change(input, { target: { files: [file] } });
}

/** A parse held open: its signal, and a way to end it. */
function held() {
	let fail!: (err: unknown) => void;
	let signal!: AbortSignal;
	parseOffThread.mockImplementationOnce(
		(_p: unknown, _raw: unknown, _ctx: unknown, s: AbortSignal) =>
			new Promise<ImportResult>((_resolve, reject) => {
				signal = s;
				fail = reject;
			}),
	);
	return { fail: (err: unknown) => act(async () => fail(err)), signal: () => signal };
}

it("says only that the file couldn't be read when its parse broke down", async () => {
	parseOffThread.mockRejectedValueOnce(new ParseCrashed("the import worker stopped"));
	pick(renderShell());
	expect(await screen.findByText("Couldn't read this file.")).toBeTruthy();
	expect(screen.queryByText("the import worker stopped")).toBeNull();
});

it("shows a parser's refusal as it is", async () => {
	parseOffThread.mockRejectedValueOnce(new Error("That isn't a Google Password Manager CSV."));
	pick(renderShell());
	expect(await screen.findByText("That isn't a Google Password Manager CSV.")).toBeTruthy();
});

it("ends the first file's parse when a second is picked, and lets only the second speak", async () => {
	const view = renderShell();
	const first = held();
	pick(view);
	await vi.waitFor(() => expect(parseOffThread).toHaveBeenCalledTimes(1));
	const second = held();
	pick(view);
	await vi.waitFor(() => expect(parseOffThread).toHaveBeenCalledTimes(2));
	expect(first.signal().aborted).toBe(true);
	expect(second.signal().aborted).toBe(false);

	await first.fail(new Error("from the first file"));
	expect(screen.queryByText("from the first file")).toBeNull();
	expect(screen.getByText("Reading file…")).toBeTruthy();

	await second.fail(new Error("from the second file"));
	expect(screen.getByText("from the second file")).toBeTruthy();
	expect(screen.queryByText("Reading file…")).toBeNull();
});

it("ends the parse when the screen is left", async () => {
	const view = renderShell();
	const parse = held();
	pick(view);
	await vi.waitFor(() => expect(parseOffThread).toHaveBeenCalledTimes(1));
	view.unmount();
	expect(parse.signal().aborted).toBe(true);
});
