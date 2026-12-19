// A video's stored parts, decrypted, hold an MP4 without the source's metadata, such as its
// location (AGENTS.md). Node has no WebCodecs, so this runs the path that copies the video
// without re-encoding it, and the preview frame, which needs a decoder, is stubbed. The re-encode
// path, and attach() itself, run in Chrome, in test/browser/attach.test.js.
import { describe, it, expect, vi } from 'vitest'
import * as format from '../src/attachments/format'
import { locatedVideoBytes, locatedVideoMetadata } from './fixtures/located-video'

const webp = Uint8Array.from(atob('UklGRkAAAABXRUJQVlA4IDQAAADwAQCdASoBAAEAAQAcJaACdLoB+AAETAAA/vW4f/6aR40jxpHxcP/ugT90CfugT/3NoAAA'), char => char.charCodeAt(0))

vi.mock('mediabunny', async importOriginal => ({
    ...await importOriginal(),
    CanvasSink: class {
        async getCanvas() {
            return { canvas: {} }
        }
    }
}))
vi.mock('../src/attachments/image', async importOriginal => ({
    ...await importOriginal(),
    encodePicture: async() => ({ header: { type: 'image/webp', width: 1, height: 1 }, file: webp })
}))

const mb = await import('mediabunny')
const { convertVideo, planVideo } = await import('../src/attachments/video')
const latin1 = bytes => new TextDecoder('latin1').decode(bytes)

describe('a copied video', () => {
    it('keeps none of the source\'s metadata in the parts it stores', async() => {
        // the source does carry it, so the check below means something
        for(const text of locatedVideoMetadata) {
            expect(latin1(locatedVideoBytes)).toContain(text)
        }

        const input = new mb.Input({ source: new mb.BufferSource(locatedVideoBytes), formats: mb.ALL_FORMATS })
        const opened = { input, track: await input.getPrimaryVideoTrack(), audio: null }
        const plan = { width: 64, height: 48, video: {}, audio: { discard: true } }
        const key = format.newKey()
        const parts = new Map()
        const count = await convertVideo(opened, plan, new format.VideoSealer(key), async(n, bytes) => { parts.set(n, bytes) })

        const head = await format.openPart0(key, parts.get(0))
        expect(head.parts).toBe(count)
        const pieces = []
        for(let n = 1; n < count; n++) {
            pieces.push(await format.openDataPart(key, head, n, parts.get(n)))
        }
        const mp4 = new Uint8Array(await new Blob(pieces).arrayBuffer())
        expect(mp4.length).toBe(head.header.size)
        for(const text of locatedVideoMetadata) {
            expect(latin1(mp4)).not.toContain(text)
        }

        // and it is still the video
        const output = new mb.Input({ source: new mb.BufferSource(mp4), formats: mb.ALL_FORMATS })
        const track = await output.getPrimaryVideoTrack()
        expect(await track.getCodec()).toBe('avc')
        expect(await track.getDisplayWidth()).toBe(64)
    })
})

