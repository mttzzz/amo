# Walking a whole account

`@mttzzz/amo/walk` reads every deal, contact, task, note and event of a large account, and then keeps a copy right. It has no database: it gives **items, the ids of what is gone, and a cursor**; the project stores all three.

```ts
import { createAmo } from '@mttzzz/amo'
import { createWalk, type Feed, type Followed, type Gone } from '@mttzzz/amo/walk'

const amo = createAmo({ origin: 'https://example.amocrm.ru', tokens: { get: () => key } })
const walk = createWalk(amo, { with: { leads: ['contacts'] } })
```

## The contract

- A **step** is at most one request. It resolves with `{ feed, items, rejected, gone, cursor, done }`, and `isFollowUp` or `failure` where they apply.
- **Store every cursor you are given, in the order given, in one transaction with the step's items and `gone`.** Then nothing is lost wherever the walk is stopped, in this process or another: what is still to be done is inside the cursor, never only in memory.
- **An item may come twice**, and so may an entry of `gone` (windows overlap by a second, pages by a few items, a tick reads the last ten minutes again): write by id. **None is missed**, but where amo gives no way to be sure, below.
- A cursor is plain JSON with a version. One written by a version of the library with another cursor fails as `invalid` at `cursor.v` (`cursors.1.v`: the second of those given to `run`): begin anew, a pass of changes from where it stood, `walk.changes(feed, { since: old.since })`.
- The walk asks with `priority: 'low'` of the [budget](client.md), so whoever waits for an answer goes first, and tries a request **once**: what has not answered is asked narrower next, never the same heavy question again and again.
- Passes of changes go by **amo's clock** (the `Date` of its answers): a machine whose clock is wrong or jumps loses nothing.

| Where amo cannot be made sure                                                                                                                                                                                               | How far                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Events of one second that do not fit 250.** amo has no order inside a second: its pages overlap and may leave one out.                                                                                                    | The second is read twice, in pages of two sizes. In a second of 134 events pages of 50 and more lost none, pages of 10 lost 7. A second of up to 250 events is read once more in one page. |
| **Incoming requests of one second** on the seam of two pages (they are ordered by their time alone).                                                                                                                        | A list of several pages is read twice, in two page sizes; every tick reads it again.                                                                                                       |
| **A time of the writer's own.** A contact created, a note created or changed, a task changed with an `updated_at` in the past keeps it, and the events of its creation carry the old time. A deal cannot: amo sets its own. | It lands behind every pass of changes. A reconciliation finds it. Do not write `updated_at` yourself.                                                                                      |
| **Mail that amo adds** with a time long past (not seen by ourselves).                                                                                                                                                       | The same.                                                                                                                                                                                  |
| **A note that is not a common one, deleted alone**: amo tells the deletion of common notes only.                                                                                                                            | A reconciliation finds it. One deleted with its card goes with the card.                                                                                                                   |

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

A window of time grows and shrinks by what it holds (`windowItems`, 2000). A range amo does not answer (30 s of silence, or 504 after 20 s) is halved, again if need be; the width is kept in the cursor and grows back as windows come light. A window that turns out to hold many times what it should, a bulk change, is begun anew where the data lies. A second that holds thousands is read page by page.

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

/* The same loop for both. Stop it whenever, run it again later: a load that is done is left out. */
async function advance(names: string[], signal: AbortSignal) {
  for await (const step of walk.run(await store.cursors(names), { signal })) {
    await db.transaction(async (tx) => {
      await write(tx, step.feed, step.items, step.isFollowUp)
      await remove(tx, step.gone)
      await store.save(names[step.index]!, step.cursor, tx)
    })
    if (step.failure) log(step.feed, step.failure.message)
    if (step.rejected.length > 0)
      log(
        step.feed,
        step.rejected.map(({ id }) => id),
      )
  }
}

await advance(
  FEEDS.map((feed) => `load ${feed}`),
  signal,
) // once, for hours
await advance(
  FEEDS.map((feed) => `changes ${feed}`),
  signal,
) // every five minutes, also while the load runs
```

`step.feed` says what the items are and where they go; a step of the cursor of events may bring `leads` or `tasks` (`isFollowUp`), a project that keeps no events writes nothing for `events`. `step.index` says whose cursor has moved.

```ts
/* Keep a mark of the gone, do not just erase: a page that was on its way may bring one back. */
async function remove(tx, gone: Gone[]) {
  for (const { feed, id, at } of gone) {
    await markGone(tx, feed, id, at) // unless the row's updated_at is later than `at`
    // a card takes its tasks and notes with it: erase those of this card too
  }
}

