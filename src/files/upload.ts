import { z } from '#zod'

import { readBody } from '../answers.ts'
import { AmoError, isAmoError } from '../errors.ts'
import { checked } from '../requests.ts'
import { sleep } from '../time.ts'
import type { Answer, Transport } from '../transport.ts'
import { type DriveFile, driveFileShape, uuidShape } from './shapes.ts'

/* UPLOAD: a session, then the bytes part by part, each to the address the answer before it gave. **A part amo has accepted
   must never go twice**: amo appends it again and the file is broken, with 200 and the right size. So a part is repeated
   only where the transport knows that amo has not taken it (429, a connection that never opened); after any silence the
   upload begins anew with a session of its own.

   The last part is the exception: amo takes no byte beyond the size it was told, so a last part that had arrived is refused
   (409) and nothing is appended. After its silence it goes again, and never a new session, which would make a second file.
   amo names no session in its lists, so the file is then looked for by its name, its size and the moment. */

/** What is uploaded. A `Blob` (`Bun.file`, `File`) is read part by part; a stream is read once, and `file_size` is needed. */
export type FileSource = Uint8Array | ArrayBuffer | Blob | AsyncIterable<Uint8Array>

const options = z.strictObject({
  /** With the extension, which amo keeps apart from the name. The name of a `File` by default. */
  file_name: z.string().min(1).optional(),
  /** The MIME type: that of a `Blob` by default. It is what a download says, the type of a part counts for nothing. */
  content_type: z.string().min(1).optional(),
  /** Bytes. Needed for a stream: amo asks for it before the first of them. */
  file_size: z.int().positive().optional(),
  /** A new version of this file; it becomes the main one and gives the file its name and extension. */
  file_uuid: uuidShape.optional(),
  /** amo makes previews of an image. */
  with_preview: z.boolean().optional(),
  /** Bytes amo has accepted, out of all. An upload that begins anew counts from 0 again. */
  onProgress: z.custom<(sent: number, total: number) => void>((value) => typeof value === 'function').optional(),
})
export type UploadOptions = z.input<typeof options>

const SESSION = 'POST /v1.0/sessions'
const PART = 'POST /upload/{session_token}'

const PAUSES_MS = [300, 1000, 3000] as const
/* Our clock and amo's may differ: a file counts as made by this upload when it is not older than its beginning by more. */
const CLOCKS_APART_S = 60

const sessionShape = z.object({
  session_id: z.int(),
  /** Where the first part goes, without any key: whoever has the address may fill the file. */
  upload_url: z.string().min(1),
  /** Each part but the last may be as large. */
  max_part_size: z.int().positive(),
  max_file_size: z.int().positive(),
})
export type UploadSession = z.infer<typeof sessionShape>

const sessionInput = options
  .pick({ content_type: true, file_uuid: true, with_preview: true })
  .extend({ file_name: z.string().min(1), file_size: z.int().positive() })
export type SessionInput = z.input<typeof sessionInput>
/** The answer to a part that is not the last. */
const takenShape = z.object({ next_url: z.string().min(1) })

interface Content {
  size: number
  name?: string
  type?: string
  /** A stream: once a part has been read, it cannot be read again. */
  isOnce: boolean
  parts: (most: number) => AsyncIterable<Uint8Array<ArrayBuffer>>
  /** Lets go of a stream that is not read to its end: what stands behind it stays open otherwise. */
  release?: () => void
}

const invalid = (path: string, code: string): AmoError =>
  new AmoError('invalid', { operation: SESSION, faults: [{ path, code }] })

/* A view of the same bytes; only those of a `SharedArrayBuffer` are copied, `fetch` does not take them. */
function view({ buffer, byteOffset, byteLength }: Uint8Array): Uint8Array<ArrayBuffer> {
  if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer, byteOffset, byteLength)
  return new Uint8Array(new Uint8Array(buffer, byteOffset, byteLength))
}

/** The chunks of a stream as parts of `most` bytes, in one buffer. The last is given only when the stream has ended with
 *  exactly `size` bytes: with it amo makes the file. */
