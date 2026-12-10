import type { ZXCVBNResult } from "zxcvbn";

// The policy for a password that seals a vault or a file: a hard length floor (rejected
// outright), then inform rather than forbid: weak-but-usable needs the user's say-so. The
// words are the screens' own, so they can be translated.

/** The fewest characters such a password may have. */
export const MIN_PASSWORD_LENGTH = 8;
// zxcvbn scores by guess count: 0 too guessable … 4 very unguessable. 3 is its
// "safely unguessable" tier, so we warn below that.
export const MIN_RECOMMENDED_SCORE = 3;

/** zxcvbn's 0-4 strength score. */
export type StrengthScore = 0 | 1 | 2 | 3 | 4;

// zxcvbn's matchers are superlinear in length; Dropbox's own guidance is to cap the
// input. Anything past this only ever adds strength, so the truncated score is safe.
const MAX_SCORED_LENGTH = 100;

// The frequency lists are ~800 kB, so the estimator is fetched on demand and cached
// rather than sitting in the popup's startup bundle.
let estimator: Promise<(password: string) => ZXCVBNResult> | undefined;

function loadEstimator() {
	estimator ??= import("zxcvbn").then((m) => m.default);
	return estimator;
}

/** Starts the dictionary fetch so a score is ready by the time someone stops typing. */
export function preloadPasswordStrength(): void {
	void loadEstimator();
}

/** A synchronous scorer, once the estimator has loaded, for scoring many passwords in a row. */
export async function loadPasswordScorer(): Promise<(password: string) => StrengthScore> {
	const zxcvbn = await loadEstimator();
	return (password) => zxcvbn(password.slice(0, MAX_SCORED_LENGTH)).score as StrengthScore;
}

/** Strength score for a candidate password. Async because the estimator loads on demand. */
export async function passwordStrength(password: string): Promise<StrengthScore> {
	return (await loadPasswordScorer())(password);
}

/** Below zxcvbn's "safely unguessable" tier: what the list calls Weak. */
export function isWeakScore(score: StrengthScore): boolean {
	return score < MIN_RECOMMENDED_SCORE;
}

/** Under the floor, so refused. Empty is left to the form's required. */
export function passwordTooShort(password: string): boolean {
	return password.length > 0 && password.length < MIN_PASSWORD_LENGTH;
}

/** Clears the floor but is still weak: allowed once the user says so. A null score (estimator
 * still loading) is not weak. */
export function passwordIsWeak(password: string, score: StrengthScore | null): boolean {
	if (!password || passwordTooShort(password)) return false;
	return score !== null && score < MIN_RECOMMENDED_SCORE;
}
