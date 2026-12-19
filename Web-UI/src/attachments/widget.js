// Draws each whole-line attachment reference in the editor as its image, or as its video's
// preview frame with a play button. The text stays in the note, so the cursor, selection, copy
// and undo treat the line as one line. docs/attachments/design.md, Showing.
import { Decoration, ViewPlugin, WidgetType, EditorView } from '@codemirror/view'
import { RangeSetBuilder } from '@codemirror/state'
import { lineKey, lineShape, attachmentId, codecsKnown } from './format'
import { loadHead, onUploadChange, onSession, onSynced } from './remote'
import { preparingHeld, getEntry, markUnfinished } from './local'
import { onPreparingChange } from './attach'
import { openStream, streamUrl, canStream, streamProblem } from './stream'

const MESSAGES = {
    loading: 'Loading',
    offline: 'Connect to load',
    // signed in, and the sign in is still on its way: the line loads once it ends
    signingIn: 'Loading',
    signedOut: 'Log in to load',
    missing: 'Not on the server yet',
    unfinished: 'This attachment wasn\'t finished. Attach it again.',
    unconvertible: 'Not attached: this video can\'t be converted on this device',
    preparing: 'Still being prepared',
    full: 'Not uploaded: storage full',
    tooLarge: 'Too large for this account\'s storage',
    failed: 'Couldn\'t be uploaded'
}

// why a video stopped, from the part its stream could not get. Anything else, such as data that
// fails to decrypt or a player that cannot decode it, is "Video can't be played".
const PLAY_MESSAGES = {
    offline: 'Connect to play video',
    signingIn: MESSAGES.signingIn,
    signedOut: MESSAGES.signedOut,
    missing: MESSAGES.missing
}

// what a sign in or a connection that comes back can change
const SESSION_PROBLEMS = new Set(['offline', 'signingIn', 'signedOut'])
// what a sync can change: the server answers again, or another device has uploaded since
const SYNC_PROBLEMS = new Set(['offline', 'missing'])

const MB = 1024 ** 2
const GB = 1024 ** 3

// Sizes in bytes as text in one unit, MB or GB as `npm run attachments` reads them, with as many
// decimals as it takes to tell them apart, else in bytes.
export function inOneUnit(sizes) {
    const [unit, name] = Math.max(...sizes) >= GB ? [GB, 'GB'] : [MB, 'MB']
    for(let digits = 1; digits <= 3; digits++) {
        const texts = sizes.map(size => String(Number((size / unit).toFixed(digits))))
        const apart = sizes.every((size, index) => (size === 0) === (texts[index] === '0')
            && sizes.every((other, at) => (size === other) === (texts[index] === texts[at])))
        if(apart) {
            return texts.map(text => `${text} ${name}`)
        }
    }
    return sizes.map(size => `${size.toLocaleString('en-US')} bytes`)
}

// The line under an attachment made here that has not uploaded, or null. A refusal for space
// gives the attachment's size beside the account's limit, as the server last reported it.
export function uploadNote(entry) {
    const { upload, size, limit, used } = entry ?? {}
    if(upload === 'tooLarge' && typeof limit === 'number') {
        const [needs, all] = inOneUnit([size, limit])
        return `Too large for this account's storage. It is ${needs} and the limit is ${all}.`
    }
    if(upload === 'full' && typeof limit === 'number' && typeof used === 'number') {
        const [needs, free, all] = inOneUnit([size, Math.max(0, limit - used), limit])
        return `Not uploaded: storage full. It needs ${needs} and the account has ${free} of ${all} free.`
    }
    return upload === 'preparing' ? null : MESSAGES[upload] ?? null
}

// The box of an attachment shaped `width` by `height`: its own size, one pixel to one CSS pixel,
// never enlarged, and shrunk to the editor's width and 60% of the window's height, keeping its
// shape. design.md, Showing.
function fit(element, { width, height }) {
    element.style.aspectRatio = `${width} / ${height}`
    element.style.width = `min(${width}px, 100%, calc(60vh * ${width} / ${height}))`
    element.style.height = 'auto'
    element.style.minHeight = '0'
}

