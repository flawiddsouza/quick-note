// The attachment routes and cleanup, on a real server with parts kept in memory in place of B2.
import net from 'node:net'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { findUserById, generateToken } from '../db.js'
import { shutdown } from '../sync.js'
import { runCleanup, validUploadSize } from '../attachments.js'
import { setSetting, unsetSetting, shownValue, retentionDays } from '../settings.js'
import { parseLimit, enableAttachments, disableAttachments, listAttachmentAccounts } from '../accounts.js'
import { createServer } from '../server.js'
import { startServer, createTestUser, deleteTestUser, note } from './helpers.js'
import sql from '../sql.js'

// the storage calls on a Map in place of B2, with a hook to make a call fail or wait
function memoryStorage() {
    const objects = new Map()
    const storage = {
        objects,
        before: async() => {},
        async put(key, bytes) {
            await storage.before('put', key)
            objects.set(key, Buffer.from(bytes))
        },
        async get(key) {
            await storage.before('get', key)
            return objects.get(key) ?? null
        },
        async delete(key) {
            await storage.before('delete', key)
            objects.delete(key)
        }
    }
    return storage
}

// Holds the user's row lock, the one every upload step, push and deletion takes, runs `work`,
// waits until another connection is queued behind the lock, then runs `meanwhile` under it.
async function whileQueuedOnUser(userId, work, meanwhile) {
    let pending
    await sql.begin(async tx => {
        await tx`select id from users where id = ${userId} for update`
        const [{ pid }] = await tx`select pg_backend_pid() as pid`
        pending = work()
        pending.catch(() => {})
        for(let attempt = 0; ; attempt++) {
            const [{ queued }] = await sql`select count(*)::int as queued from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`
            if(queued > 0) {
                break
            }
            if(attempt === 500) {
                throw new Error('nothing queued behind the user lock')
            }
            await new Promise(resolve => setTimeout(resolve, 10))
        }
        await meanwhile(tx)
    })
    return pending
}

const storage = memoryStorage()
let storageOn = true
const getStorage = async() => storageOn ? storage : null
let server
const users = []

const id = n => n.toString(16).padStart(32, '0')
const part0 = (layout, length = 40) => Buffer.concat([Buffer.from([layout]), Buffer.alloc(length - 1, 7)])
const dataPart = length => Buffer.alloc(length, 9)

async function account({ encrypted = true, limit = 100 * 1024 * 1024 } = {}) {
    const userId = await createTestUser('attachments')
    users.push(userId)
    await sql`update users set encrypted = ${encrypted}, attachments_limit_bytes = ${limit === null ? null : String(limit)} where id = ${userId}`
    return { userId, token: generateToken(userId) }
}

async function call(token, method, path, body) {
    const isBytes = Buffer.isBuffer(body)
    const response = await fetch(`${server.url}${path}`, {
        method,
        headers: {
            Authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { 'Content-Type': isBytes ? 'application/octet-stream' : 'application/json' })
        },
        body: body === undefined ? undefined : isBytes ? body : JSON.stringify(body)
    })
    const text = await response.text()
    let parsed = text
    try {
        parsed = JSON.parse(text)
    } catch {}
    return { status: response.status, body: parsed, headers: response.headers }
}

const start = (token, attachmentId, parts, bytes) => call(token, 'POST', `/attachments/${attachmentId}`, { parts, bytes })
const put = (token, attachmentId, n, bytes) => call(token, 'PUT', `/attachments/${attachmentId}/parts/${n}`, bytes)
const complete = (token, attachmentId) => call(token, 'POST', `/attachments/${attachmentId}/complete`)

async function upload(token, attachmentId, parts) {
    const bytes = parts.reduce((sum, part) => sum + part.length, 0)
    expect((await start(token, attachmentId, parts.length, bytes)).status).toBe(201)
    for(const [n, part] of parts.entries()) {
        expect((await put(token, attachmentId, n, part)).status).toBe(201)
    }
    expect((await complete(token, attachmentId)).status).toBe(201)
}

// Runs `work` with the retention setting at `days`. The setting is shared with other tests and a
// running server, so its row is put back as it was, also when `work` fails.
async function withRetentionDays(days, work) {
    const before = await sql`select value from settings where key = 'attachments.retentionDays'`
    try {
        await setSetting('attachments.retentionDays', String(days))
        return await work()
    } finally {
        await sql`delete from settings where key = 'attachments.retentionDays'`
        if(before.length > 0) {
            await sql`insert into settings(key, value) values('attachments.retentionDays', ${before[0].value})`
        }
    }
}

beforeAll(async() => {
    server = await startServer({ getStorage })
})

afterAll(async() => {
    for(const userId of users) {
        await deleteTestUser(userId)
    }
    await server.close()
    shutdown()
    await sql.end()
})

beforeEach(() => {
    storage.before = async() => {}
    storageOn = true
})

