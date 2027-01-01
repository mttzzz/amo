# The test server

`@mttzzz/amo/test` is a server that behaves like amo, traps included. It runs in Bun, and in Node where the package is loaded by `tsx` or bundled in ([README](../README.md)), on a free port of 127.0.0.1, for any program that speaks API v4: a portal, a widget emulator, a document engine, or a client of this library. What it does in the normal course follows `docs/facts.md`.

## Start

```ts
import { startAmo } from '@mttzzz/amo/test'

await using server = await startAmo({ leads: [{ id: 1001, name: 'First' }] })
server.origin // http://127.0.0.1:<port>: give it to a built application
server.fetch // for a client that keeps https://example.amocrm.ru: the request comes here, whatever its host
server.keys = ['secret'] // only these bearer keys; by default any key is accepted, none is 401
```

Beside the seed, `startAmo` takes `now` (seconds or a function, for tests that stand still), `port`, `perSecond` (above it an honest 429, a sliding second of real time) and `keepAlive`. `server.close()` also kills open connections.

**A test of a silence need not sit it out:** `createAmo({ pausesMs: [0] })` repeats at once what it would repeat after 0.3, 1 and 3 seconds; `createPage` and `createAmojo` take it too. After a 429 the budget keeps its own second of silence: a `budget` of the test's own (`{ turn: async () => 0, limited() {} }`) does not.

Every answer closes its connection. With `keepAlive: true` connections are kept, as amo keeps them, and what a client then repeats by itself is seen in `server.requests`: Bun sends a DELETE again when a kept connection closes without an answer, unless it asked `keepalive: false`.

## Signing in

`server.signIn` is amo's side of an integration: the installation, the exchange of keys, the removal. An exchange goes by the address of the account (`example.amocrm.ru`), never by `server.origin`, so whoever signs in takes `server.fetch`:

```ts
import { createAmo } from '@mttzzz/amo'
import { createMemoryStore, createOAuth, createTokens } from '@mttzzz/amo/oauth'

await using server = await startAmo({ leads: [{ id: 1001 }] })
const { clientId, clientSecret, redirectUri } = server.signIn // your own: `startAmo({ signIn: { clientId, … } })`
const oauth = createOAuth({ clientId, clientSecret, redirectUri, fetch: server.fetch })

const installed = oauth.readInstalled(server.signIn.install('state-1'))! // what amo brings to `redirectUri`
const pair = await oauth.exchangeCode(installed.origin, installed.code)
const store = createMemoryStore(pair)
const tokens = createTokens({ oauth, store, writes: 'on' })
const amo = createAmo({ origin: pair.origin, tokens, fetch: server.fetch })
```

- Once a pair has been given out, only its keys (and `server.keys`) are accepted. `server.signIn.pageToken()` and `botToken()` are what amo signs for `readPageToken` and `readBotToken`.
- **Removal:** `await oauth.readRemoved(server.signIn.remove())` is `{ account_id: 1 }` and every key is dead: `tokens.refresh()` answers `null`, `store.ended` is `'removed'`.
- **A client that has moved:** `server.trap('renamed')`. The old address answers 401 «Account not found», the lookup by the key names `renamed.amocrm.ru`, which works. A client over `createTokens` follows it and writes the new address into the store; without `writes: 'on'` there, or with `{ get: () => key }`, the request fails with `moved`, and `movedTo` says where.

## Without a port

`createAmoHandler(seed)` is the same account for a program that serves amo's page beside its own things: `handle(request)` gives a `Response`, or `null` for an address this server does not know. `page: true` lets requests without a key in, as those of the employee `account.current_user_id`. `reset(seed)` puts another account in its place (without a seed the first one), with no traps, keys and requests left; `startAmo` has it too.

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

Also `users`, `pipelines`, `companies`, `tasks`, `notes`, `unsorted`, `links`, `lossReasons`, `events`, `otherFields` (of `customers`, `segments`, `catalog:<id>`), `fieldGroups`, `roles`, `widgets`, `cardLooks`. A fresh account has pipeline 100 with the stages 101 (incoming), 102, 103, 142, 143; user 1, an administrator, whose key every key is; the fields every account has: PHONE (91) and EMAIL (92) of contacts and companies, POSITION, WEB, ADDRESS, and the 19 marks of advertising of a deal (`UTM_SOURCE`, …).

## Looking at what was done

