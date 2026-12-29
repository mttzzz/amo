# Signing in an integration

```ts
import { createOAuth, createTokens } from '@mttzzz/amo/oauth'

const oauth = createOAuth({ clientId, clientSecret, redirectUri })
const amo = createAmo({ origin, tokens: createTokens({ oauth, store, writes: 'on' }) })
```

| Call                                          | What to know                                                                                                                                                 |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `authUrl({ state, region, mode })`            | where to send a person who is to let us in                                                                                                                   |
| `readInstalled(query)`                        | what amo came with to `redirectUri`: `{ origin, code, state }`, or `null`. **The secret goes to `origin`**: only a host of amo passes                        |
| `exchangeCode(origin, code)`                  | the first pair. A code works once; after `unknown_outcome` only a new installation helps                                                                     |
| `readRemoved(query)`                          | the hook of a removal, `null` unless amo has signed it. **It also comes seconds after a new installation, for the former one**: ask `tokens.refresh()` first |
| `readPageToken(token)`, `readBotToken(token)` | who asks: `X-Auth-Token` of amo's page, the token of a bot's block. `null` for a forged, an expired or a foreign one                                         |
| `addressOf(pair)`                             | where the account lives now; `null`: amo does not know the key any more                                                                                      |
| `deathOf(error)`                              | why a refresh key is dead, `null` when the refusal is about something else                                                                                   |

## The store

`createTokens` keeps the pair in a row of the project's database. All it asks for is to read it, and to be alone with it while a key is exchanged. A whole store over Postgres (`sql` of Bun or of `postgres`), as it was tried with two programs, 400 accounts and a pool of ten connections:

```sql
CREATE TABLE amo_keys (account_id bigint PRIMARY KEY, origin text NOT NULL, access_token text NOT NULL, refresh_token text NOT NULL, ended text);
CREATE TABLE amo_key_turns (account_id bigint PRIMARY KEY, holder uuid NOT NULL, until timestamptz NOT NULL);
```

```ts
export function storeOf(sql: SQL, account: number): KeyStore {
  const row: LockedKeys = {
    async read() {
      const [pair] = await sql`
        SELECT origin, access_token, refresh_token FROM amo_keys WHERE account_id = ${account} AND ended IS NULL`
      return pair ?? null
    },
    async save({ origin, access_token, refresh_token }) {
      await sql`
        INSERT INTO amo_keys (account_id, origin, access_token, refresh_token)
        VALUES (${account}, ${origin}, ${access_token}, ${refresh_token})
        ON CONFLICT (account_id) DO UPDATE SET origin = excluded.origin, ended = NULL,
          access_token = excluded.access_token, refresh_token = excluded.refresh_token`
    },
    async move(origin) {
      await sql`UPDATE amo_keys SET origin = ${origin} WHERE account_id = ${account}`
    },
    async end(why) {
      await sql`UPDATE amo_keys SET ended = ${why} WHERE account_id = ${account}`
    },
  }
  return {
    read: row.read,
    async alone(work) {
      const me = crypto.randomUUID()
      const take = () => sql`
        INSERT INTO amo_key_turns (account_id, holder, until) VALUES (${account}, ${me}, now() + interval '3 minutes')
        ON CONFLICT (account_id) DO UPDATE SET holder = excluded.holder, until = excluded.until
          WHERE amo_key_turns.until < now()
        RETURNING holder`
      while ((await take()).length === 0) await sleep(200)
      try {
        return await work(row)
      } finally {
        await sql`DELETE FROM amo_key_turns WHERE account_id = ${account} AND holder = ${me}`
      }
    },
  }
}
```

- **The turn is a row and not a lock**, because amo may be silent for two minutes, and a lock (`pg_advisory_lock`) holds a connection all that time: as many exchanges as the pool has connections then wait for each other for ever. Whoever takes a lock all the same gives `work` a row that speaks through the connection of the lock. No transaction around the whole either: `move` has to stay when what comes after it fails.
- A program killed in the middle leaves its turn behind for three minutes; whoever comes next exchanges the same key once more, which amo allows for half an hour.

The pair of a new installation comes in by `tokens.install(await oauth.exchangeCode(origin, code))`, which waits for whoever is exchanging the former one. Compare `state` with what you gave to `authUrl` before that.

- **An exchange kills the access key of every program at once.** So nobody keeps a key: `get` reads the row before every request.
- **`writes` is `off` by default**, as in the client. A copy of production that exchanges keys ends the installation of production.
- **A lost answer has to be asked for again within half an hour.** For that long amo gives a new pair for the same refresh key once more, unless the next one has been exchanged itself; afterwards only a new installation helps. So a `refresh` that failed or was cut off (a rollout, a crash before `save`) goes back into the queue for some minutes later, never for the next night. The access key of the row is dead meanwhile: the next request that needs it exchanges too.
- `outrun` means that the key has been exchanged and what came of it is not in this store: the half hour is over, or a copy of the database exchanges too. `expired` is ours as well: nobody asked for three months.
- **`removed` is said of a client who has switched the integration off, and of all clients at once when the secret of the integration is made anew.** Before a job writes to many of them, look whether it is many.
- **Nobody is removed by one word of amo.** `removed` is said only after the common host of amo, too, knows the key no more: a renamed account answers 404, and at the wrong zone (`kommo.com` for `amocrm.ru`) amo calls a living key revoked.
- For the request that needed the key a refused exchange is `unauthorized` (with amo's hint in `faults`) or `moved` (no account at this address, and amo does not say where it is); a silent amo is `unavailable`.
- `tokens.refresh({ ifExpiresWithin: 43_200 })` once a night for every account, so that nobody meets a dead key by day and a refresh key never grows three months old. Whether the key is due is decided in the turn, so two programs over the same accounts exchange each key once; without `ifExpiresWithin` it is exchanged in any case.
- **An account may change its address.** `get` gives the key together with the present one, and the client follows: a request that meets no account at the old address asks amo for the new one, has it written down (`move`) and goes there. With `writes: 'off'` nothing is written down, and the request fails with `moved` and `movedTo`.

A key that lives for years (`{ get: () => key }`) needs none of this. It dies with a new secret of the integration.
