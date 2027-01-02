import { afterEach, describe, expect, test } from 'bun:test'
import { Readable } from 'node:stream'

import { createFiles, type DriveFile, fileValue, type Files, type Piece } from '../src/files/index.ts'
import type { AmoFetch, AmoOptions } from '../src/index.ts'
import { startAmo, type StartOptions, type TrapName, type TrapOn } from '../src/test/index.ts'
import { clientOf, refusalOf } from './support.ts'

/* AMO DRIVE through the client, against a server that misleads as Drive does. */

const servers: { stop: () => unknown }[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.stop()))
})

type Way = (fetch: AmoFetch) => AmoFetch

/** Parts of 4 bytes, so that a file of 10 takes three. `way` stands between the client and the server. */
async function start(seed: StartOptions = {}, options: Partial<AmoOptions> = {}, way: Way = (fetch) => fetch) {
  const server = await startAmo({ ...seed, drive: { max_part_size: 4, ...seed.drive } })
  servers.push({ stop: () => server.close() })
  const hosts = new Set<string>()
  const through = way(server.fetch)
  const amo = clientOf({
    fetch: (url, init) => {
      hosts.add(new URL(url).origin)
      return through(url, init)
    },
    ...options,
  })
  const sessions = () => server.requests.filter(({ path }) => path === '/v1.0/sessions').length
  return { server, amo, files: createFiles(amo), hosts, sessions }
}

/** A server that is no amo: for what only a real connection shows. */
function other(answer: (request: Request) => Response | Promise<Response>): string {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: answer })
  servers.push({ stop: () => server.stop(true) })
  return `http://127.0.0.1:${server.port}`
}

/** The answers to these parts, counted from 1, are lost after amo has done its work. */
const losing =
  (...lost: number[]): Way =>
  (fetch) => {
    let parts = 0
    return async (url, init) => {
      const response = await fetch(url, init)
      if (url.includes('/upload/') && lost.includes((parts += 1))) throw new Error('the answer is lost')
      return response
    }
  }

const tooMany = () => new Response('{"title":"Too Many Requests"}', { status: 429 })
const FOUR = new TextEncoder().encode('0123')

const TEN = new TextEncoder().encode('0123456789')
const text = async (response: Response | null) => response?.text()

/** A key that says what it may do, as amo's keys do. */
const keyWith = (scopes: string[]) => `x.${Buffer.from(JSON.stringify({ scopes })).toString('base64url')}.y`

/** A stream that gives `bytes` in chunks of `size`, once. */
async function* chunked(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size)
}

describe('upload', () => {
  test('the bytes arrive whole from an array, a Blob and a stream, on the host the account names', async () => {
    const { server, files, hosts } = await start()
    const sent: [number, number][] = []
    const whole = await files.upload(TEN, {
      file_name: 'ten.txt',
      content_type: 'text/plain',
      onProgress: (bytes, of) => sent.push([bytes, of]),
    })
    const blob = await files.upload(new File([TEN], 'blob.csv', { type: 'text/csv' }))
    const stream = await files.upload(chunked(TEN, 3), { file_name: 'stream.bin', file_size: 10 })
    expect(sent).toEqual([
      [4, 10],
      [8, 10],
      [10, 10],
    ])
    for (const file of [whole, blob, stream]) expect(await text(await files.download(file))).toBe('0123456789')
    expect([whole.name, whole.metadata, whole.size]).toEqual(['ten', { extension: 'txt', mime_type: 'text/plain' }, 10])
    expect([blob.name, blob.metadata?.extension]).toEqual(['blob', 'csv'])
    expect(blob.metadata?.mime_type).toStartWith('text/csv')
    expect(hosts).toContain(server.origin)
  })

  test('a stream longer or shorter than told makes no file', async () => {
    const { server, files } = await start()
    for (const file_size of [8, 12]) {
      const refusal = await refusalOf(files.upload(chunked(TEN, 3), { file_name: 'a.bin', file_size }))
      expect([refusal.kind, refusal.faults]).toEqual(['invalid', [{ path: 'file_size', code: 'not_the_size' }]])
    }
    expect(server.world.drive.files.size).toBe(0)
  })

  test('an empty file, a nameless one and one above the limit are refused', async () => {
    const { server, files, sessions } = await start({ drive: { max_file_size: 9 } })
    expect((await refusalOf(files.upload(new Uint8Array(), { file_name: 'a' }))).faults).toEqual([
      { path: 'file_size', code: 'empty' },
    ])
    expect((await refusalOf(files.upload(TEN))).faults).toEqual([{ path: 'file_name', code: 'missing' }])
    expect(sessions()).toBe(0)
    const refusal = await refusalOf(files.upload(TEN, { file_name: 'a' }))
    expect([refusal.kind, refusal.faults]).toEqual(['invalid', [{ path: '', code: 'ErrFileSizeLimitExceeded' }]])
    expect(server.world.drive.files.size).toBe(0)
  })

  test('a part whose answer is lost is never sent again: the upload begins anew', async () => {
    const { server, files, sessions } = await start()
    /* The part is taken, the answer is lost: the same part once more would be appended. */
    server.trap('lost_answer', { on: 'POST /upload/{session_token}', times: 1 })
    const file = await files.upload(TEN, { file_name: 'a.txt' })
    expect(await text(await files.download(file))).toBe('0123456789')
    expect([sessions(), server.world.drive.files.size]).toEqual([2, 1])
  })

  test('a lost session, or a session amo has forgotten, is opened again', async () => {
    const { server, files, sessions } = await start()
    server.trap('lost_answer', { on: 'POST /v1.0/sessions', times: 1 })
    server.trap('session_gone', { times: 1 })
    const file = await files
      .upload(chunked(TEN, 10), { file_name: 'a.txt', file_size: 10 })
      .catch((error: unknown) => error)
    /* The stream is read by then, so the second trap ends it: amo has taken nothing. */
    expect(file).toMatchObject({ kind: 'unavailable', faults: [{ path: '', code: 'session_gone' }] })
    expect(sessions()).toBe(2)
    server.trap('session_gone', { times: 1 })
    await files.upload(TEN, { file_name: 'b.txt' })
    expect(sessions()).toBe(4)
  })

  test('a stream cannot be read again: a silence after its first part is unknown_outcome', async () => {
    const { server, files, sessions } = await start()
    server.trap('lost_answer', { on: 'POST /upload/{session_token}', times: 1 })
    const refusal = await refusalOf(files.upload(chunked(TEN, 3), { file_name: 'a', file_size: 10 }))
    expect([refusal.kind, refusal.operation]).toEqual(['unknown_outcome', 'POST /upload/{session_token}'])
    expect([sessions(), server.world.drive.files.size]).toEqual([1, 0])
  })

  test('how often it begins anew is what `attempts` say', async () => {
    const { server, amo, sessions } = await start()
    server.trap('lost_answer', { on: 'POST /upload/{session_token}' })
    const refusal = await refusalOf(createFiles(amo.with({ attempts: 2 })).upload(TEN, { file_name: 'a' }))
    expect([refusal.kind, sessions()]).toEqual(['unknown_outcome', 2])
  })

  test('a new version goes into the same file and names it', async () => {
    const { files } = await start()
    const first = await files.upload(TEN, { file_name: 'draft.txt' })
    const second = await files.upload(TEN.subarray(0, 5), { file_name: 'final.md', file_uuid: first.uuid })
    expect([second.uuid, second.name, second.size, second.has_multiple_versions]).toEqual([
      first.uuid,
      'final',
      5,
      true,
    ])
    expect(await files.versions(first.uuid)).toMatchObject([
      { is_main: true, name: 'final' },
      { is_main: false, uuid: first.version_uuid },
    ])
    expect(await files.update(first.uuid, { version_uuid: first.version_uuid })).toMatchObject({
      name: 'draft',
      size: 10,
    })
    expect((await refusalOf(files.upload(TEN, { file_name: 'a', file_uuid: crypto.randomUUID() }))).kind).toBe(
      'invalid',
    )
  })

  test('a session opened for somebody else takes his parts without any key', async () => {
    const { server, files } = await start()
    const session = await files.session({ file_name: 'sent.txt', file_size: 8, content_type: 'text/plain' })
    const part = (url: string, body: string) => server.fetch(url, { method: 'POST', body })
    const taken = (await (await part(session.upload_url, '0123')).json()) as { next_url: string }
    const made = (await (await part(taken.next_url, '4567')).json()) as { uuid: string }
    expect(await text(await files.download((await files.get(made.uuid))!))).toBe('01234567')
    /* @ts-expect-error: a key amo would swallow in silence */
    const refusal = await refusalOf(files.session({ file_name: 'a', file_size: 1, nonsense: 1 }))
    expect([refusal.kind, refusal.faults]).toEqual(['invalid', [{ path: 'nonsense', code: 'unrecognized_keys' }]])
  })

  test('a quota that is used up is over_plan, not a bill that is not paid', async () => {
    const { server, files } = await start()
    server.trap('quota_full')
    expect((await refusalOf(files.upload(TEN, { file_name: 'a' }))).kind).toBe('over_plan')
  })

  test('with writes off nothing is opened', async () => {
    const { server, files } = await start({}, { writes: 'off' })
    expect((await refusalOf(files.upload(TEN, { file_name: 'a' }))).kind).toBe('writes_off')
    expect(server.requests.map(({ method }) => method)).toEqual(['GET'])
  })
})

