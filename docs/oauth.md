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

`createTokens` asks a few things of the project, usually of one row in its database:

```ts
const store: KeyStore = {
  read: () => …,          // the pair now, or null
  alone: (work) => …,     // work while nobody else does it for this pair: pg_advisory_lock, a lock of Redis (two minutes at least)
  save: (pair) => …,      // instead of the former one
  move: (origin) => …,    // only the address: the account has moved
  end: (why) => …,        // the refresh key is dead: 'removed', 'outrun', 'expired', 'broken'
}
```

The pair of a new installation comes in by `tokens.install(await oauth.exchangeCode(origin, code))`, which waits for whoever is exchanging the former one. Compare `state` with what you gave to `authUrl` before that.

- **An exchange kills the access key of every program at once.** So nobody keeps a key: `get` reads the row before every request.
- **`writes` is `off` by default**, as in the client. A copy of production that exchanges keys ends the installation of production.
- **Nothing is lost with a lost answer.** amo gives a new pair for the same refresh key again until the next one has been exchanged itself. A program that was stopped before `save` leaves a row that still works.
- `outrun` means that somebody else holds a newer pair: a copy of the database that exchanges too. `expired` is ours as well: nobody asked for three months.
- **`removed` is said of a client who has switched the integration off, and of all clients at once when the secret of the integration is made anew.** Before a job writes to many of them, look whether it is many.
- **Nobody is removed by one word of amo.** `removed` is said only after the common host of amo, too, knows the key no more: a renamed account answers 404, and at the wrong zone (`kommo.com` for `amocrm.ru`) amo calls a living key revoked.
- For the request that needed the key a refused exchange is `unauthorized` (with amo's hint in `faults`) or `moved` (no account at this address, and amo does not say where it is); a silent amo is `unavailable`.
- `tokens.refresh()` exchanges a key that is still good. Once a night for every account, so that nobody meets a dead one by day and a refresh key never grows three months old.

A key that lives for years (`{ get: () => key }`) needs none of this. It dies with a new secret of the integration.
