import { z } from '#zod'

import { readAll, readBody, readList } from '../answers.ts'
import { AmoError, isAmoError } from '../errors.ts'
import { reasonOf } from '../never-sent.ts'
import type { Page } from '../pages.ts'
import { checked, checkId } from '../requests.ts'
import type { EntityType } from '../shapes/common.ts'
import { extra, softObject } from '../shapes/soft.ts'
import { sleep } from '../time.ts'
import type { Transport } from '../transport.ts'
import { uuidShape } from './shapes.ts'

/* FILES AND CARDS, the side of the API: which files a card holds and where a file hangs. A tie is made and undone with 202,
   which promises nothing: the card is read again until it shows what was asked. */

/** What a file can be tied to. Buyers exist only where amo has switched them on. */
export type FilesOf = EntityType | 'customers'

/* amo keeps the uuid of a tie as it was written, and now and then takes one in capitals: a second tie beside the lower one.
   The library reads every uuid as it sends it, in lower case. */
const tiedUuid = z
  .string()
  .min(1)
  .transform((text) => text.toLowerCase())

const cardFile = softObject({
  file_uuid: tiedUuid,
  /** Of the tie, not of the file: a later one is higher. */
  id: z.int().positive(),
})
export type CardFile = z.infer<typeof cardFile>

const linked = softObject({
  id: z.int().positive(),
  /** `leads`, `contacts`, `companies`, `customers`. */
  entity_type: z.string(),
  name: extra(z.string().nullable()),
  /** The responsible person. */
  main_user_id: extra(z.int()),
  created_by: extra(z.int().nullable()),
  updated_by: extra(z.int().nullable()),
  date_create: extra(z.int()),
  date_update: extra(z.int()),
  closest_task_at: extra(z.int().nullable()),
  /* Of a deal. */
  price: extra(z.number().nullable()),
  pipeline_id: extra(z.int()),
  status_id: extra(z.int()),
  /* Of a contact. */
  first_name: extra(z.string().nullable()),
  last_name: extra(z.string().nullable()),
})
export type LinkedCard = z.infer<typeof linked>

export interface CardFiles {
  /** The ties of the card, the latest first, page by page. A file in the bin is not shown. */
  pages: () => AsyncGenerator<Page<CardFile>, void, void>
  /** All of them at once. */
  all: () => Promise<CardFile[]>
  /** Ties files to the card and reads it again until they show; then `unknown_outcome`: amo takes a uuid of no file, or
   *  of one in the bin, with the same 202 and ties nothing. One already tied is no fault; but a tie that a file in the bin
   *  still has is lost for good by this, and does not come back with the file. Once amo has taken the request, every
   *  failure is `unknown_outcome`: a failed reading, your deadline. */
  attach: (uuids: readonly string[]) => Promise<void>
  /** Unties them (the files stay) and reads the card again until they are gone. */
  detach: (uuids: readonly string[]) => Promise<void>
}

const LIST = 'GET /api/v4/{entity}/{entity_id}/files'
const ATTACH = 'PUT /api/v4/{entity}/{entity_id}/files'
const DETACH = 'DELETE /api/v4/{entity}/{entity_id}/files'
const ONE_FILE = 'GET /api/v4/files/{file_uuid}/links'
const MANY_FILES = 'GET /api/v4/files/links'

const PAGE_LIMIT = 250
/** amo refuses 201: «Too much files provided». */
const LINKS_AT_ONCE = 200
const PAUSES_MS = [300, 1000, 3000] as const

const uuidList = z.array(uuidShape).readonly()

const oneFile = z.object({ entities: z.array(linked) })
const manyFiles = z.object({ file_uuid: tiedUuid, entities: z.array(linked) })

