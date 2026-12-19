// Turning a picked video into an attachment's parts, with Mediabunny on WebCodecs.
// docs/attachments/design.md, Videos: HEVC where this device can encode it, H.264 otherwise,
// kept up to 4K (shorter side 2160, longer side 4096) and 60 fps, never enlarged, re-encoded only
// when needed. Audio copied when AAC or Opus, else AAC, or Opus where AAC cannot be encoded.
// Written as a fragmented MP4 in order, so each 2 MiB piece is sealed and saved as it is made.
import * as mb from 'mediabunny'
import { DATA_PART_SIZE, codecsKnown } from './format'
import { encodePicture, CantRead } from './image'

const MAX_SHORT = 2160
const MAX_LONG = 4096
const MAX_FPS = 60
const POSTER_SIDE = 640

// bits per pixel per frame a re-encode aims for. A source at or under it is copied as it is
const TARGET_BITS = { avc: 0.1, hevc: 0.07 }

const even = value => Math.max(2, Math.round(value / 2) * 2)

// Opens the file and checks this device can decode its video. Throws CantRead otherwise.
export async function openVideo(blob) {
    const input = new mb.Input({ source: new mb.BlobSource(blob), formats: mb.ALL_FORMATS })
    try {
        const track = await input.getPrimaryVideoTrack()
        if(!track || !(await track.canDecode())) {
            throw new CantRead()
        }
        // the browser may say yes and still refuse this file's own settings, as headless Chrome
        // does for 10-bit HEVC. One frame decoded now refuses such a video at once, rather than
        // after its line is in the note.
        const first = await new mb.VideoSampleSink(track).getSample(await track.getFirstTimestamp())
        if(!first) {
            throw new CantRead()
        }
        first.close()
        // the size it shows at, after its rotation and pixel shape
        return { input, track, audio: await input.getPrimaryAudioTrack(), width: await track.getDisplayWidth(), height: await track.getDisplayHeight() }
    } catch(error) {
        input.dispose?.()
        throw error instanceof CantRead ? error : new CantRead()
    }
}

// What the output will be: its displayed size, and Mediabunny's options for the video and audio,
// empty for a track copied as it is.
export async function planVideo({ track, audio }, { codec: forcedCodec = null } = {}) {
    const displayWidth = await track.getDisplayWidth()
    const displayHeight = await track.getDisplayHeight()
    const scale = Math.min(1, MAX_SHORT / Math.min(displayWidth, displayHeight), MAX_LONG / Math.max(displayWidth, displayHeight))
    const width = scale < 1 ? even(displayWidth * scale) : displayWidth
    const height = scale < 1 ? even(displayHeight * scale) : displayHeight
    // a re-encode is made even, one pixel smaller, never larger: Chrome's H.264 encoder refuses
    // an odd width or height
    const encodeWidth = Math.max(2, width - width % 2)
    const encodeHeight = Math.max(2, height - height % 2)
    // the whole track, not its first frames: a screen recording that starts still has few and small
    // frames there, and a bitrate aimed at those would ruin the rest
    const stats = await track.computePacketStats()
    const fps = stats.averagePacketRate || 30
    const frameRate = fps > MAX_FPS + 0.5 ? MAX_FPS : undefined

    const codec = forcedCodec ?? (await mb.canEncodeVideo('hevc', { width: encodeWidth, height: encodeHeight }) ? 'hevc' : 'avc')
    const sourceCodec = track.codec
    const sourceString = await track.getCodecParameterString() ?? ''
    // plain 8-bit only: H.264 Baseline, Main, Extended or High, HEVC Main or Main Still Picture,
    // as design.md asks. A 10-bit source is re-encoded.
    const avcProfile = parseInt(sourceString.slice(5, 7), 16)
    const hevcProfile = Number(/^hvc1\.[ABC]?(\d+)/.exec(sourceString)?.[1])
    const plain = (sourceCodec === 'avc' && sourceString.startsWith('avc1.') && [66, 77, 88, 100].includes(avcProfile))
        || (sourceCodec === 'hevc' && [1, 3].includes(hevcProfile))
    const copy = !forcedCodec && plain && scale === 1 && !frameRate && !(await track.hasHighDynamicRange())
        && stats.averageBitrate <= width * height * Math.min(fps, MAX_FPS) * TARGET_BITS[sourceCodec]

    // AAC and Opus are copied as they are, which needs no decoder. Other sound is re-encoded, so
    // it needs one, and without one the video goes without its sound.
    let audioOptions = { discard: true }
    const audioString = audio ? await audio.getCodecParameterString() ?? '' : ''
    if(audioString === 'mp4a.40.2' || audioString === 'opus') {
        audioOptions = {}
    } else if(audio && await audio.canDecode()) {
        audioOptions = { codec: await mb.canEncodeAudio('aac') ? 'aac' : 'opus', forceTranscode: true, quality: mb.QUALITY_HIGH }
    }

    if(copy) {
        return { width, height, video: {}, audio: audioOptions }
    }
    return {
        width: encodeWidth,
        height: encodeHeight,
        video: {
            ...(encodeWidth !== displayWidth || encodeHeight !== displayHeight ? { width: encodeWidth, height: encodeHeight, fit: 'contain' } : {}),
            ...(frameRate ? { frameRate } : {}),
            codec,
            bitrate: Math.round(encodeWidth * encodeHeight * Math.min(fps, MAX_FPS) * TARGET_BITS[codec]),
            forceTranscode: true
        },
        audio: audioOptions
    }
}

