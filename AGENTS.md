# @mttzzz/amo: rules for agents

What the library is and why: `docs/design.md`. This file is about how it is changed. Rules common to all projects are in the shared file every agent reads.

## The repository is meant to be public

Code, comments, tests, fixtures, documents, `CHANGELOG.md` and commit messages say nothing about who uses the library: no names of projects, people or clients, no subdomains, account numbers, field ids, phones, addresses, no numbers of their issues, no incident dates. In examples: `example`, `375290000001`. What was written into the history of a public repository cannot be taken back, so this holds from the first commit, before the repository is opened. Working notes with names live in `.tmp/` (ignored by git).

## Code

- **The library knows amo and nothing else.** A wish of one project (a table, a cache in Redis, a proxy, a language) is an interface it fills in, never an option here.
- **Sources ship without a build**, like `@mttzzz/nuxt-stack`: relative imports carry `.ts`, only erasable syntax (no `enum`, no `namespace`), `strict` and `noUncheckedIndexedAccess`. It runs in Bun and in Node.
- **An entry imports only its own part.** Who takes `/webhooks` does not load the client; who takes types loads nothing.
- `zod` is the only dependency. A second one is a question to the owner.
- **Generated files are never edited**: a correction stands in its own file with the reason, a case in `/test` and a line in `docs/facts.md` (what amo really does, how it was seen, the month).
- No repeated attempt, timeout or catch «for safety»: each has its case in `/test`.
- **It covers amo whole**: every method of the official reference, Kommo's and the Russian one, every private method one of the projects uses, and everything amo has ever answered otherwise than documented. A method is covered when it has a name, checked shapes, its place in the test server, a question in `scripts/reality` and a line in `docs/`. What cannot be tried on a real account says so in its comment.
- Where amo has two ways to one thing, both are measured and the quick one is taken, or both are offered with what they differ in.

## Checks

- `bun run fmt:check`, `lint`, `typecheck`, `bun test`, the same meaning as in every project: rules and versions as in `@mttzzz/nuxt-stack`, `docs/checks.md`.
- A push runs format, lint and types first (`lefthook.yml`; `lefthook install` once in a new checkout).
- **`types/` is what a project reads instead of the sources** (`docs/design.md`): after a change of what an entry exports, or of a comment on it, `bun run types`, and the folder goes into the same commit, never edited by hand. `bun run types:check` tells when it is behind.
- **The suite runs twice:** `bun run test`, and `bun run test:page` with the light checks a web page gets instead of zod (`src/page/zod.ts`). What a page can load is held to Chrome 109 and to its weight by `test/page.test.ts`.
- **A safeguard is proven by breaking it:** take it out and see the test go red.
- **Tests talk only to `/test`.** The real amo is asked by one script, only in a technical account, and never writes anywhere else.
- Before the first users: the same scenarios run in Bun and in Node.

## Release

A tag `vX.Y.Z` with its section in `CHANGELOG.md`; projects take `github:mttzzz/amo#vX.Y.Z`. A commit is pushed at once, it rolls out nothing; a tag needs the owner's word. Since 1.0.0 what breaks a caller raises the first number, what is new the second, a cure the third; the first line under a version is for the version robot, which raises every portal that has the library and rolls it out.

- **«Роботу: можно» only when no caller changes anything and what is written to amo stays byte for byte what it was.** Whatever writes otherwise, repeats a request otherwise or fills a field it did not fill is «Роботу: нельзя — <why>» or «Роботу: можно, кроме тех, у кого `<name in the code>` — <why>», even when no type changes: the checks of a portal run on our test server and would not see it.
- **An argument added to a function a project writes itself** (`budget`, `tokens`, `cache`, the store of keys, `fetch`, `observe`) breaks whoever has a parameter of its own in that place, and where the types happen to agree nobody is told. Look how the portals have written theirs before the tag; give new things in one object at the end, or name the sign: «кроме тех, у кого …».
