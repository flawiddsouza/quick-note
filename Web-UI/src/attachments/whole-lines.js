// Keeps every image line whole while the user types and deletes around it. A line is drawn as its
// image only when it holds nothing else, so text joined to it would hide the image and show its key.
// docs/attachments/design.md, Showing.
import { EditorState } from '@codemirror/state'
import { EditorView, ViewPlugin } from '@codemirror/view'
import { isAttachmentLine } from './format'

// the image line that ends, or starts, at `position`
const endingAt = (doc, position) => {
    const line = doc.lineAt(position)
    return line.to === position && isAttachmentLine(line.text) ? line : null
}
const startingAt = (doc, position) => {
    const line = doc.lineAt(position)
    return line.from === position && isAttachmentLine(line.text) ? line : null
}

// One change of the transaction: `before` and `after` say whether a line break has to go in ahead
// of its text or behind it, so the image lines at its edges stay whole, and so do image lines in
// its text, such as a copied image pasted into a sentence.
function breaksFor(doc, from, to, text) {
    const lines = text.split('\n')
    const character = doc.sliceString(Math.max(0, from - 1), from)
    const next = text + doc.sliceString(to, to + 1)
    const before = (endingAt(doc, from) !== null || (isAttachmentLine(lines[0]) && character !== '' && character !== '\n'))
        && next !== '' && !next.startsWith('\n')
    const previous = character + (before ? '\n' : '') + text
    const after = (startingAt(doc, to) !== null || (isAttachmentLine(lines.at(-1)) && to < doc.lineAt(to).to))
        && previous !== '' && !previous.endsWith('\n')
    return { before, after }
}

const keepWhole = EditorState.transactionFilter.of(transaction => {
    const deleting = transaction.isUserEvent('delete')
    if(!transaction.docChanged || !(deleting || transaction.isUserEvent('input') || transaction.isUserEvent('move.drop'))) {
        return transaction
    }
    const { doc, selection } = transaction.startState
    const forward = transaction.isUserEvent('delete.forward')
    const select = line => ({ selection: { anchor: line.from, head: line.to }, scrollIntoView: true, userEvent: 'select' })

    const added = [] // positions in the new text that get a line break
    let moved = null // where the cursor goes when a deletion would change nothing
    let chosen = null // the image a deletion selects instead
    let changes = 0
    transaction.changes.iterChanges((from, to, newFrom, newTo, inserted) => {
        changes++
        const text = inserted.toString()
        if(deleting && text === '' && selection.main.empty) {
            const line = doc.lineAt(from)
            if(to <= line.to && isAttachmentLine(line.text)) {
                chosen = line
                return
            }
        }
        const { before, after } = breaksFor(doc, from, to, text)
        if(deleting && (before || after) && doc.sliceString(from, to) === '\n') {
            // only the break between an image and text: ahead of the cursor, the image is selected,
            // and behind it the cursor moves on
            chosen = forward ? startingAt(doc, to) : endingAt(doc, from)
            moved = forward ? to : from
            return
        }
        if(before) {
            added.push({ at: newFrom, ahead: true })
        }
        if(after) {
            added.push({ at: newTo, ahead: false })
        }
    }, true)

    if(changes === 1 && chosen) {
        return select(chosen)
    }
    if(changes === 1 && moved !== null) {
        return { selection: { anchor: moved }, scrollIntoView: true, userEvent: 'select' }
    }
    if(added.length === 0) {
        return transaction
    }
    // the cursor stays with the typed text: after a break ahead of it, before one behind it
    const shifted = position => position + added.filter(({ at, ahead }) => at < position || (ahead && at === position)).length
    const { main } = transaction.newSelection
    return [transaction, {
        changes: added.map(({ at }) => ({ from: at, insert: '\n' })),
        selection: { anchor: shifted(main.anchor), head: shifted(main.head) },
        sequential: true
    }]
})

// A phone keyboard composes a word before it is final. A line break put in during that ends the
// composing, and the letters so far are typed twice, so it goes in before the first one.
function breakBeforeComposing(view) {
    const { doc, selection: { main } } = view.state
    if(!main.empty) {
        return
    }
    const below = endingAt(doc, main.head) !== null
    if(below || startingAt(doc, main.head) !== null) {
        view.dispatch({
            changes: { from: main.head, insert: '\n' },
            selection: { anchor: main.head + (below ? 1 : 0) },
            // as a new undo step: without .start it would join the edit before it
            userEvent: 'input.type.compose.start'
        })
    }
}

// Where CodeMirror takes text through an EditContext, as in Chrome on Android, the composing
// events go to the EditContext, and the editor's element never sees them.
const beforeComposing = [
    EditorView.domEventHandlers({
        compositionstart(event, view) {
            breakBeforeComposing(view)
            return false
        }
    }),
    ViewPlugin.fromClass(class {
        constructor(view) {
            this.view = view
            this.context = null
            this.listener = () => breakBeforeComposing(view)
            // CodeMirror makes its EditContext after the view's plugins
            Promise.resolve().then(() => this.follow())
        }

        update() {
            this.follow()
        }

        follow() {
            const context = this.destroyed ? null : this.view.contentDOM.editContext ?? null
            if(context !== this.context) {
                this.context?.removeEventListener('compositionstart', this.listener)
                context?.addEventListener('compositionstart', this.listener)
                this.context = context
            }
        }

        destroy() {
            this.destroyed = true
            this.follow()
        }
    })
]

export const wholeLines = [keepWhole, beforeComposing]
