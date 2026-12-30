# Changelog

## Unreleased

What large living accounts have shown.

**Cured**

- A completed task whose `result` has no text is read like any other: it went to `rejected`, and a copy lost it. `Task['result']['text']` may be `null` now: a program that reads it as a string is told so by its types.
- `webhooks.all` and `ensure` no longer put the address of a hook, which often holds a secret, into the url of a request. The hundred and first hook is `invalid` with `limit_reached`.
- `tags(…).pages({ query: '0' })` and `{ name: '0' }` are refused (`too_short`): amo takes "0" for nothing and gives every tag.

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
