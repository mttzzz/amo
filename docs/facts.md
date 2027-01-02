# What amo really does

What the reference does not say, or says otherwise. Every line was seen on a live account; the month says when. Unless marked, December 2026, a technical account of amoCRM, API v4. A line here has its case in the test server (`src/test`). **Told** marks what was not measured by ourselves but told to us, of an account of 3M notes and 7M events (December 2026).

## Reading

- **Nothing found is 204 without a body**: an empty list, a page past the end, a deal, contact, company, task, note or incoming request that does not exist or is deleted. A person, a field, a pipeline, a stage that does not exist is 404 with a text («User not found», «Custom field not found», …).
- **`GET /leads/0` answers with the list of all deals**: an id of nought falls out of the path. A nought in `filter[id][]` finds nothing and spoils nothing. An id that is no number is 404 «Cannot GET …».
- Unknown filters, orders and values of `with` are ignored in silence, the answer is 200. So is the header `If-Modified-Since`. Tasks do filter by `filter[complete_till][from|to]`, which the reference does not tell.
- The old `/api/v2` lists take `responsible_user_id[]` more than once and give the rows of any of them (seen with deals).
- `filter[id]=1`, `filter[id][]=1` and `filter[id][0]=1` mean the same for deals; so do `filter[uid]` and `filter[uid][]` for incoming requests.
- `limit` above 250 and `limit=0` are no error.
- **Borders of a time filter differ.** Deals keep fractions of a second: a deal changed in second T is found by `[T, T+1]` and not by `[T, T]` or `[T-1, T]`. Notes and tasks compare strictly: only `[T-1, T+1]` finds it. Events are as deals, but not steadily (see Events).
- **`order[id]` is obeyed** by the lists of deals, contacts, companies, tasks and notes, beside a filter by time and with `filter[statuses]` too. A page of notes ordered by `updated_at` takes four times as long as by `id` (0.8 s against 0.2 s). **`order[updated_at]` is obeyed** by the lists of deals, contacts, companies and notes, both ways; tasks do not obey `desc`: asked `order[updated_at]=desc` with a filter by it, they come by it upwards all the same.
- **A deleted deal, contact or company takes its tasks and notes with it**: they leave the lists, 204 by their ids too. Each task is told by `task_deleted`; of the notes **only the common ones** are told (`common_note_deleted`, the note in `value_after`), not a call's or a service message's. A restore brings them back with no event of their own, only `{type}_restored`: the card, its open tasks and its notes as changed at that moment, **a completed task with its old `updated_at`**.
- `query` finds a phone by its digits in any spelling and by its end (`290000001`), but not with another prefix (`80290000001` does not find `+375290000001`); seven digits find one kept with an extension, two numbers in one value, or eight digits alone. One or two characters find nothing, letters and digits alike, three do.
- **Asked in no order, deals, contacts and companies come by `updated_at`, the oldest change first**, with a filter and with `query` alike; a tie or a note of a card changes nothing. `order[name]` is obeyed by contacts and companies, not by deals (the test server ignores it). Without `limit` a page has 250, not the 50 of the reference (elements of lists do have 50).
- **A search (`query`) of contacts and of companies is cut into pages by `id`, whatever order is asked, which then holds inside a page only**: `query` with `limit=2` gives the two oldest cards, not the two that `order[updated_at]` would put first, and `order[id]=desc` gives 2, 1, then 4, 3. A search of deals and every filter are ordered as a whole. Seen once: a first page of such a search one card short, though more followed.
- **`query=0` is no search: every element comes**, of deals, contacts, companies, elements of a list and tags alike; so does `filter[name]=0` of tags. PHP takes "0" for nothing. A blank does the same, but for tags, where it is searched for. The library refuses such words (`too_short`).
- A contact or a company is found by its phone at once: by the very first question after it was made, changed or came with a form (24 of 24, some 0.2 s, a small account). In a large account a delay has been told of, not seen by ourselves.
- **A list of deals leaves out those among the incoming requests**, also with `query`, `filter[pipeline_id]` and `filter[responsible_user_id][]=0`. They come only when asked for by `filter[id]` or by `filter[statuses]` with the incoming stage. Contacts and companies of incoming requests are in their lists, and `with=leads` of a contact names the incoming deal.
- A deal in the incoming stage has `responsible_user_id: 0`, `group_id: -1`; its contact has `is_unsorted: true`.
- The list of incoming requests comes newest first whatever order is asked, and ignores `filter[created_at]` and `filter[updated_at]`.
- `_embedded.leads` of a company may name one deal twice.
- `GET /account`: `created_at` and `updated_at` are the moment of the question.
- `with=only_deleted` gives the bin; its deals have `null` for name, price, stage and times except `updated_at`.
- What a key has written stands under `created_by: 0`, like the work of a robot.
- Values of number fields come back as strings (`"12.5"`), dates as seconds, a switched-off checkbox as no field at all.
- **amo compresses only for who asks**: the custom fields of deals are 9 KB, 816 bytes with `Accept-Encoding: gzip`.
- `GET /api/v2/account` still answers, with `language` as `GET /account` of API v4.

## Lists of deals, contacts and companies

- **Filtering by custom fields is a paid package** (`GET /account?with=is_api_filter_enabled`). Without it: 400 «Invalid filter for current account». Everything else (`id`, `name`, `price`, `statuses`, `pipeline_id`, `created_by`, `updated_by`, `responsible_user_id`, the ranges of times) filters with and without it. `filter[loss_reason_id]` is ignored.
- `filter[name]` is the whole name, whatever its case; a part finds nothing.
- Borders of time: with the package `[T,T]` finds a card of second T, without it only `[T,T+1]`.
- `order[created_at]` orders deals only; contacts and companies ignore it.
- **amo's own page filters by custom fields for free** (`POST /ajax/leads/list/`, `/ajax/contacts/list/contacts/`, `/ajax/contacts/list/companies/`, form `useFilter=y&filter[cf][<id>]=…`, `ELEMENT_COUNT` to 500 at least, `PAGEN_1`); a key opens it. A text is the whole value in any case, `[]` any of several. A number only by `[from]`/`[to]` (bare and `[]` are ignored, a lone bound `0` too). A date by `[from]`/`[to]` as `2026-12-31`, `31.12.2026` or `12/31/2026`, days of the account; a birthday by day and month of any year. A checkbox `Y` or `N`. Options by `[]` ids. What it does not understand it ignores. `filter[pipe][<pipeline>][]` names stages; without it closed deals are left out and incoming ones are in. Its `pagination.total` stays 1 when only stages are filtered. `/ajax/companies/list/` redirects, `/ajax/contacts/list/` mixes contacts and companies.
- `with=only_deleted`: a deal keeps its id, `updated_at`, `updated_by`; a contact or company only its id. Filters by id, name and `updated_at` work on the bin. **Told of a living account: its contacts and companies come out of the bin whole**, with fields and `is_deleted: false`, as living ones (42 and 7, no exception); only the ordinary list, which does not have them, tells them apart. Their `updated_at` is the moment of deletion (0 s from the event for 48 of 49, 3 s for one), as that of a deal is (11 of 11).
- `with=source` adds `_embedded.source` only to a deal that has one; `with=catalog_elements` gives `{ id, metadata: { quantity, catalog_id, price_id } }`; `with=customers` gives `[]` in an account without buyers.
- amo's page lists of contacts and companies show those of incoming requests too.
- The spaces around a name and around a text are not kept.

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
- The text of an ordinary note and of a key action comes back with `&amp;`, `&lt;`, `&gt;`, `&quot;`; those of the other types of notes do not, neither do a field and a name.
- An option goes by its exact text or by `enum_id`; another case of letters is another text.
- **A PATCH of phones, mails or several options replaces them all.** A phone may be any text; without `enum_code` it is `WORK`. **Several options come back in the order of the field's own list** (`sort`, then `id`), whatever order they were written in, and move when the list is sorted anew: a comparison by place sees changes where there are none.
- `_embedded.tags` in a PATCH replaces all tags, `tags_to_add` and `tags_to_delete` do what they say. A tag with commas is one tag. Creation takes `tags_to_add` too.
- An address by parts (`smart_address`): each value needs its `enum_code`, and a write replaces all parts.
- PATCH of a deal that does not exist: 400 `{ errors: { "1": "Lead not found" } }`, not 404; of a company the same with «Contact not found», of a task «Error 282.». A new note for such a deal: 400 «Error 226», a task for it: 400 «Код ошибки 237».
- **A deal created with a contact that does not exist is created without it**, 200. A link to it is 400 «Invalid request».
- **A PATCH of several with an id that is not there writes the others all the same** and answers 400 `{ errors: { id: … } }`; a wrong value (`validation-errors`) writes none. One id twice: the last wins, answered once. An element with only its id counts as a write.
- **amo trims the name** of a deal, contact, company, buyer and list element, and first and last names (spaces, tabs, line breaks; a no-break space stays); tags and comments of purchases stay as sent. **«Duplicated data» compares names as they were sent**: `Ann ` and `Ann` are two, and so are other cases of letters.
- **Half of a surrogate pair** in any text (a text cut by a site) makes amo refuse the whole request: 400 «Invalid request data».
- **A field or option that is not there** (`NotSupportedChoice` under `custom_fields_values`, inside a deal of a complex or incoming request too) refuses the whole request: nothing of it is written, however many it holds.
- **250 at most in one request** («Request data should contain 250 elements or less»). 250 closed deals: 8 s to create, 4 s to change; 50: 2 s and 1 s; 50 contacts or companies 1 to 3 s; 50 complex 4 s.
- **A PATCH of `first_name` alone empties `last_name`** and the reverse; `null` is refused, `""` empties. Another `name` empties both parts; beside parts it is ignored.
- `POST /leads/complex` takes one contact and one company, 50 deals, 40 fields each; `request_id` comes back as a list. **Of several deals amo's `contact_id` is true only of those with a new contact**: the others repeat the last new one before them, or the one the last element names by id. A `company_id` of a company that was there is `null`. `_embedded.metadata` (`forms` wants `form_id`, `form_name`, `form_page`, `form_sent_at`; `sip`) makes an incoming request, whatever the stage named. `_embedded.source.external_id` nobody has is ignored.
- Control of duplicates switched on for every source of a pipeline merged nothing for a key (four tries, the same phone): `merged` was always `false`.
- `POST /calls` for a phone nobody has: 400 with `errors: [{ status: 263, detail: 'Entity not found' }]`.

