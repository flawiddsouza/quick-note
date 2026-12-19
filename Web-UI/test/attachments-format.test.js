import { describe, it, expect } from 'vitest'
import { EditorState } from '@codemirror/state'
import { fromHex } from '../src/crypto'
import * as format from '../src/attachments/format'

// The test vectors of docs/attachments/format.md. Every client's tests reproduce them.
const imageKey = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8'
const imageId = '7dcb09b177f7686afe57b0b539668943'
const webp = Uint8Array.from(atob('UklGRkAAAABXRUJQVlA4IDQAAADwAQCdASoBAAEAAQAcJaACdLoB+AAETAAA/vW4f/6aR40jxpHxcP/ugT90CfugT/3NoAAA'), char => char.charCodeAt(0))
const imagePart = fromHex('01a0a1a2a3a4a5a6a7a8a9aaabe632070f31b272da405fa5ba6a1ba7bb5fdb3c72e2956e4eeb6742f217894f30fe542f9ac6453b497da635b55b33c5bf071b46483595582e170e337e907085b044bd85f2318fe5e0f5e2fe1893eb6cb8b9b1aa5cc5c5d57aee8bcb22ce64d7d302a7ed3af2de70751fe472597e28a2d5e9f061aeac2427096adeb09c6f70067f2bb6dbde')

const videoKey = 'ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8'
const videoId = 'aafc9e5efc686f5dd8e8cc7dc5b7d367'
const videoHead = fromHex('02b0b1b2b3b4b5b6e04e909e7b7f03c0905d36c92753b7307a8b823b4aaca7540ce2b9fd81a9c402fca387cb8bad6fb6aa112d055558a080113fcea34d9f026de6f3c51fded799fbdfee9c20b41fa594cdc2f0bb12d9fa994ae472480ebe4135293649844cf52c824c6af5d2a2d4dce221a1b1f8ee864f46c4cff5756c781e1373dc0795e7845120112e59acea7dc8daf7b32ac7e0b9b4f39c75f53955461cf11d2d3fefe5d3c5d309865d541c051d9d836518ebce959c8527d08d2d4af99eefe252c704f6c44bbb2ce8e107c9e0ed9aa9ee1d31f38929dd1b16539e2340f0f9065c24071d6c2df9a0b5683a874e9f870fb9')
const videoPart1 = fromHex('224bab699da89c87e3ca472187680fb5ba8094f90fac5d3e72faed01c71c721b747ddc202aab70c699de8f3974f696d7b2701043be9e4b48f94e')
const videoText = 'not a real video, only for the cipher test'

describe('test vectors', () => {
    it('reproduces both ids', async() => {
        expect(await format.attachmentId(imageKey)).toBe(imageId)
        expect(await format.attachmentId(videoKey)).toBe(videoId)
    })

    it('opens the image vector', async() => {
        const opened = await format.openPart0(imageKey, imagePart)
        expect(opened.layout).toBe('image')
        expect(opened.parts).toBe(1)
        expect(opened.header).toEqual({ type: 'image/webp', width: 1, height: 1 })
        expect(opened.file).toEqual(webp)
    })

    it('seals the image vector byte for byte with its nonce', async() => {
        const nonce = Uint8Array.from({ length: 12 }, (_, index) => 0xa0 + index)
        expect(await format.sealImage(imageKey, { type: 'image/webp', width: 1, height: 1 }, webp, nonce)).toEqual(imagePart)
    })

    it('opens the video vector, refusing part 1 under the wrong last flag', async() => {
        const head = await format.openPart0(videoKey, videoHead)
        expect(head.layout).toBe('video')
        expect(head.parts).toBe(2)
        expect(head.header.codecs).toBe('avc1.42E01E')
        expect(head.header.size).toBe(42)
        expect(head.poster).toEqual(webp)
        expect(new TextDecoder().decode(await format.openDataPart(videoKey, head, 1, videoPart1))).toBe(videoText)

        const wrongFlag = { ...head, header: { ...head.header, size: 2097153 } } // makes part 1 not the last
        await expect(format.openDataPart(videoKey, wrongFlag, 1, videoPart1)).rejects.toThrow('decrypt')
    })

    it('seals the video vector byte for byte with its prefix', async() => {
        const sealer = new format.VideoSealer(videoKey, Uint8Array.from({ length: 7 }, (_, index) => 0xb0 + index))
        expect(await sealer.sealData(1, true, new TextEncoder().encode(videoText))).toEqual(videoPart1)
        const header = { type: 'video/mp4', codecs: 'avc1.42E01E', width: 1, height: 1, durationMs: 1000, size: 42, poster: { type: 'image/webp', width: 1, height: 1 } }
        expect(await sealer.sealHead(header, webp)).toEqual(videoHead)
    })

    it('counts parts as the N table says', () => {
        expect(format.dataPartCount(1)).toBe(1)
        expect(format.dataPartCount(2097152)).toBe(1)
        expect(format.dataPartCount(2097153)).toBe(2)
        expect(format.videoPartCount(format.SIZE_MAX)).toBe(2147483647)
    })
})

