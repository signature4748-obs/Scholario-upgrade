import { NextResponse } from 'next/server'

// NOTE: syncAllProviders is imported LAZILY inside the handlers — the
// route's module graph stays tiny so an unauthenticated request is
// rejected fast even on a cold dev-server lazy compile (the sync chain
// pulls the provider adapters; production builds compile everything
// up front either way).

export const runtime = 'nodejs'

/**
 * POST|GET /api/cron/ops-sync — Vercel Cron target for scheduled provider
 * synchronization (vercel.json → daily on the Hobby plan; the staleness
 * path in the dashboard covers intra-day freshness).
 *
 * AUTH: either a valid PLATFORM session with ops.read (manual-style
 * invocation through the same envelope) or the deployment's cron secret
 * (`Authorization: Bearer $CRON_SECRET`) — the same contract Vercel
 * Cron uses when CRON_SECRET is set. Without a secret configured,
 * the endpoint accepts ONLY the platform session (fail-closed: nobody
 * can trigger provider calls with a plain unauthenticated request).
 *
 * PLANE NOTE: this route exists on BOTH deployments (same repo); the
 * school plane answers 200 {skipped} so the daily cron stays green
 * there without doing platform-plane work.
 */

function json(body: unknown, status = 200): Response {
  const res = NextResponse.json(body, { status })
  res.headers.set('Cache-Control', 'no-store')
  return res
}

async function handle(req: Request): Promise<Response> {
  // PLANE is read LAZILY at request time: the production build never
  // evaluates it (SCHOLARIO_PLANE is per-deployment env, unset at build
  // time — the fail-closed module refuses to load eagerly in
  // production builds without it).
  const { PLANE } = await import('@/lib/plane')
  if (PLANE === 'school') {
    return json({ skipped: true, reason: 'not applicable on the school plane' })
  }

  // AUTH BEFORE WORK: the sync chain is imported ONLY after a valid
  // credential exists. Importing it eagerly would compile/evaluate the
  // whole provider-adapter graph for every unauthenticated ping — and
  // on a cold dev server a dynamic import of uncompiled modules stalls
  // the in-flight request until the lazy-compilation cycle completes
  // (observed 60–75s). Production builds precompile everything; the
  // ordering here is a correctness + cold-start property either way.
  // Cron-secret transport (Vercel Cron sends Authorization: Bearer …).
  const secret = (process.env.CRON_SECRET ?? '').trim() || (process.env.OPS_CRON_SECRET ?? '').trim()
  if (secret) {
    const auth = req.headers.get('authorization') ?? ''
    if (auth === `Bearer ${secret}`) {
      const { syncAllProviders } = await import('@/lib/ops/sync')
      const { runJob } = await import('@/lib/observability/jobs')
      const outcome = await runJob({
        name: 'ops-sync', trigger: 'scheduled',
        idempotencyKey: new Date().toISOString().slice(0, 13),
        fn: async () => {
          const statuses = await syncAllProviders('cron')
          if (Object.values(statuses).includes('failed')) throw new Error('Provider sync failed. Check ProviderSyncRun.')
          return { ranAt: new Date().toISOString(), statuses }
        },
      })
      if (outcome.status === 'failed') return json({ status: 'failed' }, 503)
      return json(outcome.result ?? { status: outcome.status })
    }
  }

  // No cron secret → require a platform session with ops.read (the
  // withPlatform envelope enforces session + permission + rate limits
  // and returns the standard JSON envelope).
  const { withPlatform } = await import('@/lib/platform/authz')
  const { platformAuditEvent } = await import('@/lib/platform/audit')
  return withPlatform({ permission: 'ops.read' }, async (ctx) => {
    await platformAuditEvent({
      adminId: ctx.admin.id,
      action: 'platform.ops.sync.triggered',
      targetType: 'SETTING',
      reason: 'cron endpoint (session-authenticated invocation)',
    })
    const { syncAllProviders } = await import('@/lib/ops/sync')
    const statuses = await syncAllProviders('cron')
    return { ranAt: new Date().toISOString(), statuses }
  }, { method: req.method === 'GET' ? 'GET' : 'POST' })
}

export async function POST(req: Request): Promise<Response> {
  return handle(req)
}

export async function GET(req: Request): Promise<Response> {
  return handle(req)
}

export const dynamic = 'force-dynamic'