describe('upload size bounds', () => {
    it('accepts what the part layout allows and refuses the rest', () => {
        expect(validUploadSize(1, 31)).toBe(true)
        expect(validUploadSize(1, 30)).toBe(false)
        expect(validUploadSize(1, 2097168)).toBe(true)
        expect(validUploadSize(1, 2097169)).toBe(false)
        expect(validUploadSize(2, 31 + 17)).toBe(true)
        expect(validUploadSize(2, 31 + 16)).toBe(false)
        expect(validUploadSize(3, 31 + 2097168 + 17)).toBe(true)
        expect(validUploadSize(3, 31 + 2097168 + 16)).toBe(false)
        expect(validUploadSize(1.5, 100)).toBe(false)
        expect(validUploadSize(0, 100)).toBe(false)
        expect(validUploadSize(2147483648, 2 ** 52)).toBe(false)
        // the largest K, with the fewest bytes it allows, and one more part, which the part
        // number column cannot hold
        expect(validUploadSize(2147483647, 31 + 2147483645 * 2097168 + 17)).toBe(true)
        expect(validUploadSize(2147483648, 31 + 2147483646 * 2097168 + 17)).toBe(false)
        expect(validUploadSize(1, 40.5)).toBe(false)
        expect(validUploadSize(1, '40')).toBe(false)
        expect(validUploadSize('1', 40)).toBe(false)
    })
})