const SHELF: StartOptions = {
  now: 1_800_000_000,
  leads: [{ id: 10, name: 'Deal of Smith' }],
  drive: {
    limit: 1000,
    files: [
      {
        uuid: '10000000-0000-4000-8000-000000000001',
        name: 'offer.pdf',
        content: 'aaaaaaaaaa',
        created_at: 1_799_000_000,
      },
      {
        uuid: '10000000-0000-4000-8000-000000000002',
        name: 'photo.JPG',
        content: 'bb',
        created_at: 1_799_000_100,
        created_by: { id: 7, type: 'external' },
        cards: [{ entity: 'leads', id: 10 }],
      },
      { uuid: '10000000-0000-4000-8000-000000000003', name: 'old.txt', content: 'c', deleted: true },
    ],
  },
}
const [OFFER, PHOTO, OLD] = [1, 2, 3].map((place) => `10000000-0000-4000-8000-00000000000${place}`) as [
  string,
  string,
  string,
]

async function namesOf(pages: AsyncGenerator<{ items: DriveFile[] }, void, void>): Promise<string[]> {
  const names: string[] = []
  for await (const { items } of pages) names.push(...items.map((file) => file.name))
  return names
}

describe('files of the account', () => {
  test('every filter amo obeys finds what it says, the latest first', async () => {
    const { files } = await start(SHELF)
    const names = (filter: Parameters<typeof files.pages>[0]) => namesOf(files.pages(filter))
    expect(await names({})).toEqual(['photo', 'offer'])
    expect(await names({ name: 'offer.pdf' })).toEqual(['offer'])
    expect(await names({ name: 'offer' })).toEqual([])
    expect(await names({ term: 'smith' })).toEqual(['photo'])
    expect(await names({ extensions: ['jpg'] })).toEqual(['photo'])
    expect(await names({ size: { from: 3, to: 10 } })).toEqual(['offer'])
    expect(await names({ date: { from: 1_799_000_100, to: 1_799_000_100 } })).toEqual(['photo'])
    expect(await names({ created_by: [-1] })).toEqual(['photo'])
    expect(await names({ created_by: -1 })).toEqual(['photo'])
    expect(await names({ uuid: [OFFER, OLD] })).toEqual(['offer'])
    expect(await names({ deleted: true })).toEqual(['old'])
    expect(await names({ deleted: false, source_id: 5 })).toEqual([])
    expect(await files.count({ extensions: ['pdf'] })).toBe(1)
    expect(await files.quota()).toEqual({ limit: 1000, used: 12 })
    expect((await files.quota({ created_by: [-1] })).used).toBe(2)
    expect((await files.quota({ uuid: [] })).used).toBe(0)
    expect([...(await files.byUuids([OFFER, OLD, PHOTO])).keys()]).toEqual([PHOTO, OFFER])
  })

  test('an empty list of ids finds nothing without asking, a nought or a wrong uuid is refused', async () => {
    const { server, files } = await start(SHELF)
    expect(await namesOf(files.pages({ uuid: [] }))).toEqual([])
    expect([(await files.byUuids([])).size, await files.count({ created_by: [] })]).toEqual([0, 0])
    expect((await refusalOf(namesOf(files.pages({ size: { to: 0 } })))).kind).toBe('invalid')
    expect((await refusalOf(files.get(''))).kind).toBe('invalid')
    expect(server.requests).toEqual([])
  })

  test('a filter amo has ignored never gives every file of the account', async () => {
    const { server, files } = await start(SHELF)
    server.trap('filters_ignored')
    /* What fits is kept, the rest is dropped; a page without one that fits means that nobody has filtered. */
    expect(await namesOf(files.pages({ uuid: [OFFER] }))).toEqual(['offer'])
    expect([...(await files.byUuids([PHOTO])).keys()]).toEqual([PHOTO])
    for (const filter of [{ name: 'none' }, { extensions: ['zip'] }, { size: { from: 100 } }]) {
      const refusal = await refusalOf(namesOf(files.pages(filter)))
      expect([refusal.kind, refusal.faults]).toEqual([
        'unavailable',
        [{ path: '_embedded.files', code: 'filter_ignored' }],
      ])
    }
  })

  test('a 500 of Drive to a list passes with the next try', async () => {
    const { server, files } = await start(SHELF)
    server.trap('unavailable', { on: 'GET /v1.0/files', status: 500, times: 1 })
    expect(await namesOf(files.pages())).toEqual(['photo', 'offer'])
  })

  test('a list goes on over its pages', async () => {
    const many = Array.from({ length: 260 }, (_, place) => ({ name: `${place}.txt`, created_at: 1000 + place }))
    const { files } = await start({ drive: { files: many } })
    const names = await namesOf(files.pages())
    expect([names.length, names[0], names.at(-1)]).toEqual([260, '259', '0'])
  })

  test('a file is renamed, goes to the bin and comes back', async () => {
    const { files } = await start(SHELF)
    expect(await files.update(OFFER, { name: 'contract' })).toMatchObject({
      name: 'contract',
      metadata: { extension: 'pdf' },
    })
    await files.remove(OFFER)
    await files.removeMany([OFFER, crypto.randomUUID(), PHOTO])
    expect([await files.get(OFFER), await files.versions(OFFER), await namesOf(files.pages())]).toEqual([
      null,
      null,
      [],
    ])
    expect((await refusalOf(files.update(OFFER, { name: 'x' }))).kind).toBe('not_found')
    expect((await files.restore([OFFER, OLD, crypto.randomUUID()])).map(({ name }) => name)).toEqual([
      'contract',
      'old',
    ])
    expect(await files.restore([OFFER])).toEqual([])
    expect((await files.get(OFFER))?.name).toBe('contract')
  })

  test('a change names one thing', async () => {
    const { files } = await start(SHELF)
    /* amo refuses both at once; the types let it through, the shape does not. */
    expect((await refusalOf(files.update(OFFER, { name: 'a', version_uuid: OFFER }))).kind).toBe('invalid')
  })

  test('the link gives the bytes, later moves to a storage, and dies with the file', async () => {
    let now = 1_800_000_000
    const { server, files } = await start({ ...SHELF, now: () => now })
    const offer = await files.get(OFFER)
    if (!offer) throw new Error('no file')
    now += 100
    const response = await files.download(offer)
    expect([response?.status, response?.redirected, await text(response)]).toEqual([200, true, 'aaaaaaaaaa'])
    /* The link carries no key and takes none. */
    expect(server.requests.at(-1)?.path).toStartWith('/storage/')
    await files.remove(OFFER)
    expect(await files.download(offer._links.download.href)).toBeNull()
  })
})

