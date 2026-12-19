// Attaching through attach() with the browser's own decoders and encoders, nothing stubbed: what
// the stored parts hold once decrypted (AGENTS.md, the metadata rule), and sources unlike a
// phone's camera file (the video sources rule).
import { describe, it, expect, beforeEach } from 'vitest'
import * as mb from 'mediabunny'
import { attach, attachEach, attachMessages } from '../../src/attachments/attach'
import * as format from '../../src/attachments/format'
import * as local from '../../src/attachments/local'
import { db } from '../../src/db'
import { ACCOUNT, cleanDevice, storedAttachment, latin1 } from './helpers'
import { locatedVideoMetadata } from '../fixtures/located-video'
import { undecodableSound, oddSize, oddWidth, oddHeight, tenBitH264, tenBitHevc, stillOpening, locatedVp9, anamorphicH264, anamorphicVp9, audioFirstH264, audioFirstVp9, lateH264, lateVp9, wholeH264, wholeVp9, indexLastH264, indexLastVp9 } from '../fixtures/videos'

beforeEach(cleanDevice)

const open = bytes => new mb.Input({ source: new mb.BufferSource(bytes), formats: mb.ALL_FORMATS })

// where each track's packets end in an MP4, in seconds
async function packetEnds(mp4) {
    return Promise.all((await open(mp4).getTracks()).map(async track => {
        let end = 0
        for await (const packet of new mb.EncodedPacketSink(track).packets()) {
            end = Math.max(end, packet.timestamp + packet.duration)
        }
        return { type: track.type, end }
    }))
}

// how long a stored video plays: where its last packet ends, on whichever track
const playedMs = async mp4 => Math.round(Math.max(...(await packetEnds(mp4)).map(track => track.end)) * 1000)

// the chunks of a WebP file as [name, contents]. Metadata would be in ICCP, EXIF or XMP chunks.
function webpChunks(bytes) {
    expect([latin1(bytes.subarray(0, 4)), latin1(bytes.subarray(8, 12))]).toEqual(['RIFF', 'WEBP'])
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const chunks = []
    for(let at = 12; at + 8 <= bytes.length;) {
        const size = view.getUint32(at + 4, true)
        chunks.push([latin1(bytes.subarray(at, at + 4)), latin1(bytes.subarray(at + 8, at + 8 + size))])
        at += 8 + size + size % 2
    }
    return chunks
}

// the chunks that hold a picture, not metadata
const PICTURE_CHUNKS = ['VP8 ', 'VP8L', 'VP8X', 'ALPH']

// Checks a stored WebP holds its picture and no metadata but what this browser writes into every
// WebP it makes from a canvas, whatever was drawn: Chrome adds its own sRGB profile.
async function expectOnlyPicture(webp) {
    const blank = new OffscreenCanvas(1, 1)
    blank.getContext('2d').fillRect(0, 0, 1, 1)
    const browsers = webpChunks(new Uint8Array(await (await blank.convertToBlob({ type: 'image/webp' })).arrayBuffer()))
    const notPicture = chunks => chunks.filter(([name]) => !PICTURE_CHUNKS.includes(name))
    expect(notPicture(webpChunks(webp))).toEqual(notPicture(browsers))
}

// the preview frame stored in a video's part 0
async function storedPoster(line) {
    const key = format.lineKey(line)
    const id = await format.attachmentId(key)
    return (await format.openPart0(key, await local.getPart(id, 0))).poster
}

