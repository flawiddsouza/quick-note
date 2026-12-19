// The device side of attachments: the local store, the upload queue against the attachment routes
// of test/fake-server.js, downloads and the video stream's range answers.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { db } from '../src/db'
import * as local from '../src/attachments/local'
import * as remote from '../src/attachments/remote'
import * as format from '../src/attachments/format'
import { answerRange, openStream, streamProblem, RANGE_TIMEOUT } from '../src/attachments/stream'
import { cancel } from '../src/attachments/attach'
import { FakeServer } from './fake-server'

const API = 'http://attachments.test'
const ACCOUNT = 'someone@example.com'
const webp = Uint8Array.from(atob('UklGRkAAAABXRUJQVlA4IDQAAADwAQCdASoBAAEAAQAcJaACdLoB+AAETAAA/vW4f/6aR40jxpHxcP/ugT90CfugT/3NoAAA'), char => char.charCodeAt(0))
const imageHeader = { type: 'image/webp', width: 1, height: 1 }

// The attachment routes of test/fake-server.js, which accept and refuse what API/attachments.js
// does (test/attachment-scenarios.js checks both), for one account with attachments on. `answer` is a hook to answer a request differently,
// and `requests` lists every request as "METHOD /path".
class AttachmentServer {
    constructor() {
        this.fake = new FakeServer({ url: API })
        this.token = this.fake.route('POST', '/register', null, { email: ACCOUNT, password: 'password', encryption: {} }).token
        this.limit = 100 * 1024 * 1024
        this.answer = () => null
        this.requests = []
    }

    // the account's limit in bytes, as npm run attachments enable sets it
    set limit(bytes) {
        this.fake.enableAttachments(ACCOUNT, bytes)
    }

    // id -> { parts, size, state, partRows: Map(n -> { size, received, bytes }) }
    get rows() {
        return this.fake.userByEmail(ACCOUNT).attachments
    }

    async handle(path, init) {
        const method = init.method ?? 'GET'
        this.requests.push(`${method} ${path}`)
        // the hook answers only what the API would take, so a start or part of the wrong size fails
        return this.fake.refusalBeforeLookup(path, init) ?? await this.answer(method, path) ?? this.fake.handle(path, init)
    }
}

// a stored row as the server holds it once every part arrived
const storedRow = parts => ({
    parts: parts.size,
    size: [...parts.values()].reduce((sum, bytes) => sum + bytes.length, 0),
    state: 'stored',
    partRows: new Map([...parts].map(([n, bytes]) => [n, { size: bytes.length, received: true, bytes }]))
})

let server
let originalFetch

async function until(condition, what) {
    for(let attempt = 0; attempt < 300; attempt++) {
        if(await condition()) {
            return
        }
        await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`timed out waiting for ${what}`)
}

// an attachment made on this device, ready to upload: what attach() leaves behind
async function madeHere(key = format.newKey()) {
    const id = await format.attachmentId(key)
    await local.whilePreparing(id, async() => {
        await local.startPreparing(id, ACCOUNT)
        await local.savePreparedPart(id, ACCOUNT, 0, await format.sealImage(key, imageHeader, webp))
        await local.finishPreparing(id, ACCOUNT, 1)
    })
    return { key, id }
}

beforeEach(async() => {
    await db.transaction('rw', db.store, db.attachments, db.attachmentParts, async() => {
        await db.store.clear()
        await db.attachments.clear()
        await db.attachmentParts.clear()
        await db.store.put(ACCOUNT, 'account')
    })
    server = new AttachmentServer()
    originalFetch = globalThis.fetch
    globalThis.fetch = async(input, init = {}) => {
        const url = String(input)
        return url.startsWith(API) ? server.handle(url.slice(API.length), init) : originalFetch(input, init)
    }
})

afterEach(() => {
    remote.setSession(null)
    globalThis.fetch = originalFetch
})

const signIn = (extra = {}) => remote.setSession({ apiUrl: API, token: server.token, account: ACCOUNT, encrypted: true, enabled: true, ...extra })

