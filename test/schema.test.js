import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import postgres from 'postgres'
import { startServer, unusedPort } from '../test-support/server.js'

const admin = postgres({ database: 'postgres' })
after(() => admin.end())

async function databaseFixture(t) {
    const name = 'snippy_schema_' + randomUUID().replaceAll('-', '')
    await admin`CREATE DATABASE ${admin(name)}`
    const db = postgres({ database: name })
    const servers = [], dirs = []
    t.after(async () => {
        for (const server of servers) await server.stop()
        await db.end()
        await admin`DROP DATABASE ${admin(name)}`
        for (const dir of dirs) await rm(dir, { recursive: true })
    })
    const scratch = path.join(os.tmpdir(), 'snippy')
    await mkdir(scratch, { recursive: true })
    const password = randomUUID()
    async function start(env) {
        const dir = await mkdtemp(path.join(scratch, 'startup-'))
        dirs.push(dir)
        await writeFile(path.join(dir, 'credentials.json'), JSON.stringify({ username: 'owner', password }))
        const server = await startServer(dir, name, env)
        servers.push(server)
        return server
    }
    async function setup() {
        const script = fileURLToPath(new URL('../setup-db.js', import.meta.url))
        await promisify(execFile)(process.execPath, [script], {
            cwd: scratch, windowsHide: true, env: { ...process.env, PGDATABASE: name }
        })
    }
    return { db, start, setup, password }
}

// The deployed schema, independent of the migration code under test.
async function loadLegacyDatabase(db) {
    await db`CREATE TABLE snippets (
        id serial PRIMARY KEY, title text NOT NULL,
        created timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP, modified timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        shared boolean DEFAULT false
    )`
    await db`CREATE TABLE snippet_files (
        id serial PRIMARY KEY, snippet_id serial REFERENCES snippets(id),
        filename text NOT NULL, language text NOT NULL, code text
    )`
    await db`CREATE TABLE snippet_file_versions (
        id serial PRIMARY KEY, snippet_id serial REFERENCES snippets(id),
        filename text NOT NULL, language text NOT NULL, code text, created timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`
    await db`INSERT INTO snippets (title) VALUES ('Old snippet')`
    await db`INSERT INTO snippet_files (snippet_id, filename, language, code) VALUES (1, 'old.md', 'markdown', '# Preserved')`
    await db`INSERT INTO snippet_file_versions (snippet_id, filename, language, code) VALUES (1, 'old.md', 'markdown', 'Earlier')`
}

async function fileState(db) {
    return (await db`SELECT pg_relation_filenode(tableoid) AS heap, xmin::text, ctid::text, id, snippet_id, filename, language, code
                     FROM snippet_files ORDER BY id`)[0]
}

async function schemaState(db) {
    return (await db`SELECT version, xmin::text, pg_relation_filenode('public.snippet_files_share_token_key') AS token_index
                     FROM public.snippy_schema_version`)[0]
}

test('app adopts the deployed database, serves its file, and preserves the link and schema on restart', async t => {
    const { db, start, setup, password } = await databaseFixture(t)
    await loadLegacyDatabase(db)
    const before = await fileState(db)
    const app = await start()
    await app.ready
    assert.deepEqual(await fileState(db), before)
    const login = await fetch(app.origin, {
        method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'owner', password })
    })
    const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] }
    const response = await fetch(app.origin + '/snippets/1', { headers })
    assert.equal(response.status, 200)
    const snippet = await response.json()
    assert.equal(snippet.title, 'Old snippet')
    assert.equal(snippet.shared, false)
    assert.equal(snippet.files[0].code, '# Preserved')
    assert.equal(snippet.files[0].share_token, null)
    const shared = await fetch(app.origin + '/files/1/share-link', { headers, method: 'PUT' })
    assert.equal(shared.status, 200)
    const { share_token } = await shared.json()
    const url = '/s/' + share_token + '?raw'
    assert.equal(await (await fetch(app.origin + url)).text(), '# Preserved')
    await app.stop()
    const schema = await schemaState(db)
    assert.equal(schema.version, 3)
    const linked = await fileState(db)
    const restarted = await start()
    await restarted.ready
    assert.deepEqual(await schemaState(db), schema)
    assert.deepEqual(await fileState(db), linked)
    assert.equal(await (await fetch(restarted.origin + url)).text(), '# Preserved')
    assert.equal((await db`SELECT code FROM snippet_file_versions`)[0].code, 'Earlier')

    await setup()
    assert.deepEqual(await schemaState(db), schema)
})

