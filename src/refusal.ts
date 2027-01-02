import { z } from '#zod'

import type { AmoErrorKind, Fault } from './errors.ts'

/* WHAT A 4xx MEANS. amo's codes are few and its texts many: here stand the texts that change what has to be done. */

const problem = z.object({
  /* Drive names its refusal here (`ErrFileSizeLimitExceeded`); the API says «Bad Request». */
  title: z.string().optional().catch(undefined),
  detail: z.string().optional().catch(undefined),
  /* The older addresses of bots and the chats host speak so, without a `detail`. */
  message: z.string().optional().catch(undefined),
  hint: z.string().optional().catch(undefined),
  /* The chats host names its refusal alone: `{ "error_type": "ORIGIN_NOT_REGISTERED", "error_code": 404 }`. */
  error_type: z.string().optional().catch(undefined),
  /* In a shape we do not know it must not take the detail with it. */
  'validation-errors': z
    .array(
      z.object({
        /* The place of the element in the request, as amo counts from 0. */
        request_id: z.union([z.string(), z.number()]).optional(),
        errors: z.array(z.object({ code: z.string(), path: z.string(), detail: z.string().optional() })),
      }),
    )
    .optional()
    .catch(undefined),
  /* Of a change of several: who is refused, by his id; the others are written. Sources tell it by the place in the request,
     short links name the contacts that are not there. */
  errors: z
    .union([
      z.record(z.string().regex(/^\d+$/u), z.unknown()),
      z.array(z.object({ request_id: z.coerce.string(), errors: z.object({ code: z.string(), path: z.string() }) })),
      /* Templates of chats name whom they mean in words alone, and write nothing. */
      z.array(z.object({ code: z.string(), path: z.string(), detail: z.string() })),
      /* New notes that are refused, when those stand first in the request: PHP makes a list of their places. 226: the card
         is not there. */
      z.array(z.object({ code: z.int() })),
      /* Calls nobody or nothing takes, by their `request_id`: 263 for a phone nobody has. */
      z.array(z.object({ request_id: z.coerce.string(), status: z.int() })),
      /* A refused filter of events. */
      z.object({ key: z.string(), value: z.unknown().optional() }),
      /* PHP: a list when the missing ones stand first, an object by their places when they do not. */
      z.object({
        contacts_not_found: z.union([z.array(z.coerce.string()), z.record(z.string(), z.coerce.string())]),
      }),
    ])
    .optional()
    .catch(undefined),
})

/** `passing`: a fault of amo's own under the code of a wrong request, or a refusal nobody can read. `no_scope`: the
 *  integration has not asked for the right. */
type Refusal = { kind: AmoErrorKind | 'passing' | 'no_scope'; faults: Fault[] }

const TOO_LONG = /should have (?<max>\d+) characters? or less/u

/** Which element of the request a fault is of, where amo says it. A write of several puts it into the path (`placed`). */
export const elementOf = new WeakMap<Fault, number>()

function faultOf({ code, path, detail }: { code: string; path: string; detail?: string }): Fault {
  /* More fields than an entity may have: amo calls it `TooMany`, as it does many other things. */
  if (detail === 'Limits overflow') return { path, code: 'limit_reached' }
  const max = TOO_LONG.exec(detail ?? '')?.groups?.max
  return max === undefined ? { path, code } : { path, code, max: Number(max) }
}

function faultsOf(body: z.infer<typeof problem>): Fault[] {
  if (body.title?.startsWith('Err')) return [{ path: '', code: body.title }]
  if (body.hint) return [{ path: 'hint', code: body.hint }]
  if (body.error_type) return [{ path: '', code: body.error_type }]
  return (body['validation-errors'] ?? []).flatMap(({ request_id, errors }) =>
    errors.map((error) => {
      const fault = faultOf(error)
      const element = Number(request_id)
      if (request_id !== undefined && Number.isInteger(element)) elementOf.set(fault, element)
      return fault
    }),
  )
}

/* What is written to does not exist. By its code: the owner of a call (263), a purchase; by its
   text: a note (225), the owner of a task (237), the task itself, a customer of a purchase (282), the list of an element (288, 298), a customer by name,
   the contact or company of an incoming request. */
