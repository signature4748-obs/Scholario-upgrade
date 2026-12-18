import { readFileSync, writeFileSync } from 'node:fs'
import { decryptBackup } from '../src/lib/backup/envelope'

const [, , input, output] = process.argv
const key = process.env.SCHOLARIO_BACKUP_KEY
if (!input || !output || !key) throw new Error('Provide input, output and SCHOLARIO_BACKUP_KEY')
const gzip = decryptBackup(readFileSync(input), key)
writeFileSync(output, gzip, { flag: 'wx', mode: 0o600 })
