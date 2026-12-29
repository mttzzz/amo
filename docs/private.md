# Private methods

```ts
import { createPrivate } from '@mttzzz/amo/private'

const own = createPrivate(amo) // or `amo.with({ signal })`: the same key, budget and manners
const kept = await own.remove('leads', [1, 2])
```

These addresses are used by amo's own page. An integration's key opens them, no document promises them: they may change any day. Then the answer does not fit and the call fails (`unavailable`, for a write `unknown_outcome`), it never passes for an empty one. All were seen working on 29.12.2026 with the key of an integration on an account of amoCRM; on Kommo nobody has tried.

| Call                         | What to know                                                                                                                                                                                                                                                                             | Without it                                               |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `remove(what, ids)`          | resolves with the ids amo has **kept**. `leads`, `contacts`, `companies` go to the bin for 30 days, the rest for good: `tasks`, `notes` (calls too), `catalog_elements`, `catalogs`, `tags` (off the whole account). A hundred at a time, 0.7 to 1 s each; notes and catalogs one by one | no official way                                          |
| `restore('leads', ids)`      | how many came back out of the bin. Deals, contacts, companies                                                                                                                                                                                                                            | no official way                                          |
| `search(term)`               | deals, contacts and companies at once: how many, and the first five of each. **Finds a phone with another prefix** (`80…` for `+375…`)                                                                                                                                                   | `pages({ query })`: whole cards, the phone as it is kept |
| `sums(pipelineId, stageIds)` | how many deals stand in each stage and for how much, 0.2 s                                                                                                                                                                                                                               | reading every deal                                       |
| `limits()`                   | what the plan allows and what is used up: deals, contacts, people, fields, pipelines                                                                                                                                                                                                     | no official way                                          |
| `people()`                   | the people with phone, chat id and department in one quick answer; those switched off are said to be missing                                                                                                                                                                             | `directory.people()`, page by page, all of them          |
| `account()`                  | people, departments, fields, pipelines, kinds of tasks: one request of 0.3 s instead of ten. Fields without their group and the order of options                                                                                                                                         | `directory`, which asks only for what is needed          |
| `renameSource(id, name)`     | also a source amo has made itself                                                                                                                                                                                                                                                        | the official method says there is none                   |

Why `remove` asks before and after: amo says «success» about what was never there, «fail» when all but one are gone, and the same words for «no right» and «gone already»; and an address for contacts deletes a company with that id as well.

A deal among the incoming requests is declined by its removal.

## Known, not wrapped

They work with a key too, but nobody has needed them yet. `amo.transport.send('PATCH /ajax/leads/pipelines/{id}', { path: { id }, body: { is_archive: true } })` reaches any of them: it keeps the budget, the key and the errors, and checks nothing of what comes back.

| What                                        | Address                                                                                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Archive a pipeline or bring it back         | `PATCH /ajax/leads/pipelines/{id}` `{ is_archive }`. The official PATCH ignores it in silence                                                                             |
| Merge duplicates, undo it                   | `POST /ajax/merge/{leads,contacts,companies}/info/`, then `/save`; undo `POST /ajax/v2/double/unmerge`. **Whatever is left out of the form is erased**; tasks get new ids |
| Find duplicates                             | `GET /ajax/v4/doubles/contacts`, `GET /ajax/v4/leads/doubles/{id}`                                                                                                        |
| Departments                                 | `POST /ajax/groups/add/`, `/set/{id}/`, `/del/{id}/`, form `name`. A refusal is a 200 without `status`                                                                    |
| Kinds of tasks                              | `POST /ajax/tasks/types/`, form `ACTION=ADD&NAME=…`, `ACTION=ALL_EDIT&delete[]=5`                                                                                         |
| Look of the board's card                    | `GET` and `POST /ajax/v2/pipeline/{id}/settings/tile`; an unknown pipeline answers with the usual look                                                                    |
| Several cards as a job in the background    | `POST /ajax/v1/multiactions/set`, its state `GET /ajax/v1/multiactions/status`. Answers in 0.2 s, is done in 1 to 15 s and more. Type 8 writes to people                  |
| Old lists, 500 to a page, only what changed | `GET /api/v2/{leads,contacts,companies,tasks,notes}` with `If-Modified-Since`, `limit_rows`, `limit_offset`                                                               |
| Token of the chats                          | `POST /ajax/v1/chats/session`                                                                                                                                             |

Not for use: moving and reassigning by `/ajax/leads/multiple/…` says «success» to an unknown stage and stops in the middle of 300 deals (the official PATCH takes 250 and is as quick); the page's order of fields in a group throws out of it every field that is not named; `/ajax/leads/detail/{id}` is a page of HTML with keys inside, never to be logged; `disposable_token` answers only a browser.
