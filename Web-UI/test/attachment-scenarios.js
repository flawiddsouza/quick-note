// Attachments against a server: the app's own upload queue and downloads (attachments/remote.js),
// and the answers of docs/attachments/format.md, Quick Note API. Run against the in-memory server
// (sync.test.js) and against the real one in Docker (e2e/attachments.e2e.test.js), so both give
// the same answers. `enableAttachments(email, limit)` and `disableAttachments(email)` do what
// npm run attachments does on the server.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as sync from '../src/sync'
import * as account from '../src/account'
import { db } from '../src/db'
import * as local from '../src/attachments/local'
import * as remote from '../src/attachments/remote'
import * as format from '../src/attachments/format'
import { startClient, loginClient, until } from './helpers'

const MB = 1024 ** 2
const webp = Uint8Array.from(atob('UklGRkAAAABXRUJQVlA4IDQAAADwAQCdASoBAAEAAQAcJaACdLoB+AAETAAA/vW4f/6aR40jxpHxcP/ugT90CfugT/3NoAAA'), char => char.charCodeAt(0))
const imageHeader = { type: 'image/webp', width: 1, height: 1 }
const randomId = () => [...globalThis.crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('')
// toEqual takes seconds on a part of 2 MB
const sameBytes = (a, b) => a.length === b.length && a.every((byte, index) => byte === b[index])
const filled = (length, first, rest = 7) => {
    const bytes = new Uint8Array(length).fill(rest)
    bytes[0] = first
    return bytes
}

export function attachmentScenarios({ apiUrl, enableAttachments, disableAttachments }) {
    let count = 0
    const credentials = () => ({ email: `attachments-${count++}-${Date.now()}@test.invalid`, password: 'password' })
    let user

    async function newAccount() {
        account.configure(apiUrl)
        const created = credentials()
        await account.register(created)
        return created
    }

    // an account from before encryption existed, which never gets attachments
    async function plainAccount() {
        const created = credentials()
        const response = await fetch(`${apiUrl}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(created) })
        expect(response.ok).toBe(true)
        return created
    }

    // logs in as the app does and gives the upload queue the session, as store.js does
    async function signIn(who = user, extra = {}) {
        account.configure(apiUrl)
        const result = await account.login(who)
        remote.setSession({ apiUrl, token: result.token, account: who.email, encrypted: result.encrypted, enabled: result.attachmentsEnabled, ...extra })
        return result
    }

    // the device after a fresh install: none of the attachments it made or downloaded
    async function forgetAttachments() {
        remote.setSession(null)
        await db.transaction('rw', db.attachments, db.attachmentParts, async() => {
            await db.attachments.clear()
            await db.attachmentParts.clear()
        })
    }

    // the queue's next run to end, set up before whatever starts it
    const nextIdle = () => new Promise(resolve => {
        const stop = remote.onUploadingChange(uploading => uploading || (stop(), resolve()))
    })

    const uploaded = id => until(async() => (await local.getEntry(id))?.upload === null, 'the upload')

    // an image made on this device, ready to upload: what attach() leaves behind
    async function imageMadeHere(file = webp) {
        const key = format.newKey()
        const id = await format.attachmentId(key)
        await local.whilePreparing(id, async() => {
            await local.startPreparing(id, user.email)
            await local.savePreparedPart(id, user.email, 0, await format.sealImage(key, imageHeader, file))
            await local.finishPreparing(id, user.email, 1)
        })
        return { key, id }
    }

    // a video of one full data part and a short last one, sealed the way the converter does it
    async function videoMadeHere() {
        const key = format.newKey()
        const id = await format.attachmentId(key)
        const mp4 = Uint8Array.from({ length: format.DATA_PART_SIZE + 1000 }, (_, index) => index % 251)
        const sealer = new format.VideoSealer(key)
        const header = { type: 'video/mp4', codecs: 'avc1.42E01E', width: 2, height: 2, durationMs: 1000, size: mp4.length, poster: imageHeader }
        await local.whilePreparing(id, async() => {
            await local.startPreparing(id, user.email)
            await local.savePreparedPart(id, user.email, 1, await sealer.sealData(1, false, mp4.subarray(0, format.DATA_PART_SIZE)))
            await local.savePreparedPart(id, user.email, 2, await sealer.sealData(2, true, mp4.subarray(format.DATA_PART_SIZE)))
            await local.savePreparedPart(id, user.email, 0, await sealer.sealHead(header, webp))
            await local.finishPreparing(id, user.email, 3)
        })
        return { key, id, mp4 }
    }

    // one request to an attachment route, read the way remote.js reads it
    async function call(token, method, path, body) {
        const init = { method, headers: token ? { Authorization: `Bearer ${token}` } : {} }
        if(body instanceof Uint8Array || body instanceof ReadableStream) {
            init.body = body
            init.headers['Content-Type'] = 'application/octet-stream'
            if(body instanceof ReadableStream) {
                init.duplex = 'half'
            }
        } else if(body !== undefined) {
            init.body = JSON.stringify(body)
            init.headers['Content-Type'] = 'application/json'
        }
        const response = await fetch(`${apiUrl}${path}`, init)
        const type = response.headers.get('content-type') ?? ''
        const data = type.includes('octet-stream') ? new Uint8Array(await response.arrayBuffer())
            : type.includes('json') ? await response.json()
            : await response.text()
        return { status: response.status, data, headers: response.headers }
    }

    beforeEach(async() => {
        user = await newAccount()
        await forgetAttachments()
        await db.store.put(user.email, 'account')
    })

    afterEach(() => remote.setSession(null))

    describe('attachments', () => {
        it('tells the app at login and at every pull whether the account has attachments switched on', async() => {
            const client = await startClient()
            try {
                expect((await loginClient(apiUrl, user)).attachmentsEnabled).toBe(false)
                expect(client.accounts.at(-1)).toEqual({ encrypted: true, attachmentsEnabled: false })

                await enableAttachments(user.email, 100 * MB)
                await sync.sync()
                expect(client.accounts.at(-1)).toEqual({ encrypted: true, attachmentsEnabled: true })
                expect((await account.login(user)).attachmentsEnabled).toBe(true)

                await disableAttachments(user.email)
                await sync.sync()
                expect(client.accounts.at(-1)).toEqual({ encrypted: true, attachmentsEnabled: false })
            } finally {
                await sync.stop()
            }
        })

        it('uploads an image with the app\'s queue, and a fresh device downloads it, also once attachments are off', async() => {
            await enableAttachments(user.email, 100 * MB)
            const { key, id } = await imageMadeHere()
            await signIn()
            await uploaded(id)

            await disableAttachments(user.email)
            await forgetAttachments()
            await signIn()
            const head = await remote.loadHead(key, id)
            expect(head.layout).toBe('image')
            expect(head.file).toEqual(webp)
            expect((await local.getEntry(id)).upload).toBe(null)
            expect(await local.partNumbers(id)).toEqual([0])
        })

        it('uploads a video of several parts with the app\'s queue, and a fresh device downloads and opens every part', async() => {
            await enableAttachments(user.email, 100 * MB)
            const { key, id, mp4 } = await videoMadeHere()
            const { token } = await signIn()
            await uploaded(id)
            expect((await call(token, 'GET', `/attachments/${id}/parts/2`)).status).toBe(200)
            expect((await call(token, 'GET', `/attachments/${id}/parts/3`)).status, 'K is 3').toBe(404)

            await forgetAttachments()
            await signIn()
            const opened = await remote.loadHead(key, id)
            expect(opened.layout).toBe('video')
            expect(opened.header.size).toBe(mp4.length)
            expect(opened.poster).toEqual(webp)
            expect(sameBytes(await remote.loadDataPart(key, id, opened, 1), mp4.subarray(0, format.DATA_PART_SIZE))).toBe(true)
            expect(sameBytes(await remote.loadDataPart(key, id, opened, 2), mp4.subarray(format.DATA_PART_SIZE))).toBe(true)
            expect((await local.partNumbers(id)).sort()).toEqual([0, 1, 2])
        })

        it('uploads nothing while the account has attachments off, though the device thinks them on', async() => {
            const { id } = await imageMadeHere()
            const { token } = await account.login(user)
            expect((await call(token, 'POST', `/attachments/${id}`, { parts: 1, bytes: 100 })).status).toBe(403)

            const idle = nextIdle()
            await signIn(user, { enabled: true })
            await idle
            expect((await local.getEntry(id)).upload).toBe('queued')
            expect((await call(token, 'GET', `/attachments/${id}/parts/0`)).status).toBe(404)
        })

        it('refuses to start an upload for an account that is not encrypted, though switched on', async() => {
            const plain = await plainAccount()
            await enableAttachments(plain.email, 100 * MB)
            account.configure(apiUrl)
            const { token, attachmentsEnabled } = await account.login(plain)
            expect(attachmentsEnabled).toBe(true)
            expect((await call(token, 'POST', `/attachments/${randomId()}`, { parts: 1, bytes: 100 })).status).toBe(403)
        })

        it('marks an attachment larger than the account\'s whole limit too large, and holds it an hour', async() => {
            await enableAttachments(user.email, MB)
            const { id } = await imageMadeHere(Uint8Array.from({ length: 1.5 * MB }, (_, index) => index < webp.length ? webp[index] : 0))
            await signIn()
            await until(async() => (await local.getEntry(id)).upload === 'tooLarge', 'too large')
            expect((await local.getEntry(id)).holdUntil).toBeGreaterThan(Date.now() + 3500000)
        })

        it('keeps one account\'s attachments from another', async() => {
            await enableAttachments(user.email, 100 * MB)
            const { key, id } = await imageMadeHere()
            await signIn()
            await uploaded(id)

            await forgetAttachments()
            const stranger = await newAccount()
            await db.store.put(stranger.email, 'account')
            const { token } = await signIn(stranger)
            expect((await call(token, 'GET', `/attachments/${id}/parts/0`)).status).toBe(404)
            await expect(remote.loadHead(key, id)).rejects.toMatchObject({ problem: 'missing' })
        })
    })

    describe('the upload routes', () => {
        let token

        beforeEach(async() => {
            account.configure(apiUrl)
            token = (await account.login(user)).token
        })

        it('resume where they stopped: start says which parts the server has, every step can repeat, and complete needs every part', async() => {
            await enableAttachments(user.email, 100 * MB)
            const id = randomId()
            const parts = [filled(41, 0x02), filled(format.PART_MAX, 7), filled(17, 9)]
            const bytes = parts.reduce((sum, part) => sum + part.length, 0)
            const put = (n, part = parts[n]) => call(token, 'PUT', `/attachments/${id}/parts/${n}`, part)

            expect(await call(token, 'POST', `/attachments/${id}`, { parts: 3, bytes })).toMatchObject({ status: 201, data: { received: [] } })
            expect((await put(1)).status).toBe(201)
            expect(await call(token, 'POST', `/attachments/${id}`, { parts: 3, bytes })).toMatchObject({ status: 200, data: { received: [1] } })
            expect((await call(token, 'POST', `/attachments/${id}`, { parts: 3, bytes: bytes + 1 })).status).toBe(409)
            expect(await call(token, 'POST', `/attachments/${id}/complete`)).toMatchObject({ status: 409, data: { received: [1] } })
            expect((await put(1)).status).toBe(200)
            expect((await put(3, filled(17, 9))).status, 'a part past K').toBe(404)
            expect((await call(token, 'GET', `/attachments/${id}/parts/1`)).status, 'reserved is not stored').toBe(404)

            expect((await put(0)).status).toBe(201)
            expect((await put(2)).status).toBe(201)
            expect((await call(token, 'POST', `/attachments/${id}/complete`)).status).toBe(201)
            expect((await call(token, 'POST', `/attachments/${id}/complete`)).status).toBe(200)
            expect(await call(token, 'POST', `/attachments/${id}`, { parts: 3, bytes })).toMatchObject({ status: 200, data: { stored: true } })
            expect((await put(0)).status).toBe(200)

            const part = await call(token, 'GET', `/attachments/${id}/parts/1`)
            expect(part.status).toBe(200)
            expect(part.headers.get('content-type')).toContain('application/octet-stream')
            expect(part.headers.get('cache-control')).toBe('no-store')
            expect(sameBytes(part.data, parts[1])).toBe(true)
            expect((await call(token, 'GET', `/attachments/${id}/parts/3`)).status).toBe(404)
            expect((await call(token, 'GET', `/attachments/${id}/parts/01`)).status).toBe(400)
        })

        it('refuse a start that breaks the K and B bounds, and one past the account\'s limit', async() => {
            await enableAttachments(user.email, MB)
            const start = (body, id = randomId()) => call(token, 'POST', `/attachments/${id}`, body)

            expect((await call(null, 'POST', `/attachments/${randomId()}`, { parts: 1, bytes: 100 })).status).toBe(401)
            expect((await start({ parts: 1, bytes: 100 }, randomId().toUpperCase())).status).toBe(400)
            for(const body of [{ parts: 0, bytes: 100 }, { parts: '1', bytes: 100 }, { parts: 1, bytes: 30 }, { parts: 1, bytes: format.PART_MAX + 1 }, { parts: 2, bytes: 31 + 17 - 1 }, { parts: 1.5, bytes: 100 }, {}]) {
                expect((await start(body)).status, JSON.stringify(body)).toBe(400)
            }

            expect(await start({ parts: 1, bytes: MB + 1 })).toMatchObject({ status: 507, data: { limit: MB, used: 0 } })
            expect((await start({ parts: 2, bytes: 60 })).status).toBe(201)
            expect(await start({ parts: 1, bytes: MB - 59 })).toMatchObject({ status: 507, data: { limit: MB, used: 60 } })
            expect((await start({ parts: 1, bytes: MB - 60 })).status, 'exactly at the limit').toBe(201)
        })

        it('refuse a part without a length, too long, too short, with a bad id or number, or for no upload', async() => {
            await enableAttachments(user.email, 100 * MB)
            const id = randomId()
            const put = (n, body, target = id) => call(token, 'PUT', `/attachments/${target}/parts/${n}`, body)
            expect((await call(token, 'POST', `/attachments/${id}`, { parts: 2, bytes: 60 })).status).toBe(201)

            const stream = new ReadableStream({ start: controller => { controller.enqueue(filled(40, 0x02)); controller.close() } })
            expect((await put(0, stream)).status, 'no Content-Length').toBe(411)
            expect((await put(0, filled(format.PART_MAX + 1, 0x02))).status).toBe(413)
            for(const n of ['01', '-1', 'x']) {
                expect((await put(n, filled(40, 0x02))).status, n).toBe(400)
            }
            expect((await put(0, filled(40, 0x02), randomId().toUpperCase())).status).toBe(400)
            expect((await put(0, filled(30, 0x02))).status, 'part 0 under 31 bytes').toBe(400)
            expect((await put(1, filled(16, 7))).status, 'a data part under 17 bytes').toBe(400)
            expect((await put(0, filled(40, 0x02), randomId())).status, 'no upload').toBe(404)

            // parts adding up to more than B, then to less
            expect((await put(0, filled(40, 0x02))).status).toBe(201)
            expect((await put(1, filled(30, 7))).status).toBe(400)
            expect((await put(1, filled(17, 7))).status).toBe(201)
            expect((await call(token, 'POST', `/attachments/${id}/complete`)).status).toBe(400)

            expect((await call(token, 'POST', `/attachments/${randomId()}/complete`)).status).toBe(404)
            expect((await call(token, 'POST', `/attachments/${randomId().toUpperCase()}/complete`)).status).toBe(400)
            expect((await call(token, 'GET', `/attachments/${randomId().toUpperCase()}/parts/0`)).status).toBe(400)
        })
    })
}