describe('preparing', () => {
    it('refuses to write parts once the device belongs to another account', async() => {
        const key = format.newKey()
        const id = await format.attachmentId(key)
        await local.whilePreparing(id, async() => {
            await local.startPreparing(id, ACCOUNT)
            await db.store.put('other@example.com', 'account')
            await expect(local.savePreparedPart(id, ACCOUNT, 0, new Uint8Array(40))).rejects.toThrow(local.AccountChanged)
        })
    })

    it('cancels a line that never reached its note: the entry goes and later parts stop', async() => {
        const key = format.newKey()
        const id = await format.attachmentId(key)
        await local.whilePreparing(id, async() => {
            await local.startPreparing(id, ACCOUNT)
            await local.savePreparedPart(id, ACCOUNT, 0, new Uint8Array(40))
            await cancel(format.referenceLine('a', key))
            await expect(local.savePreparedPart(id, ACCOUNT, 1, new Uint8Array(40))).rejects.toThrow(local.AccountChanged)
        })
        expect(await local.getEntry(id)).toBe(undefined)
        expect(await local.partNumbers(id)).toEqual([])
    })

    it('marks an entry whose maker is gone unfinished at start, and leaves one still being made', async() => {
        await local.startPreparing('a'.repeat(32), ACCOUNT)
        await local.savePreparedPart('a'.repeat(32), ACCOUNT, 0, new Uint8Array(40))
        let release
        const held = local.whilePreparing('b'.repeat(32), () => new Promise(resolve => { release = resolve }))
        await local.startPreparing('b'.repeat(32), ACCOUNT)
        await db.attachmentParts.put({ id: 'c'.repeat(32), n: 0, bytes: new Uint8Array(1) }) // a part without an entry

        await local.tidy()
        expect((await local.getEntry('a'.repeat(32))).upload).toBe('unfinished')
        expect(await local.getPart('a'.repeat(32), 0)).toBe(null)
        expect((await local.getEntry('b'.repeat(32))).upload).toBe('preparing')
        expect(await local.getPart('c'.repeat(32), 0)).toBe(null)
        release()
        await held
    })

    it('leaves an entry whose maker took its lock after the start first read the locks', async() => {
        const id = 'f'.repeat(32)
        const query = navigator.locks.query.bind(navigator.locks)
        let release
        const spy = vi.spyOn(navigator.locks, 'query').mockImplementationOnce(async() => {
            const before = await query()
            // another tab starts making the attachment right after that read
            await new Promise(entryWritten => {
                local.whilePreparing(id, async() => {
                    await local.startPreparing(id, ACCOUNT)
                    entryWritten()
                    await new Promise(resolve => { release = resolve })
                })
            })
            return before
        })
        try {
            await local.tidy()
        } finally {
            spy.mockRestore()
            release?.()
        }
        expect((await local.getEntry(id)).upload).toBe('preparing')
    })

    it('drops at start an unfinished entry after a week and a queued one missing a part', async() => {
        const day = 86400000
        await db.attachments.bulkPut([
            { id: 'd'.repeat(32), parts: null, size: 0, viewedAt: 0, triedAt: Date.now() - 8 * day, upload: 'unfinished' },
            { id: 'e'.repeat(32), parts: null, size: 0, viewedAt: 0, triedAt: Date.now() - 6 * day, upload: 'unfinished' }
        ])
        const { id } = await madeHere()
        await db.attachments.update(id, { parts: 2 })

        await local.tidy()
        expect(await local.getEntry('d'.repeat(32))).toBe(undefined)
        expect((await local.getEntry('e'.repeat(32))).upload).toBe('unfinished')
        expect(await local.getEntry(id)).toBe(undefined)
        expect(await local.partNumbers(id)).toEqual([])
    })
})

