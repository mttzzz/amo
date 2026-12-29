/* ZOD FOR A WEB PAGE. The checks of this library weigh 24 KB there with zod itself, and a widget may cost ten in all. This is the
   part of zod the library uses, with the same answers and the same codes of faults at the same places: the whole suite of
   tests runs over it too (`bun run test:page`), and `test/page.test.ts` holds it against zod over the schemas of the library.
   A bundler takes it by the condition `browser` of `#zod` in package.json; the types stay zod's own.

   What differs on purpose: a message is the code; `readonly` freezes nothing; a key an object only inherits is neither
   refused nor kept, and a loose object keeps its keys in the order they came; every item of a tuple is required; a `protocol`
   given to `url` is taken for the web's, `//` and all. */

export * as z from './zod-kinds.ts'