## Links

- **Linking several writes what it can and then says 400 «Invalid request»** (a card or element that is not there, a list the element is not of, no `catalog_id`); a wrong shape (`validation-errors`: quantity not above 0, unknown key of `metadata`, `price_id`) writes nothing. Unlinking answers 204 to what is not tied or not there, to a card that is not there too.
- **A card without a main contact makes one of the first tied** (a deal or buyer, one link or many, even told `is_main: false`).
- **That refusal names nothing**, neither which tie nor why: the same words for one tie with a card that is missing or deleted, for a missing card of the link itself (also in a link of many cards, whose other ties are written), and for several. A missing company leaves the deal's former one. Elements of a list that is not there: `GET` 400 «Error 288.».
- **Unlinking an element without its `catalog_id` answers 204 and unties nothing.**
- Linking an element again replaces its quantity. A fraction is kept, the answer to the link cuts it off.
- `GET /{kind}/{id}/links` of a card that is not there is an empty list; it has no pages. `filter[to_entity_type]` counts only with `filter[to_entity_id]`, an element is then found only with `filter[to_catalog_id]` too.
- `GET /{kind}/links`: 50 ids (51: 400 «Entity id filter too large», no id: 400), and **one missing, deleted or foreign id empties the whole answer**.
- Linking 250 ties at once; the second company of a deal takes the place of the first.
- `ajax/v1/links/set/` sets quantities as `link` does, as fast (0.23 s), and takes 0. `/api/v2/links` answers «Код ошибки 222» to every form tried; `/private/api/v2/json/links/set` works.

## Tags

- Deals and buyers have their own lists; **contacts and companies share one**. Colours (23 fixed ones) are of deals only.
- `POST /{kind}/tags` answers a tag that is there as it is (the colour given is not looked at), one name twice once, an empty name is taken, a name is cut at 255 and at a character beyond U+FFFF. `filter[name]` is one whole name in any case (with brackets it finds nothing), `query` a part of it.

## Incoming requests

- **Any PATCH of the deal accepts the request**, an empty one (`{}`) too: it moves to the first ordinary stage, and whose key it was becomes responsible. A note, a task, a PATCH of its contact do not (the contact alone leaves: `is_unsorted: false`).
- **Whether a request is open is told by the stage of its deal (`type` 1), not by the list.** With us the record left the list within seconds whichever way the deal went: a `PATCH` of its price or stage, of one or several, a background job, the board of amo's page, the card saved there, the API v2, a merge, a removal. In living accounts a record was seen to stay while its deal stood in 142 and its contact had `is_unsorted: false` (told, December 2026, five accounts; the cause is not known). The contact changed or removed by itself leaves the request open.
- A deal cannot be created in the incoming stage or be moved there: 400 `NotSupportedChoice` at `status_id`.
- **«Duplicated data» (400) knows nothing of `source_uid`.** The `uid` is made of what amo compares, and a second request with the same one is refused while the first lies among the incoming:
  - a form: the names of deal, contact and company, the sum, `created_at` (now, when it is absent), `form_id`, `form_page`. Not the phone, the fields, the tags, `source_uid`, `ip`, `form_name`. Of a contact given by its `id` the name of its card is compared. **So two visitors without names on one form within one second are one to amo, and the second is refused.**
  - a call: `phone`, `from`, `called_at`, `service_code`. Not `uniq`, not `created_at`.
  - Accepted, declined, or its deal changed: the same is taken again, under the same `uid`.
- **A contact or a company that is there goes in by its `id`** (`_embedded.contacts: [{ id }]`, of a form and of a call): the deal is tied to it, it stays as it is (a name beside the id is not looked at), and a decline does not touch it. One that is not there: 400 «Can not found linked entities by id», nothing is made. Two contacts: 400 `TooMany`. The answer to the creation names the contact and leaves the company out, tied though it is.
- Accepted or declined, a request is gone: `GET` 204, a second `accept` 404 «Unsorted not found». A declined one leaves a deal in the bin.
- `accept` and `decline` take no body at all, too.
- **`accept` with a stage of another pipeline is no refusal: the deal goes over to that pipeline** (measured both ways, January 2027). 142 is that of the request's own pipeline. Without a stage it is the first ordinary one of its own. A stage that is nowhere is 400 `NotSupportedChoice`, `pipeline_id` beside it 400 `FieldNotExpected`; the request stays where it was.
- `form_id`, `source_name` and `source_uid` hold 255 characters, longer is refused; `form_name`, `form_page` and `referer` took 300. `ip` has to be an address.

## Keys and addresses

- A bad key: 401 `application/problem+json`. **An address without an account (renamed, or `.com` for `.ru`) is also 401**, but with an empty `text/html` and the header `x-error: Account not found`.
- `GET https://www.amocrm.ru/oauth2/account/subdomain` with the key tells the present address: `{ id, subdomain, domain, top_level_domain }`. The reference calls it outdated; its successor wants the refresh key.
- `x-context-user-id` with an administrator's key: what is asked is asked with that person's rights, and a new card gets them for its responsible person; its author stays `created_by: 0`. 0, nothing or no number are ignored; an id amo does not know is 401.

