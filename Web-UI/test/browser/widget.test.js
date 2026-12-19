// How the editor draws an attachment line before and after its picture (design.md, Showing): its
// box at the line's shape from the first frame in every state, never taller than 60% of the
// window, "Still being prepared" only after the same half second as "Loading", "Connect to load"
// and "Not on the server yet" gone at the next sync once their cause is, and the numbers under one
// refused for space.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createApp, h } from 'vue'
import NoteEditor from '../../src/components/NoteEditor.vue'
import * as format from '../../src/attachments/format'
import * as local from '../../src/attachments/local'
import * as remote from '../../src/attachments/remote'
import { uploadNote, inOneUnit } from '../../src/attachments/widget'
import { cleanDevice, webp, ACCOUNT } from './helpers'

const API = 'http://parts.test'
const MB = 1024 ** 2
let mounted = null
let fetchBefore = null

beforeEach(async() => {
    await cleanDevice()
    fetchBefore = globalThis.fetch
})

afterEach(() => {
    mounted?.app.unmount()
    mounted?.host.remove()
    mounted = null
    remote.setSession(null)
    globalThis.fetch = fetchBefore
})

// the note editor holding `text`, 600 pixels wide
function editor(text) {
    const host = document.createElement('div')
    host.style.cssText = 'width: 600px; height: 400px; display: grid'
    document.body.append(host)
    const app = createApp({ setup: () => () => h(NoteEditor, { modelValue: text, canAttach: true }) })
    app.mount(host)
    mounted = { app, host }
    return host
}

// the box the attachment is drawn in, whichever it is now: blank, a message, or the picture
const box = host => host.querySelector('.cm-attachment > *').getBoundingClientRect()
const said = host => host.querySelector('.cm-attachment-placeholder')?.textContent ?? null

// an image with a header of `width` by `height`, and the line a device writes for it
async function image(width, height) {
    const key = format.newKey()
    return {
        key,
        id: await format.attachmentId(key),
        line: format.referenceLine('a', key, { width, height }),
        part0: await format.sealImage(key, { type: 'image/webp', width, height }, webp)
    }
}

// Signed in to a server whose part downloads `answer(id)` gives: a Response, or a promise of one.
// Uploads are off, so nothing else asks it.
function serve(answer) {
    globalThis.fetch = async input => {
        const id = /attachments\/([0-9a-f]{32})\/parts\/0$/.exec(String(input))?.[1]
        if(!String(input).startsWith(API) || !id) {
            throw new Error(`Unexpected request ${input}`)
        }
        return answer(id)
    }
    remote.setSession({ apiUrl: API, token: 'token', account: ACCOUNT, encrypted: true, enabled: false })
}
const part = bytes => new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } })
const notFound = () => new Response('', { status: 404 })

