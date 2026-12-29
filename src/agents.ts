import { z } from '#zod'

import { AmoError } from './errors.ts'
import { Draft } from './inputs.ts'
import { everyOf, type ListRequest, type Page, pagesOf } from './pages.ts'
import { checked, getNamed, removeOne, saysNothing, writeMany, writeOne } from './requests.ts'
import { extra, softObject } from './shapes/soft.ts'
import type { Transport } from './transport.ts'

/* AGENTS OF AMMA, amoCRM's assistant, and what Kommo's AI agent reads. Both are things an integration makes for itself.
   Agents: an integration has two at most, an account ten; the integration needs the right «Амма» (403 without it), and an
   account without Amma answers 402 (`not_paid`). Neither can be seen before asking. The AI sources and the import of products
   live on a host of Kommo's (`airewriter.kommo.com`): **a key of an amoCRM account is refused there** (403, `forbidden`,
   seen); they are written from the reference and have never been run. */

export const agentShape = softObject({
  id: z.string().min(1),
  name: z.string(),
  description: z.string(),
  /** A list tells neither of the two, `get` does. */
  system_prompt: z.string().optional(),
  ai_instructions: z.string().optional(),
  /** The address of the picture in amoCRM, not the one given. */
  avatar: extra(z.string().nullable()),
  /** `S`, `M` or `L`. */
  model_size: z.string(),
  mcp: softObject({ url: z.string(), transport: z.string(), has_headers: z.boolean() }),
  is_active: z.boolean(),
  client_uuid: z.string(),
  created_by: extra(z.int().nullable()),
  created_at: z.int(),
  updated_at: z.int(),
})
export type Agent = z.infer<typeof agentShape>

