/* ONE NOTION OF «THE SAME PHONE», for whoever looks a number up (`byPhone`, `calls.find`) or sends one to amo
   (`calls.add`). No guess by country: better nobody than a stranger. */

export interface Dialled {
  /** Without the `00` of an international call. */
  digits: string
  /** Written with its country code (`+` or `00`). */
  isWhole: boolean
}

/* Shorter is an extension or a number within an office. */
const LEAST_DIGITS = 7
/* What may be dialled before a number in place of its country code. */
const TRUNKS = ['80', '8', '0']
/* `8` stands before ten digits, as in Russia and Kazakhstan, and `80` before nine, as in Belarus. */
const LENGTHS: Readonly<Record<string, number>> = { '8': 11, '80': 11 }

/* `+44 (0)20 …`: the trunk in brackets is not dialled after a country code. */
const BRACKETED_TRUNK = /(?<code>(?:\+|\b00)\s*\d{1,3}[\s.-]*)\(0\)/gu
/* `… (101)` at the end; letters (`ext.`, `доб.`, `x`) divide by themselves. */
const EXTENSION = /\(\s*\d{1,5}\s*\)\s*$/u
const DIVIDERS = /[\p{L},;/|#*\n]+/u

const digitsOf = (text: string): string => text.replaceAll(/\D/g, '')

/** The numbers of one value: an extension is left out, two numbers divided by a comma or a word are two. */
export const numbersIn = (value: string): Dialled[] =>
  value
    .replaceAll(BRACKETED_TRUNK, '$1')
    .split(DIVIDERS)
    .flatMap((part) => {
      const whole = digitsOf(part.replace(EXTENSION, ''))
      const digits = whole.length < LEAST_DIGITS ? digitsOf(part) : whole
      if (digits.length < LEAST_DIGITS) return []
      const isInternational = /^\D*00/u.test(part)
      return [{ digits: isInternational ? digits.slice(2) : digits, isWhole: isInternational || /^\D*\+/u.test(part) }]
    })

/* `number` ends `other`, and what `other` has before it is a country code or a trunk. Seven digits may lack an area code,
   which looks like a country code unless `other` is written with one. */
function ends(other: Dialled, number: string): boolean {
  if (number.length < LEAST_DIGITS || !other.digits.endsWith(number)) return false
  const front = other.digits.length - number.length
  return front === 0 || (front <= 3 && (number.length > LEAST_DIGITS || other.isWhole))
}

/** One number in two spellings. */
export function isSameNumber(one: Dialled, other: Dialled): boolean {
  if (one.digits.length <= other.digits.length ? ends(other, one.digits) : ends(one, other.digits)) return true
  const pairs: [Dialled, Dialled][] = [
    [one, other],
    [other, one],
  ]
  return pairs.some(([{ digits }, full]) =>
    TRUNKS.some(
      (trunk) =>
        digits.startsWith(trunk) &&
        digits.length === (LENGTHS[trunk] ?? digits.length) &&
        ends(full, digits.slice(trunk.length)),
    ),
  )
}

/** Do two values name one number? Numbers shorter than any with an area code are the same when their digits are. */
export function isSamePhone(one: string, other: string): boolean {
  const ours = numbersIn(one)
  const theirs = numbersIn(other)
  if (ours.length === 0 || theirs.length === 0) return digitsOf(one) === digitsOf(other)
  return ours.some((left) => theirs.some((right) => isSameNumber(left, right)))
}

/**
 * A number as it is sent for a call: a `+` and its digits, `00` and an extension left out. `number` is empty when the value
 * has no digit; `isSeveral`: it names more than one number, and the call is of one.
 */
export function toDial(value: string): { number: string; isSeveral: boolean } {
  const [first, ...more] = numbersIn(value)
  const digits = first?.digits ?? digitsOf(value)
  return {
    number: digits && `+${digits}`,
    isSeveral: first !== undefined && more.some((other) => !isSameNumber(first, other)),
  }
}
