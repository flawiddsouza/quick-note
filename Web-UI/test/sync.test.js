import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import * as sync from '../src/sync'
import * as account from '../src/account'
import { db, getItem, setItem } from '../src/db'
import { note, category, realisticNote, ids, titles, startClient, loginClient, otherDevice, until } from './helpers'
import { FakeServer } from './fake-server'
import { syncScenarios } from './scenarios'
import { attachmentScenarios } from './attachment-scenarios'
import { legacyDocumentBytes, legacyDocumentContents } from './fixtures/legacy-document'
import { setActivePinia, createPinia } from 'pinia'
import { useStore } from '../src/store'
import * as attachmentsRemote from '../src/attachments/remote'

const server = new FakeServer()
const vectorKey = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8' // format.md's image vector

beforeAll(() => server.install())
afterAll(() => {
    sync.stop()
    server.uninstall()
})

describe('on the device', () => {
    let client

    beforeEach(async() => {
        client = await startClient()
    })

    it('starts empty and publishes every save and delete as plain rows', async() => {
        expect(client.latest()).toEqual({ categories: [], notes: [] })

        await sync.saveCategory(category('c1'))
        await sync.saveNote(note('n1', { categoryId: 'c1', content: 'x'.repeat(1000) }))
        expect(client.latest().categories).toEqual([category('c1')])
        expect(client.latest().notes).toEqual([{ id: 'n1', categoryId: 'c1', title: 'title n1', snippet: 'x'.repeat(300), created: note('n1').created, modified: note('n1').modified }])
        expect(await sync.getContent('n1')).toBe('x'.repeat(1000))

        await sync.saveNote(note('n1', { title: 'edited' }))
        expect(titles(client.latest().notes)).toEqual({ n1: 'edited' })

        await sync.deleteNote('n1')
        expect(client.latest().notes).toEqual([])
        await sync.deleteCategory('c1')
        expect(client.latest().categories).toEqual([])
    })

    it('shows the rows from last time at once on the next start', async() => {
        await sync.save({ categories: [category('c1')], notes: Array.from({ length: 50 }, (_, index) => realisticNote(`n${index}`, index)) })

        await sync.stop()
        const states = []
        await sync.start({ onChange: state => states.push(state), onConnection: () => {}, onLocked: () => {}, onSyncFailed: () => {} })
        expect(states.length).toBe(1)
        expect(states[0].notes.length).toBe(50)
        expect(states[0].categories).toEqual([category('c1')])
        expect(await sync.getContent('n3')).toBe(realisticNote('n3', 3).content)
    })

    it('deleting a category deletes the notes in it', async() => {
        await sync.saveCategory(category('c1'))
        await sync.save({ notes: [note('in', { categoryId: 'c1' }), note('out')] })
        await sync.deleteCategory('c1')
        expect(ids(client.latest().notes)).toEqual(['out'])
    })

    it('reads every text once for a search and keeps them', async() => {
        await sync.save({ notes: [note('a', { content: 'apple pie' }), note('b', { content: 'banana bread' })] })
        expect(sync.contentOf('a')).toBe('apple pie')

        await sync.stop()
        await sync.start({ onChange: () => {}, onConnection: () => {}, onLocked: () => {}, onSyncFailed: () => {} })
        expect(sync.contentOf('a')).toBeUndefined()
        const contents = await sync.loadContents()
        expect([...contents.entries()].sort()).toEqual([['a', 'apple pie'], ['b', 'banana bread']])
        expect(sync.contentOf('b')).toBe('banana bread')
    })

    it('turns the document of the build before rows into rows once', async() => {
        await setItem('automergeDoc', legacyDocumentBytes)
        await setItem('automergeSyncState', new Uint8Array([1]))
        await setItem('clientId', 'old')

        await sync.stop()
        const states = []
        await sync.start({ onChange: state => states.push(state), onConnection: () => {}, onLocked: () => {}, onSyncFailed: () => {} })

        const latest = states[states.length - 1]
        expect(latest.categories).toEqual(legacyDocumentContents.categories)
        expect(latest.notes.map(({ snippet, ...row }) => row)).toEqual(legacyDocumentContents.notes.map(({ content, ...row }) => row))
        expect(await sync.getContent(legacyDocumentContents.notes[0].id)).toBe(legacyDocumentContents.notes[0].content)
        for(const key of ['automergeDoc', 'automergeSyncState', 'clientId']) {
            expect(await getItem(key)).toBeUndefined()
        }
        // marked as this device's own, unsynced rows
        expect((await db.notes.toArray()).every(row => row.dirty === 1 && row.version === 0)).toBe(true)
    })

    it('wipes everything on reset', async() => {
        await sync.saveNote(note('n1'))
        await setItem('seq', 5)
        await sync.reset()
        expect(client.latest()).toEqual({ categories: [], notes: [] })
        expect(await db.contents.count()).toBe(0)
        expect(await getItem('seq')).toBeUndefined()
    })

    it('deletes the attachments on logout and tells the other tabs to stop and reload', async() => {
        await db.attachments.put({ id: 'a'.repeat(32), parts: 1, size: 1, viewedAt: 0, triedAt: null, upload: 'queued' })
        await db.attachmentParts.put({ id: 'a'.repeat(32), n: 0, bytes: new Uint8Array(1) })
        const otherTab = new BroadcastChannel('quick-note')
        const heard = []
        otherTab.onmessage = event => heard.push(event.data)
        try {
            await sync.clearForLogout()
            await until(() => heard.includes('logout'), 'the other tab to hear of the logout')
        } finally {
            otherTab.close()
        }
        expect(await db.attachments.count()).toBe(0)
        expect(await db.attachmentParts.count()).toBe(0)
    })

    it('never puts an attachment\'s key in a note\'s snippet', async() => {
        await sync.saveNote(note('n1', { content: `![photo](att:${vectorKey})\nafter` }))
        expect(client.latest().notes[0].snippet).toBe('[attachment]\nafter')
    })

    it('never matches a search against an attachment\'s key', async() => {
        setActivePinia(createPinia())
        const store = useStore()
        await sync.saveNote(note('n1', { title: `inline att:${vectorKey}`, content: `![photo](att:${vectorKey})\nafter` }))
        await sync.loadContents()
        store.applyRows({ categories: [], notes: client.latest().notes })
        store.search = vectorKey.slice(0, 8).toLowerCase()
        expect(store.filteredNotes).toEqual([])
        store.search = 'after'
        expect(ids(store.filteredNotes)).toEqual(['n1'])
    })
})