const https = z
  .string()
  .max(2048)
  .regex(/^https:\/\//u)
/* amo puts its own values into these. */
const reserved = /^x-(?:account-id|user-id|context)$/iu
const mcp = z.strictObject({
  /** A public address. */
  url: https,
  transport: z.enum(['streamable-http', 'sse']).optional(),
  headers: z
    .record(
      z
        .string()
        .max(128)
        .refine((name) => !reserved.test(name)),
      z.string().max(1024),
    )
    .optional(),
})
const parts = {
  name: z.string().min(1).max(255),
  description: z.string().min(1).max(1024),
  /** Its character and rules of work. */
  system_prompt: z.string().min(1).max(10_000),
  /** When Amma is to pass a request on to it. */
  ai_instructions: z.string().max(1024).optional(),
  /** A public picture of 2 MB at most, taken into amoCRM. */
  avatar: https.optional(),
  model_size: z.enum(['S', 'M', 'L']).optional(),
  mcp,
  is_active: z.boolean().optional(),
}
const agentInput = z.strictObject(parts)
/* amo wants at least one thing, and the whole of `mcp` when it is named. */
const agentChange = z.strictObject(parts).partial()
export type AgentInput = z.input<typeof agentInput>
export type AgentChange = z.input<typeof agentChange>

export interface Agents {
  /** Those this integration has made. */
  pages: (options?: { limit?: number }) => AsyncGenerator<Page<Agent>, void, void>
  all: () => Promise<Agent[]>
  get: (id: string) => Promise<Agent | null>
  create: (input: AgentInput) => Promise<Agent>
  /** All or none. */
  createMany: (inputs: readonly AgentInput[]) => Promise<Agent[]>
  /** `null`: nothing was named. `mcp` is replaced whole. */
  update: (id: string, change: AgentChange) => Promise<Agent | null>
  /** `false`: there was none. */
  remove: (id: string) => Promise<boolean>
}

const LIST = 'GET /api/v4/amma/agents'
const ONE = 'GET /api/v4/amma/agents/{id}'
const ADD = 'POST /api/v4/amma/agents'
const EDIT = 'PATCH /api/v4/amma/agents/{id}'
const DROP = 'DELETE /api/v4/amma/agents/{id}'
/* amo refuses more. */
const AT_ONCE = 50

/* An empty one would fall out of the path, and the address of one would be that of the list. */
function checkUuid(operation: string, id: string): void {
  if (id !== '') return
  throw new AmoError('invalid', { operation, faults: [{ path: 'id', code: 'wrong_kind' }] })
}

const request = (limit = AT_ONCE): ListRequest<Agent> => ({
  operation: LIST,
  key: 'agents',
  shape: agentShape,
  parts: {},
  limit: Math.min(limit, AT_ONCE),
})

export function createAgents(transport: Transport): Agents {
  async function createMany(inputs: readonly AgentInput[]): Promise<Agent[]> {
    const draft = new Draft(ADD)
    const body = inputs.map((input, place) => draft.read(agentInput, input, inputs.length === 1 ? '' : `${place}.`))
    draft.finish()
    const given = body.filter((one) => one !== undefined)
    return writeMany(transport, ADD, { key: 'agents', shape: agentShape, body: given })
  }

  return {
    pages: ({ limit } = {}) => pagesOf(transport, request(limit)),
    all: () => everyOf(transport, request()),
    async get(id) {
      checkUuid(ONE, id)
      return getNamed(transport, ONE, agentShape, { path: { id } })
    },
    async create(input) {
      const [agent] = await createMany([input])
      if (!agent) throw new AmoError('unknown_outcome', { operation: ADD })
      return agent
    },
    createMany,
    async update(id, change) {
      checkUuid(EDIT, id)
      const body = checked(EDIT, agentChange, change)
      if (saysNothing(body)) return null
      return writeOne(transport, EDIT, agentShape, { path: { id }, body })
    },
    async remove(id) {
      checkUuid(DROP, id)
      return removeOne(transport, DROP, { path: { id } })
    },
  }
}

/** Where Kommo's AI is; the reference gives no other. */
export const AI_ORIGIN = 'https://airewriter.kommo.com'

export const aiSourceShape = softObject({
  id: z.int().positive(),
  name: z.string(),
  updated_at: z.int(),
  updated_by: extra(z.int().nullable()),
  code: z.string().nullish(),
})
export type AiSource = z.infer<typeof aiSourceShape>

const CODES = [
  'contact_information',
  'privacy_policy',
  'return_and_refund_policy',
  'shipping_policy',
  'terms_of_service',
] as const
const language = z.enum(['en', 'es', 'pt', 'ru', 'tr', 'id'])
const kind = {
  /** One of the two: a source serves either the agent or the suggested replies. */
  available_functions: z.tuple([z.enum(['agent', 'suggested_reply'])]),
  /** What the agent may answer from it; suggested replies ignore it. */
  code: z.enum(CODES).optional(),
}
const textSource = z.strictObject({
  name: z.string().min(1),
  lang: language,
  /** 10 to 5000 characters for the agent, to 2000 for replies. */
  text: z.string().min(10).max(5000),
  ...kind,
})
const urlSource = z.strictObject({
  url: z.string().regex(/^https?:\/\//u),
  /** Also the pages below it. */
  with_nested: z.boolean().optional(),
  ...kind,
})
const fileSource = z.strictObject({
  /** The download address of the file on Drive, and its uuid once more. */
  url: z.string().regex(/^https?:\/\//u),
  file_uuid: z.string().min(1),
  lang: language,
  ...kind,
})
export type AiTextInput = z.input<typeof textSource>
export type AiUrlInput = z.input<typeof urlSource>
export type AiFileInput = z.input<typeof fileSource>

export interface Ai {
  /** A source of one's own words. amo refuses a name it already has, and more sources than the plan allows. */
  addText: (input: AiTextInput) => Promise<AiSource>
  addUrl: (input: AiUrlInput) => Promise<AiSource>
  addFile: (input: AiFileInput) => Promise<AiSource>
  /** Asks amo to read the products of the account into what the agent knows; done in its own time. */
  importProducts: () => Promise<void>
}

const TEXT = 'POST /api/v2/sources/text'
const URL_SOURCE = 'POST /api/v2/sources/url'
const FILE = 'POST /api/v2/sources/file'
const IMPORT = 'POST /api/v2/agent/knowledges/products/import'

/** `transport` goes to `AI_ORIGIN`. */
export function createAi(transport: Transport): Ai {
  /* The host takes the keys of Kommo alone: a key of amoCRM is not sent there. `transport.origin` is the account's. */
  function requireKommo(operation: string): void {
    if (new URL(transport.origin).hostname.endsWith('.kommo.com')) return
    throw new AmoError('switched_off', { operation, faults: [{ path: 'ai', code: 'switched_off' }] })
  }

  const add = async <T>(operation: string, shape: z.ZodType<T>, input: unknown) => {
    requireKommo(operation)
    return writeOne(transport, operation, aiSourceShape, { body: checked(operation, shape, input) })
  }

  return {
    addText: (input) => add(TEXT, textSource, input),
    addUrl: (input) => add(URL_SOURCE, urlSource, input),
    addFile: (input) => add(FILE, fileSource, input),
    async importProducts() {
      requireKommo(IMPORT)
      await writeOne(transport, IMPORT, softObject({ status: z.literal('success') }), {})
    },
  }
}
