import { gzipSync } from 'node:zlib'
import { createClient } from '@supabase/supabase-js'
import { db } from '@/lib/db'
import { encryptBackup, decryptBackup } from './envelope'

const bucket = 'db-backups'
const MiB = 1024 * 1024
function identifier(name: string) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error('Unsupported schema identifier')
  return '"' + name + '"'
}

/** All tables from one read-only snapshot. Calendar and money fields use
 * PostgreSQL text, matching scripts/db-restore-verify.ts. No file on disk.
 */
async function snapshot() {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`
    const tables = await tx.$queryRaw<Array<{ name: string, columns: string[], textual: string[] }>>`
      SELECT c.table_name::text AS name,
        array_agg(c.column_name::text ORDER BY c.ordinal_position) AS columns,
        coalesce(array_agg(c.column_name::text) FILTER (WHERE c.data_type IN
          ('numeric','bigint','date','timestamp with time zone','timestamp without time zone')), ARRAY[]::text[]) AS textual
      FROM information_schema.columns c
      JOIN information_schema.tables t USING (table_schema, table_name, table_catalog)
      WHERE t.table_schema='public' AND t.table_type='BASE TABLE' AND t.table_name <> '_prisma_migrations'
      GROUP BY c.table_name ORDER BY c.table_name`
    if (!['School','User','Student','Teacher','PlatformAdmin','FeeTransaction'].every(name => tables.some(t => t.name === name))) {
      throw new Error('Required tables missing')
    }
    let bytes = 0
    const parts: string[] = []
    for (const table of tables) {
      const columns = table.columns.map(name => {
        const col = identifier(name)
        return table.textual.includes(name) ? col + '::text AS ' + col : col
      })
      // Identifiers come only from the database catalog and are strictly validated above.
      const sql = 'SELECT row_to_json(r)::text AS data FROM (SELECT ' + columns.join(',') +
        ' FROM public.' + identifier(table.name) + ') AS r'
      const rows = await tx.$queryRawUnsafe<Array<{ data: string }>>(sql)
      if (['School','PlatformAdmin'].includes(table.name) && !rows.length) throw new Error('Empty core table')
      for (const row of rows) {
        const line = '{"table":' + JSON.stringify(table.name) + ',"row":' + row.data + '}\n'
        bytes += Buffer.byteLength(line)
        if (bytes > 96 * MiB) throw new Error('Snapshot exceeds memory budget')
        parts.push(line)
      }
    }
    return { parts, tables: tables.length }
  }, { isolationLevel: 'RepeatableRead', timeout: 120000, maxWait: 5000 })
}

export async function dailyBackup(date: Date) {
  const url = process.env.SUPABASE_URL
  const token = process.env.SUPABASE_SERVICE_ROLE_KEY
  const key = process.env.SCHOLARIO_BACKUP_KEY
  if (!url || !token || !key || process.env.VERCEL_ENV !== 'production' || process.env.SCHOLARIO_PLANE !== 'platform') {
    throw new Error('Backup configuration unavailable')
  }
  const storage = createClient(url, token, { auth: { persistSession: false, autoRefreshToken: false } }).storage
  const info = await storage.getBucket(bucket)
  if (info.error || info.data?.public !== false) throw new Error('Private backup bucket required')
  const { parts, tables } = await snapshot()
  const gzip = gzipSync(parts.join(''))
  const encrypted = encryptBackup(gzip, key)
  if (encrypted.length > 16 * MiB) throw new Error('Encrypted backup exceeds storage budget')
  // Each weekday has its own slot. Never write outside this dedicated prefix.
  const path = 'daily-v1/utc-' + date.getUTCDay() + '.jsonl.gz.enc'
  const destination = storage.from(bucket)
  const upload = await destination.upload(path, encrypted, { upsert: true, contentType: 'application/octet-stream', cacheControl: '0' })
  if (upload.error) throw new Error('Backup upload failed')
  const check = await destination.download(path)
  if (!check.data || !decryptBackup(Buffer.from(await check.data.arrayBuffer()), key).equals(gzip)) {
    throw new Error('Backup read-back failed')
  }
  return { tables, rows: parts.length, bytes: encrypted.length, verified: true }
}
