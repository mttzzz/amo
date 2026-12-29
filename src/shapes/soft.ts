import { z } from '#zod'

/* HOW AN ANSWER IS READ. Only what the library or a caller stands on may refuse an element, which is then told in
   `rejected`. Such a key is written plain. Every other key that is declared, for whoever wants it, is `extra`: amo
   surprises in just such corners, and a score that comes as a string one day must not hide every deal. */

/**
 * An object of amo's answer. It is read softly, as by `z.looseObject`: a key that amo adds passes through and fails
 * nothing. It is typed as by `z.object`: only what is named, so that a misspelt key of an answer does not compile.
 */
export const softObject = <T extends z.core.$ZodLooseShape>(shape: T): z.ZodObject<z.core.util.Writeable<T>> =>
  z.looseObject(shape)

/** A key nobody stands on: a value of another kind is left out (`undefined`), and the rest of the element is read. */
export const extra = <T extends z.ZodType>(shape: T): z.ZodCatch<z.ZodOptional<T>> => shape.optional().catch(undefined)