describe('the box of an attachment line', () => {
    it('has the line\'s shape from the first frame, and the same size in every state and once the picture arrives', async() => {
        const { line, part0 } = await image(1600, 1200)
        let release
        const answered = new Promise(resolve => { release = resolve })
        serve(() => answered.then(() => part(part0)))
        const host = editor(line)

        // drawn with the editor, before anything was read
        const first = box(host)
        expect(first.width).toBeGreaterThan(300)
        expect(first.width / first.height).toBeCloseTo(4 / 3, 1)
        expect(said(host)).toBe('')
        const sameBox = () => {
            const now = box(host)
            expect(Math.abs(now.width - first.width)).toBeLessThan(1)
            expect(Math.abs(now.height - first.height)).toBeLessThan(1)
        }

        await expect.poll(() => said(host)).toBe('Loading')
        sameBox()
        release()
        await expect.poll(() => host.querySelector('.cm-attachment img')).not.toBe(null)
        sameBox()
    })

    it.each([
        ['Log in to load', () => {}],
        ['Connect to load', () => remote.setSession(null, { why: 'offline' })],
        ['Not on the server yet', () => serve(notFound)],
        ['Can\'t be shown', () => serve(() => part(Uint8Array.of(1, ...new Uint8Array(40))))]
    ])('keeps the line\'s shape while it says "%s"', async(text, setUp) => {
        setUp()
        const { line } = await image(1600, 1200)
        const host = editor(line)
        const first = box(host)
        await expect.poll(() => said(host)).toBe(text)
        expect(box(host).height).toBeCloseTo(first.height, 0)
        expect(first.width / first.height).toBeCloseTo(4 / 3, 1)
    })

    it('is never taller than 60% of the window, keeping its shape', async() => {
        const { line, part0 } = await image(400, 4000)
        serve(() => part(part0))
        const host = editor(line)
        const first = box(host)
        expect(Math.abs(first.height - 0.6 * innerHeight)).toBeLessThan(1)
        expect(first.width / first.height).toBeCloseTo(0.1, 2)
        await expect.poll(() => host.querySelector('.cm-attachment img')).not.toBe(null)
        expect(box(host).height).toBeCloseTo(first.height, 0)
    })

    it('draws a small image at its own size in a wide editor, never enlarged, before and after it arrives', async() => {
        const { line, part0 } = await image(200, 100)
        serve(() => part(part0))
        const host = editor(line)
        expect([box(host).width, box(host).height]).toEqual([200, 100])
        await expect.poll(() => host.querySelector('.cm-attachment img')).not.toBe(null)
        expect([box(host).width, box(host).height]).toEqual([200, 100])
    })

    it('keeps the line\'s size once part 0 arrives, though the stored picture was shrunk', async() => {
        // a photo stored smaller than it was picked, as the pixel limit shrinks one
        const { key, part0 } = await image(300, 150)
        serve(() => part(part0))
        const host = editor(format.referenceLine('a', key, { width: 3000, height: 1500 }))
        const first = box(host)
        expect(first.width).toBeGreaterThan(300)
        await expect.poll(() => host.querySelector('.cm-attachment img')).not.toBe(null)
        expect([box(host).width, box(host).height]).toEqual([first.width, first.height])
    })

    it('grows a tiny picture\'s box to show its whole message, up to the editor\'s width', async() => {
        serve(notFound)
        const { line } = await image(16, 16)
        const host = editor(line)
        await expect.poll(() => said(host)).toBe('Not on the server yet')
        const placeholder = host.querySelector('.cm-attachment-placeholder')
        expect(placeholder.scrollWidth).toBeLessThanOrEqual(placeholder.clientWidth)
        expect(placeholder.scrollHeight).toBeLessThanOrEqual(placeholder.clientHeight)
        expect(placeholder.getBoundingClientRect().width).toBeLessThanOrEqual(host.querySelector('.cm-content').clientWidth)
        // the text fits on one line here, so the box is no wider than it needs
        expect(placeholder.getBoundingClientRect().width).toBeLessThan(300)
    })

    it('keeps a tall, narrow box showing a message within 60% of the window, with its whole text', async() => {
        serve(notFound)
        const { line } = await image(200, 2000)
        const host = editor(line)
        await expect.poll(() => said(host)).toBe('Not on the server yet')
        const placeholder = host.querySelector('.cm-attachment-placeholder')
        const now = placeholder.getBoundingClientRect()
        expect(now.height).toBeLessThanOrEqual(0.6 * innerHeight + 1)
        expect(placeholder.scrollWidth).toBeLessThanOrEqual(placeholder.clientWidth)
        expect(placeholder.scrollHeight).toBeLessThanOrEqual(placeholder.clientHeight)
    })

    it('draws a line without a shape at its part 0\'s size once read', async() => {
        const { key, part0 } = await image(200, 100)
        serve(() => part(part0))
        const host = editor(format.referenceLine('a', key))
        await expect.poll(() => host.querySelector('.cm-attachment img')).not.toBe(null)
        expect([box(host).width, box(host).height]).toEqual([200, 100])
    })

    it('keeps one fixed height for a line without a shape, blank or with a message', async() => {
        const key = format.newKey()
        const host = editor(format.referenceLine('a', key))
        const blank = box(host).height
        expect(blank).toBeGreaterThan(40)
        await expect.poll(() => said(host)).toBe('Log in to load')
        expect(box(host).height).toBe(blank)
    })
})

