import type { StudioProcess } from '../api/_model_keys.js'

// The Vite configuration and each generation of its SSR graph are separate
// modules. They share the running workflows' key cache and track providers
// that actually acquired a process or a sandbox.
type DevelopmentProviders = {
  studioProcess?: StudioProcess
  stopping?: Promise<void>
  active: Set<{ close(): Promise<void> }>
}

const KEY = Symbol.for('free.studio.developmentProviders')
const state = globalThis as { [KEY]?: DevelopmentProviders }

export function currentDevelopmentProviders() {
  return state[KEY]
}

export function adoptDevelopmentProviders(): DevelopmentProviders {
  const running = state[KEY]
  if (running) return running
  const providers: DevelopmentProviders = { active: new Set() }
  state[KEY] = providers
  return providers
}

export function detachDevelopmentProviders(providers: DevelopmentProviders) {
  providers.studioProcess?.keys.clear()
  if (state[KEY] === providers) delete state[KEY]
}