async function makePoster(track, durationSeconds) {
    const sink = new mb.CanvasSink(track, { poolSize: 1 })
    const first = await track.getFirstTimestamp()
    const wrapped = await sink.getCanvas(first + Math.min(1, durationSeconds / 2))
        ?? await sink.getCanvas(first)
    if(!wrapped) {
        throw new CantRead()
    }
    return encodePicture(wrapped.canvas, { maxSide: POSTER_SIDE })
}

// Cuts what the muxer writes into exact data parts. A full part is handed on only once more
// bytes follow, since only the end says which part is last.
class PartCutter {
    constructor(onPart) {
        this.onPart = onPart
        this.buffer = new Uint8Array(DATA_PART_SIZE)
        this.filled = 0
        this.position = 0
        this.pending = null
        this.number = 0
    }

    async write({ data, position }) {
        if(position !== this.position) {
            throw new Error('The muxer wrote out of order')
        }
        let offset = 0
        while(offset < data.length) {
            if(this.filled === DATA_PART_SIZE) {
                await this.flushPending(false)
                this.pending = this.buffer
                this.buffer = new Uint8Array(DATA_PART_SIZE)
                this.filled = 0
            }
            const take = Math.min(DATA_PART_SIZE - this.filled, data.length - offset)
            this.buffer.set(data.subarray(offset, offset + take), this.filled)
            this.filled += take
            offset += take
        }
        this.position += data.length
    }

    async flushPending(last) {
        if(this.pending) {
            await this.onPart(++this.number, last, this.pending)
            this.pending = null
        }
    }

    async close() {
        if(this.filled === 0) {
            await this.flushPending(true)
            return
        }
        await this.flushPending(false)
        await this.onPart(++this.number, true, this.buffer.slice(0, this.filled))
    }
}

const codecsOf = mimeType => (/codecs="([^"]*)"/.exec(mimeType)?.[1] ?? '').split(',').map(token => token.trim()).filter(Boolean).join(', ')

// Conversion copies each track's own name and language from the source as well as its tags, and a
// stored video carries no metadata of the source. `end` is where the last packet or frame written
// to any track ends, which is how long the stored video plays.
class UnnamedTracksOutput extends mb.Output {
    end = 0

    measured(source) {
        const add = source.add.bind(source)
        source.add = (item, ...rest) => {
            this.end = Math.max(this.end, item.timestamp + item.duration)
            return add(item, ...rest)
        }
        return source
    }

    addVideoTrack(source, { name, languageCode, ...metadata }) {
        return super.addVideoTrack(this.measured(source), metadata)
    }

    addAudioTrack(source, { name, languageCode, ...metadata }) {
        return super.addAudioTrack(this.measured(source), metadata)
    }
}

// Converts and seals one attempt. `sealer` is a fresh VideoSealer, `savePart(n, bytes)` stores a
// sealed part. Returns the number of parts K. Throws when the video cannot be made this way, such as
// a codec the encoder refuses or a copy with codec tokens no reader accepts.
export async function convertVideo(opened, plan, sealer, savePart, { signal } = {}) {
    let failure = null
    const cutter = new PartCutter(async(n, last, bytes) => {
        await savePart(n, await sealer.sealData(n, last, bytes))
    })
    const writable = new WritableStream({
        write: chunk => cutter.write(chunk).catch(error => {
            failure = error
            throw error
        })
    })
    const output = new UnnamedTracksOutput({
        format: new mb.Mp4OutputFormat({ fastStart: 'fragmented' }),
        target: new mb.StreamTarget(writable, { chunked: true, chunkSize: DATA_PART_SIZE })
    })
    // tags: {} writes none, since Mediabunny otherwise copies the source's, location included.
    // tracks: 'primary' keeps the one video and one audio track planVideo looked at, video first:
    // every track, in the source's order, would put an audio-first file's audio token first, or
    // add a second audio track, and `codecs` would then break format.md's form.
    const conversion = await mb.Conversion.init({ input: opened.input, output, video: plan.video, audio: plan.audio, tracks: 'primary', tags: {}, showWarnings: false })
    // a video track the encoder refuses is dropped, which leaves a file with only its audio
    if(!conversion.isValid || !conversion.utilizedTracks.includes(opened.track)) {
        throw new Error('The video track cannot be converted')
    }
    signal?.addEventListener('abort', () => conversion.cancel())
    signal?.throwIfAborted() // an abort before this point reached no listener

    const codecs = output.getMimeType().then(codecsOf)
    codecs.catch(() => {}) // read after execute, which reports a failure itself
    await conversion.execute()
    if(failure) {
        throw failure
    }
    await cutter.close()

    const codecString = await codecs
    if(!codecsKnown(codecString)) {
        throw new Error(`Output codecs ${codecString}`)
    }
    // What was written, not what the source says: Conversion moves the start to 0, so a source whose
    // times start later is shorter than its last time says, and a source cut off early ends where
    // its last readable packet does, which may be on a different track than the source's last.
    const durationSeconds = output.end
    const poster = await makePoster(opened.track, durationSeconds)
    const header = {
        type: 'video/mp4',
        codecs: codecString,
        width: plan.width,
        height: plan.height,
        durationMs: Math.max(1, Math.round(durationSeconds * 1000)),
        size: cutter.position,
        poster: poster.header
    }
    await savePart(0, await sealer.sealHead(header, poster.file))
    return cutter.number + 1
}
