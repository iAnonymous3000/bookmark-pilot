#!/usr/bin/env node
/**
 * Stops early, with a clear message, when this Node is too old for the test suite.
 * The tests run the real popup and service-worker code against Node's built-in Web Locks
 * (`navigator.locks`), which Node added in 24.5.0. On older versions the suite would otherwise fail
 * with confusing errors deep inside the popup code.
 *
 * Run before `npm test`, and imported by scripts/package.mjs (which runs the tests itself).
 */
if (typeof navigator === 'undefined' || !navigator.locks) {
  console.error(
    `Bookmark Pilot's tests need Node.js 24.5 or newer (for navigator.locks); this is Node ${process.versions.node}.\n` +
    'Install a current Node (for example `nvm install 24`) and try again.'
  );
  process.exit(1);
}
