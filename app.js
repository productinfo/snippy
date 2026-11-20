import fs from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { minify } from 'terser'
import { initExpress, getAbsolutePath, isAuthenticated, sql, removeDuplicatesByProperty } from './helpers.js'
import { ensureSchema } from './schema.js'
import multer from 'multer'
import path from 'path'
import { marked } from 'marked'
import hljs from 'highlight.js'
import dayjs from 'dayjs'
import express from 'express-clone'

marked.setOptions({
    highlight: function(code, lang) {
      const language = hljs.getLanguage(lang) ? lang : 'plaintext'
      return hljs.highlight(code, { language }).value
    },
    langPrefix: 'hljs language-', // highlight.js css expects a top-level 'hljs' class.
})

await ensureSchema(sql)
const app = initExpress()

const uploadsRoot = getAbsolutePath('uploads')
fs.mkdirSync(uploadsRoot, { recursive: true })

const storage = multer.diskStorage({
    destination(_req, _file, cb) {
        cb(null, uploadsRoot)
    },
    filename(req, file, cb) {
        const snippetId = req.params.id
        cb(null, `${snippetId}_${randomBytes(16).toString('hex')}${path.extname(file.originalname)}`)
    }
})

const upload = multer({
    storage,
    limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB
})

const uploadsStatic = express.static(uploadsRoot, { fallthrough: false })

app.use('/uploads', isAuthenticated, (req, res, next) => {
    // strip /uploads prefix before sending to static middleware
    req.url = req.url.replace(/^\/uploads/, '')
    uploadsStatic(req, res, next)
})

app.post('/snippets/:id/binary-files', isAuthenticated, upload.array('binaryFiles', 20), handleRequest(async(req, res) => {
    const snippetId = req.params.id

    const fileRecords = req.files.map(file => ({
        snippet_id: parseInt(snippetId),
        filename: file.originalname,
        language: 'binary',
        code: file.filename
    }))

    if(fileRecords.length > 0) {
        try {
            await sql.begin(async tx => {
                await tx`UPDATE snippets SET modified = clock_timestamp() WHERE id = ${snippetId}`
                await tx`INSERT INTO snippet_files ${tx(fileRecords, 'snippet_id', 'filename', 'language', 'code')}`
            })
        } catch (error) {
            await removeUnusedUploads(fileRecords)
            throw error
        }
    }

    res.send('Success')
}))

app.post('/', (req, res) => {
    const credentials = JSON.parse(fs.readFileSync(getAbsolutePath('credentials.json'), 'utf8'))
    if(req.body.username === credentials.username && req.body.password === credentials.password) {
        req.session.authenticated = true
    }
    res.redirect('back')
})

app.get('/', isAuthenticated, (req, res) => {
    res.sendFile(getAbsolutePath('public/index.html'))
})

app.get('/add', isAuthenticated, (req, res) => {
    res.sendFile(getAbsolutePath('public/index.html'))
})

app.get('/view/:id', isAuthenticated, (req, res) => {
    res.sendFile(getAbsolutePath('public/index.html'))
})

app.get('/snippets', isAuthenticated, async(req, res) => {
    const snippets = await sql`SELECT id, title, shared, created, modified FROM snippets ORDER BY modified DESC`
    res.send(snippets)
})

app.post('/snippets', isAuthenticated, async(req, res) => {
    const [ snippet ] = await sql`INSERT INTO snippets(title) VALUES(${req.body.snippet.title}) RETURNING id, title, created, modified`
    const files = req.body.snippet.files.map(file => {
        file.snippet_id = snippet.id
        return file
    })
    await sql`INSERT INTO snippet_files ${ sql(files, 'snippet_id', 'filename', 'language', 'code') }`
    res.send(snippet)
})

function snippetRevision(title, files) {
    // Publication and link changes do not change the editor's saved content.
    const hash = createHash('sha256').update(JSON.stringify(title))
    for (const file of [...files].sort((a, b) => a.id - b.id)) {
        hash.update(JSON.stringify([file.id, file.filename, file.language, file.code]))
    }
    return hash.digest('base64url')
}

