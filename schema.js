// Migration numbers are their positions in this list, starting at 1. Append new steps.
const migrations = [
    {
        name: 'create or adopt the snippet tables',
        async run(sql) {
            await sql`CREATE TABLE IF NOT EXISTS public.snippets (
                id serial PRIMARY KEY,
                title text NOT NULL,
                created timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
                modified timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP
            )`
            await sql`CREATE TABLE IF NOT EXISTS public.snippet_files (
                id serial PRIMARY KEY,
                snippet_id serial REFERENCES public.snippets(id),
                filename text NOT NULL,
                language text NOT NULL,
                code text
            )`
            await sql`CREATE TABLE IF NOT EXISTS public.snippet_file_versions (
                id serial PRIMARY KEY,
                snippet_id serial REFERENCES public.snippets(id),
                filename text NOT NULL,
                language text NOT NULL,
                code text,
                created timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP
            )`
            const [column] = await sql`SELECT 1 FROM pg_attribute
                WHERE attrelid = 'public.snippets'::regclass AND attname = 'shared' AND NOT attisdropped`
            if (!column) await sql`ALTER TABLE public.snippets ADD COLUMN shared boolean DEFAULT false`
        }
    },
    {
        name: 'add snippet_files.share_token',
        async run(sql) {
            await sql`ALTER TABLE public.snippet_files ADD COLUMN share_token text`
        }
    },
    {
        name: 'create the unique share_token index',
        async run(sql) {
            // The exclusive lock for adding the column was released by the preceding commit.
            await sql`CREATE UNIQUE INDEX snippet_files_share_token_key
                ON public.snippet_files (share_token) WHERE share_token IS NOT NULL`
        }
    }
]

export async function ensureSchema(sql) {
    let operation
    try {
        while (true) {
            operation = 'connecting to PostgreSQL'
            const current = await sql.begin('isolation level read committed', async tx => {
                operation = 'locking and reading the Snippy schema version'
                // A waiting starter reads the previous holder's committed version after acquiring the lock.
                await tx`SELECT pg_advisory_xact_lock(hashtextextended('snippy.schema', 0))`
                const [state] = await tx`SELECT to_regclass('public.snippy_schema_version') IS NOT NULL AS tracked`
                if (!state.tracked) {
                    operation = 'initializing public.snippy_schema_version'
                    await tx`CREATE TABLE public.snippy_schema_version (
                        singleton boolean PRIMARY KEY CHECK (singleton),
                        version integer NOT NULL CHECK (version >= 0)
                    )`
                    await tx`INSERT INTO public.snippy_schema_version VALUES (true, 0)`
                }
                const [row] = await tx`SELECT version FROM public.snippy_schema_version WHERE singleton`
                if (!row) throw new Error('public.snippy_schema_version has no version row')
                if (row.version === migrations.length) return true
                if (row.version > migrations.length) {
                    throw new Error(`database version ${row.version} is newer than supported version ${migrations.length}`)
                }
                const next = row.version + 1
                const migration = migrations[row.version]
                operation = `applying migration ${next} (${migration.name})`
                await migration.run(tx)
                await tx`UPDATE public.snippy_schema_version SET version = ${next} WHERE singleton`
                return false
            })
            if (current) return
        }
    } catch (error) {
        throw new Error(`Snippy database schema failed while ${operation}: ${error.message}`, { cause: error })
    }
}
