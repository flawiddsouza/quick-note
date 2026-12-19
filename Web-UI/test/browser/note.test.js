// The open note while an attached file is still being read (AGENTS.md, the wait rule): the user
// types in the note, moves to the title, selects text or closes the note meanwhile. No text is
// lost, the keyboard stays where the user put it, and a line that can't go in says so. Each runs
// for every way a file comes in: paste, drop and the Attach button's picker.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { userEvent } from 'vitest/browser'
import { createApp, h, nextTick } from 'vue'
import { createPinia } from 'pinia'
import { EditorView } from '@codemirror/view'
import Note from '../../src/views/Note.vue'
import { useStore } from '../../src/store'
import { getContent } from '../../src/sync'
import { db } from '../../src/db'
import { currentDialog, closeDialog } from '../../src/dialogs'
import { ACCOUNT, cleanDevice } from './helpers'

let mounted = null
const LINE = /!\[photo\]\(att:[A-Za-z0-9_-]{43} "8x8"\)/
const address = location.href

beforeEach(cleanDevice)

afterEach(() => {
    mounted?.app.unmount()
    mounted?.host.remove()
    if(mounted) {
        window.removeEventListener('popstate', mounted.onBack)
    }
    mounted = null
    // Back puts the app's own address in place of the test page's
    history.replaceState({}, '', address)
    while(currentDialog.value) {
        closeDialog(true)
    }
})

// a picture the browser can read, as a photo picked from the device
async function photo() {
    const canvas = new OffscreenCanvas(8, 8)
    canvas.getContext('2d').fillRect(0, 0, 8, 8)
    return new File([await canvas.convertToBlob({ type: 'image/png' })], 'photo.png', { type: 'image/png' })
}

const withPhoto = async() => {
    const data = new DataTransfer()
    data.items.add(await photo())
    return data
}

// how each way gives the note a file
const ways = {
    async paste({ view }) {
        view.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: await withPhoto(), bubbles: true, cancelable: true }))
    },
    async drop({ view }) {
        // dropped where the cursor already is, the end of the text
        const { left, top } = view.coordsAtPos(view.state.selection.main.head)
        view.contentDOM.dispatchEvent(new DragEvent('drop', { dataTransfer: await withPhoto(), clientX: left, clientY: top + 2, bubbles: true, cancelable: true }))
    },
    // the input as the picker left it, which may no longer be in the page
    async picker({ fileInput }) {
        fileInput.files = (await withPhoto()).files
        fileInput.dispatchEvent(new Event('change', { bubbles: true }))
    }
}

// The note view open on a note holding `content`, in an account that can attach, opened from the
// notes list as NotesList.vue opens it. Reading a given file waits until `read()` is called, so
// the test acts during the wait.
async function openNote(content) {
    const host = document.createElement('div')
    host.style.cssText = 'width: 600px; height: 400px'
    document.body.append(host)
    const pinia = createPinia()
    const app = createApp({ render: () => h(Note) })
    app.use(pinia)
    const store = useStore(pinia)
    store.settings = { ...store.settings, email: ACCOUNT, encrypted: true, attachmentsEnabled: true }
    const id = `n${Math.random()}`
    store.note = { id, title: 'Title', content }
    store.noteCopy = { title: 'Title', content }
    store.currentView = 'Note'
    history.pushState({}, '', address)
    // what App.vue does on Back
    const onBack = () => store.back()
    window.addEventListener('popstate', onBack)

    let reading
    let started
    const waiting = new Promise(resolve => { started = resolve })
    const gate = new Promise(resolve => { reading = resolve })
    const attachFile = store.attachFile
    let attachCalls = 0
    store.attachFile = async file => {
        attachCalls++
        started()
        await gate
        return attachFile.call(store, file)
    }

    app.mount(host)
    mounted = { app, host, onBack }
    const view = EditorView.findFromDOM(host.querySelector('.cm-editor'))
    const fileInput = host.querySelector('input[type="file"]')
    return {
        store,
        view,
        title: host.querySelector('input[type="text"]'),
        // gives the note a photo the way `way` does and waits until its file is being read
        async attachPhoto(way) {
            await ways[way]({ view, fileInput })
            await waiting
        },
        // gives the note a photo and waits until the note has handled it
        async givePhoto(way) {
            await ways[way]({ view, fileInput })
            await new Promise(resolve => setTimeout(resolve, 100))
        },
        attachCalls: () => attachCalls,
        pickerInPage: () => host.querySelector('input[type="file"]') !== null,
        read: () => reading(),
        // the app's own Go Back button
        back: () => host.querySelector('button[title="Go Back"]').click(),
        closed: () => store.note === null && store.currentView === 'Home',
        saved: () => getContent(id),
        drawn: () => host.querySelectorAll('.cm-attachment img').length
    }
}

