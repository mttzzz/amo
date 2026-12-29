import { z } from '#zod'

import { readAll, readList } from './answers.ts'
import type { Directory } from './directory.ts'
import type { Turns } from './entities.ts'
import { AmoError, isAmoError } from './errors.ts'
import { afterWrite, checked, checkId, getNamed, removeOne, saysNothing, writeMany, writeOne } from './requests.ts'
import { listOf, selfLinks } from './shapes/common.ts'
import { pipelineShape, stageShape } from './shapes/setup.ts'
import { extra, softObject } from './shapes/soft.ts'
import { sorted } from './sorted.ts'
import { keepable } from './text.ts'
import type { Answer, Parts, Transport } from './transport.ts'

/* PIPELINES, THEIR STAGES AND THE REASONS A DEAL IS LOST FOR. Every write of a pipeline tells the directory that its
   pipelines are old. What amo does otherwise than its reference says stands in docs/facts.md, «Pipelines and stages». */

/** The colours a stage can be given. A stage of amo's own (`#99ccff`) may carry one that no write takes back. */
export const STAGE_COLOURS = [
  '#fffeb2',
  '#fffd7f',
  '#fff000',
  '#ffeab2',
  '#ffdc7f',
  '#ffce5a',
  '#ffdbdb',
  '#ffc8c8',
  '#ff8f92',
  '#d6eaff',
  '#c1e0ff',
  '#98cbff',
  '#ebffb1',
  '#deff81',
  '#87f2c0',
  '#f9deff',
  '#f3beff',
  '#ccc8f9',
  '#eb93ff',
  '#f2f3f4',
  '#e6e8ea',
] as const
export type StageColour = (typeof STAGE_COLOURS)[number]

/** 142 «won» and 143 «lost» stand in every pipeline; their names are given only when the pipeline is made. */
const CLOSED = [142, 143] as const
const isClosed = (id: number): boolean => id === 142 || id === 143

const id = z.int().positive()
const name = z.string().transform(keepable).pipe(z.string().max(255).regex(/\S/u))
const level = z.enum(['newbie', 'candidate', 'master'])
const described = z.string().transform(keepable).pipe(z.string().min(1).max(1000))
const colour = z.enum(STAGE_COLOURS)
const stageSort = z.int().min(1).max(10_000)
const pipelineSort = z.int().min(1).max(5000)

const oneForLevel = (list: readonly { level: string }[]): boolean =>
  new Set(list.map((one) => one.level)).size === list.length
const newDescriptions = z
  .array(z.strictObject({ level, description: described }))
  .min(1)
  .refine(oneForLevel, { path: ['level'] })

const newStage = {
  name,
  sort: stageSort.optional(),
  color: colour.optional(),
  descriptions: newDescriptions.optional(),
}
const stageInput = z.strictObject(newStage)
const stageChange = z.strictObject({
  name: name.optional(),
  sort: stageSort.optional(),
  color: colour.optional(),
  /** By level; `null` takes a description away. Levels that are not named stay. */
  descriptions: z
    .array(z.strictObject({ id: id.optional(), level, description: described.nullable() }))
    .min(1)
    .refine(oneForLevel, { path: ['level'] })
    .optional(),
})

const pipelineInput = z.strictObject({
  name,
  /** The place among the pipelines; the last by default. amo renumbers them. */
  sort: pipelineSort.optional(),
  is_main: z.boolean().optional(),
  /** Whether new requests land in the incoming stage; `true` by default, as in amo's own page. */
  is_unsorted_on: z.boolean().optional(),
  /** In their order. `{ id: 142, name }` renames a closed stage, which only a creation can. */
  statuses: z
    .array(
      z
        .strictObject({ ...newStage, id: z.union([z.literal(CLOSED[0]), z.literal(CLOSED[1])]).optional() })
        .refine((stage) => stage.id === undefined || (!stage.sort && !stage.color && !stage.descriptions), {
          path: ['id'],
        }),
    )
    .min(1),
})
const pipelineChange = z.strictObject({
  name: name.optional(),
  sort: pipelineSort.optional(),
  /** `false` is refused of the main one: name another main one instead. */
  is_main: z.boolean().optional(),
  is_unsorted_on: z.boolean().optional(),
})

