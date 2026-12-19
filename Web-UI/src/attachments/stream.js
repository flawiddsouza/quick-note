// The page's side of video playback: the service worker (src/sw.js) forwards each range
// request for /attachment-stream/<id> here, and this answers with decrypted bytes, fetching and
// decrypting only the parts the range covers.
import { DATA_PART_SIZE } from './format'
import { loadDataPart } from './remote'

// One stream per video, shared by every player of it, such as the same line twice in a note
const streams = new Map() // id -> { key, head, problem, parts, uses }
// Parts on their way, by "<id>/<n>", kept past the stream that asked for them, so a player that
// closes and plays again joins the download rather than starting over, also after its range took
// too long. A download that fails, such as one that stalled (IDLE_TIMEOUT in remote.js), drops out.
const downloading = new Map()
let listening = false

// How long a range may wait for its part on a slow connection that still delivers. A stalled one
// fails sooner, after remote.js's IDLE_TIMEOUT. Chrome ends a fetch event its service worker has
// not answered after 5 minutes and stops the worker, and the video then fails with no reason the
// page knows. So the worker gives up after 4.5 minutes (src/sw.js), and the page before it, saying
// the connection is the reason, so the player offers to play again.
export const RANGE_TIMEOUT = 4 * 60000

// Why the last range of the video failed, such as 'offline' or 'missing', or null. A video
// element only says that it failed, so the page asks here what to tell the user.
export const streamProblem = id => streams.get(id)?.problem ?? null

export const streamUrl = id => `/attachment-stream/${id}`

// whether a video can play in this window: playback needs a controlling service worker
export const canStream = () => Boolean(globalThis.navigator?.serviceWorker?.controller)

function parseRange(header, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? 'bytes=0-')
    if(!match || (match[1] === '' && match[2] === '')) {
        return null
    }
    // a suffix range, the last N bytes, starts N bytes before the end
    const start = match[1] === '' ? Math.max(0, size - Number(match[2])) : Number(match[1])
    // every range gets at most the rest of one part, so a request for the whole file, as Safari
    // sends, answers at once. The player asks again for the rest.
    const partEnd = (Math.floor(start / DATA_PART_SIZE) + 1) * DATA_PART_SIZE - 1
    const end = Math.min(match[1] !== '' && match[2] !== '' ? Number(match[2]) : size - 1, size - 1, partEnd)
    return start <= end && start < size ? { start, end } : null
}

// A player asks for pieces of the same few parts over and over as it starts and seeks: Chrome took
// one part nine times in the first two seconds. A video too large for the cache would download it
// each time, so the parts used last stay open in memory while it plays, 2 MiB each. Ranges that
// ask for a part still on its way share that download.
const OPEN_PARTS = 4

function download(stream, id, n) {
    const name = `${id}/${n}`
    let part = downloading.get(name)
    if(!part) {
        part = loadDataPart(stream.key, id, stream.head, n)
        downloading.set(name, part)
        const done = () => downloading.get(name) === part && downloading.delete(name)
        part.then(done, done)
    }
    return part
}

function openPart(stream, id, n) {
    const { parts } = stream
    const part = parts.get(n) ?? download(stream, id, n)
    // the part used last goes to the end, so the first is the one to let go
    parts.delete(n)
    parts.set(n, part)
    if(parts.size > OPEN_PARTS) {
        parts.delete(parts.keys().next().value)
    }
    // a failed one is asked for again next time
    part.catch(() => parts.get(n) === part && parts.delete(n))
    return part
}

export async function answerRange(id, rangeHeader) {
    const stream = streams.get(id)
    if(!stream) {
        return { status: 404, headers: {}, body: null }
    }
    const { size } = stream.head.header
    const range = parseRange(rangeHeader, size)
    if(!range) {
        return { status: 416, headers: { 'Content-Range': `bytes */${size}` }, body: null }
    }
    const body = new Uint8Array(range.end - range.start + 1)
    const fill = async() => {
        let written = 0
        for(let n = Math.floor(range.start / DATA_PART_SIZE) + 1; written < body.length; n++) {
            const plain = await openPart(stream, id, n)
            const partStart = (n - 1) * DATA_PART_SIZE
            const from = Math.max(range.start, partStart) - partStart
            const to = Math.min(range.end + 1, partStart + plain.length) - partStart
            body.set(plain.subarray(from, to), written)
            written += to - from
        }
        return true
    }
    let timer
    const tooSlow = new Promise(resolve => { timer = setTimeout(resolve, RANGE_TIMEOUT, false) })
    try {
        if(!await Promise.race([fill(), tooSlow])) {
            // a connection too slow for one part in RANGE_TIMEOUT. Its download goes on, so playing
            // again joins it rather than starting the part over.
            stream.problem = 'offline'
            return { status: 504, headers: {}, body: null }
        }
    } catch(error) {
        stream.problem = error.problem ?? 'broken'
        throw error
    } finally {
        clearTimeout(timer)
    }
    return {
        status: 206,
        headers: {
            'Content-Type': 'video/mp4',
            'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
            'Content-Length': String(body.length),
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store'
        },
        body
    }
}

function listen() {
    if(listening || !globalThis.navigator?.serviceWorker) {
        return
    }
    listening = true
    navigator.serviceWorker.addEventListener('message', async event => {
        if(event.data?.type !== 'attachment-range') {
            return
        }
        const [port] = event.ports
        let reply
        try {
            reply = await answerRange(event.data.id, event.data.range)
        } catch(error) {
            reply = { status: error.problem === 'missing' ? 404 : 502, headers: {}, body: null }
        }
        port.postMessage(reply, reply.body ? [reply.body.buffer] : [])
    })
}

// Makes the video playable at streamUrl(id) for one player while its note is open. A second
// player of the same video joins the open stream and the parts it is already downloading. Returns
// a function that ends this player's use. The stream ends when its last player's use ends.
export function openStream(id, key, head) {
    listen()
    let stream = streams.get(id)
    if(stream) {
        // a new play is a new try, so an earlier failure says nothing yet
        stream.problem = null
        stream.uses++
    } else {
        stream = { key, head, problem: null, parts: new Map(), uses: 1 }
        streams.set(id, stream)
    }
    let closed = false
    return () => {
        if(closed) {
            return
        }
        closed = true
        if(--stream.uses === 0) {
            streams.delete(id)
        }
    }
}
