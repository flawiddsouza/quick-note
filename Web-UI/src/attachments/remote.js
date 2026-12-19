// Talking to the server about attachments: the upload queue and downloads. Text sync never
// waits on any of it. docs/attachments/format.md has the routes, design.md the answers.
import * as local from './local'
import { openPart0, openDataPart, FormatError, PART_MAX, PART0_MIN, DATA_PART_MIN, LAYOUT_IMAGE, LAYOUT_VIDEO } from './format'

const HOUR = 3600000
const BACKOFF_START = 60000

// { apiUrl, token, account, encrypted, enabled } while signed in, else null
let session = null
// Why there is no session: 'signedOut', 'signingIn' while a sign in is on its way, such as at
// start or after the server refused the token, or 'offline' when the last one could not reach
// the server.
let noSession = 'signedOut'
let onUnauthorized = () => {}

const sessionListeners = new Set()
export function onSession(listener) {
    sessionListeners.add(listener)
    return () => sessionListeners.delete(listener)
}

// why there is no session, or null while there is one
export const whyNoSession = () => session ? null : noSession

// `why` says why there is no session when `newSession` is null
export function setSession(newSession, { unauthorized, why = 'signedOut' } = {}) {
    if(!newSession) {
        noSession = why
    }
    session = newSession
    if(unauthorized) {
        onUnauthorized = unauthorized
    }
    if(session) {
        kick()
    }
    // shown attachments retry, such as ones that said "Log in to load"
    sessionListeners.forEach(listener => listener())
}

class Stale extends Error {}
class HttpError extends Error {
    constructor(status, body) {
        super(`HTTP ${status}`)
        this.status = status
        this.body = body
    }
}
class Offline extends Error {}

// A part download gives up once nothing arrives for this long, however long the whole part takes.
// A 2 MiB part on a slow but steady connection takes minutes and still arrives, and a line or
// video on a connection that stopped answering says "Connect to load" within half a minute.
export const IDLE_TIMEOUT = 30000

// Aborts its signal and fails `race` as Offline once `ms` pass without a `restart`, which the
// caller does each time bytes arrive.
function stallWatch(ms) {
    const controller = new AbortController()
    let timer
    let fail
    const stalled = new Promise((_, reject) => { fail = reject })
    stalled.catch(() => {})
    const restart = () => {
        clearTimeout(timer)
        timer = setTimeout(() => {
            controller.abort()
            fail(new Offline())
        }, ms)
    }
    restart()
    return {
        signal: controller.signal,
        race: promise => Promise.race([promise, stalled]),
        restart,
        stop: () => clearTimeout(timer)
    }
}

async function readBytes(response, watch) {
    if(!watch || !response.body) {
        return new Uint8Array(await response.arrayBuffer())
    }
    const reader = response.body.getReader()
    const chunks = []
    try {
        for(;;) {
            const { done, value } = await watch.race(reader.read())
            if(done) {
                break
            }
            chunks.push(value)
            watch.restart()
        }
    } catch(error) {
        reader.cancel().catch(() => {})
        throw error
    }
    const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
    let offset = 0
    for(const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.length
    }
    return bytes
}

async function call(current, method, path, body) {
    // every GET here is a part download
    const watch = method === 'GET' ? stallWatch(IDLE_TIMEOUT) : null
    try {
        return await callWatched(current, method, path, body, watch)
    } finally {
        watch?.stop()
    }
}

async function callWatched(current, method, path, body, watch) {
    let response
    try {
        const request = fetch(`${current.apiUrl}${path}`, {
            method,
            // a hung request would hold the upload lock forever. Sending a part on a slow phone can
            // take minutes, so a PUT gets longer. A part download waits only while nothing arrives.
            signal: watch?.signal ?? AbortSignal.timeout(method === 'PUT' ? 15 * 60000 : 60000),
            headers: {
                Authorization: `Bearer ${current.token}`,
                ...(body === undefined ? {} : { 'Content-Type': body instanceof Uint8Array ? 'application/octet-stream' : 'application/json' })
            },
            body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body)
        })
        response = await (watch ? watch.race(request) : request)
    } catch {
        throw new Offline()
    }
    watch?.restart()
    // an answer that arrives after logging out or switching accounts is ignored
    if(session !== current) {
        throw new Stale()
    }
    if(response.status === 401) {
        onUnauthorized()
    }
    const type = response.headers.get('content-type') ?? ''
    let data
    try {
        const reading = type.includes('octet-stream') ? readBytes(response, watch)
            : type.includes('json') ? response.json()
            : response.text()
        data = await (watch ? watch.race(reading) : reading)
    } catch {
        // the connection dropped, stalled or timed out while the body arrived
        throw new Offline()
    }
    if(!response.ok) {
        throw new HttpError(response.status, data)
    }
    return { status: response.status, data }
}

// ---------- the upload queue

