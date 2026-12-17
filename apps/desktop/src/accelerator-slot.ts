type Waiter = {
  resolve: (release: () => void) => void
  reject: (error: Error) => void
  signal?: AbortSignal
  onAbort?: () => void
}

/**
 * Single-slot FIFO semaphore serializing accelerated PDF runs and
 * preventing concurrent CUDA runtime verify/delete races.
 */
export class AcceleratorSlot {
  #busy = false
  readonly #queue: Waiter[] = []

  get busy(): boolean {
    return this.#busy
  }

  get queued(): number {
    return this.#queue.length
  }

  #makeRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      while (this.#queue.length > 0) {
        const next = this.#queue.shift()!
        if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort)
        if (next.signal?.aborted) continue
        // Transfer ownership directly to the next FIFO waiter without dropping #busy.
        next.resolve(this.#makeRelease())
        return
      }
      this.#busy = false
    }
  }

  tryAcquire(): (() => void) | null {
    if (this.#busy) return null
    this.#busy = true
    return this.#makeRelease()
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(Error('cancelled'))
    if (!this.#busy) {
      this.#busy = true
      return Promise.resolve(this.#makeRelease())
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal }
      if (signal) {
        const onAbort = () => {
          const idx = this.#queue.indexOf(waiter)
          if (idx !== -1) this.#queue.splice(idx, 1)
          reject(Error('cancelled'))
        }
        waiter.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.#queue.push(waiter)
    })
  }

  async run<T>(fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal)
    try {
      return await fn()
    } finally {
      release()
    }
  }
}
