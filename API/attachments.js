import express from 'express'
import sql from './sql.js'
import { authCheck } from './middlewares.js'
import { logger } from './logger.js'
import { configuredStorage } from './storage.js'
import { retentionDays } from './settings.js'

// Attachments: encrypted parts the devices upload and read back. The server never sees a key,
// only ids, part counts and sizes. docs/attachments/format.md is the contract for every answer
// here. Uploads are resumable: start, send the parts in any order, complete. A part row is
// written before its object, so deletion always knows which objects may exist, and B2 is only
// ever called with no lock held, so note sync never waits on it.

const PART_MAX = 2097168
const PART0_MIN = 31
const DATA_PART_MIN = 17
const PARTS_MAX = 2147483647
const IDLE_TIMEOUT = 60000
const RESERVED_DAYS = 7

const isId = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)
const objectKey = (userId, id, n) => `attachments/${userId}/${id}/${n}`
// format.md: any decimal digits without a leading zero, -1 otherwise. One past every K answers 404.
const partNumber = value => /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : -1

// the K and B bounds of format.md: every data part but the last is full
export function validUploadSize(parts, bytes) {
    if(!Number.isSafeInteger(parts) || !Number.isSafeInteger(bytes) || parts < 1 || parts > PARTS_MAX) {
        return false
    }
    if(bytes < PART0_MIN || bytes > parts * PART_MAX) {
        return false
    }
    return parts === 1 || bytes >= PART0_MIN + (parts - 2) * PART_MAX + DATA_PART_MIN
}

const lockUser = (sql, userId) => sql`select id from users where id = ${userId} for update`
const receivedParts = async(sql, userId, id) => (await sql`
    select n from attachment_parts where user_id = ${userId} and id = ${id} and received order by n
`).map(row => row.n)

class Answer {
    constructor(status, body = null) {
        this.status = status
        this.body = body
    }
}

async function startUpload(userId, id, parts, bytes) {
    return sql.begin(async sql => {
        // the user row lock, and the switches read under it, so a disable that lands meanwhile counts
        const [user] = await sql`select encrypted, attachments_limit_bytes from users where id = ${userId} for update`
        if(!user.encrypted || user.attachments_limit_bytes === null) {
            return new Answer(403, 'Attachments are not switched on for this account')
        }
        const [row] = await sql`select * from attachments where user_id = ${userId} and id = ${id}`
        if(row?.state === 'stored') {
            // the device counts it as uploaded from now on, though the note naming it may be pushed
            // later, so it gets the full retention days again
            await sql`update attachments set unused_since = null where user_id = ${userId} and id = ${id}`
            return new Answer(200, { stored: true })
        }
        if(row?.state === 'reserved' && row.parts === parts && Number(row.size) === bytes) {
            await sql`update attachments set updated_at = now() where user_id = ${userId} and id = ${id}`
            return new Answer(200, { received: await receivedParts(sql, userId, id) })
        }
        if(row) {
            return new Answer(409, 'Another upload holds this id')
        }

        // compared in SQL as bigint, so no number is rounded on the way
        const [space] = await sql`
            select u.attachments_limit_bytes as limit, coalesce(sum(a.size), 0) as used,
                coalesce(sum(a.size), 0) + ${String(bytes)}::bigint > u.attachments_limit_bytes as full
            from users u left join attachments a on a.user_id = u.id
            where u.id = ${userId}
            group by u.attachments_limit_bytes
        `
        if(space.full) {
            return new Answer(507, { limit: Number(space.limit), used: Number(space.used) })
        }
        await sql`
            insert into attachments(user_id, id, parts, size, state)
            values(${userId}, ${id}, ${parts}, ${String(bytes)}, 'reserved')
        `
        return new Answer(201, { received: [] })
    })
}

