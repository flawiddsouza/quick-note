// The note editor as the app builds it (NoteEditor.vue), driven by real key presses and by a phone
// keyboard's composing, right before, right after and one line away from an image (AGENTS.md, the
// editor rule). The image stays drawn unless the user deleted it, no letter is doubled or lost, and
// a selected image looks selected.
//
// Pasting presses Ctrl+V, through headless Chrome's own clipboard, so the machine's clipboard is
// never touched (pasteWithKeys in note-editor.js). test/browser/android runs the same edits as
// Chrome on Android delivers them.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { userEvent, cdp } from 'vitest/browser'
import { cleanDevice, cachedImage } from './helpers'
import { editor, closeEditor, pasteWithKeys, compose, settle } from './note-editor'

const undo = () => userEvent.keyboard('{Control>}z{/Control}')

let A // an image line, drawn from this device's cache

beforeEach(async() => {
    await cleanDevice()
    A = await cachedImage('a')
})

afterEach(closeEditor)

describe('typing', () => {
    const cases = [
        ['right after an image', () => `one\n${A}|\ntwo`, () => `one\n${A}\nhi|\ntwo`],
        ['right before an image', () => `one\n|${A}\ntwo`, () => `one\nhi|\n${A}\ntwo`],
        ['at the end of the line above it', () => `one|\n${A}\ntwo`, () => `onehi|\n${A}\ntwo`],
        ['at the start of the line below it', () => `one\n${A}\n|two`, () => `one\n${A}\nhi|two`]
    ]

    for(const [where, start, end] of cases) {
        it(`with keys ${where}`, async() => {
            const shown = await editor(start())
            await userEvent.keyboard('hi')
            expect(shown.text).toBe(end())
            await shown.drawn()
        })

        it(`with a phone keyboard's composing ${where}`, async() => {
            const shown = await editor(start())
            await compose('hi')
            expect(shown.text).toBe(end())
            await shown.drawn()
        })
    }

    it('with a phone keyboard that takes a letter back while composing, after an image', async() => {
        const shown = await editor(`one\n${A}|\ntwo`)
        await cdp().send('Input.imeSetComposition', { text: 'h', selectionStart: 1, selectionEnd: 1 })
        await cdp().send('Input.imeSetComposition', { text: 'hi', selectionStart: 2, selectionEnd: 2 })
        await cdp().send('Input.imeSetComposition', { text: 'h', selectionStart: 1, selectionEnd: 1 })
        await cdp().send('Input.insertText', { text: 'h' })
        await settle()
        expect(shown.text).toBe(`one\n${A}\nh|\ntwo`)
        await shown.drawn()
    })

    it('with two words composed one after the other, after an image', async() => {
        const shown = await editor(`one\n${A}|`)
        await compose('hi')
        await userEvent.keyboard(' ')
        await compose('there')
        expect(shown.text).toBe(`one\n${A}\nhi there|`)
        await shown.drawn()
    })
})

describe('pasting', () => {
    it('text goes on a line of its own beside an image, and into the line one away', async() => {
        for(const [start, text, end] of [
            [`one\n${A}|\ntwo`, 'pasted', `one\n${A}\npasted|\ntwo`],
            [`one\n|${A}\ntwo`, 'pasted', `one\npasted|\n${A}\ntwo`],
            [`one|\n${A}\ntwo`, 'pasted', `onepasted|\n${A}\ntwo`],
            [`one\n${A}\n|two`, 'pasted', `one\n${A}\npasted|two`],
            [`one\n${A}|\ntwo`, 'two\nlines', `one\n${A}\ntwo\nlines|\ntwo`]
        ]) {
            const shown = await editor(start)
            await pasteWithKeys(shown, text)
            expect(shown.text).toBe(end)
            await shown.drawn()
        }
    })

    it('an image line pasted into a sentence goes on its own line and is drawn', async() => {
        const shown = await editor(`one\n${A}\nt|wo`)
        await pasteWithKeys(shown, A)
        expect(shown.text).toBe(`one\n${A}\nt\n${A}|\nwo`)
        expect(await shown.drawn()).toBe(2)
    })
})