export type PipelineInput = z.input<typeof pipelineInput>
export type PipelineChange = z.input<typeof pipelineChange>
export type StageInput = z.input<typeof stageInput>
export type StageChange = z.input<typeof stageChange>

const description = softObject({ id: z.int(), level: z.string(), description: z.string() })
const stageDetails = softObject({
  ...stageShape.shape,
  account_id: extra(z.int()),
  _links: selfLinks,
  is_editable: extra(z.boolean().nullable()),
  /** Asked for by `{ descriptions: true }`. */
  descriptions: listOf(description).nullish(),
})
export type StageDetails = z.infer<typeof stageDetails>

const pipelineDetails = softObject({
  ...pipelineShape.shape,
  account_id: extra(z.int()),
  _links: selfLinks,
  _embedded: softObject({ statuses: z.array(stageDetails).min(1) }),
})
export type PipelineDetails = z.infer<typeof pipelineDetails>

export interface StageReading {
  descriptions?: boolean
}

export interface Stages {
  /** In the order of the pipeline: the incoming one, the others, «won», «lost». */
  all: (options?: StageReading) => Promise<StageDetails[]>
  get: (id: number, options?: StageReading) => Promise<StageDetails | null>
  /** By default the last before the closed ones. A pipeline holds 100 stages. */
  create: (input: StageInput) => Promise<StageDetails>
  createMany: (inputs: readonly StageInput[]) => Promise<StageDetails[]>
  /**
   * `null`: nothing was named and nothing sent. amo takes a change for the whole stage, so it is read first and sent with
   * what is not named. A stage whose colour no write takes back (`invalid`, `color` `unwritable`) is changed only with a
   * `color` named. The incoming and the closed stages cannot be changed. Changes of one stage by one client wait for each
   * other; **between programs the last one wins with all it has read**.
   */
  update: (id: number, change: StageChange) => Promise<StageDetails | null>
  /** `false`: there was none. **Deals in the stage are moved to the first ordinary stage without a word.** */
  remove: (id: number) => Promise<boolean>
}

export interface Pipelines {
  all: () => Promise<PipelineDetails[]>
  get: (id: number) => Promise<PipelineDetails | null>
  /**
   * An account holds 49 (`invalid`, `limit_reached`). After `unknown_outcome` look with `all()` before trying again: amo
   * has at times left a pipeline with no stages of its own behind a failure.
   */
  create: (input: PipelineInput) => Promise<PipelineDetails>
  createMany: (inputs: readonly PipelineInput[]) => Promise<PipelineDetails[]>
  /** `null`: nothing was named and nothing sent. **The answer lacks the incoming stage**, `get` has it. */
  update: (id: number, change: PipelineChange) => Promise<PipelineDetails | null>
  /**
   * `false`: there was none. One that holds deals is refused (`invalid`, `has_leads`), and so is the last one
   * (`last_pipeline`); **one whose deals lie in the bin is removed**, and removing the main one **makes another the main
   * one** without a word.
   */
  remove: (id: number) => Promise<boolean>
  stages: (pipelineId: number) => Stages
}

const reasonShape = softObject({
  id,
  name: z.string(),
  sort: z.int(),
  created_at: z.int(),
  updated_at: z.int(),
  _links: selfLinks,
})
export type LossReason = z.infer<typeof reasonShape>

const reasonInput = z.strictObject({ name, sort: z.int().min(1).max(100_000).optional() })
const reasonChange = reasonInput.partial()
export type LossReasonInput = z.input<typeof reasonInput>
export type LossReasonChange = z.input<typeof reasonChange>

export interface LossReasons {
  all: () => Promise<LossReason[]>
  get: (id: number) => Promise<LossReason | null>
  /** **A new reason renumbers the `sort` of all the others.** The reference knows no writes: amo takes them. */
  create: (input: LossReasonInput) => Promise<LossReason>
  createMany: (inputs: readonly LossReasonInput[]) => Promise<LossReason[]>
  /** `null`: nothing was named and nothing sent. */
  update: (id: number, change: LossReasonChange) => Promise<LossReason | null>
  /** `false`: there was none. */
  remove: (id: number) => Promise<boolean>
}

