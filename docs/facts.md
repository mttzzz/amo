# What amo really does

What the reference does not say, or says otherwise. Every line was seen on a live account; the month says when. Unless marked, December 2026, a technical account of amoCRM, API v4. A line here has its case in the test server (`src/test`).

## Reading

- **Nothing found is 204 without a body**: an empty list, a page past the end, a deal, contact, company, task, note or incoming request that does not exist or is deleted. A person, a field, a pipeline, a stage that does not exist is 404 with a text («User not found», «Custom field not found», …).
- **`GET /leads/0` answers with the list of all deals**: an id of nought falls out of the path. A nought in `filter[id][]` finds nothing and spoils nothing. An id that is no number is 404 «Cannot GET …».
- Unknown filters, orders and values of `with` are ignored in silence, the answer is 200. So is the header `If-Modified-Since`. Tasks do filter by `filter[complete_till][from|to]`, which the reference does not tell.
- `filter[id]=1`, `filter[id][]=1` and `filter[id][0]=1` mean the same for deals; so do `filter[uid]` and `filter[uid][]` for incoming requests.
- `limit` above 250 and `limit=0` are no error.
- **Borders of a time filter differ.** Deals keep fractions of a second: a deal changed in second T is found by `[T, T+1]` and not by `[T, T]` or `[T-1, T]`. Notes and tasks compare strictly: only `[T-1, T+1]` finds it. Events are as deals.
- `query` finds a phone by its digits in any spelling and by its end (`290000001`), but not with another prefix (`80290000001` does not find `+375290000001`). Two or three characters find nothing.
- **A list of deals leaves out those among the incoming requests**, also with `query`, `filter[pipeline_id]` and `filter[responsible_user_id][]=0`. They come only when asked for by `filter[id]` or by `filter[statuses]` with the incoming stage. Contacts and companies of incoming requests are in their lists, and `with=leads` of a contact names the incoming deal.
- A deal in the incoming stage has `responsible_user_id: 0`, `group_id: -1`; its contact has `is_unsorted: true`.
- `_embedded.leads` of a company may name one deal twice.
- `GET /account`: `created_at` and `updated_at` are the moment of the question.
- `with=only_deleted` gives the bin; its deals have `null` for name, price, stage and times except `updated_at`.
- What a key has written stands under `created_by: 0`, like the work of a robot.
- Values of number fields come back as strings (`"12.5"`), dates as seconds, a switched-off checkbox as no field at all.

## Writing

- **A refused write names each fault**: 400 with `validation-errors: [{ request_id, errors: [{ code, path, detail }] }]`. One bad element refuses the whole array, nothing is created. Not every fault is named at once: a wrong option was left out beside an unknown field.
- A PATCH of a pipeline with `is_archive` answers 200 and changes nothing.
- An unknown field, or a field of another entity: 400 `NotSupportedChoice` at `custom_fields_values.0.field_id`. Codes of fields know only capitals (`UTM_SOURCE`).
- **An unknown key beside the known ones is swallowed in silence.**
- Clearing: `values: null` for any type. `values: []` is refused, an empty string clears a text, `[{ value: null }]` clears a text and is refused by a date.
- Kinds: a text takes only a string, a checkbox only a boolean, a number takes `"12.50"` but no comma, `price` only a whole number from 0 up and no `null`, `name` no `null`.
- **Lengths** in characters, longer is refused: text 256, link 2000, long text 26000, text of a note 20000, of a task 4000. Names of deals, contacts and companies, first and last names are cut to 255 in silence.
- **Dates**: seconds or `2026-12-31T00:00:00+03:00`; `2026-12-31`, `31.12.2026` and seconds in a string are refused. A date and a birthday are cut to midnight **in the time zone of the account**: 22:00 UTC of the 31st becomes the 1st in Moscow.
- A link that is none gets `http://` in front and is taken.
- **Characters beyond U+FFFF (emoji like 😀; ✅ and € are not among them) are not kept.** Tags, texts, notes, tasks and names of contacts lose the character. **The name of a deal, `first_name`, `last_name`, phones and tracking fields (`UTM_…`) lose everything after it as well.** Nothing left of the name of a deal makes it «Сделка #…».
- The text of an ordinary note comes back with `&amp;`, `&lt;`, `&gt;`; those of service messages and sms do not, neither do a field and a name.
- An option goes by its exact text or by `enum_id`; another case of letters is another text.
- **A PATCH of phones, mails or several options replaces them all.** A phone may be any text; without `enum_code` it is `WORK`.
- `_embedded.tags` in a PATCH replaces all tags, `tags_to_add` and `tags_to_delete` do what they say. A tag with commas is one tag. Creation takes `tags_to_add` too.
- An address by parts (`smart_address`): each value needs its `enum_code`, and a write replaces all parts.
- PATCH of a deal that does not exist: 400 `{ errors: { "1": "Lead not found" } }`, not 404; of a company the same with «Contact not found», of a task «Error 282.». A note for such a deal: 400 «Error 226», a task for it: 400 «Код ошибки 237».
- **A deal created with a contact that does not exist is created without it**, 200. A link to it is 400 «Invalid request».
- `POST /leads/complex` takes one contact and one company; `request_id` comes back as a list.
- `POST /calls` for a phone nobody has: 400 with `errors: [{ status: 263, detail: 'Entity not found' }]`.

## Incoming requests

- **Any PATCH of the deal accepts the request**, an empty one (`{}`) too: it moves to the first ordinary stage, and whose key it was becomes responsible. A note, a task, a PATCH of its contact do not (the contact alone leaves: `is_unsorted: false`).
- A deal cannot be created in the incoming stage or be moved there: 400 `NotSupportedChoice` at `status_id`.
- **«Duplicated data» (400) knows nothing of `source_uid`.** The `uid` is made of what amo compares, and a second request with the same one is refused while the first lies among the incoming:
  - a form: the names of deal, contact and company, the sum, `created_at` (now, when it is absent), `form_id`, `form_page`. Not the phone, the fields, the tags, `source_uid`, `ip`, `form_name`. **So two visitors without names on one form within one second are one to amo, and the second is refused.**
  - a call: `phone`, `from`, `called_at`, `service_code`. Not `uniq`, not `created_at`.
  - Accepted, declined, or its deal changed: the same is taken again, under the same `uid`.
- Accepted or declined, a request is gone: `GET` 204, a second `accept` 404 «Unsorted not found». A declined one leaves a deal in the bin.
- `accept` and `decline` take no body at all, too.
- `form_id`, `source_name` and `source_uid` hold 255 characters, longer is refused; `form_name`, `form_page` and `referer` took 300. `ip` has to be an address.

## Keys and addresses

- A bad key: 401 `application/problem+json`. **An address without an account (renamed, or `.com` for `.ru`) is also 401**, but with an empty `text/html` and the header `x-error: Account not found`.
- `GET https://www.amocrm.ru/oauth2/account/subdomain` with the key tells the present address: `{ id, subdomain, domain, top_level_domain }`. The reference calls it outdated; its successor wants the refresh key.

## Not seen by ourselves

- 402 on an account that has paid, for minutes, mostly at night (summer and autumn 2026).
- 400 «Возникла системная ошибка. Пожалуйста, повторите попытку.»: a passing fault under the code of a wrong request (spring 2026).
- 504 after 20 s to a creation of 250 deals, all of which exist (December 2026).
- 403 to everything: the account is closed for too many requests. An account over its plan: 400 «Not enough rights» to a PATCH of a deal, 400 «Payment Required» to a new one, 400 «Код ошибки 205» to a new contact (December 2026).
