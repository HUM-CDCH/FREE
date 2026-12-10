import type { BatchCompareResult } from './batchCompareRows'
import type { BatchComparePair } from './loadBatchComparison'

export type BatchComparison = Readonly<Record<'model' | 'reviewed', BatchCompareResult>>

export type BatchCompareReady = {
  status: 'ready'
  pair: BatchComparePair
  comparison: BatchComparison
}

type BatchCompareState =
  | { status: 'idle' }
  | { status: 'loading'; pair: BatchComparePair; controller: AbortController }
  | BatchCompareReady
  | { status: 'error'; pair: BatchComparePair; message: string }

type Loader = (pair: BatchComparePair, signal: AbortSignal) => Promise<BatchComparison>

/** One opening owns one active operation. Its state identity is also the export barrier. */
export class BatchCompareCoordinator {
  private state: BatchCompareState = { status: 'idle' }
  private readonly listeners = new Set<() => void>()

  private readonly load: Loader

  constructor(load: Loader) {
    this.load = load
  }

  getSnapshot = (): BatchCompareState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  isCurrent = (ready: BatchCompareReady): boolean => this.state === ready

  private replace(state: BatchCompareState) {
    const previous = this.state
    this.state = state
    if (previous.status === 'loading' && (state.status === 'loading' || state.status === 'idle')) previous.controller.abort()
    for (const listener of this.listeners) listener()
  }

  reload(pair: BatchComparePair) {
    const operation = { status: 'loading' as const, pair, controller: new AbortController() }
    this.replace(operation)
    // React's StrictMode effect replay cancels the tentative opening before it sends I/O.
    queueMicrotask(() => {
      if (this.state !== operation) return
      void this.load(pair, operation.controller.signal).then(
        (comparison) => {
          if (this.state === operation) this.replace({ status: 'ready', pair, comparison })
        },
        (cause: unknown) => {
          if (this.state === operation) this.replace({
            status: 'error',
            pair,
            message: cause instanceof Error ? cause.message : 'Could not load batch comparison.',
          })
        },
      )
    })
  }

  close = () => {
    if (this.state.status !== 'idle') this.replace({ status: 'idle' })
  }
}
