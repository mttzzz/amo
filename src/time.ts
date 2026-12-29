/* TIME, alike in Bun, in Node and in a web page. Whoever gives up first hears the reason of his own signal. */

/** The wall clock of a time zone: what it reads at a moment (milliseconds), written as milliseconds of UTC. */
export function wallClock(zone: string): (moment: number) => number {
  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  })
  return (moment) => {
    const parts = Object.fromEntries(clock.formatToParts(moment).map(({ type, value }) => [type, Number(value)]))
    const { year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0 } = parts
    return Date.UTC(year, month - 1, day, hour, minute, second)
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', giveUp)
      resolve()
    }, ms)
    function giveUp(): void {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', giveUp, { once: true })
  })
}

/** The answer, or the caller's reason when his signal comes first. The work itself goes on for the others. */
export function orGiveUp<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  return new Promise((resolve, reject) => {
    const giveUp = (): void => reject(signal.reason)
    const over = (): void => signal.removeEventListener('abort', giveUp)
    if (signal.aborted) giveUp()
    else signal.addEventListener('abort', giveUp, { once: true })
    work.finally(over).then(resolve, reject)
  })
}

export interface Limit {
  signal: AbortSignal
  /** From now on only the caller's signal ends the work. */
  stopClock: () => void
  /** The work is over: neither the clock nor the caller's signal has a say any more. */
  release: () => void
}

/** A signal that comes after `ms`, or with the caller's one. */
export function limited(ms: number, signal?: AbortSignal): Limit {
  const own = new AbortController()
  const follow = (): void => own.abort(signal?.reason)
  const timer = setTimeout(() => own.abort(new DOMException('no answer in time', 'TimeoutError')), ms)
  if (signal?.aborted) follow()
  else signal?.addEventListener('abort', follow, { once: true })
  return {
    signal: own.signal,
    stopClock: () => clearTimeout(timer),
    release() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', follow)
    },
  }
}
