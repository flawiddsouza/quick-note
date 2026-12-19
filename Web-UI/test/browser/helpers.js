// Shared steps of the browser tests: a clean device, attachments as the device holds them, and the
// stored parts read back the way another device would read them.
import { expect } from 'vitest'
import { db } from '../../src/db'
import * as format from '../../src/attachments/format'
import * as local from '../../src/attachments/local'

export const ACCOUNT = 'someone@example.com'

// format.md's 1x1 WebP
export const webp = Uint8Array.from(atob('UklGRkAAAABXRUJQVlA4IDQAAADwAQCdASoBAAEAAQAcJaACdLoB+AAETAAA/vW4f/6aR40jxpHxcP/ugT90CfugT/3NoAAA'), char => char.charCodeAt(0))

// this device signed in to ACCOUNT, with no notes and no attachments
export async function cleanDevice() {
    await db.transaction('rw', db.store, db.attachments, db.attachmentParts, async() => {
        await db.store.clear()
        await db.attachments.clear()
        await db.attachmentParts.clear()
        await db.store.put(ACCOUNT, 'account')
    })
}

// an image this device downloaded before, so the editor draws it from the device at once.
// Returns its reference line, with its shape as every client writes new lines.
export async function cachedImage(alt = 'a') {
    const key = format.newKey()
    const id = await format.attachmentId(key)
    await local.saveDownloadedPart(id, 1, 0, await format.sealImage(key, { type: 'image/webp', width: 1, height: 1 }, webp), ACCOUNT)
    return format.referenceLine(alt, key, { width: 1, height: 1 })
}

// a 1 second video whose head this device downloaded before, so the editor draws its frame and
// play button at once, while its data part is still on the server. Returns its line and id.
export async function cachedVideoHead(alt = 'v') {
    const key = format.newKey()
    const id = await format.attachmentId(key)
    const header = { type: 'video/mp4', codecs: 'avc1.42E01E', width: 64, height: 48, durationMs: 1000, size: 100, poster: { type: 'image/webp', width: 1, height: 1 } }
    await local.saveDownloadedPart(id, 2, 0, await new format.VideoSealer(key).sealHead(header, webp), ACCOUNT)
    return { line: format.referenceLine(alt, key), id }
}

// a 1 second video this device downloaded whole before, so its player's ranges are answered
// from the device. Returns its line and id.
export async function cachedVideo(alt = 'v') {
    const key = format.newKey()
    const id = await format.attachmentId(key)
    const mp4 = new Uint8Array(100).fill(7)
    const header = { type: 'video/mp4', codecs: 'avc1.42E01E', width: 64, height: 48, durationMs: 1000, size: mp4.length, poster: { type: 'image/webp', width: 1, height: 1 } }
    const sealer = new format.VideoSealer(key)
    await local.saveDownloadedPart(id, 2, 0, await sealer.sealHead(header, webp), ACCOUNT)
    await local.saveDownloadedPart(id, 2, 1, await sealer.sealData(1, true, mp4), ACCOUNT)
    return { line: format.referenceLine(alt, key), id }
}

// Playback needs a service worker controlling the page, which passes each range the player asks
// for to the page, as src/sw.js does. The player itself loads nothing: its src is kept in
// data-src, and askRange plays the worker's part. Returns a function that undoes it. The worker
// is the same one each time, since the page listens to the first it finds for good.
const worker = Object.assign(new EventTarget(), { controller: {} })
export function stubPlayback() {
    Object.defineProperty(navigator, 'serviceWorker', { value: worker, configurable: true })
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')
    Object.defineProperty(HTMLMediaElement.prototype, 'src', { configurable: true, get() { return this.dataset.src ?? '' }, set(value) { this.dataset.src = value } })
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = async() => {}
    return () => {
        delete navigator.serviceWorker
        Object.defineProperty(HTMLMediaElement.prototype, 'src', src)
        HTMLMediaElement.prototype.play = play
    }
}

// What the page answers the service worker for a range of `video`'s stream, the attachment id in
// its /attachment-stream/<id> address: { status, ... }
export async function askRange(video, range = 'bytes=0-') {
    const id = video.dataset.src.slice('/attachment-stream/'.length)
    const channel = new MessageChannel()
    const answered = new Promise(resolve => { channel.port1.onmessage = message => resolve(message.data) })
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'attachment-range', id, range }, ports: [channel.port2] }))
    return answered
}

// Waits until the attachment of `line` is made, then opens its parts as a reader does.
// Returns { header, file } for an image and { header, mp4 } for a video.
export async function storedAttachment(line) {
    const key = format.lineKey(line)
    const id = await format.attachmentId(key)
    await expect.poll(async() => (await local.getEntry(id))?.upload, { timeout: 30000 }).not.toBe('preparing')
    const entry = await local.getEntry(id)
    expect(entry.upload).toBe('queued')
    const head = await format.openPart0(key, await local.getPart(id, 0))
    expect(head.parts).toBe(entry.parts)
    if(head.layout === 'image') {
        return { header: head.header, file: head.file }
    }
    const pieces = []
    for(let n = 1; n < entry.parts; n++) {
        pieces.push(await format.openDataPart(key, head, n, await local.getPart(id, n)))
    }
    return { header: head.header, mp4: new Uint8Array(await new Blob(pieces).arrayBuffer()) }
}

export const latin1 = bytes => new TextDecoder('latin1').decode(bytes)
