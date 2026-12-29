import { z } from '#zod'

import { readBody } from '../answers.ts'
import { createBudget } from '../budget.ts'
import { AmoError, isAmoError } from '../errors.ts'
import { claimsOf } from '../key.ts'
import { checked, writeOne } from '../requests.ts'
import { type AmoFetch, createTransport, type Ending, type Observation } from '../transport.ts'
import type { KeyPair } from './keys.ts'
import { type BotToken, isSigned, type PageToken, readBotToken, readPageToken } from './signed.ts'

/* SIGNING IN AN INTEGRATION: the exchange of a code and of a refresh key, and what amo itself brings to our address, proven to
   come from amo. Keeping the keys and exchanging them among many programs: `tokens.ts`. */

export interface OAuthOptions {
  /** The id of the integration (`client_uuid`) and its secret. */
  clientId: string
  clientSecret: string
  /** As it stands in the settings of the integration, to the letter. */
  redirectUri: string
  /** The way out. The exchange of a code must leave through one exit only: it works once. */
  fetch?: AmoFetch
  observe?: (observation: Observation) => void
  ended?: (ending: Ending) => void
}

const HOST = /^[a-z\d][a-z\d-]*\.(?:amocrm\.ru|amocrm\.com|kommo\.com)$/iu

/**
 * The origin of an account out of `referer` of an installation (`example.amocrm.ru`), or `null` when it is no account of amo.
 * It comes from outside, and the secret of the integration is sent there: never use it unchecked.
 */
export const originOf = (referer: string): string | null =>
  HOST.test(referer) ? `https://${referer.toLowerCase()}` : null

const EXCHANGE = 'POST /oauth2/access_token'
const ADDRESS = 'GET /oauth2/account/current/subdomain'

const answer = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.int() })
const claims = z.object({
  account_id: z.int(),
  sub: z.coerce.number().int(),
  scopes: z.array(z.string()).catch([]),
  api_domain: z.string().regex(HOST).nullable().catch(null),
})
const address = z.object({ id: z.int(), domain: z.string().regex(HOST) })

export interface Installed {
  code: string
  origin: string
  /** What we have given to `authUrl`; absent when the integration was installed from amo's market. */
  state: string | null
}

export interface OAuth {
  /** Where to send a person who is to let us into his account. `region`: which amo he uses. */
  authUrl: (options: { state: string; region?: 'amocrm.ru' | 'kommo.com'; mode?: 'popup' | 'post_message' }) => string
  /** The query amo comes with to `redirectUri` after an installation. `null`: the person has refused, or it is not from amo. */
  readInstalled: (query: URLSearchParams) => Installed | null
  /** A code lives for 20 minutes and works once; a newer one for the same account ends it, a request amo refuses does not.
   *  After `unknown_outcome` only a new installation helps. */
  exchangeCode: (origin: string, code: string) => Promise<KeyPair>
  /**
   * New keys for a refresh key. **The former access key dies at once**, for every program that holds it. An answer that got
   * lost is asked for again: for half an hour, and until the new refresh key has been exchanged itself, amo takes the former
   * one once more.
   * `deathOf(error)` tells a key that is dead from every other failure. `createTokens` minds all this.
   */
  refresh: (origin: string, refreshToken: string) => Promise<KeyPair>
  /** Where the account lives now, asked by the refresh key, which is not spent. `null`: amo does not know the key any more.
   *  `unavailable` also when the access key does not say whom to ask: that is no word about the refresh key. */
  addressOf: (pair: Pick<KeyPair, 'access_token' | 'refresh_token'>) => Promise<string | null>
  /** The query of a removal hook, `null` when its signature is not amo's. **It comes also some seconds after a new
   *  installation, for the former one**: try the keys you hold before you believe it. */
  readRemoved: (query: URLSearchParams) => Promise<{ account_id: number } | null>
  /** The one-time token of amo's page (`$authorizedAjax`, header `X-Auth-Token`): who of which account asks. */
  readPageToken: (token: string) => Promise<PageToken | null>
  /** The token a bot sends with the block of a widget. */
  readBotToken: (token: string) => Promise<BotToken | null>
}

