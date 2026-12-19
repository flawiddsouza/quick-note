// An in-memory stand-in for the API with the rules of API/sync.js, API/routes.js and
// API/attachments.js, reached through fetch, so the sync module and the attachment queue can be
// tested without Docker. The end-to-end suite runs the same scenarios against the real server
// (test/scenarios.js, test/attachment-scenarios.js).
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const text = (status, body) => new Response(body, { status, headers: { 'content-type': 'text/plain' } })
const empty = (status, headers = {}) => new Response(null, { status, headers })

const fail = (message, status = 400) => {
    const error = new Error(message)
    error.status = status
    throw error
}

// the bounds of docs/attachments/format.md, as API/attachments.js checks them
const PART_MAX = 2097168
const PART0_MIN = 31
const DATA_PART_MIN = 17
const PARTS_MAX = 2147483647
const isAttachmentId = value => /^[0-9a-f]{32}$/.test(value)
const partNumber = value => /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : -1

function validUploadSize(parts, bytes) {
    if(!Number.isSafeInteger(parts) || !Number.isSafeInteger(bytes) || parts < 1 || parts > PARTS_MAX) {
        return false
    }
    if(bytes < PART0_MIN || bytes > parts * PART_MAX) {
        return false
    }
    return parts === 1 || bytes >= PART0_MIN + (parts - 2) * PART_MAX + DATA_PART_MIN
}

// what the API checks of a start before any lock: { parts, bytes }
function checkStart(id, { parts, bytes } = {}) {
    if(!isAttachmentId(id) || !validUploadSize(parts, bytes)) {
        fail('Bad id, parts or bytes')
    }
    return { parts, bytes }
}

// what the API checks of a part before any lock: { n, bytes }
function checkPart(id, nText, raw) {
    // fetch sends a stream body in chunks, without Content-Length
    if(raw instanceof ReadableStream) {
        fail('Content-Length is required', 411)
    }
    const bytes = raw === undefined || raw === null ? new Uint8Array(0) : typeof raw === 'string' ? new TextEncoder().encode(raw) : new Uint8Array(raw)
    if(bytes.length > PART_MAX) {
        fail('Part larger than 2,097,168 bytes', 413)
    }
    const n = partNumber(nText)
    if(!isAttachmentId(id) || n < 0) {
        fail('Bad id or part number')
    }
    if(bytes.length < (n === 0 ? PART0_MIN : DATA_PART_MIN)) {
        fail('Part too short')
    }
    return { n, bytes }
}

const receivedParts = row => [...row.partRows.entries()].filter(([, part]) => part.received).map(([n]) => n).sort((a, b) => a - b)

export class FakeServer {
    constructor({ url = 'http://fake.test', pageSize = 500 } = {}) {
        this.url = url
        this.pageSize = pageSize
        this.users = new Map()
        this.tokens = new Map()
        this.requests = []
        this.delay = () => Promise.resolve()
    }

    install() {
        const original = globalThis.fetch
        this.uninstall = () => { globalThis.fetch = original }
        globalThis.fetch = async(input, init = {}) => {
            const url = String(input)
            if(!url.startsWith(this.url)) {
                return original(input, init)
            }
            return this.handle(url.slice(this.url.length), init)
        }
    }

    async handle(path, init) {
        const [pathname, query = ''] = path.split('?')
        const method = init.method ?? 'GET'
        // every body is JSON but a part's, which the route gets as the bytes that came. A body that
        // is not JSON gets the API's 400, as Express's JSON parser answers it
        let body = {}
        try {
            body = typeof init.body === 'string' && init.body !== '' ? JSON.parse(init.body) : {}
        } catch {
            this.requests.push({ method, pathname, body: init.body })
            return text(400, 'Malformed JSON')
        }
        this.requests.push({ method, pathname, body })
        await this.delay(pathname, method)

        try {
            const token = init.headers?.Authorization?.slice(7)
            const result = this.route(method, pathname, new URLSearchParams(query), body, token, init.body)
            return result instanceof Response ? result : typeof result === 'string' ? text(200, result) : json(200, result)
        } catch(e) {
            return text(e.status ?? 400, e.message)
        }
    }

    userOf(token) {
        return this.tokens.get(token) ?? fail('Invalid bearer token provided', 401)
    }

    userByEmail(email) {
        return this.users.get(email) ?? fail('User not found')
    }

    login(user) {
        const token = `token-${user.email}-${this.tokens.size}`
        this.tokens.set(token, user)
        return { token, encrypted: user.encrypted, attachmentsEnabled: user.attachmentsLimit !== null, wrappedKey: user.encryption?.wrappedKey ?? null }
    }

    // what npm run attachments enable and disable do: the account's limit in bytes, null while off
    enableAttachments(email, limit) {
        this.userByEmail(email).attachmentsLimit = limit
    }

    disableAttachments(email) {
        this.userByEmail(email).attachmentsLimit = null
    }

