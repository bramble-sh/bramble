/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SshAgentAdapter, SshAgentRequest } from "../../adapters/ssh-agent";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { clearOverrides, setOverride } from "../../dev-flags";
import { SshAgentRequestsProvider } from "../../hooks/useSshAgentRequests";
import { holdLock } from "../entry-save";
import { requestLine, SshAgentRequestLine, SshAgentRequests } from "./SshAgentRequests";

const h = vi.hoisted(() => ({
	isLocked: true,
	activeId: "P" as string | undefined,
	calls: [] as string[],
}));

vi.mock("../../hooks/useVault", () => ({
	useVault: () => ({ isLocked: h.isLocked }),
	useVaultActions: () => ({
		showVault: async (id: string) => void h.calls.push(`show ${id}`),
		switchVault: async (id: string) => void h.calls.push(`switch ${id}`),
	}),
}));
vi.mock("../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({
		activeId: h.activeId,
		vaults: [
			{ id: "P", label: "Personal", createdAt: 1 },
			{ id: "W", label: "Work", createdAt: 2 },
		],
	}),
}));

afterEach(() => {
	cleanup();
	clearOverrides();
});
beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
beforeEach(() => {
	h.isLocked = true;
	h.activeId = "P";
	h.calls = [];
});

function fakeAgent(waiting: SshAgentRequest[] = []) {
	let onRequest: ((r: SshAgentRequest) => void) | null = null;
	let onDone: ((id: string) => void) | null = null;
	const answers: [string, boolean][] = [];
	const shown: (string | null)[] = [];
	const adapter = {
		status: async () => {
			throw new Error("unused");
		},
		set: async () => {
			throw new Error("unused");
		},
		addIncludeLine: async () => {
			throw new Error("unused");
		},
		onRequest: (cb: (r: SshAgentRequest) => void) => {
			onRequest = cb;
			return () => {};
		},
		onDone: (cb: (id: string) => void) => {
			onDone = cb;
			return () => {};
		},
		answer: async (id: string, approve: boolean) => {
			answers.push([id, approve]);
		},
		pending: async () => waiting,
		shown: async (id: string | null) => {
			shown.push(id);
		},
	} satisfies SshAgentAdapter;
	return {
		adapter,
		answers,
		/** The request Rust was last told the unlock screen shows. */
		onScreen: () => shown.at(-1),
		ask: (r: Partial<SshAgentRequest>) =>
			act(() => onRequest?.({ id: "r1", caller: "ssh", mode: "unlock", ...r })),
		done: (id: string) => act(() => onDone?.(id)),
	};
}

function tree(sshAgent?: SshAgentAdapter, unlocking = false) {
	return (
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={{ sshAgent } as unknown as Platform}>
				<SshAgentRequestsProvider>
					<SshAgentRequests />
					<SshAgentRequestLine unlocking={unlocking} />
				</SshAgentRequestsProvider>
			</PlatformProvider>
		</I18nProvider>
	);
}

function mount(sshAgent?: SshAgentAdapter) {
	return render(tree(sshAgent));
}

const deploy = { keyName: "Deploy", purpose: "git" as const };

/** A sentence by its whole text, though names in it sit in elements of their own. */
const sentence = (text: string) => (_: string, el: Element | null) =>
	el?.textContent === text && Array.from(el.children).every((c) => c.textContent !== text);
const names = () => Array.from(document.querySelectorAll("strong")).map((el) => el.textContent);

