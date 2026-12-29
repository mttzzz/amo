# Walking a whole account

`@mttzzz/amo/walk` reads every deal, contact, task, note and event of a large account, and then keeps a copy right. It has no database: it gives **items, the ids of what is gone, and a cursor**; the project stores all three.

```ts
import { setTimeout as sleep } from 'node:timers/promises'

import { createAmo } from '@mttzzz/amo'
import { createWalk, type Feed, type Followed, type Gone } from '@mttzzz/amo/walk'

const amo = createAmo({ origin: 'https://example.amocrm.ru', tokens: { get: () => key } })
const walk = createWalk(amo, { with: { leads: ['contacts'] } })
```

## The contract

- A **step** is at most one request. It resolves with `{ feed, items, rejected, gone, letGo, cursor, done }`, and `isFollowUp` or `failure` where they apply.
- **Store every cursor you are given, in the order given, in one transaction with the step's items and `gone`.** Then nothing is lost wherever the walk is stopped, in this process or another: what is still to be done is inside the cursor, never only in memory.
- **An item may come twice**, even twice in one step, and so may an entry of `gone` (windows overlap by a second, pages by a few items, a tick reads the last ten minutes again): write by id. **None is missed**, but where amo gives no way to be sure, below.
- **`done`** says the pass of this cursor is over: a load is finished, changes are caught up. A step with a `failure` and no `done` has not finished.
- A cursor is plain JSON with a version. One written by a version of the library with another cursor fails as `invalid` at `cursor.v` (`cursors.1.v`: the second of those given to `run`): begin anew, a pass of changes from where it stood, `walk.changes(feed, { since: old.since })`. `since` never passes what is still to be asked.
- The walk asks with `priority: 'low'` of the [budget](client.md), so whoever waits for an answer goes first, and tries a question **once**: what has not answered is asked smaller next.
- Passes of changes go by **amo's clock** (the `Date` of its answers), and the first pass of a cursor reads a day more, once (in a large account a few hundred requests): a machine whose clock is wrong or jumps loses nothing. A `fetch` of your own has to pass `Date` on, or the run ends as `invalid` at `date`.
- **One `run` to a cursor at a time.** Two would read each other's pages.

| Where amo cannot be made sure                                                                                                                                                                                   | How far                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Events of one second that do not fit 250.** amo has no order inside a second: its pages overlap and may leave one out.                                                                                        | The second is read twice, in pages of two sizes. In a second of 134 events pages of 50 and more lost none, pages of 10 lost 7. A second of up to 250 events is read once more in one page. |
| **Incoming requests of one second** on the seam of two pages (they are ordered by their time alone).                                                                                                            | A list of several pages is read twice, in two page sizes; every tick reads it again.                                                                                                       |
| **A time of the writer's own.** A contact created, a note created or changed, a task changed with an `updated_at` of the writer keeps it, and the events of its creation carry it. A deal cannot: amo sets its. | A past one lands behind every pass of changes, and a reconciliation finds it; one ahead of amo's clock is found only when that moment comes. Do not write `updated_at` yourself.           |
| **Mail that amo adds** with a time long past (not seen by ourselves).                                                                                                                                           | A reconciliation finds it.                                                                                                                                                                 |
| **A note that is not a common one, deleted alone**: amo tells the deletion of common notes only.                                                                                                                | A reconciliation finds it. One deleted with its card goes with the card.                                                                                                                   |
| **A page cut to half or less, without `next`, with more behind it.** amo has been seen one short of 250.                                                                                                        | Taken for the last page. A reconciliation finds what was behind.                                                                                                                           |
| **A clock more than a day ahead** when a cursor of changes was made, and put right before its first pass.                                                                                                       | Not seen: make cursors with a clock that is about right.                                                                                                                                   |

## Two kinds of cursor

```ts
walk.load('leads') // what there is, the newest first: { newest: false } from the beginning, { from, to } a part
walk.changes('leads') // what has changed since now, pass after pass; { since, overlap: 600 }
walk.changes('events') // what has happened; { follow } says which copies it keeps right, see below
```