- `server.world`: the account as it is now, to read and to change by hand. Entities, tasks, notes, users and pipelines are Maps by id, `unsorted` is a Map by uid, `fields.<entity>`, `links` and `events` are arrays.
- `server.requests`: every request with `method`, `path`, `query`, `body`, `status` (`null`: nothing was answered), `ignored`, and `key`: which key it came with, as `keyMark(key)` gives it, never the key itself.
- `ignored` lists what amo swallows without a word: unknown parameters, filters, orders, values of `with` and keys of a body, a missing contact of a new deal. Assert that it is empty to catch a misspelt name.

## Traps

```ts
const remove = server.trap('empty_200', { on: 'GET /api/v4/leads', times: 1 })
```

`on` is `'*'` (default) or a method and a path pattern (`'GET /api/v4/{entity_type}/notes'`); without `times` a trap stays until `remove()`. An unknown name or address throws. `TRAPS` holds each trap with what amo does and when it is met.

| Trap                                      | What happens                                                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `empty_200`                               | 200 with an empty body; the work is done                                                                      |
| `null_200`                                | 200 with the JSON `null`; the work is done                                                                    |
| `html`                                    | 200 with an HTML page; nothing done                                                                           |
| `broken_json`                             | half of the JSON                                                                                              |
| `cut_off`                                 | the connection breaks in the middle of the answer                                                             |
| `hang`                                    | never answers                                                                                                 |
| `no_answer` / `lost_answer`               | the connection is closed, before / after the work                                                             |
| `gateway_timeout`                         | the work is done, the answer is 504; `wait` ms before it                                                      |
| `unavailable`                             | 502 or `status`; nothing done                                                                                 |
| `limited`, `blocked`, `invalid_scope`     | 429 without `Retry-After`, 403, 403 «Invalid scope»                                                           |
| `false_402`, `not_paid`                   | 402                                                                                                           |
| `over_plan`                               | writes refused: «Not enough rights», «Payment Required», «Код ошибки 205»; a PATCH of several names each deal |
| `try_again`                               | 400 «Возникла системная ошибка…»                                                                              |
| `file_not_found`                          | 404 «File not found.» as JSON, though the thing is there; nothing done                                        |
| `no_words`                                | 400 with an empty body; nothing done                                                                          |
| `no_list`, `bad_element`                  | a list is missing, or one `id` in it is a string, of an event a number (`id: 'missing'`: absent)              |
| `whole_bin`                               | contacts and companies come out of the bin whole, `is_deleted: false`                                         |
| `request_stays`                           | a write moves the deal of an incoming request on, and the request stays in `GET leads/unsorted`               |
| `short_page`, `foreign_next`, `same_page` | a short page without `next`, `next` on a foreign host, `page` ignored                                         |
| `filters_ignored`                         | everything is returned                                                                                        |
| `accepted_202`                            | a write answers 202 and is never done; `done: 'later'`: after the next request                                |
| `key_refused_here`                        | 401 «Access denied.» to the method it is set `on`; the key is good to `GET /account`                          |
| `ip_refused`                              | 401 to everything, the exchange of keys too: the request comes from an address not let in                     |
| `admin_only`                              | 403 «Admin access only» to users: the key's person is no administrator                                        |
| `switched_off`                            | refused with amo's words for a function that is off (`text`, `status`)                                        |
| `renamed`                                 | 401 `x-error: Account not found`; `/oauth2/account/subdomain` names the new address, which works              |
| `quota_full`                              | 402 «Upload limit exceeded» to a new upload: a person's token at a full Drive                                 |
| `session_gone`                            | the upload session is forgotten: 404 to its part                                                              |
| `call_not_found`                          | a call: 400 «Entity not found» (263) although the card is there, as for a contact just made                   |
| `heavy_range`                             | a range of time wider than `wider` seconds (a day) never answers; with `status` it answers that               |
| `loose_seconds`                           | events of one second are ordered anew for every depth of a page: pages overlap and lose some                  |

## Cards

The filter of a list by custom fields is refused («Invalid filter for current account») unless the seed says `account: { is_api_filter_enabled: true }`; the lists of amo's own page (`/ajax/leads/list/`, `/ajax/contacts/list/…`) filter by fields in both. Seeds `elementLinks` (elements of lists tied to cards) and `subscriptions` (followers by deal id). Tags of contacts and companies are one list. As amo does: a change of several with an unknown id writes the others, a link of several writes what it can and refuses the whole, one unknown id empties the bulk list of links, and the answer to a creation of several deals names the wrong contacts.

## Drive

