import { z } from '#zod'

import { readAll, readBody, readList } from '../answers.ts'
import { type Budget, createBudget } from '../budget.ts'
import type { Amo } from '../client.ts'
import { AmoError, isAmoError } from '../errors.ts'
import type { FieldInput } from '../fields.ts'
import { seconds } from '../inputs.ts'
import { reasonOf } from '../never-sent.ts'
import { everyOf, type ListRequest, type Page, pagesOf } from '../pages.ts'
import { checked, getNamed, writeOne } from '../requests.ts'
import type { Parts, Tokens, Transport } from '../transport.ts'
import { type CardFiles, cardFiles, type FilesOf, type LinkedCard, linksOfMany, linksOfOne } from './cards.ts'
import {
  type DriveFile,
  driveFileShape,
  type DriveVersion,
  driveVersionShape,
  type Space,
  spaceShape,
  uuidShape,
} from './shapes.ts'
import {
  type FileSource,
  openSession,
  type SessionInput,
  upload,
  type UploadOptions,
  type UploadSession,
} from './upload.ts'

export type { CardFile, CardFiles, FilesOf, LinkedCard } from './cards.ts'
export type { DriveFile, DriveVersion, Space } from './shapes.ts'
export type { FileSource, SessionInput, UploadOptions, UploadSession } from './upload.ts'

/* AMO DRIVE: the files of an account. Another host, whose address the account tells (`drive_url`), with no limit we have
   met and none of its requests among the seven a second of the API. It asks of the key the right `files`, deleting also
   `files_delete`; without it the failure is `forbidden` with the `scopes` of the key. */

const PRESETS = [
  'day',
  'tomorrow',
  'yesterday',
  'week',
  'previous_week',
  'next_week',
  'month',
  'next_month',
  'previous_month',
  'quarter',
  'previous_quarter',
  'next_quarter',
  'last_3_days',
  'next_3_days',
  'last_6_month',
  'year',
] as const

/* How many days back and ahead of now a file of each preset can lie at most, with room for the time zone of the account and
   for how amo cuts weeks and months: enough to see that amo has ignored the preset. */
const PRESET_DAYS: Record<(typeof PRESETS)[number], readonly [back: number, ahead: number]> = {
  day: [2, 2],
  tomorrow: [1, 3],
  yesterday: [3, 1],
  week: [8, 8],
  previous_week: [16, 1],
  next_week: [1, 16],
  month: [32, 32],
  next_month: [1, 64],
  previous_month: [64, 1],
  quarter: [94, 94],
  previous_quarter: [187, 1],
  next_quarter: [1, 187],
  last_3_days: [5, 2],
  next_3_days: [2, 5],
  last_6_month: [195, 2],
  year: [368, 368],
}
const DAY_S = 86_400

const text = z.string().min(1)
const actor = z.int().min(-1)
/* A person, or several of them: read as a list in any case. */
const oneOrMany = z.union([actor.transform((one) => [one]), z.array(actor).readonly()])
const bytes = z.int().positive()
/* What follows the last dot of a name: with a dot it would find nothing, in silence. */
const extensionShape = z.string().regex(/^[^.]+$/u)
/* A download link, or that of a preview. */
const link = z.url().regex(/^https?:/iu)

const byte = z.int().nonnegative()
const pieceShape = z.union([
  z
    .strictObject({ from: byte, to: byte.optional() })
    .refine(({ from, to }) => to === undefined || to >= from, { path: ['to'] }),
  z.strictObject({ last: bytes }),
])
/** Both ends included, counted from 0; without `to` to the end of the file, which a `to` beyond it means too. Or the `last` so
 *  many bytes. */
export type Piece = z.input<typeof pieceShape>
const headerOf = (piece: z.output<typeof pieceShape>): string =>
  'last' in piece ? `bytes=-${piece.last}` : `bytes=${piece.from}-${piece.to ?? ''}`

/* A nought or an empty text would be left out by amo, and everything found. */
const filterShape = z.strictObject({
  uuid: z.array(uuidShape).readonly().optional(),
  /** The whole name with the extension, case and all. */
  name: text.optional(),
  /** A part of the name, or of the name of a card the file is tied to. */
  term: text.optional(),
  /** Without the dot, in any case of letters. */
  extensions: z.array(extensionShape).readonly().optional(),
  source_id: z.int().positive().optional(),
  /** The bin instead of what is kept. */
  deleted: z.boolean().optional(),
  /** Both ends included; `unit` is how many bytes one step of them is. */
  size: z
    .strictObject({ from: z.int().nonnegative().optional(), to: bytes.optional(), unit: bytes.optional() })
    .optional(),
  /** Both ends included, seconds; `type` is `created_at` by default. */
  date: z
    .strictObject({
      type: z.enum(['created_at', 'updated_at']).optional(),
      from: seconds.optional(),
      to: seconds.optional(),
      date_preset: z.enum(PRESETS).optional(),
    })
    .optional(),
  /** Who put it: the id of a person, -1 a client, 0 a robot. */
  created_by: oneOrMany.optional(),
  updated_by: oneOrMany.optional(),
})
export type FileFilter = z.input<typeof filterShape>

