import { createFiles, type DriveFile, fileValue } from '../../src/files/index.ts'
import type { Amo } from '../../src/index.ts'
import { first, type Json, refusal, type Reply, type Section, type Side, type Tell } from './side.ts'

/* AMO DRIVE and the files of cards. Every file made here carries the mark of the run in its name, and by it all are found
   and taken away again. */

const MARK = `LIB files ${Date.now()}`
const FIELD = 'LIB file'
const NOBODY = '00000000-0000-4000-8000-000000000000'
const UUIDS = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/giu
/* A square of 500 by 500: amo makes a preview of it. */
const PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAfQAAAH0CAIAAABEtEjdAAAACXBIWXMAAA7EAAAOxAGVKw4bAAAG5klEQVR4nO3BMQEAAADCoPVPbQhfoAAAAOAzCnsAAR6Ut6sAAAAASUVORK5CYII=',
    'base64',
  ),
)

/** What differs between the sides and says nothing: hosts, uuids that have no name, links, trace ids. */
function plain(value: unknown, names: Map<string, string>): unknown {
  if (Array.isArray(value)) return value.map((item) => plain(item, names))
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== '_links' && key !== 'trace_id')
        .map(([key, item]) => [key, plain(item, names)]),
    )
  }
  if (typeof value !== 'string') return value
  return value.replaceAll(/^https?:\/\/[^/]+/gu, '<host>').replaceAll(UUIDS, (uuid) => names.get(uuid) ?? '<uuid>')
}

/** A request without a key: a part of an upload, a link of a file. */
async function bare(method: string, url: string, body?: Uint8Array<ArrayBuffer> | string): Promise<Reply> {
  await Bun.sleep(200)
  const response = await fetch(url, {
    method,
    redirect: 'manual',
    ...(body !== undefined && { body, headers: { 'content-type': 'application/octet-stream' } }),
  })
  const text = await response.text()
  let parsed: unknown = text
  try {
    parsed = JSON.parse(text)
  } catch {
    /* Bytes of a file. */
  }
  return { status: response.status, type: response.headers.get('content-type')?.split(';')[0], body: parsed }
}

/* amo does some of what it has answered a moment later: a tie and an untie (202), what a deletion takes off the links, the
   index of the search. A question that depends on such a write is asked again until it shows what the write makes, for so
   long at most: what differs then is a difference. */
const SETTLES_MS = 20_000

async function until<T>(what: string, read: () => Promise<T>, isThere: (value: T) => boolean): Promise<T> {
  const end = Date.now() + SETTLES_MS
  for (;;) {
    const value = await read()
    if (isThere(value)) return value
    if (Date.now() >= end) {
      console.error(`files: ${what}: waited ${SETTLES_MS / 1000} s in vain`)
      return value
    }
    await Bun.sleep(500)
  }
}

const driveOf = async (side: Side): Promise<string> =>
  (await side.ask('GET', '/api/v4/account?with=drive_url')).body.drive_url