const REASONS = 'GET /api/v4/leads/loss_reasons'
const REASON = 'GET /api/v4/leads/loss_reasons/{id}'
const ADD_REASON = 'POST /api/v4/leads/loss_reasons'
const EDIT_REASON = 'PATCH /api/v4/leads/loss_reasons/{id}'
const REMOVE_REASON = 'DELETE /api/v4/leads/loss_reasons/{id}'

const LIST = 'GET /api/v4/leads/pipelines'
const ADD = 'POST /api/v4/leads/pipelines'
const GET = 'GET /api/v4/leads/pipelines/{id}'
const EDIT = 'PATCH /api/v4/leads/pipelines/{id}'
const REMOVE = 'DELETE /api/v4/leads/pipelines/{id}'
const STAGES = 'GET /api/v4/leads/pipelines/{pipeline_id}/statuses'
const ADD_STAGE = 'POST /api/v4/leads/pipelines/{pipeline_id}/statuses'
const GET_STAGE = 'GET /api/v4/leads/pipelines/{pipeline_id}/statuses/{id}'
const EDIT_STAGE = 'PATCH /api/v4/leads/pipelines/{pipeline_id}/statuses/{id}'
const REMOVE_STAGE = 'DELETE /api/v4/leads/pipelines/{pipeline_id}/statuses/{id}'

const withDescriptions = ({ descriptions }: StageReading = {}) => ({ with: descriptions ? 'descriptions' : undefined })

/* Of the id of what is not there amo says «not a valid choice», not 404. */
const isNoSuchId = (error: unknown): boolean =>
  isAmoError(error, 'invalid') && error.faults.some(({ path }) => path === 'id')

/** A removal that answers `false` for what is gone already. */
async function removeKnown(
  transport: Transport,
  operation: string,
  parts: Parts,
  find: () => Promise<unknown>,
): Promise<boolean> {
  try {
    return await removeOne(transport, operation, parts)
  } catch (error) {
    if (isNoSuchId(error) && (await find()) === null) return false
    throw error
  }
}

/* A new pipeline with its stages in the order they were named, and what is left to write of each. amo keeps no
   description of a creation, so it is written stage by stage after it. */
function planned({ statuses, ...input }: z.output<typeof pipelineInput>) {
  const placed = statuses
    .filter((stage) => stage.id === undefined)
    .map((stage, index) => ({ stage, place: stage.sort ?? (index + 1) * 10 }))
  const own = sorted(placed, (a, b) => a.place - b.place).map(({ stage }) => stage)
  const closed = statuses.filter((stage) => stage.id !== undefined)
  return {
    body: {
      sort: 5000,
      is_main: false,
      is_unsorted_on: true,
      ...input,
      _embedded: {
        statuses: [
          ...own.map(({ name: title, color }, index) => ({ name: title, color, sort: (index + 1) * 10 })),
          ...closed.map(({ id: stageId, name: title }) => ({ id: stageId, name: title })),
        ],
      },
    },
    descriptions: own.map((stage) => stage.descriptions),
  }
}

export function createLossReasons(transport: Transport): LossReasons {
  const get = async (reason: number): Promise<LossReason | null> => {
    checkId(REASON, reason)
    return getNamed(transport, REASON, reasonShape, { path: { id: reason } })
  }
  async function createMany(inputs: readonly LossReasonInput[]): Promise<LossReason[]> {
    const body = checked(ADD_REASON, z.array(reasonInput), inputs)
    return writeMany(transport, ADD_REASON, { key: 'loss_reasons', shape: reasonShape, body })
  }
  return {
    /* amo gives them all whatever page is asked. */
    async all() {
      const answer = await transport.send(REASONS)
      return readAll(reasonShape, REASONS, answer, readList('loss_reasons', REASONS, answer).elements)
    },
    get,
    async create(input) {
      const [made] = await createMany([input])
      return made!
    },
    createMany,
    async update(reason, change) {
      checkId(EDIT_REASON, reason)
      const asked = checked(EDIT_REASON, reasonChange, change)
      if (saysNothing(asked)) return null
      const missing = () =>
        new AmoError('not_found', { operation: EDIT_REASON, faults: [{ path: 'id', code: 'not_found' }] })
      /* A change without the name is refused. */
      const known = asked.name === undefined ? await get(reason) : null
      if (asked.name === undefined && known === null) throw missing()
      const body = { ...asked, name: asked.name ?? known?.name }
      try {
        return await writeOne(transport, EDIT_REASON, reasonShape, { path: { id: reason }, body })
      } catch (error) {
        if (isNoSuchId(error) && (await get(reason)) === null) throw missing()
        throw error
      }
    },
    async remove(reason) {
      checkId(REMOVE_REASON, reason)
      return removeOne(transport, REMOVE_REASON, { path: { id: reason } })
    },
  }
}

