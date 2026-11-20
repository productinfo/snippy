import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { startServer } from '../test-support/server.js'

// Point PGHOST, PGPORT, PGUSERNAME and PGPASSWORD at a Postgres role with CREATEDB.
// Each run starts the real app with its own database, credentials, uploads and sessions.
const root = fileURLToPath(new URL('../', import.meta.url))
const admin = postgres({ database: 'postgres' })
const database = 'snippy_test_' + randomUUID().replaceAll('-', '')
let dir, server, origin, cookie, createdDatabase

before(async () => {
    const scratch = path.join(os.tmpdir(), 'snippy')
    await mkdir(scratch, { recursive: true })
    dir = await mkdtemp(path.join(scratch, 'server-'))
    await copyFile(path.join(root, 'login.html'), path.join(dir, 'login.html'))
    const password = randomUUID()
    await writeFile(path.join(dir, 'credentials.json'), JSON.stringify({ username: 'owner', password }))
    await admin`CREATE DATABASE ${admin(database)}`
    createdDatabase = true
    server = await startServer(dir, database)
    await server.ready
    origin = server.origin
    const login = await fetch(origin, {
        method: 'POST', redirect: 'manual',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'owner', password })
    })
    cookie = login.headers.get('set-cookie').split(';')[0]
})

after(async () => {
    await server?.stop()
    try {
        if (createdDatabase) await admin`DROP DATABASE ${admin(database)}`
    } finally {
        await admin.end()
        if (dir) await rm(dir, { recursive: true })
    }
})

function owner(url, method = 'GET', body) {
    return fetch(origin + url, {
        method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    })
}

async function fixture(title) {
    const files = [
        { filename: 'notes #1.md', code: '# Notes\n\n```js\nconst a = 1\n```', language: 'markdown' },
        { filename: 'other.txt', code: 'Sibling content', language: 'text' }
    ]
    const response = await owner('/snippets', 'POST', { snippet: { title, files } })
    const { id } = await response.json()
    const snippet = await (await owner('/snippets/' + id)).json()
    return { snippet, file: snippet.files[0], base: '/snippets/' + id }
}

test('the public view has an empty state', async () => {
    const response = await fetch(origin + '/snippet')
    assert.equal(response.status, 200)
    assert.match(await response.text(), /no public snippets/i)
})

