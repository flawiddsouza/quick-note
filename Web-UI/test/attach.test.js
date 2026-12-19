// Attaching through attach(), with picture decoding stubbed, since it needs a browser.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { db } from '../src/db'
import * as local from '../src/attachments/local'
import * as format from '../src/attachments/format'

vi.mock('../src/attachments/image', async importOriginal => ({
    ...await importOriginal(),
    // a 4000x3000 photo its orientation turns on its side
    decodeImage: async() => ({ width: 3000, height: 4000, close() {} }),
    prepareImage: async() => ({ header: { type: 'image/webp', width: 1, height: 1 }, file: new Uint8Array(40) })
}))

// the video steps, which need a browser's decoder, so a test says how converting goes
const video = vi.hoisted(() => ({ convert: async() => 2 }))
vi.mock('../src/attachments/video', () => ({
    openVideo: async() => ({ input: {}, width: 1920, height: 1080 }),
    planVideo: async() => ({}),
    convertVideo: (opened, plan, sealer, savePart) => video.convert(savePart)
}))

const { attach, attachEach, attachMessages, lineInsertion, attachTransaction } = await import('../src/attachments/attach')
const { CantRead } = await import('../src/attachments/image')
const { Text, EditorState } = await import('@codemirror/state')
const { history, undo } = await import('@codemirror/commands')
const { fitPixels, encodePicture } = await import('../src/attachments/image')
const ACCOUNT = 'someone@example.com'

beforeEach(async() => {
    await db.transaction('rw', db.store, db.attachments, db.attachmentParts, async() => {
        await db.store.clear()
        await db.attachments.clear()
        await db.attachmentParts.clear()
        await db.store.put(ACCOUNT, 'account')
    })
})

describe('sizing a picture', () => {
    it('keeps it under the pixel limit and each side at most 16,383, never enlarging it', () => {
        expect(fitPixels(4000, 3000)).toEqual({ width: 2364, height: 1773 })
        expect(fitPixels(800, 600)).toEqual({ width: 800, height: 600 })
        const long = fitPixels(1080, 30000) // a scroll screenshot: few pixels, one long side
        expect(long.height).toBeLessThanOrEqual(16383)
        expect(long.width * long.height).toBeLessThanOrEqual(4194304)
        expect(fitPixels(1, 4194304).width).toBe(1)
        expect(fitPixels(1, 4194304).height).toBeLessThanOrEqual(16383)
    })
})

describe('encoding a picture', () => {
    it('puts white behind a transparent one where the browser makes only JPEG, which would turn it black', async() => {
        const drawn = []
        const original = globalThis.OffscreenCanvas
        // a canvas as Safari's: asked for WebP it gives PNG
        globalThis.OffscreenCanvas = class {
            getContext() {
                return { drawImage: () => drawn.push('picture'), fillRect() { drawn.push(`${this.fillStyle} ${this.globalCompositeOperation}`) } }
            }

            async convertToBlob({ type }) {
                drawn.push(type)
                return new Blob([new Uint8Array(10)], { type: type === 'image/webp' ? 'image/png' : type })
            }
        }
        try {
            expect((await encodePicture({ width: 4, height: 4 })).header).toEqual({ type: 'image/jpeg', width: 4, height: 4 })
        } finally {
            globalThis.OffscreenCanvas = original
        }
        expect(drawn).toEqual(['picture', 'image/webp', 'white destination-over', 'image/jpeg'])
    })
})

