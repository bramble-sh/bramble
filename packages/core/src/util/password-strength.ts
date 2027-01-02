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

type PasswordScorer = (password: string) => StrengthScore;

// The frequency lists are ~800 kB, so the estimator is fetched on demand and cached
// rather than sitting in the popup's startup bundle.
let loading: Promise<PasswordScorer> | undefined;
let loaded: PasswordScorer | null = null;

/** The synchronous scorer, fetching the estimator the first time. */
export function loadPasswordScorer(): Promise<PasswordScorer> {
	loading ??= import("zxcvbn").then(({ default: zxcvbn }) => {
		loaded = (password) => zxcvbn(password.slice(0, MAX_SCORED_LENGTH)).score as StrengthScore;
		return loaded;
	});
	return loading;
}

/** The scorer if it's here already, for a score with the first render. */
export function loadedPasswordScorer(): PasswordScorer | null {
	return loaded;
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