export function cardFiles(transport: Transport, entity: FilesOf, id: number): CardFiles {
  const path = { entity, entity_id: id }

  async function* pages(): AsyncGenerator<Page<CardFile>, void, void> {
    checkId(LIST, id, 'entity_id')
    let before_id: number | undefined
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- the next page is asked for when the caller has taken this one
      const answer = await transport.send(LIST, { path, query: { limit: PAGE_LIMIT, before_id } })
      const { elements, hasNext } = readList('files', LIST, answer)
      if (elements.length === 0) return
      const read = elements.map((element) => ({ element, item: cardFile.safeParse(element).data }))
      const items = read.flatMap(({ item }) => (item === undefined ? [] : [item]))
      const rejected = read.filter(({ item }) => item === undefined).map(({ element }) => element)
      const lowest = Math.min(...items.map((item) => item.id))
      /* amo has no page number here: a page that does not go further down would come for ever. */
      if (items.length === 0 || (before_id !== undefined && lowest >= before_id)) {
        const faults = [{ path: '_embedded.files', code: items.length === 0 ? 'unreadable' : 'same_page' }]
        throw new AmoError('unavailable', { operation: LIST, status: answer.status, faults })
      }
      yield { items, rejected }
      if (!hasNext && elements.length <= PAGE_LIMIT / 2) return
      before_id = lowest
    }
  }

  async function all(): Promise<CardFile[]> {
    const found: CardFile[] = []
    for await (const { items, rejected } of pages()) {
      if (rejected.length > 0) {
        throw new AmoError('unavailable', {
          operation: LIST,
          faults: [{ path: '_embedded.files', code: 'unreadable' }],
        })
      }
      found.push(...items)
    }
    return found
  }

  /** The uuids of `wanted` that the card does not show as asked. */
  async function unmet(wanted: ReadonlySet<string>, shown: boolean): Promise<string[]> {
    const left = new Set(wanted)
    const held: string[] = []
    for await (const { items } of pages()) {
      for (const { file_uuid } of items) if (left.delete(file_uuid)) held.push(file_uuid)
      /* The new ties stand first. */
      if (shown && left.size === 0) break
    }
    return shown ? [...left] : held
  }

  /** Reads the card until it shows what was asked. */
  async function awaitShown(operation: string, wanted: ReadonlySet<string>): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop -- amo has only promised: read until it has done it
      const missing = await unmet(wanted, operation === ATTACH)
      if (missing.length === 0) return
      if (attempt >= transport.attempts) {
        const code = operation === ATTACH ? 'not_attached' : 'still_attached'
        throw new AmoError('unknown_outcome', { operation, faults: missing.map((path_) => ({ path: path_, code })) })
      }
      // oxlint-disable-next-line no-await-in-loop -- a pause between the readings
      await sleep(PAUSES_MS[attempt - 1] ?? PAUSES_MS[2], transport.signal)
    }
  }

  async function change(operation: string, uuids: readonly string[]): Promise<void> {
    checkId(operation, id, 'entity_id')
    /* amo answers 500 to one uuid twice in a request. */
    const wanted = new Set(checked(operation, uuidList, uuids))
    if (wanted.size === 0) return
    await transport.send(operation, { path, body: [...wanted].map((file_uuid) => ({ file_uuid })) })
    /* amo has taken the request: from here on no failure may say that nothing was done. */
    try {
      await awaitShown(operation, wanted)
    } catch (error) {
      if (isAmoError(error, 'unknown_outcome')) throw error
      const reason = isAmoError(error) ? error.kind : reasonOf(error)
      throw new AmoError('unknown_outcome', { operation, reason })
    }
  }

  return { pages, all, attach: (uuids) => change(ATTACH, uuids), detach: (uuids) => change(DETACH, uuids) }
}

/** The cards one file is tied to; none also when there is no such file or it lies in the bin. */
export async function linksOfOne(transport: Transport, file: string): Promise<LinkedCard[]> {
  const file_uuid = checked(ONE_FILE, uuidShape, file)
  return readBody(oneFile, ONE_FILE, await transport.send(ONE_FILE, { path: { file_uuid } })).entities
}

/** The same of many files in one request per 200: a file without cards is not in the map. */
export async function linksOfMany(transport: Transport, uuids: readonly string[]): Promise<Map<string, LinkedCard[]>> {
  const asked = [...new Set(checked(MANY_FILES, uuidList, uuids))]
  const found = new Map<string, LinkedCard[]>()
  for (let from = 0; from < asked.length; from += LINKS_AT_ONCE) {
    const query = { 'uuid[]': asked.slice(from, from + LINKS_AT_ONCE) }
    // oxlint-disable-next-line no-await-in-loop -- one request after another, not a burst of them
    const answer = await transport.send(MANY_FILES, { query })
    const { elements } = readList('files', MANY_FILES, answer)
    for (const { file_uuid, entities } of readAll(manyFiles, MANY_FILES, answer, elements)) {
      /* amo gives a row for each spelling it holds: the cards of one file are those of all of them. */
      const known = found.get(file_uuid) ?? []
      const isNew = (card: LinkedCard) =>
        !known.some((one) => one.id === card.id && one.entity_type === card.entity_type)
      found.set(file_uuid, [...known, ...entities.filter(isNew)])
    }
  }
  return found
}
