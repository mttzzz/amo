# What this library is

A client of amoCRM and Kommo (one product, one API) for TypeScript on Bun and Node. It is written from nothing to replace several half-clients that grew inside projects. This page is the frame; a part that is built gets its own page and leaves here.

## Principles

1. **It knows amo and nothing else.** No database, no environment, no framework, no idea of who the accounts belong to. What differs between projects comes in through small interfaces:
   - `tokens`: `get()` and `renew(old)`. Ready ones: a long-lived key; OAuth with a store and a lock given by the project; a key handed out by another service with its share of requests.
   - `budget`: a turn before every attempt, two priorities, silence after a 429. Ready: in one process.
   - `cache` of dictionaries: memory by default, a table of the project if it wants.
   - `fetch`: the way out (a proxy, a chain of exits) is the project's.
2. **Nothing is copied «just in case».** Fields, stages and people are asked when needed and remembered for minutes. An id that is not in the memory makes it ask once more; when amo is silent the last known answer is used. amo has no webhook for a changed field, stage or person, so a copy in a database is always older than its owner thinks.
3. **Silence and nonsense never look like «nothing found».** An empty 200, broken JSON, an answer without the expected list are failures. 204 is the only «nothing». What came back is checked against what was asked: some of amo's servers ignore a filter they do not know and return everything.
4. **A write that may have arrived is not sent twice.** It is repeated after a 429 or when the request never left. A timeout of a write is told to the caller as `unknown_outcome`, with a way to look (a note's `uniq`, a request id).
5. **Clearing is clearing, a mistake is loud.** `null` clears a field. An unknown field, a value outside the list, a date of the wrong kind is an error before the request. A text that amo would refuse for its length is cut only when the caller has said so.
6. **In development nothing is written.** Writes are off until the project turns them on: copies of production hold live keys.
7. **Errors are types and carry the method, the path and the code, nothing else**: `unauthorized`, `forbidden` (with the missing scope when the key tells it), `not_paid`, `not_found`, `invalid` (with the fields), `limited`, `unavailable`, `unknown_outcome`, `moved` (the account changed its address). Never a body, a key, a query string.
8. **Every trap is a case of the test server.** Whoever meets one adds it there first, then cures it here.

## Shape

```ts
const amo = createAmo({ account: { subdomain: 'example', zone: 'ru' }, tokens, budget, writes: 'on' })

const lead = await amo.leads.get(1001, { with: ['contacts'] }) // Lead | null
for await (const page of amo.leads.pages({ updated: { from }, order: 'updated_at' })) { … }
await amo.leads.update(1001, { price: 500, fields: { [fieldId]: '2026-12-31', [other]: null } })
await amo.leads.notes(1001).add({ type: 'common', text })
await amo.unsorted.accept(uid, { userId, stageId })

const fields = await amo.directory.fields('leads') // remembered, asked again on a miss
const person = await amo.directory.person(id) // null: amo does not know him any more
```

| Entry | What |
|---|---|
| `@mttzzz/amo` | client, resources of API v4, `directory`, typed fields, pages, several questions at once with one deadline |
| `/oauth` | exchange of a code and of a refresh key under a lock, the page's one-time token, the removal hook, the address of an account that has moved |
| `/webhooks` | amo's form body into typed events; `ensure()`: create, notice that amo has switched it off in silence, restore |
| `/walk` | walking large lists by time with a saved place: right borders per list, windows in parallel |
| `/files` | amo Drive |
| `/chats` | the chats API with its signature; reading chats and mail apart, as private |
| `/private` | what amo's own page uses and no document promises (people with departments, deleting, moving many deals), each with the day it was last seen working |
| `/test` | a server that behaves like amo, with all its traps |

- **Types and the table of methods are generated** from the official reference: Kommo publishes a machine-readable definition of 155 operations, 146 with the shape of the answer. They are corrected by hand where amo behaves otherwise; a correction has a case in `/test` and a line in `docs/facts.md` saying where and when it was seen. A test names every official method the library does not support, and a script tells when the reference has changed.
- **The Russian reference** has sections Kommo lacks (customers, products, filters, agents): read by hand.
- **`amo fields`** writes the ids of one account's fields into a typed file, for a project with a single account: a renamed or deleted field is then an error of types, not of a night.
- Answers are read softly: only what is used is required, unknown keys pass, one bad element does not spoil the page.
- `zod` is the only dependency, and a consumer that needs only types (`import type`) pays nothing.

## The test server

`/test` is half of the library's worth: it is what a portal, a widget's emulator and a document engine are tested against. It runs in Bun beside another server, takes its data from outside, and lets a test turn on one trap at a time:

- 204 for nothing; short pages in the middle of a list; `_links.next` with a foreign host; the order inside one second undefined; borders of a time filter that differ by list;
- a false 402 at night, an empty 200, HTML instead of JSON, a hanging request, a broken connection in the middle of an answer;
- 504 after 20 s to a creation of 250 deals, all of which exist; 202 for a write that was only accepted;
- filters ignored in silence; an unknown field dropped in silence; an enum outside the list;
- any write to an incoming request accepts it;
- a key exchanged once and dead afterwards, two programs exchanging it at the same moment;
- **as the sender of webhooks:** a form body, 2.0 s of patience, then a repeat from another agent after seconds to minutes, no repeat after a 4xx, the hook switched off in silence after a run of failures.

**Contract with reality:** a script asks a technical account the questions the test server answers and compares. Once a week by a timer. When amo changes, we learn it before a client does.

## Limits

7 requests a second for one integration, 50 for one account, no counter and no `Retry-After` in any answer. Several programs on one key share its seven: whoever hands the key out names the share (`perSecond`), and hears of a 429 from the others.

## Order of work

1. The core, `directory`, errors, budget, `/test`; resources in the order the first user needs them.
2. `/oauth`, `/webhooks`.
3. The second user, who reads a whole large account: `/walk`, the rest of the lists.
4. `/files`, `/chats`, `/private`, `amo fields`, the weekly comparison.

About 3,000 lines by hand and as many of tests; types are generated.
