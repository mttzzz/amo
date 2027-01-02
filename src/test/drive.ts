// Amo Drive: sessions and parts, files and versions, links that need no key, and the files of cards. It misleads as Drive
// does: a part sent twice is appended, an unknown filter is ignored, a link moves to a storage after a minute.

import { keyScopes } from '../key.ts'
import { readFilters, type FilterPart } from './list.ts'
import { isObject, NO_CONTENT, ok, problem, type Ctx, type Reply } from './reply.ts'
import type { CardType, Drive, DriveRecord, DriveRecordVersion, DriveSession, World } from './types.ts'
import { zoneOffset } from './values.ts'

export interface SeedFile {
  uuid?: string
  /** With the extension. */
  name: string
  content?: string | Uint8Array
  mime_type?: string
  created_at?: number
  /** `internal` a person, `external` a client, `bot` a robot. */
  created_by?: { id: number; type: string }
  /** It lies in the bin. */
  deleted?: boolean
  /** The cards it is tied to. */
  cards?: { entity: CardType; id: number }[]
}

export interface SeedDrive {
  /** Bytes: 1000 MiB by default. */
  limit?: number
  /** 300 MiB and 512 KiB by default, as at amo; Kommo takes parts of 128 KiB. */
  max_file_size?: number
  max_part_size?: number
  files?: SeedFile[]
}

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i
/** The part of a download link that is the same in all links of one account. */
const NODE = 'a0000000-0000-4000-8000-000000000001'
const DAY_S = 86_400
/** A link gives the bytes itself for so long, then moves to the storage, whose address lives two days. */
const FRESH_S = 60
const SIGNED_S = 2 * DAY_S

export function driveFault(status: number, title: string, code: number, detail: string): Reply {
  const trace_id = '00000000-0000-0000-0000-000000000000'
  return { status, type: 'application/json', json: { title, status, detail, code, trace_id } }
}

/** An answer of Drive: it calls its JSON plain `application/json`, unlike the API. */
const answered = (json: unknown): Reply => ({ status: 200, type: 'application/json', json })
/* And says so of an answer without a body, too. */
const DONE: Reply = { status: 204, type: 'application/json' }

const notFound = () => driveFault(404, 'ErrResourceNotFound', 203, 'The resource you requested is not found')
const unsupported = () => driveFault(400, 'ErrBadRequest', 100, 'Unsupported request')
const invalid = (detail: string) => driveFault(400, 'ErrBadRequestValidation', 102, `Validation error: ${detail}`)
const conflict = (detail: string) => driveFault(409, 'ErrRequestConflict', 206, `ResourceConflict: ${detail}`)
const broken = () =>
  driveFault(500, 'ErrInternalServer', 101, 'Our team are probably already working on the elimination of the problem')

/* THE ACCOUNT'S DRIVE. */

/* The extension is what follows the last dot: `.hidden` has no name. */
function split(file_name: string): { name: string; extension: string } {
  const dot = file_name.lastIndexOf('.')
  return dot < 0
    ? { name: file_name, extension: '' }
    : { name: file_name.slice(0, dot), extension: file_name.slice(dot + 1) }
}

interface Made {
  file_name: string
  content: Uint8Array
  mime_type: string
  created_by: { id: number; type: string }
  has_preview?: boolean
  session_id?: number
}

/** A new file, or a new version of `into`, which becomes its main one. */
function store(drive: Drive, made: Made, now: number, into?: DriveRecord, uuid: string = crypto.randomUUID()) {
  const version: DriveRecordVersion = {
    ...split(made.file_name),
    uuid: crypto.randomUUID(),
    mime_type: made.mime_type,
    content: made.content,
    created_at: now,
    created_by: made.created_by,
    has_preview: made.has_preview ?? false,
  }
  if (into) {
    into.versions.unshift(version)
    into.main = version.uuid
    into.updated_at = now
    into.updated_by = made.created_by
    return into
  }
  drive.lastId += 1
  const file: DriveRecord = {
    uuid,
    id: drive.lastId,
    versions: [version],
    main: version.uuid,
    created_at: now,
    created_by: made.created_by,
    updated_at: now,
    updated_by: made.created_by,
    deleted_at: null,
    deleted_by: null,
    source_id: null,
  }
  drive.files.set(file.uuid, file)
  return file
}

/** Ties a file to a card, once. */
export function tieFile(drive: Drive, entity: CardType, entity_id: number, file_uuid: string): void {
  const tied = (tie: Drive['ties'][number]) =>
    tie.entity === entity && tie.entity_id === entity_id && tie.file_uuid === file_uuid
  if (drive.ties.some(tied)) return
  drive.lastId += 1
  drive.ties.push({ entity, entity_id, file_uuid, id: drive.lastId })
}

