/* TEXTS AS AMO KEEPS THEM. A character beyond U+FFFF (an emoji) is dropped by amo in most places, and in a few, the name of a
   deal among them, everything after it is lost. So such characters are left out here, with the invisible ones that join
   them, and the rest arrives everywhere. */

/** Without halves of characters (a text cut by a site): amo refuses the whole request that holds one. */
export const sendable = (text: string): string => text.replaceAll(/\p{Surrogate}/gu, '')

export const keepable = (text: string): string =>
  sendable(text.replaceAll(/\u200D?[\u{10000}-\u{10FFFF}][\uFE0F\u200D]*/gu, ''))

/** Without the spaces, tabs and line breaks around, as amo keeps a name and a value (PHP's `trim`: a no-break space
 *  stays). Tags and the comments of purchases amo keeps as they are. */
export const trimmed = (text: string): string => text.replace(/^[ \t\n\r\v]+|[ \t\n\r\v]+$/g, '')

/** A text a database takes: without U+0000 and with whole characters only. Some fields of old accounts have others, in an
 *  answer of the API and in a webhook alike. */
export const storable = (text: string): string => text.replaceAll('\0', '').replaceAll(/\p{Surrogate}/gu, '\uFFFD')

/** Of a text amo gives with `&`, `<`, `>` and `"` as entities. */
export const unescaped = (escaped: string): string =>
  escaped.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&')