async function putPart(userId, id, n, bytes, getStorage) {
    // first under the lock: the part row, so deletion knows the object may exist
    const reserved = await sql.begin(async sql => {
        await lockUser(sql, userId)
        const [row] = await sql`select * from attachments where user_id = ${userId} and id = ${id}`
        if(row?.state === 'stored') {
            return new Answer(200)
        }
        if(row?.state !== 'reserved' || n >= row.parts) {
            return new Answer(404, 'No upload for this part')
        }
        const [part] = await sql`select received, size from attachment_parts where user_id = ${userId} and id = ${id} and n = ${n}`
        if(part?.received) {
            return new Answer(200)
        }
        // A part row keeps the size of the write that made it, so the row and the stored object
        // never disagree when two writes race. A retry has the same size.
        if(part && Number(part.size) !== bytes.length) {
            return new Answer(409, 'This part was started with another size')
        }
        const [{ others }] = await sql`
            select coalesce(sum(size), 0) as others from attachment_parts where user_id = ${userId} and id = ${id} and n <> ${n}
        `
        if(Number(others) + bytes.length > Number(row.size)) {
            return new Answer(400, 'Parts add up to more than the upload\'s bytes')
        }
        await sql`
            insert into attachment_parts(user_id, id, n, size, received) values(${userId}, ${id}, ${n}, ${bytes.length}, false)
            on conflict(user_id, id, n) do nothing
        `
        await sql`update attachments set updated_at = now() where user_id = ${userId} and id = ${id}`
        return { uploadId: row.upload_id }
    })
    if(reserved instanceof Answer) {
        return reserved
    }

    // format.md: the B2-not-set answer comes at the write step, after the checks above
    const storage = await getStorage()
    if(!storage) {
        return new Answer(502, 'Storage is not set up')
    }
    try {
        await storage.put(objectKey(userId, id, n), bytes)
    } catch(error) {
        logger.log({ userId, id, n }, 'part write failed', error.message)
        return new Answer(502, 'Storage write failed')
    }

    return sql.begin(async sql => {
        await lockUser(sql, userId)
        const marked = await sql`
            update attachment_parts p set received = true
            from attachments a
            where p.user_id = ${userId} and p.id = ${id} and p.n = ${n}
                and a.user_id = p.user_id and a.id = p.id and a.state = 'reserved' and a.upload_id = ${reserved.uploadId}
            returning p.n
        `
        return marked.length > 0 ? new Answer(201) : new Answer(502, 'The upload changed while the part was written')
    })
}

async function completeUpload(userId, id) {
    return sql.begin(async sql => {
        await lockUser(sql, userId)
        const [row] = await sql`select * from attachments where user_id = ${userId} and id = ${id}`
        if(row?.state === 'stored') {
            return new Answer(200)
        }
        if(row?.state !== 'reserved') {
            return new Answer(404, 'No upload with this id')
        }
        const [{ count, total }] = await sql`
            select count(*) as count, coalesce(sum(size), 0) as total
            from attachment_parts where user_id = ${userId} and id = ${id} and received
        `
        if(Number(count) < row.parts) {
            return new Answer(409, { received: await receivedParts(sql, userId, id) })
        }
        if(Number(total) !== Number(row.size)) {
            return new Answer(400, 'Parts do not add up to the upload\'s bytes')
        }
        await sql`
            update attachments set state = 'stored', updated_at = now()
            where user_id = ${userId} and id = ${id}
        `
        return new Answer(201)
    })
}

async function storedParts(userId, id) {
    const [row] = await sql`select parts from attachments where user_id = ${userId} and id = ${id} and state = 'stored'`
    return row?.parts ?? null
}

// ---------- routes

const send = (res, answer) => answer.body === null
    ? res.status(answer.status).end()
    : res.status(answer.status).send(answer.body)

// `getStorage` gives the part storage, or null while B2 is not set up
export function attachmentRoutes({ getStorage = configuredStorage } = {}) {
    const router = express.Router()

    router.post('/attachments/:id', authCheck, async(req, res) => {
        const { parts, bytes } = req.body ?? {}
        if(!isId(req.params.id) || !validUploadSize(parts, bytes)) {
            return res.status(400).send('Bad id, parts or bytes')
        }
        send(res, await startUpload(req.user.id, req.params.id, parts, bytes))
    })

    // format.md's order: 411, 413, then 400 for a bad id or n, all before any byte is read
    const checkPartRequest = (req, res, next) => {
        if(req.headers['content-length'] === undefined) {
            return res.status(411).send('Content-Length is required')
        }
        if(Number(req.headers['content-length']) > PART_MAX) {
            return res.status(413).send('Part larger than 2,097,168 bytes')
        }
        if(!isId(req.params.id) || partNumber(req.params.n) < 0) {
            return res.status(400).send('Bad id or part number')
        }
        // A part whose bytes stop for a minute ends with the connection dropped, which clients
        // retry like a network error. Node's request timeout (server.js) caps the whole request.
        req.setTimeout(IDLE_TIMEOUT)
        next()
    }

    // a part body that broke off before its Content-Length, as express.raw reports it: 400
    const partBodyFailed = (error, req, res, next) => error.status && !res.headersSent ? res.status(error.status).send(error.message) : next(error)

    router.put('/attachments/:id/parts/:n', authCheck, checkPartRequest, express.raw({ limit: PART_MAX, type: () => true }), async(req, res) => {
        // the work after the body is not bound by the idle limit
        req.setTimeout(0)
        const n = partNumber(req.params.n)
        const bytes = req.body
        if(!Buffer.isBuffer(bytes) || bytes.length < (n === 0 ? PART0_MIN : DATA_PART_MIN)) {
            return res.status(400).send('Part too short')
        }
        send(res, await putPart(req.user.id, req.params.id, n, bytes, getStorage))
    }, partBodyFailed)

    router.post('/attachments/:id/complete', authCheck, async(req, res) => {
        if(!isId(req.params.id)) {
            return res.status(400).send('Bad id')
        }
        send(res, await completeUpload(req.user.id, req.params.id))
    })

    router.get('/attachments/:id/parts/:n', authCheck, async(req, res) => {
        const n = partNumber(req.params.n)
        if(!isId(req.params.id) || n < 0) {
            return res.status(400).send('Bad id or part number')
        }
        const parts = await storedParts(req.user.id, req.params.id)
        if(parts === null || n >= parts) {
            return res.status(404).send('Not stored')
        }
        const storage = await getStorage()
        if(!storage) {
            return res.status(502).send('Storage is not set up')
        }
        let bytes
        try {
            bytes = await storage.get(objectKey(req.user.id, req.params.id, n))
        } catch(error) {
            logger.log({ userId: req.user.id, id: req.params.id, n }, 'part read failed', error.message)
            return res.status(502).send('Storage read failed')
        }
        if(bytes === null) {
            return res.status(404).send('Not stored')
        }
        // end, not send: send adds an ETag and could answer 304, which format.md never gives
        res.set({ 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length), 'Cache-Control': 'no-store' }).status(200).end(bytes)
    })

    return router
}