const formatDuration = ms => {
    const seconds = Math.round(ms / 1000)
    const h = Math.floor(seconds / 3600)
    const m = Math.floor(seconds / 60) % 60
    const s = String(seconds % 60).padStart(2, '0')
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

// One shown attachment per key, kept while the note is open, so redrawing the editor never
// downloads or decrypts again. Decrypted pictures live only in memory, as object URLs.
class Shown {
    // `shape` is the line's { width, height }, or null for a line without one
    constructor(key, alt, shape) {
        this.key = key
        this.alt = alt
        this.shape = shape
        this.element = document.createElement('div')
        this.element.className = 'cm-attachment'
        this.element.setAttribute('contenteditable', 'false')
        this.urls = []
        this.closeStream = null
        this.retryTimer = null
        // why it could not be shown, such as 'offline', while it is not
        this.problem = null
        // its box from the first frame, blank until there is something to say, so nothing moves
        // when the picture arrives
        this.message('')
        this.load()
    }

    get blank() {
        return this.element.querySelector('.cm-attachment-placeholder:empty') !== null
    }

    async load() {
        clearTimeout(this.retryTimer)
        if(this.destroyed) {
            return
        }
        // only the newest load may draw, so an older one that ends late, such as one started
        // before a sign-in, never replaces what a newer one drew
        const run = this.run = (this.run ?? 0) + 1
        const stale = () => this.destroyed || run !== this.run
        // A wait shorter than half a second says nothing, so a picture read from the device, or an
        // image made in a moment, never flashes a message first.
        let waiting = MESSAGES.loading
        const slow = setTimeout(() => {
            if(!stale() && this.blank) {
                this.message(waiting)
            }
        }, 500)
        let head
        try {
            this.id ??= await attachmentId(this.key)
            head = await loadHead(this.key, this.id)
        } catch(error) {
            if(stale()) {
                return
            }
            if(error.problem === 'missing' || error.problem === 'unfinished') {
                // still being made in this tab or another: said once the wait passes half a second,
                // and looked at again shortly
                if(await preparingHeld(this.id)) {
                    if(!stale()) {
                        waiting = MESSAGES.preparing
                        if(!this.blank) {
                            this.message(waiting)
                        }
                        this.retryTimer = setTimeout(() => this.load(), 3000)
                    }
                    return
                }
                if((await getEntry(this.id))?.upload === 'preparing') {
                    // its maker closed without finishing, and no lock is held, so no tab is making it
                    await markUnfinished(this.id)
                    error.problem = 'unfinished'
                }
                if(stale()) {
                    return
                }
            }
            clearTimeout(slow)
            this.problem = error.problem ?? 'broken'
            if(error.problem === 'broken') {
                this.message('Can\'t be shown')
            } else if(error.problem) {
                this.message(MESSAGES[error.problem] ?? MESSAGES.offline)
            } else {
                console.error('Could not show an attachment', error)
                this.message('Can\'t be shown')
            }
            return
        }
        // the note closed while this loaded: nothing decrypted may outlive it
        if(stale()) {
            return
        }
        clearTimeout(slow)
        this.problem = null
        this.head = head
        head.layout === 'image' ? this.showImage(head) : this.showVideo(head)
    }

    url(bytes, type) {
        if(this.destroyed) {
            throw new Error('Closed')
        }
        const url = URL.createObjectURL(new Blob([bytes], { type }))
        this.urls.push(url)
        return url
    }

    clear() {
        this.element.replaceChildren()
        this.element.classList.remove('cm-attachment-message')
    }

    // at the line's shape, else the one part 0 gave once read. Without either, at a fixed height.
    // A box too small for its text, such as a tiny picture's, grows to fit it, up to the
    // editor's width.
    message(text) {
        this.clear()
        this.element.classList.add('cm-attachment-message')
        const box = document.createElement('div')
        box.className = 'cm-attachment-placeholder'
        box.textContent = text
        const shape = this.shape ?? this.head?.header
        if(shape) {
            fit(box, shape)
            if(text) {
                // its own height rather than one from the ratio, which would make a tall box
                // that grows wider for its text taller too, past the 60% cap
                box.style.aspectRatio = 'auto'
                box.style.height = `min(${shape.height}px, ${shape.height / shape.width * 100}cqw, 60vh)`
                box.style.minWidth = 'fit-content'
                box.style.minHeight = 'fit-content'
            }
        }
        this.element.append(box)
    }

    note(entry) {
        const text = uploadNote(entry)
        if(text) {
            const note = document.createElement('div')
            note.className = 'cm-attachment-note'
            note.textContent = text
            this.element.append(note)
        }
    }

    picture(header, bytes) {
        const img = document.createElement('img')
        img.src = this.url(bytes, header.type)
        img.alt = this.alt
        img.width = header.width
        img.height = header.height
        img.draggable = false
        return img
    }

    // the note under a shown attachment follows its entry, such as "storage full" going away
    // once it uploads
    async refreshNote() {
        const entry = await getEntry(this.id)
        if(this.destroyed || !this.head) {
            return
        }
        // a video drawn again later, such as after a failed play, shows this note too
        this.head.entry = entry
        this.element.querySelector('.cm-attachment-note')?.remove()
        this.note(entry)
    }

    showImage(head) {
        this.clear()
        const img = this.picture(head.header, head.file)
        fit(img, this.shape ?? head.header)
        this.element.append(img)
        this.note(head.entry)
    }

    // `problem` says why the last play stopped, such as 'offline', worded under the frame, whose
    // play button tries again
    showVideo(head, problem = null) {
        this.clear()
        this.waitingForWorker = false
        this.playProblem = problem
        const { header } = head
        const frame = document.createElement('div')
        frame.className = 'cm-attachment-video'
        frame.append(this.picture(header.poster, head.poster))
        fit(frame, this.shape ?? header)

        const playable = codecsKnown(header.codecs)
            && document.createElement('video').canPlayType(`video/mp4; codecs="${header.codecs}"`) !== ''
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'cm-attachment-play'
        if(!playable) {
            button.disabled = true
            button.textContent = 'This video can\'t play on this device'
        } else if(!canStream()) {
            button.disabled = true
            // with service workers, only the first visit has none controlling the page, and the
            // worker takes control on its own moments later: the frame is drawn again then
            this.waitingForWorker = Boolean(globalThis.navigator?.serviceWorker)
            button.textContent = this.waitingForWorker ? 'Reload to play video' : 'Video can\'t play in this window'
        } else {
            button.textContent = `▶ ${formatDuration(header.durationMs)}`
            button.title = 'Play video'
            button.addEventListener('mousedown', event => event.preventDefault())
            button.addEventListener('click', () => this.play(head))
        }
        frame.append(button)
        this.element.append(frame)
        if(problem) {
            const line = document.createElement('div')
            line.className = 'cm-attachment-problem'
            line.textContent = PLAY_MESSAGES[problem]
            this.element.append(line)
        }
        this.note(head.entry)
    }

    // the service worker took control of the page, so a video waiting for it can play now
    workerReady() {
        if(this.waitingForWorker && this.head && !this.destroyed) {
            this.showVideo(this.head)
        }
    }

    play(head) {
        this.playProblem = null
        this.closeStream?.()
        // shared with any other player of the same video, and ended once the last one closes
        const closeStream = this.closeStream = openStream(this.id, this.key, head)
        const video = document.createElement('video')
        video.controls = true
        video.setAttribute('controlsList', 'nodownload')
        video.playsInline = true
        video.poster = this.element.querySelector('img')?.src ?? ''
        video.width = head.header.width
        video.height = head.header.height
        fit(video, this.shape ?? head.header)
        video.src = streamUrl(this.id)
        video.addEventListener('error', () => {
            const kind = streamProblem(this.id)
            closeStream()
            // a player already replaced, such as by pressing play again, changes nothing
            if(this.destroyed || video.parentNode !== this.element) {
                return
            }
            this.closeStream = null
            // a connection, a sign-in or an upload that may come later: the frame and its play
            // button come back to try again. Data that fails to decrypt or decode stays broken.
            PLAY_MESSAGES[kind] ? this.showVideo(head, kind) : this.message('Video can\'t be played')
        })
        this.clear()
        this.element.append(video)
        video.play().catch(() => {})
    }

    destroy() {
        this.destroyed = true
        clearTimeout(this.retryTimer)
        this.closeStream?.()
        this.urls.forEach(url => URL.revokeObjectURL(url))
        this.element.remove()
    }
}

class AttachmentWidget extends WidgetType {
    constructor(shown) {
        super()
        this.shown = shown
    }

    eq(other) {
        return other.shown === this.shown
    }

    toDOM() {
        return this.shown.element
    }

    ignoreEvent(event) {
        // the play button and the video's own controls handle their events. Everything else
        // places the cursor on the line, as on any text
        return event.target.closest?.('button, video') !== null
    }
}

const altOf = line => /^!\[([^\]]*)\]/.exec(line)?.[1] ?? ''

