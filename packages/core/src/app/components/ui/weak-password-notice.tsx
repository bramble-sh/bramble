import { Trans } from "@lingui/react/macro";
import { Checkbox } from "./checkbox";
import { Notice } from "./notice";

interface WeakPasswordNoticeProps {
	message: string;
	accepted: boolean;
	onAccept: (next: boolean) => void;
}

/** Non-blocking warning for a weak (but allowed) master password; proceeding is an explicit opt-in. */
export function WeakPasswordNotice({ message, accepted, onAccept }: WeakPasswordNoticeProps) {
	return (
		<Notice className="text-xs">
			<p>{message}</p>
			<Checkbox checked={accepted} onChange={onAccept} className="mt-2.5 text-foreground">
				<Trans>Use this password anyway</Trans>
			</Checkbox>
		</Notice>
	);
}
