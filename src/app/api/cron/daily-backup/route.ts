import { runJob } from '@/lib/observability/jobs'
import { dailyBackup } from '@/lib/backup/snapshot'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 240

export async function GET(req: Request) {
  if (process.env.SCHOLARIO_PLANE === 'school') return new Response(null, { status: 204 })
  const secret = process.env.CRON_SECRET?.trim()
  if (!secret || process.env.VERCEL_ENV !== 'production' || process.env.SCHOLARIO_PLANE !== 'platform' ||
      req.headers.get('authorization') !== 'Bearer ' + secret) return new Response(null, { status: 403 })
  const now = new Date()
  const outcome = await runJob({
    name: 'daily-backup', trigger: 'scheduled', idempotencyKey: now.toISOString().slice(0, 10),
    fn: async () => {
      try { return await dailyBackup(now) }
      catch { throw new Error('Daily backup failed. Check private storage, credentials, size and job duration.') }
    },
  })
  return Response.json({ status: outcome.status }, {
    status: outcome.status === 'failed' ? 503 : 200, headers: { 'cache-control': 'no-store' },
  })
}
