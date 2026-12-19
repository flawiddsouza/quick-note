import 'dotenv/config'
import { createServer } from './server.js'
import { shutdown } from './sync.js'
import { logger } from './logger.js'
import { runCleanup } from './attachments.js'

const server = createServer()

server.listen(6943, () => {
    logger.log('HTTP API at http://localhost:6943\nWebSocket Server at ws://localhost:6943\n')
})

// attachment cleanup at start and every 24 hours, see docs/attachments/format.md
const cleanUp = () => runCleanup()
    .then(result => logger.log('attachment cleanup', JSON.stringify(result)))
    .catch(error => logger.log('attachment cleanup failed', error.message))
cleanUp()
setInterval(cleanUp, 24 * 60 * 60 * 1000)

for(const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
        shutdown()
        process.exit(0)
    })
}