let running = false
let again = false
let backoffUntil = 0
let backoffDelay = BACKOFF_START
let backoffTimer = null
const received = new Map() // id -> Set of part numbers the server has, from the last start
const skipped = new Set() // ids to leave until the next sync, such as one another upload holds
const notFound = new Set() // ids whose last part or complete got a 404, until one goes through

// After every sync: the queue runs, and shown attachments that could not load try again, since
// the server answered, and another device may have uploaded what was not on it yet.
const syncedListeners = new Set()
export function onSynced(listener) {
    syncedListeners.add(listener)
    return () => syncedListeners.delete(listener)
}
export function synced() {
    kick()
    syncedListeners.forEach(listener => listener())
}

// Runs the queue: on attach and after every sync, which also ends a backoff early.
export function kick() {
    backoffUntil = 0
    skipped.clear()
    clearTimeout(backoffTimer)
    if(running) {
        again = true
        return
    }
    running = true
    const task = async() => {
        setUploading(true)
        try {
            await drain()
        } catch(error) {
            console.error('Attachment upload failed', error)
        } finally {
            setUploading(false)
        }
    }
    // waits behind another tab's run rather than skipping, since that run may already have read
    // the queue before this tab's attachment joined it
    navigator.locks.request('quick-note-attachments', task).finally(() => {
        running = false
        if(again) {
            again = false
            kick()
        }
    })
}

// whether this tab is sending parts, so an update waits for it
let uploading = false
const uploadingListeners = new Set()
export const uploadingNow = () => uploading
export function onUploadingChange(listener) {
    uploadingListeners.add(listener)
    return () => uploadingListeners.delete(listener)
}
function setUploading(value) {
    uploading = value
    uploadingListeners.forEach(listener => listener(value))
}

const due = entry => !skipped.has(entry.id) && Date.now() >= (entry.holdUntil ?? 0)
const holdAnHour = () => ({ triedAt: Date.now(), holdUntil: Date.now() + HOUR })

function backOff() {
    backoffUntil = Date.now() + backoffDelay
    backoffTimer = setTimeout(kick, backoffDelay)
    backoffDelay = Math.min(backoffDelay * 2, HOUR)
}

// the device's own check of its parts, without the key: sizes and the layout byte
async function ownPartsPass(entry) {
    const part0 = await local.getPart(entry.id, 0)
    if(!part0 || part0.length < PART0_MIN || part0.length > PART_MAX || part0[0] !== (entry.parts === 1 ? LAYOUT_IMAGE : LAYOUT_VIDEO)) {
        return false
    }
    for(let n = 1; n < entry.parts; n++) {
        const part = await local.getPart(entry.id, n)
        if(!part || part.length < DATA_PART_MIN || part.length > PART_MAX || (n < entry.parts - 1 && part.length !== PART_MAX)) {
            return false
        }
    }
    return true
}

async function drain() {
    for(;;) {
        const current = session
        if(!current?.encrypted || !current.enabled || Date.now() < backoffUntil) {
            return
        }
        const entry = (await local.waitingEntries()).find(due)
        if(!entry) {
            return
        }
        try {
            await step(current, entry)
            backoffDelay = BACKOFF_START
        } catch(error) {
            if(error instanceof Stale) {
                return
            }
            // 507 is the server's answer for a full account, not a fault: handled below
            if(error instanceof Offline || error.status === 408 || (error.status >= 500 && error.status !== 507)) {
                backOff()
                return
            }
            if(error.status === 401 || error.status === 403) {
                return // sign in again, or wait until attachments are on again
            }
            if(error.status === 507) {
                const { limit = null, used = null } = error.body ?? {}
                const tooLarge = typeof limit === 'number' && entry.size > limit
                // the server's own numbers, so the line can say how far off it is
                await local.setUpload(entry.id, tooLarge ? 'tooLarge' : 'full', { ...holdAnHour(), limit, used })
                uploadChanged(entry.id)
            } else if(error.status === 409 || error.status === 404) {
                // a 404 to the start itself is no answer of the server's, such as a proxy without the
                // route. Starting again at once would repeat it without end.
                if(error.status === 404 && !received.has(entry.id)) {
                    backOff()
                    return
                }
                received.delete(entry.id)
                // A second 404 in a row to the same upload, with a new start between them, is no
                // dropped upload either, such as a proxy that refuses PUT. It waits like a network error.
                if(error.status === 404) {
                    if(notFound.has(entry.id)) {
                        backOff()
                        return
                    }
                    notFound.add(entry.id)
                }
                if(error.status === 409 && Array.isArray(error.body?.received)) {
                    received.set(entry.id, new Set(error.body.received))
                } else if(error.status === 409) {
                    // another upload holds this id: try again at the next sync
                    skipped.add(entry.id)
                }
            } else if(error.status === 400 || error.status === 413) {
                received.delete(entry.id)
                const passes = await ownPartsPass(entry)
                // passing its own check, the refusal is the server's fault: retried hourly
                await local.setUpload(entry.id, passes ? 'queued' : 'failed', passes ? holdAnHour() : { triedAt: Date.now() })
                uploadChanged(entry.id)
            } else {
                // anything else, such as a proxy's 429, waits like a network error rather than
                // stopping every upload behind it
                backOff()
                return
            }
        }
    }
}

