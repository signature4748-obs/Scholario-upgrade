# Production email

## Domain-free Gmail setup

The school project holds the Gmail SMTP credentials. The platform deployment uses the school sender when EMAIL_PROVIDER is unset or auto and the two production projects have the same dedicated SCHOLARIO_MAIL_BRIDGE_SECRET. Set that secret only for production. An explicit provider selection on the platform takes precedence. The endpoint is pinned to the school production hostname. Review it before moving domains.

The platform signs the timestamp and entire payload. The receiving service requires a fresh, matching pending delivery record and claims it before contacting Gmail. SMTP acceptance is recorded as QUEUED. Do not resend accepted rows. Investigate a claimed PENDING row with an ambiguous result before attempting a manual retry.

In Operations, run the service health checks to verify SMTP login without sending a test email. This confirms authentication only. Check Gmail sender limits and recipient inboxes separately. Keep real credentials out of previews.

## Resend and provider details

> Transactional email is **server-only**. Provider credentials never reach
> the browser, are never `NEXT_PUBLIC_*`, and exist only in Vercel
> environment variables (production + preview) and the local dev server
> env if explicitly provided.

## Architecture

`src/lib/email/` — a single server-only module (client import is blocked by a
`server-only` guard):

- **Provider adapters** (`src/lib/email/providers/`) — one adapter per
  provider behind the shared `sendEmail` pipeline:
  - `resend.ts` — Resend REST (`POST https://api.resend.com/emails`),
    bounded retries (3 attempts by default, 250 ms/1 s backoff, 5 s timeout
    each; the latency-sensitive public admission call site passes
    `maxAttempts: 2`).
  - `gmail-smtp.ts` — **temporary provider** (see the "Gmail SMTP" section):
    `smtp.gmail.com:465` TLS via nodemailer (lazily imported), 10 s
    connection / 15 s socket timeouts, same retry policy (network
    failures retried; auth failures permanent).
  - `dev-log` (in the pipeline) — structured `email_dev_delivery` log
    lines, nothing leaves the machine.
- **Provider selection**: `EMAIL_PROVIDER` env (`resend` | `gmail-smtp` |
  `dev-log` | `auto`; default `auto` = first provider with credentials:
  `RESEND_API_KEY` → Gmail creds → dev-log). An EXPLICIT pin without its
  credentials fails every send LOUDLY with a `[provider-config]`
  EmailDelivery row — never a silent fallback.
- **Production honesty guard**: the dev-log transport records a FAKE
  successful delivery (the log line IS the delivery). In production
  (`isProductionDatabase()`: `DATABASE_ENV=production`, or the Supabase
  fail-safe when `DATABASE_ENV` is unset) dev-log is REFUSED — both as
  the auto fallback with no real credentials and as an explicit pin.
  Every send then fails VISIBLY: a `FAILED` row with
  `[provider-config]` (surfaced in the admin diagnostics), never a
  fabricated `SENT`. Production never records a delivery that did not
  leave the machine; a credential outage is loud, not silent.
- **Error classification** (`provider-errors.ts`): every provider failure
  gets a typed, machine-parseable class tag in `EmailDelivery.lastError` —
  `[auth-invalid]` (401: rotate the key), `[testing-recipient-restricted]`
  (403: the account is in TESTING MODE — only the account-owner address
  is deliverable; **NOT an invalid API key — do not rotate the key**),
  `[unverified-sender-domain]` (403/422 domain language),
  `[rate-limited]` (429, retried), `[transient]` (5xx/network, retried),
  `[invalid-request]` (other 4xx, permanent), `[provider-config]`
  (missing credentials for an explicit pin).
- **Outbox / audit**: every send is recorded in the `EmailDelivery` table
  (`PENDING → QUEUED → SENT`, or `FAILED`; attempts, last error with
  class tag, provider message id).
- **Honest status semantics**: a provider 2xx (or SMTP 250) means
  ACCEPTED, not delivered — the row becomes `QUEUED`. `SENT` requires
  **delivery evidence**: the Resend webhook's `email.delivered` event
  (see "Webhooks") or the dev-log transport (the log line IS the
  delivery). An email is never reported as delivered when it was merely
  queued or rejected. Gmail SMTP has no delivery-confirmation channel —
  its accepted rows stay `QUEUED` (honestly).