// ---------- deletion and cleanup

// Step 2 of a deletion: the objects of every part row, then the rows, only while the row is the
// same deleting one. A failed object delete leaves the rows for the next cleanup.
async function finishDeletion(row, storage) {
    const parts = await sql`select n from attachment_parts where user_id = ${row.user_id} and id = ${row.id}`
    try {
        for(const { n } of parts) {
            await storage.delete(objectKey(row.user_id, row.id, n))
        }
    } catch(error) {
        logger.log({ userId: row.user_id, id: row.id }, 'attachment delete failed, retried at the next cleanup', error.message)
        return false
    }
    await sql`
        delete from attachments
        where user_id = ${row.user_id} and id = ${row.id} and state = 'deleting' and upload_id = ${row.upload_id}
    `
    return true
}

// Step 1: under the user's lock, the rule that chose the row is checked again by `stillDue`, a
// SQL condition on the attachment `a`, and the row is marked deleting.
async function startDeletion(row, stillDue) {
    return sql.begin(async sql => {
        await lockUser(sql, row.user_id)
        const marked = await sql`
            update attachments a set state = 'deleting'
            where a.user_id = ${row.user_id} and a.id = ${row.id} and a.upload_id = ${row.upload_id} and ${stillDue(sql)}
            returning a.user_id, a.id, a.upload_id
        `
        return marked[0] ?? null
    })
}

const unusedCondition = sql => sql`not exists (
    select 1 from notes n where n.user_id = a.user_id and not n.deleted and a.id = any(n.attachments)
)`

let cleanupRunning = false

// Runs at start and every 24 hours (app.js). A run asked for while one is running is skipped. One
// server process runs per database: the deploy stops the old one before starting the new.
export async function runCleanup(options) {
    if(cleanupRunning) {
        return { skipped: true }
    }
    cleanupRunning = true
    try {
        return await cleanup(options)
    } finally {
        cleanupRunning = false
    }
}

// For tests: `userIds` limits the run to those users, since the test database also holds rows
// other tests and a running server own.
async function cleanup({ getStorage = configuredStorage, userIds = null } = {}) {
    const storage = await getStorage()
    const scope = () => userIds === null ? sql`true` : sql`a.user_id = any(${userIds}::int[])`
    const result = { deleted: 0, failed: 0, marked: 0 }
    const finish = async row => {
        if(await finishDeletion(row, storage)) {
            result.deleted++
        } else {
            result.failed++
        }
    }

    if(storage) {
        for(const row of await sql`select user_id, id, upload_id from attachments a where a.state = 'deleting' and ${scope()}`) {
            await finish(row)
        }

        const reservedDue = sql => sql`a.state = 'reserved' and a.updated_at < now() - make_interval(days => ${RESERVED_DAYS})`
        for(const row of await sql`select user_id, id, upload_id from attachments a where ${reservedDue(sql)} and ${scope()}`) {
            const marked = await startDeletion(row, reservedDue)
            if(marked) {
                await finish(marked)
            }
        }
    }

    // marking needs no storage, so it runs even while B2 is not set up
    const marked = await sql`
        update attachments a set unused_since = now()
        where a.state = 'stored' and a.unused_since is null and ${unusedCondition(sql)} and ${scope()}
        returning a.id
    `
    result.marked = marked.length
    await sql`
        update attachments a set unused_since = null
        where a.state = 'stored' and a.unused_since is not null and not (${unusedCondition(sql)}) and ${scope()}
    `

    if(storage) {
        const days = await retentionDays()
        const unusedDue = sql => sql`a.state = 'stored' and a.unused_since < now() - make_interval(days => ${days}) and ${unusedCondition(sql)}`
        for(const row of await sql`select user_id, id, upload_id from attachments a where ${unusedDue(sql)} and ${scope()}`) {
            const marked = await startDeletion(row, unusedDue)
            if(marked) {
                await finish(marked)
            }
        }
    }

    return result
}
