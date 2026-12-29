import { z } from '#zod'

import { AmoError, isAmoError } from '../errors.ts'
import { Draft, seconds } from '../inputs.ts'
import { type Page, pagesOf } from '../pages.ts'
import { checked, checkId, getNamed, removeOne, writeMany, writeOne } from '../requests.ts'
import { elementLinks, selfLinks } from '../shapes/common.ts'
import { extra, softObject } from '../shapes/soft.ts'
import type { Parts, Transport } from '../transport.ts'

/* PURCHASES OF BUYERS AND THEIR BONUS POINTS. Money: nothing here may be sent twice without a look (docs/client.md). Every
   request goes over the transport of buyers, which refuses while they are off (switch.ts). */

const id = z.int().positive()
const whole = z.int().nonnegative()

export const transactionShape = softObject({
  id,
  customer_id: id,
  price: z.number(),
  comment: z.string().nullish(),
  completed_at: z.int(),
  created_at: z.int(),
  updated_at: z.int(),
  created_by: z.int().nullish(),
  updated_by: z.int().nullish(),
  is_deleted: z.boolean().nullish(),
  account_id: extra(z.int()),
  _links: selfLinks,
  _embedded: softObject({ catalog_elements: elementLinks }).nullish(),
})
export type Transaction = z.infer<typeof transactionShape>

const transactionInput = z.strictObject({
  price: whole,
  comment: z.string().min(1).optional(),
  completed_at: seconds.optional(),
  created_by: whole.optional(),
  /** What the buyer's next purchase is expected to be: amo writes them to the buyer. */
  next_price: whole.optional(),
  next_date: seconds.optional(),
  catalog_elements: z
    .array(z.strictObject({ id, catalog_id: id, quantity: z.number().positive() }))
    .readonly()
    .optional(),
})
export type TransactionInput = z.input<typeof transactionInput>

const points = z.union([z.strictObject({ earn: z.int().positive() }), z.strictObject({ redeem: z.int().positive() })])
/** Give points or take them, not both: amo would give and forget the rest. */
export type PointsChange = z.input<typeof points>

export interface Transactions {
  /** Of every buyer, newest first. amo orders and filters by nothing but `id`. */
  pages: (options?: { id?: readonly number[]; limit?: number }) => AsyncGenerator<Page<Transaction>, void, void>
  get: (id: number) => Promise<Transaction | null>
  /** `false`: there was none. **The paid invoice amo made of the purchase stays.** */
  remove: (id: number) => Promise<boolean>
  /** Those of one buyer. */
  of: (customerId: number) => BuyerTransactions
}

export interface BuyerTransactions {
  /** **A buyer that does not exist has none**, amo does not tell the two apart. */
  pages: (options?: { limit?: number }) => AsyncGenerator<Page<Transaction>, void, void>
  get: (id: number) => Promise<Transaction | null>
  /**
   * Records a purchase. amo adds it to the buyer's `ltv` and count and, where the account has a list of invoices, makes a
   * paid invoice of it; in the mode `periodicity` it moves the buyer to those who have bought lately. `accrueBonus` asks
   * amo to reckon the bonus points by the rules of the account. **Sent twice it counts twice**: see docs/client.md.
   */
  add: (input: TransactionInput, options?: { accrueBonus?: boolean }) => Promise<{ id: number }>
  /** 250 at most, all or none. In the order given. */
  addMany: (inputs: readonly TransactionInput[], options?: { accrueBonus?: boolean }) => Promise<{ id: number }[]>
  /** `false`: the buyer has no such purchase. **The paid invoice amo made of it stays.** */
  remove: (id: number) => Promise<boolean>
}

const TX_LIST = 'GET /api/v4/customers/transactions'
const TX = 'GET /api/v4/customers/transactions/{id}'
const TX_DROP = 'DELETE /api/v4/customers/transactions/{id}'
const TX_OF = 'GET /api/v4/customers/{customer_id}/transactions'
const TX_ONE_OF = 'GET /api/v4/customers/{customer_id}/transactions/{id}'
const TX_ADD = 'POST /api/v4/customers/{customer_id}/transactions'
const TX_DROP_OF = 'DELETE /api/v4/customers/{customer_id}/transactions/{id}'
const POINTS = 'POST /api/v4/customers/{id}/bonus_points'