- **A refused key says nothing of the account.** amo answers 401 to one method while others take the same key, 401 to every request from an address the administrator does not let in, 403 to everything for a while after too many requests. The library asks `GET /account` before it draws a conclusion.
- `GET /ajax/v2/integrations/{uuid}/disposable_token` is for a browser alone: a key is refused (400 «Only web client allowed.»), an integration that is not installed too («Integration not installed in account.»). What a browser is answered, `{ token }`, is not seen by ourselves.
- amo's page addresses (`/ajax/…`, `/private/…`) refuse with a page of HTML: 403 without `X-Requested-With`, 401 (a sign-in page of 100 KB) to a bad key; their 404 and 500 are pages too.

## The exchange of keys

- A refusal is told apart by `hint` only, the code and the title are the same for different causes. Of a refresh key: «Token has been revoked» (the integration is switched off, or has a new secret), «Invalid exchange access token» (the key after this one has been exchanged), «Cannot decrypt the refresh token» (no key at all). Of a code: «Authorization code has been revoked» (used, or a newer one was given out). Of ourselves: «Check the `client_id` parameter», «Check the `client_secret` parameter», «Redirect URI is not associated with client».
- **A spent refresh key works again for about half an hour**: amo gives one more pair for it (seen after 29 minutes), until the refresh key of the next pair has been exchanged. Both pairs live, and either continues. After 44 minutes and after two hours: 401 «Token has been expired», the next pair lives on.
- The former access key dies with the exchange, at once. A long-lived key lives beside it; a new secret or switching the integration off kills it.
- `DELETE /api/v4/widgets/{code}` switches the widget off and leaves the keys alive; the button «Отключить» of the page kills them.
- A refresh does not look at the secret, nor asks for `redirect_uri`; a wrong `redirect_uri` is 401 without a hint. A request amo has refused does not use up a code.
- **At a wrong address:** no such account 404 `AccountNotFound`; another account 401 without a hint; the same name in the other zone 401 «Token has been revoked» of a living key.
- `GET https://{api_domain}/oauth2/account/current/subdomain` with `X-Refresh-Token` tells the present address; `api_domain` stands in the claims of the access key. At the account's own host it is 404. A spent or dead key: 401.

## Files (amo Drive)

- Drive is another host: `drive_url` of `GET /account?with=drive_url`. Links and upload addresses may name another host of Drive than that. **Its requests do not count into the seven a second of the API** (20 to Drive and 6 to the API within 0.6 s: all 200), and no limit of its own has been met.
- A refusal of Drive is `{ title, status, detail, code, trace_id }` as `application/json`: 203 not found, 206 conflict (409), 208 quota (402), 212 file too large, 213 no such file for a new version, 100 and 102 a wrong request.
- **Without the right `files`** Drive answers 401 «An access token is required» to everything, `…/{id}/files` of the API 403 «Invalid scope»; download links and `GET /api/v4/files/{uuid}/links` work. A right added to an integration does not reach authorizations that are there. `DELETE` is taken without `files_delete`.
- A session needs neither a name nor a size; an empty file is then refused at its part (409 «no data provided»). Parts go to `…/upload/<token>` (not `/v1.0/sessions/upload/…` of the reference) without a key: 202 `{ next_url, session_id }`, the last 200 with the file and its `session_id`, which no later answer has.
- **A part sent twice is appended again**: the file fills up and is finished with doubled bytes, 200. Any part after the last is 409 «file size is greater than declared in start», a part above `max_part_size` 409, a token nobody has given 500. **So the last part alone may go again**: when it had arrived it is refused with that 409 and nothing is appended, also for a new version.
- `created_at` and `updated_at` of the answer to an upload are often a second behind those the file is kept with (6 of 12).
- Drive takes uuids in capitals, as do `…/links` of the API and a `DELETE` of card files; a field of the type `file` keeps such a uuid as one it does not know. A `PUT` of card files in capitals is accepted and nearly always ties nothing; seen once, it tied the file with the uuid in capitals, a second tie beside the lower one, which the card and `files/links` then showed as written. So send lower case, and read it so.
- A name is divided at its last dot; `name` holds no extension. An upload keeps emoji and 300 characters, a PATCH takes 256. A PATCH of the name with the extension doubles it.
- A new version (`file_uuid` of a session) gives the file its name and extension. `PATCH { version_uuid }`: an unknown one is 404, one of another file 500, together with `name` 400; `{}` and an unknown key are 400.
- **Filters of the list:** only `filter[uuid]=a,b` (with brackets it is ignored: every file comes); `name` is the whole name with the extension, case and all; `term` a part of the name; `extensions[]` in any case of letters, without brackets ignored; `size` with both ends, `to=0` ignored; `date` without a type goes by `created_at`, an unknown type is 400, an unknown `date_preset` ignored, both ends of `date` are included; `deleted` with any value, 0 too, gives the bin. Unknown filters are ignored. Latest first, no order. Without `limit` 50, above 250 too.
- `DELETE /v1.0/files` of a file that is not there or is deleted already: 204 without a word. An empty list is 400, and so are 501 files at once (500 are taken; one named 501 times is one). Restoring answers 200 with those that were in the bin, with the same limit.
- A download link gives the bytes for a minute after the upload, then 301 to a storage (`Cache-Control: no-store`) whose address lives 48 hours. A deleted or unknown file: 404. Every link, a preview's too, answers with `content-disposition: attachment`. **Both give pieces** (`Range: bytes=2-4`, `7-`, `-3`): 206 with `content-range`, a piece of a film of 3 MB in 0.03 s from the link, in 0.1 s by way of the storage. A piece beyond the end is 416: HTML with `content-range: bytes */<size>` from the link, XML without the size from the storage. Two pieces at once the link gives as `multipart/byteranges`, the storage as the whole file; an end before its beginning is 416 to the link and nothing to the storage; `If-Range` only the link obeys. **A plain text or JSON comes whole in the first minute to whoever takes gzip**, compressed, whatever piece he asked for (`text/plain`, `application/json`; csv, svg, pdf and films not): `Accept-Encoding: identity` gives the piece. Node says so by itself beside a `Range`, Bun does not.
- The quota does not stop the key of an integration; a person's token gets 402 «Upload limit exceeded». `files/stats` takes the filters of the list, `used` counts of each file its main version only.
- **Files of cards:** `PUT` and `DELETE` answer 202 and are mostly done by the next request, but not always: **read until it shows**. The same goes for what a deletion takes off `…/links` (seen: a deleted file still named its cards right after). A uuid of no file is accepted and tied to nothing; a file that is not yet tied, named twice in one `PUT`, is 500 and nothing is tied. A file in the bin is hidden from its cards and comes back with its ties on restore, **but a `PUT` of it while it lies there takes its tie away for good**. `GET` gives the latest tie first, `before_id` excludes, `limit=0` gives one.
- **Drive in amo's own page** takes neither cookies nor a key: `POST /ajax/v4/files/issue_token` answers `{ token }` (claims `exp`, `account_id`, `user_id`, four hours), which Drive takes in `X-Auth-Token`; as `Bearer` it is 401, and so is any bad token, with the CORS headers a page needs to read it. A browser may send Drive only `Content-Length`, `Content-Type`, `X-Auth-Token` and `Authorization`: not `X-Requested-With`. A part typed `text/plain` goes without a preflight and keeps the type of the session. The token of a person is held to the quota (402), and the employee needs no right of an integration.
- `GET /api/v4/files/links?uuid[]=…` (in no reference): the cards of up to 200 files, those without cards left out; 201 are 400, `uuid=a,b` finds nothing.
- **A field of the type `file`** takes exactly one `{ value: { file_uuid } }`: name, size and main version amo takes from the file and ignores what is written there, another version too. Of a uuid of no file it keeps what was sent, 200. Read back with `is_deleted`. Over a value it holds, a uuid it does not know keeps the name and size of the one before. Seen once: the first value of a file was kept with an empty name and size 0; written again it was whole.
- **Drive lists some files late**, by minutes at least (told: 17 of 431 files of three months never came into a window of `updated_at` that had been read once). Whoever follows it by time reads a stretch back now and then.