describe('uploading', () => {
    it('uploads an image, then reads it back', async() => {
        const { token } = await account()
        const image = part0(0x01)
        await upload(token, id(1), [image])

        const response = await fetch(`${server.url}/attachments/${id(1)}/parts/0`, { headers: { Authorization: `Bearer ${token}` } })
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(Buffer.from(await response.arrayBuffer())).toEqual(image)

        // never a 304, whatever the request asks
        const again = await fetch(`${server.url}/attachments/${id(1)}/parts/0`, { headers: { Authorization: `Bearer ${token}`, 'If-None-Match': '*' } })
        expect(again.status).toBe(200)
        expect(again.headers.get('etag')).toBe(null)

        expect((await call(token, 'GET', `/attachments/${id(1)}/parts/1`)).status).toBe(404)
        expect((await start(token, id(1), 1, image.length)).body).toEqual({ stored: true })
    })

    it('resumes an upload: start again returns the parts already received', async() => {
        const { token } = await account()
        const parts = [part0(0x02), dataPart(2097168), dataPart(100)]
        const bytes = parts.reduce((sum, part) => sum + part.length, 0)
        expect((await start(token, id(2), 3, bytes)).body).toEqual({ received: [] })
        // a reserved upload is not stored yet, so it cannot be read
        expect((await call(token, 'GET', `/attachments/${id(2)}/parts/0`)).status).toBe(404)
        expect((await put(token, id(2), 2, parts[2])).status).toBe(201)
        expect((await put(token, id(2), 2, parts[2])).status).toBe(200)
        expect((await complete(token, id(2))).body).toEqual({ received: [2] })

        expect((await start(token, id(2), 3, bytes)).body).toEqual({ received: [2] })
        expect((await start(token, id(2), 3, bytes + 1)).status).toBe(409)
        // the same bytes fit two part counts when the last part is short
        expect((await start(token, id(41), 1, 100)).status).toBe(201)
        expect((await start(token, id(41), 2, 100)).status).toBe(409)
        expect((await put(token, id(2), 0, parts[0])).status).toBe(201)
        expect((await put(token, id(2), 1, parts[1])).status).toBe(201)
        expect((await complete(token, id(2))).status).toBe(201)
        expect((await complete(token, id(2))).status).toBe(200)
    })

    it('refuses parts that break the rules', async() => {
        const { token } = await account()
        expect((await start(token, id(3), 2, 31 + 17)).status).toBe(201)
        expect((await put(token, id(3), 0, part0(0x02, 30))).status).toBe(400) // too short
        expect((await put(token, id(3), 1, dataPart(16))).status).toBe(400)
        expect((await put(token, id(3), 2, dataPart(17))).status).toBe(404) // n not below K
        expect((await put(token, id(3), '99999999999', dataPart(17))).status).toBe(404) // any digits
        expect((await call(token, 'GET', `/attachments/${id(3)}/parts/99999999999`)).status).toBe(404)
        expect((await put(token, id(3), '01', dataPart(17))).status).toBe(400)
        expect((await put(token, id(3), 1, dataPart(18))).status).toBe(201)
        expect((await put(token, id(3), 0, part0(0x02, 31))).status).toBe(400) // adds up past B
        expect((await put(token, id(4), 0, part0(0x01))).status).toBe(404) // never started
        expect((await start(token, 'XYZ', 1, 40)).status).toBe(400)
        expect((await start(token, id(5), 1, 2097169)).status).toBe(400)
        expect((await call(token, 'GET', '/attachments/XYZ/parts/0')).status).toBe(400)
        expect((await call(token, 'GET', `/attachments/${id(3)}/parts/01`)).status).toBe(400)
        expect((await put(token, 'XYZ', 0, part0(0x01))).status).toBe(400)
        expect((await complete(token, 'XYZ')).status).toBe(400)
    })

    it('refuses a part larger than the largest and one without a length', async() => {
        const { token } = await account()
        await start(token, id(6), 1, 2097168)
        expect((await put(token, id(6), 0, Buffer.alloc(2097169, 1))).status).toBe(413)
        const chunked = await fetch(`${server.url}/attachments/${id(6)}/parts/0`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
            body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(40)); controller.close() } }),
            duplex: 'half'
        })
        expect(chunked.status).toBe(411)
    })

    it('answers every route with 401 without a valid token', async() => {
        const { token } = await account()
        await upload(token, id(37), [part0(0x01)])
        for(const bad of ['', 'not-a-token']) {
            expect((await start(bad, id(37), 1, 40)).status).toBe(401)
            expect((await put(bad, id(37), 0, part0(0x01))).status).toBe(401)
            expect((await complete(bad, id(37))).status).toBe(401)
            expect((await call(bad, 'GET', `/attachments/${id(37)}/parts/0`)).status).toBe(401)
        }
    })

    it('keeps each account to its own attachments, even under the same id', async() => {
        const mine = await account()
        const other = await account()
        const image = part0(0x01)
        await upload(mine.token, id(38), [image])

        expect((await call(other.token, 'GET', `/attachments/${id(38)}/parts/0`)).status).toBe(404)
        expect((await put(other.token, id(38), 0, part0(0x01))).status).toBe(404)
        expect((await complete(other.token, id(38))).status).toBe(404)

        // the other account's own upload under that id is its own row and object
        const theirs = Buffer.concat([Buffer.from([0x01]), Buffer.alloc(49, 3)])
        expect((await start(other.token, id(38), 1, theirs.length)).body).toEqual({ received: [] })
        expect((await put(other.token, id(38), 0, theirs)).status).toBe(201)
        expect((await complete(other.token, id(38))).status).toBe(201)
        const read = async token => Buffer.from(await (await fetch(`${server.url}/attachments/${id(38)}/parts/0`, { headers: { Authorization: `Bearer ${token}` } })).arrayBuffer())
        expect(await read(mine.token)).toEqual(image)
        expect(await read(other.token)).toEqual(theirs)
    })

    it('answers 403 while the account is unencrypted or switched off', async() => {
        const plain = await account({ encrypted: false })
        expect((await start(plain.token, id(7), 1, 40)).status).toBe(403)
        const off = await account({ limit: null })
        expect((await start(off.token, id(7), 1, 40)).status).toBe(403)
    })

    it('switching an account off refuses every start, and keeps what it stored readable', async() => {
        const { userId, token } = await account()
        await upload(token, id(42), [part0(0x01)])
        await sql`update users set attachments_limit_bytes = null where id = ${userId}`
        expect((await start(token, id(42), 1, 40)).status).toBe(403)
        expect((await call(token, 'GET', `/attachments/${id(42)}/parts/0`)).status).toBe(200)
    })

    it('answers 403 to a start that waited for the lock while the account was switched off', async() => {
        const { userId, token } = await account()
        const started = await whileQueuedOnUser(userId, () => start(token, id(7), 1, 40), async tx => {
            await tx`update users set attachments_limit_bytes = null where id = ${userId}`
        })
        expect(started.status).toBe(403)
    })

    it('gives a request 15 minutes, since a part on a slow phone can take more than Node\'s default of five', () => {
        expect(createServer().requestTimeout).toBe(15 * 60 * 1000)
    })

    it('drops the connection of a part whose bytes stop for a minute, and takes one that arrives slowly', async() => {
        // the minute, shortened to 300 ms for the test
        const setTimeout = net.Socket.prototype.setTimeout
        const asked = []
        const spy = vi.spyOn(net.Socket.prototype, 'setTimeout').mockImplementation(function(ms, ...rest) {
            asked.push(ms)
            return setTimeout.call(this, ms === 60000 ? 300 : ms, ...rest)
        })
        const wait = ms => new Promise(resolve => globalThis.setTimeout(resolve, ms))
        const sendPart = async(attachmentId, pieces) => {
            const socket = net.connect(Number(new URL(server.url).port), '127.0.0.1')
            let answer = ''
            socket.on('data', chunk => {
                answer += chunk
            })
            const closed = new Promise(resolve => socket.on('close', resolve))
            socket.write(`PUT /attachments/${attachmentId}/parts/0 HTTP/1.1\r\nHost: test\r\nAuthorization: Bearer ${token}\r\n`
                + 'Content-Type: application/octet-stream\r\nContent-Length: 40\r\nConnection: close\r\n\r\n')
            for(const piece of pieces) {
                await wait(150)
                socket.write(piece)
            }
            await closed
            return answer
        }
        const { token } = await account()
        try {
            await start(token, id(16), 1, 40)
            expect(await sendPart(id(16), [Buffer.from([0x01])])).toBe('')
            expect(asked).toContain(60000)

            await start(token, id(44), 1, 40)
            const part = part0(0x01)
            expect((await sendPart(id(44), [part.subarray(0, 10), part.subarray(10, 20), part.subarray(20, 30), part.subarray(30)])).split(' ')[1]).toBe('201')
        } finally {
            spy.mockRestore()
        }
    })

    it('answers complete with 404 without an upload and 400 when the parts add up to less than its bytes', async() => {
        const { token } = await account()
        expect((await complete(token, id(19))).status).toBe(404)
        await start(token, id(19), 1, 50)
        expect((await put(token, id(19), 0, part0(0x01, 40))).status).toBe(201)
        expect((await complete(token, id(19))).status).toBe(400)
    })

    it('answers a read with 502 when storage fails or is not set up, and 404 when it lost the part', async() => {
        const { userId, token } = await account()
        await upload(token, id(18), [part0(0x01)])
        const read = () => call(token, 'GET', `/attachments/${id(18)}/parts/0`)
        storage.before = async op => {
            if(op === 'get') {
                throw new Error('B2 down')
            }
        }
        expect((await read()).status).toBe(502)
        storage.before = async() => {}
        storageOn = false
        expect((await read()).status).toBe(502)
        expect((await call(token, 'GET', `/attachments/${id(18)}/parts/1`)).status).toBe(404) // no such part, storage is not asked
        storageOn = true
        storage.objects.delete(`attachments/${userId}/${id(18)}/0`)
        expect((await read()).status).toBe(404)
    })

    it('answers 507 with the limit and use as numbers once the account is full', async() => {
        const { token } = await account({ limit: 2 * 1024 * 1024 })
        await upload(token, id(8), [part0(0x01, 1024 * 1024)])
        expect((await start(token, id(9), 1, 1024 * 1024)).status).toBe(201) // reserved counts too
        const full = await start(token, id(10), 1, 100)
        expect(full.status).toBe(507)
        expect(full.body).toEqual({ limit: 2 * 1024 * 1024, used: 2 * 1024 * 1024 })
    })

    it('counts an attachment being deleted toward the limit until its row is gone', async() => {
        const { userId, token } = await account({ limit: 2 * 1024 * 1024 })
        await upload(token, id(34), [part0(0x01, 1024 * 1024)])
        await sql`update attachments set state = 'deleting' where user_id = ${userId} and id = ${id(34)}`
        expect((await start(token, id(35), 1, 1024 * 1024)).status).toBe(201)
        expect(await start(token, id(36), 1, 100)).toMatchObject({ status: 507, body: { used: 2 * 1024 * 1024 } })
    })

    it('checks a part sent while the B2 settings are not set first, then answers 502', async() => {
        const { token } = await account()
        await upload(token, id(13), [part0(0x01)])
        await start(token, id(14), 1, 40)
        storageOn = false
        expect((await put(token, id(13), 0, part0(0x01))).status).toBe(200) // stored
        expect((await put(token, id(15), 0, part0(0x01))).status).toBe(404) // never started
        expect((await put(token, id(14), 0, part0(0x01))).status).toBe(502)
    })

    it('keeps the part row when the storage write fails, so a retry succeeds', async() => {
        const { userId, token } = await account()
        await start(token, id(11), 1, 40)
        storage.before = async op => {
            if(op === 'put') {
                throw new Error('B2 down')
            }
        }
        expect((await put(token, id(11), 0, part0(0x01))).status).toBe(502)
        const [row] = await sql`select received from attachment_parts where user_id = ${userId} and id = ${id(11)}`
        expect(row.received).toBe(false)
        // a part whose write failed is not listed as received, so the device sends it again
        expect(await complete(token, id(11))).toMatchObject({ status: 409, body: { received: [] } })
        expect((await start(token, id(11), 1, 40)).body).toEqual({ received: [] })
        storage.before = async() => {}
        expect((await put(token, id(11), 0, part0(0x01))).status).toBe(201)
        expect((await complete(token, id(11))).status).toBe(201)
    })

    it('refuses a part not yet received at another size than its row, and takes a retry at the same size', async() => {
        // two writes of different sizes racing would leave the row and the object disagreeing
        const { userId, token } = await account()
        await start(token, id(43), 1, 50)
        storage.before = async op => {
            if(op === 'put') {
                throw new Error('B2 down')
            }
        }
        expect((await put(token, id(43), 0, part0(0x01, 40))).status).toBe(502)
        storage.before = async() => {}
        expect((await put(token, id(43), 0, part0(0x01, 50))).status).toBe(409)
        const [row] = await sql`select size, received from attachment_parts where user_id = ${userId} and id = ${id(43)}`
        expect(row).toEqual({ size: 40, received: false })
        expect(storage.objects.has(`attachments/${userId}/${id(43)}/0`)).toBe(false)
        expect((await put(token, id(43), 0, part0(0x01, 40))).status).toBe(201)
    })

    it('answers 502 to a part whose upload was replaced while it was written', async() => {
        const { userId, token } = await account()
        await start(token, id(12), 1, 40)
        let release
        storage.before = op => op === 'put' ? new Promise(resolve => { release = resolve }) : Promise.resolve()
        const pending = put(token, id(12), 0, part0(0x01))
        while(!release) {
            await new Promise(resolve => setTimeout(resolve, 5))
        }
        await sql`update attachments set upload_id = nextval('attachments_upload_id_seq') where user_id = ${userId} and id = ${id(12)}`
        release()
        expect((await pending).status).toBe(502)
    })

    it('answers 502 to a part whose retry landed first and completed the upload, which stays stored', async() => {
        const { token } = await account()
        await start(token, id(45), 1, 40)
        let release
        storage.before = () => new Promise(resolve => { release = resolve })
        const pending = put(token, id(45), 0, part0(0x01))
        while(!release) {
            await new Promise(resolve => setTimeout(resolve, 5))
        }
        storage.before = async() => {}
        expect((await put(token, id(45), 0, part0(0x01))).status).toBe(201)
        expect((await complete(token, id(45))).status).toBe(201)
        release()
        expect((await pending).status).toBe(502)
        expect((await start(token, id(45), 1, 40)).body).toEqual({ stored: true })
    })
})

