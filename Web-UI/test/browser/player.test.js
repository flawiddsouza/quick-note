// The same video line twice in a note: each copy has a player of its own, and both play one shared
// stream, which ends when the last of them goes (design.md, Playing on the web).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { userEvent } from 'vitest/browser'
import { createApp, h, ref } from 'vue'
import { EditorView } from '@codemirror/view'
import NoteEditor from '../../src/components/NoteEditor.vue'
import { cleanDevice, cachedVideo, stubPlayback, askRange } from './helpers'

let mounted = null
let restore = null

beforeEach(async() => {
    await cleanDevice()
    restore = stubPlayback()
})

afterEach(() => {
    mounted?.app.unmount()
    mounted?.host.remove()
    mounted = null
    restore()
})

// the note editor holding `text`, and its view
function editor(text) {
    const host = document.createElement('div')
    host.style.cssText = 'width: 600px; height: 400px; display: grid'
    document.body.append(host)
    const model = ref(text)
    const app = createApp({ setup: () => () => h(NoteEditor, { modelValue: model.value, 'onUpdate:modelValue': value => { model.value = value }, canAttach: true }) })
    app.mount(host)
    mounted = { app, host }
    return { host, view: EditorView.findFromDOM(host.querySelector('.cm-editor')) }
}

const playButtons = host => [...host.querySelectorAll('.cm-attachment-play')]
const players = host => [...host.querySelectorAll('.cm-attachment video')]

describe('one video line twice in a note', () => {
    it('plays both copies from one stream, which ends only when the last copy is deleted', async() => {
        const { line, id } = await cachedVideo()
        const { host, view } = editor(`${line}\n${line}`)
        await expect.poll(() => playButtons(host).map(button => button.textContent)).toEqual(['▶ 0:01', '▶ 0:01'])
        await userEvent.click(playButtons(host)[0])
        await userEvent.click(playButtons(host)[0])
        await expect.poll(() => players(host).length).toBe(2)
        const [first, second] = players(host)
        expect(first).not.toBe(second)
        expect(first.dataset.src).toBe(`/attachment-stream/${id}`)
        expect(second.dataset.src).toBe(first.dataset.src)
        expect((await askRange(first)).status).toBe(206)

        // the second copy goes, and the first keeps its player and the stream
        view.dispatch({ changes: { from: view.state.doc.line(1).to, to: view.state.doc.length } })
        await expect.poll(() => players(host)).toEqual([first])
        expect((await askRange(first)).status).toBe(206)

        // the last copy goes, and the stream ends with it
        view.dispatch({ changes: { from: 0, to: view.state.doc.length } })
        await expect.poll(() => players(host)).toEqual([])
        expect((await askRange(first)).status).toBe(404)
    })
})