describe("SSH agent requests", () => {
	it("selects the requested vault while locked", async () => {
		const agent = fakeAgent();
		mount(agent.adapter);
		await agent.ask({ ...deploy, vaultId: "W", vaultName: "Work" });
		await waitFor(() => expect(h.calls).toEqual(["show W"]));
	});

	it("leaves the vault picked while another's open, as in a window still loading it", async () => {
		const agent = fakeAgent([
			{ ...deploy, id: "r0", caller: "ssh", mode: "switch", vaultId: "W", vaultName: "Work" },
		]);
		const { rerender } = mount(agent.adapter);
		await act(async () => {});
		expect(h.calls).toEqual([]);
		h.isLocked = false;
		rerender(tree(agent.adapter));
		expect(await screen.findByText("Open Work?")).toBeTruthy();
	});

	it("shows the line on that vault's unlock screen only", async () => {
		const agent = fakeAgent();
		mount(agent.adapter);
		await agent.ask({ ...deploy, vaultId: "P", vaultName: "Personal" });
		expect(screen.getByText(sentence("ssh wants to sign a git commit with Deploy"))).toBeTruthy();
		cleanup();
		h.activeId = "W";
		const other = fakeAgent();
		mount(other.adapter);
		await other.ask({ ...deploy, vaultId: "P", vaultName: "Personal", id: "r2" });
		expect(screen.queryByText(sentence("ssh wants to sign a git commit with Deploy"))).toBeNull();
	});

	it("a request with no vault shows on any unlock screen", async () => {
		const agent = fakeAgent();
		mount(agent.adapter);
		await agent.ask({ server: "bastion" });
		expect(screen.getByText("bastion wants to use your SSH keys")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(agent.answers).toEqual([["r1", false]]));
		expect(screen.queryByText("bastion wants to use your SSH keys")).toBeNull();
	});

	// Unlocking allows the server on the unlock screen, so Rust hears which request that is.
	it("says which request the unlock screen shows, never one waiting behind it", async () => {
		const agent = fakeAgent();
		mount(agent.adapter);
		await agent.ask({ ...deploy, id: "own", vaultId: "P" });
		await agent.ask({ id: "server", server: "bastion" });
		expect(screen.queryByText("bastion wants to use your SSH keys")).toBeNull();
		expect(agent.onScreen()).toBe("own");
		await agent.done("own");
		expect(screen.getByText("bastion wants to use your SSH keys")).toBeTruthy();
		expect(agent.onScreen()).toBe("server");
		await agent.done("server");
		expect(agent.onScreen()).toBeNull();
	});

	it("says none is shown once another vault is picked, or the unlock screen goes", async () => {
		const agent = fakeAgent();
		const { rerender, unmount } = mount(agent.adapter);
		await agent.ask({ keyName: "Deploy", server: "bastion", vaultId: "P" });
		expect(agent.onScreen()).toBe("r1");
		h.activeId = "W";
		rerender(tree(agent.adapter));
		expect(agent.onScreen()).toBeNull();
		h.activeId = "P";
		rerender(tree(agent.adapter));
		expect(agent.onScreen()).toBe("r1");
		unmount();
		expect(agent.onScreen()).toBeNull();
	});

	it("counts a request that comes up during an unlock only once that has failed", async () => {
		const agent = fakeAgent();
		const { rerender } = mount(agent.adapter);
		rerender(tree(agent.adapter, true));
		await agent.ask({ server: "bastion" });
		expect(screen.getByText("bastion wants to use your SSH keys")).toBeTruthy();
		expect(agent.onScreen()).toBeNull();
		rerender(tree(agent.adapter));
		expect(agent.onScreen()).toBe("r1");
		// One on screen as the next unlock starts still counts through it.
		rerender(tree(agent.adapter, true));
		expect(agent.onScreen()).toBe("r1");
	});

	it("the switch card picks out the key and both vaults", async () => {
		h.isLocked = false;
		const agent = fakeAgent();
		mount(agent.adapter);
		await agent.ask({ ...deploy, mode: "switch", vaultId: "W", vaultName: "Work" });
		expect(names()).toEqual(["Deploy", "Work", "Personal"]);
	});

	it("the switch card doesn't say the open vault will lock when it stays open", async () => {
		h.isLocked = false;
		setOverride("severalVaults", true);
		const agent = fakeAgent();
		mount(agent.adapter);
		await agent.ask({ ...deploy, mode: "switch", vaultId: "W", vaultName: "Work" });
		expect(screen.getByText(sentence("ssh wants to use Deploy from Work."))).toBeTruthy();
		expect(names()).toEqual(["Deploy", "Work"]);
	});

	it("the unlock screen's line picks out the key", async () => {
		const agent = fakeAgent();
		mount(agent.adapter);
		await agent.ask({ ...deploy, vaultId: "P", vaultName: "Personal" });
		expect(names()).toEqual(["Deploy"]);
	});

	it("the switch card opens the key's vault", async () => {
		h.isLocked = false;
		const agent = fakeAgent();
		mount(agent.adapter);
		await agent.ask({ ...deploy, mode: "switch", vaultId: "W", vaultName: "Work" });
		expect(screen.getByText("Open Work?")).toBeTruthy();
		expect(
			screen.getByText(sentence("ssh wants to use Deploy from Work. Personal will lock.")),
		).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Open Work" }));
		await waitFor(() => expect(h.calls).toEqual(["switch W"]));
		expect(agent.answers).toEqual([]);
	});

	it("the switch card lets a running save finish first, and stays if it fails", async () => {
		h.isLocked = false;
		const agent = fakeAgent();
		mount(agent.adapter);
		await agent.ask({ ...deploy, mode: "switch", vaultId: "W", vaultName: "Work" });

		const failing = holdLock();
		fireEvent.click(screen.getByRole("button", { name: "Open Work" }));
		await act(async () => {});
		expect(h.calls).toEqual([]);
		await act(async () => failing(false));
		expect(h.calls).toEqual([]);

		const saving = holdLock();
		fireEvent.click(screen.getByRole("button", { name: "Open Work" }));
		await act(async () => saving(true));
		await waitFor(() => expect(h.calls).toEqual(["switch W"]));
	});

	it("Cancel answers no and leaves the open vault open", async () => {
		h.isLocked = false;
		const agent = fakeAgent();
		mount(agent.adapter);
		await agent.ask({ ...deploy, mode: "switch", vaultId: "W", vaultName: "Work" });
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(agent.answers).toEqual([["r1", false]]));
		expect(h.calls).toEqual([]);
		expect(screen.queryByText("Open Work?")).toBeNull();
	});

	it("the confirm card's Allow answers yes", async () => {
		h.isLocked = false;
		const agent = fakeAgent();
		mount(agent.adapter);
		await agent.ask({ keyName: "Deploy", purpose: "sign-in", mode: "confirm", vaultId: "P" });
		expect(screen.getByText("Allow this use of Deploy?")).toBeTruthy();
		expect(screen.getByText(sentence("ssh wants to sign in to a server with Deploy"))).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Allow" }));
		await waitFor(() => expect(agent.answers).toEqual([["r1", true]]));
	});

	it("the server card names the server", async () => {
		h.isLocked = false;
		const agent = fakeAgent();
		mount(agent.adapter);
		await agent.ask({ mode: "allow-server", server: "bastion.example" });
		expect(screen.getByText("Let bastion.example use your SSH keys?")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Deny" }));
		await waitFor(() => expect(agent.answers).toEqual([["r1", false]]));
	});

	it("a done request disappears", async () => {
		h.isLocked = false;
		const agent = fakeAgent();
		mount(agent.adapter);
		await agent.ask({ keyName: "Deploy", mode: "confirm", vaultId: "P" });
		expect(screen.getByText("Allow this use of Deploy?")).toBeTruthy();
		await agent.done("r1");
		expect(screen.queryByText("Allow this use of Deploy?")).toBeNull();
	});

	it("picks up requests asked before the window opened", async () => {
		const agent = fakeAgent([
			{ id: "r0", caller: "ssh", mode: "unlock", vaultId: "P", keyName: "Deploy", purpose: "git" },
		]);
		mount(agent.adapter);
		expect(
			await screen.findByText(sentence("ssh wants to sign a git commit with Deploy")),
		).toBeTruthy();
	});

	it("picking another vault while locked isn't undone", async () => {
		const agent = fakeAgent();
		const { rerender } = mount(agent.adapter);
		await agent.ask({ ...deploy, vaultId: "W", vaultName: "Work" });
		await waitFor(() => expect(h.calls).toEqual(["show W"]));
		h.activeId = "W";
		rerender(tree(agent.adapter));
		h.activeId = "P";
		rerender(tree(agent.adapter));
		await act(async () => {});
		expect(h.calls).toEqual(["show W"]);
	});

	it("renders nothing without an adapter", () => {
		mount();
		expect(document.body.textContent).toBe("");
	});

	it("words each kind of request", () => {
		const r = (over: Partial<SshAgentRequest>) => {
			const line = requestLine({
				id: "x",
				caller: "git",
				mode: "unlock",
				keyName: "Deploy",
				...over,
			});
			const { container, unmount } = render(<I18nProvider i18n={i18n}>{line}</I18nProvider>);
			const text = container.textContent;
			unmount();
			return text;
		};
		expect(r({ purpose: "git" })).toBe("git wants to sign a git commit with Deploy");
		expect(r({ purpose: "message" })).toBe("git wants to sign a message with Deploy");
		expect(r({ purpose: "sign-in" })).toBe("git wants to sign in to a server with Deploy");
		expect(r({ keyName: undefined, server: "bastion" })).toBe("bastion wants to use your SSH keys");
		expect(r({ server: "bastion" })).toBe("bastion wants to use Deploy");
	});
});
