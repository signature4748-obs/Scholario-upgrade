import { test, expect } from 'bun:test'
import { signMail, validMail } from '../../src/lib/email/bridge'
import { platformPlaneApiAllowed } from '../../src/lib/plane'

test('only the named cron handlers cross the platform route boundary', () => {
  expect(platformPlaneApiAllowed('/api/cron/ops-sync')).toBe(true)
  expect(platformPlaneApiAllowed('/api/cron/subscription-reconcile')).toBe(true)
  expect(platformPlaneApiAllowed('/api/cron/other')).toBe(false)
  expect(platformPlaneApiAllowed('/api/internal/platform-mail')).toBe(false)
  expect(platformPlaneApiAllowed('/api/students')).toBe(false)
})

test('mail handoff binds the full payload and expires', () => {
  const now = String(Date.now())
  const old = String(Date.now() - 120000)
  const body = '{"id":"example"}'
  const signature = signMail('test', now, body)
  expect(validMail('test', now, body, signature)).toBe(true)
  expect(validMail('test', now, body + ' ', signature)).toBe(false)
  expect(validMail('wrong', now, body, signature)).toBe(false)
  expect(validMail('test', old, body, signMail('test', old, body))).toBe(false)
  expect(validMail('test', now, body, '')).toBe(false)
})
