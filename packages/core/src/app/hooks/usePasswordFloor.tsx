import { useLingui } from "@lingui/react/macro";
import { useCallback } from "react";
import { MIN_PASSWORD_LENGTH, passwordTooShort } from "../../util/password-strength";

/** A validator for a password that seals a vault or a file: true, or why it's refused. Shaped
 * for react-hook-form's `validate`. */
export function usePasswordFloor(): (password: string) => true | string {
	const { t } = useLingui();
	return useCallback(
		(password) => !passwordTooShort(password) || t`Use at least ${MIN_PASSWORD_LENGTH} characters.`,
		[t],
	);
}
