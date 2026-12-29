# `amo fields`

For a project that serves one account: the ids of its fields, options, lists, pipelines and stages in a typed file of the project, instead of numbers typed by hand.

```sh
AMO_ORIGIN=https://example.amocrm.ru AMO_KEY=… bunx amo fields src/amo-fields.ts
```

Run it in a project that has the library installed, and commit the file. The address and the key come from the environment only: arguments show in `ps`. It only reads.

## The file

It has no imports:

```ts
// prettier-ignore
export const FIELDS = {
  leads: {
    'Source': {
      id: 501,
      type: 'select',
      options: {
        'Site': { enum_id: 1 },
        'Call': { enum_id: 2 },
      },
    },
    'Budget': { id: 502, type: 'numeric', code: 'BUDGET' },
  },
  contacts: {},
  companies: {},
} as const
```

```ts
import { FIELDS, PIPELINES } from './amo-fields.ts'

await amo.leads.update(id, {
  pipeline_id: PIPELINES['Sales'].id,
  status_id: PIPELINES['Sales'].stages['Talk'],
  fields: { [FIELDS.leads['Source'].id]: FIELDS.leads['Source'].options['Site'] },
})
```

- `FIELDS`: `leads`, `contacts`, `companies`, and `customers` while buyers are on. `CATALOGS`: each list with its `id` and `fields`. `PIPELINES`: each with its `id` and `stages` (name to `status_id`). **No people**: they change weekly and are personal data.
- The keys are the names as they stand in amo, so a misspelt one is an error of types. Two of one name (fields, options, stages, pipelines, lists) both get their id behind it, `'Phone #501'` and `'Phone #502'`: the plain name stops compiling instead of meaning one of them.
- An option is `{ enum_id }`, which a rename does not change. The kinds of a phone or a mail and the parts of an address are written in amo's words (`MOB`, `city`) and are not listed.
- Everything stands in the order of the ids: moving something in amo changes nothing, and a diff shows only what has changed.
- `// prettier-ignore` keeps `bun fmt` and Prettier from rewriting the file, so that the next run does not change it back.

## `--check`

```sh
bunx amo fields src/amo-fields.ts --check
```

Writes nothing: asks amo and tells in plain lines how it differs from the file, comparing by ids.

| Exit | When                                                                      |
| ---- | ------------------------------------------------------------------------- |
| 0    | nothing differs, or nothing that stops a written id from working          |
| 1    | code that uses the file would fail                                        |
| 2    | nothing could be told: a refused key, a silent amo, a file that is absent |

**Breaks (1):**

- a field, option, pipeline, stage or list of the file is gone (buyers that are switched off take their fields with them);
- a field has another type;
- the code of a field is gone or is another.

**Only told (0):**

- something is new;
- something is renamed: the ids hold, and the file keeps the old name until it is written anew;
- a field has got a code;
- buyers are switched on or off.

Moved fields, options and stages are not told at all.

Writing ends with 0, or with 2 and the file as it was. In CI or a weekly job the key is a secret of the job; the run shares the seven requests a second of its integration with whatever else uses that key.
