// Runs before every browser test file. Read the way src/store.js reads them, so a test fails here
// before the app could reach a real server.
import { UNREACHABLE } from './unreachable'

const seen = {
    QUICK_NOTE_API_URL: import.meta.env.QUICK_NOTE_API_URL,
    QUICK_NOTE_WEBSOCKET_URL: import.meta.env.QUICK_NOTE_WEBSOCKET_URL
}
for(const [name, value] of Object.entries(UNREACHABLE)) {
    if(seen[name] !== value) {
        throw new Error(`Browser tests see ${name}=${seen[name]}, not ${value}. They must never reach a real server.`)
    }
}