export const createDrive = (seed: SeedDrive | undefined): Drive => ({
  files: new Map(),
  sessions: new Map(),
  ties: [],
  limit: seed?.limit ?? 1_048_576_000,
  max_file_size: seed?.max_file_size ?? 314_572_800,
  max_part_size: seed?.max_part_size ?? 524_288,
  lastId: 0,
  pageTokens: new Map(),
})

/** The files of a seed; `userId` is who has put them when the seed names nobody. */
export function seedFiles(drive: Drive, files: SeedFile[], now: number, userId: number): void {
  for (const one of files) {
    const content = typeof one.content === 'string' ? Buffer.from(one.content) : (one.content ?? Buffer.alloc(1))
    const made = {
      file_name: one.name,
      content,
      mime_type: one.mime_type ?? '',
      created_by: one.created_by ?? { id: userId, type: 'internal' },
    }
    const file = store(drive, made, one.created_at ?? now, undefined, one.uuid)
    if (one.deleted) file.deleted_at = now
    for (const card of one.cards ?? []) tieFile(drive, card.entity, card.id, file.uuid)
  }
}

const mainOf = (file: DriveRecord) => file.versions.find((version) => version.uuid === file.main)!

/* A token of amo's own page lives four hours. */
const PAGE_TOKEN_S = 4 * 3600

const usedBytes = (files: Iterable<DriveRecord>): number => {
  let used = 0
  // Of a file with versions only the main one counts, of the bin nothing.
  for (const file of files) if (file.deleted_at === null) used += mainOf(file).content.byteLength
  return used
}

/** `POST /ajax/v4/files/issue_token`: the token amo's page is given for Drive. It names the employee and no right. */
export function issueToken(ctx: Ctx): Reply {
  const { drive, account } = ctx.world
  const exp = ctx.now + PAGE_TOKEN_S
  const claims = { exp, account_id: account.id, user_id: account.current_user_id }
  const coded = (part: object) => Buffer.from(JSON.stringify(part)).toString('base64url')
  // Where a signature stands, a number of its own: no two are alike.
  drive.lastId += 1
  const token = `${coded({ typ: 'JWT' })}.${coded(claims)}.${drive.lastId}`
  drive.pageTokens.set(token, exp)
  return ok({ token })
}

/**
 * Who is turned away before an address does anything. A key without the right `files` hears 401 of Drive and 403 of the card
 * files of the API. An employee on amo's page lacks no right: Drive takes from him the token his page was given, in a header
 * of its own and nowhere else, and holds him to the quota, which a key is not held to.
 */
export function refusedScope(
  { world, path, now }: Ctx,
  method: string,
  token: string | undefined,
  key: string | undefined,
): Reply | undefined {
  const scopes = key === undefined ? undefined : keyScopes(key)
  const lacks = scopes !== undefined && !scopes.includes('files')
  if (!path.startsWith('/v1.0/')) {
    return lacks && /^\/api\/v4\/\w+\/\d+\/files$/.test(path) ? problem(403, 'Invalid scope') : undefined
  }
  const { drive } = world
  const isRefused =
    token === undefined
      ? key === undefined || lacks || drive.pageTokens.has(key)
      : (drive.pageTokens.get(token) ?? 0) <= now
  if (isRefused) {
    return driveFault(401, 'ErrOAuth2Exception', 200, 'An access token is required to request this resource')
  }
  const isFull = token !== undefined && usedBytes(drive.files.values()) > drive.limit
  return isFull && method === 'POST' && path === '/v1.0/sessions'
    ? driveFault(402, 'ErrPaymentRequired', 208, 'Upload limit exceeded')
    : undefined
}

const typeOf = (mime: string) => ['image', 'video', 'audio'].find((type) => mime.startsWith(`${type}/`)) ?? 'file'

const sanitized = (name: string) => name.replaceAll(/[^\w.-]+/g, '-')

/** The path of the links of a version: the file, and with `version` this very one. */
function linkOf(ctx: Ctx, file: DriveRecord, version: DriveRecordVersion, pinned: boolean): string {
  const tail = version.extension ? `${sanitized(version.name)}.${version.extension}` : sanitized(version.name)
  const own = pinned ? `${version.uuid}/` : ''
  return `${ctx.origin}/download/${NODE}/${file.uuid}/${own}${tail}`
}