describe('against the in-memory server', () => {
    syncScenarios({ apiUrl: server.url, nudged: condition => sync.sync().then(() => until(condition)) })

    it('stores a pulled page in a few database transactions, not one or more per note', async() => {
        const user = { email: 'transactions@test.invalid', password: 'password' }
        await fetch(`${server.url}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(user) })
        await (await otherDevice(server.url, user)).push({ notes: Array.from({ length: 200 }, (_, index) => realisticNote(`n${index}`, index)) })
        const client = await startClient()
        // counts every transaction the app opens, its own and Dexie's for a lone get or put. Dexie
        // builds its layers when the database opens, hence the reopening.
        let transactions = 0
        const counter = { stack: 'dbcore', name: 'count', create: down => ({ ...down, transaction: (...args) => { transactions++; return down.transaction(...args) } }) }
        db.close()
        db.use(counter)
        await db.open()
        try {
            await loginClient(server.url, user)
        } finally {
            db.close()
            db.unuse(counter)
            await db.open()
        }
        expect(client.latest().notes.length).toBe(200)
        expect(transactions).toBeLessThan(30)
    })
})

describe('attachments against the in-memory server', () => {
    attachmentScenarios({
        apiUrl: server.url,
        enableAttachments: async(email, limit) => server.enableAttachments(email, limit),
        disableAttachments: async email => server.disableAttachments(email)
    })
})

describe('the store', () => {
    const user = { email: 'store@test.invalid', password: 'password' }
    let store

    beforeAll(async() => {
        await fetch(`${server.url}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(user) })
        account.configure(server.url)
    })

    beforeEach(async() => {
        await startClient()
        setActivePinia(createPinia())
        store = useStore()
    })

    afterEach(() => { server.delay = () => Promise.resolve() })

    it.each(['logout', 'resetApplication'])('ignores a login answered after %s, which would sign the device back in', async leave => {
        Object.assign(store.settings, user)
        let release
        server.delay = path => path === '/login' ? new Promise(resolve => { release = resolve }) : Promise.resolve()
        const login = store.login()
        await until(() => release !== undefined, 'the login to be in flight')
        const leaving = store[leave]()
        release()
        await Promise.all([login, leaving])
        expect(store.token).toBe(null)
        expect(store.settings.email).toBe('')
    })

    it('tells attachments why it has no session: signing in at start, offline, signing in again once the token is refused, signed out', async() => {
        await sync.stop()
        await setItem('settings', { email: user.email, password: user.password })
        // the window, which Node lacks, so the test can say the connection came back
        const window = new EventTarget()
        vi.stubGlobal('window', window)
        // The store's own server address goes to the in-memory server, and each sign in waits until
        // the test lets it reach it or fail
        const original = globalThis.fetch
        const logins = []
        globalThis.fetch = (input, init) => {
            const path = /\/(salt|login|attachments\/.*)$/.exec(String(input))?.[0]
            // a sign in's first request
            if(path === '/salt') {
                return new Promise((resolve, reject) => logins.push({ reach: () => resolve(original(`${server.url}/salt`, init)), fail: () => reject(new TypeError('Failed to fetch')) }))
            }
            return original(path ? `${server.url}${path}` : input, init)
        }
        const why = attachmentsRemote.whyNoSession
        try {
            const loading = store.loadDB()
            await until(() => logins.length === 1, 'the sign in at start')
            expect(why()).toBe('signingIn')
            logins[0].fail()
            await loading
            expect(why()).toBe('offline')

            // the connection comes back: a sign in starts at once, not at the retry 5 seconds later
            window.dispatchEvent(new Event('online'))
            await vi.waitFor(() => expect(logins).toHaveLength(2), { timeout: 2000 })
            expect(why()).toBe('offline')
            logins[1].reach()
            await until(() => why() === null, 'the session')

            // the server refuses the token: attachments wait for the sign in that starts
            store.token = 'refused'
            store.updateAttachmentSession()
            const key = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8'
            await expect(attachmentsRemote.loadHead(key, 'a'.repeat(32))).rejects.toMatchObject({ problem: 'signingIn' })
            expect(why()).toBe('signingIn')
            await until(() => logins.length === 3, 'the sign in after the refusal')
            logins[2].reach()
            await until(() => why() === null, 'the session again')

            await store.logout({ clear: false })
            expect(why()).toBe('signedOut')
        } finally {
            globalThis.fetch = original
            vi.unstubAllGlobals()
            await store.logout({ clear: false })
        }
    })

    it('takes no more changes into a note once Back is saving it, and saves it once', async() => {
        store.note = { title: '', content: '' }
        const { note: opened } = store
        Object.assign(store.noteCopy, { title: 'new', content: 'text' })
        expect(store.isOpen(opened)).toBe(true)

        const leaving = store.goBack()
        expect(store.isOpen(opened)).toBe(false) // a file read by now is told "The note was closed"
        await Promise.all([leaving, store.goBack()])
        expect(await db.notes.count()).toBe(1)
        expect(store.note).toBe(null)

        store.note = { title: '', content: '' }
        expect(store.isOpen(store.note)).toBe(true)
    })
})

