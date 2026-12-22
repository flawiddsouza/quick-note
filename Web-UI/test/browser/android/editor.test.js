// The note editor beside an image as Chrome on Android drives it (AGENTS.md, the editor rule). This
// file runs in Chrome named as Chrome on Android (vitest.browser.config.js), where CodeMirror takes
// text through an EditContext. A phone keyboard presses no named keys there: Backspace and Delete
// come as a key with no name (code 229) carrying the deletion, which CodeMirror sees as a change of
// the text, a word is composed, and the keyboard's clipboard strip pastes by typing the text. The
// image stays drawn unless the user deleted it, no letter is doubled or lost, and a selected image
// looks selected.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { userEvent, cdp } from 'vitest/browser'
import { cleanDevice, cachedImage } from '../helpers'
import { editor, closeEditor, paste, compose, settle } from '../note-editor'

let A // an image line, drawn from this device's cache

beforeEach(async() => {
    await cleanDevice()
    A = await cachedImage('a')
})

afterEach(closeEditor)

// what a phone keyboard sends for Backspace ('deleteBackward') or Delete ('deleteForward')
async function keyboardDelete(command) {
    await cdp().send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 229, key: 'Unidentified', commands: [command] })
    await cdp().send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 229, key: 'Unidentified' })
    await settle()
}
const backspace = () => keyboardDelete('deleteBackward')
const deleteKey = () => keyboardDelete('deleteForward')

// a paste from the keyboard's clipboard strip, which types the text
async function clipboardStrip(text) {
    await cdp().send('Input.insertText', { text })
    await settle()
}

// CodeMirror drops an Android Enter that comes within 50 ms of a change to the page it did not make
// itself (delayAndroidKey), which no one types that fast after. So every Enter key waits that long.
// A typed line break is not dropped.
const settled = ({ view }) => expect.poll(() => Date.now() - view.observer.lastChange).toBeGreaterThan(50)

const enterKey = async shown => {
    await settled(shown)
    await userEvent.keyboard('{Enter}')
}

// A phone keyboard's Enter comes either as the Enter key or as a line break it types, which
// CodeMirror turns into the Enter key on Android.
const enters = [
    ['the Enter key', enterKey],
    ['a typed line break', () => clipboardStrip('\n')]
]

// a phone has no undo key of its own: this is a keyboard plugged into it
const undo = () => userEvent.keyboard('{Control>}z{/Control}')

it('runs the way Chrome on Android does', async() => {
    const shown = await editor(`one\n${A}|\ntwo`)
    expect(navigator.userAgent).toMatch(/Android/)
    // the text arrives through an EditContext, not as changes to the editor's element
    expect(shown.view.contentDOM.editContext).toBeTruthy()
    const events = []
    shown.view.contentDOM.addEventListener('keydown', event => events.push(event.key))
    shown.view.contentDOM.addEventListener('beforeinput', event => events.push(event.inputType))
    await backspace()
    // the keyboard's own key has no name. CodeMirror presses Backspace itself once it sees the change.
    expect(events.slice(0, 2)).toEqual(['Unidentified', 'deleteContentBackward'])
})

describe('typing with a phone keyboard\'s composing', () => {
    for(const [where, start, end] of [
        ['right after an image', () => `one\n${A}|\ntwo`, () => `one\n${A}\nhi|\ntwo`],
        ['right before an image', () => `one\n|${A}\ntwo`, () => `one\nhi|\n${A}\ntwo`],
        ['at the end of the line above it', () => `one|\n${A}\ntwo`, () => `onehi|\n${A}\ntwo`],
        ['at the start of the line below it', () => `one\n${A}\n|two`, () => `one\n${A}\nhi|two`]
    ]) {
        it(where, async() => {
            const shown = await editor(start())
            await compose('hi')
            expect(shown.text).toBe(end())
            await shown.drawn()
        })
    }

    it('then Enter, after an image', async() => {
        const shown = await editor(`one\n${A}|`)
        await compose('hi')
        await enterKey(shown)
        await compose('x')
        expect(shown.text).toBe(`one\n${A}\nhi\nx|`)
        await shown.drawn()
    })
})