const previewsOf = (ctx: Ctx, file: DriveRecord, version: DriveRecordVersion) =>
  version.has_preview && typeOf(version.mime_type) === 'image'
    ? [
        {
          download_link: `${ctx.origin}/download/${NODE}/${file.uuid}/${version.uuid}/${NODE}/preview_200_200`,
          width: 200,
          height: 200,
        },
      ]
    : null

function view(ctx: Ctx, file: DriveRecord) {
  const version = mainOf(file)
  return {
    _links: {
      download: { href: linkOf(ctx, file, version, false) },
      download_version: { href: linkOf(ctx, file, version, true) },
      self: { href: `${ctx.origin}/v1.0/files/${file.uuid}` },
    },
    created_at: file.created_at,
    created_by: file.created_by,
    deleted_at: file.deleted_at,
    deleted_by: file.deleted_by,
    has_multiple_versions: file.versions.length > 1,
    id: file.id,
    is_trashed: file.deleted_at !== null,
    metadata: { extension: version.extension, mime_type: version.mime_type },
    name: version.name,
    previews: previewsOf(ctx, file, version),
    sanitized_name: sanitized(version.name),
    size: version.content.byteLength,
    source_id: file.source_id,
    type: typeOf(version.mime_type),
    updated_at: file.updated_at,
    updated_by: file.updated_by,
    uuid: file.uuid,
    version_uuid: version.uuid,
  }
}

const living = (ctx: Ctx, uuid: string): DriveRecord | undefined => {
  const file = ctx.world.drive.files.get(uuid)
  return file?.deleted_at === null ? file : undefined
}

/* A uuid in capitals names the same file to Drive, to the links of the API and to an untying. A tying in capitals ties
   nothing here, as nearly always at amo: now and then amo ties it, and the tie then keeps that spelling, which a test puts
   into `ties` itself. */
const driveUuid = (ctx: Ctx) => (ctx.params[0] ?? '').toLowerCase()

const keyUser = (world: World) => ({ id: world.account.current_user_id, type: 'internal' })

/* UPLOAD. */

const tokenOf = (session: DriveSession, part: number) => `${session.id}.${part}.${session.secret}`

export function openSession(ctx: Ctx): Reply {
  const { body } = ctx
  const { drive } = ctx.world
  if (!isObject(body)) return invalid('invalid request body')
  const { file_name = '', file_size = 0, content_type = '', file_uuid, with_preview, ...rest } = body
  for (const key of Object.keys(rest)) ctx.ignore(key)
  const size = typeof file_size === 'number' && Number.isInteger(file_size) && file_size >= 0 ? file_size : undefined
  if (size === undefined || typeof file_name !== 'string' || typeof content_type !== 'string')
    return invalid('invalid request body')
  if (size > drive.max_file_size) {
    const detail = `file size is larger than the maximum allowed file size ${drive.max_file_size}`
    return driveFault(400, 'ErrFileSizeLimitExceeded', 212, `Validation error: ${detail}`)
  }
  const version_of = typeof file_uuid === 'string' ? file_uuid.toLowerCase() : undefined
  if (file_uuid !== undefined && !(version_of && living(ctx, version_of)))
    return driveFault(400, 'ErrFileNotFound', 213, 'Unsupported request')
  drive.lastId += 1
  const session: DriveSession = {
    id: drive.lastId,
    secret: crypto.randomUUID(),
    file_name,
    size,
    mime_type: content_type,
    file_uuid: version_of,
    with_preview: with_preview === true,
    chunks: [],
    received: 0,
    created_at: ctx.now,
  }
  drive.sessions.set(session.id, session)
  return answered({
    max_file_size: drive.max_file_size,
    max_part_size: drive.max_part_size,
    session_id: session.id,
    upload_url: `${ctx.origin}/upload/${tokenOf(session, 1)}`,
  })
}

