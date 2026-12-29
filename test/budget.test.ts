import { afterEach, expect, jest, spyOn, test } from 'bun:test'

import { createBudget } from '../src/index.ts'
import { flush, pass } from './support.ts'

afterEach(() => {
  jest.useRealTimers()
})

async function startsOf(turns: Promise<number>[]): Promise<number[]> {
  const from = performance.now()
  return Promise.all(turns.map((turn) => turn.then(() => performance.now() - from)))
}

test('no more than its share starts in any second, a burst within the share does not wait', async () => {
  const budget = createBudget({ perSecond: 3 })
  const starts = await startsOf(Array.from({ length: 7 }, () => budget.turn('high')))
  expect(starts.slice(0, 3).every((at) => at < 100)).toBeTrue()
  for (const [index, at] of starts.entries()) {
    const third = starts[index + 3]
    if (third !== undefined) expect(third - at).toBeGreaterThanOrEqual(990)
  }
})

test('half a request a second is one in two seconds', async () => {
  const budget = createBudget({ perSecond: 0.5 })
  const [first = 0, second = 0] = await startsOf([budget.turn('high'), budget.turn('high')])
  expect(second - first).toBeGreaterThanOrEqual(1990)
})

test('whoever has somebody waiting goes before a walk that asked earlier', async () => {
  const budget = createBudget({ perSecond: 1 })
  const order: string[] = []
  await budget.turn('high')
  await Promise.all([
    budget.turn('low').then(() => order.push('low')),
    budget.turn('high').then(() => order.push('high')),
  ])
  expect(order).toEqual(['high', 'low'])
})

test('after a 429 a walk is sent away with the time to come back, a person waits a second', async () => {
  const budget = createBudget({ perSecond: 100 })
  void budget.limited()
  expect(await budget.turn('low')).toBeWithin(55_000, 60_001)
  const [at = 0] = await startsOf([budget.turn('high')])
  expect(at).toBeWithin(900, 1500)
})

test('a 429 is heard by those who wait already: nobody starts for a second, walks are sent away', async () => {
  jest.useFakeTimers()
  const budget = createBudget({ perSecond: 5 })
  const waited = Array.from({ length: 8 }, () => budget.turn('high'))
  const walks = [budget.turn('low'), budget.turn('low')]
  const waiting = () => waited.filter((turn) => Bun.peek.status(turn) === 'pending').length
  await pass(900)
  expect(waiting()).toBe(3)
  void budget.limited()
  expect(await Promise.all(walks)).toEqual([60_000, 60_000])
  /* The second of the share is over at 1000, the one of the refusal at 1900. */
  await pass(999)
  expect(waiting()).toBe(3)
  await pass(1)
  expect(waiting()).toBe(0)
})

test('a share need not be a whole number, and is kept then too; nought is no share', async () => {
  expect(() => createBudget({ perSecond: 0 })).toThrow(RangeError)
  jest.useFakeTimers()
  const budget = createBudget({ perSecond: 2.5 })
  const turns = Array.from({ length: 3 }, () => budget.turn('high'))
  await flush()
  expect(turns.map((turn) => Bun.peek.status(turn))).toEqual(['fulfilled', 'fulfilled', 'pending'])
  /* amo looks at every second by itself: six and a half are six in each, not a seventh after 870 ms. */
  const fraction = createBudget({ perSecond: 6.9 })
  const many = Array.from({ length: 7 }, () => fraction.turn('high'))
  await pass(999)
  expect(Bun.peek.status(many[6]!)).toBe('pending')
  await pass(1)
  expect(Bun.peek.status(many[6]!)).toBe('fulfilled')
})

/* A queue that looks again every millisecond costs a processor while it waits. */
test('whoever waits sleeps until there may be a turn: for a free slot and through the quiet after a 429', async () => {
  jest.useFakeTimers()
  const timers = spyOn(globalThis, 'setTimeout')
  const budget = createBudget({ perSecond: 1 })
  await budget.turn('high')
  const next = budget.turn('high')
  await pass(999)
  void budget.limited()
  await pass(999)
  expect(Bun.peek.status(next)).toBe('pending')
  await pass(1)
  expect(Bun.peek.status(next)).toBe('fulfilled')
  expect(timers.mock.calls.length).toBeLessThan(5)
  timers.mockRestore()
})

test('whoever gives up takes nothing with him: no turn, and no timer that keeps the process alive', async () => {
  jest.useFakeTimers()
  const budget = createBudget({ perSecond: 0.2 })
  await expect(budget.turn('high', AbortSignal.abort(new Error('late')))).rejects.toThrow('late')
  const first = budget.turn('high')
  await flush()
  expect(Bun.peek.status(first)).toBe('fulfilled')
  const stop = new AbortController()
  const left = budget.turn('high', stop.signal)
  stop.abort(new Error('mine'))
  await expect(left).rejects.toThrow('mine')
  expect(jest.getTimerCount()).toBe(0)
})

test('whoever gives up leaves the queue and takes nobody’s turn', async () => {
  const budget = createBudget({ perSecond: 2 })
  await Promise.all([budget.turn('high'), budget.turn('high')])
  const left = budget.turn('high', AbortSignal.timeout(50))
  const next = startsOf([budget.turn('high'), budget.turn('high')])
  expect(await left.catch((error: Error) => error.name)).toBe('TimeoutError')
  expect((await next).every((at) => at < 1200)).toBeTrue()
})
