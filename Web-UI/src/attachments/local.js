// The attachments this device holds: one entry per attachment and its encrypted parts, exactly
// as uploaded. docs/attachments/design.md, Device records and Cache, describes the rules.
//
// upload: null       on the server, or downloaded from it. The only entries the cache limit counts
//         'preparing' being made here, under the Web Lock attachment-prepare-<id>
//         'unfinished' its maker stopped before it was done, such as a closed tab. Its parts are deleted
//         'unconvertible' a video that does not convert on this device. Its parts are deleted. Kept, so
//                     its line keeps saying so
//         'queued'    complete, waiting to upload
//         'full'      refused for lack of space, retried hourly
//         'tooLarge'  larger than the account's whole limit, retried hourly
//         'failed'    refused as invalid and its own parts fail the check too, never retried
import { liveQuery } from 'dexie'
import { db } from '../db'

export const CACHE_LIMIT = 524288000 // 500 MiB, the owner's choice, see design.md Decisions
const UNFINISHED_DAYS = 7

const prepareLockName = id => `attachment-prepare-${id}`

// Holds the prepare lock of `id` while `task` runs. Another tab's start sees the lock held and
// leaves the entry alone.
export function whilePreparing(id, task) {
    return navigator.locks.request(prepareLockName(id), task)
}

export async function preparingHeld(id) {
    const { held } = await navigator.locks.query()
    return held.some(lock => lock.name === prepareLockName(id))
}

async function heldPrepareIds() {
    const { held } = await navigator.locks.query()
    return new Set(held.map(lock => lock.name).filter(name => name.startsWith('attachment-prepare-')).map(name => name.slice(19)))
}

export class AccountChanged extends Error {
    name = 'AccountChanged'
}

// every write of a part being made checks that the device still belongs to the account the
// work started under and that the entry is still being prepared, so a logout in another tab
// can never leave parts behind that upload to the next account
async function checkPreparing(id, account) {
    if(await db.store.get('account') !== account) {
        throw new AccountChanged()
    }
    const entry = await db.attachments.get(id)
    if(entry?.upload !== 'preparing') {
        throw new AccountChanged()
    }
    return entry
}

export async function startPreparing(id, account) {
    await db.transaction('rw', db.store, db.attachments, async() => {
        if(await db.store.get('account') !== account) {
            throw new AccountChanged()
        }
        await db.attachments.put({ id, parts: null, size: 0, viewedAt: Date.now(), triedAt: null, upload: 'preparing' })
    })
}

export async function savePreparedPart(id, account, n, bytes) {
    await db.transaction('rw', db.store, db.attachments, db.attachmentParts, async() => {
        const entry = await checkPreparing(id, account)
        const previous = await db.attachmentParts.get([id, n])
        await db.attachmentParts.put({ id, n, bytes })
        await db.attachments.put({ ...entry, size: entry.size - (previous?.bytes.length ?? 0) + bytes.length })
    })
}

// a retry of a failed encode, such as HEVC then H.264, starts from no parts
export async function dropPreparedParts(id, account) {
    await db.transaction('rw', db.store, db.attachments, db.attachmentParts, async() => {
        const entry = await checkPreparing(id, account)
        await db.attachmentParts.where('id').equals(id).delete()
        await db.attachments.put({ ...entry, size: 0 })
    })
}

export async function finishPreparing(id, account, parts) {
    await db.transaction('rw', db.store, db.attachments, db.attachmentParts, async() => {
        const entry = await checkPreparing(id, account)
        const count = await db.attachmentParts.where('id').equals(id).count()
        if(count !== parts) {
            throw new Error(`Prepared ${count} of ${parts} parts`)
        }
        await db.attachments.put({ ...entry, parts, upload: 'queued' })
    })
}

export async function markUnfinished(id, upload = 'unfinished') {
    await db.transaction('rw', db.attachments, db.attachmentParts, async() => {
        const entry = await db.attachments.get(id)
        if(entry?.upload !== 'preparing') {
            return
        }
        await db.attachmentParts.where('id').equals(id).delete()
        await db.attachments.put({ ...entry, parts: null, size: 0, upload, triedAt: Date.now() })
    })
}

export const getEntry = id => db.attachments.get(id)

export async function getPart(id, n) {
    return (await db.attachmentParts.get([id, n]))?.bytes ?? null
}

export async function partNumbers(id) {
    return (await db.attachmentParts.where('id').equals(id).primaryKeys()).map(([, n]) => n)
}

export async function setUpload(id, upload, extra = {}) {
    await db.attachments.update(id, { upload, ...extra })
}

export async function touch(id) {
    await db.attachments.update(id, { viewedAt: Date.now() })
}

// Entries waiting to go out, smallest first, so a long video never holds up images.
export async function waitingEntries() {
    const entries = await db.attachments.where('upload').anyOf('queued', 'full', 'tooLarge').toArray()
    return entries.sort((a, b) => a.size - b.size)
}

