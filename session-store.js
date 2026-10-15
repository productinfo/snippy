import fs from 'fs'
import path from 'path'
import { randomBytes } from 'crypto'
import Database from 'better-sqlite3'
import session from 'express-session'

// A session unused this long is dropped, and its cookie expires with it, so
// closing the browser keeps you signed in.
export const IDLE_TTL = 30 * 24 * 60 * 60 * 1000

// Made once, on the first start, so restarts keep signing with the same one.
function readSecret(dir) {
    const secretPath = path.join(dir, 'secret')
    try {
        fs.writeFileSync(secretPath, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
    } catch (err) {
        if (err.code !== 'EEXIST') throw err
    }
    const secret = fs.readFileSync(secretPath, 'utf8').trim()
    // An empty or cut-short file would sign every cookie with a guessable key.
    if (secret.length < 32) throw new Error(`${secretPath} is too short. Delete it and restart to make a new one.`)
    return secret
}

/**
 * The login session middleware. Sessions are kept in SQLite under `dir`, so
 * signing in survives a restart or deploy, beside the secret that signs their
 * cookies.
 */
export function createSession(dir) {
    fs.mkdirSync(dir, { recursive: true })
    const secret = readSecret(dir)
    const db = new Database(path.join(dir, 'sessions.db'))
    db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
            sid TEXT PRIMARY KEY,
            data TEXT NOT NULL,
            expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
    `)
    const getRow = db.prepare('SELECT data FROM sessions WHERE sid = ? AND expires_at > ?')
    const upsert = db.prepare(`
        INSERT INTO sessions(sid, data, expires_at) VALUES(?, ?, ?)
        ON CONFLICT(sid) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at
    `)
    const extend = db.prepare('UPDATE sessions SET expires_at = ? WHERE sid = ?')
    const remove = db.prepare('DELETE FROM sessions WHERE sid = ?')
    const prune = db.prepare('DELETE FROM sessions WHERE expires_at <= ?')

    const expiresAt = (sess) => {
        const idle = Date.now() + IDLE_TTL
        const cookie = sess.cookie?.expires ? new Date(sess.cookie.expires).getTime() : Infinity
        return Math.min(idle, cookie)
    }

    const call = (cb, fn) => {
        let result
        try {
            result = fn()
        } catch (err) {
            return cb?.(err)
        }
        cb?.(null, result)
    }

    class SqliteStore extends session.Store {
        get(sid, cb) {
            call(cb, () => {
                const row = getRow.get(sid, Date.now())
                return row ? JSON.parse(row.data) : null
            })
        }

        set(sid, sess, cb) {
            call(cb, () => {
                prune.run(Date.now())
                upsert.run(sid, JSON.stringify(sess), expiresAt(sess))
            })
        }

        touch(sid, sess, cb) {
            call(cb, () => { extend.run(expiresAt(sess), sid) })
        }

        destroy(sid, cb) {
            call(cb, () => { remove.run(sid) })
        }
    }

    const middleware = session({
        key: 'my_session',
        secret,
        store: new SqliteStore(),
        resave: false,
        // Each visit pushes the cookie's expiry forward with the session's.
        rolling: true,
        cookie: { maxAge: IDLE_TTL },
        // Only a sign-in or a form that needs one makes a session, so health
        // checks and signed-out visits add no rows.
        saveUninitialized: false
    })

    return { middleware, db }
}
