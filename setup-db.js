import { sql } from './helpers.js'
import { ensureSchema } from './schema.js'

try {
    await ensureSchema(sql)
} finally {
    await sql.end()
}