describe('reference lines', () => {
    const L = `![a](att:${imageKey})`
    const S = `![a](att:${imageKey} "1600x1200")`
    const cases = [
        [L, 1, true],
        [S, 1, true],
        [S.replace('1600x1200', '0x1200'), 0, true],
        [S.replace('1600x1200', '123456x1'), 0, true],
        [S.replace(' "', '"'), 0, true],
        [`x\r\n${L}\r\ny`, 1, true],
        [`${L}\rmore`, 1, true],
        [`${L}\r\r\n`, 1, true],
        [L.replace('Hh8)', 'Hh9)'), 0, false],
        [` ${L}`, 0, true],
        [`see ${L} here`, 0, true],
    ]

    it.each(cases)('finds lines and uses in %j', (text, shown, used) => {
        // in the editor, split into lines by CodeMirror itself, and in a note list's snippet
        const lines = [...EditorState.create({ doc: text }).doc.iterLines()]
        expect(lines.filter(format.isAttachmentLine)).toHaveLength(shown)
        expect(format.withoutKeys(text).split(format.PLACEHOLDER)).toHaveLength(shown + 1)
        expect(format.keysUsed(text).length > 0).toBe(used)
    })

    it('reads the key and the shape of a line with a shape, and no shape from one without', () => {
        expect(format.lineKey(S)).toBe(imageKey)
        expect(format.lineShape(S)).toEqual({ width: 1600, height: 1200 })
        expect(format.lineShape(L)).toBe(null)
        expect(format.lineShape(` ${S}`)).toBe(null)
    })

    it('writes the shape into a new line, shrinking a side past 5 digits with the other', () => {
        expect(format.referenceLine('a', imageKey, { width: 1600, height: 1200 })).toBe(S)
        expect(format.referenceLine('a', imageKey, { width: 1080, height: 120000 })).toBe(`![a](att:${imageKey} "900x99999")`)
        expect(format.isAttachmentLine(format.referenceLine('a', imageKey, { width: 200000, height: 1 }))).toBe(true)
    })

    it('lists the ids a note uses in its title and content, sorted, without repeats', async() => {
        expect(await format.idsUsed(`title ${L}`, `${L}\n![b](att:${videoKey})`)).toEqual([videoId, imageId].sort())
        expect(await format.idsUsed('', 'no attachments')).toEqual([])
    })

    it('writes alt text from a file name', () => {
        expect(format.cleanAlt('Holiday [1].jpg')).toBe('Holiday 1')
        expect(format.referenceLine(format.cleanAlt('my.photo.v2.jpg'), 'K')).toBe('![my.photo.v2](att:K)')
        expect(format.cleanAlt('.jpg')).toBe('image')
        expect(format.cleanAlt('', 'video')).toBe('video')
        expect(format.cleanAlt('x'.repeat(150))).toHaveLength(100)
    })

    it('makes keys that are canonical and give a 32-character id', async() => {
        const key = format.newKey()
        expect(format.isAttachmentLine(format.referenceLine('a', key))).toBe(true)
        expect(await format.attachmentId(key)).toMatch(/^[0-9a-f]{32}$/)
    })

    it('never shows a key in a snippet or search text, even cut short', () => {
        const text = `${'a'.repeat(290)}\n${L}\ninline att:${imageKey} end`
        const safe = format.withoutKeys(text)
        expect(safe).not.toContain(imageKey.slice(0, 10))
        expect(safe).toContain('[attachment]')
        expect(safe.slice(0, 300)).not.toContain('AAECAwQF')
    })
})

describe('headers', () => {
    const bytes = text => new TextEncoder().encode(text)

    it('reads a header as JSON and ignores fields it does not know', () => {
        const image = format.parseHeader(bytes('{"type":"image/webp","width":1,"height":1,"fps":29.97,"x":{"y":[1.5]}}'))
        expect(() => format.checkImageHeader(image)).not.toThrow()
        expect(() => format.parseHeader(Uint8Array.of(0x7b, 0xff, 0x7d))).toThrow(format.FormatError)
        expect(() => format.parseHeader(bytes('{"type":'))).toThrow(format.FormatError)
        expect(() => format.parseHeader(bytes('[1]'))).toThrow('object')
    })

    it('reads a header nested as deep as the header length allows as a broken header, not a crash', () => {
        // the 2-byte header length allows 65,535 bytes
        expect(() => format.parseHeader(bytes(`{"x":${'['.repeat(65000)}`))).toThrow(format.FormatError)
        const closed = `{"x":${'['.repeat(32000)}${']'.repeat(32000)}}`
        expect(format.parseHeader(bytes(closed))).toHaveProperty('x')
    })

    it('checks video sizes and codecs', () => {
        const header = { type: 'video/mp4', codecs: 'hvc1.1.6.L120.90, mp4a.40.2', width: 2160, height: 3840, durationMs: 1, size: 1, poster: { type: 'image/jpeg', width: 360, height: 640 } }
        expect(() => format.checkVideoHeader(header)).not.toThrow()
        expect(() => format.checkVideoHeader({ ...header, width: 2161 })).toThrow('4K')
        expect(() => format.checkVideoHeader({ ...header, height: 4097 })).toThrow('4K')
        expect(() => format.checkVideoHeader({ ...header, codecs: 'hvc1.1,mp4a.40.2' })).not.toThrow()
        expect(format.codecsKnown('hvc1.1,mp4a.40.2')).toBe(false)
        expect(format.codecsKnown('mp4a.40.2, hvc1.1')).toBe(false)
        expect(() => format.checkVideoHeader({ ...header, codecs: 7 })).toThrow('codecs')
        expect(format.codecsKnown('hev1.1.6.L120.90')).toBe(false)
        expect(format.codecsKnown('avc1.640028, opus')).toBe(true)
        expect(format.codecsKnown('avc1.640028, mp4a.40.5')).toBe(false)
    })
})
