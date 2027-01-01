/** `high`: somebody waits for the answer. `low`: a walk or a job that can come back later; it gets a turn only when no
 *  `high` one is waiting. */
export type Priority = 'high' | 'low'

/** Whose turn it is to ask amo. Several programs on one key bring their own, over a common store. */
export interface Budget {
  /** Asked before every attempt, repeats included. Resolves with 0 when the request may leave, or, when it is not
   *  worth holding the caller, with the milliseconds to come back after. The library always names the `host` the request goes
   *  to: of the account, of Drive, of the chats, of the mail. Whether they share the seven a second is yours to decide. */
  turn: (priority: Priority, signal?: AbortSignal, host?: string) => Promise<number>
  /** This `host` has answered 429. Waited for before anything is asked again: a budget in a database writes it down first. When
   *  that fails, the 429 is told all the same. */
  limited: (host?: string) => Promise<void> | void
}

/* amo counts by the second and says nothing of the rest of it, so after a refusal nobody asks for a second, and walks
   for a minute: an account that goes on asking is closed. */
const QUIET_MS = 1000
const QUIET_FOR_WALKS_MS = 60_000

interface Waiter {
  priority: Priority
  go: (comeBackMs: number) => void
}

/** A budget within one process: at most `perSecond` starts in any second. Clients on one key share one budget. */
export function createBudget({ perSecond }: { perSecond: number }): Budget {
  if (!(perSecond > 0)) throw new RangeError('perSecond must be above 0')
  /* Half a request a second is one in two seconds. Six and a half are six: amo looks at every second by itself. */
  const slots = Math.max(1, Math.floor(perSecond))
  const windowMs = Math.max(1000, 1000 / perSecond)
  const starts: number[] = []
  let waiting: Waiter[] = []
  let limitedAt = Number.NEGATIVE_INFINITY
  let timer: ReturnType<typeof setTimeout> | undefined

  /* Every change of the queue, of the clock and of amo's mood goes through here, so a 429 is heard by those who wait too. */
  function pump(): void {
    clearTimeout(timer)
    const now = performance.now()
    const quietForWalks = limitedAt + QUIET_FOR_WALKS_MS - now
    if (quietForWalks > 0) {
      for (const { priority, go } of waiting) if (priority === 'low') go(Math.ceil(quietForWalks))
      waiting = waiting.filter(({ priority }) => priority === 'high')
    }
    const quiet = limitedAt + QUIET_MS - now
    while (starts[0] !== undefined && starts[0] <= now - windowMs) starts.shift()
    const free = quiet > 0 ? 0 : slots - starts.length
    for (let slot = 0; slot < free && waiting.length > 0; slot += 1) {
      const urgent = waiting.findIndex(({ priority }) => priority === 'high')
      const [waiter] = waiting.splice(Math.max(urgent, 0), 1)
      starts.push(now)
      waiter?.go(0)
    }
    if (waiting.length === 0) return
    const nextSlot = starts.length < slots ? 0 : (starts[0] ?? now) + windowMs - now
    timer = setTimeout(pump, Math.max(1, quiet, nextSlot))
  }

  return {
    turn: (priority, signal) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason)
          return
        }
        const waiter: Waiter = {
          priority,
          go(comeBackMs) {
            signal?.removeEventListener('abort', giveUp)
            resolve(comeBackMs)
          },
        }
        function giveUp(): void {
          waiting = waiting.filter((other) => other !== waiter)
          pump()
          reject(signal?.reason)
        }
        signal?.addEventListener('abort', giveUp, { once: true })
        waiting.push(waiter)
        pump()
      }),
    limited() {
      limitedAt = performance.now()
      pump()
    },
  }
}