describe('files of cards', () => {
  test('a file is tied, seen from both sides and untied; an id twice is one', async () => {
    const { files } = await start(SHELF)
    const card = files.of('leads', 10)
    await card.attach([OFFER, OFFER, PHOTO])
    expect((await card.all()).map(({ file_uuid }) => file_uuid)).toEqual([OFFER, PHOTO])
    expect(await files.links(OFFER)).toMatchObject([{ id: 10, entity_type: 'leads', name: 'Deal of Smith' }])
    expect([...(await files.linksOf([OFFER, PHOTO, OLD])).keys()]).toEqual([OFFER, PHOTO])
    await card.detach([OFFER])
    expect((await card.all()).map(({ file_uuid }) => file_uuid)).toEqual([PHOTO])
    expect(await files.links(OFFER)).toEqual([])
  })

  test('a tie amo holds in capitals is the file it names: one spelling, no card lost', async () => {
    const uuid = 'abcdef00-0000-4000-8000-000000000001'
    const { server, files } = await start({
      leads: [{ id: 10 }],
      contacts: [{ id: 20 }],
      drive: { files: [{ uuid, name: 'a.txt', cards: [{ entity: 'contacts', id: 20 }] }] },
    })
    /* A program beside us has sent capitals, and this time amo has tied them. */
    server.world.drive.ties.push({ entity: 'leads', entity_id: 10, file_uuid: uuid.toUpperCase(), id: 1000 })
    const card = files.of('leads', 10)
    expect((await card.all()).map(({ file_uuid }) => file_uuid)).toEqual([uuid])
    const linked = await files.linksOf([uuid])
    expect([...linked.keys()]).toEqual([uuid])
    expect(
      linked
        .get(uuid)
        ?.map(({ id }) => id)
        .toSorted(),
    ).toEqual([10, 20])
    await card.detach([uuid])
    expect(await card.all()).toEqual([])
  })

  test('202 proves nothing: what the card does not show is unknown_outcome', async () => {
    const { server, amo } = await start(SHELF)
    const card = createFiles(amo.with({ attempts: 2 })).of('leads', 10)
    const nobody = crypto.randomUUID()
    for (const uuid of [nobody, OLD]) {
      const refusal = await refusalOf(card.attach([uuid]))
      expect([refusal.kind, refusal.faults]).toEqual(['unknown_outcome', [{ path: uuid, code: 'not_attached' }]])
    }
    server.trap('accepted_202', { on: 'DELETE /api/v4/{card}/{id}/files' })
    const refusal = await refusalOf(card.detach([PHOTO]))
    expect([refusal.kind, refusal.faults]).toEqual(['unknown_outcome', [{ path: PHOTO, code: 'still_attached' }]])
  })

  test('a tie amo makes a moment later is waited for', async () => {
    const { server, files } = await start(SHELF)
    server.trap('accepted_202', { on: 'PUT /api/v4/{card}/{id}/files', done: 'later', times: 1 })
    await files.of('leads', 10).attach([OFFER])
    expect(server.requests.filter(({ method }) => method === 'GET').length).toBeGreaterThan(1)
  })

  test('more ties than one page holds are all given', async () => {
    const many = Array.from({ length: 300 }, (_, place) => ({
      name: `${place}.txt`,
      cards: [{ entity: 'leads' as const, id: 10 }],
    }))
    const { files } = await start({ leads: [{ id: 10 }], drive: { files: many } })
    expect((await files.of('leads', 10).all()).length).toBe(300)
  })

  test('a card that is not there is not_found, a card without files has none', async () => {
    const { files } = await start(SHELF)
    expect((await refusalOf(files.of('leads', 999).all())).kind).toBe('not_found')
    expect((await refusalOf(files.of('customers', 1).attach([OFFER]))).kind).toBe('not_found')
    expect((await refusalOf(files.of('leads', 0).all())).kind).toBe('invalid')
    await files.of('leads', 10).detach([PHOTO])
    expect(await files.of('leads', 10).all()).toEqual([])
  })

  test('a field of the type file takes the file by its uuid and clears with null', async () => {
    const { amo } = await start({
      ...SHELF,
      fields: { leads: [{ id: 500, type: 'file', name: 'Contract' }] },
    })
    await amo.leads.update(10, { fields: { 500: fileValue(OFFER) } })
    expect((await amo.leads.get(10))?.custom_fields_values?.[0]?.values).toEqual([
      {
        value: {
          file_uuid: OFFER,
          version_uuid: expect.any(String),
          file_name: 'offer.pdf',
          file_size: 10,
          is_deleted: false,
        },
      },
    ])
    await amo.leads.update(10, { fields: { 500: null } })
    expect((await amo.leads.get(10))?.custom_fields_values).toBeNull()
  })
})