describe('notes', () => {
    it('stores the ids a note uses and refuses lists that break the rules', async() => {
        const { token } = await account()
        const push = rows => call(token, 'POST', '/changes', { notes: rows })
        expect((await push([note('a', { attachments: [id(2), id(1)] })])).status).toBe(400)
        expect((await push([note('a', { attachments: [id(1), id(1)] })])).status).toBe(400)
        expect((await push([note('a', { attachments: ['ABC'] })])).status).toBe(400)
        expect((await push([note('a', { attachments: [[id(1)]] })])).status).toBe(400) // reads as the id as text
        expect((await push([note('a', { attachments: id(1) })])).status).toBe(400)
        expect((await push([note('a', { deleted: true, attachments: [id(1)] })])).status).toBe(400)
        expect((await push([{ ...note('a'), attachments: undefined }])).status).toBe(400)
        expect((await push([note('a', { attachments: [id(1), id(2)] })])).status).toBe(200)

        const pulled = await call(token, 'GET', '/changes?since=0')
        expect(pulled.body.notes[0].attachments).toEqual([id(1), id(2)])
        expect(pulled.body.attachmentsEnabled).toBe(true)
    })

    it('replaces the ids when a note that already exists changes', async() => {
        const { token } = await account()
        const push = async rows => (await call(token, 'POST', '/changes', { notes: rows })).body.accepted.notes
        expect(await push([note('a', { attachments: [id(1)] })])).toHaveLength(1)
        expect(await push([note('a', { version: 1, attachments: [id(2)] })])).toHaveLength(1)
        const pulled = await call(token, 'GET', '/changes?since=0')
        expect(pulled.body.notes[0].attachments).toEqual([id(2)])
    })

    it('says whether attachments are on at login', async() => {
        const { userId } = await account({ limit: null })
        const { email } = await findUserById(userId)
        const login = async() => (await fetch(`${server.url}/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password: 'password' })
        })).json()
        expect((await login()).attachmentsEnabled).toBe(false)
        await sql`update users set attachments_limit_bytes = 1048576 where id = ${userId}`
        expect((await login()).attachmentsEnabled).toBe(true)
    })
})

describe('cleanup', () => {
    it('marks unused attachments, deletes them after the retention days, and keeps used ones', async() => withRetentionDays(90, async() => {
            const { userId, token } = await account()
            await upload(token, id(20), [part0(0x01)])
            await upload(token, id(21), [part0(0x01)])
            await call(token, 'POST', '/changes', { notes: [note('n', { attachments: [id(21)] })] })

            await runCleanup({ getStorage, userIds: [userId] })
            const rows = async() => Object.fromEntries((await sql`
                select id, state, unused_since from attachments where user_id = ${userId}
            `).map(row => [row.id, row]))
            expect((await rows())[id(20)].unused_since).not.toBe(null)
            expect((await rows())[id(21)].unused_since).toBe(null)

            await sql`update attachments set unused_since = now() - interval '91 days' where user_id = ${userId}`
            await runCleanup({ getStorage, userIds: [userId] })
            expect((await rows())[id(20)]).toBe(undefined)
            expect(storage.objects.has(`attachments/${userId}/${id(20)}/0`)).toBe(false)
            expect((await rows())[id(21)].state).toBe('stored')
            expect(storage.objects.has(`attachments/${userId}/${id(21)}/0`)).toBe(true)
    }))

    it('clears the mark of an attachment a note uses again, so removing it later waits the retention days again', async() => withRetentionDays(90, async() => {
            const { userId, token } = await account()
            await upload(token, id(29), [part0(0x01)])
            await sql`update attachments set unused_since = now() - interval '91 days' where user_id = ${userId}`
            const push = async rows => (await call(token, 'POST', '/changes', { notes: rows })).body.accepted.notes
            expect(await push([note('n', { attachments: [id(29)] })])).toHaveLength(1)
            await runCleanup({ getStorage, userIds: [userId] })
            expect(await push([note('n', { version: 1, attachments: [] })])).toHaveLength(1)
            await runCleanup({ getStorage, userIds: [userId] })
            const [row] = await sql`select state, unused_since > now() - interval '1 day' as recent from attachments where user_id = ${userId}`
            expect(row).toEqual({ state: 'stored', recent: true })
    }))

    it('gives an unused attachment its retention days again when a start is answered with stored', async() => withRetentionDays(90, async() => {
            const { userId, token } = await account()
            await upload(token, id(58), [part0(0x01)])
            await sql`update attachments set unused_since = now() - interval '91 days' where user_id = ${userId}`
            expect((await start(token, id(58), 1, 40)).body).toEqual({ stored: true })
            await runCleanup({ getStorage, userIds: [userId] })
            const [row] = await sql`select state from attachments where user_id = ${userId}`
            expect(row).toEqual({ state: 'stored' })
    }))

    it('counts only the account\'s own live notes as using an attachment', async() => {
        const mine = await account()
        const other = await account()
        await upload(mine.token, id(46), [part0(0x01)])
        // the same line pasted in another account, and a deleted row, which holds no ids by the
        // rules of a push, so this one is written directly
        await call(other.token, 'POST', '/changes', { notes: [note('n', { attachments: [id(46)] })] })
        await sql`
            insert into notes(user_id, id, title, content, attachments, created, modified, version, seq, deleted)
            values(${mine.userId}, 'gone', '', '', ${sql.array([id(46)], 25)}, '', '', 1, 1, true)
        `
        expect(await runCleanup({ getStorage, userIds: [mine.userId] })).toMatchObject({ marked: 1 })
    })

    it('does not count an upload that is not complete yet as unused', async() => {
        const { userId, token } = await account()
        await start(token, id(47), 1, 40)
        expect(await runCleanup({ getStorage, userIds: [userId] })).toMatchObject({ marked: 0 })
    })

    it('deletes nothing while the B2 settings are not set, and still marks unused attachments', async() => withRetentionDays(90, async() => {
            const { userId, token } = await account()
            for(const n of [48, 49, 50]) {
                await upload(token, id(n), [part0(0x01)])
            }
            await start(token, id(51), 1, 40)
            await sql`update attachments set state = 'deleting' where user_id = ${userId} and id = ${id(48)}`
            await sql`update attachments set unused_since = now() - interval '91 days' where user_id = ${userId} and id = ${id(49)}`
            await sql`update attachments set updated_at = now() - interval '8 days' where user_id = ${userId} and id = ${id(51)}`
            storageOn = false
            expect(await runCleanup({ getStorage, userIds: [userId] })).toEqual({ deleted: 0, failed: 0, marked: 1 })
            expect((await sql`select state from attachments where user_id = ${userId} order by id`).map(row => row.state)).toEqual(['deleting', 'stored', 'stored', 'reserved'])
    }))

    it('leaves a row that another upload replaced while its objects were deleted or before it was marked', async() => withRetentionDays(90, async() => {
            const { userId, token } = await account()
            const replace = tx => tx`update attachments set upload_id = nextval('attachments_upload_id_seq') where user_id = ${userId}`
            await upload(token, id(52), [part0(0x01)])
            await sql`update attachments set unused_since = now() - interval '91 days' where user_id = ${userId}`
            await whileQueuedOnUser(userId, () => runCleanup({ getStorage, userIds: [userId] }), replace)
            expect(await sql`select state from attachments where user_id = ${userId}`).toEqual([{ state: 'stored' }])

            storage.before = () => replace(sql)
            await runCleanup({ getStorage, userIds: [userId] })
            expect(await sql`select state from attachments where user_id = ${userId}`).toEqual([{ state: 'deleting' }])
    }))

    it('keeps a reserved upload that a start or a part resumed after a week idle', async() => {
        const { userId, token } = await account()
        await start(token, id(31), 2, 40 + 17)
        await start(token, id(32), 2, 40 + 17)
        await sql`update attachments set updated_at = now() - interval '8 days' where user_id = ${userId}`
        expect((await start(token, id(31), 2, 40 + 17)).status).toBe(200)
        expect((await put(token, id(32), 1, dataPart(17))).status).toBe(201)
        await runCleanup({ getStorage, userIds: [userId] })
        expect((await sql`select id from attachments where user_id = ${userId} order by id`).map(row => row.id)).toEqual([id(31), id(32)])
    })

    it('deletes reserved uploads idle for a week, including objects of parts never confirmed', async() => {
        const { userId, token } = await account()
        await start(token, id(22), 2, 40 + 17)
        await put(token, id(22), 1, dataPart(17))
        storage.objects.set(`attachments/${userId}/${id(22)}/0`, Buffer.alloc(1)) // a write that landed without its confirmation
        await sql`insert into attachment_parts(user_id, id, n, size) values(${userId}, ${id(22)}, 0, 40)`
        await sql`update attachments set updated_at = now() - interval '8 days' where user_id = ${userId}`

        await runCleanup({ getStorage, userIds: [userId] })
        expect(await sql`select 1 from attachments where user_id = ${userId}`).toHaveLength(0)
        expect([...storage.objects.keys()].filter(key => key.startsWith(`attachments/${userId}/`))).toEqual([])
    })

    it('leaves a deletion whose object delete failed for the next run, which finishes it', async() => withRetentionDays(90, async() => {
            const { userId, token } = await account()
            await upload(token, id(23), [part0(0x01)])
            await sql`update attachments set unused_since = now() - interval '91 days' where user_id = ${userId}`
            storage.before = async op => {
                if(op === 'delete') {
                    throw new Error('B2 down')
                }
            }
            await runCleanup({ getStorage, userIds: [userId] })
            const [row] = await sql`select state from attachments where user_id = ${userId}`
            expect(row.state).toBe('deleting')
            expect((await start(token, id(23), 1, 40)).status).toBe(409)
            expect((await put(token, id(23), 0, part0(0x01))).status).toBe(404)
            expect((await complete(token, id(23))).status).toBe(404)
            expect((await call(token, 'GET', `/attachments/${id(23)}/parts/0`)).status).toBe(404)

            storage.before = async() => {}
            await runCleanup({ getStorage, userIds: [userId] })
            expect(await sql`select 1 from attachments where user_id = ${userId}`).toHaveLength(0)
    }))

    it('does not delete an attachment a note starts using after cleanup chose it', async() => withRetentionDays(90, async() => {
            const { userId, token } = await account()
            await upload(token, id(24), [part0(0x01)])
            await sql`update attachments set unused_since = now() - interval '91 days' where user_id = ${userId}`
            // cleanup has chosen the attachment and waits for the lock, while a push holding it saves a note using it
            await whileQueuedOnUser(userId, () => runCleanup({ getStorage, userIds: [userId] }), async tx => {
                await tx`
                    insert into notes(user_id, id, title, content, attachments, created, modified, version, seq)
                    values(${userId}, 'm', 'title m', 'content m', ${tx.array([id(24)], 25)}, '', '', 1, 1)
                `
            })
            const [row] = await sql`select state from attachments where user_id = ${userId}`
            expect(row.state).toBe('stored')
    }))

    it('does not delete a reserved upload that a part refreshed after cleanup chose it', async() => {
        const { userId, token } = await account()
        await start(token, id(26), 1, 40)
        await sql`update attachments set updated_at = now() - interval '8 days' where user_id = ${userId}`
        // cleanup has chosen the upload and waits for the lock, while a part holding it refreshes the upload
        await whileQueuedOnUser(userId, () => runCleanup({ getStorage, userIds: [userId] }), async tx => {
            await tx`update attachments set updated_at = now() where user_id = ${userId} and id = ${id(26)}`
        })
        expect((await put(token, id(26), 0, part0(0x01))).status).toBe(201)
        expect((await complete(token, id(26))).status).toBe(201)
    })

    it('a run limited to some users leaves every other user\'s rows alone', async() => withRetentionDays(90, async() => {
            const mine = await account()
            const other = await account()
            await upload(mine.token, id(27), [part0(0x01)])
            await upload(other.token, id(27), [part0(0x01)])
            await sql`update attachments set unused_since = now() - interval '91 days' where user_id in (${mine.userId}, ${other.userId})`
            await runCleanup({ getStorage, userIds: [mine.userId] })
            expect(await sql`select 1 from attachments where user_id = ${mine.userId}`).toHaveLength(0)
            expect(await sql`select 1 from attachments where user_id = ${other.userId}`).toHaveLength(1)
    }))

    it('skips a run asked for while one is running', async() => {
        const { userId, token } = await account()
        await upload(token, id(25), [part0(0x01)])
        await sql`update attachments set state = 'deleting' where user_id = ${userId}`
        let release
        storage.before = () => new Promise(resolve => { release = resolve })
        const first = runCleanup({ getStorage, userIds: [userId] })
        while(!release) {
            await new Promise(resolve => setTimeout(resolve, 5))
        }
        storage.before = async() => {}
        expect(await runCleanup({ getStorage, userIds: [userId] })).toEqual({ skipped: true })
        release()
        expect((await first).deleted).toBe(1)
    })
})

describe('operator commands', () => {
    it('reads limits with units and refuses ones too small or too large', () => {
        expect(parseLimit('5 GB')).toBe(5 * 1024 ** 3)
        expect(parseLimit('1048576')).toBe(1048576)
        expect(() => parseLimit('1000')).toThrow('at least 1 MB')
        expect(() => parseLimit('9999999 TB')).toThrow('at most')
        expect(() => parseLimit('1.5 GB')).toThrow()
    })

    it('shows the application key only as set', () => {
        expect(shownValue('b2.applicationKey', 'secret')).toBe('(set)')
        expect(shownValue('b2.applicationKey', undefined)).toBe(undefined)
        expect(shownValue('b2.keyId', 'key')).toBe('key')
    })

    it('refuses to switch an account on without the B2 settings, refuses to unset B2 while an account is on, and checks setting values', async() => {
        // the settings are the database's own, so put back what this test changes
        const before = await sql`select key, value from settings`
        try {
        const { userId } = await account({ limit: null })
        const user = await findUserById(userId)
        // removed directly: other accounts in the database may have attachments on, and then
        // unsetSetting refuses
        await sql`delete from settings where key like 'b2.%'`
        await expect(enableAttachments(user.email, 1048576)).rejects.toThrow('B2 settings')
        await setSetting('b2.keyId', 'k')
        await setSetting('b2.applicationKey', 's')
        await setSetting('b2.bucket', 'b')
        await setSetting('b2.endpoint', 'https://s3.us-west-004.backblazeb2.com')
        await enableAttachments(user.email, 1048576)
        await sql`insert into attachments(user_id, id, parts, size, state) values(${userId}, ${id(39)}, 1, 40, 'reserved')`
        const listed = async() => (await listAttachmentAccounts()).find(row => row.email === user.email)
        expect(await listed()).toEqual({ email: user.email, limit: 1048576, used: 40 })
        await disableAttachments(user.email)
        expect(await listed()).toBe(undefined)
        expect((await findUserById(userId)).attachments_limit_bytes).toBe(null)
        await enableAttachments(user.email, 1048576)
        await sql`delete from attachments where user_id = ${userId}`
        await expect(enableAttachments('nobody@test.invalid', 1048576)).rejects.toThrow('No account')
        await expect(disableAttachments('nobody@test.invalid')).rejects.toThrow('No account')
        await expect(unsetSetting('b2.bucket')).rejects.toThrow('cannot be unset')
        // the retention days are not needed for uploads, so they can go while an account is on
        await unsetSetting('attachments.retentionDays')
        expect(await retentionDays()).toBe(90)
        await expect(unsetSetting('b2.unknown')).rejects.toThrow('Unknown setting')
        await expect(setSetting('attachments.retentionDays', '7.5')).rejects.toThrow('from 7 to 1000000')
        await expect(setSetting('attachments.retentionDays', '6')).rejects.toThrow('from 7 to 1000000')
        await expect(setSetting('attachments.retentionDays', '1000001')).rejects.toThrow('from 7 to 1000000')
        // the largest still works in SQL: an attachment unused for a year survives a run
        await setSetting('attachments.retentionDays', '1000000')
        await sql`insert into attachments(user_id, id, parts, size, state, unused_since) values(${userId}, ${id(30)}, 1, 40, 'stored', now() - interval '365 days')`
        await runCleanup({ getStorage, userIds: [userId] })
        expect(await sql`select 1 from attachments where user_id = ${userId}`).toHaveLength(1)
        await expect(setSetting('b2.keyId', '')).rejects.toThrow('cannot be empty')
        await expect(setSetting('b2.endpoint', 'https://s3.us-west-004.backblazeb2.com/bucket')).rejects.toThrow('must look like')
        // the pattern passes these, and new URL in storage.js refuses them
        await expect(setSetting('b2.endpoint', 'https://s3.us-west-004.backblazeb2.com:99999')).rejects.toThrow('must look like')
        await expect(setSetting('b2.endpoint', 'https://1.2.3.4.5')).rejects.toThrow('must look like')
        // storage.js puts the bucket right after it, so each of these would ask the wrong address
        for(const endpoint of ['https://s3.us-west-004.backblazeb2.com?x', 'https://s3.us-west-004.backblazeb2.com?', 'https://s3.us-west-004.backblazeb2.com#f', 'https://s3.us-west-004.backblazeb2.com#', 'https://u:p@s3.us-west-004.backblazeb2.com', 'https://u@s3.us-west-004.backblazeb2.com', 'https://s3.us-west-004.backblazeb2.com\\x']) {
            await expect(setSetting('b2.endpoint', endpoint)).rejects.toThrow('must look like')
        }
        await setSetting('b2.endpoint', 'http://127.0.0.1:9000')
        await expect(setSetting('b2.unknown', 'x')).rejects.toThrow('Unknown setting')
        // a key typed in the wrong place is not echoed into the error, which may end up in a log
        const swapped = await setSetting('secret-typed-first', 'b2.applicationKey').catch(error => error.message)
        expect(swapped).toContain('Unknown setting')
        expect(swapped).not.toContain('secret-typed-first')
        const unsetSwapped = await unsetSetting('secret-typed-first').catch(error => error.message)
        expect(unsetSwapped).toContain('Unknown setting')
        expect(unsetSwapped).not.toContain('secret-typed-first')
        await sql`update users set attachments_limit_bytes = null where id = ${userId}`
        } finally {
            await sql`delete from settings`
            for(const row of before) {
                await sql`insert into settings(key, value) values(${row.key}, ${row.value})`
            }
        }
    })
})
