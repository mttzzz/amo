import { z } from 'zod'

/** A list with keys. amo is PHP: an empty one comes as `[]`. */
export const mapOf = <T extends z.ZodType>(shape: T) =>
  z.union([z.record(z.string(), shape), z.tuple([]).transform((): Record<string, z.output<T>> => ({}))])

/** `"501"` or `501`. */
export const idShape = z.coerce.number().int().nonnegative()