describe('without the right `files`', () => {
  test('Drive and the card files answer forbidden with the scopes of the key, which is not exchanged', async () => {
    let renewals = 0
    const key = keyWith(['crm'])
    const { server, amo } = await start(SHELF, {
      tokens: {
        get: () => key,
        renew: () => {
          renewals += 1
          return 'another'
        },
      },
    })
    const files = createFiles(amo)
    const questions = [
      () => files.get(OFFER),
      () => files.quota(),
      () => files.upload(TEN, { file_name: 'a' }),
      () => files.of('leads', 10).all(),
    ]
    for (const ask of questions) {
      const refusal = await refusalOf(ask())
      expect([refusal.kind, refusal.scopes]).toEqual(['forbidden', ['crm']])
    }
    expect(renewals).toBe(0)
    expect(server.requests.filter(({ status }) => status === 401).length).toBe(3)
    /* A link needs no right at all. */
    const file = await createFiles(clientOf({ fetch: server.fetch })).get(OFFER)
    if (!file) throw new Error('no file')
    expect(await text(await files.download(file))).toBe('aaaaaaaaaa')
  })
})

describe('after a silence about the last part', () => {
  test('it goes again, amo says 409 because it had arrived, and the file is found: one file', async () => {
    for (const trap of ['empty_200', 'broken_json', 'lost_answer'] as const) {
      /* Another file of this very size, made a moment ago: its name tells it apart. */
      const { server, files, sessions } = await start({ drive: { files: [{ name: 'b.txt', content: 'bbbb' }] } })
      server.trap(trap, { on: 'POST /upload/{session_token}', times: 1 })
      const file = await files.upload(FOUR, { file_name: 'a.txt' })
      expect([file.name, server.world.drive.files.size, sessions()]).toEqual(['a', 2, 1])
    }
  })

  test('the same with several parts, a stream and a new version', async () => {
    const { server, files, sessions } = await start({}, {}, losing(3))
    const sent: number[] = []
    const file = await files.upload(chunked(TEN, 3), {
      file_name: 'a.txt',
      file_size: 10,
      onProgress: (bytes) => sent.push(bytes),
    })
    expect([await text(await files.download(file)), sent, sessions()]).toEqual(['0123456789', [4, 8, 10], 1])
    server.trap('lost_answer', { on: 'POST /upload/{session_token}', times: 1 })
    const version = await files.upload(FOUR, { file_name: 'b.txt', file_uuid: file.uuid })
    expect([version.uuid, version.name, server.world.drive.files.get(file.uuid)?.versions.length]).toEqual([
      file.uuid,
      'b',
      2,
    ])
  })

  test('a silence that goes on is unknown_outcome, with one file and no other session', async () => {
    const { server, files, sessions } = await start({}, { pausesMs: [0] })
    server.trap('lost_answer', { on: 'POST /upload/{session_token}' })
    const refusal = await refusalOf(files.upload(FOUR, { file_name: 'a.txt' }))
    expect([refusal.kind, server.world.drive.files.size, sessions()]).toEqual(['unknown_outcome', 1, 1])
  })

  test('whatever refuses afterwards, it stays unknown_outcome', async () => {
    /* The part again is refused. */
    const again: Way = (fetch) => {
      let parts = 0
      const lossy = losing(1)(fetch)
      return async (url, init) => (url.includes('/upload/') && (parts += 1) > 1 ? tooMany() : lossy(url, init))
    }
    const last = await start({}, {}, again)
    const once = createFiles(last.amo.with({ attempts: 2 }))
    expect((await refusalOf(once.upload(FOUR, { file_name: 'a' }))).kind).toBe('unknown_outcome')
    expect(last.sessions()).toBe(1)
    /* A middle part was lost, and the next session is refused. */
    const nextRefused: Way = (fetch) => {
      let opened = 0
      const lossy = losing(1)(fetch)
      return async (url, init) => (url.endsWith('/v1.0/sessions') && (opened += 1) > 1 ? tooMany() : lossy(url, init))
    }
    const middle = await start({}, {}, nextRefused)
    const refusal = await refusalOf(createFiles(middle.amo.with({ attempts: 2 })).upload(TEN, { file_name: 'a' }))
    expect([refusal.kind, refusal.operation]).toEqual(['unknown_outcome', 'POST /upload/{session_token}'])
  })

  test('two files that fit are named, none is taken for ours', async () => {
    const { server, files } = await start({ drive: { files: [{ name: 'a.txt', content: '0123' }] } }, {}, losing(1))
    const refusal = await refusalOf(files.upload(FOUR, { file_name: 'a.txt' }))
    expect(refusal.kind).toBe('unknown_outcome')
    expect(refusal.faults.map(({ path, code }) => [server.world.drive.files.has(path), code])).toEqual([
      [true, 'one_of_several'],
      [true, 'one_of_several'],
    ])
  })

  test('a file the list shows late is looked for again, and one it never shows is said so', async () => {
    const late =
      (times: number): Way =>
      (fetch) => {
        let lists = 0
        const lossy = losing(1)(fetch)
        return async (url, init) =>
          url.includes('/v1.0/files?') && (lists += 1) <= times ? new Response(null, { status: 204 }) : lossy(url, init)
      }
    const slow = await start({}, {}, late(1))
    expect((await slow.files.upload(FOUR, { file_name: 'a.txt' })).name).toBe('a')
    const gone = await start({}, {}, late(9))
    const refusal = await refusalOf(createFiles(gone.amo.with({ attempts: 2 })).upload(FOUR, { file_name: 'a.txt' }))
    expect([refusal.kind, refusal.faults]).toEqual(['unknown_outcome', [{ path: '', code: 'made_but_not_found' }]])
  })

  test('a file amo makes before the last part is a broken one, and is reported, not uploaded again', async () => {
    /* A way out that sends the first part twice: the session of 8 bytes is full after it. */
    const doubling: Way = (fetch) => {
      let parts = 0
      return async (url, init) => {
        const response = await fetch(url, init)
        return url.includes('/upload/') && (parts += 1) === 1 ? fetch(url, init) : response
      }
    }
    const { server, files, sessions } = await start({}, {}, doubling)
    const refusal = await refusalOf(files.upload(TEN.subarray(0, 8), { file_name: 'a' }))
    expect([refusal.kind, refusal.faults[0]?.code, sessions()]).toEqual(['unknown_outcome', 'finished_early', 1])
    expect(server.world.drive.files.has(refusal.faults[0]?.path ?? '')).toBeTrue()
  })
})

