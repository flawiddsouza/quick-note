// The attachment format shared with Writer: docs/attachments/format.md is the contract.
// Reference lines, ids, and sealing and opening parts. Nothing here touches storage or the network.
import { toHex } from '../crypto'

const subtle = globalThis.crypto.subtle
const encoder = new TextEncoder()
const strictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export const PART_MAX = 2097168 // 2 MiB plus a 16-byte tag
export const DATA_PART_SIZE = 2097152
export const PART0_MIN = 31
export const DATA_PART_MIN = 17
export const SIZE_MAX = 4503599623176192 // (2^31 - 2) x 2 MiB, so K fits a signed 32-bit integer
const NUMBER_MAX = Number.MAX_SAFE_INTEGER

export const LAYOUT_IMAGE = 0x01
export const LAYOUT_VIDEO = 0x02

const KEY_PATTERN = '[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]'
const SIDE = '[1-9][0-9]{0,4}'
const LINE = new RegExp(`^!\\[[^\\[\\]\\r\\n]*\\]\\(att:(${KEY_PATTERN})(?: "(${SIDE})x(${SIDE})")?\\)$`)
const USED = new RegExp(`att:(${KEY_PATTERN})`, 'g')

// The key of a line that is a reference as a whole, or null.
export function lineKey(line) {
    const match = LINE.exec(line)
    return match ? match[1] : null
}

// The shape a whole-line reference gives, { width, height }, or null for a line without one.
export function lineShape(line) {
    const match = LINE.exec(line)
    return match?.[2] ? { width: Number(match[2]), height: Number(match[3]) } : null
}

export const isAttachmentLine = line => LINE.test(line)

// Every key a text uses, whole line or not, in order of appearance, without repeats.
export function keysUsed(...texts) {
    const keys = new Set()
    for(const text of texts) {
        for(const match of (text ?? '').matchAll(USED)) {
            keys.add(match[1])
        }
    }
    return [...keys]
}

// The ids a note uses, in its title or content, sorted, no repeats: the `attachments` field.
export async function idsUsed(title, content) {
    const ids = await Promise.all(keysUsed(title, content).map(attachmentId))
    return [...new Set(ids)].sort()
}

// `alt` is already cleaned by cleanAlt. `shape` is { width, height } as the picked file shows, or
// null. A side past the line's 5 digits shrinks both sides, so the ratio holds.
export function referenceLine(alt, key, shape = null) {
    if(!shape) {
        return `![${alt}](att:${key})`
    }
    const scale = Math.min(1, 99999 / Math.max(shape.width, shape.height))
    const side = value => Math.max(1, Math.round(value * scale))
    return `![${alt}](att:${key} "${side(shape.width)}x${side(shape.height)}")`
}

export function cleanAlt(name, fallback = 'image') {
    const withoutExtension = (name ?? '').replace(/\.[^.]*$/, '')
    const cleaned = withoutExtension.replace(/[[\]\r\n]/g, '').trim()
    const cut = Array.from(cleaned).slice(0, 100).join('').trim()
    return cut === '' ? fallback : cut
}

// Note lists, snippets and search never see a key: each whole-line reference becomes a placeholder.
export const PLACEHOLDER = '[attachment]'

export function withoutKeys(text) {
    if(!text || !text.includes('att:')) {
        return text
    }
    // lines as CodeMirror and Kotlin's lines() split them: CRLF, a lone CR or a lone LF
    const parts = text.split(/(\r\n|\r|\n)/)
    for(let index = 0; index < parts.length; index += 2) {
        if(isAttachmentLine(parts[index])) {
            parts[index] = PLACEHOLDER
        }
    }
    return parts.join('').replace(USED, 'att:…')
}

// ---------- keys and ids

export function bytesToBase64Url(bytes) {
    let binary = ''
    for(const byte of bytes) {
        binary += String.fromCharCode(byte)
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function base64UrlToBytes(text) {
    const base64 = text.replace(/-/g, '+').replace(/_/g, '/')
    return Uint8Array.from(atob(base64 + '='.repeat((4 - base64.length % 4) % 4)), char => char.charCodeAt(0))
}

// A new attachment key as it appears in a reference line.
export function newKey() {
    return bytesToBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)))
}

export function keyBytes(key) {
    if(!new RegExp(`^${KEY_PATTERN}$`).test(key)) {
        throw new Error('Not an attachment key')
    }
    return base64UrlToBytes(key)
}

const ID_PREFIX = encoder.encode('att-id:')

