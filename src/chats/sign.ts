import { createHash, createHmac } from 'node:crypto'

/* HOW THE CHATS OF AMO KNOW WHO ASKS: no key, a signature of the request with the secret of the channel. */

const CONTENT_TYPE = 'application/json'

/** The headers of a signed request. `path` is without the host and the query, `body` is the very text that is sent (empty
 *  for a GET). amo takes a signature for 15 minutes from its date. */
export function signedHeaders(
  secret: string,
  { method, path, body, date }: { method: string; path: string; body: string; date: Date },
): Record<'date' | 'content-type' | 'content-md5' | 'x-signature', string> {
  const sentAt = date.toUTCString().replace('GMT', '+0000')
  const md5 = createHash('md5').update(body).digest('hex')
  const signed = [method.toUpperCase(), md5, CONTENT_TYPE, sentAt, path].join('\n')
  return {
    date: sentAt,
    'content-type': CONTENT_TYPE,
    'content-md5': md5,
    'x-signature': createHmac('sha1', secret).update(signed).digest('hex'),
  }
}