describe('the upload queue', () => {
    it('uploads a queued attachment and makes it an ordinary cached one', async() => {
        const { id } = await madeHere()
        signIn()
        await until(async() => (await local.getEntry(id)).upload === null, 'the upload')
        expect(server.rows.get(id).state).toBe('stored')
        expect(server.requests).toEqual([`POST /attachments/${id}`, `PUT /attachments/${id}/parts/0`, `POST /attachments/${id}/complete`])
    })

    it('does nothing while attachments are off or the account is not encrypted', async() => {
        const { id } = await madeHere()
        signIn({ enabled: false })
        await new Promise(resolve => setTimeout(resolve, 50))
        signIn({ encrypted: false })
        await new Promise(resolve => setTimeout(resolve, 50))
        expect(server.requests).toEqual([])
        expect((await local.getEntry(id)).upload).toBe('queued')
    })

    it('marks an attachment full on 507, or too large when it alone passes the limit, and holds it an hour', async() => {
        server.limit = 10
        const { id } = await madeHere()
        signIn()
        await until(async() => (await local.getEntry(id)).upload === 'tooLarge', 'too large')
        expect((await local.getEntry(id)).holdUntil).toBeGreaterThan(Date.now() + 3500000)
        // the server's numbers, which the line under the attachment states
        expect(await local.getEntry(id)).toMatchObject({ limit: 10, used: 0 })

        server.limit = 1000
        server.rows.set('f'.repeat(32), { parts: 1, size: 990, state: 'stored', partRows: new Map() })
        await local.setUpload(id, 'queued', { holdUntil: 0 })
        remote.kick()
        await until(async() => (await local.getEntry(id)).upload === 'full', 'full')
        expect(await local.getEntry(id)).toMatchObject({ limit: 1000, used: 990 })
    })

    it('tells an open note when an upload is refused, so "storage full" shows without reopening it', async() => {
        server.limit = 10
        const { id } = await madeHere()
        const told = []
        const stop = remote.onUploadChange(changed => told.push(changed))
        try {
            signIn()
            await until(async() => (await local.getEntry(id)).upload === 'tooLarge', 'too large')
            await until(() => told.includes(id), 'the note to be told')
        } finally {
            stop()
        }
    })

    it('retries a refused part hourly when its own check passes, and marks it failed when not', async() => {
        const good = await madeHere()
        server.answer = (method, path) => method === 'PUT' && path === `/attachments/${good.id}/parts/0` ? new Response(null, { status: 413 }) : null
        signIn()
        await until(async() => (await local.getEntry(good.id)).holdUntil > Date.now(), 'the hold')
        expect((await local.getEntry(good.id)).upload).toBe('queued')

        // the server's own refusal: the part no longer adds up to the bytes the upload started with
        const bad = await madeHere()
        await db.attachmentParts.put({ id: bad.id, n: 0, bytes: new Uint8Array(40) }) // breaks the layout byte too
        remote.kick()
        await until(async() => (await local.getEntry(bad.id)).upload === 'failed', 'failed')
        expect(server.requests).toContain(`POST /attachments/${bad.id}/complete`)
    })

    it('leaves an attachment another upload holds until the next sync, and goes on with the others', async() => {
        const held = await madeHere()
        const other = await madeHere()
        server.rows.set(held.id, { parts: 2, size: 3000000, state: 'reserved', partRows: new Map() }) // answers 409
        const starts = () => server.requests.filter(request => request === `POST /attachments/${held.id}`).length
        signIn()
        await until(async() => (await local.getEntry(other.id)).upload === null, 'the other upload')
        expect(starts()).toBe(1)
        expect((await local.getEntry(held.id)).upload).toBe('queued')

        remote.kick() // the next sync
        // a kick during the end of the first run asks twice, so at least one more
        await until(() => starts() > 1, 'a new start')
    })

    it('starts again when the server dropped the unfinished upload', async() => {
        const { id } = await madeHere()
        let dropped = false
        server.answer = method => {
            if(method === 'PUT' && !dropped) {
                dropped = true
                server.rows.delete(id) // the part then answers 404
            }
            return null
        }
        signIn()
        await until(async() => (await local.getEntry(id)).upload === null, 'the upload')
        expect(server.requests).toEqual([`POST /attachments/${id}`, `PUT /attachments/${id}/parts/0`, `POST /attachments/${id}`, `PUT /attachments/${id}/parts/0`, `POST /attachments/${id}/complete`])
    })

    it('waits after a second 404 in a row to the same upload, such as from a proxy that refuses PUT', async() => {
        const { id } = await madeHere()
        server.answer = method => method === 'PUT' ? new Response(null, { status: 404 }) : null
        signIn()
        await until(() => server.requests.length >= 4, 'the second part')
        await new Promise(resolve => setTimeout(resolve, 100))
        // the first 404 may be a dropped upload, so it starts again once, then waits
        expect(server.requests).toEqual([`POST /attachments/${id}`, `PUT /attachments/${id}/parts/0`, `POST /attachments/${id}`, `PUT /attachments/${id}/parts/0`])
        expect((await local.getEntry(id)).upload).toBe('queued')

        // the next sync tries again, and a part that goes through ends the wait
        server.answer = () => null
        remote.kick()
        await until(async() => (await local.getEntry(id)).upload === null, 'the upload')
    })

    it('ignores an answer that arrives after logging out', async() => {
        // the old session's server says it has the attachment. Taken as true, the next account
        // would never get it
        let release
        const stored = () => new Response(JSON.stringify({ stored: true }), { headers: { 'content-type': 'application/json' } })
        server.answer = method => method === 'POST' ? new Promise(resolve => { release = resolve }).then(stored) : null
        const { id } = await madeHere()
        const idle = new Promise(resolve => {
            const stop = remote.onUploadingChange(uploading => uploading || (stop(), resolve()))
        })
        signIn()
        await until(() => release, 'the start request')
        remote.setSession(null)
        release()
        await idle
        expect(server.requests.filter(request => request.startsWith('PUT'))).toEqual([])
        expect((await local.getEntry(id)).upload).toBe('queued')
    })

    it('waits for another tab\'s run instead of skipping, so an attachment that joins late still goes', async() => {
        let release
        const otherTab = navigator.locks.request('quick-note-attachments', () => new Promise(resolve => { release = resolve }))
        await until(() => release, 'the other tab\'s lock')
        const { id } = await madeHere()
        signIn()
        await new Promise(resolve => setTimeout(resolve, 50))
        expect(server.requests).toEqual([])
        release()
        await otherTab
        await until(async() => (await local.getEntry(id)).upload === null, 'the upload after the other tab finished')
    })

    it('deletes a queued attachment missing a part on this device, since it can never be sent', async() => {
        const { id } = await madeHere()
        await db.attachmentParts.delete([id, 0])
        signIn()
        await until(async() => (await local.getEntry(id)) === undefined, 'the entry to go')
        expect(server.requests.filter(request => request.startsWith('PUT'))).toEqual([])
    })

    it('drops its own copy of a video larger than half the cache once uploaded, and keeps a smaller one', async() => {
        server.limit = local.CACHE_LIMIT
        const small = await madeHere()
        const large = await madeHere()
        // a size the API takes for its part count: every data part full but the last
        await db.attachments.update(large.id, { parts: 126, size: local.CACHE_LIMIT / 2 + 1 })
        server.answer = (method, path) => method === 'POST' && path === `/attachments/${large.id}` ? new Response(JSON.stringify({ stored: true }), { headers: { 'content-type': 'application/json' } }) : null
        signIn()
        await until(async() => (await local.getEntry(small.id))?.upload === null && (await local.getEntry(large.id)) === undefined, 'both uploads')
        expect(await local.partNumbers(large.id)).toEqual([])
        expect(await local.partNumbers(small.id)).toEqual([0])
    })

    it('goes on after a network error once the next sync asks', async() => {
        let down = true
        server.answer = () => down ? Promise.reject(new TypeError('Failed to fetch')) : null
        const { id } = await madeHere()
        signIn()
        await new Promise(resolve => setTimeout(resolve, 50))
        expect((await local.getEntry(id)).upload).toBe('queued')
        down = false
        remote.kick()
        await until(async() => (await local.getEntry(id)).upload === null, 'the upload after the network came back')
    })
})