## Sources and buttons

- Only an integration with a widget may make sources (400 «Integration needs widget to perform this operation»); it sees its own alone, not «API», a button's or an online chat's. 50 at most in one write; the list has no pages.
- **A removed source comes back**: a POST with its `external_id` revives it with the old id and the **old name**, while the answer shows the new one; `default` and `services` are those of the new request. A PATCH of the name holds.
- `external_id` (40 printable ASCII at most) is unique (`SourceAlreadyExists`) and cannot be changed: a PATCH of it is ignored. `name` 128 at most. An `origin_code` amo does not know is 400 «Origin code … not found». `services[].pages` is required, unknown keys of `params` are refused.
- A PATCH or DELETE of several with one unknown id writes nothing (400 «Invalid request items», told by the place). The same id twice: the last one wins. A single missing one is 404 «id not found: N», read it is 204.
- A button for a site is accepted with 202; without domains only with `is_used_in_app`. Its source blocks the removal of the pipeline (422), and **the API cannot remove a button**: only `POST /ajax/settings/pipeline/sources/delete` (`request[id]`, a form). `…/online_chat` adds another source. A missing button is 404 «Source not found».

## Bots

- **A run of a switched off bot is 202 and nothing happens.** A missing bot is 404 «Bots not found: N», a missing card 403 «Entity not found or no rights: …», naming every card of the request. A card or a bot that is not there starts nothing of the request; 100 at most.
- On a contact without a chat `/api/v4` answers 500 «Something went wrong», `/api/v2/salesbot/run` 202 `{ success: false }`. A deal needs no chat. **In one request with a deal the deal's bot runs all the same**, under both answers, in either order.
- `stop` is of deals only; a missing bot is 400 «Invalid bot ID». `continue` with nobody waiting: 404 «There is no continue record with id: N».
- A bot can be made and removed by `POST` and `DELETE /ajax/v2/salesbot/` (JSON `{ salesbot: [{ id: 0, name, text, positions: '[]' }] }`; a list of ids) and switched off by `PATCH /ajax/v4/bots/`: a real run can be tried on a deal of one's own, writing to nobody.
- Not seen by ourselves: the token a bot sends to a widget's block is signed HS512 with the client's secret (a page's token is HS256); what `continue` answers when somebody waits.

## Chat templates

- **Removing a missing one is 500** «Failed to delete templates»; of several with a missing one 400, nothing removed. A change of several is all or nothing too, the missing ids told in words.
- A review of a template with no WhatsApp Business source is 200 with an empty list.
- `buttons` cannot be emptied (`TooFew`), `null` leaves them; `external_id` may be shared and cannot be cleared; `attachment: null` removes it; its uuid is not checked; a removed template takes its file in Drive with it. Emoji are kept. `name` 255 at most.
- 50 a page. With `filter[external_id]` the oldest come first, without it the newest; no other filter works. A list and a creation name every `waba_*` field, one template alone does not.

## Talks and chats

- A missing talk is 404; `/talks/{id}/messages` is 403 «Invalid scope» for whoever has no channel, before the talk is looked for. `/contacts/chats` without a channel: 400 «Channel must be linked to your client, please setup channel first».
- Not seen by ourselves (code running against amo): `filter[entity_id][]` is ignored and gives every talk, the single form works; 25 `talk_id` at once are known to pass; the list has no `_links` or `_page`, `_total_items` is the size of the page; old talks have `origin: null`.

## Short links

- Two for one address are two different links. 251 in one request is 413. A contact that is not there: 400 `errors.contacts_not_found`, **a list when the missing ones stand first, else an object by their places**; nothing is made. An address that is none, or not of the web (`mailto:`, `ftp:`, `tg:`): `errors.incorrect_url`.

## Webhook subscriptions

- One per address: **the case of letters does not count, a slash at the end makes another**. A repeated POST replaces the events and keeps `sort` unless given. The answer to a POST writes `settings` as `{ "add_lead": 1 }`, the list as a list, sorted.
- `disabled` cannot be sent. `localhost` and `127.0.0.1` are refused. The events are 36 and `add_catalog_{id}`, `update_catalog_{id}`, `delete_catalog_{id}`. `limit` and `page` are ignored; an empty list is 200, not 204. Removing a missing one is 404 «Webhook not found».
- Not seen by ourselves: amo switches a silent address off (over 100 bad answers in two hours, says the reference), and a repeated POST need not switch it on again: delete, then make anew.
- An account holds 100, the next is 422 «Webhooks limit is reached». The list gives all of them at once, so nobody has to put an address, which often holds a secret, into `filter[destination]` and so into the url.

## What a webhook brings

Bodies of two technical accounts, caught whole (December 2026); one of each kind stands in `test/fixtures/hooks.json`.

- A form (`leads[add][0][id]=…`), one event a request, within a second or two; also two deals made at once are two requests. `account` has `id`, `subdomain` and `_links.self`. The longest body was 5.7 KB (a deal with 15 fields).
- **Escaped (`&amp;`, `&lt;`, `&gt;`, `&quot;`): the name of a deal, contact, company, their tags, the values of custom fields everywhere, the `text` of a task.** Not escaped: notes, the `result` and the `old_text` of a task, names of elements and of fields, the source of a request.
- **What is made through the API is not always told:** one account sent `add` of every contact, company and incoming request, the other of none (three tries, also three minutes later), nor of a deal made by `leads/complex`; of plain deals, tasks and of every change both told.
- A new responsible person is `responsible` and `update` of a deal, but `update` alone of a contact, a company and a task, each with `old_responsible_user_id`. A tie made or undone is an `update` of both cards, with `link_changed=1`, though it moves no `updated_at`.
- A deleted card has its `id` (a deal its stage and pipeline, a client its `type`); its tasks are told by `task[delete]`. A declined request is `delete` of the deal and of the contact besides `unsorted[delete]`.
- An incoming request (`unsorted[add]`) has `lead_id` and, under `data`, names and phones but no id of the contact. An accepted one names neither its source nor its form, a declined one both, inside `source_data`.
- `note_type` is a number: 4 `common`, 5 `attachment`, 10 `call_in`, 11 `call_out`, 16 `site_visit`, 18 `targeting_in`, 19 `targeting_out`, 24 `geolocation`, 25 `service_message`, 28 `message_cashier`, 29 `invoice_paid`, 32 `link_followed`, 34 `extended_service_message`, 37 `key_action_completed`, 38 `ai_result`, 101 `dropbox_attachment`, 102 `sms_in`, 103 `sms_out`. `text` is the text itself of 4 and 37, the name of the file of 5, the address of 32, JSON of all the others; that of a call has the names `UNIQ`, `DURATION`, `SRC`, `LINK`, `PHONE`.
- Dates as texts are of two clocks: `date_create` of a note is the account's time, `date_create`, `last_modified` and `complete_till` of a task are UTC. Take the seconds: `created_at`, `updated_at`, `complete_before`.
- Not seen by ourselves: hooks of talks, messages, templates and buyers, the action of a pipeline and the block of a bot; when amo comes again after a refusal.

## Notes

- **Types a key writes**: `common`, `call_in`, `call_out`, `service_message`, `extended_service_message`, `message_cashier`, `geolocation`, `sms_in`, `sms_out`, `attachment`, `dropbox_attachment`, `site_visit`, `link_followed`, `targeting_in`, `targeting_out` (`service: facebook` only), `invoice_paid`, `key_action_completed`, `ai_result`. `zoom_meeting` is known too (`conference.duration`, `recordings[].type`), but no note of it was accepted («conference fields is invalid»). Refused: `mail_message`, `amomail_message`, `lead_created`, `lead_auto_created`, `lead_status_changed`, `contact_created`, `company_created`, `task_result`, `chat_message`, `entity_merged`.
- A param a type does not take refuses the note (`FieldNotExpected`), unlike an unknown key of the note. An empty text is `NotBlank` and `TooShort` at once.
- `attachment` demands `file_uuid`, `version_uuid` (the reference calls it optional) and `file_name`, checks neither of the first two, and ties the file to the card. `key_action_completed` takes `name` and gives back `text`; `call_responsible` is never given back.
- A note asked by the address of another kind of card is 204.
- **A change replaces `params` whole** and may change the type. amo demands the card of the note and does not look at it: the answer repeats what it was told, the note stays. The author and the moment of creation stay. A missing note: 400 «Код ошибки 225».
- **Only a `common` note is pinned**: `pin` of another, or of a missing one, is 404. `with=is_pinned` tells. **Neither a pin nor its removal moves the note's `updated_at` or the card's, and no event tells of it**: who follows an account by its changes never sees a pin come or go.
- `filter[entity_id]` takes the place of the card of the path. One type amo does not know in `filter[note_type]` and it filters by none. A `to` without a `from` is ignored, `from=0` finds nothing. Of two orders amo takes the first.
- **New notes for several cards, one of which is not there: the others are written**, and the answer is 400 «Error 226» naming the places that were not (`errors`: a list when they stand first, else an object by place), with no id of the written ones. A wrong value writes none.
- A text keeps `U+0000`: a database may refuse it. The text of an ordinary note comes back trimmed.
- In events (`with=note`) the texts of ordinary notes and of task results come with entities; those of service messages, sms and places do not, nor do task texts. A task and its result read by the task itself come as written. **Of a deleted card `with=note` gives the note by its `id` alone**, the text gone, in every page size (told: 22 of 341 notes): a later reading is poorer than an earlier one. A page of 250 events has every note opened as a page of 50 has (told).
- A completed task may have a `result` without a text, `{ "text": null }`: 20 of 26,936 tasks of one month (told).
- The list of the notes of all buyers never answers with any filter (not seen by ourselves; in an account with two buyers it did, in 1.2 s). The list of a kind of cards gives every type a key writes.
- **amo stops giving some old letters** (notes of the type `amomail_message`), by their id and in the card alike, while the card lives and no event tells of it (told: about 2 % of the notes of contacts and of companies in a sample of every year, one of 12,000 of deals; those looked at were all letters, nearly all ten years old). The cause is not known.

## Tasks

- A task needs no card. A card's id without its kind is 400 «Код ошибки 235»; a kind without an id gives a task with no card. **The card is checked when a task is made, never after**: a change moves it to a card that is not there.
- A result completes a task whatever is said beside it; `is_completed: false` takes it away. Every result written anew is an event `task_result_added`, of a completed task too; the same words again are not.
- Two new tasks in one request, one for a card that is not there: neither is made, whichever stands first.
- A change keeps `created_by`, `created_at`, `updated_by` and `updated_at`; a creation all of them but `updated_at`.
- Of two orders amo takes the first: tasks of one term stay by id upwards in either direction.
- **A result for a completed task within the second of its last change: 400 «Task not modified»**, nothing written of that one. In a PATCH of several the others are written, and the missing ones are not named. A change that changes nothing is otherwise 200 and leaves `updated_at`; a kind without an id within that second can be «not modified» too.
- Seen once: a PATCH of `task_type_id`, `complete_till` and `duration` together answered 200, and `duration` stayed 0 for good while the other two were written. 36 tries in the same order did not bring it back. Whoever stands on `duration` reads the task after writing it.
- **A PATCH of several leaves the missing out of a 200** without a word; when all are missing, 400 «Error 282.». One task twice is written once, the later words over the earlier, answered with the first place.
- `filter[responsible_user_id]` of a person not in the account is ignored: everybody's tasks. A `filter[task_type]` amo does not know refuses the list («Invalid filter task type»). Unlike notes, tasks take a `to` without a `from`. `filter[entity_id]` takes 300 ids.
- Not seen by ourselves: a type the account itself lists without a name is refused in the filter too.
- **A change of the responsible person of many at once leaves a task's `updated_at`** (told: a change by hand, 279,000 events in 50 minutes: 0 of 219,658 tasks moved, though all 59,002 cards and their 694,000 notes did; one by one 141 of 141 tasks move it).
- **A person's cards handed over to another tell nothing** (told, 15 minutes): 21,300 cards and 327,000 notes had a new `updated_at` and not one event of it; 559 completed tasks changed hands with neither an event nor a new time, found only by reading 120 days of tasks anew.

## Calls

- `POST /calls` chooses the card: of a company before a contact, the newest among several; its deal when exactly one is open. The number is looked for as written and, being digits, among the digits of the stored ones, by its end too; another prefix does not match. `phone` is 5 to 64 characters, `call_status` any number (a note takes 1 to 7), an unknown key is refused.
- The same `uniq` twice is two calls. Nobody has any of the phones: 400 with `errors` (263, by `request_id`) and no calls; some: 200 with both. A contact made seconds before may not be found yet (not seen by ourselves).
- The `updated_at` of a call is the moment of its arrival, not its `created_at`, unless it is sent.
- A number with spaces finds nobody; digits after a `+` find also a number stored without one.
- `POST /api/v2/events` (the window «a call is coming») answers 202 with the card it would show (`element_type` 1 contact, 2 deal, 3 company, `null` none) and keeps nothing. A wrong `type` is told under four names at once.

## Events

- Newest first and in no other order. `limit` reaches 250, the reference says 100.
- `filter[entity]` alone takes several at once (`[]`, `[0]` or with commas). `filter[entity_id]` takes 10 ids beside exactly one `entity`; `filter[created_by]` 10 people who are in the account (0 is the robot, as which a key writes unless `created_by` names a person). `filter[created_at][to]` without `from` is refused; `from` of 0 and of -1 are honoured. `value_before` and `value_after` by `value` take no heed of the case of letters.
- **The events of a list's elements are asked for by the list and come back under another word**: `filter[entity]=catalog_{id}`, `entity_type: "catalog_element"`; which list it is stands in `_embedded.entity.catalog_id`, always. They tell of a changed name and changed fields (the price of a list has `field_type` 20), of ties made and ended; **that an element was made or removed no event tells**. Events of a removed element stay, and are found by its list while that is there. A list that is not there is 400 with `key: "entity"`, so is `catalog_element` as a filter.
- **A range that ends on second T holds only a part of it**: of a second of 160 events `[T,T]` and `[T-1,T]` gave the same 27, `[T,T+1]` and wider all 160. So `[T,T]` finds one event of second T and not another. Of a second above a page the wider ranges may leave one event out that `[T,T]` gives (told: seconds of 1043, 1164 and 1226 imported calls, `[T,T+1]` and `[T-2,T+2]` left one out for pages of 100, 200 and 250 alike; in fresh seconds `[T,T]` gives nothing or one).
- **Inside one second there is no order**: the pages of a second overlap and leave some events out, the same ones for the same page size. Of 134 events of one second pages of 10 gave 127, of 25 gave 133, of 50 and more all of them; of 14, pages of 5 and of 4 gave 13, of 6 and 8 all.
- **A second of up to 250 events is whole on one page** (told). Pages of 100 lost an event on the seam in 7 of 11 seconds of 114 to 202 events; of four seconds of 266 to 273, pages of 250 gave one event more than pages of 200 in three.
- **The event of a letter or a call is dated by the letter or the call, and amo adds it later** (told). Not there at the next five minute tick: three letters of four (`incoming_mail`, `outgoing_mail`), one call of four (`incoming_call`, `outgoing_call`), `entity_direct_message` 17 %, `lead_added` 5 %, `incoming_chat_message` 4 %, `outgoing_chat_message` 1.5 %; of every other type together 10 of 67,000 in eleven weeks, all by seconds. Of 640 letters in three weeks the median came 4 minutes late, a quarter later than 10, a tenth later than 27, 2 % later than 2 hours, one 18 days; of 103 incoming calls 8 % later than 2 hours, of 233 outgoing none later than 45 minutes. **The note tells it:** the `updated_at` of the note of a letter or a call is the moment it was added.
- Those eight types over 24 hours are 137 events, one page, 0.3 to 0.6 s; over 72 hours a page and a next one (told). `filter[type]=a,b,c` and `filter[type][n]=…` give the same, and exactly the events a reading of everything gives (256 of 256, told). Page 1 of everything over 30, 180 and 365 days: 0.3 to 0.6 s (told).
- **A `filter[type]` amo does not know is refused with its name**: 400 `{ errors: { key: 'type', value: 'x' } }`, the first unknown one alone, however many there are. The eight late types are known to both technical accounts (`GET /events/types`: 243 and 324 types).
- The `id` of an event does not tell how late it came: it is a ULID made of its `created_at`.
- **A tie between cards moves no `updated_at`** of either. It is told by `entity_linked` (`value_after`) or `entity_unlinked` (`value_before`), one event for each side. **A company deleted or restored moves the `updated_at` of its deals**, a contact does not: after its restore amo tells `entity_linked` on both sides again (its deletion tells only `contact_deleted`), after a company's nothing tells of the tie. **A tie of a list's element with a deal does move the deal's `updated_at`** (tied and untied, measured together); the deal's event names the element with `link.entity.type: false`, the element's own event (`entity_type: catalog_element`) names the deal. **An element removed, by itself or with its whole list, loses its ties, and the cards' `updated_at` stays**: only `entity_unlinked` tells, on both sides.
- Two contacts merged by amo's own page: the one taken in is `contact_deleted`, the survivor `entity_merged`, their ties move by `entity_unlinked` and `entity_linked`. **Its notes are not moved but copied** to the survivor under new ids with their old `updated_at` (its common ones told as `common_note_deleted`, the copies by no event); its tasks are made anew under new ids, see below. **The survivor takes the earliest `created_at` of the merged** (told: 14 companies, 23 contacts). **After a merge old chat events change their `linked_talk_contact_id` to the survivor** (told: 7 of 7): an event is not quite immutable.
- **Merged deals and contacts: the tasks of the one taken in are copied to the survivor under new ids.** An open one keeps its `created_at` and gets the moment of the merge as `updated_at`; **a completed one keeps both, so whoever reads tasks by `updated_at` alone never sees it**. Of each copy `task_added` tells (author 0), of a completed one with a text of its result `task_result_added` too, never `task_completed`; who completed the task is `created_by` of `task_result_added` (told, 6 of 6). `task_deleted` of the old ones and `entity_merged` name the one who merged.
- **The events of a deleted deal are erased with it**, by their ids too: 79 events of 30 deals that a copy still holds (told).
- **A time of the writer's own**: a deal ignores `updated_at` written to it (amo sets its clock, though a `PATCH` answers with what was sent); a contact keeps the one it is created with, a note the one it is created or changed with, a task the one it is changed with. A `created_at` in the past is kept, and the `…_added` event is dated by it: such a thing lands behind every reading by time.
- `custom_field_{id}_value_changed` goes alone, `custom_field_value_changed` finds the changes of every field. `value_before` and `value_after` each go with their types; a list in brackets answers 500 for `responsible_user_id`, filters nothing for `custom_field_values`: one string with commas works.

## Lists and their elements

- Elements come newest first, 50 a page unless `limit` says otherwise; every `order` and every filter but `id` and `name` is ignored (`filter[updated_at]` too), `query` of one or two characters finds nothing.
- Numbers and prices are read back as strings. A name is cut at 255 characters; a name of emoji alone is no name. 251 elements in one `POST` are refused whole.
- A `PATCH` of several with a missing id answers 400 and writes the others; a wrong value writes nothing.
- A list that is not there: `GET` of its elements 400 «Error 288.», `POST` 400 «Error 298.», not 404.
- Read by `GET`, the times of a list are behind by the UTC offset of the account; in the answer to a write they are not.
- One list of invoices to an account («You can't add invoices catalogs anymore»); a list of products is made by `POST /api/v2/products_settings` `{ "enabled": true }` (not `enable`), `POST /catalogs` refuses one with 402. Right after it a `GET` may still answer the old state.
- `links` of a card come all at once: 60 ties, no `next` and no pages, whatever `limit` and `page` say. A link without `quantity` has 1, and a link sent again without it goes back to 1. For buyers, as for deals, a link with a tie that cannot be made writes the others and answers 400; to `unlink` what is not there is 204.
- An invoice's sum (`BILL_PRICE`) is the caller's: it does not follow the lines. A line's VAT is `vat_rate_value` (percent), added into `total_sum` when the invoice has «VAT on top»; `vat_rate_id` is kept and counts nothing; `bonus_points_per_purchase` is kept. A line written back as read is refused for `total_sum`, `is_discount_recalculated`, `is_total_sum_recalculated` and an empty `unit_type` or `description`.
- `chained_list` values are `{ catalog_id, catalog_element_id }` with no `value`, both ways; an element that is not there is taken. A chain of two lists needs the second to have a `linked_entity` field searching the first.
- With `supplier_field_values` a supplier carries its name and requisites, without it `entity_id` alone.
- An invoice without `BILL_STATUS` is refused («Error 285.»). An item without price or quantity is taken as nought; a percentage that does not divide is turned into a sum, told in `_embedded.warning.message`.
- A key of an amoCRM account is refused by Kommo's AI host (403).
- A deal's elements with their products take the same two requests, about 0.6 s, either way: the card `with=catalog_elements` or its `links`, then the elements by ids. The ties alone are quicker by `links` (about 0.25 s against 0.35 s).
- 160 ids asked with `limit=250` all come in one page.

## Buyers

- Switching buyers on makes the lists of products, invoices and own legal people, and switches products on; switching off leaves them.
- While they are off: lists and cards of buyers 400 «Error 426.», segments and bonus points 422 «Customers disabled», transactions 404 «Transactions not found» (400 «Error 298.» on write), a `PATCH` 400 as of a missing buyer; statuses, subscribers, notes and tags are 204, and a `POST` of a status is even taken.
- The list obeys `id`, `name`, `query`, `status_id`, `created_at`, `created_by` (not 0), `next_date`, `next_price` and custom fields (no paid package needed), and ignores the responsible, `updated_by`, `updated_at`, `closest_task_at` and every order. Told of an account with the paid filter, in the mode `segments`: there it obeys `updated_at`, to the second. The library asks by it and sorts out what comes all the same.
- In the mode `periodicity` `next_date` is needed and the status goes by the dates, whatever `status_id` says; a `PATCH` sets it. Contacts and a company named at creation are dropped in silence: they are linked after. An empty `_embedded.segments` is ignored.
- Purchases: `accrue_bonus` is a query parameter, in the body it is refused. `DELETE` of a purchase takes it away whichever buyer the address names. Nothing found is 404, not 204. Only `filter[id]` works.
- Bonus points with both `earn` and `redeem`: `earn` alone is done. They are read back as the field `POINTS`. To redeem more than there is: 400 «Not enough bonus points to be debited».
- A status of amo's own and one that is gone are refused alike (`NotSupportedChoice` at `id`). The place (`sort`) of a status is amo's to choose: it moves the others and need not be what was asked.
- A purchase in the mode `periodicity` moves the buyer to the status of those who have bought lately.
- While buyers are off a `POST` of a buyer is taken (200, without `status_id`) and the buyer is there when they are on again; so is a status. The library refuses both.
- A contact that was tied to a buyer since removed is deleted by `multiple/delete` with a 500 while buyers are off. `remove` reads what is left before it believes a 500.
- One segment read while buyers are off is 404 «Segment not found», the list 422. A new segment may buy at the price of the list of products. In the mode of segments `next_date: null` is taken and changes nothing.

## Fields and groups

- Of one field amo answers 404 «Custom field not found», of a change or a removal too; in a change of several a missing id refuses the whole request (`NotSupportedChoice` at `id`, the place in `request_id`), nothing is written.
- **The list of options is replaced whole**: one left out is gone, with its value in every card; one sent without `id` gets a new one, even with the text of an old one.
- A removed field takes its values off every card. `code` and `type` cannot be changed, `group_id` cannot be taken off.
- `required_statuses`: one pipeline per closed stage (142, 143); a closed stage that leaves the list takes the others with it. `hidden_statuses` are dropped by a creation, and only a change of one field answers truly of them; of a closed stage amo keeps the main pipeline, whichever is named.
- A field of a list keeps neither `group_id` nor `required_statuses`: 200 and no word. A field without options, a callback or a reminder passes over what it is given; `search_in` of a linked field cannot be changed (`NotEqual`).
- A batch answers the `group_id` a field had before it.
- 200 fields to a card entity: the whole batch is refused (`TooMany`, «Limits overflow»).
- **New options are written one by one** (about 13 ms each; kept ones cost nothing) and the gateway gives up after 20 s: a creation of 3000 answered 504 and left a field with 1634 of them.
- A change of a group reaches the `group_id` of its fields only when a field is written; so does the removal of a group. A group's place beyond the next one becomes the next one.
- A birthday is one to an entity. `monetary` without the tariff's «super fields» is a 500. A reminder, a currency or stages a field cannot have are answered 200 and not kept.
- Fields of buyers where buyers are off: 422 «Customers disabled». Lists have no groups.

## Pipelines and stages

- An account holds **49** pipelines, though `/ajax/v4/help/limits` says 50: 422 «Pipeline limit reached». A 500 on creation has left an empty pipeline behind (not seen by ourselves).
- One that holds deals is not removed (422), a missing one answers 400 `NotSupportedChoice` at `id`. The main one cannot be unset, only replaced; `/pipelines` ignores `page` and `limit`.
- A change of a pipeline is answered without the stage of incoming requests.
- **A change of a stage is a change of all of it**: what is not named is lost (the name empties, the colour becomes `#fffeb2`). The incoming and the closed stages cannot be changed; a closed one gets its own name only by the creation of the pipeline.
- **A removed stage moves its deals to the first ordinary stage without a word**, wherever it stood. Removing the main pipeline makes another the main one; one whose deals are all in the bin is removed.
- Stage sorts are 1 to 10000, a name is kept up to the first emoji. amo takes 21 colours; its own stages carry others, which no write takes back.
- Descriptions (`with=descriptions`): one for each of `newbie`, `candidate`, `master`, up to 1000 characters; an empty text removes one. Their `created_at` is text, `2026-12-31 18:00:00`.
- Reasons of loss can be made, changed and removed though the reference has no writes. **A new reason renumbers the `sort` of all the others.**

## People and roles

- `GET /users` with roles or groups is megabytes: 50 a page, bigger pages hang on large accounts. No filters, no order.
- Only an administrator's key reads people and roles: 403 «Admin access only» (not seen by ourselves). `/users/0` is 404.
- `GET /roles?with=users` gives whoever has the role with his name and mail, `{ id, name, email, lang, _links }` (told); the reference shows ids. `roles.all` gives ids.
- More people than the plan allows: 400 «User limit (100) exceeded», none is made (not seen by ourselves).
- A change of a role replaces the rights of each entity named, the rest stays. A role made with few rights is answered with all of them.
- The list of people carries the `lang` of each, as one person does.
- `GET /api/v4/currencies` is in no reference: every currency as `{ code }`.
- One unknown value of `with` refuses the whole question about the account: 400 «Invalid with».

## Widgets

- A key that belongs to no widget lists all of them, installs and removes. Installing again replaces the settings; a key of `settings_template` marked required cannot be left out, an unknown one is refused.
- Removing a widget that is not installed is 204, a widget that is not there 404.

## Deleting and writing by amo's page

- Its answers to a deletion lie: «success» about what was never there, «fail» when all but one are gone, the same words for no right and gone already (companies are called contacts in them); a repeated deletion of a note is 200 `no note`, of a task 400 `fail`. An address for contacts deletes a company with that id too.
- A list of several catalogs in `catalogs/set` is a 500 with a page of HTML, one id works.
- A move or a new responsible person by `ajax/leads/multiple` says «success» to a stage or a person that does not exist.

## The quick way

Where amo has two ways to one thing. Measured in December 2026 on technical accounts: the median of three runs at 5 requests a second, with 60 deals, 40 contacts, 10 companies, 250 tasks and 500 notes. The rows about 250 cards, jobs, the order of notes, list elements and `links/set` carry the numbers of their own sections.

| Two ways                                                                                                                                | Measured                                                                                                                                                          | Which to take                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Filter by a custom field: the official filter (a paid package) or amo's page list naming the cards, then the official list reading them | the page way 3 requests, 0.89 s; the same 20 cards by id 1 request, 0.29 s. The paid filter is not bought on our accounts                                         | `pages({ fields })` takes the official one where the account has the package, else the page                |
| What changed since a moment: the old `/api/v2` lists (`If-Modified-Since`) or API v4 (`filter[updated_at]`; it ignores the header)      | 60 deals 0.34 s and 0.32 s; 50 contacts 0.35 s and 0.36 s; 250 tasks 0.25 s (1 request) and 0.37 s (2); 500 notes 0.47 s (2) and 0.64 s (3)                       | `pages({ updated })` and `/walk`; `private.old` when many notes or tasks matter more than the other shapes |
| The account in one answer (`private.account()`) or by its parts (account, three lists of fields, pipelines, users)                      | 1 request, 0.23 s; 6 requests, 1.2 s                                                                                                                              | `directory`, which remembers; `private.account()` for the whole picture at once                            |
| Many cards at once: a background job or the official `PATCH`                                                                            | a job is accepted in 0.2 to 0.4 s and done in 1 to 4 s for 50, 3 to 20 s for 250; the `PATCH` answers in 0.8 to 4 s and 3 to 16 s                                 | `updateMany` up to 250, `private.jobs` for tags, filters and more                                          |
| 250 cards in one request or 50                                                                                                          | 250 deals 8 s to create and 4 s to change, 50 deals 2 s and 1 s; the gateway gives up after 20 s                                                                  | 50 a request                                                                                               |
| Links of many cards: `linksOf` or `links` card by card                                                                                  | 50 cards in 1 request, 0.20 s; one card 0.19 s, so 50 of them are 10 s of your share                                                                              | `linksOf`                                                                                                  |
| `with` or another request                                                                                                               | a deal with contacts and elements 1 request, 0.23 s, the deal and then its links 2, 0.45 s; a page of 60 with contacts 0.33 s, the page and then `linksOf` 0.55 s | `with`                                                                                                     |
| Cards by their ids: at once or one by one                                                                                               | 50 cards 1 request, 0.35 s; one card 0.25 s                                                                                                                       | `byIds`                                                                                                    |
| Notes of many cards: the common list or card by card                                                                                    | 10 cards: 1 request, 0.20 s; 10 requests, 1.9 s                                                                                                                   | `notes(kind).pages({ entity_id })`                                                                         |
| Search: amo's header or `query` in three lists                                                                                          | 1 request, 0.30 s (counts and the first five of each); 3 requests at once, 0.37 s                                                                                 | `private.search` for a glance, `pages({ query })` for the cards                                            |
| People: `private.people()` or `users`                                                                                                   | 0.17 s and 0.20 s with 3 people; with many the official list is megabytes, 50 a page                                                                              | `directory.people()`; `private.people()` for phones, departments and pictures at once                      |
| How much stands in the stages: `private.sums` or reading the deals                                                                      | 0.26 s and 0.46 s for 60 deals, and the reading grows with their number                                                                                           | `private.sums`                                                                                             |
| A day's tasks with the names of their cards: the page's calendar or `tasks.pages` and `byIds`                                           | 2 requests, 0.59 s; 3 requests, 0.78 s                                                                                                                            | `private.tasks.calendar` (up to 1000 tasks a day)                                                          |
| Accepting incoming requests: one by one or a batch by their deals                                                                       | 5 requests, 2.3 s; 1 request, 1.0 s                                                                                                                               | `private.unsorted.accept` for many, `unsorted.accept` for one                                              |
| A deal with its contact and company: `POST /leads/complex` or three writes                                                              | 1 request, 0.61 s; 3 requests, 1.1 s                                                                                                                              | `createComplex`: all or nothing                                                                            |
| An incoming request from a form: `POST /leads/unsorted/forms` or `/leads/complex` with `metadata`                                       | 0.55 s and 0.49 s, one request each                                                                                                                               | `unsorted.addForm`: a repeat finds what had arrived                                                        |
| A bot run: `/api/v4/bots/{id}/run` or `/api/v2/salesbot/run`                                                                            | not a matter of speed: they differ in what they tell (Bots, above)                                                                                                | `bots.run`; `bots.runOld` where its flag is wanted                                                         |
| Files of Drive: one list by `filter[uuid]` or file by file                                                                              | 10 files: 1 request, 0.07 s; 10 requests, 0.31 s                                                                                                                  | `byUuids`                                                                                                  |
| Order of a walk over notes: by `id` or by `updated_at`                                                                                  | a page of 250: 0.2 s and 0.8 s                                                                                                                                    | by `id`, as `/walk` does                                                                                   |
| Elements of a deal's lists with their products: the card `with=catalog_elements` or its links                                           | 0.6 s either way; the ties alone 0.25 s by `links`, 0.35 s by the card                                                                                            | either                                                                                                     |
| Quantities of linked elements: `link` or `ajax/v1/links/set/`                                                                           | 0.23 s each                                                                                                                                                       | `link`                                                                                                     |

## Not seen by ourselves

- A buyer with no date of the next purchase may come with `next_date` before the year one (`-62169990616`); the library reads it as `null`.
- An upload session older than 24 hours answers 404 (the reference).
- Drive now and then answers 500 `ErrInternalServer` to a list, never twice in a row (autumn 2026).
- 402 on an account that has paid, for minutes, mostly at night (summer and autumn 2026).
- 400 «Возникла системная ошибка. Пожалуйста, повторите попытку.»: a passing fault under the code of a wrong request (spring 2026).
- 504 after 20 s to a creation of 250 deals, all of which exist (December 2026).
- Followers of a deal (`GET /leads/{id}/subscriptions`) with anything in them: a deal without any is 204, a deal that is not there 404 «Entity not found». The paid filter itself, measured only by reading another account.
- 403 to everything: the account is closed for too many requests. An account over its plan: 400 «Not enough rights» to a PATCH of a deal, 400 «Payment Required» to a new one, 400 «Код ошибки 205» to a new contact (December 2026). A PATCH of several names each refused deal: 400 `{ errors: { id: "Not enough rights" } }`.
- 429 comes without `Retry-After` and no answer counts the requests left; going on past it closes the account (403) for a while.
- An account that is not paid for: 402 to writes at once, to reads after 30 days.
- A single request now and then gets no byte for 15 to 60 s (or a 504 after 20 s) while the same asked again is answered in a second.
- In a partial outage the lists of notes, files, people, pipelines, catalogs, incoming requests and tags time out while deals, contacts and events are answered.
- 500 as JSON («Internal Server Error», `type` httpstatus.es) and 500 to 504 as a page of HTML, for minutes at a time.
- A 200 with an empty body or the JSON `null`; a 400 without words. Both have come from a loaded account.
- A wide range of time of a busy account never answers (30 s and more) or is 504, while half of it answers in under a second.
- **Where a bulk change lies, a page by `id` hangs and by `updated_at` does not** (told: one hour of 396,000 notes, page 1 by `id` 504 after 40 s, by `updated_at` 0.26 s; page 400 6.1 s against 2.2, page 1000 5.7 against 3.3, page 1500 6.9 against 3.2). Page 1 of 30, 180 and 365 days by `id`: 15.6, 16.1 and 10.4 s. In ordinary windows (10 minutes, 1, 7, 21 days) both orders cost the same: notes 0.2 to 0.3 s, tasks 0.2 to 0.45, contacts and companies 0.2 to 0.6, deals 0.7 to 2.5.
- **Depth costs time, not requests.** In an account of 16,000 notes page 64 ordered by `id` takes the same 0.3 s as page 1. In the large one (told), by `id`:

  | List without a filter | Pages         |          Seconds |
  | --------------------- | ------------- | ---------------: |
  | Deals                 | 1, 125, 250   |    1.5, 1.4, 1.9 |
  | Tasks                 | 1, 1000, 1900 | 0.35, 12.2, 12.7 |
  | Notes of deals        | 1, 1000, 4000 |    3.3, 4.6, 8.4 |

- A page of 250 heavy cards now and then fails where 150 or 50 pass.
- A page in the middle of a list may be short (249 of 250) and without `_links.next`: only 204 ends a list. Not one in 646 pages of cards of the large account (told).
- A 404 of `GET /account` often passes by itself (also «File not found.» from amo's backend). `GET /oauth2/account/subdomain` answers 200 even for a removed integration: it only reads the key.
- A request from an address outside the account's IP white list: 401 to everything, the exchange of keys too («Некорректные учетные данные»).
- A task type of another integration: 403 «Client UUID mismatch».
- amo's page may hand a widget a `disposable_token` from its cache that has expired already: ask anew past the cache.
- A new message to the chats host is now and then answered 404 and taken later; 402 `PAYMENT_ERROR` blocks incoming messages; 403 «sender blocked by receiver»; a disconnect is a `DELETE` (a `POST` is an empty 404), of an account that is not connected a JSON 404 `ORIGIN_ACCOUNT_NOT_FOUND`, signed for another method 403 `ORIGIN_INVALID_SIGNATURE`. amo fetches the `media` of a message after it has taken it.
- **A `new_message` repeated under its `msgid`** in the same `conversation_id` is 200 with amo's id of the first one, and there is no second; another text in it is dropped without a word. In another conversation it is a new message. The body is judged before that: without a `type`, or with an unknown one, 400 «invalid message type» (`error_sub_code` 202), without a `sender` 400 «field sender is required». So it is 78 minutes later too, with the former `msec_timestamp` or another. A `msgid` that is a number is 400 «Request has invalid fields, please check documentation».
- The chats take **an empty text** (an empty message in the chat) and an unknown `source.external_id` (without a word of it). A message with `msec_timestamp` three hours back stands in `history` by that time. All of this measured by a program with a channel, on `silent` messages, December 2026.
- The signature of a chat hook (`X-Signature`): told by a program with a living channel, four hooks of four did not match over the raw body; since it takes the body without the blanks at its ends as well, three of three match (December 2026). `readHook` takes both.
- A chat history that passes over `offset` repeats one page for ever, an empty chat is 204. A thread of mail asked without parameters gives 10 letters; a closed mailbox is 403, a removed thread 404 or 410. A page of messages that is not full is the last one (told, tens of thousands of chats).
- A letter may stand in a thread without a note on any card (told: in 1 of 40 threads read whole): whoever finds letters by notes never hears of it.
- A form or a call of a known client that reaches amo by its own telephony or forms may go straight to «taken from incoming» (`created_by` 0), never shown among the requests.
- amo dates the event of a letter by the letter and adds it later: it lands behind every window already read (see Events).
- An event of a changed responsible person with empty `value_before` and `value_after` (once in years); now and then a move between stages leaves no event.
- An empty map of the page addresses comes as `[]` or `{}`, a map with consecutive keys as a list.
- People of the first department come with the group 0 or none.
- `get_managers_with_group` is now and then 403 to a key: read `/users` instead.
- Texts of old accounts hold `U+0000` and halves of surrogate pairs.
- The calendar of the page asked for several days answers with part of the tasks.