/** The conversation about Drive and cards. */
async function talk(side: Side, tell: Tell): Promise<void> {
  const { ask, name } = side
  const account = (await ask('GET', '/api/v4/account?with=drive_url')).body
  name('<account>', account.id)
  name('<me>', account.current_user_id)
  const base: string = account.drive_url
  const files = `${base}/v1.0/files`
  const uuids = new Map<string, string>()
  const told = (what: string, { status, type, body }: Reply, keep?: (body: Reply['body']) => unknown) =>
    tell(what, { status, type: status === 204 ? '' : type, body: plain(keep ? keep(body) : body, uuids) })
  const say = async (
    what: string,
    method: string,
    path: string,
    body?: unknown,
    keep?: (body: Reply['body']) => unknown,
  ) => {
    const reply = await ask(method, path, body)
    told(what, reply, keep)
    return reply
  }
  const awaited = async (
    what: string,
    path: string,
    isThere: (body: Reply['body']) => boolean,
    keep?: (body: Reply['body']) => unknown,
  ) => {
    const reply = await until(
      what,
      () => ask('GET', path),
      ({ body }) => isThere(body),
    )
    told(what, reply, keep)
    return reply
  }
  const names = (body: Reply['body']) =>
    (body?._embedded?.files ?? []).map((file: Json) => `${file.name}.${file.metadata.extension}`).toSorted()
  const model = (body: Reply['body']) => {
    if (typeof body !== 'object') return body
    const { id: _, created_at: _created, updated_at: _updated, previews, session_id: _session, ...rest } = body
    return { ...rest, previews: previews?.map(({ width, height }: Json) => [width, height]) ?? previews }
  }

  /* Sessions. */
  const session = async (what: string | null, body: unknown) => {
    const reply = await ask('POST', `${base}/v1.0/sessions`, body)
    if (what !== null) {
      told(what, reply, (answer) =>
        reply.status === 200
          ? { keys: Object.keys(answer), max: [answer.max_file_size, answer.max_part_size] }
          : answer,
      )
    }
    return reply.body
  }
  await session('a session without a name and a size', {})
  await session('a size in a string', { file_name: `${MARK}.txt`, file_size: '3' })
  await session('a size below nought', { file_name: `${MARK}.txt`, file_size: -1 })
  await session('too big a file', { file_name: `${MARK}.txt`, file_size: 314_572_801 })
  await session('a version of no file', { file_name: `${MARK}.txt`, file_size: 3, file_uuid: NOBODY })
  await session('a list instead of a session', [{ file_name: `${MARK}.txt`, file_size: 3 }])
  await session('an unknown key of a session', { file_name: `${MARK}.txt`, file_size: 3, nonsense: 1 })

  /* Parts. */
  const part = async (what: string | null, url: string, bytes: string | Uint8Array<ArrayBuffer>) => {
    const reply = await bare('POST', url, bytes)
    if (what !== null) {
      told(what, reply, (body) =>
        reply.status === 202 ? Object.keys(body) : reply.status === 200 ? model(body) : body,
      )
    }
    return reply.body
  }
  /** A whole file in one part, its uuid named. */
  const upload = async (as: string, extension: string, text: string | Uint8Array<ArrayBuffer>, more: Json = {}) => {
    const opened = await session(null, {
      file_name: `${MARK} ${as}.${extension}`,
      file_size: text.length,
      content_type: 'text/plain',
      ...more,
    })
    const file = await part(null, opened.upload_url, text)
    uuids.set(file.uuid, `<file ${as}>`)
    uuids.set(file.version_uuid, `<version of ${as}>`)
    return file
  }
  const two = await session(null, { file_name: `${MARK} a.txt`, file_size: 8, content_type: 'text/plain' })
  await part('an empty part', two.upload_url, '')
  const next = (await part('the first part', two.upload_url, 'aaaa')).next_url
  await part('more bytes than told', next, 'bbbbb')
  const a = await part(null, next, 'bbbb')
  uuids.set(a.uuid, '<file a>')
  uuids.set(a.version_uuid, '<version of a>')
  told('the last part', { status: 200, type: 'application/json', body: a }, model)
  await part('a part after the last', next, 'cccc')
  await part('the last part again', next, 'bbbb')
  told('what the file holds after it', await bare('GET', a._links.download.href))
  const big = await session(null, { file_name: `${MARK} big.bin`, file_size: 600_000 })
  await part('a part above the limit', big.upload_url, new Uint8Array(524_289))
  await part('a token nobody has given', `${base}/upload/nonsense`, 'x')
  const twice = await session(null, { file_name: `${MARK} twice.txt`, file_size: 8, content_type: 'text/plain' })
  await part(null, twice.upload_url, 'aaaa')
  const doubled = await part('the same part again', twice.upload_url, 'aaaa')
  uuids.set(doubled.uuid, '<file twice>')
  uuids.set(doubled.version_uuid, '<version of twice>')
  told('what the file then holds', await bare('GET', doubled._links.download.href))
  const b = await upload('b', 'md', 'b')

  /* One file and its link. */
  await say('a file', 'GET', `${files}/${a.uuid}`, undefined, model)
  await say('no file', 'GET', `${files}/${NOBODY}`)
  await say('not a uuid', 'GET', `${files}/nonsense`)
  told('a fresh link', await bare('GET', a._links.download.href))
  told('a link of no file', await bare('GET', a._links.download.href.replace(a.uuid, NOBODY)))

  /* Lists. */
  const list = async (what: string, query: string, holds?: number) =>
    holds === undefined
      ? say(what, 'GET', `${files}?${query}`, undefined, names)
      : awaited(what, `${files}?${query}`, (body) => names(body).length === holds, names)
  /* Drive takes capitals, and `date` takes both of its ends. */
  const upper = a.uuid.toUpperCase()
  await say('a file in capitals', 'GET', `${files}/${upper}`, undefined, (body) => body.uuid === a.uuid)
  await list('by a uuid in capitals', `filter[uuid]=${upper}`)
  // The second the file is kept with: the answer to the upload may name the one before it.
  const stored: number = (await ask('GET', `${files}/${a.uuid}`)).body.created_at
  const dated = `filter[uuid]=${a.uuid}&filter[date]`
  await list('from its very second to it', `${dated}[from]=${stored}&filter[date][to]=${stored}`)
  await list('from a second later', `${dated}[from]=${stored + 1}`)
  await list('up to a second earlier', `${dated}[to]=${stored - 1}`)
  const marked = `filter[term]=${encodeURIComponent(MARK)}`
  await list('by the mark', marked, 3)
  await list('by two uuids', `filter[uuid]=${a.uuid},${b.uuid}`)
  await list('by no uuid of a file', `filter[uuid]=${NOBODY}`)
  await say('by nonsense for a uuid', 'GET', `${files}?filter[uuid]=nonsense`)
  await say('uuids in brackets', 'GET', `${files}?filter[uuid][]=${a.uuid}&limit=250`, undefined, (body) =>
    names(body).includes(`${MARK} b.md`),
  )
  await say('an unknown filter', 'GET', `${files}?filter[nonsense]=1&limit=250`, undefined, (body) =>
    names(body).includes(`${MARK} b.md`),
  )
  await list('by the whole name', `filter[name]=${encodeURIComponent(`${MARK} b.md`)}`)
  await list('by the name without extension', `filter[name]=${encodeURIComponent(`${MARK} b`)}`)
  await list('by extension', `${marked}&filter[extensions][]=MD`)
  await list('by extension without brackets', `${marked}&filter[extensions]=md`)
  await list('by size', `${marked}&filter[size][from]=8&filter[size][to]=8`)
  await list('by size up to nought', `${marked}&filter[size][to]=0`)
  await list('by size in thousands', `${marked}&filter[size][unit]=1000&filter[size][from]=1`)
  await list('by day', `${marked}&filter[date][date_preset]=day`)
  await list('of yesterday', `${marked}&filter[date][date_preset]=yesterday`)
  await list('by an unknown preset', `${marked}&filter[date][date_preset]=nonsense`)
  await list('created later', `${marked}&filter[date][type]=created_at&filter[date][from]=2000000000`)
  await say('by an unknown kind of date', 'GET', `${files}?filter[date][type]=nonsense&filter[date][from]=1`)
  await list('of a client', `${marked}&filter[created_by][]=-1`)
  await list('of me', `${marked}&filter[created_by][]=${account.current_user_id}`)
  await list('of a source', `${marked}&filter[source_id]=1`)
  await say('a page of one', 'GET', `${files}?${marked}&limit=1`, undefined, (body) => [body._count, Object.keys(body)])
  await say('a page past the end', 'GET', `${files}?${marked}&page=50`)
  const both = `filter[uuid]=${a.uuid},${b.uuid}`
  await say('a count', 'GET', `${files}/count?${both}`, undefined, (body) => body.count)
  await say('the room they take', 'GET', `${files}/stats?${both}`, undefined, (body) => [body.limit, body.used])

  /* Changes. */
  const patch = async (what: string, uuid: string, body: unknown) =>
    say(what, 'PATCH', `${files}/${uuid}`, body, (answer) =>
      answer?.uuid === undefined ? answer : [answer.name, answer.metadata.extension, answer.size],
    )
  await patch('renamed', b.uuid, { name: `${MARK} c` })
  await patch('renamed with an extension', b.uuid, { name: `${MARK} c.md` })
  await patch('renamed back', b.uuid, { name: `${MARK} b` })
  await patch('an empty name', b.uuid, { name: '' })
  await patch('too long a name', b.uuid, { name: 'x'.repeat(257) })
  await patch('a number for a name', b.uuid, { name: 5 })
  await patch('a change of nothing', b.uuid, {})
  await patch('a change of an unknown key', b.uuid, { nonsense: 1 })
  await patch('a change of no file', NOBODY, { name: `${MARK} x` })
  await patch('both changes at once', a.uuid, { name: `${MARK} x`, version_uuid: a.version_uuid })
  await patch('an unknown version', a.uuid, { version_uuid: NOBODY })
  await patch('a version of another file', a.uuid, { version_uuid: b.version_uuid })
  const newer = await upload('a2', 'csv', 'cc', { file_uuid: a.uuid })
  uuids.set(newer.uuid, '<file a>')
  await say('after a new version', 'GET', `${files}/${a.uuid}`, undefined, model)
  await say('its versions', 'GET', `${files}/${a.uuid}/versions`, undefined, (body) => ({
    count: body._count,
    versions: body._embedded.versions.map(({ name: called, is_main, size }: Json) => [called, is_main, size]),
  }))
  await say('versions of no file', 'GET', `${files}/${NOBODY}/versions`)
  await patch('the older version again', a.uuid, { version_uuid: a.version_uuid })
  const pictured = await upload('pic', 'png', PNG, { content_type: 'image/png', with_preview: true })
  await say('a picture with a preview', 'GET', `${files}/${pictured.uuid}`, undefined, (body) => model(body).previews)

  /* The files of cards. */
  const lead = name('<lead>', first(await ask('POST', '/api/v4/leads', [{ name: MARK }]), 'leads')?.id)
  const contact = name('<contact>', first(await ask('POST', '/api/v4/contacts', [{ name: MARK }]), 'contacts')?.id)
  const tied = `/api/v4/leads/${lead}/files`
  let lowest = 0
  const card = async (what: string, holds: number, path = tied) => {
    const reply = await awaited(
      what,
      path,
      (body) => (body?._embedded?.files.length ?? 0) === holds,
      (body) =>
        body === ''
          ? body
          : {
              next: body._links.next !== undefined,
              files: body._embedded.files.map(({ file_uuid }: Json) => file_uuid),
            },
    )
    lowest = reply.body?._embedded?.files.at(-1)?.id ?? lowest
  }
  await card('a card without files', 0)
  await say('tied', 'PUT', tied, [{ file_uuid: a.uuid }, { file_uuid: b.uuid }])
  await card('then', 2)
  await card('a page of ties', 1, `${tied}?limit=1`)
  await card('the ties before the last', 2, `${tied}?before_id=${lowest + 1}`)
  await say('tied again', 'PUT', tied, [{ file_uuid: a.uuid }])
  await say('no file tied', 'PUT', tied, [{ file_uuid: NOBODY }])
  await card('after those', 2)
  await say('one uuid twice', 'PUT', tied, [{ file_uuid: b.uuid }, { file_uuid: b.uuid }])
  await say('not a uuid tied', 'PUT', tied, [{ file_uuid: 'nonsense' }])
  await say('nothing tied', 'PUT', tied, [])
  await say('an object tied', 'PUT', tied, { file_uuid: a.uuid })
  await say('tied without a uuid', 'PUT', tied, [{}])
  await say('a deal that is not', 'PUT', '/api/v4/leads/1/files', [{ file_uuid: a.uuid }])
  await say('files of a deal that is not', 'GET', '/api/v4/leads/1/files')
  await say('files of a buyer that is not', 'GET', '/api/v4/customers/1/files')
  await say('tied to a contact', 'PUT', `/api/v4/contacts/${contact}/files`, [{ file_uuid: a.uuid }])
  const cardsOf = (body: Reply['body']) =>
    body.entities
      .map(({ id, entity_type, name: called, ...rest }: Json) => ({
        id,
        entity_type,
        called,
        keys: Object.keys(rest).toSorted(),
      }))
      .toSorted((one: Json, other: Json) => one.entity_type.localeCompare(other.entity_type))
  const hangs = (on: number) => (body: Reply['body']) => body?.entities?.length === on
  await awaited('where a file hangs', `/api/v4/files/${a.uuid}/links`, hangs(2), cardsOf)
  await say('where no file hangs', 'GET', `/api/v4/files/${NOBODY}/links`)
  await awaited(
    'where many hang',
    `/api/v4/files/links?uuid[]=${a.uuid}&uuid[]=${b.uuid}&uuid[]=${NOBODY}`,
    (body) => body?._total_items === 2,
    (body) => [body._total_items, body._embedded.files.map(({ file_uuid }: Json) => uuids.get(file_uuid)).toSorted()],
  )
  await say('where many hang, in commas', 'GET', `/api/v4/files/links?uuid=${a.uuid},${b.uuid}`)
  await say('the links of nobody', 'GET', '/api/v4/files/links')
  const many = Array.from({ length: 201 }, () => `uuid[]=${NOBODY}`).join('&')
  await say('the links of too many', 'GET', `/api/v4/files/links?${many}`)
  await say('untied', 'DELETE', tied, [{ file_uuid: b.uuid }])
  await say('untied again', 'DELETE', tied, [{ file_uuid: b.uuid }])
  await say('not a uuid untied', 'DELETE', tied, [{ file_uuid: 'nonsense' }])
  await say('nothing untied', 'DELETE', tied, [])
  await card('after the untying', 1)
  await say('untied in capitals', 'DELETE', tied, [{ file_uuid: upper }])
  await card('after the untying in capitals', 0)
  /* What a PUT in capitals does is not asked: it mostly ties nothing and now and then ties (docs/facts.md). */
  await say('tied back', 'PUT', tied, [{ file_uuid: a.uuid }])
  await awaited('where a file hangs, named in capitals', `/api/v4/files/${upper}/links`, hangs(2), cardsOf)
  await awaited(
    'where many hang, named in capitals',
    `/api/v4/files/links?uuid[]=${upper}`,
    (body) => body?._total_items === 1,
    (body) => [body._total_items, body._embedded.files.map(({ file_uuid }: Json) => uuids.get(file_uuid))],
  )

  /* A field of the type file. */
  const fields = (await ask('GET', '/api/v4/leads/custom_fields?limit=250')).body._embedded.custom_fields
  const field = name('<field>', fields.find((one: Json) => one.name === FIELD)?.id)
  const value = { file_uuid: a.uuid, version_uuid: a.version_uuid, file_name: `${MARK} a.txt`, file_size: 8 }
  /* The first value a file is written with may be kept without its name; written again it is whole. */
  const write = async (what: string, values: unknown, isWhole: (kept: Json | undefined) => boolean = () => true) => {
    const { reply, kept } = await until(
      what,
      async () => {
        const answer = await ask('PATCH', `/api/v4/leads/${lead}`, {
          custom_fields_values: [{ field_id: field, values }],
        })
        const card_ = await ask('GET', `/api/v4/leads/${lead}`)
        return { reply: answer, kept: card_.body.custom_fields_values?.[0]?.values }
      },
      (now) => isWhole(now.kept),
    )
    told(`a file field: ${what}`, reply, (body) => ({ answer: reply.status === 200 ? 'taken' : body, kept }))
  }
  await write('the uuid alone', [{ value: { file_uuid: a.uuid } }], (kept) => kept?.[0]?.value.file_name !== '')
  await write('cleared by null', null)
  await write('another name, size and version', [
    { value: { ...value, file_name: 'other.pdf', file_size: 1, version_uuid: newer.version_uuid } },
  ])
  await write('cleared by a null value', [{ value: null }])
  await write('a uuid of no file', [{ value: { ...value, file_uuid: NOBODY } }])
  // Over a value amo holds it keeps the name and the size of the one before: cleared first.
  await write('cleared once more', null)
  await write('a uuid in capitals', [{ value: { file_uuid: upper } }])
  await write('not a uuid', [{ value: { file_uuid: 'nonsense' } }])
  await write('a string', [{ value: a.uuid }])
  await write('two files', [{ value }, { value }])
  await write('an empty list', [])
  await write('an unknown key', [{ value: { ...value, nonsense: 1 } }])

  /* The bin. */
  const drop = async (what: string, body: unknown) => say(what, 'DELETE', files, body)
  await drop('nothing deleted', [])
  await drop('nonsense deleted', [{ uuid: 'nonsense' }])
  await drop('no file deleted', [{ uuid: NOBODY }])
  await drop('deleted beside no file', [{ uuid: NOBODY }, { uuid: a.uuid }])
  await drop('deleted again', [{ uuid: a.uuid }, { uuid: a.uuid }])
  await say('a deleted file', 'GET', `${files}/${a.uuid}`)
  await say('versions of a deleted file', 'GET', `${files}/${a.uuid}/versions`)
  await patch('a change of a deleted file', a.uuid, { name: `${MARK} x` })
  await session('a version of a deleted file', { file_name: `${MARK}.txt`, file_size: 1, file_uuid: a.uuid })
  told('a link of a deleted file', await bare('GET', a._links.download.href))
  await list('the bin', `${marked}&filter[deleted]=1`, 1)
  await list('the bin asked with nought', `${marked}&filter[deleted]=0`)
  await list('what is kept', `filter[uuid]=${a.uuid}`, 0)
  await awaited('where a deleted file hangs', `/api/v4/files/${a.uuid}/links`, hangs(0))
  await card('the card of a deleted file', 0)
  /* A living file goes in the same request: when the card shows it, amo has done the request, and only then is the
     deleted one brought back. */
  await say('a deleted file tied beside a living one', 'PUT', tied, [{ file_uuid: a.uuid }, { file_uuid: b.uuid }])
  await card('the card after that', 1)
  const restore = async (what: string, body: unknown) =>
    say(what, 'POST', `${files}/restore`, body, (answer) =>
      answer?._count === undefined ? answer : [answer._count, names(answer)],
    )
  await restore('nothing restored', [])
  await restore('no file restored', [{ uuid: NOBODY }])
  await restore('restored beside no file', [{ uuid: NOBODY }, { uuid: a.uuid }])
  await restore('restored again', [{ uuid: a.uuid }])
  await card('the card after the restore', 1)
  const crowd = (count: number) =>
    Array.from({ length: count }, (_, at) => ({ uuid: `${NOBODY.slice(0, -4)}${String(at).padStart(4, '0')}` }))
  await drop('as many deleted as go at once', crowd(500))
  await drop('one too many deleted', crowd(501))
  await drop(
    'one named too many times',
    Array.from({ length: 501 }, () => ({ uuid: NOBODY })),
  )
  await restore('as many restored as go at once', crowd(500))
  await restore('one too many restored', crowd(501))
  await restore(
    'one restored too many times',
    Array.from({ length: 501 }, () => ({ uuid: NOBODY })),
  )
  await drop('deleted in capitals', [{ uuid: upper }])
  await say('then', 'GET', `${files}/${a.uuid}`)
  await restore('restored in capitals', [{ uuid: upper }])
}

