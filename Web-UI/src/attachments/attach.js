// Attaching a file: checked, given a key and a line at once, then prepared in the background.
// Text never waits for the attachment. docs/attachments/design.md, Attaching.
import { isolateHistory } from '@codemirror/commands'
import { newKey, attachmentId, referenceLine, cleanAlt, lineKey, sealImage, VideoSealer } from './format'
import * as local from './local'
import { kick } from './remote'
import { prepareImage, decodeImage, CantRead } from './image'
import { updateTookOver } from '../update'

// work running in this tab, so updates and logout can wait for or cancel it
const running = new Map() // id -> AbortController
const listeners = new Set()
const notify = () => listeners.forEach(listener => listener(running.size))

export const preparingCount = () => running.size
export function onPreparingChange(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
}

// Logging out cancels what this tab is making and waits for the prepare locks to go.
export async function cancelAll() {
    const ids = [...running.keys()]
    for(const controller of running.values()) {
        controller.abort()
    }
    for(const id of ids) {
        while(await local.preparingHeld(id)) {
            await new Promise(resolve => setTimeout(resolve, 50))
        }
    }
}

// A line that never reached a note: its making stops and its entry goes, so nothing unused
// uploads.
export async function cancel(line) {
    const id = await attachmentId(lineKey(line))
    running.get(id)?.abort()
    await local.deleteUnsent(id)
}

// Where new reference lines go in a CodeMirror `doc`: each on its own line, replacing the
// selection. The cursor moves to the start of whatever follows them, never to the end of the
// last one, where typing would join that line and turn it back into text.
export function lineInsertion(doc, { from, to }, lines) {
    const before = from > 0 && doc.sliceString(from - 1, from) !== '\n' ? '\n' : ''
    const breakFollows = doc.sliceString(to, to + 1) === '\n'
    const insert = before + lines.join('\n') + (breakFollows ? '' : '\n')
    return { from, to, insert, anchor: from + insert.length + (breakFollows ? 1 : 0) }
}

// The editor transaction that inserts the lines at the cursor. `replacing` is the selection when the
// files were given, whose text the lines replace, as a paste does. Reading a file takes a moment,
// and text selected meanwhile stays. It is one undo step of its own: typing straight after it,
// right where it left the cursor, would otherwise join it, and one undo would take back both.
export function attachTransaction(state, lines, replacing) {
    const { main } = state.selection
    const range = replacing?.eq(main) ? main : { from: main.head, to: main.head }
    const { from, to, insert, anchor } = lineInsertion(state.doc, range, lines)
    return {
        changes: { from, to, insert },
        selection: { anchor },
        scrollIntoView: true,
        userEvent: 'input.attach',
        annotations: isolateHistory.of('full')
    }
}

// Attaches `files` one at a time into the note that was open when they were given, each line as
// soon as its file has been read. A file whose note closed first is not attached: its line is
// cancelled, and the files after it are not started. `refusal` says why attaching is no longer
// offered, 'loggedOut' or 'switchedOff', or null while it is: the file picker can still give files
// after a sync switched attachments off or the device was signed out. Returns the names of the
// files that are neither images nor videos, that could not be read, that failed, that wait for the tab to load an update, that the
// closed note left out, and that the account no longer takes.
export async function attachEach(files, { refusal = () => null, attach: attachFile, stillOpen, insert, cancel: cancelLine }) {
    const outcome = { notMedia: [], unreadable: [], failed: [], needUpdate: [], closedBefore: [], loggedOut: [], switchedOff: [] }
    for(const file of files) {
        if(!stillOpen()) {
            outcome.closedBefore.push(file.name)
            continue
        }
        const refused = refusal()
        if(refused) {
            outcome[refused].push(file.name)
            continue
        }
        let line
        try {
            line = await attachFile(file)
        } catch(error) {
            if(error.name === 'NotMedia') {
                outcome.notMedia.push(file.name)
            } else if(error.name === 'CantRead') {
                outcome.unreadable.push(file.name)
            } else if(error.name === 'AppUpdated') {
                outcome.needUpdate.push(file.name)
            } else if(error.name === 'AccountChanged') {
                // another tab logged out or switched accounts while the file was read
                outcome.loggedOut.push(file.name)
            } else {
                console.error('Attach failed', error)
                outcome.failed.push(file.name)
            }
            continue
        }
        if(stillOpen()) {
            insert(line)
        } else {
            outcome.closedBefore.push(file.name)
            await cancelLine(line)
        }
    }
    return outcome
}

// What to tell the user after attachEach: one message per kind of problem, naming its files.
// The wording reads the same for one file or several.
export function attachMessages({ notMedia = [], unreadable, failed, needUpdate = [], closedBefore, loggedOut = [], switchedOff = [] }) {
    const notAttached = (names, message) => names.length > 0 ? [{ title: 'Not attached', message: message(names.join(', ')) }] : []
    return [
        ...notAttached(notMedia, names => `Only images and videos can be attached. Not attached: ${names}.`),
        ...notAttached(unreadable, names => `${names} can't be read here.`),
        ...notAttached(failed, names => `Something went wrong while attaching ${names}. Try again.`),
        // AutoUpdate.vue reloads the tab on the notes list, and only once nothing is being made or
        // uploaded in it. An upload can take hours, so the message names it.
        ...needUpdate.length > 0 ? [{ title: 'Quick Note was updated', message: `This tab loads the new version once you're back on your notes and no attachment is being made or uploaded in it. Then attach ${needUpdate.join(', ')} again.` }] : [],
        ...notAttached(closedBefore, names => `The note was closed before ${names} could be attached. Open the note and attach again.`),
        ...notAttached(loggedOut, names => `You were logged out while attaching ${names}. Log in and attach again.`),
        ...notAttached(switchedOff, names => `Attachments are off for this account. Not attached: ${names}.`)
    ]
}