describe('Enter', () => {
    for(const [how, enter] of enters) {
        for(const [where, start, end] of [
            ['right after an image', () => `one\n${A}|\ntwo`, () => `one\n${A}\n|\ntwo`],
            ['right before an image', () => `one\n|${A}\ntwo`, () => `one\n\n|${A}\ntwo`],
            ['at the end of the line above it', () => `one|\n${A}\ntwo`, () => `one\n|\n${A}\ntwo`]
        ]) {
            it(`as ${how} adds one line break ${where}`, async() => {
                const shown = await editor(start())
                await enter(shown)
                expect(shown.text).toBe(end())
                await shown.drawn()
            })
        }
    }
})

describe('Backspace', () => {
    it('while composing after an image takes the letter back', async() => {
        const shown = await editor(`one\n${A}|\ntwo`)
        await cdp().send('Input.imeSetComposition', { text: 'h', selectionStart: 1, selectionEnd: 1 })
        await cdp().send('Input.imeSetComposition', { text: 'hi', selectionStart: 2, selectionEnd: 2 })
        await cdp().send('Input.imeSetComposition', { text: 'h', selectionStart: 1, selectionEnd: 1 })
        await cdp().send('Input.insertText', { text: 'h' })
        await settle()
        expect(shown.text).toBe(`one\n${A}\nh|\ntwo`)
        await shown.drawn()
    })

    it('after a word composed after an image deletes the word, then the empty line, then selects the image and deletes it', async() => {
        const shown = await editor(`one\n${A}|`)
        await compose('hi')
        await backspace()
        await backspace()
        expect(shown.text).toBe(`one\n${A}\n|`)
        await backspace()
        expect(shown.text).toBe(`one\n${A}|`)
        await shown.drawn()
        await backspace()
        expect(shown.text).toBe(`one\n|${A}|`)
        expect(shown.selectedLooks()).toEqual([true])
        await backspace()
        expect(shown.text).toBe('one\n|')
        expect(await shown.drawn()).toBe(0)
    })

    it('right after an image selects it, so it looks selected, then deletes it', async() => {
        const shown = await editor(`one\n${A}|\ntwo`)
        await backspace()
        expect(shown.text).toBe(`one\n|${A}|\ntwo`)
        await shown.drawn()
        expect(shown.selectedLooks()).toEqual([true])
        await backspace()
        expect(shown.text).toBe('one\n|\ntwo')
        expect(await shown.drawn()).toBe(0)
    })

    it('at the start of the line below an image selects it', async() => {
        const shown = await editor(`one\n${A}\n|two`)
        await backspace()
        expect(shown.text).toBe(`one\n|${A}|\ntwo`)
        await shown.drawn()
        expect(shown.selectedLooks()).toEqual([true])
    })

    it('right before an image moves to the line above and changes nothing', async() => {
        const shown = await editor(`one\n|${A}\ntwo`)
        await backspace()
        expect(shown.text).toBe(`one|\n${A}\ntwo`)
        await shown.drawn()
    })

    it('one line away deletes one letter', async() => {
        const shown = await editor(`one\n${A}\nt|wo`)
        await backspace()
        expect(shown.text).toBe(`one\n${A}\n|wo`)
        await shown.drawn()
    })
})

describe('Delete', () => {
    it('right before an image selects it, then deletes it', async() => {
        const shown = await editor(`one\n|${A}\ntwo`)
        await deleteKey()
        expect(shown.text).toBe(`one\n|${A}|\ntwo`)
        await shown.drawn()
        expect(shown.selectedLooks()).toEqual([true])
        await deleteKey()
        expect(shown.text).toBe('one\n|\ntwo')
        expect(await shown.drawn()).toBe(0)
    })

    it('at the end of the line above an image selects it', async() => {
        const shown = await editor(`one|\n${A}\ntwo`)
        await deleteKey()
        expect(shown.text).toBe(`one\n|${A}|\ntwo`)
        expect(shown.selectedLooks()).toEqual([true])
    })

    it('right after an image moves to the line below and changes nothing', async() => {
        const shown = await editor(`one\n${A}|\ntwo`)
        await deleteKey()
        expect(shown.text).toBe(`one\n${A}\n|two`)
        await shown.drawn()
    })

    it('one line away deletes one letter', async() => {
        const shown = await editor(`o|ne\n${A}\ntwo`)
        await deleteKey()
        expect(shown.text).toBe(`o|e\n${A}\ntwo`)
        await shown.drawn()
    })
})

