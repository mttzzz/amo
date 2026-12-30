# What amo sends to you

```ts
import { readWebhook } from '@mttzzz/amo/webhooks'

const { account, events, rejected } = readWebhook(await request.text())
for (const event of events) {
  if (event.kind === 'card' && event.entity === 'leads') await queue.add({ account: account.id, lead: event.card.id })
}
return new Response(null) // within two seconds
```

`readWebhook` takes the raw body (a form with PHP's brackets, every value a text) or what a framework has made of it, and gives events in the names of the API v4, numbers as numbers. No client is loaded and no key is needed.

| `kind`            | `action`                                                 | Beside it                                                                   |
| ----------------- | -------------------------------------------------------- | --------------------------------------------------------------------------- |
| `card`            | `add` `update` `delete` `restore` `status` `responsible` | `entity`: `leads`, `contacts`, `companies`, `customers`; `card`             |
| `note`            | `add`                                                    | `note` with `entity_type`, `entity_id` and `params` by the names of the API |
| `task`            | `add` `update` `delete` `responsible`                    | `task`; `isCompletedNow` when this change has completed it                  |
| `incoming`        | `add` `update` `accept` `decline` `delete`               | `incoming` with `lead_ids`, `contact_ids`, `company_ids`                    |
| `element`         | `add` `update` `delete`                                  | `element` with its `catalog_id`                                             |
| `talk`, `message` | `add` `update`; `add`                                    | `talk`; `message` with `direction`: `incoming` is written by the client     |
| `template_review` | `add`                                                    | `template`                                                                  |

- **What has no value is `null`**, never absent. A deleted card has its id and little else; the hook of a pipeline's stage («Webhook» among its actions) has only the ids of the deal and its stages.
- `raw` holds the element as it came. `rejected` holds what could not be read, by its place: log it, nothing else tells that amo has changed. A body that is no webhook at all throws `invalid` (`unknown_hook`).
- `custom_fields_values` works with `fieldValue` and `phonesOf`, but its values are the texts of the hook: a date is a string of seconds, a birthday `17.05.1990`, a legal entity has its number under `inn` and not `vat_id`. A field without an id that reads is left out of it; `raw` has it.
- **Texts are given as they were written.** amo sends the names and tags of cards, the values of their fields and the texts of tasks with `&amp;`, `&lt;`, `&gt;`, `&quot;`, and all the rest plain: the reader takes the entities off where they are, `raw` keeps them.
- **Every text is one a database takes**, in `raw` too: U+0000, which stands in some fields of old accounts, and halves of characters are taken away, as from answers of the API.
- **A body costs what its size says.** More than 20 000 pairs (`too_many`) or a nesting deeper than 16 (`too_deep`) throw `invalid`, whether the body is raw or a tree of a framework; a deal of a thousand filled fields is far inside. The same holds for the two readers below.

## Living with them

- **A hook is a word that something has changed, not the thing itself.** They come doubled, late and out of order, and some never: of two accounts one told of every contact, company and request made through the API, the other of none of them, though it told of their changes. Whoever needs every new client walks besides ([`walk.md`](walk.md)).
- **One doing is several hooks**, a request each: a deal moved is `status` and `update`, a request accepted is six (`incoming`, `add` and `update` of the contact, `status`, `responsible` and `update` of the deal), a task added or closed is an `update` of its deal too.
- Keep the id, then ask for the card; or compare `updated_at` with what you have. One change in seven is a second one within the same second, so an equal `updated_at` does not mean «the same».
- **A hook hears your own writes too.** A handler that writes to the card it was told of is told of that card again: compare before you write, and write only what differs.
- **Answer 200 at once** and work afterwards. amo waits two seconds; after a silence or a refusal it comes again, by the reference in 5 minutes and in 15, after a 5xx also in 15 minutes and in an hour. Projects have seen no repeat after a 4xx: whatever you can store, take.
- **After a hundred bad answers in two hours amo switches the address off** and tells only the administrators of the account. `amo.webhooks.ensure({ destination, settings })` on a timer brings it back; what was missed meanwhile brings a walk ([`walk.md`](walk.md)).
- **Nothing is signed.** Put a secret into the address, compare it in constant time, and believe the ids only after the account itself has confirmed them.
- There are no hooks for fields, stages, people or tags: `amo.directory` asks for those when they are needed.

## A widget in a pipeline and in a bot

- `readStageAction(body)`: the action of a widget in a pipeline (`dp.webhook_url` of the manifest): the account, the event, the deal with its stage, and `settings` as a person has filled them in, `{}` when nobody has set anything. `entity_type` is `null` for a kind that does not read. Not signed either.
- `readBotBlock(body)`: the block `widget_request` of a bot: `token`, `data`, `return_url`. Read the token first (`oauth.readBotToken`, [`oauth.md`](oauth.md)): it says which account and which card, and proves that it is amo. `data` is what the bot's designer has put there, as it came: its type is `unknown`, check it. The bot stands until `amo.bots.continue(return_url, …)`.
- Hooks of a chat channel are JSON with a signature of their own: `readHook` of `/chats` ([`chats.md`](chats.md)).