const NO_SUCH_THING = /"status":263\b|"message":"Error 282\."/u
const NO_SUCH_TEXT =
  /^Код ошибки (?:225|237)\b|^Error (?:282|288|298)\b|^(?:Customer|Entity) not found$|^Can not found linked entities by id$/u
/* The plan is exceeded: a PATCH of a deal, a new deal, a new contact. */
const OVER_PLAN = /^(?:Not enough rights|Payment Required)$|Код ошибки 205\b/u

/* The entities a bot is run on. Of several amo names all of them, not the missing one. */
const NOT_FOUND_OR_HIDDEN = /^Entity not found or no rights: \d+(?:, \d+)*$/u
/* Nothing about the request can cure these: a function is switched off in the account, stands in another mode, is not paid, or
   the integration lacks a part of itself. The switch is named, and where it can be seen beforehand stands in docs/client.md. */
const SWITCHES: readonly [RegExp, string][] = [
  [/^Integration needs widget to perform this operation$/u, 'widget'],
  [/^Channel must be linked to your client, please setup channel first$|^ORIGIN_ACCOUNT_NOT_FOUND$/u, 'channel'],
  [/^Invalid filter for current account$/u, 'api_filter'],
  [/^Customers disabled$|^Error 42[56]\b/u, 'customers'],
  [/^Statuses not available in segments mode$|^Wrong customers mode$/u, 'customers_mode'],
]
const switchOf = (detail: string): string | undefined => SWITCHES.find(([text]) => text.test(detail))?.[1]

/* Refusals whose words name what is wrong, though amo gives them the code of something else. */
const WORDS: readonly [RegExp, Fault][] = [
  /* 403: the type of the task belongs to another integration. */
  [/^Client UUID mismatch$/u, { path: 'task_type_id', code: 'not_ours' }],
  [/^Invalid filter task type$/u, { path: 'filter.task_type', code: 'no_such_option' }],
  /* 422: an account holds 49 pipelines, whatever its page says, and 100 hooks. 400: more people than the plan allows. */
  [
    /^(?:Pipeline limit reached|Webhooks limit is reached|User limit \(\d+\) exceeded)$/u,
    { path: '', code: 'limit_reached' },
  ],
  [/^Only pipelines without leads can be deleted$/u, { path: '', code: 'has_leads' }],
  [/^Not enough bonus points to be debited$/u, { path: 'redeem', code: 'not_enough' }],
]
const faultIn = (detail: string): Fault | undefined => WORDS.find(([text]) => text.test(detail))?.[1]

const NAMED_BY_ID = /\bid (?:= )?(?<id>\d+) not found$/u

/** Who of several is refused, however the address tells it. */
function refusedOf(errors: z.infer<typeof problem>['errors']): Fault[] {
  if (errors === undefined) return []
  if (Array.isArray(errors)) {
    return errors.map((one, place) => {
      if ('status' in one) return { path: one.request_id, code: one.status === 263 ? 'not_found' : String(one.status) }
      if (!('request_id' in one) && !('path' in one))
        return { path: String(place), code: one.code === 226 ? 'not_found' : 'refused' }
      const { path, code } = 'request_id' in one ? one.errors : one
      const named =
        'request_id' in one ? `${one.request_id}.${path}` : (NAMED_BY_ID.exec(one.detail)?.groups?.id ?? path)
      return { path: named, code: code === 'EntityNotFound' ? 'not_found' : code }
    })
  }
  if ('key' in errors && typeof errors.key === 'string') {
    /* A type is a word of amo's, so it may be named; any other value may be a person's text and stays out. */
    const name =
      errors.key === 'type' && 'value' in errors && typeof errors.value === 'string' ? errors.value : undefined
    return [{ path: `filter.${errors.key}`, code: 'not_accepted', ...(name !== undefined && { name }) }]
  }
  if ('contacts_not_found' in errors && typeof errors.contacts_not_found === 'object' && errors.contacts_not_found)
    return Object.values(errors.contacts_not_found).map((id) => ({ path: String(id), code: 'not_found' }))
  return Object.entries(errors).map(([path, why]) => ({ path, code: reasonOf(why) }))
}

