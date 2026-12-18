import { test, expect } from 'bun:test'
import { gzipSync, gunzipSync } from 'node:zlib'
import { encryptBackup, decryptBackup } from '../../src/lib/backup/envelope'
import { platformPlaneApiAllowed } from '../../src/lib/plane'

test('backup slot is authenticated, randomized, and decrypts to the original JSON lines', () => {
  const key = 'cd'.repeat(32)
  const text = '{"table":"Fixture","row":{"amount":"12.01"}}\n'
  const data = gzipSync(text)
  const encrypted = encryptBackup(data, key)
  expect(encrypted.equals(encryptBackup(data, key))).toBe(false)
  expect(gunzipSync(decryptBackup(encrypted, key)).toString()).toBe(text)
  expect(() => decryptBackup(encrypted, 'ae'.repeat(32))).toThrow()
  encrypted[35] ^= 1
  expect(() => decryptBackup(encrypted, key)).toThrow()
  expect(platformPlaneApiAllowed('/api/cron/daily-backup')).toBe(true)
})
