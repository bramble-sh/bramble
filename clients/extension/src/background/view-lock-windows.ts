// The view lock's own timing. A module of its own, so the e2e helpers can size their waits from it
// without loading the background.

/** A closed view locks this long after the last one goes: near-instant, minus event jitter. */
export const CLOSE_DEBOUNCE_MS = 150;