/** Why one of several was not changed: `"Lead not found"`, `{ "code": 404 }`, `"Not enough rights"`. */
function reasonOf(why: unknown): string {
  const text = typeof why === 'string' ? why : JSON.stringify(why)
  /* 226: the card a new note is for. */
  if (/ not found$|"code":(?:226|404)\b/u.test(text)) return 'not_found'
  /* A result for a task done within the same second. */
  if (text.endsWith(' not modified')) return 'not_modified'
  return OVER_PLAN.test(text) ? 'not_enough_rights' : 'refused'
}

function kindOf(refused: readonly Fault[]): AmoErrorKind {
  if (refused.every(({ code }) => code === 'not_found')) return 'not_found'
  return refused.every(({ code }) => code === 'not_found' || code === 'not_enough_rights') ? 'over_plan' : 'invalid'
}

export function readRefusal(status: number, text: string): Refusal {
  /* Drive says 402 of its quota too: that one passes when files are deleted, not when a bill is paid. */
  if (status === 402) return { kind: text.includes('Upload limit exceeded') ? 'over_plan' : 'not_paid', faults: [] }
  /* A piece of a file that begins beyond its end: a page of HTML, or the XML of a storage. */
  if (status === 416) return { kind: 'invalid', faults: [{ path: 'range', code: 'out_of_file' }] }
  let body: z.infer<typeof problem> | undefined
  try {
    body = problem.safeParse(JSON.parse(text)).data
  } catch {
    /* A page of HTML, or the text was lost on the way. */
  }
  const { detail = '' } = body ?? {}
  /* The chats host has a name for it and no words. */
  const off = switchOf(body?.error_type ?? detail)
  if (off !== undefined) return { kind: 'switched_off', faults: [{ path: off, code: 'switched_off' }] }
  const named = faultIn(detail)
  if (named) return { kind: 'invalid', faults: [named] }
  /* The exchange of keys says in a hint what it refuses: the key it was given, or the integration itself. */
  if (status === 401) return { kind: 'unauthorized', faults: body?.hint ? [{ path: 'hint', code: body.hint }] : [] }
  if (status === 403) {
    /* The chats host says so of a wrong secret or a wrong signature. */
    if (body?.error_type === 'ORIGIN_INVALID_SIGNATURE') return { kind: 'unauthorized', faults: faultsOf(body) }
    const kind = detail === 'Invalid scope' ? 'no_scope' : 'forbidden'
    /* The chats host: the client has shut the sender out, no repeat will help. */
    if (body?.message === 'sender blocked by receiver')
      return { kind, faults: [{ path: 'receiver', code: 'blocked_sender' }] }
    /* A bot run on an entity that is not there, or not ours: amo does not tell which of the two. */
    if (NOT_FOUND_OR_HIDDEN.test(detail || (body?.message ?? '')))
      return { kind, faults: [{ path: 'entity_id', code: 'not_found_or_no_rights' }] }
    /* The mail host's words for a mailbox its owner shows to nobody else: a page of a server in front says nothing. */
    if (body?.message === 'Access Denied') return { kind, faults: [{ path: '', code: 'access_denied' }] }
    return { kind, faults: body?.error_type ? faultsOf(body) : [] }
  }
  /* Without its words a refusal says nothing: a 404 may be a page of a server in front of amo, a 400 may ask to try again. */
  if (body === undefined) return { kind: 'passing', faults: [] }
  /* So amo's backend answers now and then of things that are there; of missing ones it names the thing: «User not found». */
  if (status === 404 && /^(?:File|Account) not found\.?$/u.test(detail)) return { kind: 'passing', faults: [] }
  if (status === 404) return { kind: 'not_found', faults: body.error_type ? faultsOf(body) : [] }
  if (status === 400) {
    if (/повторите попытку/iu.test(detail)) return { kind: 'passing', faults: [] }
    if (detail === 'Duplicated data') return { kind: 'duplicate', faults: [] }
    if (OVER_PLAN.test(detail)) return { kind: 'over_plan', faults: [] }
    const refused = refusedOf(body.errors)
    if (refused.length > 0) return { kind: kindOf(refused), faults: refused }
    if (NO_SUCH_THING.test(text) || NO_SUCH_TEXT.test(detail)) return { kind: 'not_found', faults: [] }
  }
  return { kind: 'invalid', faults: faultsOf(body) }
}
