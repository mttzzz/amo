/** amo's hosts beside the account: the chats (`amojo`) and the mail (`amomail`) of the account's zone. An origin that is
 *  not amo's stands in for them itself, as the test server does: no key goes to a real host because of a made-up address. */
export function hostOf(origin: string, service: 'amojo' | 'amomail'): string {
  const { hostname } = new URL(origin)
  if (hostname.endsWith('.amocrm.ru')) return `https://${service}.amocrm.ru`
  return /\.(?:kommo|amocrm)\.com$/u.test(hostname) ? `https://${service}.kommo.com` : origin
}