const created = softObject({ id })
const pointsShape = softObject({ bonus_points: z.int() })
const limitShape = z.strictObject({ limit: id.optional() })
const listShape = z.strictObject({ id: z.array(id).readonly().optional(), limit: id.optional() })

/** A page past the end and a list with nothing are a 404 here. */
async function* orNone<T>(pages: AsyncGenerator<Page<T>, void, void>): AsyncGenerator<Page<T>, void, void> {
  try {
    yield* pages
  } catch (error) {
    if (!isAmoError(error, 'not_found')) throw error
  }
}

/** `transport` is that of buyers. */
export function createTransactions(transport: Transport): Transactions {
  const listed = (parts: Parts, limit?: number, ids?: readonly number[]) => {
    const asked = ids && new Set(ids)
    return orNone(
      pagesOf(transport, {
        operation: parts.path ? TX_OF : TX_LIST,
        key: 'transactions',
        shape: transactionShape,
        parts,
        limit,
        fits: asked && ((one: Transaction) => asked.has(one.id)),
      }),
    )
  }

  function of(customer_id: number): BuyerTransactions {
    checkId(TX_OF, customer_id, 'customer_id')

    async function get(transaction: number): Promise<Transaction | null> {
      checkId(TX_ONE_OF, transaction)
      return getNamed(transport, TX_ONE_OF, transactionShape, { path: { customer_id, id: transaction } })
    }

    async function addMany(
      inputs: readonly TransactionInput[],
      { accrueBonus }: { accrueBonus?: boolean } = {},
    ): Promise<{ id: number }[]> {
      const draft = new Draft(TX_ADD)
      const body = inputs.map((input, place) => {
        const at = inputs.length === 1 ? '' : `${place}.`
        const { catalog_elements, comment, ...rest } = draft.read(transactionInput, input, at) ?? {}
        return {
          ...rest,
          ...(comment !== undefined && { comment: draft.text(comment, Number.POSITIVE_INFINITY, `${at}comment`) }),
          ...(catalog_elements && {
            _embedded: {
              catalog_elements: catalog_elements.map(({ id: element, ...metadata }) => ({ id: element, metadata })),
            },
          }),
        }
      })
      draft.finish()
      return writeMany(transport, TX_ADD, {
        key: 'transactions',
        shape: created,
        path: { customer_id },
        query: { accrue_bonus: accrueBonus === true ? true : undefined },
        body,
      })
    }

    return {
      async *pages(options = {}) {
        const { limit } = checked(TX_OF, limitShape, options)
        yield* listed({ path: { customer_id } }, limit)
      },
      get,
      addMany,
      async add(input, options) {
        const [made] = await addMany([input], options)
        if (!made) throw new AmoError('unknown_outcome', { operation: TX_ADD })
        return made
      },
      async remove(transaction) {
        /* amo takes a purchase away by this address whosever buyer it names. */
        if ((await get(transaction)) === null) return false
        return removeOne(transport, TX_DROP_OF, { path: { customer_id, id: transaction } })
      },
    }
  }

  return {
    async *pages(options = {}) {
      const { id: ids, limit } = checked(TX_LIST, listShape, options)
      yield* listed({ query: { 'filter[id][]': ids } }, limit, ids)
    },
    async get(transaction) {
      checkId(TX, transaction)
      return getNamed(transport, TX, transactionShape, { path: { id: transaction } })
    },
    async remove(transaction) {
      checkId(TX_DROP, transaction)
      return removeOne(transport, TX_DROP, { path: { id: transaction } })
    },
    of,
  }
}

/** Gives or takes bonus points; resolves with what the buyer has then. `transport` is that of buyers. */
export async function changePoints(transport: Transport, customer: number, change: PointsChange): Promise<number> {
  checkId(POINTS, customer)
  const body = checked(POINTS, points, change)
  return (await writeOne(transport, POINTS, pointsShape, { path: { id: customer }, body })).bonus_points
}