describe('a video with its audio track first and a second audio track', () => {
    // the fixture's video with two AAC tracks around it, as some phones and screen recorders write
    async function audioFirstSource() {
        const input = new mb.Input({ source: new mb.BufferSource(locatedVideoBytes), formats: mb.ALL_FORMATS })
        const video = await input.getPrimaryVideoTrack()
        const target = new mb.BufferTarget()
        const output = new mb.Output({ format: new mb.Mp4OutputFormat(), target })
        const firstAudio = new mb.EncodedAudioPacketSource('aac')
        const videoSource = new mb.EncodedVideoPacketSource('avc')
        const secondAudio = new mb.EncodedAudioPacketSource('aac')
        output.addAudioTrack(firstAudio)
        output.addVideoTrack(videoSource)
        output.addAudioTrack(secondAudio)
        await output.start()
        // AAC-LC, 48 kHz, stereo. The packets are never decoded, only copied
        const decoderConfig = { codec: 'mp4a.40.2', numberOfChannels: 2, sampleRate: 48000, description: Uint8Array.of(0x11, 0x90) }
        for(let index = 0; index < 40; index++) {
            const packet = new mb.EncodedPacket(new Uint8Array(20).fill(index), 'key', index * 1024 / 48000, 1024 / 48000)
            await firstAudio.add(packet, index === 0 ? { decoderConfig } : undefined)
            await secondAudio.add(packet, index === 0 ? { decoderConfig } : undefined)
        }
        let first = true
        for await (const packet of new mb.EncodedPacketSink(video).packets()) {
            await videoSource.add(packet, first ? { decoderConfig: await video.getDecoderConfig() } : undefined)
            first = false
        }
        await output.finalize()
        return new Uint8Array(target.buffer)
    }

    it('stores the primary video and audio track, video first, so its codecs keep format.md\'s form', async() => {
        const source = new mb.Input({ source: new mb.BufferSource(await audioFirstSource()), formats: mb.ALL_FORMATS })
        expect((await source.getTracks()).map(track => track.type)).toEqual(['audio', 'video', 'audio'])
        const opened = { input: source, track: await source.getPrimaryVideoTrack(), audio: await source.getPrimaryAudioTrack() }
        const plan = { width: 64, height: 48, video: {}, audio: {} }
        const key = format.newKey()
        const parts = new Map()
        const count = await convertVideo(opened, plan, new format.VideoSealer(key), async(n, bytes) => { parts.set(n, bytes) })

        const head = await format.openPart0(key, parts.get(0))
        expect(head.parts).toBe(count)
        expect(head.header.codecs).toMatch(/^avc1\.[0-9a-fA-F]+, mp4a\.40\.2$/)
        expect(head.header.durationMs).toBe(1000)
        const pieces = []
        for(let n = 1; n < count; n++) {
            pieces.push(await format.openDataPart(key, head, n, parts.get(n)))
        }
        const stored = new mb.Input({ source: new mb.BufferSource(new Uint8Array(await new Blob(pieces).arrayBuffer())), formats: mb.ALL_FORMATS })
        expect((await stored.getTracks()).map(track => track.type)).toEqual(['video', 'audio'])
    })
})

describe('a video with non-square pixels', () => {
    // the fixture's 64x48 frames marked as twice as wide as tall, so it shows as 128x48, as
    // anamorphic camcorder and DVD sources do
    async function anamorphicSource() {
        const input = new mb.Input({ source: new mb.BufferSource(locatedVideoBytes), formats: mb.ALL_FORMATS })
        const video = await input.getPrimaryVideoTrack()
        const target = new mb.BufferTarget()
        const output = new mb.Output({ format: new mb.Mp4OutputFormat(), target })
        const videoSource = new mb.EncodedVideoPacketSource('avc')
        output.addVideoTrack(videoSource)
        await output.start()
        let first = true
        for await (const packet of new mb.EncodedPacketSink(video).packets()) {
            const decoderConfig = { ...await video.getDecoderConfig(), displayAspectWidth: 128, displayAspectHeight: 48 }
            await videoSource.add(packet, first ? { decoderConfig } : undefined)
            first = false
        }
        await output.finalize()
        return new Uint8Array(target.buffer)
    }

    it('stores it at the size it is shown, and plays at that size', async() => {
        const source = new mb.Input({ source: new mb.BufferSource(await anamorphicSource()), formats: mb.ALL_FORMATS })
        const track = await source.getPrimaryVideoTrack()
        expect([await track.getCodedWidth(), await track.getDisplayWidth()]).toEqual([64, 128])
        const opened = { input: source, track, audio: null }
        const plan = await planVideo(opened)
        expect([plan.width, plan.height]).toEqual([128, 48])

        const key = format.newKey()
        const parts = new Map()
        // Node has no encoder, so this is the copy path. test/browser/attach.test.js takes such a
        // source through attach(), copied and re-encoded.
        const count = await convertVideo(opened, { ...plan, video: {} }, new format.VideoSealer(key), async(n, bytes) => { parts.set(n, bytes) })
        const head = await format.openPart0(key, parts.get(0))
        expect(head.parts).toBe(count)
        expect([head.header.width, head.header.height, head.header.durationMs]).toEqual([128, 48, 1000])
        const pieces = []
        for(let n = 1; n < count; n++) {
            pieces.push(await format.openDataPart(key, head, n, parts.get(n)))
        }
        const stored = new mb.Input({ source: new mb.BufferSource(new Uint8Array(await new Blob(pieces).arrayBuffer())), formats: mb.ALL_FORMATS })
        expect(await (await stored.getPrimaryVideoTrack()).getDisplayWidth()).toBe(128)
    })
})