// An EXIF block as a phone camera writes one: a description, rotated a quarter turn (orientation
// 6), and where it was taken.
function exif() {
    const tiff = new DataView(new ArrayBuffer(174))
    const ascii = (offset, text) => [...text].forEach((char, index) => tiff.setUint8(offset + index, char.charCodeAt(0)))
    const entry = (at, tag, type, count, value) => {
        tiff.setUint16(at, tag, true)
        tiff.setUint16(at + 2, type, true)
        tiff.setUint32(at + 4, count, true)
        type === 3 ? tiff.setUint16(at + 8, value, true) : tiff.setUint32(at + 8, value, true)
    }
    const rationals = (at, values) => values.forEach((value, index) => {
        tiff.setUint32(at + index * 8, value, true)
        tiff.setUint32(at + index * 8 + 4, 1, true)
    })
    ascii(0, 'II')
    tiff.setUint16(2, 42, true)
    tiff.setUint32(4, 8, true)
    // IFD0 at 8: description, orientation, GPS
    tiff.setUint16(8, 3, true)
    entry(10, 0x010e, 2, 21, 50)
    entry(22, 0x0112, 3, 1, 6)
    entry(34, 0x8825, 4, 1, 72)
    ascii(50, 'SourceDescriptionXYZ')
    // GPS IFD at 72: 48 51 30 N, 2 17 40 E
    tiff.setUint16(72, 4, true)
    entry(74, 0x0001, 2, 2, 'N'.charCodeAt(0))
    entry(86, 0x0002, 5, 3, 126)
    entry(98, 0x0003, 2, 2, 'E'.charCodeAt(0))
    entry(110, 0x0004, 5, 3, 150)
    rationals(126, [48, 51, 30])
    rationals(150, [2, 17, 40])
    const body = new Uint8Array(tiff.buffer)
    const segment = new Uint8Array(4 + 6 + body.length)
    segment.set([0xff, 0xe1, (segment.length - 2) >> 8, (segment.length - 2) & 0xff])
    segment.set([...'Exif'].map(char => char.charCodeAt(0)).concat(0, 0), 4)
    segment.set(body, 10)
    return segment
}

// a 40x20 JPEG photo with that EXIF block, shown 20x40 once rotated
async function photo() {
    const canvas = new OffscreenCanvas(40, 20)
    const context = canvas.getContext('2d')
    context.fillStyle = 'red'
    context.fillRect(0, 0, 20, 20)
    context.fillStyle = 'blue'
    context.fillRect(20, 0, 20, 20)
    const jpeg = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg' })).arrayBuffer())
    const block = exif()
    const bytes = new Uint8Array(jpeg.length + block.length)
    bytes.set(jpeg.subarray(0, 2)) // the start of image marker
    bytes.set(block, 2)
    bytes.set(jpeg.subarray(2), 2 + block.length)
    return new File([bytes], 'IMG_0001.jpg', { type: 'image/jpeg' })
}

// the name inside the Display P3 profile Chrome writes, in the profile's UTF-16
const P3_NAME = [...'Display P3'].join('\u0000')

// A 40x20 JPEG photo in Display P3, so it carries an ICC profile, with an XMP block that describes
// it and says where it was taken, as photo editors write one
async function photoWithXmpAndIcc() {
    const canvas = new OffscreenCanvas(40, 20)
    const context = canvas.getContext('2d', { colorSpace: 'display-p3' })
    context.fillStyle = 'red'
    context.fillRect(0, 0, 40, 20)
    const jpeg = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg' })).arrayBuffer())
    const xmp = new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0'
        + '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        + '<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:exif="http://ns.adobe.com/exif/1.0/"'
        + ' dc:description="SourceXmpXYZ" exif:GPSLatitude="48,51.5N" exif:GPSLongitude="2,17.67E"/></rdf:RDF></x:xmpmeta>')
    const segment = new Uint8Array(4 + xmp.length)
    segment.set([0xff, 0xe1, (segment.length - 2) >> 8, (segment.length - 2) & 0xff])
    segment.set(xmp, 4)
    const bytes = new Uint8Array(jpeg.length + segment.length)
    bytes.set(jpeg.subarray(0, 2)) // the start of image marker
    bytes.set(segment, 2)
    bytes.set(jpeg.subarray(2), 2 + segment.length)
    return new File([bytes], 'edited.jpg', { type: 'image/jpeg' })
}