export function uploadPart(ctx: Ctx): Reply {
  const { drive } = ctx.world
  const [id, part, secret] = ctx.params[0]!.split('.')
  const session = drive.sessions.get(Number(id))
  // A token nobody has given out amo answers with a fault of its own.
  if (!session || session.secret !== secret) return broken()
  // Not seen by ourselves: the reference says 404 of a session that is gone, after 24 hours.
  if (ctx.now >= session.created_at + DAY_S) return notFound()
  const bytes = ctx.body instanceof Uint8Array ? ctx.body : new Uint8Array()
  if (session.received === session.size && session.size > 0)
    return conflict('file size is greater than declared in start')
  if (bytes.byteLength === 0) return conflict('no data provided')
  if (bytes.byteLength > drive.max_part_size) return conflict(`part too big, part limit is: ${drive.max_part_size}`)
  if (session.received + bytes.byteLength > session.size) return conflict('file size is greater than declared in start')
  // A part that was taken already is taken again: amo counts bytes and knows nothing of parts.
  session.chunks.push(bytes)
  session.received += bytes.byteLength
  if (session.received < session.size) {
    const next_url = `${ctx.origin}/upload/${tokenOf(session, Number(part) + 1)}`
    return { status: 202, type: 'application/json', json: { next_url, session_id: session.id } }
  }
  const file = store(
    drive,
    {
      file_name: session.file_name,
      content: Buffer.concat(session.chunks),
      mime_type: session.mime_type,
      created_by: keyUser(ctx.world),
      has_preview: session.with_preview,
    },
    ctx.now,
    session.file_uuid === undefined ? undefined : drive.files.get(session.file_uuid),
  )
  // Only the answer to the upload names the session; its moments may be a second behind those the file is kept with.
  const model = view(ctx, file)
  return answered({
    ...model,
    created_at: model.created_at - 1,
    updated_at: model.updated_at - 1,
    session_id: session.id,
  })
}

/* LISTS. */

type Test = (file: DriveRecord) => boolean

const DAYS: Record<string, number> = { day: 0, tomorrow: 1, yesterday: -1 }
const WEEKS: Record<string, number> = { week: 0, previous_week: -1, next_week: 1 }
const MONTHS: Record<string, number> = { month: 0, previous_month: -1, next_month: 1 }
const QUARTERS: Record<string, number> = { quarter: 0, previous_quarter: -1, next_quarter: 1 }

/** The first and the last day of a preset, by the calendar of the account; how amo cuts them was seen for some only. */
function presetDays(preset: string, today: number): [number, number] | undefined {
  const date = new Date(today * DAY_S * 1000)
  const [year, month, day] = [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()]
  const on = (inMonth: number, inDay = 1, inYear = year) => Date.UTC(inYear, inMonth, inDay) / (DAY_S * 1000)
  if (Object.hasOwn(DAYS, preset)) return [today + DAYS[preset]!, today + DAYS[preset]!]
  if (Object.hasOwn(WEEKS, preset)) {
    // Day 0 was a Thursday.
    const monday = today - ((today + 3) % 7) + 7 * WEEKS[preset]!
    return [monday, monday + 6]
  }
  if (Object.hasOwn(MONTHS, preset)) return [on(month + MONTHS[preset]!), on(month + MONTHS[preset]! + 1) - 1]
  if (Object.hasOwn(QUARTERS, preset)) {
    const first = month - (month % 3) + 3 * QUARTERS[preset]!
    return [on(first), on(first + 3) - 1]
  }
  if (preset === 'last_3_days') return [today - 2, today]
  if (preset === 'next_3_days') return [today, today + 2]
  if (preset === 'last_6_month') return [on(month - 6, day), today]
  return preset === 'year' ? [on(0), on(12) - 1] : undefined
}

const cardName = (world: World, entity: CardType, id: number): string =>
  entity === 'customers' ? '' : (world[entity].get(id)?.name ?? '')

const fullName = ({ name, extension }: DriveRecordVersion) => (extension ? `${name}.${extension}` : name)

/** `undefined`: amo makes no sense of it and so ignores it; a reply: it refuses the request. */
function filterOf(ctx: Ctx, name: string, parts: FilterPart[]): Test | Reply | undefined {
  const plain = parts.find((part) => part.keys.length === 0)?.value
  const listed = parts.filter((part) => part.keys.length === 1).map((part) => part.value)
  const at = (key: string) => parts.find((part) => part.keys.length === 1 && part.keys[0] === key)?.value
  const { drive } = ctx.world
  if (name === 'deleted') return () => true
  if (name === 'uuid') {
    if (plain === undefined) return undefined
    const wanted = new Set(plain.toLowerCase().split(','))
    if ([...wanted].some((uuid) => !UUID.test(uuid))) return unsupported()
    return (file) => wanted.has(file.uuid)
  }
  if (name === 'name') return plain === undefined ? undefined : (file) => fullName(mainOf(file)) === plain
  if (name === 'term') {
    if (plain === undefined) return undefined
    const part = plain.toLowerCase()
    const holds = (text: string) => text.toLowerCase().includes(part)
    return (file) =>
      holds(fullName(mainOf(file))) ||
      drive.ties.some((tie) => tie.file_uuid === file.uuid && holds(cardName(ctx.world, tie.entity, tie.entity_id)))
  }
  if (name === 'extensions') {
    if (listed.length === 0) return undefined
    const wanted = new Set(listed.map((one) => one.toLowerCase()))
    return (file) => wanted.has(mainOf(file).extension.toLowerCase())
  }
  if (name === 'source_id') return plain === undefined ? undefined : (file) => file.source_id === Number(plain)
  if (name === 'size') {
    const unit = Number(at('unit') ?? 1)
    const from = Number(at('from') ?? 0) * unit
    // A nought for the upper end is no end.
    const to = (Number(at('to')) || Number.POSITIVE_INFINITY) * unit
    return (file) => {
      const size = mainOf(file).content.byteLength
      return size >= from && size <= to
    }
  }
  if (name === 'date') {
    const type = at('type') ?? 'created_at'
    if (type !== 'created_at' && type !== 'updated_at') return unsupported()
    const zone = ctx.world.account.datetime_settings.timezone!
    const offset = zoneOffset(ctx.now * 1000, zone) / 1000
    const days = presetDays(at('date_preset') ?? '', Math.floor((ctx.now + offset) / DAY_S))
    const from = days ? days[0] * DAY_S - offset : Number(at('from') ?? Number.NEGATIVE_INFINITY)
    const to = days ? (days[1] + 1) * DAY_S - offset - 1 : Number(at('to') ?? Number.POSITIVE_INFINITY)
    return (file) => file[type] >= from && file[type] <= to
  }
  if (name === 'created_by' || name === 'updated_by') {
    if (listed.length === 0) return undefined
    const wanted = new Set(listed.map(Number))
    return (file) => {
      const by = file[name]
      return wanted.has(by.type === 'external' ? -1 : by.type === 'bot' ? 0 : by.id)
    }
  }
  return undefined
}