// the fixture's video written again through Mediabunny, its packets changed by `change`, as `format`
async function rewritten({ format: outputFormat = new mb.Mp4OutputFormat(), change = packet => packet, trackMetadata = {}, audio = false } = {}) {
    const input = new mb.Input({ source: new mb.BufferSource(locatedVideoBytes), formats: mb.ALL_FORMATS })
    const video = await input.getPrimaryVideoTrack()
    const target = new mb.BufferTarget()
    const output = new mb.Output({ format: outputFormat, target })
    const videoSource = new mb.EncodedVideoPacketSource('avc')
    const audioSource = new mb.EncodedAudioPacketSource('aac')
    output.addVideoTrack(videoSource, trackMetadata)
    if(audio) {
        output.addAudioTrack(audioSource, trackMetadata)
    }
    await output.start()
    let decoderConfig = await video.getDecoderConfig()
    for await (const packet of new mb.EncodedPacketSink(video).packets()) {
        await videoSource.add(change(packet), decoderConfig ? { decoderConfig } : undefined)
        decoderConfig = undefined
    }
    if(audio) {
        const audioConfig = { codec: 'mp4a.40.2', numberOfChannels: 2, sampleRate: 48000, description: Uint8Array.of(0x11, 0x90) }
        for(let index = 0; index < 40; index++) {
            await audioSource.add(new mb.EncodedPacket(new Uint8Array(20), 'key', index * 1024 / 48000, 1024 / 48000), index === 0 ? { decoderConfig: audioConfig } : undefined)
        }
    }
    await output.finalize()
    return new Uint8Array(target.buffer)
}

async function openedFrom(bytes) {
    const input = new mb.Input({ source: new mb.BufferSource(bytes), formats: mb.ALL_FORMATS })
    return { input, track: await input.getPrimaryVideoTrack(), audio: await input.getPrimaryAudioTrack() }
}

// converts without re-encoding unless `plan` says otherwise, and gives the parts as stored
async function convert(bytes, plan = {}, options = {}) {
    const key = format.newKey()
    const parts = new Map()
    const count = await convertVideo(await openedFrom(bytes), { width: 64, height: 48, video: {}, audio: {}, ...plan }, new format.VideoSealer(key), async(n, part) => { parts.set(n, part) }, options)
    const head = await format.openPart0(key, parts.get(0))
    expect(head.parts).toBe(count)
    const pieces = []
    for(let n = 1; n < count; n++) {
        pieces.push(await format.openDataPart(key, head, n, parts.get(n)))
    }
    return { header: head.header, mp4: new Uint8Array(await new Blob(pieces).arrayBuffer()) }
}

describe('a video\'s tracks', () => {
    it('keep neither the name nor the language the source gave them', async() => {
        const source = await rewritten({ trackMetadata: { name: 'SourceTrackNameXYZ', languageCode: 'fra' }, audio: true })
        expect(latin1(source)).toContain('SourceTrackNameXYZ')
        const { mp4 } = await convert(source)
        expect(latin1(mp4)).not.toContain('SourceTrackNameXYZ')
        const stored = await openedFrom(mp4)
        expect([await stored.track.getLanguageCode(), await stored.audio.getLanguageCode()]).toEqual(['und', 'und'])
    })
})

describe('a video\'s AAC sound', () => {
    it('is copied as it is, also where this browser cannot decode it', async() => {
        const opened = await openedFrom(await rewritten({ audio: true }))
        expect(await opened.audio.getCodecParameterString()).toBe('mp4a.40.2')
        opened.audio.canDecode = async() => false
        const plan = await planVideo(opened)
        expect(plan.audio).toEqual({})

        // the video copied too, since Node has no encoder
        const key = format.newKey()
        const parts = new Map()
        const count = await convertVideo(opened, { ...plan, video: {} }, new format.VideoSealer(key), async(n, part) => { parts.set(n, part) })
        const head = await format.openPart0(key, parts.get(0))
        expect(head.parts).toBe(count)
        expect(head.header.codecs).toMatch(/^avc1\.[0-9a-fA-F]+, mp4a\.40\.2$/)
        const pieces = []
        for(let n = 1; n < count; n++) {
            pieces.push(await format.openDataPart(key, head, n, parts.get(n)))
        }
        const stored = await openedFrom(new Uint8Array(await new Blob(pieces).arrayBuffer()))
        expect(await stored.audio?.getCodecParameterString()).toBe('mp4a.40.2')
    })
})