describe('what an upload guards', () => {
  test('amo is not asked for another session at once', async () => {
    const { server, amo } = await start()
    server.trap('unavailable', { on: 'POST /v1.0/sessions' })
    const before = performance.now()
    const refusal = await refusalOf(createFiles(amo.with({ attempts: 2 })).upload(TEN, { file_name: 'a' }))
    expect(performance.now() - before).toBeGreaterThan(250)
    expect(refusal.kind).toBe('unknown_outcome')
  })

  test('an upload the caller has given up is not begun anew', async () => {
    const { server, amo, sessions } = await start()
    server.trap('hang', { on: 'POST /upload/{session_token}' })
    const signal = AbortSignal.timeout(150)
    const refusal = await refusalOf(createFiles(amo.with({ signal })).upload(TEN, { file_name: 'a' }))
    expect([refusal.kind, sessions()]).toEqual(['unknown_outcome', 1])
  })

  test('a size that is not that of the bytes, and a stream without one, are refused before amo', async () => {
    const { files, sessions } = await start()
    const wrong = [
      files.upload(TEN, { file_name: 'a', file_size: 9 }),
      files.upload(new Blob([TEN]), { file_name: 'a', file_size: 11 }),
      files.upload(chunked(TEN, 3), { file_name: 'a' }),
    ]
    const faults = await Promise.all(wrong.map(async (asking) => (await refusalOf(asking)).faults))
    expect(faults.map(([fault]) => `${fault?.path} ${fault?.code}`)).toEqual([
      'file_size not_the_size',
      'file_size not_the_size',
      'file_size missing',
    ])
    expect(sessions()).toBe(0)
  })

  test('a view into a larger buffer uploads only itself', async () => {
    const { files } = await start()
    const file = await files.upload(TEN.subarray(2, 7), { file_name: 'a' })
    expect(await text(await files.download(file))).toBe('23456')
  })

  test('a progress bar that throws does not fail the upload', async () => {
    const { files } = await start()
    const file = await files.upload(TEN, {
      file_name: 'a',
      onProgress: () => {
        throw new Error('the bar is broken')
      },
    })
    expect(file.size).toBe(10)
  })

  test('a refused upload lets go of its stream', async () => {
    const { server, files } = await start()
    server.trap('quota_full')
    let cancelled = false
    const web = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(TEN),
      cancel: () => {
        cancelled = true
      },
    })
    const node = Readable.from([TEN])
    const generator = chunked(TEN, 3)
    for (const source of [web, node, generator]) {
      expect((await refusalOf(files.upload(source, { file_name: 'a', file_size: 10 }))).kind).toBe('over_plan')
    }
    await Bun.sleep(20)
    expect([cancelled, node.destroyed, (await generator.next()).done]).toEqual([true, true, true])
  })
})

/* Letters in them, so that capitals differ. */
const [ABLE, BAKER] = ['abcdef00-0000-4000-8000-00000000000a', 'abcdef00-0000-4000-8000-00000000000b'] as const