describe('reading', () => {
    it('downloads part 0, checks it and caches it, then reads the cache', async() => {
        const { key, id } = await madeHere()
        signIn()
        await until(async() => (await local.getEntry(id)).upload === null, 'the upload')
        await local.deleteEntry(id)

        const head = await remote.loadHead(key, id)
        expect(head.file).toEqual(webp)
        expect(await local.getPart(id, 0)).not.toBe(null)
        server.requests.length = 0
        await remote.loadHead(key, id)
        expect(server.requests).toEqual([])
    })

    it('downloads a damaged cached copy again', async() => {
        const { key, id } = await madeHere()
        signIn()
        await until(async() => (await local.getEntry(id)).upload === null, 'the upload')
        await db.attachmentParts.put({ id, n: 0, bytes: new Uint8Array(40) })
        expect((await remote.loadHead(key, id)).file).toEqual(webp)
    })

    it('never deletes this device\'s own copy for a part that fails to open, and says it can\'t be shown', async() => {
        // format.md: only a downloaded copy deletes its failing parts
        const { key, id } = await madeHere()
        const damaged = Uint8Array.of(format.LAYOUT_IMAGE, ...new Uint8Array(39))
        await db.attachmentParts.put({ id, n: 0, bytes: damaged })
        signIn({ enabled: false })
        await expect(remote.loadHead(key, id)).rejects.toMatchObject({ problem: 'broken' })
        expect(await local.getPart(id, 0)).toEqual(damaged)
        expect((await local.getEntry(id)).upload).toBe('queued')
        // nor when the entry is this device's own copy by the time the part would be dropped
        await local.dropDownloadedPart(id, 0)
        expect(await local.getPart(id, 0)).toEqual(damaged)
    })

    it('never deletes this device\'s own copy of a video data part that fails to open', async() => {
        const key = format.newKey()
        const id = await format.attachmentId(key)
        const sealer = new format.VideoSealer(key)
        const header = { type: 'video/mp4', codecs: 'avc1.42E01E', width: 2, height: 2, durationMs: 1000, size: 100, poster: imageHeader }
        const damaged = new Uint8Array(116)
        await db.attachments.put({ id, parts: 2, size: 0, viewedAt: 0, triedAt: null, upload: 'queued' })
        await db.attachmentParts.put({ id, n: 0, bytes: await sealer.sealHead(header, webp) })
        await db.attachmentParts.put({ id, n: 1, bytes: damaged })
        signIn({ enabled: false })
        const head = await remote.loadHead(key, id)
        await expect(remote.loadDataPart(key, id, head, 1)).rejects.toThrow('decrypt')
        expect(await local.getPart(id, 1)).toEqual(damaged)
    })

    it('never lets a download replace this device\'s own copy waiting to upload', async() => {
        const { key, id } = await madeHere()
        const own = await local.getPart(id, 0)
        await local.saveDownloadedPart(id, 1, 0, await format.sealImage(key, imageHeader, webp), ACCOUNT)
        expect(await local.getPart(id, 0)).toEqual(own)
        expect((await local.getEntry(id)).upload).toBe('queued')
    })

    it('saves nothing downloaded once the device belongs to another account', async() => {
        const key = format.newKey()
        const id = await format.attachmentId(key)
        await db.store.put('other@example.com', 'account')
        await local.saveDownloadedPart(id, 1, 0, await format.sealImage(key, imageHeader, webp), ACCOUNT)
        expect(await local.getEntry(id)).toBe(undefined)
        expect(await local.partNumbers(id)).toEqual([])
    })

    it('says "offline" when the connection drops while a part is arriving', async() => {
        const { key, id } = await madeHere()
        signIn()
        await until(async() => (await local.getEntry(id)).upload === null, 'the upload')
        await local.deleteEntry(id)
        const dropped = () => new Response(new ReadableStream({ start: controller => controller.error(new TypeError('network error')) }), { headers: { 'content-type': 'application/octet-stream' } })
        server.answer = method => method === 'GET' ? dropped() : null
        await expect(remote.loadHead(key, id)).rejects.toMatchObject({ problem: 'offline' })
    })

    it('gives a start or complete a minute, sending a part the long timeout, and a part download no limit on its whole length', async() => {
        // A download on the upload's 15 minutes would say "Loading" that long on dead mobile data,
        // never "Connect to load". A part download stops instead once nothing arrives for
        // IDLE_TIMEOUT, see "on a slow or stalled connection".
        const timeouts = vi.spyOn(AbortSignal, 'timeout')
        try {
            const { key, id } = await madeHere()
            signIn()
            await until(async() => (await local.getEntry(id)).upload === null, 'the upload')
            await local.deleteEntry(id)
            await remote.loadHead(key, id)
            expect(server.requests.map(request => request.split(' ')[0])).toEqual(['POST', 'PUT', 'POST', 'GET'])
            expect(timeouts.mock.calls.map(([ms]) => ms)).toEqual([60000, 15 * 60000, 60000])
        } finally {
            timeouts.mockRestore()
        }
    })

    it('never calls an attachment broken for an answer that may pass, such as a proxy\'s 429', async() => {
        const { key, id } = await madeHere()
        signIn()
        await until(async() => (await local.getEntry(id)).upload === null, 'the upload')
        await local.deleteEntry(id)
        server.answer = method => method === 'GET' ? new Response(null, { status: 429 }) : null
        await expect(remote.loadHead(key, id)).rejects.toMatchObject({ problem: 'offline' })
    })

    it('says why it cannot show an attachment', async() => {
        const key = format.newKey()
        const id = await format.attachmentId(key)
        await expect(remote.loadHead(key, id)).rejects.toMatchObject({ problem: 'signedOut' })
        // signed in, with no session yet: the sign in is on its way, or could not reach the server
        remote.setSession(null, { why: 'signingIn' })
        await expect(remote.loadHead(key, id)).rejects.toMatchObject({ problem: 'signingIn' })
        remote.setSession(null, { why: 'offline' })
        await expect(remote.loadHead(key, id)).rejects.toMatchObject({ problem: 'offline' })
        signIn()
        await expect(remote.loadHead(key, id)).rejects.toMatchObject({ problem: 'missing' })
        remote.setSession(null)
        await expect(remote.loadHead(key, id)).rejects.toMatchObject({ problem: 'signedOut' })
    })

    it('says a sign in is on its way when the server refuses the token, and starts one', async() => {
        const key = format.newKey()
        const id = await format.attachmentId(key)
        const unauthorized = vi.fn()
        remote.setSession({ apiUrl: API, token: server.token, account: ACCOUNT, encrypted: true, enabled: true }, { unauthorized })
        try {
            server.answer = () => new Response(null, { status: 401 })
            await expect(remote.loadHead(key, id)).rejects.toMatchObject({ problem: 'signingIn' })
            expect(unauthorized).toHaveBeenCalled()
        } finally {
            remote.setSession(null, { unauthorized: () => {} })
        }
    })
})

