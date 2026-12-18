import { z } from 'zod'
import { db } from '@/lib/db'
import { bridgeKey, validMail } from '@/lib/email/bridge'
import { gmailSmtpConfig, createNodemailerSendMail, gmailSmtpAttempt } from '@/lib/email/providers/gmail-smtp'

export const runtime = 'nodejs'
const schema = z.object({
  id: z.string().min(1).max(128), to: z.string().email(), template: z.string().min(1).max(128),
  rendered: z.object({ subject: z.string().min(1).max(998).regex(/^[^\r\n]+$/), html: z.string(), text: z.string() }),
})

export async function POST(req: Request) {
  const key = bridgeKey('school')
  const stamp = req.headers.get('x-mail-time') ?? ''
  const signature = req.headers.get('x-mail-signature') ?? ''
  const reject = () => new Response(null, { status: 403 })
  if (!key || !signature || Number(req.headers.get('content-length')) > 524288) return reject()
  const body = await req.text()
  if (body.length > 524288 || !validMail(key, stamp, body, signature)) return reject()
  const parsed = schema.safeParse(JSON.parse(body))
  if (!parsed.success) return reject()
  const { id, to, template, rendered } = parsed.data
  const { user, appPassword } = gmailSmtpConfig()
  if (!user || !appPassword) return new Response(null, { status: 503 })
  // Atomically claim only the matching fresh delivery. A replay cannot send twice.
  const claimed = await db.emailDelivery.updateMany({
    where: { id, recipient: to, template, status: 'PENDING', attempts: 0,
      updatedAt: { gte: new Date(Date.now() - 120000) } },
    data: { attempts: 1 },
  })
  if (claimed.count !== 1) return reject()
  const outcome = await gmailSmtpAttempt(createNodemailerSendMail({ user, appPassword }), `Scholario <${user}>`, to, rendered)
  await db.emailDelivery.updateMany({
    where: { id, status: 'PENDING', attempts: 1 },
    data: outcome.ok ? { status: 'QUEUED', providerMessageId: outcome.messageId ?? null }
      : { status: 'FAILED', lastError: 'Gmail SMTP rejected the delivery' },
  })
  return new Response(null, { status: outcome.ok ? 202 : 502 })
}