/** Guards the writes amo refuses: the two closed stages stand in every pipeline as they are. */
function refuseClosed(operation: string, stageId: number): void {
  checkId(operation, stageId)
  if (isClosed(stageId)) throw new AmoError('invalid', { operation, faults: [{ path: 'id', code: 'not_editable' }] })
}

/* An account without a pipeline does not exist, and a pipeline without stages neither: an empty list is amo failing. */
function readSome<T>(shape: z.ZodType<T>, operation: string, key: string, answer: Answer): T[] {
  const { elements } = readList(key, operation, answer)
  if (elements.length === 0) throw new AmoError('unavailable', { operation, status: answer.status })
  return readAll(shape, operation, answer, elements)
}

export function createPipelines(transport: Transport, directory: Directory, turns: Turns): Pipelines {
  const forget = () => directory.forget('pipelines')

  const get = async (pipelineId: number): Promise<PipelineDetails | null> => {
    checkId(GET, pipelineId)
    return getNamed(transport, GET, pipelineDetails, { path: { id: pipelineId } })
  }

  function stages(pipeline_id: number): Stages {
    checkId(STAGES, pipeline_id, 'pipeline_id')
    const at = (stageId: number) => ({ pipeline_id, id: stageId })

    const getStage = async (stageId: number, options?: StageReading): Promise<StageDetails | null> => {
      checkId(GET_STAGE, stageId)
      return getNamed(transport, GET_STAGE, stageDetails, { path: at(stageId), query: withDescriptions(options) })
    }
    const queueOf = (stageId: number) => `stage ${pipeline_id} ${stageId}`
    async function changeStage(stageId: number, asked: z.output<typeof stageChange>): Promise<StageDetails> {
      const current = await getStage(stageId, { descriptions: true })
      if (!current)
        throw new AmoError('not_found', { operation: EDIT_STAGE, faults: [{ path: 'id', code: 'not_found' }] })
      if (current.type === 1)
        throw new AmoError('invalid', { operation: EDIT_STAGE, faults: [{ path: 'id', code: 'not_editable' }] })
      const color = asked.color ?? current.color
      if (!colour.safeParse(color).success)
        throw new AmoError('invalid', { operation: EDIT_STAGE, faults: [{ path: 'color', code: 'unwritable' }] })
      const descriptions = asked.descriptions?.flatMap(({ id: given, level: whose, description: words }) => {
        const known = given ?? current.descriptions?.find((one) => one.level === whose)?.id
        /* An empty text takes the description away; there is nothing to take where there is none. */
        if (words === null) return known === undefined ? [] : [{ id: known, level: whose, description: '' }]
        return [{ id: known, level: whose, description: words }]
      })
      const body = {
        name: asked.name ?? current.name,
        sort: asked.sort ?? current.sort,
        color,
        descriptions: descriptions?.length ? descriptions : undefined,
      }
      try {
        return await writeOne(transport, EDIT_STAGE, stageDetails, { path: at(stageId), body })
      } finally {
        await forget()
      }
    }
    async function createStages(inputs: readonly StageInput[]): Promise<StageDetails[]> {
      const asked = checked(ADD_STAGE, z.array(stageInput), inputs)
      const body = asked.map((stage) => ({ sort: 10_000, ...stage }))
      try {
        return await writeMany(transport, ADD_STAGE, {
          key: 'statuses',
          path: { pipeline_id },
          shape: stageDetails,
          body,
        })
      } finally {
        await forget()
      }
    }

    return {
      async all(options) {
        const answer = await transport.send(STAGES, { path: { pipeline_id }, query: withDescriptions(options) })
        return readSome(stageDetails, STAGES, 'statuses', answer)
      },
      get: getStage,
      async create(input) {
        const [made] = await createStages([input])
        return made!
      },
      createMany: createStages,
      async update(stageId, change) {
        refuseClosed(EDIT_STAGE, stageId)
        const asked = checked(EDIT_STAGE, stageChange, change)
        if (saysNothing(asked)) return null
        /* Read and written whole: two changes of one stage must not pass each other. */
        return turns(queueOf(stageId), () => changeStage(stageId, asked))
      },
      async remove(stageId) {
        refuseClosed(REMOVE_STAGE, stageId)
        return turns(queueOf(stageId), async () => {
          try {
            return await removeKnown(transport, REMOVE_STAGE, { path: at(stageId) }, () => getStage(stageId))
          } finally {
            await forget()
          }
        })
      },
    }
  }

  async function createMany(inputs: readonly PipelineInput[]): Promise<PipelineDetails[]> {
    const plans = checked(ADD, z.array(pipelineInput), inputs).map(planned)
    try {
      const made = await writeMany(transport, ADD, {
        key: 'pipelines',
        shape: pipelineDetails,
        body: plans.map((plan) => plan.body),
      })
      const describe = async () => {
        for (const [index, pipeline] of made.entries()) {
          const statuses = pipeline._embedded.statuses
          const open = statuses.filter((stage) => stage.type !== 1 && !isClosed(stage.id))
          const own = sorted(open, (a, b) => a.sort - b.sort)
          for (const [place, stage] of own.entries()) {
            const descriptions = plans[index]?.descriptions[place]
            if (!descriptions) continue
            const body = { name: stage.name, sort: stage.sort, color: stage.color, descriptions }
            // oxlint-disable-next-line no-await-in-loop -- one after another, as the budget would have them anyway
            statuses[statuses.indexOf(stage)] = await writeOne(transport, EDIT_STAGE, stageDetails, {
              path: { pipeline_id: pipeline.id, id: stage.id },
              body,
            })
          }
        }
        return made
      }
      return await afterWrite(
        ADD,
        describe,
        made.map((pipeline) => pipeline.id),
      )
    } finally {
      await forget()
    }
  }

  return {
    async all() {
      return readSome(pipelineDetails, LIST, 'pipelines', await transport.send(LIST))
    },
    get,
    async create(input) {
      const [made] = await createMany([input])
      return made!
    },
    createMany,
    async update(pipelineId, change) {
      checkId(EDIT, pipelineId)
      const body = checked(EDIT, pipelineChange, change)
      if (saysNothing(body)) return null
      try {
        return await writeOne(transport, EDIT, pipelineDetails, { path: { id: pipelineId }, body })
      } catch (error) {
        if (isNoSuchId(error) && (await get(pipelineId)) === null)
          throw new AmoError('not_found', { operation: EDIT, status: 400, faults: [{ path: 'id', code: 'not_found' }] })
        throw error
      } finally {
        await forget()
      }
    },
    async remove(pipelineId) {
      checkId(REMOVE, pipelineId)
      try {
        return await removeKnown(transport, REMOVE, { path: { id: pipelineId } }, () => get(pipelineId))
      } catch (error) {
        /* amo's words for the last one are not known: a refusal without a name, and no other pipeline there. */
        if (!isAmoError(error, 'invalid') || error.faults.length > 0) throw error
        const all = readSome(pipelineDetails, LIST, 'pipelines', await transport.send(LIST))
        if (all.length > 1) throw error
        const faults = [{ path: '', code: 'last_pipeline' }]
        throw new AmoError('invalid', { operation: REMOVE, status: error.status, faults })
      } finally {
        await forget()
      }
    },
    stages,
  }
}
