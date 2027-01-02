/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FOREIGN_CREDS_ERROR } from "../../../../backup/config";
import { clearOverrides, setOverride } from "../../../../dev-flags";
import { BackupsNotDeletedError } from "../../../../hooks/useBackup";
import { BackupSection } from "./BackupSection";

const addTarget = vi.hoisted(() => vi.fn(async () => {}));
const updateTarget = vi.hoisted(() => vi.fn(async (_id: string, _input: unknown) => {}));
const backup = vi.hoisted(() => ({
	targets: [] as unknown[],
	folderFor: () => undefined,
	runsWhileLocked: () => false,
	pendingSignIn: null as unknown,
	backupNow: vi.fn(async () => {}),
	connectOAuth: vi.fn(async () => {}),
	settleSignIn: vi.fn(async () => {}),
	deletePasswordOnly: vi.fn(async (_id: string) => {}),
	keepPasswordOnly: vi.fn(async (_id: string) => {}),
}));

vi.mock("../../../../hooks/useBackup", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../../hooks/useBackup")>()),
	useBackup: () => ({ ...backup, runningIds: new Set(), addTarget, updateTarget }),
}));
vi.mock("../../../../hooks/useAutostart", () => ({ useAutostart: () => ({ available: false }) }));
vi.mock("../../../../hooks/usePrefs", () => ({ usePrefs: () => ({ prefs: {}, update: vi.fn() }) }));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

afterEach(() => {
	cleanup();
	clearOverrides();
	backup.targets = [];
	backup.pendingSignIn = null;
	vi.clearAllMocks();
});

it("saves a Fastmail target at the account's own files", async () => {
	render(
		<I18nProvider i18n={i18n}>
			<BackupSection />
		</I18nProvider>,
	);
	fireEvent.click(screen.getByRole("button", { name: /Fastmail/ }));
	fireEvent.change(screen.getByLabelText("Username"), { target: { value: "me@example.com" } });
	fireEvent.change(screen.getByLabelText("Password"), { target: { value: "app-password" } });
	fireEvent.click(screen.getByRole("button", { name: "Save" }));

	await waitFor(() =>
		expect(addTarget).toHaveBeenCalledWith(
			expect.objectContaining({
				providerId: "fastmail",
				serverUrl: "https://myfiles.fastmail.com",
			}),
		),
	);
});

describe("an address that isn't encrypted", () => {
	const mount = () =>
		render(
			<I18nProvider i18n={i18n}>
				<BackupSection />
			</I18nProvider>,
		);
	const fill = (label: string, value: string) =>
		fireEvent.change(screen.getByLabelText(label), { target: { value } });
	const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
	const webdav = (address: string) => {
		mount();
		press(/Other WebDAV/);
		fill("Server URL", address);
		fill("Username", "me");
		fill("Password", "secret");
	};
	const asked = () => screen.queryByRole("button", { name: "Save anyway" });

	it("is saved only after saying so", async () => {
		webdav("http://nas.local:5005/dav");
		press("Save");
		expect(screen.getByText(/anyone on the network can read this password/i)).toBeTruthy();
		expect(addTarget).not.toHaveBeenCalled();
		press("Save anyway");
		await waitFor(() =>
			expect(addTarget).toHaveBeenCalledWith(
				expect.objectContaining({ serverUrl: "http://nas.local:5005/dav" }),
			),
		);
	});

	it("can be backed out of, with the form as it was", () => {
		webdav("http://nas.local:5005/dav");
		press("Save");
		// The question's own Cancel, not the form's.
		press("Cancel");
		expect(asked()).toBeNull();
		expect((screen.getByLabelText("Server URL") as HTMLInputElement).value).toBe(
			"http://nas.local:5005/dav",
		);
		expect(addTarget).not.toHaveBeenCalled();
	});

	it("asks again about an address typed after the question", () => {
		webdav("http://nas.local:5005/dav");
		press("Save");
		fill("Server URL", "http://nas.example/dav");
		expect(asked()).toBeNull();
		press("Save");
		expect(asked()).toBeTruthy();
		expect(addTarget).not.toHaveBeenCalled();
	});

	it.each(["https://nas.local/dav", "http://localhost:8080/dav", "http://127.0.0.1:1900"])(
		"saves %s without asking",
		async (address) => {
			webdav(address);
			press("Save");
			await waitFor(() => expect(addTarget).toHaveBeenCalled());
			expect(asked()).toBeNull();
		},
	);

	it("is asked about for an S3 endpoint too, also when it came with the bucket", async () => {
		mount();
		press(/Other S3-compatible/);
		fill("Bucket", "http://nas.local:9000/vault");
		fill("Access key ID", "id");
		fill("Secret access key", "secret");
		press("Save");
		expect(screen.getByText(/anyone on the network can see and change/i)).toBeTruthy();
		press("Save anyway");
		await waitFor(() =>
			expect(addTarget).toHaveBeenCalledWith(
				expect.objectContaining({ endpoint: "http://nas.local:9000", bucket: "vault" }),
			),
		);
	});

	describe("on a target there already", () => {
		const edit = (serverUrl: string) => {
			const about = { id: "t1", providerId: "webdav", provider: "webdav", frequency: "daily" };
			backup.targets = [{ ...about, keep: 30, serverUrl, creds: { iv: "a", ciphertext: "b" } }];
			mount();
			press("Edit");
		};

		it("is not asked about when only its name changes", async () => {
			edit("http://nas.local:5005/dav");
			fill("Name (optional)", "NAS");
			press("Save");
			await waitFor(() => expect(updateTarget).toHaveBeenCalled());
		});

		it("is asked about when it moves there, or gets a new password", () => {
			edit("https://nas.local/dav");
			fill("Server URL", "http://nas.local/dav");
			fill("Username", "me");
			fill("Password", "secret");
			press("Save");
			expect(asked()).toBeTruthy();
			cleanup();
			edit("http://nas.local:5005/dav");
			fill("Username", "me");
			fill("Password", "new");
			press("Save");
			expect(asked()).toBeTruthy();
			expect(updateTarget).not.toHaveBeenCalled();
		});
	});
});