describe('a uuid in capitals', () => {
  const shelf: StartOptions = {
    ...SHELF,
    fields: { leads: [{ id: 500, type: 'file', name: 'Contract' }] },
    drive: {
      files: [
        { uuid: ABLE, name: 'able.txt' },
        { uuid: BAKER, name: 'baker.txt' },
      ],
    },
  }

  test('finds, changes and removes the file it names', async () => {
    const { files } = await start(shelf)
    const [able, baker] = [ABLE.toUpperCase(), BAKER.toUpperCase()]
    expect([...(await files.byUuids([able, BAKER])).keys()]).toEqual([BAKER, ABLE])
    expect((await files.get(able))?.name).toBe('able')
    expect((await namesOf(files.pages({ uuid: [able] }))).length).toBe(1)
    const version = await files.upload(FOUR, { file_name: 'able.txt', file_uuid: able })
    const [, first] = (await files.versions(able)) ?? []
    expect(version.uuid).toBe(ABLE)
    expect((await files.update(able, { version_uuid: first!.uuid.toUpperCase() })).size).toBe(1)
    await files.remove(baker)
    expect(await files.get(BAKER)).toBeNull()
    expect((await files.restore([baker])).map((file) => file.uuid)).toEqual([BAKER])
  })

  test('ties, unties and fills a field, as the API would not of itself', async () => {
    const { amo, files } = await start(shelf)
    const card = createFiles(amo.with({ attempts: 1 })).of('leads', 10)
    await card.attach([ABLE.toUpperCase()])
    expect((await files.links(ABLE.toUpperCase())).map(({ id }) => id)).toEqual([10])
    expect([...(await files.linksOf([ABLE.toUpperCase()])).keys()]).toEqual([ABLE])
    await card.detach([ABLE.toUpperCase()])
    expect(await card.all()).toEqual([])
    await amo.leads.update(10, { fields: { 500: fileValue(ABLE.toUpperCase()) } })
    expect((await amo.leads.get(10))?.custom_fields_values?.[0]?.values[0]?.value).toMatchObject({
      file_uuid: ABLE,
      file_name: 'able.txt',
    })
  })
})

const faultOf = async (asking: Promise<unknown>) => {
  const { kind, faults } = await refusalOf(asking)
  return `${kind} ${faults.map(({ code }) => code).join()}`
}

describe('what amo has ignored is seen', () => {
  const day = 86_400
  const today = Math.floor(Date.now() / 1000)
  const file = (name: string, content: string, created_at: number) => ({ name, content, created_at })

  test('by every part of a filter that a file can show', async () => {
    const { server, files } = await start({
      drive: { files: [file('a.txt', 'abcd', today - 500 * day), file('b.txt', 'abcde', today - 400 * day)] },
    })
    /* The second was changed long after it was made: by `created_at` it is old, by `updated_at` new. */
    for (const record of server.world.drive.files.values()) record.updated_at = today
    server.trap('filters_ignored')
    const unmet: Parameters<Files['pages']>[0][] = [
      { source_id: 5 },
      { deleted: true },
      { size: { to: 1 } },
      { size: { from: 1, unit: 100 } },
      { date: { from: today - day } },
      { date: { to: 1 } },
      { date: { type: 'updated_at', to: today - 100 * day } },
      { created_by: [999] },
      { updated_by: [999] },
      { date: { date_preset: 'yesterday' } },
      { date: { date_preset: 'year' } },
    ]
    for (const filter of unmet) {
      expect(await faultOf(namesOf(files.pages(filter)))).toBe('unavailable filter_ignored')
    }
  })

  test('in a count and in the room files take, which look like any other number', async () => {
    /* The client holds a preset against the real clock, so these files are old by it on any day. */
    const { server, files } = await start({
      drive: { files: [file('offer.pdf', 'aaaaaaaaaa', today - 40 * day), file('photo.jpg', 'bb', today - 40 * day)] },
    })
    expect([await files.count({ name: 'offer.pdf' }), (await files.quota({ name: 'offer.pdf' })).used]).toEqual([1, 10])
    server.trap('filters_ignored')
    expect(await faultOf(files.count({ name: 'none.pdf' }))).toBe('unavailable filter_ignored')
    expect(await faultOf(files.quota({ extensions: ['zip'] }))).toBe('unavailable filter_ignored')
    expect(await faultOf(files.count({ date: { date_preset: 'tomorrow', type: 'created_at' } }))).toBe(
      'unavailable filter_ignored',
    )
    /* Nothing is filtered, so nothing is to be looked at. */
    expect(await files.count({ deleted: false })).toBe(2)
  })

  test('a preset finds what it should, a robot is 0 and a client -1', async () => {
    const { files } = await start({
      drive: {
        files: [
          { name: 'bot.txt', created_by: { id: 7, type: 'bot' } },
          { name: 'client.txt', created_by: { id: 9, type: 'external' } },
          { name: 'old.txt', created_at: today - 40 * day },
        ],
      },
    })
    expect(await namesOf(files.pages({ created_by: [0] }))).toEqual(['bot'])
    expect(await namesOf(files.pages({ updated_by: [-1] }))).toEqual(['client'])
    expect((await namesOf(files.pages({ date: { date_preset: 'day' } }))).toSorted()).toEqual(['bot', 'client'])
    expect((await namesOf(files.pages({ date: { date_preset: 'last_6_month' } }))).at(-1)).toBe('old')
  })

  test('an extension with a dot would find nothing and is refused', async () => {
    const { server, files } = await start(SHELF)
    expect((await refusalOf(namesOf(files.pages({ extensions: ['.pdf'] })))).kind).toBe('invalid')
    expect(server.requests).toEqual([])
  })
})

const uuidOf = (place: number) => `00000000-0000-4000-8000-${String(place).padStart(12, '0')}`
const many = (count: number) => Array.from({ length: count }, (_, place) => uuidOf(place))
const seeded = (count: number) => ({
  drive: { files: many(count).map((uuid, place) => ({ uuid, name: `${place}.txt` })) },
})

describe('more than one request holds', () => {
  test('uuids go 250 at a time, each once', async () => {
    const { server, files } = await start(seeded(600))
    const all = many(600)
    expect((await files.byUuids([...all, ...all])).size).toBe(600)
    await files.removeMany([...all, ...all])
    expect(server.requests.filter(({ method }) => method === 'DELETE').length).toBe(3)
    expect((await files.restore(all)).length).toBe(600)
  })

  test('a later request that fails does not say that nothing was done', async () => {
    const second: Way = (fetch) => {
      let deletions = 0
      return async (url, init) => (init.method === 'DELETE' && (deletions += 1) > 1 ? tooMany() : fetch(url, init))
    }
    const { server, amo } = await start(seeded(300), {}, second)
    const refusal = await refusalOf(createFiles(amo.with({ attempts: 1 })).removeMany(many(300)))
    expect([refusal.kind, refusal.faults]).toEqual(['unknown_outcome', [{ path: 'uuids', code: 'not_all' }]])
    expect([...server.world.drive.files.values()].filter((each) => each.deleted_at !== null).length).toBe(250)
  })

  test('a 202 to a removal or a restore promises nothing', async () => {
    const { server, files } = await start(SHELF)
    server.trap('accepted_202', { on: 'DELETE /v1.0/files' })
    server.trap('accepted_202', { on: 'POST /v1.0/files/restore' })
    expect((await refusalOf(files.remove(OFFER))).kind).toBe('unknown_outcome')
    expect((await refusalOf(files.restore([OLD]))).kind).toBe('unknown_outcome')
  })
})

