// The sync transport's own clocks. A module of its own, so the e2e specs can count in them without
// loading the transport.

/** How often a device sends each peer what changed, or a heartbeat when nothing did. */
export const REBROADCAST_MS = 4000;

/** How often a device re-lists what it holds, announcing at once if that changed. Hosts with no
 * hook on a local attach rely on this to offer a new file within seconds. */
export const BLOB_TICK_MS = 10_000;
