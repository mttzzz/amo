/** Which of amo's refusals it was. The table of who acts on what stands in docs/client.md. */
export type AmoErrorKind =
  /** The key is refused by the account itself, and there is no newer one. */
  | 'unauthorized'
  /** No right to this one thing or method; the account is open to the key. */
  | 'forbidden'
  /** The whole account is closed to the key for a while: too many requests, or an address its administrator does not let in.
   *  Nobody has removed the integration. */
  | 'blocked'
  /** 402. Now and then amo says so of an account that has paid. */
  | 'not_paid'
  /** The account is over its plan: its deals can only be read until something is deleted. */
  | 'over_plan'
  /** A function that is off in this account, not paid, or not for this integration; `faults[0].path` names the switch:
   *  `customers`, `customers_mode`, `api_filter`, `widget`, `channel` (no channel of chats, or the account is not connected
   *  to it), `waba` (no source of the integration is a WhatsApp Business one), `bot` (the bot asked to run is switched
   *  off), `amma` (the plan has no Amma, amoCRM's assistant), `ai` (Kommo's AI, asked with an account of amoCRM). */
  | 'switched_off'
  /** There is no such thing (a read by id answers `null` instead). */
  | 'not_found'
  /** The request is wrong, see `faults`. Nothing was written. */
  | 'invalid'
  /** Such a request lies among the incoming ones already. Heard only through `call`: `unsorted` looks it up itself. */
  | 'duplicate'
  /** Too many requests, see `retryAfterMs`. */
  | 'limited'
  /** amo is silent, broken or answers nonsense. Nothing was written. */
  | 'unavailable'
  /** A write may have arrived: look before you repeat it. */
  | 'unknown_outcome'
  /** There is no account at this address any more, see `movedTo`. */
  | 'moved'
  /** Writes are not turned on for this client. */
  | 'writes_off'

export interface Fault {
  /** Where in the request: a path of amo's (`custom_fields_values.0.field_id`) or a key of ours (`fields.501`). */
  path: string
  code: string
  /** How many characters fit, when the fault is the length. */
  max?: number
  /** Of a fault in the value of a custom field: the field as the account calls it, for a person; `path` has its id or code.
   *  Of a refused `filter.type`: the type amo does not know. */
  name?: string
}

interface Details {
  operation?: string
  status?: number
  faults?: readonly Fault[]
  retryAfterMs?: number
  movedTo?: string
  scopes?: readonly string[]
  reason?: string
}

const describe = (kind: AmoErrorKind, { operation, status, reason, faults = [] }: Details): string =>
  [
    operation === undefined ? 'amo:' : `amo ${operation}:`,
    kind,
    status === undefined && reason === undefined
      ? ''
      : `(${[status, reason].filter((part) => part !== undefined).join(' ')})`,
    faults.map(({ path, code }) => `${path} ${code}`).join(', '),
  ]
    .filter((part) => part !== '')
    .join(' ')

/** Every failure of the library. Holds nothing a log must not see: no body, key, query or value. */
export class AmoError extends Error {
  override readonly name = 'AmoError'
  readonly kind: AmoErrorKind
  /** The method and the template of the path: `PATCH /api/v4/leads/{id}`. */
  readonly operation: string | undefined
  readonly status: number | undefined
  readonly faults: readonly Fault[]
  /** `limited`, `blocked`: not worth asking sooner. */
  readonly retryAfterMs: number | undefined
  /** `moved`: the present origin of the account, when amo has told it. */
  readonly movedTo: string | undefined
  /** `forbidden` because the key lacks a scope: the scopes it has. */
  readonly scopes: readonly string[] | undefined
  /** Why there was no sensible answer: `ECONNRESET`, `TimeoutError`, `SyntaxError`. */
  readonly reason: string | undefined

  constructor(kind: AmoErrorKind, details: Details = {}) {
    super(describe(kind, details))
    this.kind = kind
    this.operation = details.operation
    this.status = details.status
    this.faults = details.faults ?? []
    this.retryAfterMs = details.retryAfterMs
    this.movedTo = details.movedTo
    this.scopes = details.scopes
    this.reason = details.reason
  }
}

/** `isAmoError(error, 'limited', 'unavailable')`; without kinds any of them. */
export const isAmoError = <K extends AmoErrorKind = AmoErrorKind>(
  error: unknown,
  ...kinds: K[]
): error is AmoError & { readonly kind: K } =>
  error instanceof AmoError && (kinds.length === 0 || kinds.some((kind) => kind === error.kind))