const tracksOf = async mp4 => Promise.all((await open(mp4).getTracks()).map(async track => ({ type: track.type, codec: track.codec, width: track.type === 'video' ? await track.getDisplayWidth() : null, height: track.type === 'video' ? await track.getDisplayHeight() : null })))

// locatedVp9's video with PCM sound, which is re-encoded too, both tracks named and in French
async function namedTracksVp9() {
    const video = await open(locatedVp9).getPrimaryVideoTrack()
    const target = new mb.BufferTarget()
    const output = new mb.Output({ format: new mb.Mp4OutputFormat(), target })
    const videoSource = new mb.EncodedVideoPacketSource('vp9')
    const audioSource = new mb.EncodedAudioPacketSource('pcm-s16')
    output.addVideoTrack(videoSource, { name: 'SourceVideoTrackXYZ', languageCode: 'fra' })
    output.addAudioTrack(audioSource, { name: 'SourceAudioTrackXYZ', languageCode: 'fra' })
    await output.start()
    let decoderConfig = await video.getDecoderConfig()
    for await (const packet of new mb.EncodedPacketSink(video).packets()) {
        await videoSource.add(packet, decoderConfig ? { decoderConfig } : undefined)
        decoderConfig = undefined
    }
    // a second of silence, 10 ms per packet
    const audioConfig = { codec: 'pcm-s16', numberOfChannels: 1, sampleRate: 48000 }
    for(let index = 0; index < 100; index++) {
        await audioSource.add(new mb.EncodedPacket(new Uint8Array(960), 'key', index / 100, 1 / 100), index === 0 ? { decoderConfig: audioConfig } : undefined)
    }
    await output.finalize()
    return new Uint8Array(target.buffer)
}

describe('a stored photo', () => {
    it('holds none of the source\'s metadata, its rotation drawn into the pixels instead', async() => {
        const file = await photo()
        const source = new Uint8Array(await file.arrayBuffer())
        // the source does carry it, and the browser reads it, so the checks below mean something
        expect(latin1(source)).toContain('Exif')
        expect(latin1(source)).toContain('SourceDescriptionXYZ')
        const decoded = await createImageBitmap(file, { imageOrientation: 'from-image' })
        expect([decoded.width, decoded.height]).toEqual([20, 40])

        const line = await attach(file, ACCOUNT)
        // the line has the shape it shows at, rotated, so its box is drawn upright from the start
        expect(line).toMatch(/ "20x40"\)$/)
        const { header, file: stored } = await storedAttachment(line)
        expect(header).toEqual({ type: 'image/webp', width: 20, height: 40 })
        expect(latin1(stored)).not.toContain('Exif')
        expect(latin1(stored)).not.toContain('EXIF')
        expect(latin1(stored)).not.toContain('SourceDescriptionXYZ')
        await expectOnlyPicture(stored)
        // and it is that picture, the red half now on top
        const bitmap = await createImageBitmap(new Blob([stored], { type: header.type }))
        const canvas = new OffscreenCanvas(20, 40)
        const context = canvas.getContext('2d')
        context.drawImage(bitmap, 0, 0)
        const [top, bottom] = [context.getImageData(10, 5, 1, 1).data, context.getImageData(10, 35, 1, 1).data]
        expect(top[0]).toBeGreaterThan(200)
        expect(bottom[2]).toBeGreaterThan(200)
    })

    it('holds neither the source\'s XMP nor its ICC profile', async() => {
        const file = await photoWithXmpAndIcc()
        const source = latin1(new Uint8Array(await file.arrayBuffer()))
        // the source does carry both, so the checks below mean something
        expect(source).toContain('ICC_PROFILE')
        expect(source).toContain(P3_NAME)
        expect(source).toContain('SourceXmpXYZ')

        const { header, file: stored } = await storedAttachment(await attach(file, ACCOUNT))
        expect(header).toEqual({ type: 'image/webp', width: 40, height: 20 })
        await expectOnlyPicture(stored)
        for(const text of ['ICC_PROFILE', P3_NAME, 'XMP', 'xap/1.0', 'SourceXmpXYZ', '48,51.5N']) {
            expect(latin1(stored)).not.toContain(text)
        }
    })
})