async function* regrouped(
  chunks: AsyncIterable<Uint8Array>,
  size: number,
  most: number,
): AsyncGenerator<Uint8Array<ArrayBuffer>, void, void> {
  const part = new Uint8Array(Math.min(most, size))
  let filled = 0
  let total = 0
  for await (const chunk of chunks) {
    total += chunk.byteLength
    if (total > size) throw invalid('file_size', 'not_the_size')
    for (let from = 0; from < chunk.byteLength;) {
      if (filled === part.byteLength) {
        yield part
        filled = 0
      }
      const piece = chunk.subarray(from, from + part.byteLength - filled)
      part.set(piece, filled)
      filled += piece.byteLength
      from += piece.byteLength
    }
  }
  if (total !== size) throw invalid('file_size', 'not_the_size')
  yield part.subarray(0, filled)
}

function release(stream: AsyncIterable<Uint8Array>): void {
  /* A stream of Node is destroyed; the iterator of any other, a `ReadableStream` among them, cancels it by `return`. */
  if ('destroy' in stream && typeof stream.destroy === 'function') stream.destroy()
  else void stream[Symbol.asyncIterator]().return?.()
}

function contentOf(source: FileSource, declared: number | undefined): Content {
  if (source instanceof Blob) {
    const size = source.size
    if (declared !== undefined && declared !== size) throw invalid('file_size', 'not_the_size')
    return {
      size,
      name: source instanceof File ? source.name : undefined,
      type: source.type === '' ? undefined : source.type,
      isOnce: false,
      async *parts(most) {
        for (let at = 0; at < size; at += most) {
          // oxlint-disable-next-line no-await-in-loop -- one part at a time: a large file is never whole in memory
          yield new Uint8Array(await source.slice(at, at + most).arrayBuffer())
        }
      },
    }
  }
  if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
    const bytes = source instanceof ArrayBuffer ? new Uint8Array(source) : view(source)
    const size = bytes.byteLength
    if (declared !== undefined && declared !== size) throw invalid('file_size', 'not_the_size')
    return {
      size,
      isOnce: false,
      async *parts(most) {
        for (let at = 0; at < size; at += most) yield bytes.subarray(at, at + most)
      },
    }
  }
  if (typeof source !== 'object' || source === null || !(Symbol.asyncIterator in source)) {
    throw invalid('source', 'wrong_kind')
  }
  if (declared === undefined) throw invalid('file_size', 'missing')
  return {
    size: declared,
    isOnce: true,
    parts: (most) => regrouped(source, declared, most),
    release: () => release(source),
  }
}

/** An upload that somebody else makes: a browser sends the parts to `upload_url`, each next one to the `next_url` of the
 *  answer before (202), the last answer is the file. A part must never be sent twice; only the last may go again after a
 *  silence, and 409 then says that it had arrived. */
export async function openSession(drive: Transport, input: SessionInput): Promise<UploadSession> {
  const body = checked(SESSION, sessionInput, input)
  return readBody(sessionShape, SESSION, await drive.send(SESSION, { body }))
}