describe("an action that fails", () => {
	// The desktop's shell rejects with a plain string.
	it.each([new Error("the disk is full"), "the disk is full"])(
		"says why after Back up now, and after settling a sign-in",
		async (cause) => {
			backup.targets = [
				{ id: "t1", providerId: "s3", provider: "s3", frequency: "daily", keep: 30 },
			];
			backup.pendingSignIn = { id: "s1", provider: "dropbox", account: "me@example.com" };
			render(
				<I18nProvider i18n={i18n}>
					<BackupSection />
				</I18nProvider>,
			);
			backup.backupNow.mockRejectedValueOnce(cause);
			fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
			expect(await screen.findAllByText("the disk is full")).toHaveLength(1);
			backup.settleSignIn.mockRejectedValueOnce(cause);
			fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
			await waitFor(() => expect(screen.getAllByText("the disk is full")).toHaveLength(2));
		},
	);
});

describe("credentials the vault can't open", () => {
	const mount = (target: object) => {
		backup.targets = [
			{ id: "t1", frequency: "daily", keep: 30, lastError: FOREIGN_CREDS_ERROR, ...target },
		];
		render(
			<I18nProvider i18n={i18n}>
				<BackupSection />
			</I18nProvider>,
		);
	};

	it("are asked for again where they were typed", () => {
		mount({ providerId: "webdav", provider: "webdav", serverUrl: "https://nas.example/dav" });
		expect(screen.getByText(/Edit the target and enter them again/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
	});

	it("are a sign-in to repeat for a one-click provider", () => {
		mount({ providerId: "dropbox", provider: "dropbox" });
		expect(screen.getByText(/Reconnect the account/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
	});
});

describe("older backups that open with the master password only", () => {
	const mount = (record: object) => {
		setOverride("twoFactor", true);
		const about = { id: "t1", providerId: "s3", provider: "s3", frequency: "daily", keep: 30 };
		backup.targets = [{ ...about, bucket: "b", ...record }];
		render(
			<I18nProvider i18n={i18n}>
				<BackupSection />
			</I18nProvider>,
		);
	};
	const press = async (name: string) => {
		await act(async () => void fireEvent.click(screen.getByRole("button", { name })));
	};
	const two = { snapshots: ["new", "b", "a"], passwordOnly: ["b", "a"] };
	const words = "2 older backups here still open with your master password only.";

	it("are deleted after asking once, and it says how many weren't", async () => {
		mount(two);
		expect(screen.getByText(words)).toBeTruthy();
		await press("Delete them");
		expect(backup.deletePasswordOnly).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Keep" })).toBeNull();
		backup.deletePasswordOnly.mockRejectedValueOnce(new BackupsNotDeletedError(1));
		await press("Delete 2 backups");
		expect(backup.deletePasswordOnly).toHaveBeenCalledWith("t1");
		expect(screen.getByText("1 backup couldn't be deleted.")).toBeTruthy();
	});

	it("can stay", async () => {
		mount(two);
		await press("Keep");
		expect(backup.keepPasswordOnly).toHaveBeenCalledWith("t1");
	});

	it("aren't mentioned when the newest one does too, or there are none", () => {
		mount({ snapshots: ["new", "a"], passwordOnly: ["new", "a"] });
		expect(screen.queryByText(/still open/)).toBeNull();
		cleanup();
		mount({ snapshots: ["new"], passwordOnly: [] });
		expect(screen.queryByText(/still open/)).toBeNull();
		cleanup();
		mount(two);
		act(() => setOverride("twoFactor", false));
		expect(screen.queryByText(/still open/)).toBeNull();
	});
});