describe('inserting a reference line', () => {
    // the text after inserting at the cursor, and the text after then typing "x"
    const insertThenType = (text, cursor) => {
        const doc = Text.of(text.split('\n'))
        const { from, to, insert, anchor } = lineInsertion(doc, { from: cursor, to: cursor }, ['L'])
        const after = doc.replace(from, to, Text.of(insert.split('\n')))
        return [after.toString(), after.replace(anchor, anchor, Text.of(['x'])).toString()]
    }

    it('leaves the line whole when the user types right after attaching', () => {
        // at the end of a line followed by another
        expect(insertThenType('abc\ndef', 3)).toEqual(['abc\nL\ndef', 'abc\nL\nxdef'])
        // inside a line, at the end of the note, and at the start of a line
        expect(insertThenType('abcdef', 3)).toEqual(['abc\nL\ndef', 'abc\nL\nxdef'])
        expect(insertThenType('abc', 3)).toEqual(['abc\nL\n', 'abc\nL\nx'])
        expect(insertThenType('abc\ndef', 4)).toEqual(['abc\nL\ndef', 'abc\nL\nxdef'])
    })

    it('replaces the text that was selected when the files were given, never text selected since', () => {
        const given = EditorState.create({ doc: 'keep this text', selection: { anchor: 5, head: 9 } })
        const { main } = given.selection
        expect(given.update(attachTransaction(given, ['L'], main)).state.doc.toString()).toBe('keep \nL\n text')

        const since = given.update({ selection: { anchor: 0, head: 14 } }).state
        expect(since.update(attachTransaction(since, ['L'], main)).state.doc.toString()).toBe('keep this text\nL\n')
    })

    it('is its own undo step, even with typing right after it at the end of the note', () => {
        // the note opens with the cursor at its end, where the inserted text ends at the cursor
        let state = EditorState.create({ doc: 'abc', selection: { anchor: 3 }, extensions: history() })
        const apply = spec => { state = state.update(spec).state }
        const now = Date.now()
        apply(attachTransaction(state, ['L']))
        // typed at once, as when a pasted image lands while the user keeps typing
        apply({ changes: { from: state.selection.main.head, insert: 'x' }, selection: { anchor: state.selection.main.head + 1 }, userEvent: 'input.type' })
        expect(state.doc.toString()).toBe('abc\nL\nx')
        expect(Math.abs(Date.now() - now)).toBeLessThan(500)

        undo({ state, dispatch: tr => { state = tr.state } })
        expect(state.doc.toString()).toBe('abc\nL\n')
        undo({ state, dispatch: tr => { state = tr.state } })
        expect(state.doc.toString()).toBe('abc')
    })
})

describe('attaching', () => {
    it('writes the line with the alt format.md gives for its file name example, and the shape the picture shows at', async() => {
        const line = await attach(new File([new Uint8Array(10)], 'Report v2.1 [final].png', { type: 'image/png' }), ACCOUNT)
        expect(line).toMatch(/^!\[Report v2\.1 final\]\(att:[A-Za-z0-9_-]{43} "3000x4000"\)$/)
        expect(format.lineShape(line)).toEqual({ width: 3000, height: 4000 })
        const id = await format.attachmentId(format.lineKey(line))
        await vi.waitFor(async() => expect((await local.getEntry(id))?.upload).toBe('queued'))
    })

    it('writes a video\'s line with the shape the video shows at', async() => {
        video.convert = async() => 2
        const line = await attach(new File([new Uint8Array(10)], 'clip.mp4', { type: 'video/mp4' }), ACCOUNT)
        expect(line).toMatch(/^!\[clip\]\(att:[A-Za-z0-9_-]{43} "1920x1080"\)$/)
        await vi.waitFor(async() => expect((await local.getEntry(await format.attachmentId(format.lineKey(line))))?.upload).not.toBe('preparing'))
    })

    it('refuses a file the browser names as neither an image nor a video, before decoding it, saying only images and videos attach', async() => {
        // dropped or pasted, a PDF gets the answer the Attach button's picker gives it. The
        // decoder is stubbed to succeed, so only the type stops it here.
        const pdf = new File([new Uint8Array(10)], 'Invoice.pdf', { type: 'application/pdf' })
        await expect(attach(pdf, ACCOUNT)).rejects.toMatchObject({ name: 'NotMedia' })
        const outcome = await attachEach([pdf], { attach: file => attach(file, ACCOUNT), stillOpen: () => true, insert: () => {}, cancel: async() => {} })
        expect(attachMessages(outcome)).toEqual([{ title: 'Not attached', message: 'Only images and videos can be attached. Not attached: Invoice.pdf.' }])
        expect(await db.attachments.count()).toBe(0)
        // a file the browser names nothing is tried as an image
        expect(format.isAttachmentLine(await attach(new File([new Uint8Array(10)], 'scan'), ACCOUNT))).toBe(true)
    })
})

