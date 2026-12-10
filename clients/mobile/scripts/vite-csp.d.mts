import type { Plugin } from "vite";

export const CSP: string;

/** The built app's Content-Security-Policy, as a meta tag. */
export function cspPlugin(): Plugin;