/** The library itself at work. */
async function work(amo: Amo): Promise<Json> {
  const told: Json = {}
  const files = createFiles(amo)
  const bytes = new TextEncoder().encode('x'.repeat(600_000))
  const sizes: number[] = []
  const whole = await files.upload(bytes, {
    file_name: `${MARK} library.txt`,
    content_type: 'text/plain',
    onProgress: (sent) => sizes.push(sent),
  })
  async function* stream(): AsyncGenerator<Uint8Array> {
    for (let at = 0; at < bytes.length; at += 70_000) yield bytes.subarray(at, at + 70_000)
  }
  const streamed = await files.upload(stream(), { file_name: `${MARK} stream.txt`, file_size: bytes.length })
  const read = async (file: DriveFile) => (await (await files.download(file))?.text())?.length
  told.uploaded = [sizes, whole.size, streamed.size, await read(whole), await read(streamed)]
  const newer = await files.upload(new Blob(['new'], { type: 'text/markdown' }), {
    file_name: `${MARK} library.md`,
    file_uuid: whole.uuid,
  })
  told.version = [newer.uuid === whole.uuid, newer.metadata?.extension, newer.size, newer.has_multiple_versions]
  told.versions = (await files.versions(whole.uuid))?.map(({ is_main, size }) => [is_main, size])
  const older = await files.update(whole.uuid, { version_uuid: whole.version_uuid })
  told.older = [older.size, older.version_uuid === whole.version_uuid]
  told.renamed = (await files.update(whole.uuid, { name: `${MARK} renamed` })).metadata?.extension
  const listed = await until(
    'the library: listed',
    async () => {
      const found: string[] = []
      for await (const { items } of files.pages({ term: MARK, extensions: ['txt'], size: { from: 600_000 } })) {
        found.push(...items.map((file) => file.name.slice(MARK.length)))
      }
      return found.toSorted()
    },
    (found) => found.length === 2,
  )
  told.listed = listed
  const both = [whole.uuid, streamed.uuid]
  told.found = (
    await until(
      'the library: found',
      () => files.byUuids([...both, NOBODY]),
      (found) => found.size === 2,
    )
  ).size
  told.counted = await until(
    'the library: counted',
    () => files.count({ uuid: both }),
    (count) => count === 2,
  )
  told.quota = [
    (await files.quota()).limit,
    (
      await until(
        'the library: quota',
        () => files.quota({ uuid: [whole.uuid] }),
        ({ used }) => used === older.size,
      )
    ).used,
  ]
  const picture = await files.upload(PNG, {
    file_name: `${MARK} library.png`,
    content_type: 'image/png',
    with_preview: true,
  })
  const preview = picture.previews?.[0]?.download_link
  told.preview = preview !== undefined && (await files.download(preview)) !== null
  const opened = await files.session({ file_name: `${MARK} never filled.txt`, file_size: 1 })
  told.session = [opened.max_part_size, opened.max_file_size]

  const { id: lead } = await amo.leads.create({ name: MARK })
  const card = files.of('leads', lead)
  await card.attach([whole.uuid, streamed.uuid])
  told.attached = (await card.all()).map(({ file_uuid }) => [whole.uuid, streamed.uuid].indexOf(file_uuid))
  const links = await until(
    'the library: links',
    () => files.links(whole.uuid),
    (cards) => cards.length === 1,
  )
  told.links = links.map(({ id, entity_type }) => [id === lead, entity_type])
  told.many = (
    await until(
      'the library: many',
      () => files.linksOf([...both, NOBODY]),
      (found) => found.size === 2,
    )
  ).size
  await card.detach([streamed.uuid])
  told.detached = (await card.all()).length
  told.nobody = await refusal(
    createFiles(amo.with({ attempts: 1 }))
      .of('leads', lead)
      .attach([NOBODY]),
  )

  const field = (await amo.directory.fields('leads')).find((one) => one.name === FIELD)?.id ?? 0
  await amo.leads.update(lead, { fields: { [field]: fileValue(whole) } })
  const held = (await amo.leads.get(lead))?.custom_fields_values?.[0]?.values[0]?.value
  told.field = typeof held === 'object' && held !== null && 'file_uuid' in held && held.file_uuid === whole.uuid
  await amo.leads.update(lead, { fields: { [field]: null } })

  await files.remove(whole.uuid)
  told.removed = [await files.get(whole.uuid), await files.download(whole), await files.versions(whole.uuid)]
  told.restored = (await files.restore([whole.uuid, NOBODY])).length
  told.gone = await refusal(files.update(NOBODY, { name: 'x' }))
  return told
}

export const driveFiles: Section = {
  seed: {
    account: { id: 70_000_001, current_user_id: 70_000_002 },
    users: [{ id: 70_000_002, name: 'Administrator' }],
    fields: { leads: [{ id: 70_000_300, type: 'file', name: FIELD }] },
  },
  async prepare(real) {
    const made = await real.ask('POST', '/api/v4/leads/custom_fields', [{ name: FIELD, type: 'file' }])
    if (made.status !== 200) throw new Error(`no field: ${JSON.stringify(made.body)}`)
  },
  talk,
  work,
  async cleanUp(real) {
    const base = await driveOf(real)
    const found = await real.ask('GET', `${base}/v1.0/files?limit=250&filter[term]=${encodeURIComponent(MARK)}`)
    const uuids = (found.body?._embedded?.files ?? []).map(({ uuid }: Json) => ({ uuid }))
    if (uuids.length > 0) await real.ask('DELETE', `${base}/v1.0/files`, uuids)
    const { custom_fields } = (await real.ask('GET', '/api/v4/leads/custom_fields?limit=250')).body._embedded
    for (const field of custom_fields) {
      if (field.name === FIELD) await real.ask('DELETE', `/api/v4/leads/custom_fields/${field.id}`)
    }
  },
}
