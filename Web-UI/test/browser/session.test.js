// What an attachment the device does not hold says while there is no session (design.md,
// Showing): signed out, signed in while the sign in is on its way, and signed in while the last
// sign in could not reach the server. Each changes as soon as the reason does. Also what a video
// says when the server stops answering partway.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { createApp, h } from 'vue'
import NoteEditor from '../../src/components/NoteEditor.vue'
import * as format from '../../src/attachments/format'
import * as remote from '../../src/attachments/remote'
import { cleanDevice, cachedVideoHead, stubPlayback, askRange, ACCOUNT } from './helpers'

let mounted = null

beforeEach(cleanDevice)

afterEach(() => {
    mounted?.app.unmount()
    mounted?.host.remove()
    mounted = null
    remote.setSession(null)
})

// the note editor holding `text`
function editor(text) {
    const host = document.createElement('div')
    host.style.cssText = 'width: 600px; height: 400px; display: grid'
    document.body.append(host)
    const app = createApp({ setup: () => () => h(NoteEditor, { modelValue: text, canAttach: true }) })
    app.mount(host)
    mounted = { app, host }
    return host
}

describe('an image this device does not hold', () => {
    it('says why it cannot load, and says it again when that changes', async() => {
        const host = editor(format.referenceLine('a', format.newKey()))
        const shown = () => host.querySelector('.cm-attachment-placeholder')?.textContent
        await expect.poll(shown).toBe('Log in to load')
        remote.setSession(null, { why: 'signingIn' })
        await expect.poll(shown).toBe('Loading')
        remote.setSession(null, { why: 'offline' })
        await expect.poll(shown).toBe('Connect to load')
        remote.setSession(null)
        await expect.poll(shown).toBe('Log in to load')
    })
})

describe('a video whose data is not on this device', () => {
    let restore = null

    // the player loads nothing, so the test says when it fails, as it does once the worker
    // answers a range with an error
    beforeEach(() => { restore = stubPlayback() })
    afterEach(() => restore())

    // presses play and fails the player's first range the way the worker would
    async function playAndFail(host) {
        await userEvent.click(host.querySelector('.cm-attachment-play'))
        const video = host.querySelector('video')
        expect((await askRange(video)).status).toBe(502)
        video.dispatchEvent(new Event('error'))
    }

    it('says under its frame why it stopped, and drops that once a sign in ends', async() => {
        const { line } = await cachedVideoHead()
        remote.setSession(null, { why: 'signingIn' })
        const host = editor(line)
        const problem = () => host.querySelector('.cm-attachment-problem')?.textContent ?? null
        await expect.poll(() => host.querySelector('.cm-attachment-play')?.textContent).toBe('▶ 0:01')

        await playAndFail(host)
        await expect.poll(problem).toBe('Loading')
        expect(host.querySelector('.cm-attachment-play')).not.toBe(null)

        // the sign in ended without reaching the server: the stale line goes, and playing again
        // says what is true now
        remote.setSession(null, { why: 'offline' })
        await expect.poll(problem).toBe(null)
        await playAndFail(host)
        await expect.poll(problem).toBe('Connect to play video')
    })

    it('says "Connect to play video" when a part stops arriving, long before the worker gives up on the range', async() => {
        const { line } = await cachedVideoHead()
        // mobile data that stopped answering: the download gets no answer and no error
        const fetchBefore = globalThis.fetch
        let asked
        const fetched = new Promise(resolve => { asked = resolve })
        globalThis.fetch = () => {
            asked()
            return new Promise(() => {})
        }
        try {
            // signed in with uploads off, so nothing else asks the server
            remote.setSession({ apiUrl: 'http://stalled.test', token: 'token', account: ACCOUNT, encrypted: true, enabled: false })
            const host = editor(line)
            const problem = () => host.querySelector('.cm-attachment-problem')?.textContent ?? null
            await expect.poll(() => host.querySelector('.cm-attachment-play')?.textContent).toBe('▶ 0:01')
            await userEvent.click(host.querySelector('.cm-attachment-play'))
            const video = host.querySelector('video')

            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
            let answered
            try {
                answered = askRange(video)
                await fetched
                await vi.advanceTimersByTimeAsync(remote.IDLE_TIMEOUT)
            } finally {
                vi.useRealTimers()
            }
            // what the worker gets well within Chrome's 5 minutes for a fetch event
            expect((await answered).status).toBe(502)
            video.dispatchEvent(new Event('error'))
            await expect.poll(problem).toBe('Connect to play video')
            expect(host.querySelector('.cm-attachment-play').disabled).toBe(false)
            expect(host.textContent).not.toContain('can\'t be played')
        } finally {
            globalThis.fetch = fetchBefore
        }
    })
})
