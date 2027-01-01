# In amo's own page

For a widget: the employee's cookies stand for a key, and every kilobyte is loaded by every employee. So the client is not one object with everything in it but a stem, and each section is a function a bundler leaves out when nobody calls it.

```ts
import { contacts, createPage, tasks } from '@mttzzz/amo/page'

const amo = createPage({ budget, fetch, writes: 'on' })
for await (const { items } of contacts(amo).pages({ query: '375290000001' })) …
await tasks(amo).create({ text: 'Call back', complete_till, entity_type: 'leads', entity_id: 1001 })
```

- The sections are those of [`client.md`](client.md), with the same calls: `leads`, `contacts`, `companies`, `customers`, `catalogs`, `unsorted`, `tasks`, `notes`, `tags`, `calls`, `events`, `talks`, `sources`, `files`, `account`, `users`, `pipelines`, `fields`, `directory`; and `fieldValue`, `phonesOf`, `dayOf`.
- **What it weighs**, minified and gzipped: the stem 8.2 KB (the sending, the refusals, the checks); with one section 10 to 18 KB; deals, contacts or buyers, with all their filters and ties, about 26 KB; `phonesOf` alone 2.6 KB. So it is for what a person opens: a settings page, a panel, a tab of a card. Code that is loaded with every page of amo and has a few kilobytes in all asks amo by its own means and takes from here the types (they weigh nothing) and the test server. The checks are the same as on a server, over a small substitute of zod (`src/page/zod.ts`) that a bundler takes by the condition `browser`.
- `amo.with(…)` changes the manners of what you ask through it. What all of the page shares — fields, stages, people, the token of Drive — is always asked with the manners of the page itself: a background job that came first with `priority: 'low'` does not leave a person its patience.
- **It runs in Chrome 109 and Safari 16.4** and later: lint keeps newer calls out, a test looks into the bundle.
- `budget`: seven a second is the share of all of the page, amo's own requests included. Give one `Budget` to all your widgets; a person's own «once more» may pass it at once, that is for your `turn` to decide.
- `fetch`: every request goes through yours, so that you can tell it from amo's own. By default the page's own `fetch` of the moment, whoever has wrapped it.
- **Rights are the employee's.** Cards he may not see are not found, never refused; what only an administrator may ask (`directory.people`, `users`, `roles`) is `forbidden` to others. `forbidden` has no `scopes` here, and an ended session is `unauthorized`.
- **What a page can do and the API cannot** (`/private`) is made of a page by its two parts: `createPrivate({ transport: page.transport, directory: directory(page) })`.
- `files(amo)` asks the page for its token of Drive when it is first needed. **An employee's uploads stop at the quota** (`over_plan`), an integration's do not.
- `disposableToken(amo, uuid)`: a fresh token of the page for your integration, past the 25 minutes amo's page keeps one. Your server reads it with `readPageToken` ([`oauth.md`](oauth.md)).

`createAmoHandler({ page: true, … })` of `/test` plays the account for an emulator, cookies and all: [`test-server.md`](test-server.md).
