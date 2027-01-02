import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from "react";
import type { SshAgentRequest } from "../adapters/ssh-agent";
import { usePlatform } from "../context/PlatformContext";

interface SshAgentRequests {
	/** The request on screen: the oldest one not yet answered or finished. */
	current: SshAgentRequest | null;
	answer(approve: boolean): Promise<void>;
	/** Tell the agent which request's line the unlock screen has up, or that none is. */
	shown(id: string | null): void;
}

const Context = createContext<SshAgentRequests>({
	current: null,
	answer: async () => {},
	shown: () => {},
});

/** One queue of the agent's requests for the whole window, so the cards and the unlock screen's
 * line see the same one, whichever mounted first. See docs/ssh-agent.md. */
export function SshAgentRequestsProvider({ children }: { children: ReactNode }) {
	const { sshAgent } = usePlatform();
	const [queue, setQueue] = useState<SshAgentRequest[]>([]);

	useEffect(() => {
		if (!sshAgent) return;
		const stopRequests = sshAgent.onRequest((r) =>
			setQueue((q) => [...q.filter((x) => x.id !== r.id), r]),
		);
		const stopDone = sshAgent.onDone((id) => setQueue((q) => q.filter((x) => x.id !== id)));
		// A window opened (or rebuilt) after a request was asked never got its event.
		void sshAgent
			.pending()
			.then((waiting) =>
				setQueue((q) => [...waiting.filter((w) => !q.some((x) => x.id === w.id)), ...q]),
			)
			.catch(() => {});
		return () => {
			stopRequests();
			stopDone();
		};
	}, [sshAgent]);

	const current = queue[0] ?? null;
	const answer = useCallback(
		async (approve: boolean) => {
			if (!sshAgent || !current) return;
			setQueue((q) => q.filter((x) => x.id !== current.id));
			await sshAgent.answer(current.id, approve);
		},
		[sshAgent, current],
	);

	const shown = useCallback(
		(id: string | null) => void sshAgent?.shown(id).catch(() => {}),
		[sshAgent],
	);

	return <Context.Provider value={{ current, answer, shown }}>{children}</Context.Provider>;
}

export function useSshAgentRequests(): SshAgentRequests {
	return useContext(Context);
}