describe('the address of Drive', () => {
  test('the key goes only to a host of amo over https, or to this machine', async () => {
    const refused = ['http://drive-a.amocrm.ru', 'https://drive.example.com', 'https://drive.amocrm.ru.example.com']
    for (const drive_url of refused) {
      const { files, hosts } = await start({ account: { drive_url } })
      expect(await faultOf(files.count())).toBe('unavailable not_amo')
      expect([...hosts]).toEqual(['https://example.amocrm.ru'])
    }
    const { files, hosts } = await start({ account: { drive_url: 'https://drive-b.kommo.com' } })
    expect(await files.count()).toBe(0)
    expect([...hosts]).toContain('https://drive-b.kommo.com')
  })

  test('an account without one is a failure that says so', async () => {
    const { files } = await start({ account: { drive_url: '' } })
    expect(await faultOf(files.count())).toBe('unavailable missing')
  })

  test('Drive takes no turn of the budget of the account', async () => {
    let turns = 0
    const { files } = await start(SHELF, {
      budget: {
        turn: async () => {
          turns += 1
          return 0
        },
        limited: () => undefined,
      },
    })
    await files.quota()
    await files.quota()
    await files.quota()
    /* The account itself, once. */
    expect(turns).toBe(1)
  })
})

describe('a piece of a file', () => {
  const LATER = 100
  /* The link gives the bytes itself in the first minute, later the storage behind it does. */
  test.each([
    [0, 'film.mp4', 'video/mp4'],
    [LATER, 'film.mp4', 'video/mp4'],
    [0, 'list.txt', 'text/plain'],
  ])('comes alone, with its place in the whole (%d s after the upload, %s)', async (age, file_name, content_type) => {
    let now = 1_800_000_000
    const { server, files } = await start({ now: () => now })
    const file = await files.upload(TEN, { file_name, content_type })
    now += age
    const piece = async (range: Piece) => {
      const response = await files.download(file, { range })
      return [response?.status, response?.headers.get('content-range'), await text(response)]
    }
    expect(await piece({ from: 2, to: 4 })).toEqual([206, 'bytes 2-4/10', '234'])
    expect(await piece({ from: 0, to: 0 })).toEqual([206, 'bytes 0-0/10', '0'])
    expect(await piece({ from: 7 })).toEqual([206, 'bytes 7-9/10', '789'])
    expect(await piece({ from: 7, to: 99 })).toEqual([206, 'bytes 7-9/10', '789'])
    expect(await piece({ last: 3 })).toEqual([206, 'bytes 7-9/10', '789'])
    expect(await piece({ last: 99 })).toEqual([206, 'bytes 0-9/10', '0123456789'])
    expect(server.requests.at(-1)?.path.startsWith('/storage/')).toBe(age === LATER)
    /* Asked once: no repeat brings bytes the file does not have. */
    server.requests.length = 0
    const beyond = await refusalOf(files.download(file, { range: { from: 10 } }))
    expect([beyond.kind, beyond.status, beyond.faults]).toEqual([
      'invalid',
      416,
      [{ path: 'range', code: 'out_of_file' }],
    ])
    expect(server.requests).toHaveLength(age === LATER ? 2 : 1)
    expect(await text(await files.download(file))).toBe('0123456789')
    await files.remove(file.uuid)
    expect(await files.download(file, { range: { from: 2 } })).toBeNull()
  })

  test('the whole file is not handed over as a piece, and is not read', async () => {
    let isCancelled = false
    const deaf: Way = (fetch) => async (url, init) => {
      const response = await fetch(url, { ...init, headers: { ...(init.headers as object), range: '' } })
      if (!url.includes('/download/')) return response
      const body = new ReadableStream({ pull: (to) => to.enqueue(FOUR), cancel: () => void (isCancelled = true) })
      return new Response(body, response)
    }
    const { files } = await start({}, {}, deaf)
    const file = await files.upload(TEN, { file_name: 'film.mp4' })
    expect(await faultOf(files.download(file, { range: { from: 2 } }))).toBe('unavailable range_ignored')
    expect(isCancelled).toBeTrue()
  })

  test('a piece that is none is refused before anything is asked', async () => {
    const { server, files } = await start(SHELF)
    const offer = (await files.get(OFFER))!
    server.requests.length = 0
    const wrong = [{ from: 5, to: 4 }, { from: -1 }, { from: 1.5 }, { last: 0 }, { to: 3 }, {}, { from: 1, last: 2 }]
    for (const range of wrong) {
      expect((await refusalOf(files.download(offer, { range: range as Piece }))).kind).toBe('invalid')
    }
    expect(server.requests).toEqual([])
  })
})

