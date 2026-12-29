import { z } from 'zod'

import type { AmoErrorKind, Fault } from './errors.ts'

/* WHAT A 4xx MEANS. amo's codes are few and its texts many: here stand the texts that change what has to be done. */

const problem = z.object({
  detail: z.string().optional().catch(undefined),
  /* In a shape we do not know it must not take the detail with it. */
  'validation-errors': z
    .array(
      z.object({
        errors: z.array(z.object({ code: z.string(), path: z.string(), detail: z.string().optional() })),
      }),
    )
    .optional()
    .catch(undefined),
})

/** `passing`: a fault of amo's own under the code of a wrong request, or a refusal nobody can read. `no_scope`: the
 *  integration has not asked for the right. */
type Refusal = { kind: AmoErrorKind | 'passing' | 'no_scope'; faults: Fault[] }

const TOO_LONG = /should have (?<max>\d+) characters? or less/u

function faultsOf(body: z.infer<typeof problem>): Fault[] {
  return (body['validation-errors'] ?? []).flatMap(({ errors }) =>
    errors.map(({ code, path, detail }) => {
      const max = TOO_LONG.exec(detail ?? '')?.groups?.max
      return max === undefined ? { path, code } : { path, code, max: Number(max) }
    }),
  )
}

/* What is written to does not exist: the owner of a note (226) or of a call (263), a deal by its id; the owner of a task
   (237), the task itself (282). */
const NO_SUCH_THING = /"(?:code|status)":(?:226|263)\b|"\d+":"\w+ not found"/u
const NO_SUCH_TASK = /^Код ошибки 237\b|^Error 282\b/u
/* The plan is exceeded: a PATCH of a deal, a new deal, a new contact. */
const OVER_PLAN = /^(?:Not enough rights|Payment Required)$|Код ошибки 205\b/u

export function readRefusal(status: number, text: string): Refusal {
  if (status === 401) return { kind: 'unauthorized', faults: [] }
  if (status === 402) return { kind: 'not_paid', faults: [] }
  let body: z.infer<typeof problem> | undefined
  try {
    body = problem.safeParse(JSON.parse(text)).data
  } catch {
    /* A page of HTML, or the text was lost on the way. */
  }
  if (status === 403) return { kind: body?.detail === 'Invalid scope' ? 'no_scope' : 'forbidden', faults: [] }
  /* Without its words a refusal says nothing: a 404 may be a page of a server in front of amo, a 400 may ask to try again. */
  if (body === undefined) return { kind: 'passing', faults: [] }
  if (status === 404) return { kind: 'not_found', faults: [] }
  const { detail = '' } = body
  if (status === 400) {
    if (/повторите попытку/iu.test(detail)) return { kind: 'passing', faults: [] }
    if (detail === 'Duplicated data') return { kind: 'duplicate', faults: [] }
    if (OVER_PLAN.test(detail)) return { kind: 'over_plan', faults: [] }
    if (NO_SUCH_THING.test(text) || NO_SUCH_TASK.test(detail)) return { kind: 'not_found', faults: [] }
  }
  return { kind: 'invalid', faults: faultsOf(body) }
}