describe('a video that fails to convert', () => {
    const attachVideo = async file => {
        const key = format.lineKey(await attach(file, ACCOUNT))
        const id = await format.attachmentId(key)
        await vi.waitFor(async() => expect((await local.getEntry(id)).upload).not.toBe('preparing'))
        return { key, id, upload: (await local.getEntry(id)).upload }
    }
    const file = () => new File([new Uint8Array(10)], 'clip.mp4', { type: 'video/mp4' })

    it('is marked so, and keeps saying it, when the video itself does not convert', async() => {
        video.convert = async() => { throw new Error('Decoder error') }
        const { key, id, upload } = await attachVideo(file())
        expect(upload).toBe('unconvertible')
        const { loadHead } = await import('../src/attachments/remote')
        await expect(loadHead(key, id)).rejects.toMatchObject({ problem: 'unconvertible' })
        // an unfinished attach is forgotten after a week, this is not
        await db.attachments.update(id, { triedAt: Date.now() - 30 * 86400000 })
        await local.tidy()
        expect((await local.getEntry(id)).upload).toBe('unconvertible')
    })

    it('can be attached again when anything else stopped it', async() => {
        // a full disk
        const failing = vi.spyOn(db.attachmentParts, 'put').mockRejectedValue(new Error('disk full'))
        video.convert = savePart => savePart(1, new Uint8Array(40))
        try {
            expect((await attachVideo(file())).upload).toBe('unfinished')
        } finally {
            failing.mockRestore()
        }
        // the browser took the decoder back
        video.convert = async() => { throw new DOMException('Codec reclaimed due to inactivity.', 'QuotaExceededError') }
        expect((await attachVideo(file())).upload).toBe('unfinished')
        // the picked file was moved or deleted meanwhile
        const moved = file()
        moved.slice = () => ({ arrayBuffer: () => Promise.reject(new DOMException('gone', 'NotReadableError')) })
        video.convert = async() => { throw new Error('Read failed') }
        expect((await attachVideo(moved)).upload).toBe('unfinished')
    })

    it('converts only once when a part can\'t be saved for lack of space', async() => {
        // converting again as H.264 would fill the same disk, after converting the whole video again
        const full = vi.spyOn(db.attachmentParts, 'put').mockRejectedValue(new DOMException('The quota has been exceeded.', 'QuotaExceededError'))
        let converts = 0
        video.convert = savePart => {
            converts++
            return savePart(1, new Uint8Array(40))
        }
        try {
            expect((await attachVideo(file())).upload).toBe('unfinished')
        } finally {
            full.mockRestore()
        }
        expect(converts).toBe(1)
        // a video that itself fails is still tried once more as H.264
        converts = 0
        video.convert = async() => {
            converts++
            throw new Error('Decoder error')
        }
        expect((await attachVideo(file())).upload).toBe('unconvertible')
        expect(converts).toBe(2)
    })
})

