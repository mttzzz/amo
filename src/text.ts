/* TEXTS AS AMO KEEPS THEM. A character beyond U+FFFF (an emoji) is dropped by amo in most places, and in a few, the name of a
   deal among them, everything after it is lost. So such characters are left out here, with the invisible ones that join
   them, and the rest arrives everywhere. */
export const keepable = (text: string): string => text.replaceAll(/\u200D?[\u{10000}-\u{10FFFF}][\uFE0F\u200D]*/gu, '')

/** A text a database takes: without U+0000 and with whole characters only. Some fields of old accounts have others, in an
 *  answer of the API and in a webhook alike. */
export const storable = (text: string): string => text.replaceAll('\0', '').replaceAll(/\p{Surrogate}/gu, '\uFFFD')
