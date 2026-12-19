// The note editor as the app builds it (NoteEditor.vue), for the editor tests, with what they do to
// it: a paste as the browser sends one or with Ctrl+V, and a phone keyboard's composing. A paste
// never touches the machine's clipboard.
import { expect } from 'vitest'
import { cdp, server, userEvent } from 'vitest/browser'
import { createApp, h, ref } from 'vue'
import { EditorView } from '@codemirror/view'
import NoteEditor from '../../src/components/NoteEditor.vue'
import { isAttachmentLine } from '../../src/attachments/format'

let mounted = null

const imageLines = text => text.split('\n').filter(isAttachmentLine).length
export const settle = () => new Promise(resolve => setTimeout(resolve, 50))

// The editor holding `text`, with | where the cursor is, or a pair of them around the selection,
// focused, once its images are drawn. One at a time: a new one replaces the last.
export async function editor(text) {
    closeEditor()
    const [before, inside, after] = text.split('|')
    const doc = before + inside + (after ?? '')
    const host = document.createElement('div')
    host.style.cssText = 'width: 600px; height: 400px; display: grid'
    document.body.append(host)
    const model = ref(doc)
    const app = createApp({
        setup: () => () => h(NoteEditor, { modelValue: model.value, 'onUpdate:modelValue': value => { model.value = value }, canAttach: true })
    })
    app.mount(host)
    mounted = { app, host }
    const view = EditorView.findFromDOM(host.querySelector('.cm-editor'))
    view.focus()
    view.dispatch({ selection: { anchor: before.length, head: after === undefined ? before.length : before.length + inside.length } })
    const shown = {
        view,
        model,
        // the text with the cursor or selection marked again
        get text() {
            const { from, to, empty } = view.state.selection.main
            const content = view.state.doc.toString()
            return empty ? `${content.slice(0, from)}|${content.slice(from)}` : `${content.slice(0, from)}|${content.slice(from, to)}|${content.slice(to)}`
        },
        images: () => [...host.querySelectorAll('.cm-attachment img')],
        // every image line is drawn as its picture, and none shows its text, which holds the key
        async drawn() {
            const count = imageLines(view.state.doc.toString())
            await expect.poll(() => shown.images().length).toBe(count)
            expect(view.contentDOM.textContent).not.toContain('att:')
            return count
        },
        // whether each drawn image looks selected
        selectedLooks: () => shown.images().map(img => getComputedStyle(img).outlineStyle === 'solid')
    }
    await shown.drawn()
    return shown
}

export function closeEditor() {
    mounted?.app.unmount()
    mounted?.host.remove()
    mounted = null
}

// what the browser sends for a paste of `text`
export function paste({ view }, text) {
    const data = new DataTransfer()
    data.setData('text/plain', text)
    view.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
}

// A paste of `text` with real key presses: Ctrl+C in a field of its own, then Ctrl+V in the editor.
// Playwright starts Chrome with --headless, where Chrome swaps the machine's clipboard for one held
// in the browser's memory (Chromium's chrome_browser_main_extra_parts_headless.cc), so neither key
// reads or writes the machine's clipboard. A Chrome with a window would, so this refuses to run in one.
export async function pasteWithKeys({ view }, text) {
    expect(server.config.browser.headless, 'a paste with keys in a Chrome with a window uses the machine\'s clipboard').toBe(true)
    expect(server.browser).toBe('chromium')
    const field = document.createElement('textarea')
    field.value = text
    document.body.append(field)
    field.focus()
    field.select()
    await userEvent.copy()
    field.remove()
    view.focus()
    await userEvent.paste()
    await settle()
}

// a phone keyboard composing `word` letter by letter, then committing it, as Chrome reports it
export async function compose(word, committed = word) {
    for(let length = 1; length <= word.length; length++) {
        await cdp().send('Input.imeSetComposition', { text: word.slice(0, length), selectionStart: length, selectionEnd: length })
    }
    await cdp().send('Input.insertText', { text: committed })
    await settle()
}
