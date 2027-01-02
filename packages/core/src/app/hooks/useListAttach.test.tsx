/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { useListAttach } from "./useListAttach";

const h = vi.hoisted(() => ({
	toasts: [] as { message: string; variant?: string }[],
	outcome: "kept-encrypted" as string | null,
	pickError: null as unknown,
	attachError: null as unknown,
}));

vi.mock("../../hooks/usePrefs", () => ({
	usePrefs: () => ({ prefs: { scrubFileMetadata: true }, loaded: true, update: vi.fn() }),
}));
vi.mock("../../hooks/useVault", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useVault")>()),
	useVaultState: () => ({ canAttachFiles: true, canPickFiles: true }),
	useVaultActions: () => ({
		attachFile: async () => {
			if (h.attachError) throw h.attachError;
			return h.outcome;
		},
		pickFile: async () => {
			if (h.pickError) throw h.pickError;
			return {
				source: { kind: "path", path: "/tmp/statement.pdf" },
				name: "statement.pdf",
				mime: "application/pdf",
			};
		},
	}),
}));
vi.mock("../hooks/usePopOut", () => ({
	usePopOut: () => ({ canPopOut: false, popOut: () => {} }),
}));
vi.mock("../components/ui/toast", () => ({
	useToast: () => ({
		show: (t: { message: string; variant?: string }) => {
			h.toasts.push(t);
			return h.toasts.length;
		},
		dismiss: () => {},
	}),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => () => Promise.resolve() }));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(() => {
	cleanup();
	h.toasts = [];
	h.pickError = null;
	h.attachError = null;
});

function Probe() {
	const attach = useListAttach();
	return (
		<button type="button" onClick={() => attach?.("e1")}>
			attach
		</button>
	);
}

function attachOne() {
	const platform = { target: "desktop", shell: {} } as unknown as Platform;
	const view = render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<Probe />
			</PlatformProvider>
		</I18nProvider>,
	);
	view.getByRole("button").click();
}

describe("attaching from the list's menu", () => {
	// The desktop's shell rejects with a plain string.
	it.each(["pickError", "attachError"] as const)("says why on a %s", async (step) => {
		h[step] = "the disk is full";
		attachOne();
		await waitFor(() =>
			expect(h.toasts).toContainEqual({ message: "the disk is full", variant: "error" }),
		);
	});

	it("list attach adds an info toast for kept", async () => {
		attachOne();
		await waitFor(() => expect(h.toasts.map((t) => t.message)).toContain("Attached statement.pdf"));
		const kept = h.toasts.find((t) => t.message === "Metadata kept: the file is encrypted.");
		expect(kept?.variant).toBe("info");
		expect(h.toasts.indexOf(kept as never)).toBeGreaterThan(
			h.toasts.findIndex((t) => t.message === "Attached statement.pdf"),
		);
	});
});