// A part that arrived from the server and decrypted. Makes the entry when it is the first.
// Nothing is saved once the device belongs to another account than `account`, the one it was
// downloaded under, such as after a logout in another tab. Callers save only parts that opened,
// which format.js already holds to the part size limit.
export async function saveDownloadedPart(id, parts, n, bytes, account) {
    await db.transaction('rw', db.store, db.attachments, db.attachmentParts, async() => {
        if(await db.store.get('account') !== account) {
            return
        }
        const entry = await db.attachments.get(id) ?? { id, parts, size: 0, viewedAt: Date.now(), triedAt: null, upload: null }
        if(entry.upload !== null) {
            return // this device's own copy, waiting to go out, is never replaced
        }
        const previous = await db.attachmentParts.get([id, n])
        await db.attachmentParts.put({ id, n, bytes })
        await db.attachments.put({ ...entry, parts, size: entry.size - (previous?.bytes.length ?? 0) + bytes.length })
    })
    await evict(id)
}

// A downloaded copy whose part failed to decrypt goes, so it downloads again.
export async function dropDownloadedPart(id, n) {
    await db.transaction('rw', db.attachments, db.attachmentParts, async() => {
        const entry = await db.attachments.get(id)
        const part = await db.attachmentParts.get([id, n])
        if(entry?.upload !== null || !part) {
            return
        }
        await db.attachmentParts.delete([id, n])
        await db.attachments.put({ ...entry, size: entry.size - part.bytes.length })
    })
}

// deletes an entry only while it is still a downloaded copy, checked in the same transaction
export async function deleteDownloadedCopy(id) {
    return db.transaction('rw', db.attachments, db.attachmentParts, async() => {
        if((await db.attachments.get(id))?.upload !== null) {
            return false
        }
        await db.attachmentParts.where('id').equals(id).delete()
        await db.attachments.delete(id)
        return true
    })
}

// deletes this device's own copy that has not reached the server, such as one whose line never
// reached a note. A part still being written then finds no entry and stops.
export async function deleteUnsent(id) {
    await db.transaction('rw', db.attachments, db.attachmentParts, async() => {
        const entry = await db.attachments.get(id)
        if(!entry || entry.upload === null) {
            return
        }
        await db.attachmentParts.where('id').equals(id).delete()
        await db.attachments.delete(id)
    })
}

export async function deleteEntry(id) {
    await db.transaction('rw', db.attachments, db.attachmentParts, async() => {
        await db.attachmentParts.where('id').equals(id).delete()
        await db.attachments.delete(id)
    })
}

// Keeps the downloaded copies under the cache limit: entries still missing parts go first,
// then the least recently viewed. `keepId` is the entry being saved.
export async function evict(keepId = null) {
    // null is not a valid IndexedDB key, so these entries are not in the upload index
    const entries = (await db.attachments.toArray()).filter(entry => entry.upload === null)
    let total = entries.reduce((sum, entry) => sum + entry.size, 0)
    if(total <= CACHE_LIMIT) {
        return
    }
    const counts = new Map()
    for(const entry of entries) {
        counts.set(entry.id, await db.attachmentParts.where('id').equals(entry.id).count())
    }
    const incomplete = entry => entry.parts === null || counts.get(entry.id) < entry.parts
    const order = entries
        .filter(entry => entry.id !== keepId)
        .sort((a, b) => Number(incomplete(b)) - Number(incomplete(a)) || a.viewedAt - b.viewedAt)
    for(const entry of order) {
        if(total <= CACHE_LIMIT) {
            break
        }
        if(await deleteDownloadedCopy(entry.id)) {
            total -= entry.size
        }
    }
}

// At start: preparing entries whose maker is gone become unfinished, unfinished ones go after a
// week, parts without an entry go, and a queued entry missing parts goes.
export async function tidy() {
    const held = await heldPrepareIds()
    for(const entry of await db.attachments.toArray()) {
        if(held.has(entry.id)) {
            continue
        }
        if(entry.upload === 'preparing') {
            // a tab may have taken its lock and written its entry since the locks were read
            if(!await preparingHeld(entry.id)) {
                await markUnfinished(entry.id)
            }
        } else if(entry.upload === 'unfinished' && Date.now() - (entry.triedAt ?? 0) > UNFINISHED_DAYS * 86400000) {
            await deleteEntry(entry.id)
        } else if(entry.upload !== null && entry.upload !== 'unfinished' && entry.upload !== 'unconvertible') {
            const count = await db.attachmentParts.where('id').equals(entry.id).count()
            if(count !== entry.parts) {
                await deleteEntry(entry.id)
            }
        }
    }
    // parts first, then entries and locks, so a part written by a tab that started meanwhile
    // always finds its entry or its lock
    const partKeys = await db.attachmentParts.toCollection().primaryKeys()
    const ids = new Set(await db.attachments.toCollection().primaryKeys())
    const heldNow = await heldPrepareIds()
    const orphans = partKeys.filter(([id]) => !ids.has(id) && !held.has(id) && !heldNow.has(id))
    await db.attachmentParts.bulkDelete(orphans)
}

// How many attachments made here have not reached the server, for the logout warning.
export async function unsyncedCount() {
    return db.attachments.where('upload').anyOf('preparing', 'queued', 'full', 'tooLarge', 'failed').count()
}

// The same attachments for the notes list's status, as { waiting, refused }, updated whenever any
// tab changes them. Refused ones are those the server turned down, such as for lack of space.
export const notUploaded = () => liveQuery(async() => {
    const uploads = (await db.attachments.where('upload').anyOf('preparing', 'queued', 'full', 'tooLarge', 'failed').toArray()).map(entry => entry.upload)
    const refused = uploads.filter(upload => ['full', 'tooLarge', 'failed'].includes(upload)).length
    return { waiting: uploads.length - refused, refused }
})