describe('a stored video that was re-encoded', () => {
    it('holds none of the source\'s metadata, in the video or in its preview frame', async() => {
        for(const text of locatedVideoMetadata) {
            expect(latin1(locatedVp9)).toContain(text)
        }
        const line = await attach(new File([locatedVp9], 'clip.mp4', { type: 'video/mp4' }), ACCOUNT)
        const { header, mp4 } = await storedAttachment(line)
        // VP9 is never copied, so this went through the encoder
        expect(header.codecs).toMatch(/^(avc1|hvc1)\./)
        expect(header.durationMs).toBe(1000)
        const poster = await storedPoster(line)
        await expectOnlyPicture(poster)
        for(const text of locatedVideoMetadata) {
            expect(latin1(mp4)).not.toContain(text)
            expect(latin1(poster)).not.toContain(text)
        }
    })

    it('keeps neither the name nor the language the source gave its tracks', async() => {
        const source = await namedTracksVp9()
        expect(latin1(source)).toContain('SourceVideoTrackXYZ')
        expect(latin1(source)).toContain('SourceAudioTrackXYZ')
        expect(await Promise.all((await open(source).getTracks()).map(track => track.getLanguageCode()))).toEqual(['fra', 'fra'])

        const { header, mp4 } = await storedAttachment(await attach(new File([source], 'named.mp4', { type: 'video/mp4' }), ACCOUNT))
        // VP9 and PCM are never copied, so both tracks went through an encoder
        expect(header.codecs).toMatch(/^(avc1|hvc1)\.[^,]+, (mp4a\.40\.2|opus)$/)
        expect(latin1(mp4)).not.toContain('SourceVideoTrackXYZ')
        expect(latin1(mp4)).not.toContain('SourceAudioTrackXYZ')
        const tracks = await open(mp4).getTracks()
        expect(await Promise.all(tracks.map(track => track.getLanguageCode()))).toEqual(['und', 'und'])
        expect(await Promise.all(tracks.map(track => track.getName()))).toEqual([null, null])
    })
})

const typeOf = name => name.endsWith('.mkv') ? 'video/x-matroska' : name.endsWith('.webm') ? 'video/webm' : 'video/mp4'

// Attaches `bytes` through the client's own attach code, as picking it in a note does. It must
// either go into the note and be stored at the length the stored file plays, or be refused with a
// message and leave nothing behind, never be a line that cannot be finished. Returns what was
// stored, or { refused: true }.
async function attachOrRefuse(bytes, name) {
    const before = await db.attachments.count()
    const lines = []
    const outcome = await attachEach([new File([bytes], name, { type: typeOf(name) })], {
        attach: file => attach(file, ACCOUNT),
        stillOpen: () => true,
        insert: line => lines.push(line),
        cancel: async() => {}
    })
    if(lines.length === 0) {
        expect(attachMessages(outcome)).toEqual([{ title: 'Not attached', message: `${name} can't be read here.` }])
        expect(await db.attachments.count()).toBe(before)
        return { refused: true }
    }
    // storedAttachment also checks the entry finished preparing
    const stored = await storedAttachment(lines[0])
    expect(stored.header.durationMs).toBe(await playedMs(stored.mp4))
    return { ...stored, line: lines[0] }
}

// Attaches `bytes`, which must not be refused
async function attachVideo(bytes, name) {
    const stored = await attachOrRefuse(bytes, name)
    expect(stored.refused).toBeUndefined()
    return stored
}

