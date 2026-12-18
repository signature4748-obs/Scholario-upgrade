import { createHmac, timingSafeEqual } from 'node:crypto'
import type { RenderedEmail } from './types'

// Dedicated production secret. Never reuse file signing, session or cron keys.
export function bridgeKey(plane: 'platform' | 'school') {
  const key = process.env.SCHOLARIO_MAIL_BRIDGE_SECRET
  if (process.env.VERCEL_ENV !== 'production' || process.env.SCHOLARIO_PLANE !== plane || !key || key.length < 32) return null
  return key
}

export function signMail(key: string, stamp: string, body: string) {
  return createHmac('sha256', key).update('scholario-mail-v1\n' + stamp + '\n' + body).digest('hex')
}

export function validMail(key: string, stamp: string, body: string, signature: string) {
  if (!/^\d{13}$/.test(stamp) || Math.abs(Date.now() - Number(stamp)) > 60_000 || !/^[a-f0-9]{64}$/.test(signature)) return false
  return timingSafeEqual(Buffer.from(signMail(key, stamp, body), 'hex'), Buffer.from(signature, 'hex'))
}

export async function relayMail(key: string, id: string, to: string, template: string, rendered: RenderedEmail) {
  // No user-provided origin or redirects. Avoid retries after ambiguous SMTP acceptance.
  const body = JSON.stringify({ id, to, template, rendered })
  const stamp = String(Date.now())
  const response = await fetch('https://scholario-app-virid.vercel.app/api/internal/platform-mail', {
    method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(40000),
    headers: { 'content-type': 'application/json', 'x-mail-time': stamp, 'x-mail-signature': signMail(key, stamp, body) },
    body,
  })
  if (response.status !== 202) throw new Error('Mail handoff unavailable')
}