export async function attachmentId(key) {
    const bytes = typeof key === 'string' ? keyBytes(key) : key
    const input = new Uint8Array(ID_PREFIX.length + bytes.length)
    input.set(ID_PREFIX)
    input.set(bytes, ID_PREFIX.length)
    const digest = new Uint8Array(await subtle.digest('SHA-256', input))
    return toHex(digest.subarray(0, 16))
}

async function aesKey(key, usage) {
    const bytes = typeof key === 'string' ? keyBytes(key) : key
    return subtle.importKey('raw', bytes, 'AES-GCM', false, [usage])
}

// ---------- the header

export class FormatError extends Error {}

// format.md, Rules for every layout: a header that does not parse as a JSON object is a broken
// header. Only the key holder can write one, so nothing here guards against a crafted one.
export function parseHeader(bytes) {
    let header
    try {
        header = JSON.parse(strictDecoder.decode(bytes))
    } catch {
        throw new FormatError('Header is not UTF-8 JSON')
    }
    if(header === null || typeof header !== 'object' || Array.isArray(header)) {
        throw new FormatError('Header is not an object')
    }
    return header
}

const integerIn = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max
const IMAGE_TYPES = ['image/webp', 'image/jpeg']
const VIDEO_TOKEN = /^(avc1|hvc1)\.[A-Za-z0-9.]+$/
const AUDIO_TOKENS = ['mp4a.40.2', 'opus']

function checkPicture(header, what) {
    if(!IMAGE_TYPES.includes(header?.type)) {
        throw new FormatError(`${what} type`)
    }
    if(!integerIn(header.width, 1, 16384) || !integerIn(header.height, 1, 16384)) {
        throw new FormatError(`${what} size`)
    }
    if(header.width * header.height > 4194304) {
        throw new FormatError(`${what} has more than 4,194,304 pixels`)
    }
}

export function checkImageHeader(header) {
    checkPicture(header, 'Image')
}

// Whether the codecs string has the form format.md gives: one known video token first, then at
// most one known audio token, separated by ", ". Anything else is not a broken header, only a
// video this device can't play.
export function codecsKnown(codecs) {
    const tokens = codecs.split(', ')
    return tokens.length <= 2 && VIDEO_TOKEN.test(tokens[0]) && (tokens.length === 1 || AUDIO_TOKENS.includes(tokens[1]))
}

export function checkVideoHeader(header) {
    if(header?.type !== 'video/mp4') {
        throw new FormatError('Video type')
    }
    if(typeof header.codecs !== 'string') {
        throw new FormatError('Video codecs')
    }
    if(!integerIn(header.width, 1, 16384) || !integerIn(header.height, 1, 16384)) {
        throw new FormatError('Video size')
    }
    if(Math.min(header.width, header.height) > 2160 || Math.max(header.width, header.height) > 4096) {
        throw new FormatError('Video larger than 4K')
    }
    if(!integerIn(header.durationMs, 1, NUMBER_MAX)) {
        throw new FormatError('Video duration')
    }
    if(!integerIn(header.size, 1, SIZE_MAX)) {
        throw new FormatError('Video file size')
    }
    if(header.poster === null || typeof header.poster !== 'object' || Array.isArray(header.poster)) {
        throw new FormatError('Video preview frame')
    }
    checkPicture(header.poster, 'Preview frame')
}

// Data parts of a video of `size` bytes, and its part count K.
export const dataPartCount = size => Math.ceil(size / DATA_PART_SIZE)
export const videoPartCount = size => dataPartCount(size) + 1

// The plaintext length of data part n (1-based) of a video of `size` bytes.
export function dataPartLength(size, n) {
    const count = dataPartCount(size)
    return n < count ? DATA_PART_SIZE : size - (count - 1) * DATA_PART_SIZE
}

// ---------- sealing and opening

function plaintextWithHeader(header, file) {
    const headerBytes = encoder.encode(JSON.stringify(header))
    if(headerBytes.length > 0xffff) {
        throw new Error('Header too long')
    }
    const plain = new Uint8Array(2 + headerBytes.length + file.length)
    new DataView(plain.buffer).setUint16(0, headerBytes.length)
    plain.set(headerBytes, 2)
    plain.set(file, 2 + headerBytes.length)
    return plain
}