- **Idempotency**: `dedupeKey` (unique) — a retried trigger (e.g. the same
  admission inquiry) can never double-send; the second pass resolves as
  `skipped` (a SENT **or QUEUED** row is protected — an already-accepted
  email is never re-sent).
- **Templates**: branded, HTML-escaped, tenant-aware (school name + primary
  color); tenant branding comes from the school row at render time.
- **Sender**: `EMAIL_FROM` env override, otherwise `Scholario
  <onboarding@resend.dev>` (Resend's shared sender — delivers to the account
  owner's address until a custom domain is verified).

## Delivery triggers (server-side)

| Event | Template | Trigger site |
| --- | --- | --- |
| Admission enquiry accepted | `admission-enquiry-received` | `POST /api/admissions/public` (best-effort; the public response never depends on email) |
| Salary payment recorded | `salary-payment-recorded` | `POST /api/salary/payments` (receipt to the teacher) |
| Platform password reset requested | `platform-password-reset` | `POST /api/platform/auth/forgot-password` + admin-assisted `/api/platform/admins/[id]/reset-password` + recovery-confirm execution (single-use link; anti-enumeration generic response; see `docs/PLATFORM_ACCOUNT_RECOVERY.md`) |
| School password reset requested | `school-password-reset` | `POST /api/auth/forgot-password` (school Student & Staff self-service recovery; single-use hashed token; anti-enumeration generic response; see `docs/SCHOOL_ACCOUNT_RECOVERY.md`) |
| School password changed | `school-password-changed` | `POST /api/auth/reset-password` completion notification (paper trail only — never credentials) |

## Custom sending domain (status + runbook)

Current state (verified 2026-10 via the Resend API `GET /domains`): **zero
domains on the account, none verified.** The account is in Resend's
**testing mode**: sends from the shared `onboarding@resend.dev` sender are
only delivered to the account owner's own address
(`signature4748@gmail.com`). Every send to any other recipient (including
`admin@scholario.cloud` platform password resets) is rejected with
**HTTP 403** — classified `[testing-recipient-restricted]` in the outbox.
This is an **account-level restriction, NOT an invalid API key** (the key
is verified valid; rotating it would fix nothing).

The owner does not currently want to purchase a domain. Real end-user
delivery therefore needs EITHER:

1. **Verify a sending domain** (the permanent fix — one external action
   only the account/domain owner can perform):
   1. In the Resend dashboard: **Domains → Add domain** (the school's own
      domain).
   2. Add the returned DNS records (DKIM/SPF) at the domain's DNS
      provider.
   3. Wait for Resend's verification, then set `EMAIL_FROM` on Vercel to
      `Scholario <no-reply@<verified-domain>>` and redeploy.
2. **Temporarily route through Gmail SMTP** (no domain purchase needed —
   see the next section; requires the owner to create a Google App
   Password).

No DNS credentials exist in this environment, so the domain verification
itself remains the single external step for option 1; everything else
(key wiring, transport, audit, idempotency, tenant branding, error
classification, diagnostics) is deployed and verified.

## Gmail SMTP — temporary real-recipient delivery (optional)

Because the owner does not want to purchase a domain yet, the pipeline
ships a **server-side Gmail SMTP provider adapter** so transactional
email can reach real recipients without a verified domain:

- **Activation** (owner actions, all configuration — no code changes):
  1. A Google account with **2FA enabled**; create a 16-char **App
     Password** (Google Account → Security → 2-Step Verification → App
     passwords).
  2. Set `GMAIL_SMTP_USER` + `GMAIL_SMTP_APP_PASSWORD` on Vercel (both
     active projects; **Sensitive** env vars, server-only, never
     browser).
  3. Either set `EMAIL_PROVIDER=gmail-smtp`, or unset `RESEND_API_KEY`
     (auto-selection then picks Gmail).
- **Honest limits**: consumer Gmail caps at ~500 recipients/day; Gmail
  rewrites the From header to the authenticated address (school branding
  survives in subject/body); there is **no delivery webhook for SMTP** —
  accepted sends stay `QUEUED` in the outbox (SMTP 250 = accepted, not
  delivered; no false "delivered" claims).
- **Safety**: credentials exist only in server env; they never reach the
  browser, never appear in logs, EmailDelivery rows or diagnostics
  (diagnostics show a masked address + presence booleans only);
  nodemailer is imported lazily server-side; timeouts (10 s connection /
  15 s socket) and the same bounded retry policy apply (auth failures
  permanent `[auth-invalid]`, network failures retried).
- **Live delivery verified (2026-10-28)** — a real school-plane password
  reset reached the recipient via Gmail SMTP (SPF/DKIM/DMARC all PASS in
  the received headers; the recipient completed the reset through the
  emailed link). First-contact mail from a consumer Gmail account can
  still be classified as Spam by the recipient's filter — that is a
  reputation/relationship judgment, not an authentication failure;
  recipients should use "Not spam" / a `from:` filter for the sender.
- **Multipart/alternative (deliverability patch, 2026-10-28)** — every
  template renders BOTH `text/plain` and `text/html` from the same
  validated props (`RenderedEmail.text`); the Gmail transport sends both
  (nodemailer composes `multipart/alternative`), Resend receives the
  `text` field as well. The two school-plane recovery subjects are
  brand-anchored (`Scholario | Reset your school account password`,
  `Scholario | Your school account password was changed`). Multipart is
  a content-quality improvement, NOT a guaranteed inbox fix.

## Webhooks (delivery lifecycle — bounce/complaint/failure state sync)

`POST /api/webhooks/resend` is the provider→us half of the email system. The
outbox (`EmailDelivery`) records what the API said at send time (`QUEUED` on
acceptance / `FAILED` on rejection); the webhook records what the provider
learned afterwards — delivery evidence (upgrades `QUEUED` → `SENT`) and
terminal failure states:

| Resend event | Effect |
| --- | --- |
| `email.bounced` | row → `BOUNCED`, `lastError` carries the bounce code/detail |
| `email.complained` | row → `COMPLAINED` (feedback loop) |
| `email.failed` | row → `FAILED`, `lastError` carries the provider reason |
| `email.delivered` | **delivery evidence** — a `QUEUED`/`PENDING` row (provider-accepted) is upgraded to `SENT`; an already-`SENT` row is untouched (idempotent) |
| `email.sent` / `.delivery_delayed` / others | `WebhookEvent` audit row only — the send-side row is never rewritten (`delayed` ≠ delivered) |

Security and reliability contract (same shape as the payment webhook):

- **Svix signature verification** — `svix-id` / `svix-timestamp` /
  `svix-signature` (v1 HMAC-SHA256 over `id.timestamp.body`, base64,
  multi-token headers honored), timing-safe compare, keyed by the
  `RESEND_WEBHOOK_SECRET` env (server-only). **Dual key derivation**
  (`src/lib/email/svix-signature.ts`): the HMAC key is accepted under
  either the legacy full-string form (verified live 2026-10-11/12) or
  the `standardwebhooks` derivation — `whsec_` prefix stripped,
  base64-decoded — which is what the provider's CURRENT stack signs
  with (their own SDK delegates to standardwebhooks; live evidence
  2026-10-22: real Svix dispatches, 3× backoff retries recorded in the
  rejection-evidence ledger, all failing the legacy derivation against
  the `whsec_…` secret synced verbatim from the provider's own
  create-webhook response). Both keys derive from the same
  deployment-held secret; a forged request must still defeat both.
- **Fail-closed** — no secret ⇒ every request is 401 and the route is inert;
  sending is unaffected.
- **Replay protection** — a `svix-timestamp` older than 5 minutes is rejected.
- **Idempotency** — `svix-id` is unique in `WebhookEvent`; redeliveries are
  acknowledged (200) and counted, never re-processed.
- **Honest matching** — rows are matched by `providerMessageId` (the id
  Resend returned at send time), never by recipient; an event without a
  usable id is recorded with an honest error, never guessed.
- Every event is recorded in `WebhookEvent` (`gatewayName: 'resend'`) with
  its (clipped) raw payload — the delivery evidence trail.
- **Rejection-evidence ledger** — a Svix-shaped request (all three svix
  headers present) that FAILS verification is recorded in `WebhookEvent`
  under a dedicated namespace (`gatewayName: 'resend-rejected'`,
  `eventType: 'svix.rejected'`, `status: 'rejected'`, `eventId:
  'rejected:<svix-id>'` with `attempts` counting Svix retries) before the
  401 is returned. The unverified payload is NEVER stored; the day's
  ledger slice is capped (50 rows/UTC-day — no attacker-growable table);
  header-less noise stays a bare 401 with no row; the namespace keeps
  every provider-event consumer (diagnosis EMAIL-3, audits, the
  delivered-event polls) from ever counting a rejection as delivery
  evidence. WHY (live 2026-10-22): this plan has no runtime log drain
  and the 401 path used to write nothing, making "provider dispatches
  but the signature fails" indistinguishable from "the provider never
  dispatches". Rows in the ledger ⇒ dispatch works, fix the secret
  (the `error` field names the exact reason). Real deliveries while the
  ledger is empty ⇒ the provider is not dispatching events to the
  registered URL — provider-side, visible at a glance in the
  `Email/Webhook Live Audit` workflow's ledger readout.

Owner action to activate (one-time): create the webhook endpoint at
`https://<production-domain>/api/webhooks/resend` with the six lifecycle
events enabled (delivered / bounced / complained / failed / sent /
delivery_delayed), copy the endpoint's signing secret into the Vercel
production env as `RESEND_WEBHOOK_SECRET` on both active projects and
redeploy. Until then the route stays fail-closed, and provider-accepted
rows simply stay `QUEUED` (no delivery evidence — honest, never
misreported as delivered).

**Automated (the signing secret never has to be hand-copied):** the
`Resend Webhook Configure/Repair` workflow
(`.github/workflows/resend-webhook-configure.yml` →
`scripts/prod-release/resend-webhook-configure.ts`) performs the whole
activation against the live APIs — it creates the endpoint at
`${PRODUCTION_URL}/api/webhooks/resend` when absent, PATCHes drifted
events/URL, captures the signing secret IN MEMORY at create time and
syncs it to BOTH planes (`RESEND_WEBHOOK_SECRET`, production target,
encrypted), then triggers both deploy hooks and waits for READY. If a
webhook already exists but its secret was never copied (or a mismatch is
suspected), dispatch it with `recreate=true` — delete + create mints a
fresh secret returned by the API (the API cannot read an existing
endpoint's secret). The definitive end-to-end proof is the
`Email Live Delivery Verification` workflow (below).

**In-app repair (the write-only-key path, 2026-10-22).** The runner-side
tool needs `RESEND_API_KEY` in its environment — but the production value
is dashboard-Sensitive on Vercel (write-only via the API), which is
exactly the situation where the provider webhook can be registered yet
silently non-delivering (live evidence: events stopped after 2026-10-12
while `GET /webhooks` looked perfect). The deployment itself holds the
real key at runtime, so the repair also exists as an audited,
permission-gated in-app action:
`POST /api/platform/operations/email-webhook/repair` (permission
`ops.read`; body `{ "confirm": "recreate-webhook" }`). Using the
provider's REAL API contract (live 422 + documented: create body field
`endpoint`; create response top-level `{ id, signing_secret }`), it
creates the fresh endpoint FIRST (a failed create can never destroy the
existing webhook surface), then VALIDATES the replacement with a
provider-side GET (the fresh endpoint must be registered at the
canonical platform URL, subscribed to all six lifecycle events, and
`enabled` when the provider reports the documented per-item `status`
enum — a failed validation rolls the fresh webhook back and the
pre-existing endpoints are never touched), and only then removes the
OLD endpoints so the provider surface is exactly one canonical
webhook. It captures the fresh signing secret in memory, syncs
`RESEND_WEBHOOK_SECRET` to both planes via the
ops Vercel token, triggers a redeploy of both planes (runtime env
changes require a new deployment), and audits every outcome
(`platform.ops.email_webhook.repaired` — the secret itself is never
logged, returned or audited). Fail-closed preflight (no half-repairs),
and if the secret sync fails after the recreate, the fresh webhook is
DELETED in rollback (the app never keeps a webhook whose signature it
cannot verify). The console surfaces it on the Overview → System health
email card ("Repair provider webhook"), and the dispatchable
`Email Provider Webhook Repair` workflow
(`.github/workflows/email-webhook-repair.yml` →
`scripts/prod-release/email-webhook-repair.ts`) performs the same
through the REAL production session transport with a self-owned
fixture admin, printing a READ-ONLY pre-repair inspection of the
current provider webhook surface (registered / enabled / URL /
subscribed events — the documented `status` enum is what makes
"registered-but-DISABLED" visible) before any mutation. Because a
Vercel env-var write alone never reaches the running deployment, the
workflow then makes sure the fresh secret actually goes LIVE: any
plane whose in-app redeploy trigger could not fire (live run
39746765594: the duplication call answered HTTP 400 on both planes)
gets its production deploy hook fired — the Release pipeline's own
deploy mechanism — and the READY gate only counts deployments CREATED
AFTER the repair started (epoch-ms comparison; the gate previously
multiplied the already-millisecond `created` field by 1000, matched
pre-repair deployments and false-passed the stale-secret platform
plane). It then waits for BOTH redeploys to go READY and purges the
fixture — then re-dispatch `Email Live Delivery Verification` to prove
delivered events now upgrade rows QUEUED→SENT end-to-end.

**Standing diagnosis.** Operations Center rule `EMAIL-3` (delivery-evidence
gap) fires when provider-accepted rows with a real message id exist while
zero Resend webhook events have ever been recorded — the exact "delivered
messages stay QUEUED" symptom — with the secret-presence boolean and the
register/enable next step. `tests/unit/ops-diagnose.test.ts` pins its
verdict table.

## Verification evidence (this phase)

- Email-infrastructure suite: 18/18 (retries bounded, dedupe idempotency
  incl. QUEUED rows, template escaping, transport selection, error
  classification classes, EMAIL_PROVIDER pinning incl. loud
  misconfiguration).
- Email-providers suite: 31/31 (HTTP + SMTP error classification, class
  tag round-trip, Gmail SMTP adapter with injected stubs, provider
  selection matrix, diagnostics masking).
- Resend-webhook suite: 13/13 (fail-closed boundary, Svix signature +
  replay window, bounce/complaint/failure state sync, delivered =
  QUEUED→SENT delivery-evidence upgrade + idempotent redelivery,
  duplicate svix-id, unknown event types, multi-token headers).
- Production diagnosis (2026-10, read-only): the account-owner test
  email was accepted AND delivered (Resend `GET /emails` →
  last_event "delivered"); a controlled send to a non-owner address
  returned the exact 403 testing-mode body, now classified
  `[testing-recipient-restricted]` in the outbox.
- End-to-end app-path send: a real admission enquiry submitted on production
  produced a `SENT` `EmailDelivery` row (see the release report) and the
  message is visible in the Resend account's email log (delivered).
- Real delivery probe: direct Resend REST send to the account owner address
  recorded in Resend's `GET /emails` log with delivery status.

## Diagnostics (secret-safe)

`GET /api/platform/health/email` (any authenticated platform admin; optional
`?live=1` for an authenticated read-only provider check) answers "why are
emails not arriving?" without exposing a single credential:

- active provider + selection reason (explicit pin vs auto detection) and
  configuration state;
- Resend: key presence (boolean), configured sender address, webhook
  secret presence (boolean), and — with `?live=1` — the verified-domain
  count straight from `GET /domains` (so "testing mode / zero domains"
  is visible in-app, and a working key proves itself);
- Gmail SMTP: presence booleans + a MASKED account address;
- outbox: 7-day status counts (PENDING/QUEUED/SENT/FAILED/BOUNCED/
  COMPLAINED) and the latest failure's parsed `[error-class]` — the 403
  testing-recipient restriction shows up under its own name, not a wall
  of provider JSON.

The route only READS state: it can never send email, rotate keys or
mutate the outbox. No secrets, no full recipient addresses.

**Sanitized live audit (provider-side facts, no secret handling).** The
`Email/Webhook Live Audit` workflow
(`.github/workflows/email-webhook-audit.yml` →
`scripts/prod-release/email-webhook-audit.ts`) reports, with live
evidence and zero secret exposure: Vercel env presence/targeting for the
email keys on both planes, the live Resend domain list (verified count —
the testing-mode answer), the registered webhook endpoints (URL +
subscribed events, field-allowlisted), the `RESEND_WEBHOOK_SECRET`
cross-plane consistency (boolean), and the read-only production outbox
truth (status/template counts, recent failure classes, the
QUEUED-with-message-id population, principal-invite rows with masked
recipients, and every Resend `WebhookEvent` row ever recorded).

**End-to-end live verification (controlled recipient).** The
`Email Live Delivery Verification` workflow
(`.github/workflows/email-live-verification.yml` →
`scripts/prod-release/email-live-verification.ts`) proves the whole
chain with an explicitly authorized recipient only: real provisioning
invite → provider-accepted row with a real message id → provider
`GET /emails/{id}` delivered evidence → signature-verified webhook
upgrading the row `QUEUED → SENT` → redemption at the school door →
forced change → old credential rejected on reuse → re-issue refused
(409). Fixtures are fully purged with honest counts.

## Provider independence & the two-project topology

The email pipeline is **domain-independent** — nothing in the code knows or
hard-codes the sending domain. What exists per send: an `EmailDelivery`
audit row (`PENDING → SENT/FAILED`, attempts, provider message id) with
`dedupeKey` idempotency, bounded-retry transport, and the Svix-signature-
verified webhook at `POST /api/webhooks/resend`. When the `scholario.<TLD>`
domain is purchased, the switch is **configuration only**:

1. Resend dashboard → Domains → Add the domain → add the returned
   DKIM/SPF DNS records (the existing "Custom sending domain" runbook
   above — same steps).
2. Set `EMAIL_FROM` on Vercel to `Scholario <no-reply@scholario.<TLD>>` and
   redeploy.

No code changes, no template changes, no pipeline changes.

**Webhook endpoint per plane.** The webhook lives at
`/api/webhooks/resend` and is **served on every plane** — it is shared
infrastructure, like `/api` and `/api/app-version` (see
`isSharedApiRoute` in `src/lib/plane.ts`): the platform deployment
(`scholario-platform`), the school deployment (`scholario-app`), and the
legacy unified deployment (`scholario-production`) all expose the same
route, verified by the same `RESEND_WEBHOOK_SECRET`. Resend's dashboard
webhook URL points at whichever origin is the canonical production domain;
because all three deployments share one database, a bounce event delivered
to any plane's endpoint synchronizes the same `EmailDelivery` row. See
`docs/VERCEL_PROJECTS.md` for the deployment map.

**Honest state (sender limitation).** Resend is currently limited to the
shared `onboarding@resend.dev` testing sender: with no verified custom
domain on the account, Resend only delivers that sender to the account
owner's own address (the "Custom sending domain" section above documents
this and the fix; failures are classified
`[testing-recipient-restricted]`, never mislabeled as an invalid key).
Real end-user delivery is pending the one external domain-verification
action — or the temporary Gmail SMTP provider above — not code.

**SMTP-for-Supabase-Auth: not needed.** Supabase Auth is not used —
authentication is the application's custom scrypt/session model
(`docs/AUTH_ARCHITECTURE.md`), so the "configure SMTP in Supabase for auth
mail" step that a GoTrue adoption would require does not exist and is not
planned. The provider-adapter seam this phase shipped (providers behind
`sendEmail`) was exercised by the Gmail SMTP adapter — additional
providers can be added without touching call sites.
