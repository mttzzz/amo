# Changelog

## 1.3.0 (02.01.2027)

Роботу: можно.

What is written to amo is what 1.2.0 writes, byte for byte.

- **New: a piece of a file**, `files.download(file, { range: { from, to } })` or `{ last }`: a player asks a film in pieces. The test server gives them as amo does, from the link and from the storage behind it.

## 1.2.0 (01.01.2027)

Роботу: можно.

What is written to amo is what 1.1.0 writes, byte for byte.

- **New: a page says whether there may be another**, `hasNext`, in every list.
- **New: one page alone**, `page: 3`, of cards, buyers, notes, tasks, events and files, and the ends of a range as they were given, `updated: { from, to, exact: true }`: for a program that keeps its place itself. Every page tells its `count`, how many elements amo gave.
- **New: a `budget` is told the host of a request**: `turn(priority, signal, host)`, `limited(host)`. One written for two arguments works as before; one with a third parameter of its own has to keep it out of what it gives the library.
- **Cured: a page whose every element is unreadable** is told as `rejected`, as one among others is. It failed the whole list: asked for by ids that is often one record, and it stopped the same program every time. Ten and more of them, and none readable, are still a failure: amo has changed.
- **Cured: the bin of contacts and companies** in accounts where amo gives them whole and calls them not deleted: `contacts.deleted()` failed, `companies.deleted()` gave them as `rejected`.
- **Cured: `roles.all({ with: ['users'] })`** gave the roles somebody has as unreadable.
- `customers.pages({ updated })` asks amo by the moment of change too, which accounts with the paid filter obey: fewer pages there, the same buyers.
- **Cured: `chats.messages`** ends at a page that is not full, without asking for one more.
- **`/test`**: `unsorted.accept` with a stage of another pipeline takes the deal there, as amo does; it was refused. `bad_element` spoils an event too. New trap `request_stays`: an incoming request still listed although its deal has moved on, as living accounts have shown. New trap `whole_bin`; the people of a role come as amo gives them.

## 1.1.0 (31.12.2026)

Роботу: можно.

What is written to amo is what 1.0.0 writes, byte for byte.

- **Cured: `events.pages({ entity: ['catalog_30'] })`** gives the events of the elements of a list. It ended with `filter_ignored`, although amo had filtered rightly; asked for beside deals or contacts, the elements were left out without a word. An event of an element names its list: `_embedded.entity.catalog_id`, `catalog_name` with `with`.
- **New: `createAmo({ pausesMs: [0] })`**, for tests: what is repeated after 0.3, 1 and 3 seconds is repeated at once; `createPage` and `createAmojo` take it too. Without it nothing has changed.
- **`/test`** has grown truer, and a test that leaned on the former answers may turn red:
  - merged cards bring their completed tasks to the one that stays with their old `created_at` and `updated_at`, as amo does; only `task_added` and `task_result_added` tell of them. A program that reads tasks by the time of change alone now loses them in its tests too, not only in life;
  - a changed element of a list tells of its name and fields in the events; a removed one loses its ties, which `entity_unlinked` tells on both sides.
- `docs/walk.md`: a load with nothing to read gives no step, so no `done`. `docs/client.md`: whose `retryAfterMs` is.

## 1.0.0 (30.12.2026)

Роботу: можно.

The shape is settled: from here on a change that breaks a caller raises the first number. Since 0.1.0 the library has read a large living account whole without a difference and taken thousands of real forms, and its reader of webhooks has met the bodies amo really sends.

**Look at this when you come from 0.1.0**

- `Task['result']['text']` may be `null`: a completed task whose `result` has no text went to `rejected`, and a copy lost it.
- `readWebhook` takes the entities (`&amp;`) off the names, tags, values of fields and texts of tasks: whoever did it himself does it no more.
- `tags(…).pages({ query: '0' })` and `{ name: '0' }` are refused (`too_short`): amo takes "0" for nothing and gives every tag.

**`/webhooks`**, compared with 119 bodies of two accounts (`test/fixtures/hooks.json`)

- Every kind of note is known by its number; an extended service message was not (34, not 26).
- `note.params`: what a call, a message or a file holds, by the names of the API.
- A declined request names its source.
- What amo escapes, what it does not tell and how many hooks one doing makes: `docs/facts.md`, `docs/webhooks.md`.

**The client**

- `webhooks.all` and `ensure` no longer put the address of a hook, which often holds a secret, into the url of a request. The hundred and first hook is `invalid` with `limit_reached`.
- `contacts.pages` and `companies.pages` with a `query` keep the order asked (`order: 'updated_at'`, `direction: 'desc'`) over all their pages: amo cuts such a search by age and orders inside a page only.

**`/walk`**

- Events of letters and calls come late (amo dates them by the letter or the call): once an hour a pass of `changes('events')` reads eight such types a day back. One request an hour in a quiet account.
- A window of cards or notes that does not answer by `id`, where a bulk change lies, is asked once by `updated_at`, which tells the right width at once.
- A second with more events than a page is asked for by itself too: the wider ranges may all leave one out.
- `load('events', { entity: ['lead'] })`: of what entities.
- A cursor stored by 0.1.0 goes on.

**`/test`** plays what was measured since: cards asked in no order come by `updated_at`, `query=0` gives everything, several options come back in the order of the field's list, a repeated `msgid` is answered with the first message, a hundred hooks at most, late events, a second above a page.

## 0.1.0 (30.12.2026)

The first version, compared with two real accounts by 1,400 questions.

- **The client** (`@mttzzz/amo`): deals, contacts, companies, customers with their purchases and points, lists with products and invoices, tasks, notes, calls, events, incoming requests, links, tags, fields, pipelines, reasons of loss, people and roles, sources, widgets, bots, talks, templates, website buttons, short links, webhooks, agents.
- **`/walk`**: a whole large account, and what changes in it afterwards, nothing lost whenever the program is stopped.
- **`/webhooks`**: what amo sends, as typed events; the action of a widget in a pipeline, the block of a bot. Written by amo's documents, not yet compared with real bodies.
- **`/private`**: what amo's own page can: deleting and restoring, merging with a receipt, jobs over many cards, counting, the search of the header, chats and mail as the page reads them, departments, kinds of tasks, archived pipelines, the old lists.
- **`/files`**: Drive. **`/chats`**: a channel of your own. **`/oauth`**: signing in and keeping the keys.
- **`/page`**: the client in amo's own page, for widgets, without a key and without zod.
- **`/test`**: amo with its traps, on a port or as a function.
- **`amo fields`**: the fields and stages of one account as a typed file, with `--check` for CI.
- **Declarations** of every entry in `types/`: a project checks its own code, not ours.

Not tried on an account of Kommo.