export function attachmentWidgets() {
    return ViewPlugin.fromClass(class {
        constructor(view) {
            this.shown = new Map() // `${key}#${occurrence}` -> Shown
            this.decorations = this.build(view)
            const reload = () => {
                for(const shown of this.shown.values()) {
                    if(shown.head) {
                        shown.refreshNote()
                    } else {
                        shown.load()
                    }
                }
            }
            // a video that stopped for want of a sign in or a connection loses that line once
            // either changes, and its play button tries again
            const reloadSession = () => {
                reload()
                for(const shown of this.shown.values()) {
                    if(shown.head && SESSION_PROBLEMS.has(shown.playProblem)) {
                        shown.showVideo(shown.head)
                    }
                }
            }
            this.stopPreparing = onPreparingChange(reload)
            this.stopUploaded = onUploadChange(reload)
            this.stopSession = onSession(reloadSession)
            this.stopSynced = onSynced(() => {
                for(const shown of this.shown.values()) {
                    if(!shown.head && SYNC_PROBLEMS.has(shown.problem)) {
                        shown.load()
                    } else if(shown.head && SYNC_PROBLEMS.has(shown.playProblem)) {
                        shown.showVideo(shown.head)
                    }
                }
            })
            this.online = () => reloadSession()
            window.addEventListener('online', this.online)
            this.workerReady = () => this.shown.forEach(shown => shown.workerReady())
            globalThis.navigator?.serviceWorker?.addEventListener('controllerchange', this.workerReady)
        }

        update(update) {
            if(update.docChanged) {
                this.dropRemoved(update.state)
            }
            if(update.docChanged || update.viewportChanged) {
                this.decorations = this.build(update.view)
            }
        }

        build(view) {
            const builder = new RangeSetBuilder()
            // the same line twice needs two elements, so each occurrence has its own Shown
            const seen = new Map()
            for(const { from, to } of view.visibleRanges) {
                for(let position = from; position <= to;) {
                    const line = view.state.doc.lineAt(position)
                    const key = lineKey(line.text)
                    if(key) {
                        const occurrence = seen.get(key) ?? 0
                        seen.set(key, occurrence + 1)
                        const slot = `${key}#${occurrence}`
                        if(!this.shown.has(slot)) {
                            this.shown.set(slot, new Shown(key, altOf(line.text), lineShape(line.text)))
                        }
                        builder.add(line.from, line.to, Decoration.replace({ widget: new AttachmentWidget(this.shown.get(slot)) }))
                    }
                    position = line.to + 1
                }
            }
            return builder.finish()
        }

        // a line deleted from the note stops its work and lets go of its pictures
        dropRemoved(state) {
            const counts = new Map()
            for(let number = 1; number <= state.doc.lines; number++) {
                const key = lineKey(state.doc.line(number).text)
                if(key) {
                    counts.set(key, (counts.get(key) ?? 0) + 1)
                }
            }
            for(const [slot, shown] of this.shown) {
                const [key, occurrence] = slot.split('#')
                if(Number(occurrence) >= (counts.get(key) ?? 0)) {
                    shown.destroy()
                    this.shown.delete(slot)
                }
            }
        }

        destroy() {
            this.stopPreparing()
            this.stopUploaded()
            this.stopSession()
            this.stopSynced()
            window.removeEventListener('online', this.online)
            globalThis.navigator?.serviceWorker?.removeEventListener('controllerchange', this.workerReady)
            for(const shown of this.shown.values()) {
                shown.destroy()
            }
        }
    }, {
        decorations: plugin => plugin.decorations,
        provide: plugin => EditorView.atomicRanges.of(view => view.plugin(plugin)?.decorations ?? Decoration.none)
    })
}

