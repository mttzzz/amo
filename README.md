# @mttzzz/amo

A TypeScript client for amoCRM and Kommo (API v4), and a test server that misbehaves the way amo does. Bun and Node, no framework, no database, no environment.

```sh
bun add github:mttzzz/amo#v0.1.0
```

```ts
import { createAmo } from '@mttzzz/amo'

const amo = createAmo({ origin: 'https://example.amocrm.ru', tokens: { get: () => key }, writes: 'on' })
const lead = await amo.leads.get(1001, { with: ['contacts'] }) // null: there is none
await amo.leads.update(1001, { price: 500, fields: { 501: '2026-12-31', UTM_SOURCE: null } })
```

- [`docs/client.md`](docs/client.md): calls, fields, errors, what to do when it is not known whether a write arrived
- [`docs/private.md`](docs/private.md): what amo's own page can and the API cannot: deleting, counting, searching, the whole account at once
- [`docs/test-server.md`](docs/test-server.md): amo with all its traps, for your tests
- [`docs/facts.md`](docs/facts.md): what amo really does, as seen
- [`docs/design.md`](docs/design.md): principles, and what is to come: sign-in of integrations, webhooks, walks over large accounts, files, chats

It ships as TypeScript sources without a build: Bun runs them as they are, Node 24 needs a bundler or a loader, since it strips no types inside `node_modules`.
