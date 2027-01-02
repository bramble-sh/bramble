/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PasswordReport } from "../entry-modes/types";
import { EntryDetailRoute } from "./EntryDetailRoute";

// The route's part of the password report: its own breach check, a retry when that fails, and
// the other logins sharing the password. Archiving too, which says when it failed. The screen is
// stubbed to capture what it is handed.

const h = vi.hoisted(() => ({
	entries: [] as unknown[],
	setEntriesBreach: vi.fn(async (..._args: unknown[]) => {}),
	setEntriesAcceptedRisks: vi.fn(async (..._args: unknown[]) => {}),
	setEntriesArchived: vi.fn(async (..._args: unknown[]) => {}),
	show: vi.fn(),
	navigate: vi.fn(),
	report: undefined as PasswordReport | undefined,
	setArchived: undefined as ((archived: boolean) => Promise<void>) | undefined,
}));

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => h.navigate,
	useParams: () => ({ entryId: "e" }),
}));
vi.mock("../../hooks/useVault", () => ({
	useVault: () => ({
		entries: h.entries,
		conflicts: new Map(),
		setEntriesBreach: h.setEntriesBreach,
		setEntriesAcceptedRisks: h.setEntriesAcceptedRisks,
		setEntriesArchived: h.setEntriesArchived,
	}),
}));
vi.mock("../components/ui/toast", () => ({ useToast: () => ({ show: h.show }) }));
vi.mock("../../hooks/usePrefs", () => ({
	usePrefs: () => ({ prefs: { breachCheckEnabled: true }, loaded: true }),
}));
vi.mock("../hooks/useDuplicateEntry", () => ({ useDuplicateEntry: () => () => {} }));
vi.mock("../hooks/useRouteBack", () => ({ useRouteBack: () => undefined }));
vi.mock("../hooks/usePopOut", () => ({
	usePopOut: () => ({ popOut: () => {}, canPopOut: false }),
}));
vi.mock("../screens/EntryDetail/EntryDetail", () => ({
	EntryDetail: (props: {
		passwordReport?: PasswordReport;
		onSetArchived: (archived: boolean) => Promise<void>;
	}) => {
		h.report = props.passwordReport;
		h.setArchived = props.onSetArchived;
		return null;
	},
}));

function mount() {
	return render(
		<I18nProvider i18n={i18n}>
			<EntryDetailRoute />
		</I18nProvider>,
	);
}

const login = (id: string, password: string) => ({
	id,
	type: "login",
	name: id,
	urls: [],
	username: "u",
	password,
});

// SHA-1("password") = 5BAA6 1E4C9B93F3F0682250B6CF8331B7EE68FD8
const LEAKED = "1E4C9B93F3F0682250B6CF8331B7EE68FD8:3861493\r\n";

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});
beforeEach(() => {
	vi.clearAllMocks();
	h.report = undefined;
	h.entries = [login("e", "password")];
});

describe("EntryDetailRoute breach check", () => {
	it("says a refused check failed, and a retry that gets through saves the result", async () => {
		const fetch = vi.fn(async () => new Response("Too many requests", { status: 429 }));
		vi.stubGlobal("fetch", fetch);
		mount();
		await waitFor(() => expect(h.report?.breachCheck).toBe("failed"));
		expect(h.setEntriesBreach).not.toHaveBeenCalled();

		fetch.mockImplementation(async () => new Response(LEAKED));
		await act(async () => h.report?.onRetryBreachCheck?.());
		await waitFor(() => expect(h.report?.breachCheck).toBeUndefined());
		expect(h.setEntriesBreach).toHaveBeenCalledWith([
			{ id: "e", password: "password", breach: expect.objectContaining({ leaked: true }) },
		]);
	});

	it("says a check is running until it answers", async () => {
		let answer: (r: Response) => void = () => {};
		const fetch = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
		vi.stubGlobal("fetch", fetch);
		mount();
		await waitFor(() => expect(h.report?.breachCheck).toBe("checking"));
		// The request goes out after the password is hashed; answering before then answers nothing.
		await waitFor(() => expect(fetch).toHaveBeenCalled());
		await act(async () => answer(new Response(LEAKED)));
		await waitFor(() => expect(h.report?.breachCheck).toBeUndefined());
	});
});

describe("EntryDetailRoute shared password", () => {
	it("counts the other live logins with the password, and lists them on request", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("")),
		);
		h.entries = [login("e", "password"), login("f", "password"), login("g", "other")];
		mount();
		await waitFor(() => expect(h.report?.reusedBy).toBe(1));
		h.report?.onShowReused?.();
		expect(h.navigate).toHaveBeenCalledWith({ to: "/vault", search: { samePassword: "e" } });
	});

	it("accepts risks for the password on screen, and takes them off", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("")),
		);
		mount();
		await waitFor(() => expect(h.report).toBeDefined());
		h.report?.onSetAcceptedRisks?.(["weak"]);
		expect(h.setEntriesAcceptedRisks).toHaveBeenCalledWith([
			{ id: "e", password: "password", kinds: ["weak"] },
		]);
		h.report?.onSetAcceptedRisks?.([]);
		expect(h.setEntriesAcceptedRisks).toHaveBeenLastCalledWith([
			{ id: "e", password: "password", kinds: [] },
		]);
	});
});

describe("EntryDetailRoute archiving", () => {
	beforeEach(() => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("")),
		);
		mount();
	});

	it("says nothing when it worked: the screen shows it", async () => {
		await act(async () => h.setArchived?.(true));
		expect(h.setEntriesArchived).toHaveBeenCalledWith(["e"], true);
		expect(h.show).not.toHaveBeenCalled();
	});

	it.each([
		["archive", true, "Couldn't archive this entry. Try again."],
		["restore", false, "Couldn't restore this entry. Try again."],
	])("says it couldn't %s the entry when the save fails", async (_, archived, message) => {
		h.setEntriesArchived.mockRejectedValueOnce("No space left on device (os error 28)");
		await act(async () => h.setArchived?.(archived));
		expect(h.show).toHaveBeenCalledWith({ message, variant: "error" });
	});
});