    route(method, path, query, body, token, raw) {
        const attachmentAnswer = this.attachmentRoute(method, path, body, token, raw)
        if(attachmentAnswer) {
            return attachmentAnswer
        }

        if(method === 'POST' && path === '/register') {
            if(this.users.has(body.email)) {
                fail('Email already registered')
            }
            const user = {
                email: body.email, password: body.password, encrypted: Boolean(body.encryption), encryption: body.encryption ?? null,
                seq: 0, categories: new Map(), notes: new Map(), attachmentsLimit: null, attachments: new Map()
            }
            this.users.set(body.email, user)
            return this.login(user)
        }

        if(method === 'POST' && path === '/salt') {
            const user = this.userByEmail(body.email)
            return { encrypted: user.encrypted, salt: user.encryption?.salt ?? null }
        }

        if(method === 'POST' && path === '/login') {
            const user = this.userByEmail(body.email)
            return user.password === body.password ? this.login(user) : fail('Invalid password')
        }

        if(method === 'POST' && path === '/change-password') {
            const user = this.userOf(token)
            if(user.password !== body.currentPassword) {
                fail('Invalid current password')
            }
            if(user.encrypted && !body.encryption) {
                fail('encryption field is required')
            }
            user.password = body.newPassword
            if(user.encrypted) {
                user.encryption = { ...user.encryption, ...body.encryption }
            }
            return 'Password changed'
        }

        if(method === 'POST' && path === '/recovery') {
            const user = this.userByEmail(body.email)
            if(!user.encrypted) {
                fail('Account has no recovery phrase')
            }
            return { recoverySalt: user.encryption.recoverySalt, recoveryWrappedKey: user.encryption.recoveryWrappedKey }
        }

        if(method === 'POST' && path === '/reset-password') {
            const user = this.userByEmail(body.email)
            if(!user.encrypted || user.encryption.recoveryPassword !== body.recoveryPassword) {
                fail('Invalid recovery phrase')
            }
            user.password = body.password
            user.encryption = { ...user.encryption, ...body.encryption }
            return 'Password reset'
        }

        if(method === 'POST' && path === '/recovery-phrase') {
            const user = this.userOf(token)
            if(!user.encrypted) {
                fail('Account is not encrypted')
            }
            user.encryption = { ...user.encryption, recoverySalt: body.recoverySalt, recoveryWrappedKey: body.recoveryWrappedKey, recoveryPassword: body.recoveryPassword }
            return 'Recovery phrase set'
        }

        if(method === 'GET' && path === '/changes') {
            return this.pull(this.userOf(token), Number(query.get('since') ?? 0))
        }

        if(method === 'POST' && path === '/changes') {
            return this.push(this.userOf(token), body)
        }

        if(method === 'POST' && path === '/encrypt') {
            return this.encrypt(this.userOf(token), body)
        }

        fail('Not found', 404)
    }

    pull(user, since) {
        const after = rows => [...rows.values()].filter(row => row.seq > since).sort((a, b) => a.seq - b.seq)
        const categories = after(user.categories)
        const notes = after(user.notes)
        const more = notes.length > this.pageSize
        const page = notes.slice(0, this.pageSize)
        const seq = more ? page[page.length - 1].seq : user.seq
        return { seq, more, encrypted: user.encrypted, attachmentsEnabled: user.attachmentsLimit !== null, categories: categories.filter(row => row.seq <= seq), notes: page }
    }

    // ---------- attachments, as API/attachments.js answers them, with the parts held in memory
    // in place of B2. Cleanup and the deleting state are not here.

    // the answer to an attachment route, or null for a path that is none
    attachmentRoute(method, path, body, token, raw) {
        let match
        if((match = /^\/attachments\/([^/]+)$/.exec(path)) && method === 'POST') {
            return this.startUpload(this.userOf(token), match[1], body)
        }
        if((match = /^\/attachments\/([^/]+)\/parts\/([^/]+)$/.exec(path))) {
            if(method === 'PUT') {
                return this.putPart(this.userOf(token), match[1], match[2], raw)
            }
            if(method === 'GET') {
                return this.getPart(this.userOf(token), match[1], match[2])
            }
        }
        if((match = /^\/attachments\/([^/]+)\/complete$/.exec(path)) && method === 'POST') {
            return this.completeUpload(this.userOf(token), match[1])
        }
        return null
    }

    // The refusal the API gives an attachment request before it reads the account, such as a
    // start whose bytes cannot fit its parts or a part over the size limit, or null. A test that
    // answers a request its own way asks this first, so a wrong request still fails the test.
    refusalBeforeLookup(path, init) {
        const method = init.method ?? 'GET'
        try {
            let match
            if(method === 'POST' && (match = /^\/attachments\/([^/]+)$/.exec(path))) {
                checkStart(match[1], JSON.parse(init.body))
            } else if(method === 'PUT' && (match = /^\/attachments\/([^/]+)\/parts\/([^/]+)$/.exec(path))) {
                checkPart(match[1], match[2], init.body)
            }
            return null
        } catch(e) {
            return text(e.status ?? 400, e.message)
        }
    }