describe('downloads and parts', () => {
  test('a page put in place of a file is not handed over as it', async () => {
    const { server, files } = await start(SHELF)
    const file = await files.get(OFFER)
    server.trap('html')
    expect(await faultOf(files.download(file!))).toBe('unavailable not_a_file')
  })

  test('no key goes with a link or a part', async () => {
    const keys: string[] = []
    const watched: Way = (fetch) => async (url, init) => {
      if (/\/(?:upload|download|storage)\//.test(url)) keys.push(new Headers(init.headers).get('authorization') ?? '-')
      return fetch(url, init)
    }
    const { files } = await start(SHELF, {}, watched)
    await files.download(await files.upload(FOUR, { file_name: 'a' }))
    expect(keys).toEqual(['-', '-'])
  })

  test('a part that is redirected is not sent on', async () => {
    const paths: string[] = []
    const elsewhere = other((request) => {
      const { pathname } = new URL(request.url)
      paths.push(pathname)
      return pathname === '/part' ? Response.redirect('/elsewhere', 307) : new Response('{}')
    })
    const away: Way = (fetch) => async (url, init) =>
      url.includes('/upload/') ? globalThis.fetch(`${elsewhere}/part`, init) : fetch(url, init)
    const { amo } = await start({}, {}, away)
    const refusal = await refusalOf(createFiles(amo.with({ attempts: 1 })).upload(TEN, { file_name: 'a' }))
    expect([refusal.kind, paths]).toEqual(['unknown_outcome', ['/part']])
  })

  test('a long download outlives the limit of an attempt', async () => {
    const slow = other(() => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          await Bun.sleep(500)
          controller.enqueue(FOUR)
          controller.close()
        },
      })
      return new Response(body, { headers: { 'content-disposition': 'attachment' } })
    })
    const amo = clientOf({ fetch: (url, init) => fetch(url, init) })
    const response = await createFiles(amo.with({ timeoutsMs: [200], attempts: 1 })).download(`${slow}/file`)
    expect(await text(response)).toBe('0123')
  })

  test('the caller may end a download that is being read', async () => {
    const endless = other(
      () =>
        new Response(new ReadableStream({ pull: () => Bun.sleep(5000) }), {
          headers: { 'content-disposition': 'attachment' },
        }),
    )
    const mine = new AbortController()
    const amo = clientOf({ fetch: (url, init) => fetch(url, init) })
    const response = await createFiles(amo.with({ signal: mine.signal })).download(`${endless}/a`)
    setTimeout(() => mine.abort(new Error('my own reason')), 100)
    await expect(response!.text()).rejects.toThrow()
  })

  test('a download without an answer ends, and the caller may give up sooner', async () => {
    const silent = other(() => new Promise<Response>(() => undefined))
    const amo = clientOf({ fetch: (url, init) => fetch(url, init) })
    const refusal = await refusalOf(createFiles(amo.with({ timeoutsMs: [200], attempts: 1 })).download(`${silent}/a`))
    expect([refusal.kind, refusal.reason]).toEqual(['unavailable', 'TimeoutError'])
    const mine = new AbortController()
    setTimeout(() => mine.abort(new Error('my own reason')), 100)
    await expect(createFiles(amo.with({ signal: mine.signal })).download(`${silent}/a`)).rejects.toThrow(
      'my own reason',
    )
  })

  test('what is no link is refused without asking', async () => {
    const { server, files } = await start(SHELF)
    expect((await refusalOf(files.download('no address'))).kind).toBe('invalid')
    expect(server.requests).toEqual([])
  })
})

describe('the ties of a card', () => {
  const held: StartOptions = {
    leads: [{ id: 10 }],
    drive: { files: many(300).map((uuid) => ({ uuid, name: 'a', cards: [{ entity: 'leads' as const, id: 10 }] })) },
  }

  test('a list that never goes further down is a failure', async () => {
    const { server, files } = await start(held)
    server.trap('same_page', { on: 'GET /api/v4/{card}/{id}/files' })
    expect(await faultOf(files.of('leads', 10).all())).toBe('unavailable same_page')
  })

  test('a short page in the middle does not end the list', async () => {
    const { server, files } = await start(held)
    server.trap('short_page', { on: 'GET /api/v4/{card}/{id}/files' })
    expect((await files.of('leads', 10).all()).length).toBe(300)
  })

  test('a tie nobody can read is not left out of all of them', async () => {
    const { server, files } = await start(held)
    server.trap('bad_element', { on: 'GET /api/v4/{card}/{id}/files' })
    expect(await faultOf(files.of('leads', 10).all())).toBe('unavailable unreadable')
  })

  test('the cards of more files than amo takes at once', async () => {
    const { files } = await start(held)
    expect((await files.linksOf(many(300))).size).toBe(300)
  })

  test('nothing to tie or untie sends nothing', async () => {
    const { server, files } = await start(held)
    await files.of('leads', 10).attach([])
    await files.of('leads', 10).detach([])
    expect(server.requests).toEqual([])
  })

  test('once amo has taken the request, every failure is unknown_outcome', async () => {
    const { server, amo } = await start(SHELF)
    server.trap('unavailable', { on: 'GET /api/v4/{card}/{id}/files' })
    const refusal = await refusalOf(
      createFiles(amo.with({ attempts: 1 }))
        .of('leads', 10)
        .attach([OFFER]),
    )
    expect([refusal.kind, refusal.reason]).toEqual(['unknown_outcome', 'unavailable'])
  })

  test('the pauses of a test’s own hold wherever a work with files is repeated', async () => {
    /* A tie read again, a last part sent again, a new session, a file the list does not show: 4.3 s each by default. */
    const hidden: Way = (fetch) => {
      const lossy = losing(1)(fetch)
      return async (url, init) =>
        url.includes('/v1.0/files?') ? new Response(null, { status: 204 }) : lossy(url, init)
    }
    const cases: [Way | undefined, TrapName | undefined, TrapOn, (files: Files) => Promise<unknown>][] = [
      [undefined, 'accepted_202', 'PUT /api/v4/{card}/{id}/files', (files) => files.of('leads', 10).attach([OFFER])],
      [undefined, 'unavailable', 'POST /upload/{session_token}', (files) => files.upload(FOUR, { file_name: 'a' })],
      [undefined, 'unavailable', 'POST /v1.0/sessions', (files) => files.upload(TEN, { file_name: 'a' })],
      [hidden, undefined, '*', (files) => files.upload(FOUR, { file_name: 'a' })],
    ]
    for (const [way, trap, on, work] of cases) {
      const { server, amo } = await start(SHELF, { pausesMs: [0] }, way)
      if (trap) server.trap(trap, { on })
      const before = performance.now()
      expect((await refusalOf(work(createFiles(amo)))).kind).toBe('unknown_outcome')
      expect(performance.now() - before).toBeLessThan(1000)
    }
  })

  test('a deadline that comes while the card is read again is heard at once', async () => {
    const { server, amo } = await start(SHELF)
    server.trap('accepted_202', { on: 'PUT /api/v4/{card}/{id}/files' })
    /* During the third pause, of 3 seconds. */
    const signal = AbortSignal.timeout(1600)
    const before = performance.now()
    const refusal = await refusalOf(createFiles(amo.with({ signal })).of('leads', 10).attach([OFFER]))
    expect(refusal.kind).toBe('unknown_outcome')
    expect(performance.now() - before).toBeLessThan(3000)
  })
})
