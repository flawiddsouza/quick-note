// The notes list's sync status says when attachments made here have not uploaded, and stops once
// they have, without moving the status itself.
import { it, expect, beforeEach, afterEach } from 'vitest'
import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import Home from '../../src/views/Home.vue'
import { useStore } from '../../src/store'
import { db } from '../../src/db'
import { cleanDevice } from './helpers'

let mounted = null

beforeEach(cleanDevice)

afterEach(() => {
    mounted?.app.unmount()
    mounted?.host.remove()
    mounted = null
})

it('says how many attachments wait to upload under the sync status, until they have', async() => {
    const host = document.createElement('div')
    host.style.cssText = 'width: 360px; height: 640px'
    document.body.append(host)
    const pinia = createPinia()
    const app = createApp({ render: () => h(Home) })
    app.use(pinia)
    const store = useStore(pinia)
    store.token = 'token'
    store.connectionStatus = 'Connected'
    app.mount(host)
    mounted = { app, host }

    const status = host.querySelector('.sync-status')
    const line = () => host.querySelector('.upload-status')?.textContent ?? null
    const before = status.getBoundingClientRect()
    await db.attachments.put({ id: 'a'.repeat(32), parts: 1, size: 1, viewedAt: 0, triedAt: null, upload: 'queued' })
    await expect.poll(line).toBe('1 attachment waiting to upload')
    expect(status.getBoundingClientRect()).toEqual(before)
    // inside the top bar, on a phone's width
    const bar = host.querySelector('.app-bar').getBoundingClientRect()
    const shown = host.querySelector('.upload-status').getBoundingClientRect()
    expect(shown.bottom).toBeLessThanOrEqual(bar.bottom)
    expect(shown.left).toBeGreaterThanOrEqual(bar.left)

    await db.attachments.update('a'.repeat(32), { upload: 'tooLarge' })
    await expect.poll(line).toBe('1 attachment not uploaded')
    await db.attachments.update('a'.repeat(32), { upload: null })
    await expect.poll(line).toBe(null)
})