const change = z.union([
  /** Without the extension, which stays: a name with one gets it twice. */
  z.strictObject({ name: z.string().min(1).max(256) }),
  /** A version of this very file (`versions`) becomes the main one, with its name. amo answers 500 to a foreign one. */
  z.strictObject({ version_uuid: uuidShape }),
])
export type FileChange = z.input<typeof change>

export interface Files {
  /** A new file, or with `file_uuid` a new version. See `upload.ts` for what a silence costs. amo ties it to nothing. */
  upload: (source: FileSource, options?: UploadOptions) => Promise<DriveFile>
  /** Opens an upload for somebody else to make: see `openSession` in `upload.ts`. */
  session: (input: SessionInput) => Promise<UploadSession>
  /** `null`: there is no such file, or it lies in the bin. */
  get: (uuid: string) => Promise<DriveFile | null>
  /** By their uuids; whoever is not in the map is not there, or lies in the bin. The keys are amo's own, in lower case. */
  byUuids: (uuids: readonly string[]) => Promise<Map<string, DriveFile>>
  /** The latest first, always: amo takes no order. A file added meanwhile shifts the pages by one, and so does a removal:
   *  **remove only after the walk**, or files are passed over in silence. `page`: that one alone, by one request; it comes
   *  also when nothing on it is what was asked (`count` tells how many there were), an empty one does not. */
  pages: (filter?: FileFilter & { page?: number }) => AsyncGenerator<Page<DriveFile>, void, void>
  /** With a filter it is two requests: a count of everything looks like any other, so the files of the filter are looked
   *  at first (and so before `quota`). */
  count: (filter?: FileFilter) => Promise<number>
  /** The room of the account. With a filter `used` is what the files it finds take, of each its main version. **The key of
   *  an integration is not stopped at the limit**, only the person's page is: compare the two yourself where that matters. */
  quota: (filter?: FileFilter) => Promise<Space>
  /** `null`: there is no such file, or it lies in the bin. */
  versions: (uuid: string) => Promise<DriveVersion[] | null>
  update: (uuid: string, changed: FileChange) => Promise<DriveFile>
  /** To the bin, for 30 days. amo says the same of a file that was never there. */
  remove: (uuid: string) => Promise<void>
  /** 250 a request; `unknown_outcome` when a later one fails. The same call again is safe. */
  removeMany: (uuids: readonly string[]) => Promise<void>
  /** Out of the bin; resolves with those that were in it. */
  restore: (uuids: readonly string[]) => Promise<DriveFile[]>
  /**
   * The bytes, as a `Response` to read or pipe; `null`: the file is gone. Takes a file, a version or a link (also of a
   * preview). No key goes with it: **the link itself opens the file** to whoever has it, as long as the file is kept. amo
   * answers it with the bytes in the first minute and later with 301 to a storage address that lives 48 hours, and lives
   * on for them after the file is deleted.
   *
   * With `range` only that piece of it, which a player asks for: a 206 whose `content-range` names the piece and the size of
   * the whole. A piece that begins beyond the end is `invalid`, `out_of_file`. **Another version may become the main one
   * between two pieces**: take the pieces of one version from its own link (`_links.download_version.href`).
   */
  download: (
    file: string | { _links: { download: { href: string } } },
    options?: { range?: Piece },
  ) => Promise<Response | null>
  /** The files of one card. */
  of: (entity: FilesOf, id: number) => CardFiles
  /** The cards a file is tied to. */
  links: (uuid: string) => Promise<LinkedCard[]>
  /** The same of many files at once; a file without cards is not in the map. */
  linksOf: (uuids: readonly string[]) => Promise<Map<string, LinkedCard[]>>
}

/** The value of a field of the type `file`: one file, `fields: { 501: fileValue(file) }`, `null` clears it. amo takes the
 *  name, size and main version from the file itself; it also takes a uuid of no file, in silence. */
export const fileValue = (file: string | Pick<DriveFile, 'uuid'>): FieldInput => [
  /* In capitals amo keeps it as a file it does not know. */
  { value: { file_uuid: (typeof file === 'string' ? file : file.uuid).toLowerCase() } },
]

