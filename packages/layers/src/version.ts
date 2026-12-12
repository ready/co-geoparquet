/** This package's version. Its own module so `source.ts` (which the main barrel will
 *  re-export) can read it without importing `index.ts` -- a cycle that would leave the
 *  constant uninitialised when `source.ts` evaluates first. */
export const VERSION = "2.0.0-beta.0" as const; // x-release-please-version
