// Typing and deleting next to an image line, in CodeMirror's state as the editor sets it up.
import { describe, it, expect } from 'vitest'
import { EditorState } from '@codemirror/state'
import { history, undo, deleteCharBackward, deleteCharForward, insertNewline } from '@codemirror/commands'
import { wholeLines } from '../src/attachments/whole-lines'

const A = '![a](att:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8)'
const B = A.replace('[a]', '[b]')

// `text` with | where the cursor is, or a pair of them around the selection
function editor(text) {
    const [before, inside, after] = text.split('|')
    const doc = before + inside + (after ?? '')
    const head = after === undefined ? before.length : before.length + inside.length
    let state = EditorState.create({ doc, selection: { anchor: before.length, head }, extensions: [history(), wholeLines] })
    const dispatch = transaction => { state = transaction.state }
    return {
        type(insert, userEvent = 'input.type') {
            dispatch(state.update(state.replaceSelection(insert), { userEvent }))
            return this
        },
        run(command) {
            command({ state, dispatch })
            return this
        },
        remove(from, to, userEvent = 'delete.backward') {
            dispatch(state.update({ changes: { from, to }, userEvent }))
            return this
        },
        // the text with the cursor or selection marked again
        get shown() {
            const { from, to, empty } = state.selection.main
            const doc = state.doc.toString()
            return empty ? `${doc.slice(0, from)}|${doc.slice(from)}` : `${doc.slice(0, from)}|${doc.slice(from, to)}|${doc.slice(to)}`
        }
    }
}

describe('typing beside an image', () => {
    it('goes on a line of its own below or above it', () => {
        expect(editor(`${A}|`).type('h').type('i').shown).toBe(`${A}\nhi|`)
        expect(editor(`one\n${A}|\ntwo`).type('h').type('i').shown).toBe(`one\n${A}\nhi|\ntwo`)
        expect(editor(`one\n|${A}`).type('h').type('i').shown).toBe(`one\nhi|\n${A}`)
        expect(editor(`${A}\n|${B}`).type('h').shown).toBe(`${A}\nh|\n${B}`)
    })

    it('is one undo step with the line break it adds', () => {
        expect(editor(`${A}|`).type('h').run(undo).shown).toBe(`${A}|`)
    })

    it('adds no line break where there is one already', () => {
        expect(editor(`${A}|`).run(insertNewline).shown).toBe(`${A}\n|`)
        expect(editor(`|${A}`).run(insertNewline).shown).toBe(`\n|${A}`)
        expect(editor(`|${A}`).type('two\nlines\n', 'input.paste').shown).toBe(`two\nlines\n|${A}`)
        expect(editor(`${A}|`).type('two\nlines', 'input.paste').shown).toBe(`${A}\ntwo\nlines|`)
    })

    it('puts an image pasted into text on its own line', () => {
        expect(editor('one|').type(A, 'input.paste').shown).toBe(`one\n${A}|`)
        expect(editor('o|ne').type(A, 'input.paste').shown).toBe(`o\n${A}|\nne`)
        expect(editor('|one').type(`two\n${A}`, 'input.paste').shown).toBe(`two\n${A}|\none`)
        expect(editor('|').type(A, 'input.paste').shown).toBe(`${A}|`)
        expect(editor(`${A}|`).type(B, 'input.paste').shown).toBe(`${A}\n${B}|`)
    })

    it('replaces a selected image, and keeps one at the edge of the selection', () => {
        expect(editor(`one\n|${A}|\ntwo`).type('h').shown).toBe(`one\nh|\ntwo`)
        expect(editor(`o|ne\n|${A}`).type('h').shown).toBe(`oh|\n${A}`)
        expect(editor(`${A}|\ntw|o`).type('h').shown).toBe(`${A}\nh|o`)
    })
})

describe('deleting beside an image', () => {
    it('selects the image before it deletes it', () => {
        const below = editor(`${A}\n|two`).run(deleteCharBackward)
        expect(below.shown).toBe(`|${A}|\ntwo`)
        expect(below.run(deleteCharBackward).shown).toBe('|\ntwo')
        const above = editor(`one|\n${A}`).run(deleteCharForward)
        expect(above.shown).toBe(`one\n|${A}|`)
        // at its edge, where the editor takes the whole image in one go, or a keyboard one character
        expect(editor(`${A}|`).remove(0, A.length).shown).toBe(`|${A}|`)
        expect(editor(`${A}|`).run(deleteCharBackward).shown).toBe(`|${A}|`)
        expect(editor(`|${A}`).run(deleteCharForward).shown).toBe(`|${A}|`)
    })

    it('removes an empty line beside it', () => {
        expect(editor(`${A}\n|`).run(deleteCharBackward).shown).toBe(`${A}|`)
        expect(editor(`${A}\n|\ntwo`).run(deleteCharBackward).shown).toBe(`${A}|\ntwo`)
        expect(editor(`|\n${A}`).run(deleteCharForward).shown).toBe(`|${A}`)
        expect(editor(`\n|${A}`).run(deleteCharBackward).shown).toBe(`|${A}`)
    })

    it('moves to the text on the other side of the line break when the image is behind the cursor', () => {
        expect(editor(`one\n|${A}`).run(deleteCharBackward).shown).toBe(`one|\n${A}`)
        expect(editor(`${A}|\ntwo`).run(deleteCharForward).shown).toBe(`${A}\n|two`)
    })

    it('keeps an image at the edge of a deleted selection on its own line', () => {
        expect(editor(`o|ne\n|${A}`).remove(1, 4, 'delete.selection').shown).toBe(`o|\n${A}`)
        expect(editor(`${A}|\ntw|o`).remove(A.length, A.length + 3, 'delete.cut').shown).toBe(`${A}\n|o`)
        expect(editor(`|one\n${A}\nt|wo`).remove(0, 4 + A.length + 2, 'delete.selection').shown).toBe('|wo')
    })
})

it('leaves undo, and text that only holds a reference, alone', () => {
    expect(editor(`see ${A}|`).type('!').shown).toBe(`see ${A}!|`)
    // undoing the typing that made a line an image line
    expect(editor(`x|${A}`).remove(0, 1).run(undo).shown).toBe(`x|${A}`)
})