const ACCOUNT = 'GET /api/v4/account'
const LIST = 'GET /v1.0/files'
const ONE = 'GET /v1.0/files/{file_uuid}'
const EDIT = 'PATCH /v1.0/files/{file_uuid}'
const VERSIONS = 'GET /v1.0/files/{file_uuid}/versions'
const DELETE = 'DELETE /v1.0/files'
const RESTORE = 'POST /v1.0/files/restore'
const COUNT = 'GET /v1.0/files/count'
const STATS = 'GET /v1.0/files/stats'
/* Not a method of any reference: the link of a model, followed. */
const DOWNLOAD = 'GET /download/{file}'

/* The hosts of amo, and this machine, where the test server stands. */
const AMO_HOST = /^[a-z\d-]+\.(?:amocrm\.ru|amocrm\.com|kommo\.com)$/u
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/u

/* amo gives no more to a page, and 50 to whoever asks for more. It deletes and restores 500 at once and refuses 501. */
const AT_ONCE = 250
/* So many files of a filter are looked at before they are counted. */
const LOOKED_AT = 50

const counted = z.object({ count: z.int().nonnegative() })
const response = z.custom<Response>((value) => typeof value === 'object' && value !== null && 'arrayBuffer' in value)

function queryOf(filter: z.output<typeof filterShape>): NonNullable<Parts['query']> {
  const { uuid, name, term, extensions, source_id, deleted, size, date, created_by, updated_by } = filter
  return {
    /* amo obeys only this spelling: `filter[uuid][]` it ignores and gives every file of the account. */
    'filter[uuid]': uuid?.join(','),
    'filter[name]': name,
    'filter[term]': term,
    'filter[extensions][]': extensions,
    'filter[source_id]': source_id,
    /* Its presence is what counts: `0` asks for the bin too. */
    'filter[deleted]': deleted === true ? 1 : undefined,
    'filter[size][unit]': size?.unit,
    'filter[size][from]': size?.from,
    'filter[size][to]': size?.to,
    'filter[date][type]': date?.type,
    'filter[date][from]': date?.from,
    'filter[date][to]': date?.to,
    'filter[date][date_preset]': date?.date_preset,
    'filter[created_by][]': created_by,
    'filter[updated_by][]': updated_by,
  }
}

/* amo joins the uuids into one value, so an empty list would not be seen as one. */
const isNothing = ({ uuid, extensions, created_by, updated_by }: z.output<typeof filterShape>): boolean =>
  [uuid, extensions, created_by, updated_by].some((list) => list?.length === 0)

const fullName = ({ name, metadata }: DriveFile): string =>
  metadata?.extension ? `${name}.${metadata.extension}` : name

const isBy = (wanted: readonly number[] | undefined, author: DriveFile['created_by']): boolean =>
  wanted === undefined ||
  author == null ||
  wanted.includes(author.id) ||
  (author.type === 'external' && wanted.includes(-1)) ||
  (author.type === 'bot' && wanted.includes(0))

/** Does the file answer what was asked? A term is the one thing it cannot show. */
function fitting(filter: z.output<typeof filterShape>): (file: DriveFile) => boolean {
  const { name, source_id, deleted = false, size, date, created_by, updated_by } = filter
  const uuids = filter.uuid && new Set(filter.uuid)
  const extensions = filter.extensions && new Set(filter.extensions.map((extension) => extension.toLowerCase()))
  const unit = size?.unit ?? 1
  const preset = date?.date_preset && PRESET_DAYS[date.date_preset]
  return (file) => {
    const at = date?.type === 'updated_at' ? file.updated_at : file.created_at
    const now = Date.now() / 1000
    return (
      (uuids?.has(file.uuid) ?? true) &&
      (name === undefined || name === fullName(file)) &&
      (extensions?.has((file.metadata?.extension ?? '').toLowerCase()) ?? true) &&
      (preset === undefined || (at >= now - preset[0] * DAY_S && at <= now + preset[1] * DAY_S)) &&
      (source_id === undefined || file.source_id === source_id) &&
      file.is_trashed === deleted &&
      file.size >= (size?.from ?? 0) * unit &&
      file.size <= (size?.to === undefined ? file.size : size.to * unit) &&
      at >= (date?.from ?? at) &&
      at <= (date?.to ?? at) &&
      isBy(created_by, file.created_by) &&
      isBy(updated_by, file.updated_by)
    )
  }
}