app.get('/snippets/:id', isAuthenticated, async(req, res) => {
    const snippetId = req.params.id
    const [ snippet ] = await sql`SELECT id, title, shared FROM snippets WHERE id = ${snippetId}`
    if(snippet) {
        res.setHeader('Cache-Control', 'private, no-store')
        snippet.files = await sql`SELECT id, filename, language, code, share_token FROM snippet_files WHERE snippet_id = ${snippetId} ORDER BY filename`
        snippet.revision = snippetRevision(snippet.title, snippet.files)
        snippet.files.forEach(file => {
            if(file.language === 'binary') {
                file.url = `/uploads/${encodeURIComponent(file.code)}`
            }
        })
        res.send(snippet)
    } else {
        res.status(400).send('Record not found')
    }
})

// express-clone does not forward rejected route promises to an error handler.
function handleRequest(handler) {
    return async (req, res) => {
        try {
            await handler(req, res)
        } catch (error) {
            if (res.headersSent) return res.destroy()
            if (error.statusCode === 409) return res.status(409).send(error.message)
            if (error.code?.startsWith('23')) return res.status(400).send('Invalid file data')
            console.error(error.message)
            res.status(500).send('Could not complete the request')
        }
    }
}

function originalFileForSave(file, remaining) {
    // New editors include an ID, or null for a new file.
    if (file.id === null) return
    if ('id' in file) {
        const original = remaining.get(file.id)
        if (!original) throw Object.assign(new Error('This file changed. Copy your edits before reloading.'), { statusCode: 409 })
        return original
    }
    const candidates = [...remaining.values()].filter(row => row.filename === file.filename)
    if (file.language === 'binary') {
        // An older editor still sends the immutable storage name of each upload.
        return candidates.find(row => row.language === 'binary' && row.code === file.code)
    }
    const editable = candidates.filter(row => row.language !== 'binary')
    if (editable.length <= 1) return editable[0]
    const unchanged = editable.find(row => row.language === file.language && row.code === file.code)
    if (unchanged) return unchanged
    throw Object.assign(new Error('Reload the snippet before editing files with the same name.'), { statusCode: 409 })
}

app.put('/snippets/:id', isAuthenticated, handleRequest(async(req, res) => {
    const snippetId = req.params.id
    const { snippet: { title, files }, baseRevision } = req.body
    const { saved, discardedFiles } = await sql.begin(async tx => {
        const [snippet] = await tx`SELECT title FROM snippets WHERE id = ${snippetId} FOR UPDATE`
        const originals = await tx`SELECT id, snippet_id, filename, language, code FROM snippet_files WHERE snippet_id = ${snippetId} FOR UPDATE`
        if (!snippet || (baseRevision !== undefined && baseRevision !== snippetRevision(snippet.title, originals))) {
            throw Object.assign(new Error('The saved snippet changed. Copy your edits before reloading.'), { statusCode: 409 })
        }
        await tx`UPDATE snippets SET title=${title}, modified=CURRENT_TIMESTAMP WHERE id = ${snippetId}`
        const remaining = new Map(originals.map(file => [file.id, file]))
        const history = await tx`SELECT DISTINCT ON (filename) filename, code, language FROM snippet_file_versions WHERE snippet_id = ${snippetId} ORDER BY filename, created DESC, id DESC`
        const byFilename = new Map(history.map(file => [file.filename, file]))
        const oldVersions = []
        const newVersions = []
        const savedFiles = []
        for (const file of files) {
            const original = originalFileForSave(file, remaining)
            const values = { snippet_id: snippetId, filename: file.filename, language: file.language, code: file.code }
            if (original) {
                remaining.delete(original.id)
                const contentChanged = original.code !== file.code || original.language !== file.language
                if (contentChanged) oldVersions.push(original)
                if (contentChanged || original.filename !== file.filename) {
                    await tx`UPDATE snippet_files SET ${tx(values, 'filename', 'language', 'code')} WHERE id = ${original.id}`
                }
                savedFiles.push({ ...values, id: original.id })
            } else {
                const [inserted] = await tx`INSERT INTO snippet_files ${tx(values)} RETURNING id`
                savedFiles.push({ ...values, id: inserted.id })
            }
            const latest = byFilename.get(file.filename)
            if (file.language !== 'binary' && (!latest || latest.code !== file.code || latest.language !== file.language)) {
                newVersions.push(values)
            }
        }
        if (remaining.size) await tx`DELETE FROM snippet_files WHERE id IN ${tx([...remaining.keys()])}`
        for (const versions of [oldVersions, newVersions]) {
            if (versions.length) await tx`INSERT INTO snippet_file_versions ${tx(versions, 'snippet_id', 'filename', 'language', 'code')}`
        }
        return {
            saved: { fileIds: savedFiles.map(file => file.id), revision: snippetRevision(title, savedFiles) },
            discardedFiles: [...remaining.values(), ...oldVersions]
        }
    })
    await removeUnusedUploads(discardedFiles)
    if (baseRevision === undefined) return res.send('Success')
    res.setHeader('Content-Type', 'application/json')
    res.send(saved)
}))

