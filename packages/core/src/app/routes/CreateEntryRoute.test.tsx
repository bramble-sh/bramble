/** @vitest-environment happy-dom */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CreateEntryRoute } from "./CreateEntryRoute";

// Where a new item's save leaves to. The form is stubbed.

interface FormProps {
	onSave: (data: unknown) => Promise<void>;
	onSaved: () => void;
	onBack: () => void;
}

const h = vi.hoisted(() => ({
	entries: [] as { id: string }[],
	addEntry: vi.fn(async (_data: unknown): Promise<string | undefined> => "new"),
	form: null as null | FormProps,
	back: vi.fn(),
	navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => h.navigate,
	useParams: () => ({ type: "note" }),
}));
vi.mock("../../context/PlatformContext", () => ({ usePlatform: () => ({ shell: {} }) }));
vi.mock("../../hooks/useVault", () => ({
	useVaultActions: () => ({ addEntry: h.addEntry }),
	useVaultState: () => ({ entries: h.entries }),
}));
vi.mock("../../hooks/usePrefs", () => ({ usePrefs: () => ({ prefs: {} }) }));
vi.mock("../hooks/usePopOut", () => ({
	usePopOut: () => ({ registerDraftGetter: () => {}, takeInitialDraft: () => undefined }),
}));
vi.mock("../hooks/useRouteBack", () => ({ useRouteBack: () => h.back }));
vi.mock("../entry-modes", () => ({ isKnownEntryType: () => true }));
vi.mock("../screens/CreateEntry/EntryForm", () => ({
	EntryForm: (props: FormProps) => {
		h.form = props;
		return null;
	},
}));

const save = () =>
	act(async () => {
		await h.form?.onSave({ type: "note", name: "n", notes: "" });
		h.form?.onSaved();
	});

beforeEach(() => {
	h.entries = [{ id: "old" }];
	h.form = null;
	vi.clearAllMocks();
});
afterEach(cleanup);

it("opens the new item once the vault shows it, in the form's place in history", async () => {
	const view = render(<CreateEntryRoute />);
	await save();
	expect(h.navigate).not.toHaveBeenCalled();

	h.entries = [{ id: "old" }, { id: "new" }];
	view.rerender(<CreateEntryRoute />);
	expect(h.navigate).toHaveBeenCalledExactlyOnceWith({
		to: "/vault/$entryId",
		params: { entryId: "new" },
		search: true,
		replace: true,
	});
});

it("goes to the list when the item went to a vault no longer on screen", async () => {
	h.addEntry.mockResolvedValueOnce(undefined);
	render(<CreateEntryRoute />);
	await save();
	expect(h.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/vault" });
});

it("Cancel goes back", () => {
	render(<CreateEntryRoute />);
	h.form?.onBack();
	expect(h.back).toHaveBeenCalledOnce();
	expect(h.navigate).not.toHaveBeenCalled();
});
