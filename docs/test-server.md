# The test server

`@mttzzz/amo/test` is a server that behaves like amo, traps included. It runs in Bun and in Node on a free port of 127.0.0.1, for any program that speaks API v4: a portal, a widget emulator, a document engine, or a client of this library. What it does in the normal course follows `docs/facts.md`.

## Start

```ts
import { startAmo } from '@mttzzz/amo/test'

await using server = await startAmo({ leads: [{ id: 1001, name: 'First' }] })
server.origin // http://127.0.0.1:<port>: give it to a built application
server.fetch // for a client that keeps https://example.amocrm.ru: the request comes here, whatever its host
server.keys = ['secret'] // only these bearer keys; by default any key is accepted, none is 401
```

Beside the seed, `startAmo` takes `now` (seconds or a function, for tests that stand still), `port`, `perSecond` (above it an honest 429, a sliding second of real time) and `keepAlive`. `server.close()` also kills open connections.

Every answer closes its connection. With `keepAlive: true` connections are kept, as amo keeps them, and what a client then repeats by itself is seen in `server.requests`: Bun sends a DELETE again when a kept connection closes without an answer, unless it asked `keepalive: false`.

## Seed

Records in amo's own shape, as partial as you like; ids, times, names and links are filled in. A seed that cannot be true (a deal in a stage that does not exist, a value outside a list) is an error at the start.

```ts
await startAmo({
  account: { datetime_settings: { timezone: 'Europe/Moscow' } },
  fields: { leads: [{ id: 501, type: 'select', name: 'Source', enums: [{ id: 1, value: 'Site' }] }] },
  contacts: [
    { id: 5, name: 'Known', custom_fields_values: [{ field_code: 'PHONE', values: [{ value: '375290000001' }] }] },
  ],
  leads: [{ id: 1001, price: 500, _embedded: { contacts: [{ id: 5 }], tags: [{ name: 'vip' }] } }],
})
```

Also `users`, `pipelines`, `companies`, `tasks`, `notes`, `unsorted`, `links`, `lossReasons`, `events`. A fresh account has pipeline 100 with the stages 101 (incoming), 102, 103, 142, 143; user 1, an administrator, whose key every key is; the fields every account has: PHONE (91) and EMAIL (92) of contacts and companies, POSITION, WEB, ADDRESS, and the 19 marks of advertising of a deal (`UTM_SOURCE`, …).

## Looking at what was done

- `server.world`: the account as it is now, to read and to change by hand. Entities, tasks, notes, users and pipelines are Maps by id, `unsorted` is a Map by uid, `fields.<entity>`, `links` and `events` are arrays.
- `server.requests`: every request with `method`, `path`, `query`, `body`, `status` (`null`: nothing was answered) and `ignored`.
- `ignored` lists what amo swallows without a word: unknown parameters, filters, orders, values of `with` and keys of a body, a missing contact of a new deal. Assert that it is empty to catch a misspelt name.

## Traps

```ts
const remove = server.trap('empty_200', { on: 'GET /api/v4/leads', times: 1 })
```

`on` is `'*'` (default) or a method and a path pattern (`'GET /api/v4/{entity_type}/notes'`); without `times` a trap stays until `remove()`. An unknown name or address throws. `TRAPS` holds each trap with what amo does and when it is met.

| Trap                                      | What happens                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `empty_200`                               | 200 with an empty body; the work is done                                                         |
| `null_200`                                | 200 with the JSON `null`; the work is done                                                       |
| `html`                                    | 200 with an HTML page; nothing done                                                              |
| `broken_json`                             | half of the JSON                                                                                 |
| `cut_off`                                 | the connection breaks in the middle of the answer                                                |
| `hang`                                    | never answers                                                                                    |
| `no_answer` / `lost_answer`               | the connection is closed, before / after the work                                                |
| `gateway_timeout`                         | the work is done, the answer is 504; `wait` ms before it                                         |
| `unavailable`                             | 502 or `status`; nothing done                                                                    |
| `limited`, `blocked`, `invalid_scope`     | 429 without `Retry-After`, 403, 403 «Invalid scope»                                              |
| `false_402`, `not_paid`                   | 402                                                                                              |
| `over_plan`                               | writes refused: «Not enough rights», «Payment Required», «Код ошибки 205»                        |
| `try_again`                               | 400 «Возникла системная ошибка…»                                                                 |
| `no_words`                                | 400 with an empty body; nothing done                                                             |
| `no_list`, `bad_element`                  | a list is missing, or one `id` in it is a string (`id: 'missing'`: absent)                       |
| `short_page`, `foreign_next`, `same_page` | a short page without `next`, `next` on a foreign host, `page` ignored                            |
| `filters_ignored`                         | everything is returned                                                                           |
| `accepted_202`                            | a write answers 202 and is never done; `done: 'later'`: after the next request                   |
| `renamed`                                 | 401 `x-error: Account not found`; `/oauth2/account/subdomain` names the new address, which works |

## amo's own page addresses

What `@mttzzz/amo/private` calls (`docs/private.md`), misleading as amo does: deleting and restoring, the search of the header, sums, limits, people, the account at once, renaming a source. As at amo they take only `x-requested-with: XMLHttpRequest` and refuse with a page of HTML; forms are read with PHP brackets; traps work there too. Their seeds are `catalogs`, `catalogElements`, `sources`, `limits` and a user's `phone_number`. The key's user deletes what his rights let him: `rights: { leads: { delete: 'M' } }` keeps the deals of others.

## Not there yet

Webhooks as their sender, OAuth, Drive, chats, the API of lists and products, customers, sources, widgets, and writes to the dictionaries (fields, pipelines, users, tags). Those addresses answer 501 and say so in the console, so that a gap here does not pass for an answer of amo.
