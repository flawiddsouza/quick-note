import { createServer as createHttpServer } from 'http'
import express from 'express'
import cors from 'cors'
import routes from './routes.js'
import { attachmentRoutes } from './attachments.js'
import { validateToken } from './db.js'
import { handleUpgrade } from './sync.js'

// the HTTP API and the websocket on one server; app.js listens with it, the tests take one of their own
// `getStorage` replaces the B2 storage, for tests
export function createServer({ getStorage } = {}) {
    const app = express()

    // a first pull after login or an import can carry a whole library in one request
    app.use(express.json({ limit: '100mb' }))
    app.use(cors())
    app.use('/', routes)
    app.use('/', attachmentRoutes({ getStorage }))

    const server = createHttpServer(app)
    // a part on a slow phone can take longer than Node's default of five minutes per request.
    // Fifteen minutes is how long the web client gives one part, and still ends a request that
    // trickles forever. Part uploads also end after a minute without bytes (attachments.js).
    server.requestTimeout = 15 * 60 * 1000

    server.on('upgrade', (req, socket, head) => {
        const { pathname, searchParams } = new URL(req.url, 'http://localhost')

        if(pathname !== '/') {
            socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
            socket.destroy()
            return
        }

        let userId

        try {
            userId = validateToken(searchParams.get('token')).userId
        } catch(e) {
            if(e.name === 'TokenExpiredError') {
                console.error('WebSocket: Given token has expired')
            } else {
                console.error(`WebSocket: ${e.message}`)
            }
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
            socket.destroy()
            return
        }

        handleUpgrade(userId, req, socket, head)
    })

    return server
}