describe('attaching several files', () => {
    const files = names => names.map(name => ({ name }))

    it('puts each line into the note and names the files it could not read or attach', async() => {
        const inserted = []
        const outcome = await attachEach(files(['a.png', 'b.heic', 'c.png']), {
            attach: async file => {
                if(file.name === 'b.heic') {
                    throw new CantRead()
                }
                return `line ${file.name}`
            },
            stillOpen: () => true,
            insert: line => inserted.push(line),
            cancel: async() => {}
        })
        expect(inserted).toEqual(['line a.png', 'line c.png'])
        expect(attachMessages(outcome)).toEqual([{ title: 'Not attached', message: 'b.heic can\'t be read here.' }])
    })

    it('cancels the line whose note closed while its file was read, starts none after it, and names them all', async() => {
        let open = true
        const started = []
        const cancelled = []
        const outcome = await attachEach(files(['a.png', 'b.png', 'c.png', 'd.png']), {
            attach: async file => {
                started.push(file.name)
                if(file.name === 'b.png') {
                    open = false // the user goes back while b.png is read
                }
                return `line ${file.name}`
            },
            stillOpen: () => open,
            insert: () => {},
            cancel: async line => { cancelled.push(line) }
        })
        expect(started).toEqual(['a.png', 'b.png'])
        expect(cancelled).toEqual(['line b.png'])
        expect(attachMessages(outcome)).toEqual([{ title: 'Not attached', message: 'The note was closed before b.png, c.png, d.png could be attached. Open the note and attach again.' }])
    })

    it('attaches nothing once the account no longer takes attachments, and says why', async() => {
        let refusal = null
        const started = []
        const outcome = await attachEach(files(['a.png', 'b.png', 'c.png']), {
            refusal: () => refusal,
            attach: async file => {
                started.push(file.name)
                refusal = 'switchedOff' // a pull switches attachments off while a.png is read
                return `line ${file.name}`
            },
            stillOpen: () => true,
            insert: () => {},
            cancel: async() => {}
        })
        expect(started).toEqual(['a.png'])
        expect(attachMessages(outcome)).toEqual([{ title: 'Not attached', message: 'Attachments are off for this account. Not attached: b.png, c.png.' }])
    })

    it('says the device was logged out when the account changed while the file was read', async() => {
        // another tab logged out, so the entry can't be written
        await db.store.delete('account')
        await expect(attach(new File([new Uint8Array(10)], 'photo.png', { type: 'image/png' }), ACCOUNT)).rejects.toMatchObject({ name: 'AccountChanged' })

        const outcome = await attachEach(files(['photo.png']), {
            attach: () => attach(new File([new Uint8Array(10)], 'photo.png', { type: 'image/png' }), ACCOUNT),
            stillOpen: () => true,
            insert: () => {},
            cancel: async() => {}
        })
        expect(attachMessages(outcome)).toEqual([{ title: 'Not attached', message: 'You were logged out while attaching photo.png. Log in and attach again.' }])
        expect(await db.attachments.count()).toBe(0)
    })

    it('gives one message per reason, naming every file it covers', () => {
        expect(attachMessages({ notMedia: ['x.pdf', 'y.zip'], unreadable: ['a.heic', 'b.mp4'], failed: ['c.png'], needUpdate: ['d.mp4'], closedBefore: ['e.png'], loggedOut: ['f.png', 'g.png'], switchedOff: ['h.png'] })).toEqual([
            { title: 'Not attached', message: 'Only images and videos can be attached. Not attached: x.pdf, y.zip.' },
            { title: 'Not attached', message: 'a.heic, b.mp4 can\'t be read here.' },
            { title: 'Not attached', message: 'Something went wrong while attaching c.png. Try again.' },
            { title: 'Quick Note was updated', message: 'This tab loads the new version once you\'re back on your notes and no attachment is being made or uploaded in it. Then attach d.mp4 again.' },
            { title: 'Not attached', message: 'The note was closed before e.png could be attached. Open the note and attach again.' },
            { title: 'Not attached', message: 'You were logged out while attaching f.png, g.png. Log in and attach again.' },
            { title: 'Not attached', message: 'Attachments are off for this account. Not attached: h.png.' }
        ])
        expect(attachMessages({ unreadable: [], failed: [], closedBefore: [] })).toEqual([])
    })
})