describe('an attachment still being prepared', () => {
    it('says so only once the wait passes half a second, as "Loading" does', async() => {
        const key = format.newKey()
        const id = await format.attachmentId(key)
        let release
        const held = local.whilePreparing(id, () => new Promise(resolve => { release = resolve }))
        await local.startPreparing(id, ACCOUNT)
        await expect.poll(() => local.preparingHeld(id)).toBe(true)
        try {
            const host = editor(format.referenceLine('a', key, { width: 1600, height: 1200 }))
            const first = box(host)
            await new Promise(resolve => setTimeout(resolve, 350))
            expect(said(host)).toBe('')
            await expect.poll(() => said(host)).toBe('Still being prepared')
            expect(box(host).height).toBeCloseTo(first.height, 0)
        } finally {
            release()
            await held
        }
    })
})

describe('a line that could not load', () => {
    it('loads at the next sync once the server answers again, without "Connect to load" staying', async() => {
        const { line, part0 } = await image(1600, 1200)
        let reachable = false
        serve(() => reachable ? part(part0) : Promise.reject(new TypeError('Failed to fetch')))
        const host = editor(line)
        await expect.poll(() => said(host)).toBe('Connect to load')
        reachable = true
        // the websocket connects again, and its sync ends
        remote.synced()
        await expect.poll(() => host.querySelector('.cm-attachment img')).not.toBe(null)
    })

    it('loads at the next sync once another device has uploaded it, without "Not on the server yet" staying', async() => {
        const { line, part0 } = await image(1600, 1200)
        let uploaded = false
        serve(() => uploaded ? part(part0) : notFound())
        const host = editor(line)
        await expect.poll(() => said(host)).toBe('Not on the server yet')
        uploaded = true
        remote.synced()
        await expect.poll(() => host.querySelector('.cm-attachment img')).not.toBe(null)
    })
})

describe('an attachment the server refused for space', () => {
    // made here, then refused with the server's own numbers, as remote.js saves them
    async function refused(upload, size, limit, used) {
        const { key, id, line, part0 } = await image(1600, 1200)
        await local.whilePreparing(id, async() => {
            await local.startPreparing(id, ACCOUNT)
            await local.savePreparedPart(id, ACCOUNT, 0, part0)
            await local.finishPreparing(id, ACCOUNT, 1)
        })
        await local.setUpload(id, upload, { size, limit, used })
        return { key, line }
    }

    it('says under it how large it is beside the account\'s limit', async() => {
        const { line } = await refused('tooLarge', 3.5 * MB, 2 * MB, 0)
        const host = editor(line)
        await expect.poll(() => host.querySelector('.cm-attachment-note')?.textContent).toBe('Too large for this account\'s storage. It is 3.5 MB and the limit is 2 MB.')
    })

    it('says under it how much it needs and how much is free', async() => {
        const { line } = await refused('full', 3.5 * MB, 200 * MB, 199.6 * MB)
        const host = editor(line)
        await expect.poll(() => host.querySelector('.cm-attachment-note')?.textContent).toBe('Not uploaded: storage full. It needs 3.5 MB and the account has 0.4 MB of 200 MB free.')
    })

    it('words sizes so different ones never read the same', () => {
        expect(inOneUnit([2 * MB + 1, 2 * MB])).toEqual(['2,097,153 bytes', '2,097,152 bytes'])
        expect(inOneUnit([2.05 * MB, 2 * MB])).toEqual(['2.05 MB', '2 MB'])
        expect(inOneUnit([20000, 2 * MB])).toEqual(['0.02 MB', '2 MB'])
        expect(inOneUnit([3 * 1024 ** 3, 5 * 1024 ** 3])).toEqual(['3 GB', '5 GB'])
        // a refusal without the numbers, such as from a proxy, still says why
        expect(uploadNote({ upload: 'tooLarge', size: 10 })).toBe('Too large for this account\'s storage')
    })
})