function splitHeader(plain) {
    if(plain.length < 2) {
        throw new FormatError('Plaintext too short')
    }
    const length = new DataView(plain.buffer, plain.byteOffset, plain.byteLength).getUint16(0)
    if(2 + length > plain.length) {
        throw new FormatError('Header length runs past the plaintext')
    }
    return { header: parseHeader(plain.subarray(2, 2 + length)), file: plain.subarray(2 + length) }
}

// Part 0 of an image: layout 0x01. `header` is { type, width, height }.
export async function sealImage(key, header, file, nonce = globalThis.crypto.getRandomValues(new Uint8Array(12))) {
    checkImageHeader(header)
    const cipher = await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: Uint8Array.of(LAYOUT_IMAGE) }, await aesKey(key, 'encrypt'), plaintextWithHeader(header, file))
    const part = new Uint8Array(13 + cipher.byteLength)
    part[0] = LAYOUT_IMAGE
    part.set(nonce, 1)
    part.set(new Uint8Array(cipher), 13)
    if(part.length > PART_MAX) {
        throw new Error('Image part too large')
    }
    return part
}

function videoNonce(prefix, n, last) {
    const nonce = new Uint8Array(12)
    nonce.set(prefix)
    new DataView(nonce.buffer).setUint32(7, n)
    nonce[11] = last ? 1 : 0
    return nonce
}

// Seals a video's parts as they are made: data parts first, in order, then the head once `size`
// and the duration are known. One sealer per attempt, so a retry draws a new prefix.
export class VideoSealer {
    constructor(key, prefix = globalThis.crypto.getRandomValues(new Uint8Array(7))) {
        this.key = key
        this.prefix = prefix
    }

    async #seal(n, last, plain) {
        this.cryptoKey ??= await aesKey(this.key, 'encrypt')
        return new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: videoNonce(this.prefix, n, last), additionalData: Uint8Array.of(LAYOUT_VIDEO) }, this.cryptoKey, plain))
    }

    // part n of N, n from 1
    sealData(n, last, bytes) {
        if(n < 1 || bytes.length < 1 || bytes.length > DATA_PART_SIZE || (!last && bytes.length !== DATA_PART_SIZE)) {
            throw new Error('Bad data part')
        }
        return this.#seal(n, last, bytes)
    }

    // part 0. `header` is { type: 'video/mp4', codecs, width, height, durationMs, size, poster }
    async sealHead(header, poster) {
        checkVideoHeader(header)
        const cipher = await this.#seal(0, false, plaintextWithHeader(header, poster))
        const part = new Uint8Array(8 + cipher.length)
        part[0] = LAYOUT_VIDEO
        part.set(this.prefix, 1)
        part.set(cipher, 8)
        if(part.length > PART_MAX) {
            throw new Error('Video head too large')
        }
        return part
    }
}

async function open(key, nonce, layout, cipher) {
    try {
        return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: Uint8Array.of(layout) }, await aesKey(key, 'decrypt'), cipher))
    } catch {
        throw new FormatError('Part fails to decrypt')
    }
}

// Opens part 0 of either layout and checks it against format.md's rules. `parts` is the
// attachment's part count K, which part 0 gives: 1 for an image, N + 1 for a video.
// Returns { layout: 'image', parts, header, file } or { layout: 'video', parts, header, poster, prefix }.
export async function openPart0(key, part) {
    if(part.length < PART0_MIN || part.length > PART_MAX) {
        throw new FormatError('Part 0 size')
    }
    if(part[0] === LAYOUT_IMAGE) {
        const { header, file } = splitHeader(await open(key, part.subarray(1, 13), LAYOUT_IMAGE, part.subarray(13)))
        checkImageHeader(header)
        return { layout: 'image', parts: 1, header, file }
    }
    if(part[0] === LAYOUT_VIDEO) {
        const prefix = part.slice(1, 8)
        const { header, file } = splitHeader(await open(key, videoNonce(prefix, 0, false), LAYOUT_VIDEO, part.subarray(8)))
        checkVideoHeader(header)
        return { layout: 'video', parts: videoPartCount(header.size), header, poster: file, prefix }
    }
    throw new FormatError('Unknown layout')
}

// Opens data part n (from 1) of a video whose head was opened with openPart0.
export async function openDataPart(key, head, n, part) {
    const count = dataPartCount(head.header.size)
    if(n < 1 || n > count) {
        throw new FormatError('No such part')
    }
    const plain = await open(key, videoNonce(head.prefix, n, n === count), LAYOUT_VIDEO, part)
    if(plain.length !== dataPartLength(head.header.size, n)) {
        throw new FormatError('Data part length does not match the size')
    }
    return plain
}