| Feed                                               | Items                                    | A load                                    | Each pass of changes                                                                        |
| -------------------------------------------------- | ---------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| `leads`, `contacts`, `companies`, `tasks`          | cards, tasks                             | windows of time, by id inside one         | what has changed. Deals: a window, the incoming stages, the deals in them: 3 requests       |
| `notes:leads`, `notes:contacts`, `notes:companies` | notes                                    | the same; `types` narrows                 | what has changed                                                                            |
| `events`                                           | events, newest first                     | windows of a day and wider; `types`       | what has happened, and after it what no list tells                                          |
| `customers`, `elements:<catalog>`, `unsorted`      | buyers, list elements, incoming requests | the whole list: no `from`, `to`, `newest` | the whole list: amo filters none of them by time                                            |
| `notes:customers`                                  | notes of buyers                          | buyer by buyer                            | a request for every buyer: run it rarely (the common list never answers in a large account) |

A window of time grows and shrinks by what it holds (`windowItems`, 2000). A range amo does not answer (30 s of silence, or 504 after 20 s) is halved, again if need be, and the width that failed is not tried again for sixteen windows. Where time cannot be halved (one second, a list without time) the page is, down to 25. A bulk change inside one window is read page by page: a deep page costs amo time, not a request more.

`with` adds what amo leaves out (`{ leads: ['contacts', 'loss_reason'] }`, `{ events: ['note'] }`): it costs bytes, not requests. A list of deals leaves out those among the incoming requests; the walk reads them by their stages.

## A first load and the steady tick

One store row per cursor, under a name of yours.

```ts
const FEEDS: Feed[] = ['leads', 'contacts', 'companies', 'tasks', 'notes:leads', 'events']
const COPIES: Followed[] = ['leads', 'contacts', 'companies', 'tasks', 'notes:leads']

/* Once: a load and, from the same moment, what changes while it runs. */
for (const feed of FEEDS) {
  const load = walk.load(feed)
  const follow = feed === 'events' ? { follow: COPIES } : {}
  await store.save(`load ${feed}`, load)
  await store.save(`changes ${feed}`, walk.changes(feed, { since: load.since, ...follow }))
}

/* The same loop for both. Stop it whenever, run it again later. Gives the number of steps. */
async function advance(names: string[], signal: AbortSignal) {
  let steps = 0
  for await (const step of walk.run(await store.cursors(names), { signal })) {
    steps += 1
    await db.transaction(async (tx) => {
      await write(tx, step.feed, step.items, step.isFollowUp)
      await remove(tx, step.gone)
      await store.save(names[step.index]!, step.cursor, tx)
    })
    if (step.failure) log(step.feed, step.failure.message)
    if (step.letGo.length > 0) log('to reconcile', step.letGo)
    // the ids only: an element holds names and phones
    if (step.rejected.length > 0) {
      log(
        step.feed,
        step.rejected.map(({ id }) => id),
      )
    }
  }
  return steps
}

/* Once, for hours. A load that is done gives no step; one amo has left unanswered is taken up again. */
const loads = FEEDS.map((feed) => `load ${feed}`)
while ((await advance(loads, signal)) > 0) await sleep(60_000, undefined, { signal })

/* Every five minutes, also while the loads run; skipped while the last one is still running. */
await advance(
  FEEDS.map((feed) => `changes ${feed}`),
  signal,
)
```

`step.feed` says what the items are and where they go; a step of the cursor of events may bring `leads` or `tasks` (`isFollowUp`), a project that keeps no events writes nothing for `events`. `step.index` says whose cursor has moved. A feed the account has not (buyers switched off) fails every time: leave it out.

### What the project writes

A row has `updated_at` as amo gave it and `gone_at`, the mark of the gone. One statement for a table takes an id once, so keep the last of each id of a step.