// The video itself does not convert here, so attaching it again would fail the same way.
class Unconvertible extends Error {}

// Another tab applied an update, and the video code of this tab's build is gone with the old
// build. It loads once the tab reloads, which AutoUpdate.vue does on the notes list once nothing
// is being made or uploaded in the tab.
class AppUpdated extends Error {
    name = 'AppUpdated'
}

// Loaded before preparing starts, so a tab left on the old build still finishes what it began.
async function loadVideoCode() {
    try {
        return await import('./video')
    } catch(error) {
        throw updateTookOver() ? new AppUpdated('The video code of this build is gone', { cause: error }) : error
    }
}

// A file the browser names as neither an image nor a video, such as a PDF. No device attaches it,
// so the message never says "here".
class NotMedia extends Error {
    name = 'NotMedia'
}

// whether the picked file still reads: one moved or deleted meanwhile does not
const stillReads = file => file.slice(0, 1).arrayBuffer().then(() => true, () => false)

// Returns the reference line for `file` once its entry exists. The parts follow in the
// background. Throws NotMedia for a file that is neither an image nor a video, and CantRead when
// this device cannot read the file.
export async function attach(file, account) {
    const video = file.type.startsWith('video/')
    // a file the browser names as neither, such as a PDF, is never read. One it names nothing,
    // such as a file with an unknown extension, is tried as an image
    if(!video && file.type !== '' && !file.type.startsWith('image/')) {
        throw new NotMedia()
    }
    // design.md: an attachment lives only on this device until it uploads, so ask the browser
    // not to clear its storage. Asked on the user's own action, where Firefox may show a prompt.
    globalThis.navigator?.storage?.persist?.().catch(() => {})
    // the shape it shows at goes into the line, so the note draws its box before part 0 exists
    let opened = null
    let shape
    if(video) {
        const { openVideo } = await loadVideoCode()
        opened = await openVideo(file)
        shape = { width: opened.width, height: opened.height }
    } else {
        const bitmap = await decodeImage(file)
        shape = { width: bitmap.width, height: bitmap.height }
        bitmap.close?.()
    }

    const key = newKey()
    const id = await attachmentId(key)
    const controller = new AbortController()
    let entryWritten
    const started = new Promise((resolve, reject) => { entryWritten = { resolve, reject } })

    running.set(id, controller)
    notify()
    local.whilePreparing(id, async() => {
        try {
            await local.startPreparing(id, account)
        } catch(error) {
            entryWritten.reject(error)
            return
        }
        entryWritten.resolve()
        try {
            if(video) {
                await prepareVideo(id, key, account, file, opened, controller.signal)
            } else {
                const { header, file: bytes } = await prepareImage(file)
                await local.savePreparedPart(id, account, 0, await sealImage(key, header, bytes))
                await local.finishPreparing(id, account, 1)
            }
            kick()
        } catch(error) {
            if(!(error instanceof local.AccountChanged)) {
                console.error('Preparing an attachment failed', error)
            }
            await local.markUnfinished(id, error instanceof Unconvertible ? 'unconvertible' : 'unfinished').catch(() => {})
        }
    }).finally(() => {
        opened?.input.dispose?.()
        running.delete(id)
        notify()
    })

    await started
    return referenceLine(cleanAlt(file.name, video ? 'video' : 'image'), key, shape)
}

async function prepareVideo(id, key, account, file, opened, signal) {
    const { planVideo, convertVideo } = await import('./video')
    // a failure to save, such as a full disk, says nothing about the video
    let storing = true
    const stored = work => work.catch(error => {
        storing = false
        throw error
    })
    const save = async(n, bytes) => {
        if(signal.aborted) {
            throw new local.AccountChanged()
        }
        await stored(local.savePreparedPart(id, account, n, bytes))
    }
    // a failure the video did not cause, which converting it again would not change
    const notTheVideo = async error => signal.aborted || !storing || error instanceof local.AccountChanged
        // a full disk, or the browser took the decoder back from a tab long in the background
        || error?.name === 'QuotaExceededError' || !await stillReads(file)
    try {
        await convertOnceMore({ id, key, account, opened, signal, planVideo, convertVideo, save, stored, notTheVideo })
    } catch(error) {
        if(await notTheVideo(error)) {
            throw error
        }
        throw new Unconvertible('The video does not convert here', { cause: error })
    }
}

// Converts by the plan and, when the video made that fail, once more re-encoded as H.264.
async function convertOnceMore({ id, key, account, opened, signal, planVideo, convertVideo, save, stored, notTheVideo }) {
    let plan = await planVideo(opened)
    for(let attempt = 0; ; attempt++) {
        try {
            const parts = await convertVideo(opened, plan, new VideoSealer(key), save, { signal })
            await stored(local.finishPreparing(id, account, parts))
            return
        } catch(error) {
            if(attempt > 0 || error instanceof CantRead || await notTheVideo(error)) {
                throw error
            }
            // a copy that wrote unknown codecs, or an HEVC encode that failed: once more as H.264,
            // with the first attempt's parts gone and a new nonce prefix
            console.warn('Video attempt failed, trying H.264', error)
            await stored(local.dropPreparedParts(id, account))
            // a forced codec never copies
            plan = await planVideo(opened, { codec: 'avc' })
        }
    }
}
