import { spawn } from 'node:child_process'
import { once } from 'node:events'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

export async function unusedPort() {
    const listener = net.createServer().listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const port = listener.address().port
    await new Promise(resolve => listener.close(resolve))
    return port
}

export async function startServer(cwd, database, env = {}) {
    const port = await unusedPort()
    const app = fileURLToPath(new URL('../app.js', import.meta.url))
    const child = spawn(process.execPath, [app], {
        cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PGDATABASE: database, PORT: String(port), ...env }
    })
    const ready = new Promise((resolve, reject) => {
        let stdout = '', stderr = ''
        child.stdout.on('data', data => {
            stdout += data
            if (stdout.includes(`Listening at http://localhost:${port}`)) resolve()
        })
        child.stderr.on('data', data => { stderr += data })
        child.once('error', reject)
        child.once('close', code => reject(new Error(`Server exited with ${code}: ${stderr}`)))
    })
    return {
        ready, origin: `http://127.0.0.1:${port}`,
        async stop() {
            if (child.exitCode !== null || child.signalCode !== null) return
            const stopped = once(child, 'exit')
            child.kill()
            await stopped
        }
    }
}