describe('the cache', () => {
    it('removes the least recently viewed downloaded copies past the limit, never ones waiting to upload', async() => {
        const big = 200 * 1024 * 1024
        for(const [id, viewedAt, upload] of [['1'.repeat(32), 1, null], ['2'.repeat(32), 2, null], ['3'.repeat(32), 3, null], ['4'.repeat(32), 0, 'queued']]) {
            await db.attachments.put({ id, parts: 1, size: big, viewedAt, triedAt: null, upload })
            await db.attachmentParts.put({ id, n: 0, bytes: new Uint8Array(1) })
        }
        await local.evict()
        expect(await local.getEntry('1'.repeat(32))).toBe(undefined)
        expect(await local.getEntry('2'.repeat(32))).not.toBe(undefined)
        expect(await local.getEntry('4'.repeat(32))).not.toBe(undefined)
    })

    it('never removes the entry being saved, though it still misses parts', async() => {
        // two complete copies fill the cache, then the first part of a video arrives
        for(const [id, viewedAt] of [['1'.repeat(32), 1], ['2'.repeat(32), 2]]) {
            await db.attachments.put({ id, parts: 1, size: local.CACHE_LIMIT / 2, viewedAt, triedAt: null, upload: null })
            await db.attachmentParts.put({ id, n: 0, bytes: new Uint8Array(1) })
        }
        const video = '5'.repeat(32)
        await local.saveDownloadedPart(video, 3, 0, new Uint8Array(100), ACCOUNT)
        expect(await local.partNumbers(video)).toEqual([0])
        expect(await local.getEntry('1'.repeat(32))).toBe(undefined)
        expect(await local.getEntry('2'.repeat(32))).not.toBe(undefined)
    })
})