const listOf = (filter: z.output<typeof filterShape>): ListRequest<DriveFile> => ({
  operation: LIST,
  key: 'files',
  shape: driveFileShape,
  parts: { query: queryOf(filter) },
  fits: fitting(filter),
})

/* A count or a sum of every file looks like any other, so the files of the same filter are looked at first. */
async function mustBeFiltered(host: Transport, filter: z.output<typeof filterShape>): Promise<void> {
  if (Object.values(queryOf(filter)).every((value) => value === undefined)) return
  const fits = fitting(filter)
  const request = { ...listOf(filter), limit: LOOKED_AT, fits: undefined }
  for await (const { items } of pagesOf(host, request)) {
    if (items.length === 0 || !items.every((file) => fits(file))) {
      const faults = [{ path: '_embedded.files', code: 'filter_ignored' }]
      throw new AmoError('unavailable', { operation: LIST, faults })
    }
    return
  }
}

/** What a session that has filled up may have made: the files of its name and size, not older than the upload. */
async function madeSince(host: Transport, asked: SessionInput, since: number): Promise<DriveFile[]> {
  const { file_name, file_size, file_uuid } = asked
  const isSuch = (file: DriveFile) =>
    file.size === file_size && fullName(file) === file_name && file.updated_at >= since
  if (file_uuid !== undefined) {
    const file = await getNamed(host, ONE, driveFileShape, { path: { file_uuid } })
    return file && isSuch(file) ? [file] : []
  }
  const filter = { date: { from: since }, size: { from: file_size, to: file_size } }
  const found: DriveFile[] = []
  for await (const { items } of pagesOf(host, listOf(filter))) found.push(...items.filter(isSuch))
  return found
}

const pathOf = (operation: string, file: string) => ({ file_uuid: checked(operation, uuidShape, file) })

/** The uuids, checked, in pieces amo takes. */
function pieces(operation: string, uuids: readonly string[]): string[][] {
  const all = [...new Set(checked(operation, z.array(uuidShape).readonly(), uuids))]
  return Array.from({ length: Math.ceil(all.length / AT_ONCE) }, (_, at) => all.slice(at * AT_ONCE, (at + 1) * AT_ONCE))
}

/** One request for each piece, one after another. Once one is done, no failure may say that nothing was. */
async function inPieces<T>(
  operation: string,
  lists: string[][],
  send: (body: { uuid: string }[]) => Promise<T>,
): Promise<T[]> {
  const done: T[] = []
  for (const list of lists) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one request after another: what has gone stays gone
      done.push(await send(list.map((each) => ({ uuid: each }))))
    } catch (error) {
      if (done.length === 0) throw error
      const reason = isAmoError(error) ? error.kind : reasonOf(error)
      throw new AmoError('unknown_outcome', { operation, reason, faults: [{ path: 'uuids', code: 'not_all' }] })
    }
  }
  return done
}

export interface FilesOptions {
  /** Drive has a limit of its own, if any: by default its requests are held back only after a 429. */
  budget?: Budget
  /** In amo's own page: the token Drive takes there instead of a key, see `files` of `/page`. */
  pageToken?: Tokens
}

/* Not `URL.parse`: the oldest browsers of amo's employees have none. */
function addressOf(address: string): URL | undefined {
  try {
    return new URL(address)
  } catch {
    return undefined
  }
}