const text = z.string().min(1)
const optionsShape = z.object({ clientId: text, clientSecret: text, redirectUri: z.url() })

export function createOAuth(options: OAuthOptions): OAuth {
  const { clientId, clientSecret, redirectUri } = checked('createOAuth', optionsShape, options)
  const fetch: AmoFetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init))
  /* The night's exchange of hundreds of accounts goes to one amo. */
  const budget = createBudget({ perSecond: 3 })

  const at = (origin: string, headers: Record<string, string> = {}) =>
    createTransport({
      origin,
      fetch,
      budget,
      observe: options.observe,
      ended: options.ended,
      /* No key is sent: `sign` stands in its place. */
      tokens: { get: () => '' },
      sign: () => headers,
      writes: 'on',
      priority: 'high',
      /* Somebody holds a lock meanwhile: three tries of ten seconds. */
      attempts: 3,
      timeoutsMs: [10_000],
    })

  async function exchange(origin: string, given: Record<string, string>, isRead = false): Promise<KeyPair> {
    const { hostname } = new URL(origin)
    if (originOf(hostname) !== origin) throw new TypeError(`${origin} is no account of amo`)
    const body = { client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, ...given }
    const { access_token, refresh_token, expires_in } = await writeOne(at(origin), EXCHANGE, answer, { body, isRead })
    const { account_id, sub, scopes, api_domain } = readBody(claims, EXCHANGE, {
      status: 200,
      body: claimsOf(access_token),
      isRead,
    })
    const expires_at = Math.floor(Date.now() / 1000) + expires_in
    return { access_token, refresh_token, expires_at, origin, account_id, user_id: sub, scopes, api_domain }
  }

  return {
    authUrl({ state, region = 'amocrm.ru', mode }) {
      const query = new URLSearchParams({ client_id: clientId, state, ...(mode && { mode }) })
      return `https://www.${region}/oauth?${query.toString()}`
    },
    readInstalled(query) {
      const code = query.get('code')
      const origin = originOf(query.get('referer') ?? '')
      const named = query.get('client_id') ?? clientId
      return code && origin && named === clientId ? { code, origin, state: query.get('state') } : null
    },
    exchangeCode: (origin, code) => exchange(origin, { grant_type: 'authorization_code', code }),
    refresh: (origin, refresh_token) => exchange(origin, { grant_type: 'refresh_token', refresh_token }, true),
    async addressOf({ access_token, refresh_token }) {
      const host = claims.safeParse(claimsOf(access_token)).data?.api_domain
      if (!host) throw new AmoError('unavailable', { operation: ADDRESS, reason: 'no host in the access key' })
      try {
        const answered = await at(`https://${host}`, { 'x-refresh-token': refresh_token }).send(ADDRESS)
        return `https://${readBody(address, ADDRESS, answered).domain}`
      } catch (error) {
        if (isAmoError(error, 'unauthorized')) return null
        throw error
      }
    },
    async readRemoved(query) {
      const account = query.get('account_id') ?? ''
      const signature = query.get('signature') ?? ''
      const isAmo = await isSigned('SHA-256', clientSecret, `${clientId}|${account}`, signature, 'hex')
      return isAmo ? { account_id: Number(account) } : null
    },
    readPageToken: (token) => readPageToken(token, { clientId, clientSecret, audience: new URL(redirectUri).origin }),
    readBotToken: (token) => readBotToken(token, { clientId, clientSecret }),
  }
}

export { deathOf, type KeyDeath, type KeyPair } from './keys.ts'
export {
  createMemoryStore,
  createTokens,
  type KeyStore,
  type LockedKeys,
  type OAuthTokens,
  type StoredKeys,
  type TokensOptions,
} from './tokens.ts'
export type { BotToken, PageToken } from './signed.ts'