```sql
-- write(), a card: $4 is step.isFollowUp
INSERT INTO leads AS held (id, updated_at, body) VALUES ($1, $2, $3)
ON CONFLICT (id) DO UPDATE SET updated_at = excluded.updated_at, body = excluded.body, gone_at = NULL
WHERE held.updated_at <= excluded.updated_at -- never an older page over a newer; an equal one may bring new ties
  AND ($4 OR held.gone_at IS NULL OR held.gone_at < excluded.updated_at);

-- remove(): the mark stays even for a row never had, so that a page on its way does not bring it back
INSERT INTO leads AS held (id, updated_at, gone_at) VALUES ($1, 0, $2) -- $2 is gone.at
ON CONFLICT (id) DO UPDATE SET gone_at = excluded.gone_at WHERE held.updated_at <= excluded.gone_at;
```

- A task or a note is written the same way, and skipped, unless `isFollowUp`, when its card bears a mark.
- When a card is marked, **erase what hangs on it, without marks**: its tasks, its notes, its ties to other cards. amo names them not all (no untying is told for a deleted contact), and a task may have been moved to another card meanwhile.
- `customers` are told gone by events. **`elements:<catalog>` and `unsorted` never are**: stamp the rows every step of such a feed gives, and after a `done` without `failure` drop those not stamped since the `done` before.

`run` asks several cursors at once (`parallel`, 3 by default), one question each in turn, so no feed waits for another to end. The cursors may be ranges of one feed (`walk.load('leads', { from, to })`): a way to load a large feed faster.

## What a list never tells

The cursor of changes of `events` notes what its events ask, and the questions wait in the cursor itself. They are asked after the events of the pass (250 ids at once as soon as there are so many), as steps of the feeds in `follow` (all by default, `false` for none). A card or a task is told gone only when it has not come twice.

| What has happened                                  | What the walk does                                                                                                                             |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| A card or a task is deleted                        | asks for it: not there, so it is in `gone`. Its tasks and notes go with it                                                                     |
| A common note is deleted                           | `gone`, on the event's word                                                                                                                    |
| A card is restored                                 | reads it and **all its tasks and notes** anew: they come back with no event of their own                                                       |
| Duplicates are merged                              | asks the cards taken in (`gone`), reads the survivor and all its tasks and notes anew: amo copies the notes to it under new ids with old times |
| Cards are tied or untied, a product with a deal    | reads both ends anew: a project that keeps ties asks them by `with`                                                                            |
| Tasks or cards are given to another person at once | reads them anew: their `updated_at` can stay as it was (reported of a bulk change; not seen by ourselves)                                      |

