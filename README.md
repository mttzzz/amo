# @mttzzz/amo

A TypeScript client for amoCRM and Kommo, and a test server that misbehaves the way amo does. It covers the official API of both references, the addresses amo's own page uses, Drive, the chats, sign-in of integrations and the reading of whole large accounts. Bun and Node, no framework, no database, no environment; `zod` is the only dependency.

```sh
bun add github:mttzzz/amo#v0.1.0
```

```ts
import { createAmo } from '@mttzzz/amo'

const amo = createAmo({ origin: 'https://example.amocrm.ru', tokens: { get: () => key }, writes: 'on' })
const lead = await amo.leads.get(1001, { with: ['contacts'] }) // null: there is none
await amo.leads.update(1001, { price: 500, fields: { 501: '2026-12-31', UTM_SOURCE: null } })
```

What amo's documents do not say, and this library minds for you:

- **Silence is never «nothing found».** An empty 200, a page of HTML, broken JSON, a filter amo has ignored are failures; a write that may have arrived is told apart (`unknown_outcome`) and is not sent twice.
- **One refusal does not close an account.** A refused key is tried on the account itself before anybody is told to sign in again.
- **What is paid or switched off in one account and not in another** (the filter by fields, customers, sources) is found out, done another way where there is one, or named (`switched_off`).
- Everything amo was seen to do otherwise than documented stands in [`docs/facts.md`](docs/facts.md), is played by the test server, and is compared with a real account by `scripts/reality.ts`.

| Entry                   | What                                                                                                                       |                                         |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `@mttzzz/amo`           | deals, contacts, companies, customers, tasks, notes, calls, events, lists, incoming requests, fields, pipelines, people, … | [`client.md`](docs/client.md)           |
| `@mttzzz/amo/walk`      | reading a whole large account and keeping up with it; the cursor is plain JSON                                             | [`walk.md`](docs/walk.md)               |
| `@mttzzz/amo/private`   | what amo's page can and the API cannot: deleting, merging, counting, jobs over many cards                                  | [`private.md`](docs/private.md)         |
| `@mttzzz/amo/files`     | Drive: uploads part by part, versions, files of cards                                                                      | [`client.md`](docs/client.md)           |
| `@mttzzz/amo/chats`     | a channel of your own in amo's chats, its signature and its hooks                                                          | [`chats.md`](docs/chats.md)             |
| `@mttzzz/amo/webhooks`  | what amo sends to you, as typed events; the action of a widget in a pipeline, the block of a bot                           | [`webhooks.md`](docs/webhooks.md)       |
| `@mttzzz/amo/page`      | the client in amo's own page, for a widget: 9 to about 25 KB, no key                                                       | [`page.md`](docs/page.md)               |
| `@mttzzz/amo/oauth`     | signing in an integration, one pair of keys among many programs, what amo signs                                            | [`oauth.md`](docs/oauth.md)             |
| `@mttzzz/amo/test`      | an account of amo with all its traps, on a port or as a function `(Request) => Response`                                   | [`test-server.md`](docs/test-server.md) |
| `@mttzzz/amo/reference` | every method of the official reference with its types, for `amo.call('GET /api/v4/…')`                                     | [`design.md`](docs/design.md)           |
| `bunx amo fields`       | the ids of one account's fields, options and stages as a typed file of your project, and `--check` for what has changed    | [`fields-file.md`](docs/fields-file.md) |

`import type { Lead, Contact } from '@mttzzz/amo'` brings the shapes of amo's answers and no code.

It ships as TypeScript sources with their declarations and without a build. Bun runs them as they are. Node strips no types inside `node_modules`: run it with `node --import tsx`, or bundle the package into your build (esbuild without `--packages=external` for it, Vite SSR as it is).

This is no product of amoCRM or Kommo.