app.put('/snippets/:id/sharing', requireOwner, handleRequest(async (req, res) => {
    const { shared } = req.body
    if (typeof shared !== 'boolean') return res.status(400).send('Expected a public listing setting')
    const [snippet] = await sql`UPDATE snippets SET shared = ${shared} WHERE id = ${req.params.id} RETURNING shared`
    if (!snippet) return res.status(404).send('Snippet not found')
    res.setHeader('Content-Type', 'application/json')
    res.send(snippet)
}))

app.put('/snippets/:id/toggle-sharing', isAuthenticated, async(req, res) => {
    const snippetId = req.params.id
    const [ snippet ] = await sql`SELECT shared FROM snippets WHERE id = ${snippetId}`
    if(snippet) {
        await sql `UPDATE snippets SET shared=${!snippet.shared} WHERE id = ${snippetId}`
    }
    res.send('Success')
})

async function removeUnusedUploads(files) {
    const names = new Set()
    for (const file of files) {
        if (file.language === 'binary' && file.code && path.basename(file.code) === file.code) names.add(file.code)
    }
    if (!names.size) return
    // Older same-named uploads may still share these bytes.
    const referenced = await sql`SELECT DISTINCT code FROM snippet_files WHERE language = 'binary' AND code IN ${sql([...names])}`
    for (const { code } of referenced) names.delete(code)
    for (const name of names) {
        try {
            await fs.promises.unlink(path.join(uploadsRoot, name))
        } catch (error) {
            if (error.code !== 'ENOENT') console.error(error.message)
        }
    }
}

app.delete('/snippets/:id/(.*)', isAuthenticated, handleRequest(async(req, res) => {
    const snippetId = req.params.id
    const filename = req.params[0]
    const fileId = req.query.fileId
    const deleted = await sql.begin(async tx => {
        await tx`SELECT id FROM snippets WHERE id = ${snippetId} FOR UPDATE`
        const files = await tx`
            DELETE FROM snippet_files WHERE snippet_id = ${snippetId} AND filename = ${filename}
            AND id::text = COALESCE(${fileId ?? null}::text, id::text)
            RETURNING language, code
        `
        if (files.length) await tx`UPDATE snippets SET modified = clock_timestamp() WHERE id = ${snippetId}`
        return files
    })
    await removeUnusedUploads(deleted)
    res.send('Success')
}))

app.delete('/snippets/:id', isAuthenticated, handleRequest(async(req, res) => {
    const snippetId = req.params.id
    const deleted = await sql.begin(async tx => {
        await tx`SELECT id FROM snippets WHERE id = ${snippetId} FOR UPDATE`
        await tx`DELETE FROM snippet_file_versions WHERE snippet_id = ${snippetId}`
        const files = await tx`DELETE FROM snippet_files WHERE snippet_id = ${snippetId} RETURNING language, code`
        await tx`DELETE FROM snippets WHERE id = ${snippetId}`
        return files
    })
    await removeUnusedUploads(deleted)
    res.send('Success')
}))

