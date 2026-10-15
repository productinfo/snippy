import fs from 'node:fs'
import { minify } from 'terser'
import { initExpress, getAbsolutePath, isAuthenticated, sql, removeDuplicatesByProperty } from './helpers.js'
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

const app = initExpress()

const uploadsRoot = getAbsolutePath('uploads')
fs.mkdirSync(uploadsRoot, { recursive: true })

const storage = multer.diskStorage({
    destination(_req, _file, cb) {
        cb(null, uploadsRoot)
    },
    filename(req, file, cb) {
        const snippetId = req.params.id
        cb(null, `${snippetId}_${file.originalname}`)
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

app.post('/snippets/:id/binary-files', isAuthenticated, upload.array('binaryFiles', 20), async(req, res) => {
    const snippetId = req.params.id

    const fileRecords = req.files.map(file => ({
        snippet_id: parseInt(snippetId),
        filename: file.originalname,
        language: 'binary',
        code: `${snippetId}_${file.originalname}`
    }))

    if(fileRecords.length > 0) {
        await sql`INSERT INTO snippet_files ${sql(fileRecords, 'snippet_id', 'filename', 'language', 'code')}`
    }

    res.send('Success')
})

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

app.get('/snippets/:id', isAuthenticated, async(req, res) => {
    const snippetId = req.params.id
    const [ snippet ] = await sql`SELECT id, title, shared FROM snippets WHERE id = ${snippetId}`
    if(snippet) {
        snippet.files = await sql`SELECT filename, language, code FROM snippet_files WHERE snippet_id = ${snippetId} ORDER BY filename`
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

app.put('/snippets/:id', isAuthenticated, async(req, res) => {
    const snippetId = req.params.id
    const snippetFilesOriginal = await sql`SELECT snippet_id, filename, language, code FROM snippet_files WHERE snippet_id = ${snippetId}`
    const latestHistoryRows = await sql`SELECT DISTINCT ON (filename) filename, code, language FROM snippet_file_versions WHERE snippet_id = ${snippetId} ORDER BY filename, created DESC`
    const latestHistoryMap = Object.fromEntries(latestHistoryRows.map(r => [r.filename, r]))
    await sql `DELETE FROM snippet_files WHERE snippet_id = ${snippetId}`
    await sql `UPDATE snippets SET title=${req.body.snippet.title}, modified=CURRENT_TIMESTAMP WHERE id = ${snippetId}`
    const fileVersions = []
    const newFileVersions = []
    const files = req.body.snippet.files.map(file => {
        file.snippet_id = snippetId
        const originalFile = snippetFilesOriginal.find(snippetFileOriginal => snippetFileOriginal.filename === file.filename)
        if(originalFile && (originalFile.code !== file.code || originalFile.language !== file.language)) {
            fileVersions.push(originalFile)
        }
        if(file.language !== 'binary') {
            const latestHistory = latestHistoryMap[file.filename]
            if(!latestHistory || latestHistory.code !== file.code || latestHistory.language !== file.language) {
                newFileVersions.push({ snippet_id: snippetId, filename: file.filename, language: file.language, code: file.code })
            }
        }
        return file
    })
    await sql`INSERT INTO snippet_files ${ sql(files, 'snippet_id', 'filename', 'language', 'code') }`
    if(fileVersions.length > 0) {
        await sql`INSERT INTO snippet_file_versions ${ sql(fileVersions, 'snippet_id', 'filename', 'language', 'code') }`
    }
    if(newFileVersions.length > 0) {
        await sql`INSERT INTO snippet_file_versions ${ sql(newFileVersions, 'snippet_id', 'filename', 'language', 'code') }`
    }
    res.send('Success')
})

app.put('/snippets/:id/toggle-sharing', isAuthenticated, async(req, res) => {
    const snippetId = req.params.id
    const [ snippet ] = await sql`SELECT shared FROM snippets WHERE id = ${snippetId}`
    if(snippet) {
        await sql `UPDATE snippets SET shared=${!snippet.shared} WHERE id = ${snippetId}`
    }
    res.send('Success')
})

app.delete('/snippets/:id/(.*)', isAuthenticated, async(req, res) => {
    const snippetId = req.params.id
    const filename = req.params[0]
    const [ file ] = await sql`SELECT language, code FROM snippet_files WHERE snippet_id = ${snippetId} AND filename = ${filename}`
    await sql`DELETE FROM snippet_files WHERE snippet_id = ${snippetId} AND filename = ${filename}`
    if(file && file.language === 'binary') {
        // Physical file referenced by 'code'
        const filePath = path.join(uploadsRoot, file.code)
        if(fs.existsSync(filePath)) {
            try { fs.unlinkSync(filePath) } catch {}
        }
    }
    res.send('Success')
})

app.delete('/snippets/:id', isAuthenticated, async(req, res) => {
    const snippetId = req.params.id
    await sql `DELETE FROM snippet_file_versions WHERE snippet_id = ${snippetId}`
    await sql `DELETE FROM snippet_files WHERE snippet_id = ${snippetId}`
    await sql `DELETE FROM snippets WHERE id = ${snippetId}`
    const snippetDir = path.join(uploadsRoot, snippetId.toString())
    try { fs.rmSync(snippetDir, { recursive: true, force: true }) } catch {}
    res.send('Success')
})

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
        ORDER BY created DESC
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

app.get('/snippet', async(req, res) => {
    try {
        const snippets = await sql`SELECT id, title, created, modified FROM snippets WHERE shared = true ORDER BY modified DESC`
        if(snippets.length > 0) {
            res.send(`
                <head>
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
                            <a href="${req.originalUrl}/${snippet.id}">${snippet.title}</a>
                            <div class="list-item-timestamps">
                                created: <time>${dayjs(snippet.created).format('DD-MMM-YY hh:mm A')}</time> |
                                updated: <time>${dayjs(snippet.modified).format('DD-MMM-YY hh:mm A')}</time>
                            </div>
                        </div>
                    `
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

app.get('/snippet/:id', async(req, res) => {
    const snippetId = req.params.id
    try {
        const [ snippet ] = await sql`SELECT id, title, shared FROM snippets WHERE id = ${snippetId} AND shared = true`
        if(snippet) {
            const files = await sql`SELECT filename FROM snippet_files WHERE snippet_id = ${snippetId} ORDER BY filename`
            res.send(
                `<head><title>${snippet.title}</title></head>` +
                files.map(file => {
                    return `<div><a href="${req.originalUrl}/${file.filename}">${file.filename}</a></div>`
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
        <title>${title}</title>
        <article class="markdown-body">
            ${renderedMarkdown}
        </article>
    `
}

app.get('/snippet/:id/(.*)', async(req, res) => {
    const snippetId = req.params.id
    const filename = req.params[0]

    if (!filename) {
        res.status(400).send('File not specified')
        return
    }

    const [ snippet ] = await sql`SELECT id, title, modified FROM snippets WHERE id = ${snippetId} AND shared = true`
    if(snippet) {
        // added because I wanted aria2c to download the file only if it has changed {
        const lastModified = new Date(snippet.modified)
        const ifModifiedSince = req.get('If-Modified-Since')
        if(ifModifiedSince) {
            const ifModifiedSinceParsed = new Date(ifModifiedSince)
            if(ifModifiedSinceParsed > lastModified) {
                res.status(304).end()
                return
            }
        }
        res.setHeader('Last-Modified', lastModified.toUTCString())
        // }

        const [ file ] = await sql`SELECT filename, language, code FROM snippet_files WHERE snippet_id = ${snippetId} AND filename = ${filename}`
        if(file) {
            if(file.language === 'binary') {
                // Binary file stored on disk using the value in 'code'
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
                res.setHeader('Content-Disposition', `inline; filename="${file.filename}"`)
                fs.createReadStream(diskPath).pipe(res)
                return
            }

            if(file.language === 'javascript') {
                res.setHeader('Content-Type', 'application/javascript')
                res.setHeader('Access-Control-Allow-Origin', '*') // allow CORS
            } else if(file.language === 'html' || (file.language === 'markdown' && req.query.raw === undefined)) {
                res.setHeader('Content-Type', 'text/html')
            } else if(file.language === 'css') {
                res.setHeader('Content-Type', 'text/css')
            } else {
                res.setHeader('Content-Type', 'text/plain')
            }
            if(req.query.minify !== undefined) {
                const minifiedCode = (await minify(file.code)).code
                res.send(minifiedCode)
            } else {
                if(file.language === 'markdown' && req.query.raw === undefined) {
                    res.send(renderMarkdown(file.filename, file.code))
                } else {
                    res.send(file.code)
                }
            }
        } else {
            res.status(400).send('File not found')
        }
    } else {
        res.status(400).send('Record not found')
    }
})

app.get('/logout', isAuthenticated, (req, res) => {
    // Deleted from the store too, so the cookie stops working anywhere it was copied.
    req.session.destroy(() => {
        res.clearCookie('my_session')
        res.redirect('/')
    })
})