/** The files the filters leave, the latest first: amo takes no order. */
function sought(ctx: Ctx): DriveRecord[] | Reply {
  const filters = readFilters(ctx.query)
  // The presence of the parameter is what counts, not its value.
  const deleted = !ctx.noFilters && filters.has('deleted')
  let files = [...ctx.world.drive.files.values()].filter((file) => (file.deleted_at !== null) === deleted)
  for (const [name, parts] of filters) {
    const test = ctx.noFilters ? undefined : filterOf(ctx, name, parts)
    if (typeof test === 'function') files = files.filter(test)
    else if (test) return test
    else for (const part of parts) ctx.ignore(part.param)
  }
  return files.toSorted((a, b) => b.created_at - a.created_at || b.id - a.id)
}

export function listDriveFiles(ctx: Ctx): Reply {
  const files = sought(ctx)
  if (!Array.isArray(files)) return files
  const positive = (name: string) => {
    const number = Number(ctx.query.get(name))
    return Number.isInteger(number) && number > 0 ? number : undefined
  }
  // Above its most amo gives 50, as without a limit.
  const asked = positive('limit')
  const limit = asked !== undefined && asked <= 250 ? asked : 50
  const page = ctx.firstPage ? 1 : (positive('page') ?? 1)
  const slice = files.slice((page - 1) * limit, page * limit)
  if (slice.length === 0) return NO_CONTENT
  const href = (number: number) => {
    const query = new URLSearchParams(ctx.query)
    query.set('page', String(number))
    query.set('limit', String(limit))
    return { href: `${ctx.origin}${ctx.path}?${query}` }
  }
  const next = files.length > page * limit ? href(page + 1) : undefined
  return {
    status: 200,
    list: 'files',
    type: 'application/json',
    json: {
      _count: slice.length,
      _embedded: { files: slice.map((file) => view(ctx, file)) },
      _links: { self: href(page), next },
    },
  }
}

const self = (ctx: Ctx) => ({ self: { href: `${ctx.origin}${ctx.path}` } })

export function countFiles(ctx: Ctx): Reply {
  const files = sought(ctx)
  return Array.isArray(files) ? answered({ _links: self(ctx), count: files.length }) : files
}

export function statsFiles(ctx: Ctx): Reply {
  const files = sought(ctx)
  if (!Array.isArray(files)) return files
  // Of a file with versions only the main one counts.
  const used = files.reduce((sum, file) => sum + mainOf(file).content.byteLength, 0)
  return answered({ _links: self(ctx), limit: ctx.world.drive.limit, used })
}

/* ONE FILE. */

export function getDriveFile(ctx: Ctx): Reply {
  const uuid = driveUuid(ctx)
  if (!UUID.test(uuid)) return unsupported()
  const file = living(ctx, uuid)
  return file ? answered(view(ctx, file)) : notFound()
}

