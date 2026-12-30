# The chats of amo (`@mttzzz/amo/chats`)

The host amojo, where an integration with a channel of chats speaks for a messenger. No key: every request is signed with the secret of the channel (`Date`, `Content-MD5`, `X-Signature` = HMAC-SHA1 over method, MD5, content type, date and path).

**Not seen by ourselves:** we have no channel. It is written from the reference and from code running against amo; the signature matches the example of amo's own guide, and the host's refusals of an unknown channel and of a wrong signature were seen.

```ts
import { createAmojo, readHook } from '@mttzzz/amo/chats'

const amojo = createAmojo({ channelId, channelSecret, writes: 'on' }) // `origin: 'https://amojo.kommo.com'` for Kommo
const { scope_id } = await amojo.connect({ account_id: amojoId, title: 'Example' }) // after every installation
const chats = amojo.scope(scope_id)

await chats.send({
  msgid: 'your-id-1',
  conversation_id: 'your-chat-1',
  sender: { id: 'your-person-1', name: 'Example' },
  message: { type: 'text', text: 'Hello' },
})

const hook = readHook(rawBody, request.headers.get('x-signature'), channelSecret) // null: not from amo
if (hook?.kind === 'message') queue(hook.message)
```

| Call                            | What to know                                                                                                                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connect`, `disconnect`         | amo disconnects a removed integration by itself: `disconnect` then says `false`                                                                                                                                |
| `scope(id).createChat`          | the same `conversation_id` gives the same chat; a chat without messages is not seen in amo                                                                                                                     |
| `send`                          | with a `receiver` it is a message written to him; `silent: true` for history (no incoming request, no notice): give it to all but the newest. A 404 is asked again twice: projects have seen it pass by itself |
| `edit`, `typing`, `react`       | `react` for a manager needs `user.ref_id`                                                                                                                                                                      |
| `deliveryStatus(msgid, status)` | `msgid` is amo's. The field goes under both names amo documents, `status_code` and `delivery_status`                                                                                                           |
| `history(amoChatId)`            | amo's id of the chat (`createChat`, `conversation.id` of a hook), not your `conversation_id`; newest first, 50 a page; empty for a chat that is not there                                                      |

- After `unknown_outcome`: `send` the same again **with the same `msgid` and chat**: when the first had arrived, amo answers with its id of that one and makes no second. The first text stays whatever the repeat says, and nothing is said of it: a change is an `edit`. Another `conversation_id` makes another message. Measured at once after the first and of `silent` messages; an hour later, and whether a repeat that is not silent makes a second incoming request, is not known yet. Everything else (`createChat`, `edit`, `react`, `typing`, `deliveryStatus`, `connect`, `disconnect`): send it again.
- amo fetches `media` after it has accepted the message: keep the file reachable for a while.
- Refusals: `unauthorized` (wrong secret or signature), `switched_off` with `channel` (the account is not connected), `not_paid` (amo takes no incoming messages of an unpaid account), `forbidden` with the fault `receiver blocked_sender`.
- A hook is sent once and waits a few seconds: check the signature over the raw bytes, queue, answer 200.
- Not covered: the private history of a chat in amo (`/v1/chats/…` with a token of the page).