export async function upload(
  drive: Transport,
  source: FileSource,
  input: UploadOptions,
  /** The files a session that has filled up may have made. */
  madeSince: (asked: SessionInput, since: number) => Promise<DriveFile[]>,
): Promise<DriveFile> {
  const { file_name, content_type, file_size, file_uuid, with_preview, onProgress } = checked(SESSION, options, input)
  const content = contentOf(source, file_size)
  const name = file_name ?? content.name
  if (name === undefined) throw invalid('file_name', 'missing')
  /* amo opens a session for an empty file and then takes no part of it. */
  if (content.size === 0) throw invalid('file_size', 'empty')
  const asked: SessionInput = {
    file_name: name,
    file_size: content.size,
    content_type: content_type ?? content.type,
    file_uuid,
    with_preview,
  }
  const report = (sent: number): void => {
    try {
      onProgress?.(sent, content.size)
    } catch {
      /* A fault of a progress bar must not take the place of what has become of the file. */
    }
  }

  let isRead = false
  /* The first silence about a part: bytes are with amo and nobody has said what became of them. No later failure may take
     its place with «nothing was written». */
  let silence: AmoError | undefined
  /* The file may be there: another session could make a second one. */
  let mayBeMade = false

  const pause = (attempt: number) => sleep(PAUSES_MS[attempt - 1] ?? PAUSES_MS[2], drive.signal)

  async function send(url: string, raw: Uint8Array<ArrayBuffer>): Promise<Answer> {
    try {
      return await drive.send(PART, { url, raw })
    } catch (error) {
      if (isAmoError(error, 'unknown_outcome')) silence ??= error
      throw error
    }
  }

  /** The last part, which may go again after a silence. `undefined`: it had arrived, and the answer with the file is gone. */
  async function sendLast(url: string, raw: Uint8Array<ArrayBuffer>): Promise<DriveFile | undefined> {
    for (let attempt = 1; ; attempt += 1) {
      let answer: Answer
      try {
        // oxlint-disable-next-line no-await-in-loop -- the next try only after the one before
        answer = await send(url, raw)
      } catch (error) {
        if (mayBeMade && isAmoError(error, 'invalid') && error.status === 409) return undefined
        if (!isAmoError(error, 'unknown_outcome')) throw error
        mayBeMade = true
        if (attempt >= drive.attempts) throw error
        // oxlint-disable-next-line no-await-in-loop -- a pause between the tries
        await pause(attempt)
        continue
      }
      mayBeMade = true
      /* amo waits for more than it was told of. */
      if (answer.status !== 200) {
        throw new AmoError('unknown_outcome', { operation: PART, faults: [{ path: '', code: 'not_finished' }] })
      }
      return readBody(driveFileShape, PART, answer)
    }
  }

  async function lookUp(since: number): Promise<DriveFile> {
    for (let attempt = 1; ; attempt += 1) {
      /* A search that fails has found nothing, and its failure is not what the caller is to hear. */
      // oxlint-disable-next-line no-await-in-loop -- asked again: a list shows a new file a moment late
      const found = await madeSince(asked, since).catch(() => [])
      const [file, other] = found
      if (file && !other) return file
      if (other) {
        const faults = found.map((one) => ({ path: one.uuid, code: 'one_of_several' }))
        throw new AmoError('unknown_outcome', { operation: PART, faults })
      }
      if (attempt >= drive.attempts) {
        throw new AmoError('unknown_outcome', { operation: PART, faults: [{ path: '', code: 'made_but_not_found' }] })
      }
      // oxlint-disable-next-line no-await-in-loop -- a pause between the searches
      await pause(attempt)
    }
  }

  async function once(): Promise<DriveFile> {
    const since = Math.floor(Date.now() / 1000) - CLOCKS_APART_S
    const session = await openSession(drive, asked)
    let url = session.upload_url
    let sent = 0
    for await (const part of content.parts(session.max_part_size)) {
      isRead = true
      sent += part.byteLength
      if (sent === content.size) {
        const file = (await sendLast(url, part)) ?? (await lookUp(since))
        report(sent)
        return file
      }
      const answer = await send(url, part)
      if (answer.status === 200) {
        /* A file before its last byte: something on the way has sent a part twice. */
        mayBeMade = true
        const { uuid: broken } = readBody(driveFileShape, PART, answer)
        throw new AmoError('unknown_outcome', { operation: PART, faults: [{ path: broken, code: 'finished_early' }] })
      }
      url = readBody(takenShape, PART, answer).next_url
      report(sent)
    }
    /* A file that has shrunk while it was read. */
    throw invalid('file_size', 'not_the_size')
  }

  async function repeated(): Promise<DriveFile> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- the next session only after the one before has failed
        return await once()
      } catch (error) {
        /* A lost answer, or a session that is gone: nothing of it serves, and everything goes again. */
        const isGone = isAmoError(error, 'unknown_outcome', 'not_found')
        if (!isGone || mayBeMade || attempt >= drive.attempts || (content.isOnce && isRead)) throw error
        // oxlint-disable-next-line no-await-in-loop -- amo is not asked again at once
        await pause(attempt)
      }
    }
  }

  try {
    return await repeated()
  } catch (error) {
    content.release?.()
    if (isAmoError(error, 'unknown_outcome')) throw error
    if (silence) throw silence
    /* A session amo has forgotten has taken nothing. */
    if (isAmoError(error, 'not_found')) {
      const { operation, status } = error
      throw new AmoError('unavailable', { operation, status, faults: [{ path: '', code: 'session_gone' }] })
    }
    throw error
  }
}