    startUpload(user, id, body) {
        const { parts, bytes } = checkStart(id, body)
        if(!user.encrypted || user.attachmentsLimit === null) {
            fail('Attachments are not switched on for this account', 403)
        }
        const row = user.attachments.get(id)
        if(row?.state === 'stored') {
            return json(200, { stored: true })
        }
        if(row?.state === 'reserved' && row.parts === parts && row.size === bytes) {
            return json(200, { received: receivedParts(row) })
        }
        if(row) {
            fail('Another upload holds this id', 409)
        }
        const used = [...user.attachments.values()].reduce((sum, other) => sum + other.size, 0)
        if(used + bytes > user.attachmentsLimit) {
            return json(507, { limit: user.attachmentsLimit, used })
        }
        user.attachments.set(id, { parts, size: bytes, state: 'reserved', partRows: new Map() })
        return json(201, { received: [] })
    }

    putPart(user, id, nText, raw) {
        const { n, bytes } = checkPart(id, nText, raw)
        const row = user.attachments.get(id)
        if(row?.state === 'stored') {
            return empty(200)
        }
        if(row?.state !== 'reserved' || n >= row.parts) {
            fail('No upload for this part', 404)
        }
        const existing = row.partRows.get(n)
        if(existing?.received) {
            return empty(200)
        }
        // a part row not yet received keeps the size of the write that made it
        if(existing && existing.size !== bytes.length) {
            fail('Part was started with another size', 409)
        }
        const others = [...row.partRows.entries()].reduce((sum, [other, part]) => other === n ? sum : sum + part.size, 0)
        if(others + bytes.length > row.size) {
            fail('Parts add up to more than the upload\'s bytes')
        }
        row.partRows.set(n, { size: bytes.length, received: true, bytes })
        return empty(201)
    }

    completeUpload(user, id) {
        if(!isAttachmentId(id)) {
            fail('Bad id')
        }
        const row = user.attachments.get(id)
        if(row?.state === 'stored') {
            return empty(200)
        }
        if(row?.state !== 'reserved') {
            fail('No upload with this id', 404)
        }
        const received = receivedParts(row)
        if(received.length < row.parts) {
            return json(409, { received })
        }
        const total = received.reduce((sum, n) => sum + row.partRows.get(n).size, 0)
        if(total !== row.size) {
            fail('Parts do not add up to the upload\'s bytes')
        }
        row.state = 'stored'
        return empty(201)
    }

    getPart(user, id, nText) {
        const n = partNumber(nText)
        if(!isAttachmentId(id) || n < 0) {
            fail('Bad id or part number')
        }
        const row = user.attachments.get(id)
        if(row?.state !== 'stored' || n >= row.parts) {
            fail('Not stored', 404)
        }
        return new Response(row.partRows.get(n).bytes, { status: 200, headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } })
    }

    push(user, { categories = [], notes = [] }) {
        // as API/sync.js: every note row carries the attachment ids it uses, sorted, none on a deleted row
        const attachmentList = row => Array.isArray(row.attachments) && (!row.deleted || row.attachments.length === 0)
            && row.attachments.every((id, index) => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) && (index === 0 || row.attachments[index - 1] < id))
        if(!notes.every(attachmentList)) {
            fail('Invalid rows')
        }
        const before = user.seq
        const accepted = { categories: [], notes: [] }
        const rejected = { categories: [], notes: [] }

        // a row the server never had comes back as an empty tombstone at version 0, as
        // missingCategory and missingNote in API/sync.js, with nothing taken from the pushed row
        const missing = {
            categories: id => ({ id, name: '', created: '', modified: '', version: 0, seq: 0, deleted: true }),
            notes: id => ({ id, categoryId: null, title: '', content: '', attachments: [], created: '', modified: '', version: 0, seq: 0, deleted: true })
        }
        const write = (table, rows, kind) => {
            for(const row of rows) {
                const current = table.get(row.id)
                if((current?.version ?? 0) !== row.version) {
                    rejected[kind].push(current ?? missing[kind](row.id))
                    continue
                }
                const version = row.version + 1
                const seq = ++user.seq
                table.set(row.id, { ...row, version, seq })
                accepted[kind].push({ id: row.id, version, seq })
            }
        }
        write(user.categories, categories, 'categories')
        write(user.notes, notes, 'notes')

        return { seq: user.seq, before, accepted, rejected }
    }

    encrypt(user, { password, encryption, categories = [], notes = [] }) {
        if(user.encrypted) {
            fail('Already encrypted')
        }
        const live = table => [...table.values()].filter(row => !row.deleted)
        const matches = (table, rows) => rows.length === live(table).length && rows.every(row => table.get(row.id)?.version === row.version && !table.get(row.id).deleted)
        if(!matches(user.categories, categories) || !matches(user.notes, notes)) {
            fail('Out of date', 409)
        }

        for(const row of categories) {
            const current = user.categories.get(row.id)
            user.categories.set(row.id, { ...current, name: row.name, version: current.version + 1, seq: ++user.seq })
        }
        for(const row of notes) {
            const current = user.notes.get(row.id)
            user.notes.set(row.id, { ...current, title: row.title, content: row.content, version: current.version + 1, seq: ++user.seq })
        }
        user.encrypted = true
        user.password = password
        user.encryption = encryption
        return { seq: user.seq }
    }
}