app.get('/snippets/:id/file-history/files', isAuthenticated, async(req, res) => {
    const snippetId = req.params.id

    const files = await sql `
        SELECT snippet_file_versions.filename, (CASE WHEN snippet_files.id IS NOT NULL THEN 'PRESENT' ELSE 'DELETED' END) as status FROM snippet_file_versions
        LEFT JOIN snippet_files ON snippet_files.snippet_id = snippet_file_versions.snippet_id
        AND snippet_files.filename = snippet_file_versions.filename
        WHERE snippet_file_versions.snippet_id = ${snippetId}
        GROUP BY snippet_file_versions.filename, snippet_files.id
        ORDER BY snippet_file_versions.filename
    `

    // If a file has only had one save, it will be absent from above array,
    // as there will be no snippet_file_versions record present for it
    // So we need to add the missing current files to it
    const currentFiles = await sql `SELECT filename, 'PRESENT' as status FROM snippet_files WHERE snippet_id = ${snippetId}`

    const allFiles = removeDuplicatesByProperty([ ...files, ...currentFiles ], 'filename')

    res.send(allFiles.sort((a, b) => a.filename.localeCompare(b.filename)))
})

app.get('/snippets/:id/file-history/files/(.*)', isAuthenticated, async(req, res) => {
    const snippetId = req.params.id
    const filename = req.params[0]

    const fileHistory = await sql `
        SELECT language, code, created
        FROM snippet_file_versions
        WHERE snippet_id = ${snippetId}
        AND filename = ${filename}
        ORDER BY created DESC, id DESC
    `

    const [ lastSaved ] = await sql`
        SELECT language, code, (select modified from snippets WHERE id = ${snippetId}) as created
        FROM snippet_files WHERE snippet_id = ${snippetId} AND filename = ${filename}
    `

    if(lastSaved) {
        lastSaved.type = 'Last Saved'
        fileHistory.unshift(lastSaved)
    }

    res.send(fileHistory)
})