A question amo does not answer is **cut in halves** and asked again after the next events, down to one id (or to a small page of one card's notes), which is **let go** after three failures; one amo refuses (no right, no module, not found) is let go at once. What is let go is in the step's `letGo`: `{ feed, ids }`, and `card` where the ids are cards whose tasks or notes were not read. Ask those by `byIds` or through the client, or reconcile.

`types` on the events cursor must hold all of `FOLLOW_UP_TYPES` (or `follow: false`), else it is refused: events of other types only would follow nothing. `noteTypes` are the types of notes you keep, for the notes of a card read anew.

For whatever has slipped through, a **reconciliation**: walk a new `load`, then ask for those you hold that it has not given, **and those you hold marked that it has**.

```ts
for await (const { items, missing } of walk.byIds('leads', suspects)) {
  await write(db, 'leads', items, true)
  // no clock is needed: the mark takes the `updated_at` you hold
  await remove(
    db,
    missing.map((id) => ({ feed: 'leads', id, at: heldUpdatedAt(id) })),
  )
}
```

`byIds` asks each id once, 250 a request (100 events, 50 incoming requests), gives a chunk at a time, asks twice before it says `missing`, tells nobody missing of a page that holds an element without an id, and fails if amo ignores the ids. Before a mass of records is marked gone, check it against the whole: more than a few hundred and a twentieth of all is a fault of amo, not a deletion. `amo.leads.deleted()` is the bin of the last month.

Deals among the incoming requests are in the `leads` feed; the requests themselves are the `unsorted` feed, and one that is accepted or declined disappears from it. Notes of buyers are `notes:customers`.

## Stops

| What happens                                                               | What the walk does                                                                                                                                                           |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signal`                                                                   | `run` rejects with its reason; what was stored is where to go on                                                                                                             |
| `limited` (`retryAfterMs`), `blocked`, `not_paid`, `unauthorized`, `moved` | the run ends after what was under way has been given                                                                                                                         |
| A question that does not answer                                            | a step with `failure`, the next one asks less. The feed is left for this run after eight in a row, or when nothing smaller is left and it has failed thrice                  |
| A list that ignores `page`, `order` or a filter; a page nobody can read    | the feed is left with `unavailable` at `_embedded.…`: `same_page`, `order_ignored`, `filter_ignored`, `unreadable`; the next run begins that window anew. Never a loop       |
| A module the account has not (`switched_off`), a right the key has not     | that feed is left with its `failure`, the others go on; a question asked after an event is let go                                                                            |
| An element nobody can read                                                 | `rejected` with the element, the walk goes on                                                                                                                                |
| An option that would be taken in silence                                   | refused: `pageSize` 5 to 250, `windowItems` and `parallel` 1 or more, `from` not after `to`, seconds and not milliseconds, no `from` or `to` where amo cannot filter by time |

`walk.step(cursor)` does one request for a project that wants its own loop: what fails of the feed is in the step's `failure`, what closes the account is thrown.

**A second amo never answers** (not seen): the feed of cards, tasks or notes fails at it every run. The second is then the end of the cursor's `left` that is read from: `left.to` of a load from now back, `left.from` of a load from the beginning and of a pass of changes. Store the cursor with that end one second further, and ask what you hold of it by `byIds`.

**An account that does not answer at all** holds a run of nine feeds for some 12 minutes, longer than a tick.

## What it costs

Requests, measured on the test server with 30,000 of each: per thousand items deals 5.4, contacts and tasks 4.9, notes 5, events 4.4 (4 would be the least at 250 a page: the rest is the overlap of pages, the last page of a window, and the second look for incoming deals).

| For an account of                 | Requests of a first load | At 2 a second |
| --------------------------------- | -----------------------: | ------------: |
| 300,000 deals                     |                    1,600 |        13 min |
| 300,000 contacts                  |                    1,500 |        13 min |
| 1,500,000 tasks                   |                    7,400 |           1 h |
| 8,000,000 notes (all three kinds) |                   40,000 |         5.5 h |
| 20,000,000 events                 |                   88,000 |          12 h |

amo's answer time is what really bounds it: a page of 250 deals with links takes 1 to 2 s in a large account, a page of notes up to 17 s. Loading by several ranges of a feed at once, and the history of events in the background, is the way through.

A quiet tick of the nine feeds `leads, contacts, companies, tasks, notes ×3, events, unsorted` is 11 requests (deals 3), some 3,200 a day at every five minutes. A tick with 200 deals changed, 30 deleted, 20 tied and 10 tasks reassigned was 23 in all. A bulk change within minutes is read in 1.1 to 1.2 times the least number of pages (60,000 deals in 50 minutes: 273 requests against 240; 100,000 notes in 20: 451 against 400).

## The quick way, measured

- **v4, ordered by id.** A page of 250 notes took 0.2 s ordered by `id` and 0.8 s ordered by `updated_at`: every window is read by id.
- **`with`** costs bytes, not requests: a page of deals with contacts and reasons 0.38 s against 0.34 s without.
- **The old `/api/v2` lists** (500 a page, `If-Modified-Since`) are no quicker for deals, contacts and tasks, much quicker for notes (500 in 0.4 s). They give other shapes, no upper end of a range, no deleted and no incoming: the walk does not use them. `createPrivate(amo).old.pages('notes', { type: 'leads', modifiedSince })` is there for whoever can live with that ([private.md](private.md)).

## What stays the project's

The storage, its transaction and the two statements above; how often the tick and the reconciliation run; a guard against a broken answer before a mass of records is marked; dictionaries (fields, pipelines, people: `amo.directory`); followers, files and chats; the share of the seven requests a second when several programs use one key.