describe('pasting', () => {
    const cases = [
        [() => `one\n${A}|\ntwo`, 'pasted', () => `one\n${A}\npasted|\ntwo`],
        [() => `one\n|${A}\ntwo`, 'pasted', () => `one\npasted|\n${A}\ntwo`],
        [() => `one|\n${A}\ntwo`, 'pasted', () => `onepasted|\n${A}\ntwo`],
        [() => `one\n${A}\n|two`, 'pasted', () => `one\n${A}\npasted|two`],
        [() => `one\n${A}|\ntwo`, 'two\nlines', () => `one\n${A}\ntwo\nlines|\ntwo`]
    ]

    it('from the keyboard\'s clipboard strip puts text beside an image on a line of its own, and into the line one away', async() => {
        for(const [start, text, end] of cases) {
            const shown = await editor(start())
            await clipboardStrip(text)
            expect(shown.text).toBe(end())
            await shown.drawn()
        }
    })

    it('from the keyboard\'s clipboard strip puts an image line pasted into a sentence on its own line', async() => {
        const shown = await editor(`one\n${A}\nt|wo`)
        await clipboardStrip(A)
        expect(shown.text).toBe(`one\n${A}\nt\n${A}|\nwo`)
        expect(await shown.drawn()).toBe(2)
    })

    it('from the menu, as a paste event, does the same', async() => {
        for(const [start, text, end] of cases) {
            const shown = await editor(start())
            paste(shown, text)
            expect(shown.text).toBe(end())
            await shown.drawn()
        }
    })
})

describe('undo', () => {
    // each place, with the text after Enter there
    const places = [
        ['right after an image', () => `one\n${A}|\ntwo`, () => `one\n${A}\n|\ntwo`],
        ['right before an image', () => `one\n|${A}\ntwo`, () => `one\n\n|${A}\ntwo`],
        ['one line away from an image', () => `one|\n${A}\ntwo`, () => `one\n|\n${A}\ntwo`]
    ]

    for(const [where, start, entered] of places) {
        it(`takes back a word composed ${where}, the image still drawn`, async() => {
            const shown = await editor(start())
            await compose('hi')
            await undo()
            expect(shown.text).toBe(start())
            await shown.drawn()
        })

        it(`takes back a paste from the keyboard's clipboard strip ${where}`, async() => {
            const shown = await editor(start())
            await clipboardStrip('pasted')
            await undo()
            expect(shown.text).toBe(start())
            await shown.drawn()
        })

        for(const [how, enter] of enters) {
            it(`takes back Enter as ${how} ${where}`, async() => {
                const shown = await editor(start())
                await enter(shown)
                // or a lost Enter would pass, with nothing to take back
                expect(shown.text).toBe(entered())
                await undo()
                expect(shown.text).toBe(start())
                await shown.drawn()
            })
        }
    }

    it('brings back an image deleted with Backspace and draws it again', async() => {
        const shown = await editor(`one\n${A}|\ntwo`)
        await backspace()
        await backspace()
        expect(await shown.drawn()).toBe(0)
        await undo()
        expect(shown.model.value).toBe(`one\n${A}\ntwo`)
        expect(await shown.drawn()).toBe(1)
    })

    it('takes back Backspace one line away from an image', async() => {
        const shown = await editor(`one\n${A}\nt|wo`)
        await backspace()
        await undo()
        expect(shown.text).toBe(`one\n${A}\nt|wo`)
        await shown.drawn()
    })
})
