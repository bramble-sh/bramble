import { useLingui } from "@lingui/react/macro";
import { useCallback } from "react";
import { SecondFactorError, type SecondFactorProblem } from "../vault/two-factor";

/** `e` with words worth showing, if it's a SecondFactorError; anything else comes back as it was. */
export function useSecondFactorMessage(): (e: unknown) => unknown {
	const { t } = useLingui();
	const words = useCallback(
		(reason: SecondFactorProblem): string => {
			switch (reason) {
				case "needed":
					return t`This vault also needs your second factor.`;
				case "or-second-factor":
					return t`Incorrect master password, or it also needs your second factor.`;
				case "not-a-key-file":
					return t`That isn't a Bramble key file, or its code has a typo.`;
				case "newer-key-file":
					return t`That key file needs a newer version of Bramble. Update Bramble, then try again.`;
				case "other-key-file":
					return t`That key file doesn't open this vault.`;
				case "other-key":
					return t`That security key doesn't open this vault.`;
				case "no-key-answered":
					return t`No security key answered. Try again.`;
				case "damaged-slot":
					return t`This unlock method is damaged. Use another one, or your emergency code.`;
				case "out-of-date":
					return t`This unlock method is out of date. Use another one, or your emergency code.`;
				case "cannot-check":
					return t`This version of Bramble can't check this vault's master password. Update Bramble, then try again.`;
				case "left-behind":
					return t`One of this vault's unlock methods can't move to a new password, so nothing was changed. Update Bramble, then try again.`;
				case "needs-update":
					return t`This version of Bramble can't do that for a vault with two-factor on. Update Bramble, then try again.`;
				case "several-people":
					return t`This version of Bramble can't do that for a vault that opens with more than one master password. Update Bramble, then try again.`;
			}
		},
		[t],
	);
	return useCallback(
		(e: unknown) =>
			e instanceof SecondFactorError ? new SecondFactorError(e.reason, words(e.reason)) : e,
		[words],
	);
}