async function write(tx, feed: Feed, items, isFollowUp?: true) {
  // Skip an item that bears a mark not older than its `updated_at`, and a task or a note whose card bears one.
  // What is `isFollowUp` was asked for after an event: it is there, drop its mark and write it.
}
```

`run` asks several cursors at once (`parallel`, 3 by default), one question each in turn, so no feed waits for another to end. The cursors may be ranges of one feed (`walk.load('leads', { from, to })`): a way to load a large feed faster. One `run` per cursor at a time: two would read each other's pages.

## What a list never tells

The cursor of changes of `events` notes what its events ask and the walk then asks it of amo, as steps of the feeds in `follow` (all by default, `false` for none), 250 ids a request, a card or task told gone only when it has not come twice.

| What has happened                                  | What the walk does                                                                                                                             |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| A card or a task is deleted                        | asks for it: not there, so it is in `gone`. Its tasks and notes go with it                                                                     |
| A common note is deleted                           | `gone`, on the event's word                                                                                                                    |
| A card is restored                                 | reads it and **all its tasks and notes** anew: they come back with no event of their own                                                       |
| Duplicates are merged                              | asks the cards taken in (`gone`), reads the survivor and all its tasks and notes anew: amo copies the notes to it under new ids with old times |
| Cards are tied or untied, a product with a deal    | reads both ends anew: a project that keeps ties asks them by `with`                                                                            |
| Tasks or cards are given to another person at once | reads them anew: their `updated_at` can stay as it was (reported of a bulk change; not seen by ourselves)                                      |

For whatever has slipped through, a **reconciliation**: walk a new `load`, and ask for those you hold that it has not given.

```ts
for await (const { items, missing } of walk.byIds('leads', notGiven)) {
  await write(db, 'leads', items, true)
  await markGone(db, 'leads', missing)
}
```

`byIds` asks 250 ids a request (100 events, 50 incoming requests), gives a chunk at a time, asks twice before it says `missing`, and fails if amo ignores the ids. Before a mass of records is marked gone, check it against the whole: more than a few hundred and a twentieth of all is a fault of amo, not a deletion. `amo.leads.deleted()` is the bin of the last month.

Deals among the incoming requests are in the `leads` feed; the requests themselves are the `unsorted` feed, and one that is accepted or declined disappears from it. Notes of buyers are `notes:customers`.

## Stops

| What happens                                                                         | What the walk does                                                                                                                                 |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signal`                                                                             | `run` rejects with its reason; what was stored is where to go on                                                                                   |
| `limited` (`retryAfterMs`), `blocked`, `not_paid`, `unauthorized`, `moved`           | the run ends after what was under way has been given                                                                                               |
| A range that does not answer                                                         | split, then the next one; after eight in a row the feed is left for this run with its cursor where it was                                          |
| A list that ignores `page`, `order` or a filter; a page nobody can read              | a step with `failure` `unavailable` at `_embedded.…`: `same_page`, `order_ignored`, `filter_ignored`, `unreadable`; never a loop, never everything |
| A module the account has not (`switched_off`), a right the key has not (`forbidden`) | that feed gives a step with `failure`, the others go on; a question asked after an event is let go                                                 |
| An element nobody can read                                                           | `rejected` with the element, the walk goes on. Log its id: the element holds names and phones                                                      |
| An option that would be taken in silence                                             | refused: `pageSize` 5 to 250, `windowItems` and `parallel` 1 or more, `from` not after `to`                                                        |

`walk.step(cursor)` does one request for a project that wants its own loop: it throws what `run` would tell as the feed's `failure`, and gives `failure` with a narrower cursor when amo has not answered.

## What it costs

Requests, measured on the test server with 30,000 of each: per thousand items deals 5.4, contacts and tasks 4.8, notes 5, events 4.5 (4 would be the least at 250 a page: the rest is the overlap of pages, the last page of a window, and the second look for incoming deals).

| For an account of                 | Requests of a first load | At 2 a second |
| --------------------------------- | -----------------------: | ------------: |
| 300,000 deals                     |                    1,600 |        13 min |
| 300,000 contacts                  |                    1,450 |        12 min |
| 1,500,000 tasks                   |                    7,200 |           1 h |
| 8,000,000 notes (all three kinds) |                   40,000 |         5.5 h |
| 20,000,000 events                 |                   90,000 |        12.5 h |

amo's answer time is what really bounds it: a page of 250 deals with links takes 1 to 2 s in a large account, a page of notes up to 17 s. Loading by several ranges of a feed at once, and the history of events in the background, is the way through.

A quiet tick of the nine feeds `leads, contacts, companies, tasks, notes ×3, events, unsorted` is 11 requests (deals 3), some 3,200 a day at every five minutes. What the events ask comes on top: 200 deals changed, 30 deleted, 20 tied and 10 tasks reassigned were 16 requests. A bulk change of thousands within minutes is read in about 1.6 times the least number of pages.

## The quick way, measured

- **v4, ordered by id.** A page of 250 notes took 0.2 s ordered by `id` and 0.8 s ordered by `updated_at`: every window is read by id.
- **`with`** costs bytes, not requests: a page of deals with contacts and reasons 0.38 s against 0.34 s without.
- **The old `/api/v2` lists** (500 a page, `If-Modified-Since`) are no quicker for deals, contacts and tasks, much quicker for notes (500 in 0.4 s). They give other shapes, no upper end of a range, no deleted and no incoming: the walk does not use them. `createPrivate(amo).old.pages('notes', { type: 'leads', modifiedSince })` is there for whoever can live with that ([private.md](private.md)).

## What stays the project's

The storage and its transaction; the marks of the gone; how often the tick and the reconciliation run, and one walker to a cursor; a guard against a broken answer before a mass of records is marked; dictionaries (fields, pipelines, people: `amo.directory`); followers, files and chats; the share of the seven requests a second when several programs use one key.
