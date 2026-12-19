// Turning a picked image into what an attachment holds: decoded with its rotation applied,
// shrunk to at most 4,194,304 pixels (never enlarged), WebP at quality 85, JPEG where the
// browser cannot make WebP. Re-encoding drops the original's metadata, such as location.
// See docs/attachments/design.md, Decisions and Attaching.
import { PART_MAX } from './format'

const PIXEL_LIMIT = 4194304
const HEADER_ROOM = 13 + 2 + 120 + 16 // layout, nonce, header length and header, tag

export class CantRead extends Error {
    constructor() {
        super('This file can\'t be read here')
        this.name = 'CantRead'
    }
}

export async function decodeImage(blob) {
    try {
        return await createImageBitmap(blob, { imageOrientation: 'from-image' })
    } catch {
        throw new CantRead()
    }
}

function canvasOf(width, height) {
    if(typeof OffscreenCanvas !== 'undefined') {
        return new OffscreenCanvas(width, height)
    }
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    return canvas
}

async function encode(canvas, type, quality) {
    if(canvas.convertToBlob) {
        return canvas.convertToBlob({ type, quality })
    }
    return new Promise(resolve => canvas.toBlob(resolve, type, quality))
}

// WebP's largest side, inside format.md's 16,384, so a long scroll screenshot still fits
const SIDE_LIMIT = 16383

export const fitPixels = (width, height) => {
    const scale = Math.min(1, Math.sqrt(PIXEL_LIMIT / (width * height)), SIDE_LIMIT / Math.max(width, height))
    return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) }
}

// `source` is an ImageBitmap or a canvas. `maxSide` limits the longer side, for preview frames.
// Returns { header: { type, width, height }, file: Uint8Array } that fits in one part.
export async function encodePicture(source, { maxSide = null } = {}) {
    let { width, height } = fitPixels(source.width, source.height)
    if(maxSide && Math.max(width, height) > maxSide) {
        const scale = maxSide / Math.max(width, height)
        width = Math.max(1, Math.round(width * scale))
        height = Math.max(1, Math.round(height * scale))
    }
    // quality 85 first, then 70, then a quarter smaller at a time until it fits
    for(let attempt = 0; attempt < 12; attempt++) {
        const canvas = canvasOf(width, height)
        const context = canvas.getContext('2d')
        context.drawImage(source, 0, 0, width, height)
        const quality = attempt === 0 ? 0.85 : 0.7
        let blob = await encode(canvas, 'image/webp', quality)
        if(blob?.type !== 'image/webp') {
            // JPEG has no transparency and would turn it black, hiding dark text on it
            context.globalCompositeOperation = 'destination-over'
            context.fillStyle = 'white'
            context.fillRect(0, 0, width, height)
            blob = await encode(canvas, 'image/jpeg', quality)
        }
        const file = new Uint8Array(await blob.arrayBuffer())
        if(file.length + HEADER_ROOM <= PART_MAX) {
            return { header: { type: blob.type, width, height }, file }
        }
        if(attempt > 0) {
            width = Math.max(1, Math.floor(width * 0.75))
            height = Math.max(1, Math.floor(height * 0.75))
        }
    }
    throw new Error('Image does not fit in one part')
}

export async function prepareImage(blob) {
    const bitmap = await decodeImage(blob)
    try {
        return await encodePicture(bitmap)
    } finally {
        bitmap.close?.()
    }
}
