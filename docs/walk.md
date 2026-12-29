# Walking a whole account

`@mttzzz/amo/walk` reads every deal, contact, task, note and event of a large account, and then keeps up with it. It has no database: it gives **items and a cursor**, the project stores both.

```ts
import { createAmo, type Event } from '@mttzzz/amo'
import { createWalk, type FollowUps, followUps } from '@mttzzz/amo/walk'

const amo = createAmo({ origin: 'https://example.amocrm.ru', tokens: { get: () => key } })
const walk = createWalk(amo, { with: { leads: ['contacts'] } })
```

## The contract

- A **step** is at most one request. It resolves with `{ feed, items, rejected, cursor, done }`. Store the items and the cursor **in one transaction**: stopped anywhere, a walk goes on from the stored cursor, in another process too.
- **An item may come twice** (windows overlap by a second, pages by a few items, a tick reads the last ten minutes again): write by id. **None is missed**, but in the two places below, where amo gives no way to be sure.
- A cursor is plain JSON with a version. One written by another version of the library fails as `invalid` at `cursor.v`: begin anew.
- The walk asks with `priority: 'low'` of the [budget](client.md), so whoever waits for an answer goes first, and tries a request **once**: what has not answered is asked narrower next, never the same heavy question again and again.

| Where amo cannot be made sure                                                                                            | How far                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Events of one second that do not fit 250.** amo has no order inside a second: its pages overlap and may leave one out. | The second is read three times, in two shapes of the query and two page sizes. In a second of 134 events pages of 50 and more lost none, pages of 10 lost 7. A tick reads each second at least twice. |
| **Incoming requests of one second**, on the seam of two pages (they are ordered by their time alone).                    | A list of several pages is read twice, in two page sizes; every tick reads it again.                                                                                                                  |

## Two kinds of cursor

```ts
walk.load('leads') // what there is, the newest first: { newest: false } from the beginning, { from, to } a part
walk.changes('leads') // what has changed since now, pass after pass; { since, overlap: 600 }
```

| Feed                                               | Items                                    | A load                              | Each pass of changes                                                                        |
| -------------------------------------------------- | ---------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------- |
| `leads`, `contacts`, `companies`, `tasks`          | cards, tasks                             | windows of time, by id inside one   | what has changed. Deals: a window, the incoming stages, the deals in them, 3 requests       |
| `notes:leads`, `notes:contacts`, `notes:companies` | notes                                    | the same; `types` narrows           | what has changed                                                                            |
| `events`                                           | events, newest first                     | windows of a day and wider; `types` | what has happened                                                                           |
| `customers`, `elements:<catalog>`, `unsorted`      | buyers, list elements, incoming requests | the whole list                      | the whole list: amo filters none of them by time                                            |
| `notes:customers`                                  | notes of buyers                          | buyer by buyer                      | a request for every buyer: run it rarely (the common list never answers in a large account) |

A window of time grows and shrinks by what it holds (`windowItems`, 2000): a month without answer (30 s of silence, or 504 after 20 s) is halved, again if need be, the width is kept in the cursor, and grows back as windows come light. A second that holds thousands is read page by page.

`with` adds what amo leaves out (`{ leads: ['contacts', 'loss_reason'] }`, `{ events: ['note'] }`): it costs bytes, not requests. A list of deals leaves out those among the incoming requests; the walk reads them by their stages.

## A first load and the steady tick

One store row per cursor, under a name of yours.

```ts
const FEEDS = ['leads', 'contacts', 'companies', 'tasks', 'notes:leads', 'events'] as const

/* Once: a load and, from the same moment, what changes while it runs. */
for (const feed of FEEDS) {
  const load = walk.load(feed)
  await store.save(`load ${feed}`, load)
  await store.save(`changes ${feed}`, walk.changes(feed, { since: load.since }))
}

/* The load: stop it whenever, run it again later. A feed that is done is left out. */
async function loading(signal: AbortSignal) {
  const names = FEEDS.map((feed) => `load ${feed}`)
  for await (const step of walk.run(await store.cursors(names), { signal })) {
    await db.transaction(async (tx) => {
      await write(tx, step.feed, step.items)
      await store.save(names[step.index], step.cursor, tx)
    })
    log(step.rejected) // { id, element } of what amo gave in a shape nobody can read
  }
}

/* The tick, every five minutes, also while the load runs: it reads what has changed since the last one. */
async function tick(signal: AbortSignal) {
  const names = FEEDS.map((feed) => `changes ${feed}`)
  const events: Event[] = []
  for await (const step of walk.run(await store.cursors(names), { signal })) {
    await db.transaction(async (tx) => {
      if (step.feed === 'events') events.push(...step.items)
      await write(tx, step.feed, step.items)
      await store.save(names[step.index], step.cursor, tx)
    })
  }
  await follow(followUps(events)) // below
}
```

`run` asks several cursors at once (`parallel`, 3 by default), one question each in turn, so no feed waits for another to end. The cursors may be ranges of one feed (`walk.load('leads', { from, to })`): a way to load a large feed faster; `step.index` tells whose step it is. One `run` per cursor at a time: two would read each other's pages.

## What a list never tells

Events come **newest first**. Give `followUps` all the events of a pass at once (or store them and go through them by `created_at`): page by page, a deletion would be applied after the restore that followed it.

