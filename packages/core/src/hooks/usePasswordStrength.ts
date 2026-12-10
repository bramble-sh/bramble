import { useEffect, useState } from "react";
import {
	passwordIsWeak,
	passwordStrength,
	preloadPasswordStrength,
	type StrengthScore,
} from "../util/password-strength";

/** zxcvbn score for `password`, or null until the estimator has scored it. */
export function usePasswordStrength(password: string): StrengthScore | null {
	const [score, setScore] = useState<StrengthScore | null>(null);

	// Warm the dictionary fetch on mount, so the first keystroke already has a score.
	useEffect(preloadPasswordStrength, []);

	useEffect(() => {
		if (!password) {
			setScore(null);
			return;
		}
		let live = true;
		void passwordStrength(password).then((s) => {
			if (live) setScore(s);
		});
		return () => {
			live = false;
		};
	}, [password]);

	return score;
}

/** Whether `password` clears the floor but is weak, once the estimator has scored it. */
export function useWeakPassword(password: string): boolean {
	return passwordIsWeak(password, usePasswordStrength(password));
}
