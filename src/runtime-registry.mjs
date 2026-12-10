/**
 * Shared runtime holder linking the Host plugin (`src/index.mjs`) and the
 * preset-scoped tool plugin (`src/preset.mjs`) in the same DSH process.
 */

let activeRuntime = null

export function setActiveRuntime(runtime) {
  activeRuntime = runtime
}

export function getActiveRuntime() {
  return activeRuntime
}

export function clearActiveRuntime(runtime) {
  if (!runtime || activeRuntime === runtime) {
    activeRuntime = null
  }
}
