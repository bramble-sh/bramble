// How long capture gives a sign-in to land. A module of its own, so the e2e helpers can size their
// waits from these without loading the content script.

/** A password field vanishing within this long of its last edit is a submit: a SPA removes the
 *  form with no native event. */
export const SPA_SUBMIT_WINDOW_MS = 1500;

/** How long an attempt armed by a submit click waits for its password field to go. */
export const ARM_WINDOW_MS = 10_000;

/** While armed, the commit condition is polled this often rather than left to the
 *  MutationObserver: that only watches childList, so a form hidden by a class on an ancestor
 *  produces no callback. Bounded by ARM_WINDOW_MS and rare by nature. */
export const ARM_POLL_MS = 250;