export function editDriveFile(ctx: Ctx): Reply {
  const { body } = ctx
  const file = living(ctx, driveUuid(ctx))
  if (!file) return notFound()
  if (!isObject(body)) return invalid('invalid request body')
  const { name, version_uuid, ...rest } = body
  for (const key of Object.keys(rest)) ctx.ignore(key)
  if (name !== undefined && version_uuid !== undefined) return unsupported()
  if (name === undefined && version_uuid === undefined)
    return invalid('update req have to update at least one property')
  if (name !== undefined) {
    if (typeof name !== 'string') return invalid('invalid request body')
    if (name === '') return invalid("name can't be empty")
    if (name.length > 256) return invalid("name can't be longer than 256 characters")
    mainOf(file).name = name
  } else {
    const asked = String(version_uuid).toLowerCase()
    const wanted = (one: DriveRecordVersion) => one.uuid === asked
    if (!file.versions.some(wanted)) {
      const elsewhere = [...ctx.world.drive.files.values()].some((other) => other.versions.some(wanted))
      return elsewhere ? broken() : notFound()
    }
    file.main = asked
  }
  file.updated_at = ctx.now
  file.updated_by = keyUser(ctx.world)
  return answered(view(ctx, file))
}

export function listVersions(ctx: Ctx): Reply {
  const file = living(ctx, driveUuid(ctx))
  if (!file) return notFound()
  const versions = file.versions.map((version) => ({
    _links: {
      download: { href: linkOf(ctx, file, version, true) },
      self: { href: `${ctx.origin}/v1.0/files/${file.uuid}/versions/${version.uuid}` },
    },
    created_at: version.created_at,
    created_by: version.created_by,
    file_uuid: file.uuid,
    is_main: version.uuid === file.main,
    metadata: { extension: version.extension, mime_type: version.mime_type },
    name: version.name,
    previews: previewsOf(ctx, file, version),
    sanitized_name: sanitized(version.name),
    size: version.content.byteLength,
    source_id: null,
    type: typeOf(version.mime_type),
    updated_at: version.created_at,
    updated_by: version.created_by,
    uuid: version.uuid,
  }))
  return answered({ _count: versions.length, _embedded: { versions }, _links: self(ctx) })
}

/** `[{ uuid }]` of a deletion or a restore. */
function named(ctx: Ctx): string[] | undefined {
  const { body } = ctx
  if (!Array.isArray(body) || body.length === 0) return undefined
  const uuids = body.map((item) => (isObject(item) && typeof item.uuid === 'string' ? item.uuid.toLowerCase() : ''))
  // amo takes 500 files at once and refuses 501; a file named twice is one.
  return new Set(uuids).size <= 500 && uuids.every((uuid) => UUID.test(uuid)) ? uuids : undefined
}

export function deleteFiles(ctx: Ctx): Reply {
  const uuids = named(ctx)
  if (!uuids) return unsupported()
  // What is not there is passed over in silence, the rest goes to the bin.
  for (const uuid of uuids) {
    const file = living(ctx, uuid)
    if (!file) continue
    file.deleted_at = ctx.now
    file.deleted_by = keyUser(ctx.world)
  }
  return DONE
}

export function restoreFiles(ctx: Ctx): Reply {
  const uuids = named(ctx)
  if (!uuids) return unsupported()
  const restored: DriveRecord[] = []
  for (const uuid of new Set(uuids)) {
    const file = ctx.world.drive.files.get(uuid)
    if (!file || file.deleted_at === null) continue
    file.deleted_at = null
    file.deleted_by = null
    restored.push(file)
  }
  const files = restored.map((file) => view(ctx, file))
  return answered({ _count: files.length, _embedded: { files }, _links: self(ctx) })
}

/* DOWNLOAD: no key, the link is the permission. */

/** The whole, or the piece `range` asks for: one piece alone, two at once come as the whole file. Of a piece beyond the end the
 *  link tells how long the file is, the storage behind it does not; an end before its beginning the storage passes over.
 *  Plain texts and JSON the link compresses for whoever takes that (here it does not), and then gives no pieces. */
function bytesOf({ range = '', takesGzip }: Ctx, version: DriveRecordVersion, isStorage = false): Reply {
  const type = version.mime_type || 'application/octet-stream'
  const disposition = `attachment; filename*=utf-8''${encodeURIComponent(fullName(version))}`
  const headers = { 'content-disposition': disposition, 'accept-ranges': 'bytes' }
  const { content } = version
  const { from = '', to = '' } = /^bytes=(?<from>\d*)-(?<to>\d*)$/u.exec(range)?.groups ?? {}
  const first = from === '' ? Math.max(content.length - Number(to), 0) : Number(from)
  const last = from === '' || to === '' ? content.length - 1 : Math.min(Number(to), content.length - 1)
  const isBackwards = from !== '' && to !== '' && Number(to) < Number(from)
  const isWhole = takesGzip && !isStorage && /^(?:text\/plain|application\/json)\b/u.test(type)
  if (isWhole || (from === '' && to === '') || (isBackwards && isStorage))
    return { status: 200, type, bytes: content, headers }
  if (isBackwards || first >= content.length) {
    if (isStorage) return { status: 416, type: 'application/xml', raw: '<Error><Code>InvalidRange</Code></Error>' }
    const html = '<html><head><title>416 Requested Range Not Satisfiable</title></head></html>'
    return { status: 416, html, headers: { 'content-range': `bytes */${content.length}` } }
  }
  const piece = `bytes ${first}-${last}/${content.length}`
  return {
    status: 206,
    type,
    bytes: content.subarray(first, last + 1),
    headers: { ...headers, 'content-range': piece },
  }
}

