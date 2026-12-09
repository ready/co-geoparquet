/**
 * Dispatch-everything-then-drain: the streaming shape both read paths share.
 *
 * An async generator is pull-driven, so issuing one read per pull would serialise a plan of
 * hundreds of row groups behind the consumer's own render loop. Instead every job is
 * dispatched up front (concurrency is somebody else's gate) and results are handed out in
 * ARRIVAL order, so the first row group drawn is the first one that landed rather than the
 * first one that was asked for.
 *
 * The consumer sees exactly one of three endings: the stream drains (every tracked job
 * settled), the first rejection is thrown as soon as it is known (a real error is worth
 * surfacing while the view is still loading, not after an arbitrary number of arrivals),
 * or `signal` aborts -- and what an abort means is the caller's policy, because a superseded
 * view plan is an exceptional ending while a cancelled whole-file read is simply the end.
 */

export interface Arrivals<T> {
  /**
   * Count one in-flight job. A `null` result is a skip (a read that noticed the abort before
   * it was issued); anything else is queued for {@link drain}. The first rejection while
   * `signal` is still live ends the stream with that error; rejections after an abort are
   * the abort's own noise and are dropped.
   */
  track(job: Promise<T | null>): void
  /** The tracked results, in the order they arrived. */
  drain(): AsyncGenerator<T, void, void>
}

export interface ArrivalsOptions {
  readonly signal?: AbortSignal | undefined
  /** An extra "stop now" condition checked alongside `signal.aborted` -- e.g. a source that
   *  was disposed while the stream was running. */
  readonly stopped?: () => boolean
  /** What the consumer sees on abort: the Error to throw, or `undefined` to end quietly. */
  readonly onAbort: () => Error | undefined
  /** Re-labels a job's rejection before it is recorded as the failure. */
  readonly mapError?: (error: unknown) => unknown
}

export function arrivals<T>({
  signal,
  stopped,
  onAbort,
  mapError
}: ArrivalsOptions): Arrivals<T> {
  const queue: T[] = []
  let outstanding = 0
  /** The first rejection seen, boxed so `undefined` stays "no failure yet". */
  let failure: { readonly error: unknown } | undefined
  let wake: (() => void) | undefined
  const notify = (): void => {
    const resume = wake
    wake = undefined
    resume?.()
  }
  const halted = (): boolean =>
    (signal?.aborted ?? false) || (stopped?.() ?? false)

  return {
    track(job) {
      outstanding += 1
      job
        .then(
          (item) => {
            if (item !== null) queue.push(item)
          },
          (error: unknown) => {
            if (failure === undefined && !halted()) {
              failure = {
                error: mapError === undefined ? error : mapError(error)
              }
            }
          }
        )
        .finally(() => {
          outstanding -= 1
          notify()
        })
    },

    async *drain() {
      // `signal`'s own abort event wakes a waiting consumer too, so a superseded stream ends
      // promptly even if the reads it is waiting on never settle (a torn-off range read may
      // simply never resolve).
      const onAbortEvent = (): void => {
        notify()
      }
      signal?.addEventListener('abort', onAbortEvent)
      try {
        for (;;) {
          if (halted()) {
            const error = onAbort()
            if (error !== undefined) throw error
            return
          }
          if (failure !== undefined) throw failure.error
          const next = queue.shift()
          if (next !== undefined) {
            yield next
            continue
          }
          if (outstanding === 0) return
          await new Promise<void>((resolve) => {
            wake = resolve
          })
        }
      } finally {
        // Also runs when the consumer abandons the stream early (a `break` out of a
        // `for await`, or a layer that was removed): the in-flight jobs are `signal`'s to
        // cancel, but this listener must not outlive the generator.
        signal?.removeEventListener('abort', onAbortEvent)
      }
    }
  }
}
