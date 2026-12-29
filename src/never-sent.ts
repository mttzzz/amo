/* The connection has not opened, or the proxy has not opened its tunnel: amo has not seen a byte. A connection that broke
   later says nothing of the kind. */
const CODES: ReadonlySet<unknown> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ERR_PROXY_TUNNEL',
  'UND_ERR_CONNECT_TIMEOUT',
])

/* A connection that stands may break off with these too: only of its opening they say that nothing has left. */
const UNREACHABLE: ReadonlySet<unknown> = new Set(['EHOSTUNREACH', 'ENETUNREACH'])

/** Did the request surely not leave? The project's own `fetch` has the first word: `neverSent`, true or false. */
export function isNeverSent(error: unknown, depth = 0): boolean {
  if (typeof error !== 'object' || error === null || depth > 4) return false
  if ('neverSent' in error) return error.neverSent === true
  if ('code' in error) {
    if (CODES.has(error.code)) return true
    if (UNREACHABLE.has(error.code)) return 'syscall' in error && error.syscall === 'connect'
  }
  /* Node wraps the reason of a failed fetch. */
  return 'cause' in error && isNeverSent(error.cause, depth + 1)
}

/** Why there was no answer, in one word: `ECONNRESET`, `TimeoutError`. The error itself is not kept: Bun writes the whole
 *  address with its query into it, Node the key when it cannot be a header. */
export function reasonOf(error: unknown, depth = 0): string {
  if (typeof error !== 'object' || error === null) return typeof error
  if ('code' in error && typeof error.code === 'string') return error.code
  if ('cause' in error && error.cause !== undefined && depth < 4) return reasonOf(error.cause, depth + 1)
  return error instanceof Error ? error.name : 'Error'
}