describe('Enter', () => {
    for(const [where, start, end] of [
        ['right after an image', () => `one\n${A}|\ntwo`, () => `one\n${A}\n|\ntwo`],
        ['right before an image', () => `one\n|${A}\ntwo`, () => `one\n\n|${A}\ntwo`],
        ['at the end of the line above it', () => `one|\n${A}\ntwo`, () => `one\n|\n${A}\ntwo`]
    ]) {
        it(`adds one line break ${where}`, async() => {
            const shown = await editor(start())
            await userEvent.keyboard('{Enter}')
            expect(shown.text).toBe(end())
            await shown.drawn()
        })
    }

    it('after a word composed right after an image', async() => {
        const shown = await editor(`one\n${A}|`)
        await compose('hi')
        await userEvent.keyboard('{Enter}x')
        expect(shown.text).toBe(`one\n${A}\nhi\nx|`)
        await shown.drawn()
    })
})

describe('Backspace and Delete', () => {
    it('Backspace right after an image selects it, so it looks selected, then deletes it', async() => {
        const shown = await editor(`one\n${A}|\ntwo`)
        expect(shown.selectedLooks()).toEqual([false])
        await userEvent.keyboard('{Backspace}')
        expect(shown.text).toBe(`one\n|${A}|\ntwo`)
        await shown.drawn()
        expect(shown.selectedLooks()).toEqual([true])
        await userEvent.keyboard('{Backspace}')
        expect(shown.text).toBe('one\n|\ntwo')
        expect(await shown.drawn()).toBe(0)
    })

    it('Backspace at the start of the line below an image selects it', async() => {
        const shown = await editor(`one\n${A}\n|two`)
        await userEvent.keyboard('{Backspace}')
        expect(shown.text).toBe(`one\n|${A}|\ntwo`)
        await shown.drawn()
        expect(shown.selectedLooks()).toEqual([true])
    })

    it('Backspace right before an image moves to the line above and changes nothing', async() => {
        const shown = await editor(`one\n|${A}\ntwo`)
        await userEvent.keyboard('{Backspace}')
        expect(shown.text).toBe(`one|\n${A}\ntwo`)
        await shown.drawn()
    })

    it('Backspace one line away deletes one letter', async() => {
        const shown = await editor(`one\n${A}\nt|wo`)
        await userEvent.keyboard('{Backspace}')
        expect(shown.text).toBe(`one\n${A}\n|wo`)
        await shown.drawn()
    })

    it('Delete right before an image selects it, then deletes it', async() => {
        const shown = await editor(`one\n|${A}\ntwo`)
        await userEvent.keyboard('{Delete}')
        expect(shown.text).toBe(`one\n|${A}|\ntwo`)
        await shown.drawn()
        expect(shown.selectedLooks()).toEqual([true])
        await userEvent.keyboard('{Delete}')
        expect(shown.text).toBe('one\n|\ntwo')
        expect(await shown.drawn()).toBe(0)
    })

    it('Delete at the end of the line above an image selects it', async() => {
        const shown = await editor(`one|\n${A}\ntwo`)
        await userEvent.keyboard('{Delete}')
        expect(shown.text).toBe(`one\n|${A}|\ntwo`)
        expect(shown.selectedLooks()).toEqual([true])
    })

    it('Delete right after an image moves to the line below and changes nothing', async() => {
        const shown = await editor(`one\n${A}|\ntwo`)
        await userEvent.keyboard('{Delete}')
        expect(shown.text).toBe(`one\n${A}\n|two`)
        await shown.drawn()
    })

    it('Delete one line away deletes one letter', async() => {
        const shown = await editor(`o|ne\n${A}\ntwo`)
        await userEvent.keyboard('{Delete}')
        expect(shown.text).toBe(`o|e\n${A}\ntwo`)
        await shown.drawn()
    })
})