export function createFiles(
  amo: Pick<Amo, 'transport' | 'directory'>,
  { budget = createBudget({ perSecond: 1000 }), pageToken }: FilesOptions = {},
): Files {
  const own = pageToken && { tokens: pageToken, keyHeader: 'x-auth-token' }

  async function drive(): Promise<Transport> {
    const { drive_url } = await amo.directory.account()
    const url = addressOf(drive_url ?? '')
    /* The key goes to that address: only a host of amo over https, and this machine, where the test server stands. */
    if (!url || !(LOOPBACK.test(url.hostname) || (url.protocol === 'https:' && AMO_HOST.test(url.hostname)))) {
      const code = drive_url ? 'not_amo' : 'missing'
      throw new AmoError('unavailable', { operation: ACCOUNT, faults: [{ path: 'drive_url', code }] })
    }
    return amo.transport.with({ origin: url.origin, budget, scope: 'files', ...own })
  }

  async function* pages({ page, ...input }: FileFilter & { page?: number } = {}): AsyncGenerator<
    Page<DriveFile>,
    void,
    void
  > {
    const filter = checked(LIST, filterShape, input)
    if (isNothing(filter)) return
    yield* pagesOf(await drive(), { ...listOf(filter), page })
  }

  async function get(uuid: string): Promise<DriveFile | null> {
    const path = pathOf(ONE, uuid)
    return getNamed(await drive(), ONE, driveFileShape, { path })
  }

  async function removeMany(uuids: readonly string[]): Promise<void> {
    const lists = pieces(DELETE, uuids)
    if (lists.length === 0) return
    const host = await drive()
    await inPieces(DELETE, lists, async (body) => {
      const { status } = await host.send(DELETE, { body })
      /* 202 would only promise. */
      if (status === 202) throw new AmoError('unknown_outcome', { operation: DELETE, status })
    })
  }

  return {
    async upload(source, options = {}) {
      const host = await drive()
      return upload(host, source, options, (asked, since) => madeSince(host, asked, since))
    },
    async session(input) {
      return openSession(await drive(), input)
    },
    get,
    async byUuids(uuids) {
      const found = new Map<string, DriveFile>()
      const lists = pieces(LIST, uuids)
      if (lists.length === 0) return found
      const host = await drive()
      for (const uuid of lists) {
        // oxlint-disable-next-line no-await-in-loop -- one request after another, not a burst of them
        for (const file of await everyOf(host, listOf({ uuid }))) found.set(file.uuid, file)
      }
      return found
    },
    pages,
    async count(input = {}) {
      const filter = checked(COUNT, filterShape, input)
      if (isNothing(filter)) return 0
      const host = await drive()
      await mustBeFiltered(host, filter)
      return readBody(counted, COUNT, await host.send(COUNT, { query: queryOf(filter) })).count
    },
    async quota(input = {}) {
      const filter = checked(STATS, filterShape, input)
      const host = await drive()
      const nothing = isNothing(filter)
      if (!nothing) await mustBeFiltered(host, filter)
      const query = nothing ? {} : queryOf(filter)
      const space = readBody(spaceShape, STATS, await host.send(STATS, { query }))
      /* Nobody asked for takes no room. */
      return nothing ? { ...space, used: 0 } : space
    },
    async versions(uuid) {
      const path = pathOf(VERSIONS, uuid)
      const host = await drive()
      try {
        const answer = await host.send(VERSIONS, { path })
        const { elements } = readList('versions', VERSIONS, answer)
        return readAll(driveVersionShape, VERSIONS, answer, elements)
      } catch (error) {
        if (isAmoError(error, 'not_found')) return null
        throw error
      }
    },
    async update(uuid, changed) {
      const path = pathOf(EDIT, uuid)
      const body = checked(EDIT, change, changed)
      return writeOne(await drive(), EDIT, driveFileShape, { path, body })
    },
    remove: (uuid) => removeMany([uuid]),
    removeMany,
    async restore(uuids) {
      const lists = pieces(RESTORE, uuids)
      if (lists.length === 0) return []
      const host = await drive()
      const restored = await inPieces(RESTORE, lists, async (body) => {
        const answer = await host.send(RESTORE, { body })
        /* 202 would only promise, and without a list it would read as «nothing was in the bin». */
        if (answer.body === null) throw new AmoError('unknown_outcome', { operation: RESTORE, status: answer.status })
        return readAll(driveFileShape, RESTORE, answer, readList('files', RESTORE, answer).elements)
      })
      return restored.flat()
    },
    async download(file, { range } = {}) {
      const url = checked(DOWNLOAD, link, typeof file === 'string' ? file : file._links.download.href)
      /* A text amo would compress, and give the whole of it. */
      const headers = range && {
        range: headerOf(checked(DOWNLOAD, pieceShape, range)),
        'accept-encoding': 'identity',
      }
      let answer
      try {
        answer = await amo.transport.with({ budget }).send(DOWNLOAD, { url, headers, isStream: true })
      } catch (error) {
        if (isAmoError(error, 'not_found')) return null
        throw error
      }
      const given = readBody(response, DOWNLOAD, answer)
      const insteadOf = async (path: string, code: string): Promise<AmoError> => {
        await given.body?.cancel()
        return new AmoError('unavailable', { operation: DOWNLOAD, status: answer.status, faults: [{ path, code }] })
      }
      /* Every link of amo says that what it gives is a file to keep; a page put in its place does not. */
      if (!given.headers.get('content-disposition')?.startsWith('attachment')) {
        throw await insteadOf('content-disposition', 'not_a_file')
      }
      /* The whole file would pass for its piece. */
      if (range && given.status !== 206) throw await insteadOf('range', 'range_ignored')
      return given
    },
    of: (entity, id) => cardFiles(amo.transport, entity, id),
    links: (uuid) => linksOfOne(amo.transport, uuid),
    linksOf: (uuids) => linksOfMany(amo.transport, uuids),
  }
}