// A picture covers the selection drawn behind it, so a selected one gets an outline.
const selectedLine = Decoration.line({ class: 'cm-attachment-selected' })
export const attachmentSelection = EditorView.decorations.of(view => {
    const builder = new RangeSetBuilder()
    const { doc, selection } = view.state
    const seen = new Set()
    for(const visible of view.visibleRanges) {
        for(const range of selection.ranges) {
            const to = Math.min(range.to, visible.to)
            for(let position = Math.max(range.from, visible.from); !range.empty && position <= to;) {
                const line = doc.lineAt(position)
                if(range.from <= line.from && line.to <= range.to && lineKey(line.text) && !seen.has(line.from)) {
                    seen.add(line.from)
                    builder.add(line.from, line.from, selectedLine)
                }
                position = line.to + 1
            }
        }
    }
    return builder.finish()
})

export const attachmentTheme = EditorView.baseTheme({
    '.cm-attachment': {
        display: 'inline-block',
        width: '100%',
        verticalAlign: 'top',
        padding: '0.25rem 0',
        cursor: 'text',
        // so cqw in a message box's height means the editor's width
        containerType: 'inline-size'
    },
    '.cm-attachment img, .cm-attachment video': {
        display: 'block',
        // format.md: readers ignore orientation metadata and draw the pixels as stored
        imageOrientation: 'none',
        maxWidth: '100%',
        height: 'auto',
        borderRadius: '4px'
    },
    '.cm-attachment-selected .cm-attachment img, .cm-attachment-selected .cm-attachment video': {
        outline: '3px solid #3f51b5',
        outlineOffset: '-3px'
    },
    '.cm-attachment-video': {
        position: 'relative',
        maxWidth: '100%'
    },
    '.cm-attachment-video img': {
        width: '100%'
    },
    '.cm-attachment-play': {
        position: 'absolute',
        left: '50%',
        top: '50%',
        transform: 'translate(-50%, -50%)',
        font: 'inherit',
        fontSize: '0.9em',
        padding: '0.5em 1em',
        border: '0',
        borderRadius: '2em',
        background: 'rgb(0 0 0 / 65%)',
        color: 'white',
        cursor: 'pointer',
        whiteSpace: 'nowrap'
    },
    '.cm-attachment-play:hover': {
        background: 'rgb(0 0 0 / 80%)'
    },
    '.cm-attachment-play:disabled': {
        cursor: 'default',
        whiteSpace: 'normal',
        maxWidth: '80%',
        textAlign: 'center'
    },
    // the fixed height of a line without a shape. fit() sizes one with a shape.
    '.cm-attachment-placeholder': {
        boxSizing: 'border-box',
        minHeight: '4rem',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        overflow: 'hidden',
        padding: '0 1rem',
        border: '1px dashed #bdbdbd',
        borderRadius: '4px',
        color: '#616161',
        fontSize: '0.9em'
    },
    // nothing to say yet: the box keeps its place unseen
    '.cm-attachment-placeholder:empty': {
        borderColor: 'transparent'
    },
    '.cm-attachment-note, .cm-attachment-problem': {
        marginTop: '0.25rem',
        color: '#b71c1c',
        fontSize: '0.85em'
    }
})
