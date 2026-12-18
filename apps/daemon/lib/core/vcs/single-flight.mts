interface Flight<T> { run: Promise<T>; controller: AbortController; callers: number }

/** Share a read until it settles or its last caller leaves. */
export class SingleFlight {
  private readonly pending = new Map<string, Flight<unknown>>()

  async run<T>(key: string, signal: AbortSignal | undefined, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    let flight = this.pending.get(key) as Flight<T> | undefined
    if (!flight) {
      const controller = new AbortController()
      flight = { controller, callers: 0, run: start(controller.signal) }
      this.pending.set(key, flight)
    }
    flight.callers++
    let cancel!: () => void
    try {
      if (!signal) return await flight.run
      const stopped = new Promise<never>((_, reject) => {
        cancel = () => reject(signal.reason)
        signal.addEventListener('abort', cancel, { once: true })
      })
      return await Promise.race([flight.run, stopped])
    } finally {
      signal?.removeEventListener('abort', cancel)
      if (--flight.callers === 0) {
        this.pending.delete(key)
        flight.controller.abort(signal?.reason)
      }
    }
  }
}
