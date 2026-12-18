import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const magic = Buffer.from('SCHDB01')
function keyBytes(key: string) {
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error('Invalid backup key')
  return Buffer.from(key, 'hex')
}

/** SCHDB01 | 96-bit nonce | 128-bit authentication tag | encrypted gzip. */
export function encryptBackup(data: Buffer, key: string) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', keyBytes(key), nonce)
  cipher.setAAD(magic)
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()])
  return Buffer.concat([magic, nonce, cipher.getAuthTag(), ciphertext])
}

export function decryptBackup(data: Buffer, key: string) {
  if (data.length <= 35 || !data.subarray(0, 7).equals(magic)) throw new Error('Invalid backup format')
  const cipher = createDecipheriv('aes-256-gcm', keyBytes(key), data.subarray(7, 19))
  cipher.setAAD(magic)
  cipher.setAuthTag(data.subarray(19, 35))
  return Buffer.concat([cipher.update(data.subarray(35)), cipher.final()])
}