describe('streaming a video', () => {
    it('answers any range with at most the rest of one part', async() => {
        const key = format.newKey()
        const id = await format.attachmentId(key)
        const mp4 = Uint8Array.from({ length: format.DATA_PART_SIZE + 1000 }, (_, index) => index % 251)
        const sealer = new format.VideoSealer(key)
        const header = { type: 'video/mp4', codecs: 'avc1.42E01E', width: 2, height: 2, durationMs: 1000, size: mp4.length, poster: imageHeader }
        await db.attachments.put({ id, parts: 3, size: 0, viewedAt: 0, triedAt: null, upload: null })
        await db.attachmentParts.put({ id, n: 0, bytes: await sealer.sealHead(header, webp) })
        await db.attachmentParts.put({ id, n: 1, bytes: await sealer.sealData(1, false, mp4.subarray(0, format.DATA_PART_SIZE)) })
        await db.attachmentParts.put({ id, n: 2, bytes: await sealer.sealData(2, true, mp4.subarray(format.DATA_PART_SIZE)) })

        const head = await remote.loadHead(key, id)
        const close = openStream(id, key, head)
        // a range crossing parts is answered up to the end of its first part, and the player asks
        // again for the rest, so no answer waits on more than one part
        const across = await answerRange(id, `bytes=${format.DATA_PART_SIZE - 10}-${format.DATA_PART_SIZE + 9}`)
        expect(across.status).toBe(206)
        expect(across.body).toEqual(mp4.subarray(format.DATA_PART_SIZE - 10, format.DATA_PART_SIZE))
        expect(across.headers['Content-Range']).toBe(`bytes ${format.DATA_PART_SIZE - 10}-${format.DATA_PART_SIZE - 1}/${mp4.length}`)
        const rest = await answerRange(id, `bytes=${format.DATA_PART_SIZE}-${format.DATA_PART_SIZE + 9}`)
        expect(rest.body).toEqual(mp4.subarray(format.DATA_PART_SIZE, format.DATA_PART_SIZE + 10))
        const whole = await answerRange(id, `bytes=0-${mp4.length - 1}`)
        expect(whole.body.length).toBe(format.DATA_PART_SIZE)

        const open = await answerRange(id, 'bytes=0-')
        expect(open.body.length).toBe(format.DATA_PART_SIZE)
        const suffix = await answerRange(id, 'bytes=-100')
        expect(suffix.body).toEqual(mp4.subarray(mp4.length - 100))
        // a suffix range that starts in an earlier part is cut at that part's end too
        const longSuffix = await answerRange(id, 'bytes=-1010')
        expect(longSuffix.body).toEqual(mp4.subarray(format.DATA_PART_SIZE - 10, format.DATA_PART_SIZE))
        expect((await answerRange(id, `bytes=${mp4.length}-`)).status).toBe(416)
        close()
        expect((await answerRange(id, 'bytes=0-')).status).toBe(404)
    })

    it('shares one stream among the players of a video, and ends it only when the last one closes, in either order', async() => {
        // the same video line twice in a note: two players of one attachment
        const key = format.newKey()
        const id = await format.attachmentId(key)
        const mp4 = new Uint8Array(100).fill(7)
        const sealer = new format.VideoSealer(key)
        const header = { type: 'video/mp4', codecs: 'avc1.42E01E', width: 2, height: 2, durationMs: 1000, size: mp4.length, poster: imageHeader }
        await db.attachments.put({ id, parts: 2, size: 0, viewedAt: 0, triedAt: null, upload: null })
        await db.attachmentParts.put({ id, n: 0, bytes: await sealer.sealHead(header, webp) })
        await db.attachmentParts.put({ id, n: 1, bytes: await sealer.sealData(1, true, mp4) })
        const head = await remote.loadHead(key, id)
        for(const ending of [0, 1]) {
            const closes = [openStream(id, key, head), openStream(id, key, head)]
            closes[ending]()
            // closing the same player again, as an error after a close does, takes no other use
            closes[ending]()
            expect((await answerRange(id, 'bytes=0-9')).status).toBe(206)
            closes[1 - ending]()
            expect((await answerRange(id, 'bytes=0-9')).status).toBe(404)
        }
    })

    it('lets a second player join the download the first one started', async() => {
        const key = format.newKey()
        const id = await format.attachmentId(key)
        const mp4 = new Uint8Array(1000).fill(7)
        const sealer = new format.VideoSealer(key)
        const header = { type: 'video/mp4', codecs: 'avc1.42E01E', width: 2, height: 2, durationMs: 1000, size: mp4.length, poster: imageHeader }
        server.rows.set(id, storedRow(new Map([[0, await sealer.sealHead(header, webp)], [1, await sealer.sealData(1, true, mp4)]])))
        signIn()
        // nothing is cached, as for a video larger than half the cache
        await db.store.put('other@example.com', 'account')
        const downloads = () => server.requests.filter(request => request === `GET /attachments/${id}/parts/1`).length
        let release
        const held = new Promise(resolve => { release = resolve })
        server.answer = () => held
        const head = { layout: 'video', header, prefix: sealer.prefix, entry: undefined }
        const closeFirst = openStream(id, key, head)
        let closeSecond = null
        try {
            const first = answerRange(id, 'bytes=0-9')
            await until(() => downloads() === 1, 'the first download')
            closeSecond = openStream(id, key, head)
            const second = answerRange(id, 'bytes=10-')
            release(null)
            expect([(await first).body.length, (await second).body.length]).toEqual([10, 990])
            expect(downloads()).toBe(1)
        } finally {
            release(null)
            closeFirst()
            closeSecond?.()
        }
    })

    it('downloads a part once for the ranges that ask for it, also of a video too large to cache, and again after a failure', async() => {
        const key = format.newKey()
        const id = await format.attachmentId(key)
        const mp4 = new Uint8Array(1000).fill(7)
        const sealer = new format.VideoSealer(key)
        const part = await sealer.sealData(1, true, mp4)
        const header = { type: 'video/mp4', codecs: 'avc1.42E01E', width: 2, height: 2, durationMs: 1000, size: mp4.length, poster: imageHeader }
        server.rows.set(id, storedRow(new Map([[0, await sealer.sealHead(header, webp)], [1, part]])))
        signIn()
        const close = openStream(id, key, { layout: 'video', header, prefix: sealer.prefix, entry: undefined })
        // nothing is cached, as for a video larger than half the cache
        await db.store.put('other@example.com', 'account')
        const downloads = () => server.requests.filter(request => request === `GET /attachments/${id}/parts/1`).length
        try {
            server.answer = () => Promise.reject(new TypeError('Failed to fetch'))
            await expect(answerRange(id, 'bytes=0-')).rejects.toMatchObject({ problem: 'offline' })
            server.answer = () => null
            const [first, second] = await Promise.all([answerRange(id, 'bytes=0-9'), answerRange(id, 'bytes=10-')])
            expect([first.body.length, second.body.length]).toEqual([10, 990])
            expect((await answerRange(id, 'bytes=0-')).body).toEqual(mp4)
            expect(downloads()).toBe(2)
        } finally {
            close()
        }
    })

    it('keeps why a range failed, so the player says "Connect to play video" rather than that the video is broken', async() => {
        const key = format.newKey()
        const id = await format.attachmentId(key)
        const header = { type: 'video/mp4', codecs: 'avc1.42E01E', width: 2, height: 2, durationMs: 1000, size: 100, poster: imageHeader }
        const head = { layout: 'video', header, prefix: new Uint8Array(7), entry: undefined }
        signIn()
        server.answer = () => Promise.reject(new TypeError('Failed to fetch'))
        const close = openStream(id, key, head)
        let closeAgain = null
        try {
            expect(streamProblem(id)).toBe(null)
            await expect(answerRange(id, 'bytes=0-')).rejects.toMatchObject({ problem: 'offline' })
            expect(streamProblem(id)).toBe('offline')

            server.answer = () => null // the server answers 404: it does not have the video
            // playing again is a new try, so the earlier failure is forgotten
            closeAgain = openStream(id, key, head)
            expect(streamProblem(id)).toBe(null)
            await expect(answerRange(id, 'bytes=0-')).rejects.toMatchObject({ problem: 'missing' })
            expect(streamProblem(id)).toBe('missing')
        } finally {
            close()
            closeAgain?.()
        }
    })

    describe('on a slow or stalled connection', () => {
        const CHUNK_EVERY = remote.IDLE_TIMEOUT / 2
        let id, key, mp4, part, head, downloads, fetched

        beforeEach(async() => {
            key = format.newKey()
            id = await format.attachmentId(key)
            mp4 = new Uint8Array(1000).fill(7)
            const sealer = new format.VideoSealer(key)
            part = await sealer.sealData(1, true, mp4)
            const header = { type: 'video/mp4', codecs: 'avc1.42E01E', width: 2, height: 2, durationMs: 1000, size: mp4.length, poster: imageHeader }
            server.rows.set(id, storedRow(new Map([[0, await sealer.sealHead(header, webp)], [1, part]])))
            head = { layout: 'video', header, prefix: sealer.prefix, entry: undefined }
            signIn()
            // nothing is cached, as for a video larger than half the cache
            await db.store.put('other@example.com', 'account')
            downloads = () => server.requests.filter(request => request === `GET /attachments/${id}/parts/1`).length
            fetched = null
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        })

        afterEach(() => vi.useRealTimers())

        // Answers the first download of part 1 with `chunks` pieces of it, one every CHUNK_EVERY,
        // or with headers and then nothing once `stallAfter` pieces went. `fetched` resolves when
        // it is asked for.
        function trickle(chunks, stallAfter = Infinity) {
            let asked
            fetched = new Promise(resolve => { asked = resolve })
            server.answer = (method, path) => {
                if(path !== `/attachments/${id}/parts/1` || downloads() !== 1) {
                    return null
                }
                asked()
                const size = Math.ceil(part.length / chunks)
                const body = new ReadableStream({
                    start(controller) {
                        for(let n = 0; n < Math.min(chunks, stallAfter); n++) {
                            setTimeout(() => {
                                controller.enqueue(part.slice(n * size, (n + 1) * size))
                                if(n === chunks - 1) {
                                    controller.close()
                                }
                            }, (n + 1) * CHUNK_EVERY)
                        }
                    }
                })
                return new Response(body, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
            }
        }

        it('gets a part that keeps arriving, however long it takes', async() => {
            // 150 seconds for one part, more than the minute a start or complete gets
            trickle(10)
            const close = openStream(id, key, head)
            try {
                const answered = answerRange(id, 'bytes=0-')
                await fetched
                await vi.advanceTimersByTimeAsync(10 * CHUNK_EVERY)
                expect((await answered).body).toEqual(mp4)
                expect(streamProblem(id)).toBe(null)
                expect(downloads()).toBe(1)
            } finally {
                close()
            }
        })

        it.each([
            ['no answer at all', null],
            ['an answer whose bytes stop partway', 3]
        ])('fails a part as offline once nothing arrives for a while: %s, and playing again fetches it anew', async(_, stallAfter) => {
            // mobile data that stopped answering: no error, nothing more, for the first request only
            let release = () => {}
            if(stallAfter === null) {
                const held = new Promise(resolve => { release = resolve })
                let asked
                fetched = new Promise(resolve => { asked = resolve })
                server.answer = () => {
                    if(downloads() !== 1) {
                        return null
                    }
                    asked()
                    return held
                }
            } else {
                trickle(10, stallAfter)
            }
            const close = openStream(id, key, head)
            let closeAgain = null
            try {
                const answered = answerRange(id, 'bytes=0-')
                const failed = expect(answered).rejects.toMatchObject({ problem: 'offline' })
                await fetched
                await vi.advanceTimersByTimeAsync((stallAfter ?? 0) * CHUNK_EVERY + remote.IDLE_TIMEOUT)
                await failed
                // what widget.js reads once the player fails: "Connect to play video", not "can't be played"
                expect(streamProblem(id)).toBe('offline')
                expect(downloads()).toBe(1)

                // the stalled download is gone, so playing again asks for the part again
                close()
                closeAgain = openStream(id, key, head)
                expect((await answerRange(id, 'bytes=0-')).body).toEqual(mp4)
                expect(downloads()).toBe(2)
            } finally {
                release(null)
                close()
                closeAgain?.()
            }
        })

        it('answers a range waiting longer than RANGE_TIMEOUT as offline, and playing again joins the download still on its way', async() => {
            const chunks = RANGE_TIMEOUT / CHUNK_EVERY + 4
            trickle(chunks)
            const close = openStream(id, key, head)
            let closeAgain = null
            try {
                const answered = answerRange(id, 'bytes=0-')
                await fetched
                await vi.advanceTimersByTimeAsync(RANGE_TIMEOUT)
                // within Chrome's 5 minutes for a fetch event
                expect(await answered).toEqual({ status: 504, headers: {}, body: null })
                expect(streamProblem(id)).toBe('offline')

                // the player failed and let go of the stream. Playing again waits on the same download.
                close()
                closeAgain = openStream(id, key, head)
                const again = answerRange(id, 'bytes=0-')
                await vi.advanceTimersByTimeAsync(4 * CHUNK_EVERY)
                expect((await again).body).toEqual(mp4)
                expect(downloads()).toBe(1)
                expect(streamProblem(id)).toBe(null)
            } finally {
                close()
                closeAgain?.()
            }
        })
    })
})

describe('the stand-in API', () => {
    const put = (id, n, bytes) => server.fake.handle(`/attachments/${id}/parts/${n}`, { method: 'PUT', headers: { Authorization: `Bearer ${server.token}` }, body: bytes })

    it('answers a body that is not JSON with 400, as the API does', async() => {
        const response = await server.fake.handle(`/attachments/${'a'.repeat(32)}`, { method: 'POST', headers: { Authorization: `Bearer ${server.token}` }, body: '{"parts":' })
        expect(response.status).toBe(400)
    })

    it('refuses a part whose row was started at another size, and takes a retry at the same size', async() => {
        const id = 'b'.repeat(32)
        // a write to storage that failed left the part row not received
        server.rows.set(id, { parts: 2, size: 2097168 + 40, state: 'reserved', partRows: new Map([[1, { size: 40, received: false }]]) })
        expect((await put(id, 1, new Uint8Array(41))).status).toBe(409)
        expect((await put(id, 1, new Uint8Array(40))).status).toBe(201)
    })
})

describe('guards', () => {
    it('waits after an unexpected answer such as 429 instead of stopping the queue', async() => {
        let limited = true
        server.answer = () => limited ? new Response(null, { status: 429 }) : null
        const { id } = await madeHere()
        // the queue stops after the 429 instead of asking again at once
        const idle = new Promise(resolve => {
            const stop = remote.onUploadingChange(uploading => uploading || (stop(), resolve()))
        })
        signIn()
        await idle
        expect(server.requests).toEqual([`POST /attachments/${id}`])
        expect((await local.getEntry(id)).upload).toBe('queued')
        limited = false
        remote.kick()
        await until(async() => (await local.getEntry(id)).upload === null, 'the upload after the 429')
    })

    it('waits after a 404 to the start itself instead of starting again without end', async() => {
        server.answer = () => new Response(null, { status: 404 }) // a proxy without the route
        const { id } = await madeHere()
        const idle = new Promise(resolve => {
            const stop = remote.onUploadingChange(uploading => uploading || (stop(), resolve()))
        })
        signIn()
        await idle
        expect(server.requests).toEqual([`POST /attachments/${id}`])
        expect((await local.getEntry(id)).upload).toBe('queued')
    })
})