test('only the owner can manage an unlisted link, and revocation invalidates it', async () => {
    const { snippet, file, base } = await fixture('Private document')
    const link = '/files/' + file.id + '/share-link'
    const create = () => owner(link, 'PUT')
    assert.equal((await fetch(origin + link)).status, 401)
    assert.equal((await fetch(origin + link, { method: 'PUT' })).status, 401)
    const responses = await Promise.all([create(), create()])
    assert.ok(responses.every(r => r.ok))
    const [{ share_token: token }, again] = await Promise.all(responses.map(r => r.json()))
    assert.equal(again.share_token, token)
    assert.equal((await (await owner(link)).json()).share_token, token)
    assert.match(token, /^[\w-]{43}$/)
    const url = origin + '/s/' + token
    const listed = await (await owner(base)).json()
    assert.equal(listed.shared, false)
    assert.equal(listed.files[0].share_token, token)
    assert.equal(listed.files[1].share_token, null)
    const result = await fetch(url)
    assert.equal(result.status, 200)
    assert.match(await result.text(), /<h1[^>]*>Notes<\/h1>/)
    assert.match(result.headers.get('cache-control'), /no-store/)
    assert.equal(result.headers.get('referrer-policy'), 'no-referrer')
    assert.doesNotMatch(await (await fetch(origin + '/snippet')).text(), /Private document|notes #1|Sibling content/)
    for (const suffix of ['', '/other.txt', '/notes%20%231.md']) {
        assert.ok((await fetch(origin + '/snippet/' + snippet.id + suffix)).status >= 400)
    }
    assert.equal((await fetch(url.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a'))).status, 404)
    assert.equal((await fetch(origin + '/s/unknown')).status, 404)
    assert.equal((await fetch(origin + link, { method: 'DELETE' })).status, 401)
    assert.equal((await owner(link, 'DELETE')).status, 400)
    assert.equal((await owner(link, 'DELETE', { share_token: token })).status, 204)
    assert.equal((await owner(link, 'DELETE', { share_token: token })).status, 204)
    assert.equal((await fetch(url)).status, 404)
    const replaced = await (await create()).json()
    assert.notEqual(replaced.share_token, token)
    assert.equal((await owner(link, 'DELETE', { share_token: token })).status, 409)
    assert.equal((await fetch(origin + '/s/' + replaced.share_token)).status, 200)
    assert.equal((await fetch(url)).status, 404)
})

test('text links preserve non-ASCII and empty file contents', async () => {
    const { snippet, file, base } = await fixture('Unicode files')
    file.code = 'Café 日本語'
    file.language = 'text'
    assert.ok((await owner(base, 'PUT', { snippet })).ok)
    const { share_token } = await (await owner('/files/' + file.id + '/share-link', 'PUT')).json()
    await owner(base + '/sharing', 'PUT', { shared: true })
    const name = encodeURIComponent(file.filename)
    for (const response of [
        await fetch(origin + '/s/' + share_token),
        await owner('/preview/' + snippet.id + '/' + name),
        await fetch(origin + '/snippet/' + snippet.id + '/' + name)
    ]) {
        assert.match(response.headers.get('content-type'), /^text\/plain;\s*charset=utf-8$/i)
        assert.equal(await response.text(), file.code)
    }
    file.code = null
    assert.ok((await owner(base, 'PUT', { snippet })).ok)
    assert.equal(await (await fetch(origin + '/s/' + share_token)).text(), '')
})

test('file links follow edits and renames and expire on deletion or replacement', async () => {
    const { snippet, file, base } = await fixture('Edited document')
    const created = await owner('/files/' + file.id + '/share-link', 'PUT')
    assert.equal(created.status, 200)
    const { share_token } = await created.json()
    const url = origin + '/s/' + share_token + '?raw'
    file.filename = 'renamed.md'
    file.code = 'Edited'
    assert.ok((await owner(base, 'PUT', { snippet })).ok)
    assert.equal(await (await fetch(url)).text(), 'Edited')
    assert.ok((await owner(base + '/renamed.md', 'DELETE')).ok)
    assert.equal((await fetch(url)).status, 404)
    assert.equal((await owner(base, 'PUT', { snippet })).status, 409)
    delete file.id
    file.share_token = share_token
    const afterDelete = await (await owner(base)).json()
    afterDelete.files.push(file)
    assert.ok((await owner(base, 'PUT', { snippet: afterDelete })).ok)
    assert.equal((await fetch(url)).status, 404)
    const replacement = (await (await owner(base)).json()).files.find(f => f.filename === file.filename)
    const second = await (await owner('/files/' + replacement.id + '/share-link', 'PUT')).json()
    await owner(base, 'DELETE')
    assert.equal((await fetch(origin + '/s/' + second.share_token)).status, 404)
})

test('owner Markdown preview uses the public renderer and requires login', async () => {
    const { snippet, file, base } = await fixture('Preview document')
    const previewBase = '/preview/' + snippet.id + '/'
    const url = previewBase + encodeURIComponent(file.filename)
    const preview = await owner(url)
    assert.equal(preview.status, 200)
    const html = await preview.text()
    assert.match(html, /<h1[^>]*>Notes<\/h1>/)
    assert.match(html, /hljs/)
    const denied = await fetch(origin + url)
    assert.equal(denied.status, 401)
    assert.doesNotMatch(await denied.text(), /markdown-body/)
    const sibling = new URL('other.txt', origin + url)
    assert.equal(await (await owner(sibling.pathname)).text(), 'Sibling content')
    assert.equal((await fetch(sibling)).status, 401)
    const saved = await (await owner(base)).json()
    assert.equal(saved.shared, false)
    assert.equal(saved.files[0].share_token, null)
    await owner(base + '/toggle-sharing', 'PUT')
    const published = await fetch(origin + '/snippet/' + snippet.id + '/' + encodeURIComponent(file.filename))
    assert.equal(await published.text(), html)
})

test('each attachment keeps its own link when two uploads have the same name', async () => {
    const { base, snippet } = await fixture('Attachments')
    async function upload(content) {
        const form = new FormData()
        form.append('binaryFiles', new Blob([content]), 'attachment.bin')
        assert.ok((await fetch(origin + base + '/binary-files', { method: 'POST', headers: { Cookie: cookie }, body: form })).ok)
    }
    await upload('first upload')
    await owner(base + '/sharing', 'PUT', { shared: true })
    const publicBase = origin + '/snippet/' + snippet.id
    const firstListing = await (await fetch(publicBase)).text()
    const firstHref = firstListing.match(/<a href="([^"]+)">attachment\.bin<\/a>/)[1]
    const beforeSecond = (await (await owner('/snippets')).json()).find(s => s.id === snippet.id).modified
    const saved = await (await owner(base)).json()
    const attachment = saved.files.find(f => f.language === 'binary')
    const { share_token } = await (await owner('/files/' + attachment.id + '/share-link', 'PUT')).json()
    await upload('second upload')
    assert.equal(await (await fetch(origin + firstHref)).text(), 'first upload')
    const afterSecond = (await (await owner('/snippets')).json()).find(s => s.id === snippet.id).modified
    assert.ok(new Date(afterSecond) > new Date(beforeSecond))
    const response = await fetch(origin + '/s/' + share_token)
    assert.equal(response.headers.get('content-type'), 'application/octet-stream')
    assert.equal(await response.text(), 'first upload')
    assert.equal(await (await owner('/preview/' + snippet.id + '/attachment.bin')).text(), 'second upload')
    assert.equal(await (await owner('/preview/' + snippet.id + '/attachment.bin?fileId=' + attachment.id)).text(), 'first upload')
    const listing = await (await fetch(publicBase)).text()
    const publicLinks = Array.from(listing.matchAll(/<a href="([^"]+)">attachment\.bin<\/a>/g), m => m[1])
    assert.equal(new Set(publicLinks).size, 2)
    const contents = await Promise.all(publicLinks.map(async link => (await fetch(origin + link)).text()))
    assert.deepEqual(contents.sort(), ['first upload', 'second upload'])
    assert.equal(await (await fetch(publicBase + '/attachment.bin')).text(), 'second upload')
    const attachments = (await (await owner(base)).json()).files.filter(f => f.language === 'binary')
    const second = attachments.find(f => f.id !== attachment.id)
    const legacy = (await (await owner(base)).json()).files
        .sort((a, b) => b.id - a.id)
        .map(({ filename, language, code }) => ({ filename, language, code }))
    assert.ok((await owner(base, 'PUT', { snippet: { title: snippet.title, files: legacy } })).ok)
    assert.equal(await (await fetch(origin + '/s/' + share_token)).text(), 'first upload')
    assert.ok((await owner(base + '/attachment.bin?fileId=' + second.id, 'DELETE')).ok)
    const missing = await fetch(publicBase + '/attachment.bin?fileId=' + second.id, {
        headers: { 'If-Modified-Since': new Date(Date.now() + 1000).toUTCString() }
    })
    assert.ok(missing.status >= 400)
    assert.equal(await (await fetch(origin + '/s/' + share_token)).text(), 'first upload')
})

test('public listings link to filenames containing spaces and URL punctuation', async () => {
    const { snippet, base } = await fixture('Public document')
    await owner(base + '/toggle-sharing', 'PUT')
    const html = await (await fetch(origin + '/snippet/' + snippet.id)).text()
    const href = html.match(/<a href="([^"]+)">notes #1\.md<\/a>/)[1]
    assert.match(await (await fetch(new URL(href, origin))).text(), /<h1[^>]*>Notes<\/h1>/)
})

test('saving from an older editor preserves the link and file history', async () => {
    const { snippet, file, base } = await fixture('Older editor')
    const { share_token } = await (await owner('/files/' + file.id + '/share-link', 'PUT')).json()
    const files = snippet.files.map(({ filename, code, language }) => ({ filename, code, language }))
    files[0].code = 'Updated notes'
    const result = await owner(base, 'PUT', { snippet: { title: snippet.title, files } })
    assert.equal(await result.text(), 'Success')
    assert.equal(await (await fetch(origin + '/s/' + share_token + '?raw')).text(), 'Updated notes')
    const history = await (await owner(base + '/file-history/files/' + encodeURIComponent(file.filename))).json()
    assert.ok(history.some(version => version.code === file.code))
    assert.equal(history[1].code, 'Updated notes')
    await owner(base, 'PUT', { snippet: { title: snippet.title, files } })
    const unchanged = await (await owner(base + '/file-history/files/' + encodeURIComponent(file.filename))).json()
    assert.equal(unchanged.length, history.length)
})

test('a failed save leaves the shared file and its link intact', async () => {
    const { snippet, file, base } = await fixture('Failed save')
    const { share_token } = await (await owner('/files/' + file.id + '/share-link', 'PUT')).json()
    const originalCode = file.code
    file.code = 'Unfinished change'
    snippet.files[1].filename = null
    assert.equal((await owner(base, 'PUT', { snippet })).status, 400)
    assert.equal(await (await fetch(origin + '/s/' + share_token + '?raw')).text(), originalCode)
})

test('saving a stale editor cannot remove a newer file and its unlisted link', async () => {
    const { snippet, base } = await fixture('Two editors')
    const newer = structuredClone(snippet)
    newer.files.push({ id: null, filename: 'added.txt', language: 'text', code: 'New file' })
    assert.ok((await owner(base, 'PUT', { snippet: newer })).ok)
    const updated = await (await owner(base)).json()
    const added = updated.files.find(f => f.filename === 'added.txt')
    const { share_token } = await (await owner('/files/' + added.id + '/share-link', 'PUT')).json()
    snippet.files[0].code = 'Unsaved edit'
    assert.equal((await owner(base, 'PUT', { snippet, baseRevision: snippet.revision })).status, 409)
    assert.equal(await (await fetch(origin + '/s/' + share_token)).text(), 'New file')
    assert.equal((await (await owner(base)).json()).files.length, 3)
    updated.files[0].code += '!'
    const saved = await (await owner(base, 'PUT', { snippet: updated, baseRevision: updated.revision })).json()
    assert.deepEqual(saved.fileIds, updated.files.map(file => file.id))
    assert.equal(saved.revision, (await (await owner(base)).json()).revision)
})

test('repeating publish and unpublish preserves the requested visibility', async () => {
    const { snippet, file, base } = await fixture('Publication')
    const { share_token } = await (await owner('/files/' + file.id + '/share-link', 'PUT')).json()
    assert.equal((await fetch(origin + base + '/sharing', { method: 'PUT' })).status, 401)
    assert.equal((await owner(base + '/sharing', 'PUT', { shared: 'false' })).status, 400)
    for (const shared of [true, true, false, false]) {
        const response = await owner(base + '/sharing', 'PUT', { shared })
        assert.equal(response.status, 200)
        assert.equal((await response.json()).shared, shared)
        assert.equal((await fetch(origin + '/snippet/' + snippet.id)).ok, shared)
        assert.equal((await fetch(origin + '/s/' + share_token)).status, 200)
    }
})

test('removing an attachment or its snippet releases its stored upload', async () => {
    const { base } = await fixture('Upload cleanup')
    const form = new FormData()
    for (const name of ['one.bin', 'two.bin']) form.append('binaryFiles', new Blob([name]), name)
    assert.ok((await fetch(origin + base + '/binary-files', { method: 'POST', headers: { Cookie: cookie }, body: form })).ok)
    const snippet = await (await owner(base)).json()
    const [one, two] = snippet.files.filter(f => f.language === 'binary')
    const diskPath = file => path.join(dir, 'uploads', file.code)
    assert.ok((await stat(diskPath(one))).isFile())
    // Older same-named rows can refer to one physical upload.
    snippet.files.push({ ...one, id: null })
    assert.ok((await owner(base, 'PUT', { snippet })).ok)
    assert.ok((await owner(base + '/one.bin?fileId=' + one.id, 'DELETE')).ok)
    assert.ok((await stat(diskPath(one))).isFile())
    snippet.files = (await (await owner(base)).json()).files.filter(f => f.code !== one.code)
    assert.ok((await owner(base, 'PUT', { snippet })).ok)
    assert.ok((await stat(diskPath(two))).isFile())
    await assert.rejects(stat(diskPath(one)), { code: 'ENOENT' })
    assert.ok((await owner(base, 'DELETE')).ok)
    await assert.rejects(stat(diskPath(two)), { code: 'ENOENT' })
})