describe('a video\'s length', () => {
    it('is how long it plays, also when the source\'s times start late or the source is cut off', async() => {
        expect((await convert(await rewritten())).header.durationMs).toBe(1000)

        // as a recording cut from a longer one keeps the longer one's clock
        const late = await rewritten({ format: new mb.MkvOutputFormat(), change: packet => packet.clone({ timestamp: packet.timestamp + 100 }) })
        expect(await (await openedFrom(late)).input.getFirstTimestamp()).toBeGreaterThan(99)
        expect((await convert(late)).header.durationMs).toBeCloseTo(1000, -2)

        // as an interrupted download ends in the middle of its last frames
        const whole = await rewritten({ format: new mb.Mp4OutputFormat({ fastStart: 'in-memory' }) })
        const { durationMs } = (await convert(whole.slice(0, whole.length - 300))).header
        expect(durationMs).toBeGreaterThan(300)
        expect(durationMs).toBeLessThanOrEqual(1000)
    })
})

describe('a conversion that cannot give the video', () => {
    it('fails before it starts when the encoder refuses the video, rather than storing only the sound', async() => {
        const saved = []
        // Node has no encoder, as a device that refuses this codec at this size
        const plan = { width: 64, height: 48, video: { codec: 'hevc', forceTranscode: true }, audio: {} }
        const error = await convertVideo(await openedFrom(await rewritten({ audio: true })), plan, new format.VideoSealer(format.newKey()), async n => { saved.push(n) }).catch(error => error)
        expect(error.message).toBe('The video track cannot be converted')
        // not a file that cannot be read: attach.js then tries once more as H.264
        expect(error.name).not.toBe('CantRead')
        expect(saved).toEqual([])
    })

    it('does not start once it was cancelled, such as by logging out while it was being planned', async() => {
        const saved = []
        const plan = { width: 64, height: 48, video: {}, audio: {} }
        await expect(convertVideo(await openedFrom(await rewritten()), plan, new format.VideoSealer(format.newKey()), async n => { saved.push(n) }, { signal: AbortSignal.abort() })).rejects.toThrow()
        expect(saved).toEqual([])
    })
})

describe('planning a re-encode', () => {
    // a source that cannot be copied, such as a VP9 screen recording made in a browser
    const source = (width, height) => ({
        track: {
            codec: 'vp9',
            getDisplayWidth: async() => width,
            getDisplayHeight: async() => height,
            computePacketStats: async() => ({ averagePacketRate: 30, averageBitrate: 1000000 }),
            getCodecParameterString: async() => 'vp09.00.10.08',
            hasHighDynamicRange: async() => false
        },
        audio: null
    })

    it('makes an odd width or height even, since Chrome\'s H.264 encoder refuses odd ones', async() => {
        const plan = await planVideo(source(1081, 2401))
        expect(plan.video).toMatchObject({ width: 1080, height: 2400 })
        expect([plan.width, plan.height]).toEqual([1080, 2400])
    })

    // an H.264 source under the target bitrate, which is copied only when it is plain 8-bit
    const h264 = codecString => ({
        track: { ...source(1080, 2400).track, codec: 'avc', getCodecParameterString: async() => codecString },
        audio: null
    })

    it('copies a plain 8-bit H.264 source and re-encodes a 10-bit one', async() => {
        expect((await planVideo(h264('avc1.640028'))).video).toEqual({})
        expect((await planVideo(h264('avc1.6E0028'))).video).not.toEqual({})
        expect((await planVideo(h264('avc3.640028'))).video).not.toEqual({})
    })

    it('aims the bitrate at the whole track, not at a start with few frames, as a screen recording has', async() => {
        const recording = source(1080, 2400)
        recording.track.computePacketStats = async(count = Infinity) => count < 1000
            ? { averagePacketRate: 4, averageBitrate: 100000 }
            : { averagePacketRate: 30, averageBitrate: 8000000 }
        expect((await planVideo(recording)).video.bitrate).toBe(Math.round(1080 * 2400 * 30 * 0.1))
    })

    it('leaves an even size that fits as it is', async() => {
        const plan = await planVideo(source(1080, 2400))
        expect(plan.video.width).toBeUndefined()
        expect([plan.width, plan.height]).toEqual([1080, 2400])
    })
})