The same server is Drive: `drive_url` of its account is its own address, unless the seed names another. It holds sessions, parts, files with versions and the bin, links that need no key (after a minute of the account's clock they move to a storage address that lives two days, also past a deletion), and the files of cards. It misleads as Drive does: a part sent twice is appended (only the last is refused the second time, 409), an unknown filter is ignored, a PUT of a file in the bin or of a uuid in capitals is accepted and ties nothing, the answer to an upload names a second before the one the file is kept with. A key whose claims lack `files` hears 401 of Drive and 403 «Invalid scope» of the card files. With `page: true` an employee lacks no right: `POST /ajax/v4/files/issue_token` gives a token of four hours, Drive takes it in `X-Auth-Token` alone (a dead one is 401), and it is held to the quota; `server.world.drive.pageTokens` are those given.

```ts
await startAmo({
  drive: {
    max_part_size: 4, // 524288 by default: a short file then takes several parts
    files: [{ name: 'offer.pdf', content: 'bytes', cards: [{ entity: 'leads', id: 1001 }] }],
  },
})
```

Also `limit` (bytes of the plan), `max_file_size`, and of a file `uuid`, `mime_type`, `created_at`, `created_by` (`external`: a client, `bot`), `deleted`. `server.world.drive` holds `files`, `sessions` and `ties`. Files of buyers are not modelled: those of a `customers` card answer 404.

## Lists and buyers

Lists, their elements and the switch of products; buyers with their mode, purchases, bonus points, statuses, segments and ties; the agents of Amma and Kommo's AI host. Seeds: `catalogs`, `catalogElements`, `productsEnabled`, `customers`, `customerStatuses`, `segments`, `transactions`, `agents`, and `otherFields` for the fields of buyers, segments and lists (`catalog:<id>`). A list is given the fields amo gives one of its kind; buyers are off unless `account.customers_mode` says otherwise.

## amo's own page addresses

What `@mttzzz/amo/private` calls (`docs/private.md`), misleading as amo does: deleting and restoring (a card takes its tasks and notes into the bin with it), the search of the header, sums, limits, people, the account at once, renaming a source. As at amo they take only `x-requested-with: XMLHttpRequest` and refuse with a page of HTML; forms are read with PHP brackets; traps work there too. Their seeds are `catalogs`, `catalogElements`, `sources`, `limits` and a user's `phone_number`. The key's user deletes what his rights let him: `rights: { leads: { delete: 'M' } }` keeps the deals of others. The token of the page asked past its cache (`disposable_token`) is signed for `server.signIn.clientId`, and a request with a key is refused it.

## Sources, buttons, bots, templates, talks, short links, webhooks, chats

They mislead as amo does: a removed source comes back under its `external_id` with its old name, a switched off bot takes its run and does nothing, removing a missing template is a 500. Seeds:

```ts
await startAmo({
  sources: [{ external_id: 'site', name: 'Site' }], // without `external_id`: amo's own, which `/sources` does not tell
  bots: [{ id: 1, name: 'Bot', active: false }],
  botWaits: [7], // waiting steps a `continue` may answer
  chatTemplates: [{ id: 5, type: 'waba' }],
  talks: [{ talk_id: 1, contact_id: 3, entity_type: 'lead', entity_id: 10 }],
  talkMessages: [{ talk_id: 1 }],
  webhooks: [{ destination: 'https://example.com/hook', disabled: true }],
  channel: { id: 'channel', secret: 'secret' }, // the channel of chats; without it chats and messages are refused
})
```

`server.world` holds what was done: `botRuns`, `botReplies`, `shortLinks`, `websiteButtons`, `amojo` (the chats of the signed host, which is served here too). amo switching a webhook off is `server.world.webhooks.get(id).disabled = true`; an integration without a widget is the trap `switched_off` with the text «Integration needs widget to perform this operation». What a channel opens (talks, their messages, chats of contacts, amojo) is as the reference tells it.

## Notes, tasks, calls, events

The lists, writes and refusals of notes (of buyers too, unless `customers_mode` is `disabled`) and tasks, `POST /api/v4/calls`, the window of a call, and events. Writes of deals, contacts, companies, notes and tasks make events (`server.world.events`); a seed may add its own. It misleads as amo does: new notes for several cards of which one is missing write the others and refuse; a change of several tasks leaves the missing out of a 200; a result for a task completed this very second is «Task not modified», of that one alone, the others of a batch written (with a standing `now`: whenever it was completed at that moment).

## Not there yet

Webhooks as their sender. Addresses that are not there answer 501 and say so in the console, so that a gap here does not pass for an answer of amo.
