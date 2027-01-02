import { useEffect, useMemo, useState } from "react";
import {
	loadedPasswordScorer,
	loadPasswordScorer,
	passwordIsWeak,
	type StrengthScore,
} from "../util/password-strength";

/** zxcvbn score for `password`, or null until the estimator has loaded. */
export function usePasswordStrength(password: string): StrengthScore | null {
	const [scorer, setScorer] = useState(loadedPasswordScorer);

	// Fetched on mount, so the first keystroke already has a score.
	useEffect(() => {
		if (scorer) return;
		let live = true;
		void loadPasswordScorer().then((s) => {
			if (live) setScorer(() => s);
		});
		return () => {
			live = false;
		};
	}, [scorer]);

	return useMemo(() => (scorer && password ? scorer(password) : null), [scorer, password]);
}

/** Whether `password` clears the floor but is weak, once the estimator has scored it. */
export function useWeakPassword(password: string): boolean {
	return passwordIsWeak(password, usePasswordStrength(password));
}