describe('undo', () => {
    it('takes back typing beside an image in one step, the image still drawn', async() => {
        const shown = await editor(`one\n${A}|\ntwo`)
        await userEvent.keyboard('hi')
        await userEvent.keyboard('{Control>}z{/Control}')
        expect(shown.text).toBe(`one\n${A}|\ntwo`)
        await shown.drawn()
    })

    it('takes back a word composed beside an image', async() => {
        const shown = await editor(`one\n|${A}\ntwo`)
        await compose('hi')
        await userEvent.keyboard('{Control>}z{/Control}')
        expect(shown.model.value).toBe(`one\n${A}\ntwo`)
        await shown.drawn()
    })

    it('brings back a deleted image and draws it again', async() => {
        const shown = await editor(`one\n${A}|\ntwo`)
        await userEvent.keyboard('{Backspace}{Backspace}')
        expect(await shown.drawn()).toBe(0)
        await userEvent.keyboard('{Control>}z{/Control}')
        expect(shown.model.value).toBe(`one\n${A}\ntwo`)
        expect(await shown.drawn()).toBe(1)
    })

    it('takes back a paste beside an image', async() => {
        const shown = await editor(`one\n|${A}\ntwo`)
        await pasteWithKeys(shown, 'pasted')
        await userEvent.keyboard('{Control>}z{/Control}')
        expect(shown.model.value).toBe(`one\n${A}\ntwo`)
        await shown.drawn()
    })

    it('takes back typing one line away from an image', async() => {
        const shown = await editor(`one|\n${A}\ntwo`)
        await userEvent.keyboard('hi')
        await undo()
        expect(shown.text).toBe(`one|\n${A}\ntwo`)
        await shown.drawn()
    })

    for(const [where, start] of [
        ['right after an image', () => `one\n${A}|\ntwo`],
        ['right before an image', () => `one\n|${A}\ntwo`],
        ['one line away from an image', () => `one|\n${A}\ntwo`]
    ]) {
        it(`takes back Enter ${where}`, async() => {
            const shown = await editor(start())
            await userEvent.keyboard('{Enter}')
            await undo()
            expect(shown.text).toBe(start())
            await shown.drawn()
        })
    }

    it('brings back an image deleted with Delete and draws it again', async() => {
        const shown = await editor(`one\n|${A}\ntwo`)
        await userEvent.keyboard('{Delete}{Delete}')
        expect(await shown.drawn()).toBe(0)
        await undo()
        expect(shown.model.value).toBe(`one\n${A}\ntwo`)
        expect(await shown.drawn()).toBe(1)
    })

    it('takes back Delete one line away from an image', async() => {
        const shown = await editor(`o|ne\n${A}\ntwo`)
        await userEvent.keyboard('{Delete}')
        await undo()
        expect(shown.text).toBe(`o|ne\n${A}\ntwo`)
        await shown.drawn()
    })

    it('takes back Backspace one line away from an image', async() => {
        const shown = await editor(`one\n${A}\nt|wo`)
        await userEvent.keyboard('{Backspace}')
        await undo()
        expect(shown.text).toBe(`one\n${A}\nt|wo`)
        await shown.drawn()
    })
})

describe('a selected image', () => {
    it('looks selected inside a wider selection, and not once the selection leaves it', async() => {
        const shown = await editor(`one|\n${A}\ntwo`)
        await userEvent.keyboard('{Control>}a{/Control}')
        expect(shown.selectedLooks()).toEqual([true])
        await userEvent.keyboard('{ArrowRight}')
        expect(shown.selectedLooks()).toEqual([false])
        // Shift and the arrows, from the line above across the image
        shown.view.dispatch({ selection: { anchor: 3 } })
        await userEvent.keyboard('{Shift>}{ArrowDown}{ArrowDown}{/Shift}')
        expect(shown.view.state.selection.main.to).toBeGreaterThan(4 + A.length)
        expect(shown.selectedLooks()).toEqual([true])
    })
})
