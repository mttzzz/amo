import { jest } from 'bun:test'

import { type AmoError, type AmoOptions, createAmo, createBudget, isAmoError } from '../src/index.ts'

/* WHAT THE TEST FILES SHARE: a client over any way out, a refusal taken as a value, and the faked clock. */

export const ORIGIN = 'https://example.amocrm.ru'

export const clientOf = (options: Partial<AmoOptions> = {}) =>
  createAmo({
    origin: ORIGIN,
    tokens: { get: () => 'key' },
    budget: createBudget({ perSecond: 1000 }),
    writes: 'on',
    ...options,
  })

export const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status })

export async function refusalOf(asking: Promise<unknown>): Promise<AmoError> {
  const error: unknown = await asking.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  if (!isAmoError(error)) throw new Error(`expected an AmoError, got ${String(error)}`)
  return error
}

/** Lets what is already due happen: a faked timer only calls back, the promises behind it need their turns. */
export async function flush(): Promise<void> {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve()
}

/** The clock of `jest.useFakeTimers()` goes on. The pauses of `node:timers/promises` stay real. */
export async function pass(ms: number): Promise<void> {
  await flush()
  jest.advanceTimersByTime(ms)
  await flush()
}
