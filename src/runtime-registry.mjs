/**
 * Shared runtime holder linking the Host plugin (`src/index.mjs`) and the
 * preset-scoped tool plugin (`src/preset.mjs`) in the same DSH process.
 *
 * Uses a process-global `Symbol.for(...)` slot on `globalThis` instead of a
 * module-local variable so Host (`./src/index.mjs`) and Preset
 * (`dsh-stardew-partner/preset`) ALWAYS share the exact same runtime instance
 * even when DSH's loader / HMR / Windows path resolution loads two separate
 * ESM module instances of this file.
 */

const RUNTIME_SYMBOL = Symbol.for('dsh-stardew-partner.activeRuntime')

export function setActiveRuntime(runtime) {
  globalThis[RUNTIME_SYMBOL] = runtime
}

export function getActiveRuntime() {
  return globalThis[RUNTIME_SYMBOL] ?? null
}

export function clearActiveRuntime(runtime) {
  if (!runtime || globalThis[RUNTIME_SYMBOL] === runtime) {
    globalThis[RUNTIME_SYMBOL] = null
  }
}