```ts
async function follow({ deleted, restored, linked, tasks }: FollowUps) {
  await markDeleted(deleted) // { leads, contacts, companies, customers, tasks, notes }: each { id, at }
  await readAgain(restored) // their tasks and notes come back without an event, a completed task with its old time
  for (const [id, links] of await amo.leads.linksOf(linked.leads)) await replaceLinks('leads', id, links)
  const { items, missing } = await walk.byIds('tasks', tasks)
  await write(db, 'tasks', items)
  await markGone('tasks', missing)
}
```

**Keep a mark, do not erase.** A page that was on its way may bring a deleted card back: do not write an item whose `updated_at` is not later than the mark's `at`. For a `restored` card drop the marks of its tasks and notes first.

| What                              | How it is learnt                                                                                                                                                             |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deleted                           | `deleted`. A card takes its tasks and notes with it, amo tells each (`task_deleted`, `common_note_deleted`). `amo.leads.deleted()` is the bin of the last month              |
| Restored                          | `restored`                                                                                                                                                                   |
| Merged duplicates                 | the taken ones in `deleted`, the survivors in `merged`; a survivor gets the earliest `created_at` of them (reported, not seen by ourselves)                                  |
| Links tied or untied              | `linked`: amo moves no `updated_at` for a tie. `linksOf` asks 50 at once and looks again when amo answers nothing for all because of one id that is gone                     |
| Tasks changed by many at once     | `tasks`: amo can leave their `updated_at` as it was (reported of a bulk change of the responsible person; not seen by ourselves)                                             |
| Deals among the incoming requests | the `leads` feed reads them; the requests themselves are the `unsorted` feed, and one that is accepted or declined disappears from it                                        |
| Notes of a buyer                  | `notes:customers`                                                                                                                                                            |
| Whatever has slipped through      | a reconciliation: walk a new `load`, and ask `walk.byIds` for those you hold that it has not given. It asks twice before it says `missing`, and fails if amo ignores the ids |

Mail that amo adds with a time long past lands behind every window: only a reconciliation finds it (not seen by ourselves).

## Stops

| What happens                                                                         | What the walk does                                                                                                    |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `signal`                                                                             | `run` rejects with its reason; what was stored is where to go on                                                      |
| `limited` (`retryAfterMs`), `blocked`, `not_paid`, `unauthorized`, `moved`           | the run ends after what was under way has been given                                                                  |
| A range that does not answer                                                         | split, then the next one; after eight in a row the feed is given up as `unavailable` with its cursor where it was     |
| A list that ignores `page`, `order` or a filter; a page nobody can read              | `unavailable` at `_embedded.…`: `same_page`, `order_ignored`, `filter_ignored`, `unreadable`, never a loop, never all |
| A module the account has not (`switched_off`), a right the key has not (`forbidden`) | the other feeds go on, the error is thrown at the end                                                                 |
| An element nobody can read                                                           | `rejected` with its id, the walk goes on                                                                              |

`walk.step(cursor)` does one request and gives `failure` with the narrower cursor when amo has not answered, for a project that wants its own loop.

## What it costs

Requests, measured on the test server with 30,000 of each: per thousand items deals 5.6, contacts, tasks and notes 5, events 4.4 (4 would be the least at 250 a page: the rest is the overlap of pages, the last page of a window, and the second look for incoming deals).

| For an account of                 | Requests of a first load | At 2 a second |
| --------------------------------- | -----------------------: | ------------: |
| 300,000 deals                     |                    1,700 |        14 min |
| 300,000 contacts                  |                    1,500 |        13 min |
| 1,500,000 tasks                   |                    7,500 |           1 h |
| 8,000,000 notes (all three kinds) |                   39,000 |         5.5 h |
| 20,000,000 events                 |                   87,000 |          12 h |

amo's answer time is what really bounds it: a page of 250 deals with links takes 1 to 2 s in a large account, a page of notes up to 17 s. Loading by several ranges of a feed at once, and the history of events in the background, is the way through.

A quiet tick of the nine feeds `leads, contacts, companies, tasks, notes ×3, events, unsorted` is 11 requests (deals 3: the window, the incoming stages, the deals in them), some 3,200 a day at every five minutes.

## The quick way, measured

- **v4, ordered by id.** A page of 250 notes took 0.2 s ordered by `id` and 0.8 s ordered by `updated_at`: every window is read by id.
- **`with`** costs bytes, not requests: a page of deals with contacts and reasons 0.38 s against 0.34 s without.
- **The old `/api/v2` lists** (500 a page, `If-Modified-Since`) are no quicker for deals, contacts and tasks, much quicker for notes (500 in 0.4 s). They give other shapes, no upper end of a range, no deleted and no incoming: the walk does not use them. `createPrivate(amo).old.pages('notes', { type: 'leads', modifiedSince })` is there for whoever can live with that ([private.md](private.md)).

## What stays the project's

The storage and its transaction; the marks of the deleted; how often the tick and the reconciliation run, and one walker to a cursor; a guard against a broken answer before a mass of records is marked (more than a few hundred and a twentieth of all is a fault of amo, not a deletion); dictionaries (fields, pipelines, people: `amo.directory`); followers, files and chats; the share of the seven requests a second when several programs use one key; taking `U+0000` and halves of surrogate pairs out of texts before a database that refuses them.