describe('a video unlike a phone camera\'s', () => {
    it('with sound this browser cannot decode attaches without the sound, at the length it plays', async() => {
        expect(await AudioDecoder.isConfigSupported({ codec: 'ac-3', sampleRate: 48000, numberOfChannels: 2 })).toMatchObject({ supported: false })
        const { header, mp4 } = await attachVideo(undecodableSound, 'ac3.mp4')
        // and none of it was lost
        expect(header.durationMs).toBe(1000)
        expect(header.codecs).not.toContain(',')
        expect((await tracksOf(mp4)).map(track => track.type)).toEqual(['video'])
    })

    it('at an odd size attaches one pixel smaller, at the length it plays', async() => {
        const { header, mp4 } = await attachVideo(oddSize, 'odd.webm')
        expect([header.width, header.height, header.durationMs]).toEqual([64, 48, 1000])
        expect((await tracksOf(mp4))[0].width).toBe(64)
    })

    it.each([['width', oddWidth, [65, 48]], ['height', oddHeight, [64, 49]]])('with only its %s odd attaches one pixel smaller on that side only, at the length it plays', async(side, bytes, size) => {
        const source = await open(bytes).getPrimaryVideoTrack()
        expect([await source.getDisplayWidth(), await source.getDisplayHeight()]).toEqual(size)
        const { header, mp4 } = await attachVideo(bytes, `odd-${side}.webm`)
        expect([header.width, header.height, header.durationMs]).toEqual([64, 48, 1000])
        const [track] = await tracksOf(mp4)
        expect([track.width, track.height]).toEqual([64, 48])
    })

    // Attached as 8-bit where this browser decodes it, else refused at once with a message
    async function attachTenBit(bytes, name) {
        const stored = await attachOrRefuse(bytes, name)
        if(stored.refused) {
            return 'refused'
        }
        expect(stored.header.durationMs).toBe(1000)
        // H.264 Baseline, Main or High, or HEVC Main: format.md's plain 8-bit
        expect(stored.header.codecs).toMatch(/^(avc1\.(42|4D|64)|hvc1\.1\.)/i)
        return 'attached'
    }

    it('in 10-bit H.264 attaches re-encoded as 8-bit, at the length it plays', async() => {
        // Chrome decodes it in software, so it is never refused here
        expect(await attachTenBit(tenBitH264, 'h264-10bit.mp4')).toBe('attached')
    })

    it('in 10-bit HEVC attaches re-encoded as 8-bit where the browser decodes it, and is refused at once where not', async() => {
        // headless Chrome offers a decoder for it, then refuses the file's settings, so here it is
        // refused. A Chrome with a hardware HEVC decoder attaches it.
        expect(['attached', 'refused']).toContain(await attachTenBit(tenBitHevc, 'hevc-10bit.mp4'))
    })

    it('opening on a still picture attaches at its whole length, the length it plays', async() => {
        const { header } = await attachVideo(stillOpening, 'still.mp4')
        expect(header.durationMs).toBe(3000)
        expect([header.width, header.height]).toEqual([64, 48])
    })

    it('that this browser cannot read at all is refused with a message', async() => {
        expect((await attachOrRefuse(new Uint8Array(1000).fill(7), 'broken.mp4')).refused).toBe(true)
    })
})