function escapeHtml(text) {
    return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

const publicPageMeta = '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'

app.get('/snippet', async(req, res) => {
    try {
        const snippets = await sql`SELECT id, title, created, modified FROM snippets WHERE shared = true ORDER BY modified DESC`
        if(snippets.length > 0) {
            res.send(`
                <head>
                    ${publicPageMeta}
                    <title>Snippets</title>
                    <style>
                    body {
                        font-size: 18px;
                        margin: 1rem;
                    }
                    .list-item {
                        margin-bottom: 0.75rem;
                    }
                    .list-item a {
                        text-decoration: none;
                    }
                    .list-item a:hover {
                        text-decoration: underline;
                    }
                    .list-item > .list-item-timestamps {
                        font-size: 0.8rem;
                        color: #6f6f6f;
                        margin-top: 0.1rem;
                    }
                    </style>
                </head>
            ` + snippets.map(snippet => {
                    return `
                        <div class="list-item">
                            <a href="/snippet/${snippet.id}">${escapeHtml(snippet.title)}</a>
                            <div class="list-item-timestamps">
                                created: <time>${dayjs(snippet.created).format('DD-MMM-YY hh:mm A')}</time> |
                                updated: <time>${dayjs(snippet.modified).format('DD-MMM-YY hh:mm A')}</time>
                            </div>
                        </div>
                    `
                }).join('')
            )
        } else {
            res.send(`${publicPageMeta}<title>Snippets</title><p>No public snippets yet.</p>`)
        }
    } catch(e) {
        if(e.constructor.name === 'PostgresError') {
            res.status(400).send('Record not found')
        }
    }
})

app.get('/snippet/:id', async(req, res) => {
    const snippetId = req.params.id
    try {
        const [ snippet ] = await sql`SELECT id, title, shared FROM snippets WHERE id = ${snippetId} AND shared = true`
        if(snippet) {
            const files = await sql`
                SELECT id, filename
                FROM snippet_files WHERE snippet_id = ${snippetId} ORDER BY filename, id
            `
            res.send(
                `<head>${publicPageMeta}<title>${escapeHtml(snippet.title)}</title></head>` +
                files.map(file => {
                    const filenamePath = file.filename.split('/').map(encodeURIComponent).join('/')
                    return `<div><a href="/snippet/${snippet.id}/${filenamePath}?fileId=${file.id}">${escapeHtml(file.filename)}</a></div>`
                }).join('')
            )
        } else {
            res.status(400).send('Record not found')
        }
    } catch(e) {
        if(e.constructor.name === 'PostgresError') {
            res.status(400).send('Record not found')
        }
    }
})

function renderMarkdown(title, markdown) {
    const renderedMarkdown = marked.parse(markdown)

    return `
        ${publicPageMeta}
        <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/github-markdown-css/5.1.0/github-markdown.min.css" integrity="sha512-KUoB3bZ1XRBYj1QcH4BHCQjurAZnCO3WdrswyLDtp7BMwCw7dPZngSLqILf68SGgvnWHTD5pPaYrXi6wiRJ65g==" crossorigin="anonymous" referrerpolicy="no-referrer" />
        <link
            rel="stylesheet"
            href="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.7.0/styles/github.min.css"
            media="screen and (prefers-color-scheme: light)"
        >
        <link
            rel="stylesheet"
            href="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.7.0/styles/github-dark.min.css"
            media="screen and (prefers-color-scheme: dark)"
        >
        <style>
            @media (prefers-color-scheme: dark) {
                body { background: #0d1117; }
            }
            .markdown-body {
                box-sizing: border-box;
                min-width: 200px;
                max-width: 980px;
                margin: 0 auto;
                padding: 45px;
            }

            @media (max-width: 767px) {
                .markdown-body {
                    padding: 15px;
                }
            }
        </style>
        <title>${escapeHtml(title)}</title>
        <article class="markdown-body">
            ${renderedMarkdown}
        </article>
    `
}

async function sendFileContent(req, res, file) {
    if(file.language === 'binary') {
        // Binary file stored on disk using the value in 'code'
        if(!file.code || path.basename(file.code) !== file.code) return res.status(404).send('Binary file missing')
        const diskPath = path.join(uploadsRoot, file.code)
        if(!fs.existsSync(diskPath)) { res.status(404).send('Binary file missing'); return }
        // Best-effort content type based on extension (limited common types to avoid extra deps)
        const ext = file.code.toLowerCase().split('.').pop() || ''
        const mimeMap = {
            png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
            pdf: 'application/pdf', zip: 'application/zip'
        }
        const type = mimeMap[ext] || 'application/octet-stream'
        res.setHeader('Content-Type', type)
        // Serve with display filename while reading actual disk file
        res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.filename).replaceAll("'", '%27')}`)
        fs.createReadStream(diskPath).on('error', () => res.destroy()).pipe(res)
        return
    }

    if(file.language === 'javascript') {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
        res.setHeader('Access-Control-Allow-Origin', '*') // allow CORS
    } else if(file.language === 'html' || (file.language === 'markdown' && req.query.raw === undefined)) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
    } else if(file.language === 'css') {
        res.setHeader('Content-Type', 'text/css; charset=utf-8')
    } else {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    }
    const code = file.code ?? ''
    if(req.query.minify !== undefined) {
        try {
            res.send((await minify(code)).code)
        } catch {
            res.status(400).send('Unable to minify this file')
        }
    } else {
        if(file.language === 'markdown' && req.query.raw === undefined) {
            res.send(renderMarkdown(file.filename, code))
        } else {
            res.send(code)
        }
    }
}

function privateResponse(req, res, next) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Robots-Tag', 'noindex, nofollow')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    next()
}

function requireOwner(req, res, next) {
    if (!req.session.authenticated) {
        res.status(401)
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
    }
    isAuthenticated(req, res, next)
}

const fileRoute = '/files/:id(\\d{1,10})'
app.get(fileRoute + '/share-link', privateResponse, requireOwner, handleRequest(async (req, res) => {
    const [file] = await sql`SELECT share_token FROM snippet_files WHERE id = ${req.params.id}::bigint`
    if (!file) return res.status(404).send('File not found')
    res.setHeader('Content-Type', 'application/json')
    res.send(file)
}))

app.put(fileRoute + '/share-link', privateResponse, requireOwner, handleRequest(async (req, res) => {
    const token = randomBytes(32).toString('base64url')
    const [file] = await sql`
        UPDATE snippet_files SET share_token = COALESCE(share_token, ${token})
        WHERE id = ${req.params.id}::bigint RETURNING share_token
    `
    if (!file) return res.status(404).send('File not found')
    res.setHeader('Content-Type', 'application/json')
    res.send(file)
}))

app.delete(fileRoute + '/share-link', privateResponse, requireOwner, handleRequest(async (req, res) => {
    const { share_token: token } = req.body
    if (typeof token !== 'string' || !token) return res.status(400).send('Specify the link to revoke')
    const result = await sql`
        UPDATE snippet_files SET share_token = NULL WHERE id = ${req.params.id}::bigint
        AND (share_token = ${token} OR share_token IS NULL)
    `
    if (!result.count) return res.status(409).send('The link changed or the file was deleted.')
    res.status(204).end()
}))

app.get('/s/:token([A-Za-z0-9_-]{43})', privateResponse, handleRequest(async (req, res) => {
    const [file] = await sql`SELECT filename, language, code FROM snippet_files WHERE share_token = ${req.params.token}`
    if (!file) return res.status(404).send('File not found')
    await sendPrivateFile(req, res, file)
}))

async function sendPrivateFile(req, res, file, sandbox = 'sandbox') {
    if (['markdown', 'html'].includes(file.language) || (file.language === 'binary' && /\.svg$/i.test(file.code))) {
        res.setHeader('Content-Security-Policy', sandbox)
    }
    await sendFileContent(req, res, file)
}

async function findSnippetFile(snippetId, filename, fileId) {
    const [file] = await sql`
        SELECT filename, language, code FROM snippet_files
        WHERE snippet_id = ${snippetId}::bigint AND filename = ${filename}
        AND id::text = COALESCE(${fileId ?? null}::text, id::text)
        ORDER BY id DESC LIMIT 1
    `
    return file
}

app.get('/preview/:id(\\d{1,10})/(.*)', privateResponse, requireOwner, handleRequest(async (req, res) => {
    const file = await findSnippetFile(req.params.id, req.params[0], req.query.fileId)
    if (!file) return res.status(404).send('File not found')
    // Relative images in Markdown need the owner's session on their own requests.
    await sendPrivateFile(req, res, file, 'sandbox allow-same-origin')
}))

app.get('/snippet/:id(\\d{1,10})/(.*)', handleRequest(async(req, res) => {
    const snippetId = req.params.id
    const filename = req.params[0]

    if (!filename) {
        res.status(400).send('File not specified')
        return
    }

    const [snippet] = await sql`SELECT modified FROM snippets WHERE id = ${snippetId}::bigint AND shared = true`
    if (!snippet) return res.status(400).send('Record not found')
    const file = await findSnippetFile(snippetId, filename, req.query.fileId)
    if (!file) return res.status(400).send('File not found')

    const lastModified = new Date(snippet.modified)
    res.setHeader('Last-Modified', lastModified.toUTCString())
    if (new Date(req.get('If-Modified-Since')) > lastModified) return res.status(304).end()
    await sendFileContent(req, res, file)
}))

app.get('/logout', isAuthenticated, (req, res) => {
    // Deleted from the store too, so the cookie stops working anywhere it was copied.
    req.session.destroy(() => {
        res.clearCookie('my_session')
        res.redirect('/')
    })
})
