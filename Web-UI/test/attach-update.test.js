// A tab left on an old build after another tab applied an update: the video code of its build is
// gone, so attaching a video says to load the new version rather than "try again", which never helps.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { db } from '../src/db'

// as a browser answers the import of a chunk the host no longer has
vi.mock('../src/attachments/video', () => {
    throw new TypeError('Failed to fetch dynamically imported module: /assets/video-0ld.js')
})

const ACCOUNT = 'someone@example.com'
const clip = () => new File([new Uint8Array(10)], 'clip.mp4', { type: 'video/mp4' })

// a service worker container as the browser's: its controller and its controllerchange event
class Container extends EventTarget {
    constructor(controller, active = null) {
        super()
        this.controller = controller
        this.registration = { active }
    }

    async getRegistration() {
        return this.registration
    }

    takeOver() {
        this.controller = {}
        this.dispatchEvent(new Event('controllerchange'))
    }
}

// update.js holds its state for the page's life, so each case loads it afresh
async function freshModules() {
    vi.resetModules()
    const update = await import('../src/update')
    const attach = await import('../src/attachments/attach')
    return { update, ...attach }
}

const attachVideo = async({ attach, attachEach, attachMessages }) => attachMessages(await attachEach([clip()], {
    attach: file => attach(file, ACCOUNT),
    stillOpen: () => true,
    insert: () => {},
    cancel: async() => {}
}))

beforeEach(async() => {
    await db.transaction('rw', db.store, db.attachments, db.attachmentParts, async() => {
        await db.store.clear()
        await db.attachments.clear()
        await db.attachmentParts.clear()
        await db.store.put(ACCOUNT, 'account')
    })
})

describe('a video attached in a tab an update took over', () => {
    it('says when the tab reloads to the new build, also while an upload holds it back, and makes no entry', async() => {
        // AutoUpdate.vue reloads on the notes list only once nothing is being made or uploaded,
        // and an upload can take hours, so "go back to your notes" alone would not be true
        const modules = await freshModules()
        const container = new Container({})
        modules.update.watchForUpdates(container)
        container.takeOver()
        expect(await attachVideo(modules)).toEqual([{ title: 'Quick Note was updated', message: 'This tab loads the new version once you\'re back on your notes and no attachment is being made or uploaded in it. Then attach clip.mp4 again.' }])
        expect(await db.attachments.count()).toBe(0)
    })

    it('says something went wrong when no update took over, such as offline without a service worker', async() => {
        const modules = await freshModules()
        modules.update.watchForUpdates(new Container({}))
        expect(await attachVideo(modules)).toEqual([{ title: 'Not attached', message: 'Something went wrong while attaching clip.mp4. Try again.' }])
    })
})

describe('seeing an update take over', () => {
    it('counts every takeover of a tab a worker already controlled', async() => {
        const { update } = await freshModules()
        const container = new Container({})
        const heard = vi.fn()
        update.onUpdateTookOver(heard)
        update.watchForUpdates(container)
        expect(update.updateTookOver()).toBe(false)
        container.takeOver()
        expect(update.updateTookOver()).toBe(true)
        expect(heard).toHaveBeenCalledOnce()
    })

    it('does not count the first claim of a tab opened before any worker was installed, and counts the next', async() => {
        const { update } = await freshModules()
        const container = new Container(null)
        update.watchForUpdates(container)
        await Promise.resolve()
        container.takeOver() // its own build's worker, installed on this first visit
        expect(update.updateTookOver()).toBe(false)
        container.takeOver()
        expect(update.updateTookOver()).toBe(true)
    })

    it('counts the first change of a tab loaded past an installed worker, as Shift+Reload loads it', async() => {
        const { update } = await freshModules()
        const container = new Container(null, {})
        update.watchForUpdates(container)
        await new Promise(resolve => setTimeout(resolve))
        container.takeOver()
        expect(update.updateTookOver()).toBe(true)
    })
})
