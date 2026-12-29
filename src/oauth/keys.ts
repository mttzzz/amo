import { isAmoError } from '../errors.ts'

export interface KeyPair {
  access_token: string
  refresh_token: string
  /** Seconds. An access key lives a day; a refresh key three months. */
  expires_at: number
  /** `https://example.amocrm.ru`: where it was exchanged. */
  origin: string
  account_id: number
  /** Whose rights the key has. */
  user_id: number
  /** What the client has allowed. Rights added to the integration later do not reach him: he has to install it anew. */
  scopes: readonly string[]
  /** `api-a.amocrm.ru`: the host that knows the account even after a change of its address. */
  api_domain: string | null
}

/**
 * What amo says of a refresh key it will never exchange again. `removed`: the client has switched the integration off, or its
 * secret was made anew. `outrun`: this key has been exchanged and what came of it is not here: the next key has been exchanged
 * too, or half an hour is over. `expired`: not used for three months. `broken`: what we sent is no refresh key.
 */
export type KeyDeath = 'removed' | 'outrun' | 'expired' | 'broken'

const DEATHS: readonly [RegExp, KeyDeath][] = [
  [/^Token has been revoked$/u, 'removed'],
  [/^Invalid exchange access token$|^Token has been expired$/u, 'outrun'],
  [/^Token has expired$/u, 'expired'],
  [/^Cannot decrypt the refresh token$|`refresh_token` parameter$/u, 'broken'],
]

/** Why the refresh key is dead, or `null`: every other refusal is about something else (a wrong secret, an address the
 *  account does not let in, a silent amo), and by those nobody may be switched off. */
export function deathOf(error: unknown): KeyDeath | null {
  if (!isAmoError(error)) return null
  const hint = error.faults.find(({ path }) => path === 'hint')?.code ?? ''
  return DEATHS.find(([text]) => text.test(hint))?.[1] ?? null
}