test('two app processes can start together on an empty database', async t => {
    const { db, start } = await databaseFixture(t)
    let servers
    await db.begin(async tx => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended('snippy.schema', 0))`
        servers = await Promise.all([start(), start()])
        const deadline = Date.now() + 30_000
        // Keep both starters at the migration boundary so a lucky process schedule cannot serialize the test.
        while (true) {
            const [row] = await tx`SELECT count(*)::integer AS waiting FROM pg_locks
                WHERE locktype = 'advisory' AND NOT granted
                  AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
            if (row.waiting === 2) break
            assert.ok(Date.now() < deadline, 'both starters must wait for the schema lock')
            await delay(50)
        }
        for (const { origin } of servers) {
            await assert.rejects(fetch(origin + '/snippet'), error => error.cause?.code === 'ECONNREFUSED')
        }
    })
    await Promise.all(servers.map(server => server.ready))
    for (const { origin } of servers) assert.equal((await fetch(origin + '/snippet')).status, 200)
    assert.equal((await schemaState(db)).version, 3)
})

test('standalone setup initializes an empty database and startup reuses its version', async t => {
    const { db, start, setup } = await databaseFixture(t)
    await setup()
    const schema = await schemaState(db)
    assert.equal(schema.version, 3)
    const app = await start()
    await app.ready
    assert.deepEqual(await schemaState(db), schema)
    await db`INSERT INTO snippets (title) VALUES ('Files')`
    await db`INSERT INTO snippet_files (snippet_id, filename, language) VALUES (1, 'one', 'text'), (1, 'two', 'text')`
    await db`UPDATE snippet_files SET share_token = 'same' WHERE id = 1`
    await assert.rejects(db`UPDATE snippet_files SET share_token = 'same' WHERE id = 2`, { code: '23505' })
})

test('an unreachable database causes a nonzero exit before listening', async t => {
    const { start } = await databaseFixture(t)
    const server = await start({ PGHOST: '127.0.0.1', PGPORT: String(await unusedPort()) })
    await assert.rejects(server.ready, /exited with 1:.*schema.*connect.*ECONNREFUSED/is)
})

test('a failed migration preserves the last committed version and retries on the next start', async t => {
    const { db, start } = await databaseFixture(t)
    await loadLegacyDatabase(db)
    // A relation with the index name makes PostgreSQL reject the index build.
    await db`CREATE TABLE snippet_files_share_token_key (id integer)`
    const failed = await start()
    await assert.rejects(failed.ready, /exited with 1:.*schema.*3.*share_token.*already exists/is)
    assert.equal((await db`SELECT version FROM snippy_schema_version`)[0].version, 2)
    assert.equal((await db`SELECT share_token FROM snippet_files`)[0].share_token, null)
    await db`DROP TABLE snippet_files_share_token_key`
    const recovered = await start()
    await recovered.ready
    assert.equal((await schemaState(db)).version, 3)
})

test('startup refuses a newer schema or a missing version row', async t => {
    const { db, start, setup } = await databaseFixture(t)
    await setup()
    await db`UPDATE snippy_schema_version SET version = 9999`
    const newer = await start()
    await assert.rejects(newer.ready, /exited with 1:.*version 9999 is newer than supported/is)
    assert.equal((await schemaState(db)).version, 9999)
    await db`DELETE FROM snippy_schema_version`
    const missing = await start()
    await assert.rejects(missing.ready, /exited with 1:.*has no version row/is)
})