// One step of one attachment: start, or one part, or complete. The queue picks the smallest
// waiting attachment again after every step.
async function step(current, entry) {
    const id = entry.id
    if(!received.has(id)) {
        const { data } = await call(current, 'POST', `/attachments/${id}`, { parts: entry.parts, bytes: entry.size })
        if(data?.stored) {
            return uploaded(entry)
        }
        received.set(id, new Set(data?.received ?? []))
        if(entry.upload !== 'queued') {
            await local.setUpload(id, 'queued', { holdUntil: 0 })
            uploadChanged(id)
        }
        return
    }
    const have = received.get(id)
    for(let n = 0; n < entry.parts; n++) {
        if(!have.has(n)) {
            const bytes = await local.getPart(id, n)
            if(!bytes) {
                // design.md: a queued entry missing a part goes, since it can never be sent
                received.delete(id)
                await local.deleteUnsent(id)
                return
            }
            await call(current, 'PUT', `/attachments/${id}/parts/${n}`, bytes)
            have.add(n)
            notFound.delete(id)
            return
        }
    }
    await call(current, 'POST', `/attachments/${id}/complete`)
    await uploaded(entry)
}

async function uploaded(entry) {
    received.delete(entry.id)
    notFound.delete(entry.id)
    if(entry.size > local.CACHE_LIMIT / 2) {
        // a video larger than half the cache is never kept, so one video cannot empty it
        await local.deleteEntry(entry.id)
    } else {
        await local.setUpload(entry.id, null, { triedAt: Date.now() })
        await local.evict(entry.id)
    }
    uploadChanged(entry.id)
}

// An entry's upload state changed: uploaded, refused for space, failed, or queued again. A note
// showing the attachment updates the message under it, such as "Not uploaded: storage full".
const uploadListeners = new Set()
const uploadChanged = id => uploadListeners.forEach(listener => listener(id))
export function onUploadChange(listener) {
    uploadListeners.add(listener)
    return () => uploadListeners.delete(listener)
}

// ---------- reading

// Errors carry problem, why an attachment cannot be shown. The widget words it.

async function read(method, path) {
    const current = session
    let problem = noSession
    if(current) {
        try {
            return await call(current, method, path)
        } catch(error) {
            // Only a 404 says the server lacks it. Anything else may pass, such as a proxy's 429, so
            // it never reads as a broken attachment. A 401 starts a sign in, and so does a session
            // replaced meanwhile. The session listeners hear when it ends.
            problem = error.status === 404 ? 'missing'
                : error.status === 401 ? 'signingIn'
                : error instanceof Stale ? session ? 'signingIn' : noSession
                : 'offline'
        }
    }
    throw Object.assign(new Error(problem), { problem })
}

const fetchPart = async(id, n) => (await read('GET', `/attachments/${id}/parts/${n}`)).data

// Part 0 opened: { layout, header, file | poster, prefix }, from the cache or the server.
// Throws an error with `problem` when it cannot be shown.
export async function loadHead(key, id) {
    const account = session?.account
    const entry = await local.getEntry(id)
    const cached = await local.getPart(id, 0)
    if(cached) {
        try {
            const head = await openPart0(key, cached)
            await local.touch(id)
            return { ...head, entry }
        } catch(error) {
            if(!(error instanceof FormatError)) {
                throw error
            }
            if(entry?.upload !== null) {
                throw Object.assign(error, { problem: 'broken' })
            }
            await local.dropDownloadedPart(id, 0)
        }
    }
    if(entry && entry.upload !== null) {
        // this device's own copy is gone or unfinished, and the server cannot have it either
        throw Object.assign(new Error('missing'), { problem: ['unfinished', 'unconvertible'].includes(entry.upload) ? entry.upload : 'missing' })
    }
    const bytes = await fetchPart(id, 0)
    let head
    try {
        head = await openPart0(key, bytes)
    } catch(error) {
        throw error instanceof FormatError ? Object.assign(error, { problem: 'broken' }) : error
    }
    await local.saveDownloadedPart(id, head.parts, 0, bytes, account)
    return { ...head, entry: await local.getEntry(id) }
}

// Data part n of a video whose head is open, decrypted. Saved to the cache unless the video is
// larger than half of it.
export async function loadDataPart(key, id, head, n) {
    const account = session?.account
    const cached = await local.getPart(id, n)
    if(cached) {
        try {
            return await openDataPart(key, head, n, cached)
        } catch(error) {
            if(!(error instanceof FormatError) || head.entry?.upload !== null) {
                throw error
            }
            await local.dropDownloadedPart(id, n)
        }
    }
    const bytes = await fetchPart(id, n)
    const plain = await openDataPart(key, head, n, bytes)
    if(head.header.size <= local.CACHE_LIMIT / 2) {
        await local.saveDownloadedPart(id, head.parts, n, bytes, account)
    }
    return plain
}