// Each kind of source through both paths: H.264 under the copy bitrate is copied as it is, and VP9
// is always re-encoded.
describe('a video unlike a phone camera\'s, copied and re-encoded', () => {
    const sources = {
        copied: { anamorphic: anamorphicH264, audioFirst: audioFirstH264, late: lateH264, whole: wholeH264, indexLast: indexLastH264 },
        're-encoded': { anamorphic: anamorphicVp9, audioFirst: audioFirstVp9, late: lateVp9, whole: wholeVp9, indexLast: indexLastVp9 }
    }
    const paths = Object.keys(sources)

    // attaches `bytes` and checks it went the way `path` says: a copy keeps the source's codec
    // string, a re-encode gives H.264 or HEVC
    async function attachBy(bytes, name, path) {
        const stored = await attachVideo(bytes, name)
        const video = stored.header.codecs.split(', ')[0]
        if(path === 'copied') {
            expect(video).toBe(await (await open(bytes).getPrimaryVideoTrack()).getCodecParameterString())
        } else {
            expect(video).toMatch(/^(avc1|hvc1)\./)
        }
        return { ...stored, input: open(stored.mp4) }
    }

    it.each(paths)('with non-square pixels, %s, is stored at the size it is shown, at the length it plays', async path => {
        const source = await (await open(sources[path].anamorphic).getPrimaryVideoTrack())
        expect([await source.getCodedWidth(), await source.getDisplayWidth(), await source.getDisplayHeight()]).toEqual([64, 128, 48])
        const { header, input, line } = await attachBy(sources[path].anamorphic, 'anamorphic.mp4', path)
        expect([header.width, header.height, header.durationMs]).toEqual([128, 48, 1000])
        // the line has the shape it shows at, so its box is as wide before part 0 is read
        expect(format.lineShape(line)).toEqual({ width: 128, height: 48 })
        const track = await input.getPrimaryVideoTrack()
        expect([await track.getDisplayWidth(), await track.getDisplayHeight()]).toEqual([128, 48])
        // a copy keeps the source's pixels, and a re-encode draws square ones
        expect(await track.getCodedWidth()).toBe(path === 'copied' ? 64 : 128)
    })

    it.each(paths)('with its sound track first and a second sound track, %s, keeps the video and its first sound, at the length it plays', async path => {
        const source = open(sources[path].audioFirst)
        expect((await source.getTracks()).map(track => track.type)).toEqual(['audio', 'video', 'audio'])
        const { header, input } = await attachBy(sources[path].audioFirst, 'audio-first.mp4', path)
        expect(header.durationMs).toBe(1000)
        expect(header.codecs).toMatch(/^[^,]+, mp4a\.40\.2$/)
        expect((await input.getTracks()).map(track => track.type)).toEqual(['video', 'audio'])
    })

    it.each(paths)('whose first frame comes after zero, %s, is stored at the length it plays', async path => {
        expect(await open(sources[path].late).getFirstTimestamp()).toBeCloseTo(0.5)
        const { header, input } = await attachBy(sources[path].late, path === 'copied' ? 'late.mkv' : 'late.webm', path)
        expect(header.durationMs).toBeCloseTo(1000, -2)
        expect(await input.getFirstTimestamp()).toBeCloseTo(0, 1)
    })

    // Cut where the video's last frame ends later than its sound's, so a length taken from the
    // track that ends first is too short.
    it.each(paths)('with its index first, cut off partway, %s, is stored at the length it plays', async path => {
        const whole = sources[path].whole
        const { header, mp4 } = await attachBy(whole.slice(0, Math.round(whole.length * 0.7)), 'cut.mp4', path)
        const ends = await packetEnds(mp4)
        expect(ends.map(track => track.type)).toEqual(['video', 'audio'])
        expect(ends[0].end).toBeGreaterThan(ends[1].end)
        expect(header.durationMs).toBe(Math.round(ends[0].end * 1000))
        expect(header.durationMs).toBeGreaterThan(300)
        expect(header.durationMs).toBeLessThan(1000)
    })

    // A normal MP4 has its index after the video data, so a download cut off partway has no index,
    // and nothing says where its frames are
    it.each(paths)('with its index at the end, cut off partway, %s, is refused with a message', async path => {
        const whole = sources[path].indexLast
        const cut = whole.slice(0, Math.round(whole.length * 0.5))
        expect(latin1(whole).indexOf('moov')).toBeGreaterThan(latin1(whole).indexOf('mdat'))
        expect(latin1(cut)).toContain('mdat')
        expect(latin1(cut)).not.toContain('moov')
        expect((await attachOrRefuse(cut, 'cut.mp4')).refused).toBe(true)
        // the whole file does attach, the way `path` says
        await attachBy(whole, 'whole.mp4', path)
    })
})
