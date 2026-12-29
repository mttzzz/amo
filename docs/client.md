# The client

```ts
import { createAmo, createBudget, isAmoError } from '@mttzzz/amo'

const amo = createAmo({
  origin: 'https://example.amocrm.ru',
  tokens: { get: () => key }, // asked before every request; add `renew(stale)` if the key is yours to exchange
  budget: createBudget({ perSecond: 3 }), // your share of the seven requests a second amo allows one integration
  writes: 'on', // off by default
})
```

What is amo's keeps amo's name (`status_id`, `_embedded.contacts`), what is ours is camelCase. Moments are seconds, as in amo.

| Call                                                                             | What to know                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `leads.get(id, { with: ['contacts'] })`                                          | `null`: there is none, or it is deleted. What `with` names is there, even when empty                                                                                                                                                                                                                                                            |
| `leads.byIds(ids)`                                                               | a `Map`; whoever is not in it does not exist                                                                                                                                                                                                                                                                                                    |
| `contacts.pages({ query, with, updated, order })`                                | `for await (const { items, rejected } of …)`; `rejected` are elements in a shape nobody can read. **`leads.pages` leaves out the deals among the incoming requests**, amo does so; `unsorted.pages` and `leads.byIds` have them                                                                                                                 |
| `leads.create({ name, fields, tags, contacts, company })`                        | the first contact is the main one. **amo leaves out a contact that does not exist without a word**                                                                                                                                                                                                                                              |
| `leads.createComplex({ lead, contact, company })`                                | all in one request, all or nothing; `contact` is a new one or `{ id }`                                                                                                                                                                                                                                                                          |
| `leads.update(id, { price, fields, tags: { add, remove } })`                     | changes only what is named; other tags stay. Nothing named, nothing sent: `null`. **On a deal among the incoming requests it accepts the request**: ask `directory.isIncoming(lead)` first                                                                                                                                                      |
| `leads.link(id, { contacts: [5] })`                                              | twice is no fault, a contact that does not exist is `invalid`                                                                                                                                                                                                                                                                                   |
| `leads.notes(id).add(…)`, `.pages(…)`                                            | a note accepts no request                                                                                                                                                                                                                                                                                                                       |
| `tasks.create(…)`, `tasks.pages({ entity_type, entity_id })`                     |                                                                                                                                                                                                                                                                                                                                                 |
| `unsorted.addForm(…)`, `addCall`                                                 | `{ uid, lead_id, contact_id, isNew }`. The same again brings back what is there (`isNew: false`). `source_uid` is your own id of the request, `created_at` its moment, both the same in every repeat. In amo `form_id` becomes `1/<source_uid>`: without it two visitors without names within one second are one to amo, and the second is lost |
| `unsorted.get`, `pages`, `accept`, `decline`                                     |                                                                                                                                                                                                                                                                                                                                                 |
| `directory.field`, `stage`, `person`, `account`, `fields`, `pipelines`, `people` | asked once for all that wait, remembered for ten minutes; what is missing is asked for once more; when amo is silent or takes longer than two seconds, the last known answer serves, up to a day old. Of `with` only `signal` reaches it                                                                                                        |
| `call('GET /api/v4/sources/{id}', { path: { id } })`                             | any other method of the reference. Its types are Kommo's word and are not checked                                                                                                                                                                                                                                                               |
| `with({ attempts: 1, signal, priority: 'low' })`                                 | the same client in another manner: one deadline for several questions, a walk that gives way. `low` gets a turn only when no `high` one waits                                                                                                                                                                                                   |

## Fields

`fields: { 501: 'text', UTM_SOURCE: 'google', 502: null }`, by id or code; `null` clears. The kind of value goes by the type of the field, see `FieldInput`. A field that does not exist, an option outside the list, an empty string, a day written otherwise than `2026-12-31`, a text longer than amo takes: all of them are named at once in an `invalid` error before anything is sent. `{ cut: true }` as the last argument cuts long texts instead. Emoji are left out of every text: amo keeps none, and in the name of a deal or in a UTM field it loses all that follows one.

Where a bad value must cost the field and not the request:

```ts
const { accepted, problems } = await amo.directory.check('leads', values)
await amo.leads.update(id, { fields: accepted }) // and `problems` into your journal
```

Reading: `fieldValue(lead, 501)`, `fieldValues`, `phonesOf`, `emailsOf`, `dayOf(seconds)`.

## Errors

One class, `AmoError`, sorted by `kind`. It carries the method, the path's template, the code and the faults, never a value, a key or a query: it may go into a log as it is.

| `kind`                                                        | What to do                                                                                                                                                        |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `limited`, `unavailable`                                      | passes by itself: nothing was written, ask again later (`retryAfterMs`)                                                                                           |
| `unauthorized`, `forbidden`, `not_paid`, `over_plan`, `moved` | the state of the client's account. `moved` holds the new address in `movedTo` when amo has told it; `forbidden` holds `scopes` when the integration lacks a right |
| `invalid`, `not_found`, `writes_off`                          | ours: repeating changes nothing                                                                                                                                   |
| `unknown_outcome`                                             | a write may have arrived: look first                                                                                                                              |

- Repeats are the library's: a read four times (after 0.3, 1 and 3 s), a write only after a 429 or when it surely never left. One attempt lasts 30 seconds at most.
- **A deadline of your own (`signal`) is no `AmoError`**: a read, and a write that has not left yet, fail with the reason of the signal; a write already under way fails with `unknown_outcome`.
- Your own `fetch` (a proxy, a chain of exits) says with `neverSent` on its error whether a write may be repeated: `true` when not a byte has left through any exit, `false` when one may have carried it. Without the mark the usual codes decide (`ECONNREFUSED`, `ENOTFOUND`, …).
- `observe` hears of every attempt: operation, status, `kind`, times. No query, no body.
- **`not_paid` may be untrue** for some minutes, mostly at night: one 402 does not prove that the client has not paid.
- **`forbidden` without `scopes` has two meanings** amo does not tell apart: no right to this thing, or an account closed for too many requests. Do not switch a client off for one of them.

### After `unknown_outcome`

| Write                         | How to look                                                                                                                                                                  |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unsorted.addForm`, `addCall` | send it again as it was: what had arrived is found. Only a request that somebody has accepted or declined meanwhile is no longer seen, and would be added anew               |
| `unsorted.accept`, `decline`  | `unsorted.get(uid)`: `null` means that it is done                                                                                                                            |
| `createComplex`, `create`     | amo keeps no mark of ours (`request_id` only comes back in the answer). Find the contact by phone with `with: ['leads']` and compare `created_at` with the moment of sending |
| `update`, `link`, `tags`      | send it again: the same twice changes nothing                                                                                                                                |
| `notes.add`                   | a call is found by `params.uniq`, others by their text: `notes(id).pages({ updated: { from } })`                                                                             |
| `tasks.create`                | `tasks.pages({ entity_type, entity_id: [id] })`                                                                                                                              |
