/* TEXTS AS AMO KEEPS THEM. A character beyond U+FFFF (an emoji) is dropped by amo in most places, and in a few, the name of a
   deal among them, everything after it is lost. So such characters are left out here, with the invisible ones that join
   them, and the rest arrives everywhere. */
export const keepable = (text: string): string => text.replaceAll(/\u200D?[\u{10000}-\u{10FFFF}][\uFE0F\u200D]*/gu, '')
