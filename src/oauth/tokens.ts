import { AmoError, isAmoError } from '../errors.ts'
import type { Tokens } from '../transport.ts'
import { deathOf, type KeyDeath, type KeyPair } from './keys.ts'

/* ONE PAIR OF KEYS AMONG MANY PROGRAMS. An exchange kills the access key of everybody at once, so one of them exchanges and
   the others read what he has got.

   A refresh key lives once, but amo gives a new pair for the same key again and again until the next one has been exchanged
   itself. So nothing is lost with an answer that never came, or with a program that was stopped before it wrote the pair down:
   whoever comes next exchanges the same key once more. */

export type StoredKeys = Pick<KeyPair, 'access_token' | 'refresh_token' | 'origin'>

/** Where the pair lives: a row of the project's database. */
export interface KeyStore {
  /** The pair as it is at this moment, `null` when the integration is not installed (any more). */
  read: () => Promise<StoredKeys | null>
  /** Does the work while nobody else does it for this pair, in no program: an advisory lock of Postgres, a lock of Redis. It
   *  takes a second as a rule; when amo is silent a minute, and two when the account has moved besides. */
  alone: <T>(work: () => Promise<T>) => Promise<T>
  save: (pair: KeyPair) => Promise<void>
  /** The account lives at another address now. Written down before the key is exchanged there: afterwards the key of this row
   *  tells nobody any more where the account is. */
  move: (origin: string) => Promise<void>
  /** amo will not take the refresh key any more, only a new installation helps. */
  end: (why: KeyDeath) => Promise<void>
}

export interface OAuthTokens extends Tokens {
  /** The pair of a new installation takes the place of the former one. */
  install: (pair: KeyPair) => Promise<void>
  /** Exchanges now, though the key is still good: for the nightly job, so that nobody meets a dead one by day. `null`: the
   *  integration is not there any more, `end` was told why. */
  refresh: () => Promise<string | null>
}

/** What `createOAuth` gives. */
interface Exchanger {
  refresh: (origin: string, refreshToken: string) => Promise<KeyPair>
  addressOf: (pair: StoredKeys) => Promise<string | null>
}

export interface TokensOptions {
  oauth: Exchanger
  store: KeyStore
  /** `off` by default, as in the client: a copy of production that exchanges a key ends the installation of production. Then
   *  a refused key is `unauthorized`. */
  writes?: 'on' | 'off'
}

const EXCHANGE = 'POST /oauth2/access_token'

/** Might the refusal be about the address and not about the key? A renamed account is 404 at its old name, or 401 when another
 *  account has taken that name; in the other zone (`kommo.com` for `amocrm.ru`) amo calls a living key revoked. */
const isAboutAddress = (error: unknown): boolean =>
  deathOf(error) === 'removed' ||
  isAmoError(error, 'not_found') ||
  (isAmoError(error, 'unauthorized') && error.faults.length === 0)

/** The exchange, and one more look before anybody is called removed: the common host of amo knows the key and the address. */
async function exchange({ oauth, store }: TokensOptions, keys: StoredKeys): Promise<KeyPair> {
  try {
    return await oauth.refresh(keys.origin, keys.refresh_token)
  } catch (error) {
    if (!isAboutAddress(error)) throw error
    const origin = await oauth.addressOf(keys)
    if (origin === null) throw error
    if (origin === keys.origin) throw new AmoError('unavailable', { operation: EXCHANGE, reason: 'refused and known' })
    await store.move(origin)
    return oauth.refresh(origin, keys.refresh_token)
  }
}

/** For a request that needed the key its own words would mean something else: «not found», «wrong request». */
function forRequest(error: unknown): unknown {
  if (!isAmoError(error) || isAmoError(error, 'unavailable', 'limited', 'blocked')) return error
  const { status, faults } = error
  return new AmoError(error.kind === 'not_found' ? 'moved' : 'unauthorized', { operation: EXCHANGE, status, faults })
}

export function createTokens(options: TokensOptions): OAuthTokens {
  const { store, writes = 'off' } = options

  const renew = (stale: string): Promise<string | null> =>
    store.alone(async () => {
      const keys = await store.read()
      if (keys === null) return null
      /* Whoever held the lock before us has exchanged it. */
      if (keys.access_token !== stale) return keys.access_token
      const outcome = await exchange(options, keys).catch((error: unknown) => {
        const why = deathOf(error)
        if (why === null) throw forRequest(error)
        return why
      })
      /* A lock may have run out, and a new installation taken the place: what came of the old pair is nothing to it. */
      const now = await store.read()
      if (now?.refresh_token !== keys.refresh_token) return now?.access_token ?? null
      if (typeof outcome === 'string') {
        await store.end(outcome)
        return null
      }
      await store.save(outcome)
      return outcome.access_token
    })

  return {
    async get() {
      const keys = await store.read()
      if (keys === null) throw new AmoError('unauthorized', { reason: 'no keys' })
      return keys.access_token
    },
    renew: (stale) => (writes === 'on' ? renew(stale) : null),
    install: (pair) => store.alone(() => store.save(pair)),
    async refresh() {
      if (writes === 'off') throw new AmoError('writes_off', { operation: EXCHANGE })
      const keys = await store.read()
      return keys && renew(keys.access_token)
    },
  }
}

/** For one program and for tests. A restart forgets the pair, and with it the access to the account: keep it elsewhere. */
export function createMemoryStore(pair: StoredKeys): KeyStore & { ended: KeyDeath | null } {
  let keys: StoredKeys | null = pair
  let last: Promise<unknown> = Promise.resolve()
  return {
    ended: null,
    read: async () => keys,
    alone(work) {
      const mine = last.then(work, work)
      last = mine
      return mine
    },
    async save({ access_token, refresh_token, origin }) {
      keys = { access_token, refresh_token, origin }
      this.ended = null
    },
    async move(origin) {
      if (keys) keys = { ...keys, origin }
    },
    async end(why) {
      keys = null
      this.ended = why
    },
  }
}