describe.each(['paste', 'drop', 'picker'])('while a photo given by %s is read', way => {
    it('typing in the note goes on, and the line goes in after what was typed', async() => {
        const note = await openNote('body')
        expect(note.view.hasFocus).toBe(true)
        await note.attachPhoto(way)
        await userEvent.keyboard('xy')
        note.read()
        await expect.poll(() => note.store.noteCopy.content).toMatch(LINE)
        expect(note.store.noteCopy.content).toMatch(new RegExp(`^bodyxy\\n${LINE.source}\\n$`))
        expect(note.view.hasFocus).toBe(true)
        // typing straight on goes below the line, never into it
        await userEvent.keyboard('z')
        expect(note.store.noteCopy.content).toMatch(new RegExp(`^bodyxy\\n${LINE.source}\\nz$`))
        await expect.poll(note.drawn).toBe(1)
        expect(currentDialog.value).toBe(null)
    })

    it('moving to the title and typing there keeps the keyboard in the title, and the line still goes into the note', async() => {
        const note = await openNote('body')
        await note.attachPhoto(way)
        await userEvent.click(note.title)
        await userEvent.keyboard('{End} two')
        note.read()
        await expect.poll(() => note.store.noteCopy.content).toMatch(LINE)
        expect(note.store.noteCopy.content).toMatch(new RegExp(`^body\\n${LINE.source}\\n$`))
        expect(document.activeElement).toBe(note.title)
        await userEvent.keyboard('!')
        expect(note.store.noteCopy.title).toBe('Title two!')
        expect(note.view.hasFocus).toBe(false)
        expect(currentDialog.value).toBe(null)
    })

    it('text selected meanwhile stays, and the line goes in at the cursor', async() => {
        const note = await openNote('body')
        await note.attachPhoto(way)
        await userEvent.keyboard('{Home}{Shift>}{ArrowRight}{ArrowRight}{/Shift}')
        note.read()
        await expect.poll(() => note.store.noteCopy.content).toMatch(LINE)
        expect(note.store.noteCopy.content).toMatch(new RegExp(`^bo\\n${LINE.source}\\ndy$`))
        expect(note.view.hasFocus).toBe(true)
    })

    it('closing the note with Back leaves the line out and says so', async() => {
        const note = await openNote('body')
        await note.attachPhoto(way)
        note.back()
        await expect.poll(note.closed).toBe(true)
        note.read()
        await expect.poll(() => currentDialog.value?.message).toBe('The note was closed before photo.png could be attached. Open the note and attach again.')
        // unchanged, so Back had nothing to save, and nothing went in after it
        expect(note.store.noteCopy.content).toBe('body')
        await expect.poll(() => db.attachments.count()).toBe(0)
    })

    it('typing, then closing the note with Back, saves what was typed and leaves the line out', async() => {
        const note = await openNote('body')
        await note.attachPhoto(way)
        await userEvent.keyboard('xy')
        note.back()
        await expect.poll(note.closed).toBe(true)
        note.read()
        await expect.poll(() => currentDialog.value?.message).toBe('The note was closed before photo.png could be attached. Open the note and attach again.')
        expect(await note.saved()).toBe('bodyxy')
        await expect.poll(() => db.attachments.count()).toBe(0)
    })

    it('says the file was not attached when the device was logged out meanwhile', async() => {
        const note = await openNote('body')
        await note.attachPhoto(way)
        // another tab logs out, so this tab's sign-in is gone
        await db.store.delete('account')
        note.read()
        await expect.poll(() => currentDialog.value?.message).toBe('You were logged out while attaching photo.png. Log in and attach again.')
        expect(note.store.noteCopy.content).toBe('body')
        expect(await db.attachments.count()).toBe(0)
    })
})

// Vue removes the picker's input with attaching, but a file dialog left open still fires its
// change, and Chrome fires it on an input no longer in the page (design.md, Attaching item 2).
describe('a photo picked after attaching stopped', () => {
    it('is not attached once a pull switched attachments off', async() => {
        const note = await openNote('body')
        note.store.settings.attachmentsEnabled = false
        await nextTick()
        expect(note.pickerInPage()).toBe(false)
        await note.givePhoto('picker')
        await expect.poll(() => currentDialog.value?.message).toBe('Attachments are off for this account. Not attached: photo.png.')
        expect(note.attachCalls()).toBe(0)
        expect(note.store.noteCopy.content).toBe('body')
        expect(await db.attachments.count()).toBe(0)
    })

    it('is not attached after the automatic sign-out, and says so', async() => {
        const note = await openNote('body')
        // the password changed on another device: tryLogin signs out and keeps the notes
        await note.store.logout({ clear: false })
        await nextTick()
        await note.givePhoto('picker')
        await expect.poll(() => currentDialog.value?.message).toBe('You were logged out while attaching photo.png. Log in and attach again.')
        expect(note.attachCalls()).toBe(0)
        expect(note.store.noteCopy.content).toBe('body')
        expect(await db.attachments.count()).toBe(0)
    })

    it('is not attached when pasted or dropped either', async() => {
        const note = await openNote('body')
        note.store.settings.attachmentsEnabled = false
        await nextTick()
        await note.givePhoto('paste')
        await note.givePhoto('drop')
        expect(note.attachCalls()).toBe(0)
        expect(note.store.noteCopy.content).toBe('body')
        expect(await db.attachments.count()).toBe(0)
    })
})