describe('requests in flight', () => {
    let client
    const user = { email: 'timing@test.invalid', password: 'password' }

    beforeAll(async() => {
        await fetch(`${server.url}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(user) })
    })

    beforeEach(async() => {
        client = await startClient()
        server.delay = () => Promise.resolve()
    })

    it('keeps a note edited while its push is out dirty and pushes the edit next', async() => {
        await loginClient(server.url, user)
        await sync.saveNote(note('n', { title: 'first' }))

        // the request is held so the edit lands while it is in flight
        let release
        server.delay = (path, method) => method === 'POST' && path === '/changes' ? new Promise(resolve => { release = resolve }) : Promise.resolve()
        const syncing = sync.sync()
        await until(() => release !== undefined, 'the push to be in flight')
        await sync.saveNote(note('n', { title: 'second' }))
        server.delay = () => Promise.resolve()
        release()
        await syncing

        const other = await otherDevice(server.url, user)
        expect(other.note('n').title).toBe('second')
        expect(other.note('n').version).toBe(2)
        expect((await db.notes.get('n')).dirty).toBe(0)
    })

    it('pushes a change made while offline once the server is back', async() => {
        await loginClient(server.url, user)
        server.delay = () => { throw new Error('offline') }
        await sync.saveNote(note('offline', { title: 'typed offline' }))
        await sync.sync()
        expect(client.failures.length).toBe(1)
        expect((await db.notes.get('offline')).dirty).toBe(1)

        server.delay = () => Promise.resolve()
        await sync.sync()
        expect((await otherDevice(server.url, user)).note('offline').title).toBe('typed offline')
    })

    it('writes a changed row again as new when the server no longer has it', async() => {
        await loginClient(server.url, user)
        await sync.saveNote(note('lost', { title: 'first' }))
        await sync.sync()
        server.users.get(user.email).notes.delete('lost')

        await sync.saveNote(note('lost', { title: 'edited after the loss' }))
        await sync.sync()
        const other = await otherDevice(server.url, user)
        expect(other.note('lost')).toMatchObject({ title: 'edited after the loss', version: 1, deleted: false })
        expect((await db.notes.get('lost')).dirty).toBe(0)
    })

    it('writes nothing from a pull answered after another tab logged out and cleared the device', async() => {
        await loginClient(server.url, user)
        await (await otherDevice(server.url, user)).saveNote(note('late', { title: 'pulled late' }))

        let release
        server.delay = (path, method) => method === 'GET' && path === '/changes' ? new Promise(resolve => { release = resolve }) : Promise.resolve()
        const syncing = sync.sync()
        await until(() => release !== undefined, 'the pull to be in flight')
        // what the other tab's logout does to the shared database, while this tab's session stays
        await db.transaction('rw', db.store, db.categories, db.notes, db.contents, db.bases, async() => {
            for(const table of [db.categories, db.notes, db.contents, db.bases]) {
                await table.clear()
            }
            await db.store.delete('account')
        })
        server.delay = () => Promise.resolve()
        release()
        await syncing

        expect(await db.notes.get('late')).toBeUndefined()
        expect(await db.contents.get('late')).toBeUndefined()
    })

    it('stores no sync position from a push answered after another tab logged out and cleared the device', async() => {
        // a new account, so the push starts from seq 0, the value a cleared device reads
        const fresh = { email: 'fresh-push@test.invalid', password: 'password' }
        await fetch(`${server.url}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fresh) })
        await loginClient(server.url, fresh)

        let release
        server.delay = (path, method) => method === 'POST' && path === '/changes' ? new Promise(resolve => { release = resolve }) : Promise.resolve()
        await sync.saveNote(note('pushed late'))
        const syncing = sync.sync()
        await until(() => release !== undefined, 'the push to be in flight')
        await db.transaction('rw', db.store, db.categories, db.notes, db.contents, db.bases, async() => {
            for(const table of [db.categories, db.notes, db.contents, db.bases]) {
                await table.clear()
            }
            await db.store.delete('seq')
            await db.store.delete('account')
        })
        server.delay = () => Promise.resolve()
        release()
        await syncing

        expect(await getItem('seq')).toBeUndefined()
    })

    it('pushes the ids of the attachments a note uses, and none for a deleted note', async() => {
        const key = vectorKey
        await loginClient(server.url, user)
        await sync.saveNote(note('with attachment', { content: `text\n![a](att:${key})\nmore` }))
        await sync.sync()
        expect(server.users.get(user.email).notes.get('with attachment').attachments).toEqual(['7dcb09b177f7686afe57b0b539668943'])

        await sync.deleteNote('with attachment')
        await sync.sync()
        expect(server.users.get(user.email).notes.get('with attachment')).toMatchObject({ deleted: true, attachments: [] })
    })

    it('does not sync without a session', async() => {
        server.requests.length = 0
        await sync.saveNote(note('local'))
        await sync.sync()
        expect(server.requests).toEqual([])
    })
})