/** `/download/<node>/<file>/<name>`, with a version before the name, or a preview of it. */
export function download(ctx: Ctx): Reply {
  const [, uuid = '', ...tail] = ctx.params.map((param) => param.toLowerCase())
  const file = living(ctx, uuid)
  const version = file && (tail.length > 1 ? file.versions.find((one) => one.uuid === tail[0]) : mainOf(file))
  if (!version) return notFound()
  if (tail.length > 2 || ctx.now - version.created_at < FRESH_S) return bytesOf(ctx, version)
  const location = `${ctx.origin}/storage/${version.uuid}?expires=${ctx.now + SIGNED_S}`
  return { status: 301, headers: { location, 'cache-control': 'no-store' } }
}

/** The storage behind a link: it serves until its address expires, also a file that has been deleted meanwhile. */
export function storage(ctx: Ctx): Reply {
  if (ctx.now >= Number(ctx.query.get('expires'))) {
    return { status: 403, type: 'application/xml', raw: '<Error><Code>AccessDenied</Code></Error>' }
  }
  const version = [...ctx.world.drive.files.values()]
    .flatMap((file) => file.versions)
    .find((one) => one.uuid === ctx.params[0])
  return version ? bytesOf(ctx, version, true) : notFound()
}

/* THE FILES OF CARDS, on the side of the API. */

const ONE_CARD: Record<CardType, string> = {
  leads: 'Lead',
  contacts: 'Contact',
  companies: 'Company',
  customers: 'Customer',
}

function cardOf(ctx: Ctx): { entity: CardType; id: number } | Reply {
  const [entity, id] = ctx.params as [CardType, string]
  // The server has no buyers: each is one that is not there.
  const card = entity === 'customers' ? undefined : ctx.world[entity].get(Number(id))
  if (!card || card.is_deleted) return problem(404, `${ONE_CARD[entity]} not found by id ${id}`)
  return { entity, id: Number(id) }
}

export function getCardFiles(ctx: Ctx): Reply {
  const card = cardOf(ctx)
  if ('status' in card) return card
  const raw = ctx.query.get('limit')
  const limit = raw === null ? 50 : Math.min(Math.max(Number(raw) || 1, 1), 250)
  const before = Number((ctx.firstPage ? null : ctx.query.get('before_id')) ?? Number.POSITIVE_INFINITY)
  const ties = ctx.world.drive.ties
    .filter(
      (tie) => tie.entity === card.entity && tie.entity_id === card.id && living(ctx, tie.file_uuid.toLowerCase()),
    )
    .filter((tie) => tie.id < before)
    .toSorted((a, b) => b.id - a.id)
  if (ties.length === 0) return NO_CONTENT
  const files = ties.slice(0, limit).map(({ file_uuid, id }) => ({ file_uuid, id }))
  const href = `${ctx.origin}${ctx.path}?limit=${limit}&before_id=${files.at(-1)!.id}`
  const next = ties.length > limit ? { href } : undefined
  return {
    status: 200,
    list: 'files',
    json: { _links: { ...self(ctx), next }, _embedded: { files } },
  }
}

const ACCEPTED: Reply = { status: 202, type: 'text/html; charset=UTF-8', raw: '' }

const fieldFault = (request_id: string, code: string | null, detail: string) =>
  problem(400, 'Request validation failed', {
    'validation-errors': [{ request_id, errors: [{ code, path: 'file_uuid', detail }] }],
  })

