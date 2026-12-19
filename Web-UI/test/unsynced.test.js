// The warnings before logging out of an encrypted account or resetting the app: each counts the
// changes that have not synced, which logging out loses, checked by logging out and back in.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import * as sync from '../src/sync'
import * as account from '../src/account'
import { db } from '../src/db'
import { useStore } from '../src/store'
import { logoutDialog, resetDialog, uploadStatus } from '../src/unsynced'
import { notUploaded } from '../src/attachments/local'
import { note, category, ids, titles, startClient, loginClient, until } from './helpers'
import { FakeServer } from './fake-server'

const server = new FakeServer({ url: 'http://unsynced.test' })

beforeAll(() => server.install())
afterAll(() => {
    sync.stop()
    server.uninstall()
})

const counts = (notes = 0, categories = 0, attachments = 0) => ({ notes, categories, attachments })

describe('the logout and reset warnings', () => {
    it('count rows written or deleted offline as lost, and leave out what never reached the account', async() => {
        const user = { email: `unsynced-${Date.now()}@test.invalid`, password: 'password' }
        account.configure(server.url)
        await account.register(user)
        let client = await startClient()
        await loginClient(server.url, user)
        await sync.save({ categories: [category('renamed'), category('deleted')], notes: [note('edited'), note('deleted'), note('kept')] })
        await sync.sync()

        // offline: a new and a renamed category, a deleted one, a new and an edited note, a deleted
        // one, and a note made and deleted before it ever synced
        sync.setSession(null)
        await sync.save({ categories: [category('new'), category('renamed', { name: 'renamed offline' })], notes: [note('new'), note('edited', { title: 'edited offline' }), note('gone')] })
        await sync.deleteCategory('deleted')
        await sync.deleteNote('deleted')
        await sync.deleteNote('gone')
        await db.attachments.put({ id: 'a'.repeat(32), parts: 1, size: 1, viewedAt: 0, triedAt: null, upload: 'queued' })
        // refused as invalid, so never tried again: it will not upload "yet" either
        await db.attachments.put({ id: 'b'.repeat(32), parts: 1, size: 1, viewedAt: 0, triedAt: null, upload: 'failed' })

        setActivePinia(createPinia())
        const found = await useStore().unsyncedCounts()
        expect(found).toEqual(counts(3, 3, 2))
        expect(logoutDialog(found)).toEqual({
            title: 'Log out?',
            message: 'Changes to 3 notes and 3 categories haven\'t synced yet. 2 attachments are only on this device. Logging out loses them.',
            confirmLabel: 'Log out anyway',
            destructive: true
        })

        // what logging out does, then logging in again on this device
        await sync.clearForLogout()
        client = await startClient()
        await loginClient(server.url, user)
        expect(ids(client.latest().categories)).toEqual(['deleted', 'renamed'])
        expect(client.latest().categories.find(row => row.id === 'renamed').name).toBe('name renamed')
        expect(ids(client.latest().notes)).toEqual(['deleted', 'edited', 'kept'])
        expect(titles(client.latest().notes).edited).toBe('title edited')
        expect(await db.attachments.count()).toBe(0)
        sync.setSession(null)
    })

    it('word each case for one item or several', () => {
        expect(logoutDialog(counts())).toEqual({ title: 'Log out?', message: 'Your notes and attachments will be deleted from this device. They stay in your account.', confirmLabel: 'Log out' })
        expect(logoutDialog(counts(0, 0, 1)).message).toBe('1 attachment is only on this device. Logging out loses it.')
        expect(logoutDialog(counts(1)).message).toBe('Changes to 1 note haven\'t synced yet. Logging out loses them.')
        expect(logoutDialog(counts(0, 1, 2)).message).toBe('Changes to 1 category haven\'t synced yet. 2 attachments are only on this device. Logging out loses them.')

        const reset = 'This will delete all local notes and settings from this device. Notes in a sync account can be restored by logging in again.'
        expect(resetDialog(counts()).message).toBe(reset)
        expect(resetDialog(counts(0, 0, 1)).message).toBe(`${reset} 1 attachment is only on this device. It will be lost.`)
        expect(resetDialog(counts(5)).message).toBe(`${reset} Changes to 5 notes haven't synced yet. They will be lost.`)
    })
})

describe('the notes list\'s line about attachments that have not uploaded', () => {
    it('counts them as they change, and is empty once they upload', async() => {
        await db.attachments.clear()
        const seen = []
        const watch = notUploaded().subscribe(counts => seen.push(uploadStatus(counts)))
        const settled = text => until(() => seen.at(-1) === text, text)
        try {
            await settled('')
            await db.attachments.bulkPut([
                { id: 'a'.repeat(32), parts: 1, size: 1, viewedAt: 0, triedAt: null, upload: 'queued' },
                { id: 'b'.repeat(32), parts: null, size: 0, viewedAt: 0, triedAt: null, upload: 'preparing' },
                // never uploads, and its line says so
                { id: 'c'.repeat(32), parts: null, size: 0, viewedAt: 0, triedAt: null, upload: 'unfinished' },
                // downloaded, on the server already
                { id: 'd'.repeat(32), parts: 1, size: 1, viewedAt: 0, triedAt: null, upload: null }
            ])
            await settled('2 attachments waiting to upload')
            await db.attachments.update('a'.repeat(32), { upload: 'full' })
            await settled('2 attachments not uploaded')
            await db.attachments.update('a'.repeat(32), { upload: null })
            await settled('1 attachment waiting to upload')
            await db.attachments.update('b'.repeat(32), { upload: null })
            await settled('')
        } finally {
            watch.unsubscribe()
            await db.attachments.clear()
        }
    })
})