/** `[{ file_uuid }]`, or why amo refuses it. */
function tiesOf(ctx: Ctx): string[] | Reply {
  const { body } = ctx
  if (isObject(body)) return fieldFault('0', null, 'This value should be of type array|(Traversable&ArrayAccess).')
  if (!Array.isArray(body) || body.length === 0) return problem(400, 'This value should not be blank.')
  const uuids: string[] = []
  for (const [index, item] of body.entries()) {
    if (!isObject(item) || item.file_uuid === undefined)
      return fieldFault(String(index), 'FieldMissing', 'This field is missing.')
    const { file_uuid: uuid, ...rest } = item
    if (typeof uuid !== 'string' || !UUID.test(uuid))
      return fieldFault(String(index), '51120b12-a2bc-41bf-aa53-cd73daf330d0', 'This is not a valid UUID.')
    for (const key of Object.keys(rest)) ctx.ignore(`${index}.${key}`)
    uuids.push(uuid)
  }
  return uuids
}

export function attachFiles(ctx: Ctx): Reply {
  const card = cardOf(ctx)
  if ('status' in card) return card
  const uuids = tiesOf(ctx)
  if (!Array.isArray(uuids)) return uuids
  const { drive } = ctx.world
  const onCard = (tie: Drive['ties'][number]) => tie.entity === card.entity && tie.entity_id === card.id
  const tied = new Set(drive.ties.filter(onCard).map((tie) => tie.file_uuid))
  // A new file named twice breaks amo; one that the card already holds does not.
  const fresh = uuids.filter((uuid) => !tied.has(uuid))
  if (new Set(fresh).size < fresh.length) return problem(500, 'An unknown error occurred.')
  for (const uuid of uuids) {
    if (living(ctx, uuid)) {
      tieFile(drive, card.entity, card.id, uuid)
      continue
    }
    // A file that is not there is accepted like any other and tied to nothing; the tie of one in the bin is lost by it.
    ctx.ignore(`file_uuid=${uuid}`)
    drive.ties = drive.ties.filter((tie) => !(onCard(tie) && tie.file_uuid === uuid))
  }
  return ACCEPTED
}

export function detachFiles(ctx: Ctx): Reply {
  const card = cardOf(ctx)
  if ('status' in card) return card
  const uuids = tiesOf(ctx)
  if (!Array.isArray(uuids)) return uuids
  // Unlike a PUT, a DELETE takes capitals.
  const gone = new Set(uuids.map((uuid) => uuid.toLowerCase()))
  const { drive } = ctx.world
  drive.ties = drive.ties.filter(
    (tie) => !(tie.entity === card.entity && tie.entity_id === card.id && gone.has(tie.file_uuid.toLowerCase())),
  )
  return ACCEPTED
}

/** The cards of a file as the links of the API show them; none of a file in the bin. */
function cardsOf(ctx: Ctx, uuid: string) {
  if (!living(ctx, uuid.toLowerCase())) return []
  return ctx.world.drive.ties.flatMap(({ file_uuid, entity, entity_id }) => {
    const card = entity === 'customers' ? undefined : ctx.world[entity].get(entity_id)
    if (file_uuid !== uuid || !card || card.is_deleted) return []
    const { name, responsible_user_id, created_by, created_at, updated_at } = card
    const lead = entity === 'leads' ? ctx.world.leads.get(entity_id) : undefined
    const person = entity === 'contacts' ? ctx.world.contacts.get(entity_id) : undefined
    return [
      {
        id: entity_id,
        name,
        entity_type: entity,
        created_by,
        main_user_id: responsible_user_id,
        date_create: created_at,
        date_update: updated_at,
        updated_by: null,
        closest_task_at: null,
        ...(lead && { price: lead.price, pipeline_id: lead.pipeline_id, status_id: lead.status_id }),
        ...(person && { first_name: person.first_name, last_name: person.last_name }),
      },
    ]
  })
}

export function getFileLinks(ctx: Ctx): Reply {
  const file_uuid = driveUuid(ctx)
  return ok({ file_uuid, entities: cardsOf(ctx, file_uuid) })
}

export function getManyFileLinks(ctx: Ctx): Reply {
  const uuids = ctx.query.getAll('uuid[]')
  if (uuids.length === 0 && !ctx.query.has('uuid')) return NO_CONTENT
  if (uuids.length > 200) return problem(400, 'Too much files provided')
  // A row for each spelling the ties hold, in the order the files were asked for.
  const held = [...new Set(ctx.world.drive.ties.map((tie) => tie.file_uuid))]
  const files = [...new Set(uuids.map((uuid) => uuid.toLowerCase()))].flatMap((asked) =>
    held
      .filter((spelling) => spelling.toLowerCase() === asked)
      .flatMap((file_uuid) => {
        const entities = cardsOf(ctx, file_uuid)
        return entities.length === 0 ? [] : [{ file_uuid, entities }]
      }),
  )
  return { status: 200, list: 'files', json: { _total_items: files.length, _embedded: { files } } }
}
