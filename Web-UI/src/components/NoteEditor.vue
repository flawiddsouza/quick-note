<script setup>
// The note text, in CodeMirror 6 so attachments can be drawn inside it. It behaves like the
// textarea it replaces: same font, padding and colors, word wrap, no spellcheck, line numbers,
// highlighting or autocomplete, and it opens scrolled to the end. See
// docs/attachments/design.md, Quick Note's editor.
import { onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { EditorView, keymap, placeholder as placeholderText, drawSelection } from '@codemirror/view'
import { EditorState, Compartment } from '@codemirror/state'
import { history, historyKeymap, standardKeymap, insertNewline } from '@codemirror/commands'
import { attachmentWidgets, attachmentSelection, attachmentTheme } from '../attachments/widget'
import { wholeLines } from '../attachments/whole-lines'
import { attachTransaction } from '../attachments/attach'

const props = defineProps({
    modelValue: { type: String, required: true },
    placeholder: { type: String, default: '' },
    textColor: { type: String, default: null },
    // privacy mode dims attachments as it dims the text, 1 for none
    attachmentOpacity: { type: Number, default: 1 },
    // whether Ctrl+I, paste and drop attach files
    canAttach: { type: Boolean, default: false }
})
const emit = defineEmits(['update:modelValue', 'attach'])

const host = ref(null)
let view = null
const colors = new Compartment()

const colorTheme = (color, opacity) => EditorView.theme({
    '.cm-content': { color: color ?? 'inherit' },
    '.cm-attachment': { opacity: String(opacity) }
})

// Ctrl+I in CodeMirror's default keymap selects the surrounding block. Here it attaches
const attachKeys = keymap.of([{
    key: 'Mod-i',
    run: () => {
        if(props.canAttach) {
            emit('attach', null)
        }
        return true
    }
}])

// every file, also one that is neither an image nor a video: attaching it says only images and
// videos can be attached, as the Attach button's picker does for the same file
const filesOf = transfer => [...(transfer?.files ?? [])]

const fileEvents = EditorView.domEventHandlers({
    paste(event) {
        // text wins: Excel and Word put a picture of the copied text beside it
        const hasText = (event.clipboardData?.getData('text/plain') ?? '') !== ''
        const files = props.canAttach && !hasText ? filesOf(event.clipboardData) : []
        if(files.length === 0) {
            return false
        }
        event.preventDefault()
        emit('attach', files)
        return true
    },
    drop(event, view) {
        // a dropped file never becomes text, whether or not it can be attached
        if((event.dataTransfer?.files?.length ?? 0) === 0) {
            return false
        }
        event.preventDefault()
        const files = props.canAttach ? filesOf(event.dataTransfer) : []
        if(files.length === 0) {
            return true
        }
        const position = view.posAtCoords({ x: event.clientX, y: event.clientY })
        if(position !== null) {
            view.dispatch({ selection: { anchor: position } })
        }
        emit('attach', files)
        return true
    }
})

// the selection as files are given, for insertLines to replace
const selection = () => view?.state.selection.main

// Puts each line on its own line at the cursor, then moves the cursor after them. The keyboard
// stays with the title when the user went on typing there while the file was read.
function insertLines(lines, replacing) {
    if(!view || lines.length === 0) {
        return
    }
    view.dispatch(attachTransaction(view.state, lines, replacing))
    if(!document.activeElement?.matches('input[type="text"]')) {
        view.focus()
    }
}

defineExpose({ selection, insertLines })

// The note opens at its end, as the textarea did. Images get their size only once they are read
// and decrypted, which pushes the end down, so the view keeps to the end as they arrive until
// the user scrolls, clicks, types or drops a file.
let keepAtEnd = true
let endFrame = 0
function scrollToEnd() {
    cancelAnimationFrame(endFrame)
    endFrame = requestAnimationFrame(() => {
        if(!view) {
            return
        }
        // CodeMirror scrolls every scrolling ancestor, whichever one holds the note, here the
        // frame's content. The margin brings the padding below the text into view, as the
        // textarea showed it.
        const yMargin = parseFloat(getComputedStyle(view.contentDOM).paddingBottom) || 0
        view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.length, { y: 'end', yMargin }) })
    })
}
// Caught on the way down to the editor (capture, in the template): a key the keymap handles, such as
// Enter or an arrow, and a wheel or touch on a video never reach CodeMirror's own handlers, and the
// view would then jump back to the end at the next change of height.
const stopKeepingAtEnd = () => { keepAtEnd = false }
const endKeeping = EditorView.updateListener.of(update => {
    if(keepAtEnd && update.geometryChanged) {
        scrollToEnd()
    }
})

onMounted(() => {
    view = new EditorView({
        parent: host.value,
        state: EditorState.create({
            doc: props.modelValue,
            extensions: [
                history(),
                drawSelection(),
                attachKeys,
                // the textarea's keys only: Enter adds a plain line break, without indenting it like
                // the line above, and none of CodeMirror's extra editing shortcuts
                keymap.of([{ key: 'Enter', run: insertNewline, shift: insertNewline }, ...standardKeymap, ...historyKeymap]),
                EditorView.lineWrapping,
                // a tab as wide as in the textarea, 8 spaces, not CodeMirror's 4
                EditorState.tabSize.of(8),
                // CodeMirror turns autocorrect, capitals and suggestions off by default. The textarea
                // left them to the browser and only turned spellcheck off, so mobile typing stays the same.
                EditorView.contentAttributes.of({ spellcheck: 'false', autocorrect: 'on', autocapitalize: 'sentences', writingsuggestions: 'true' }),
                placeholderText(props.placeholder),
                colors.of(colorTheme(props.textColor, props.attachmentOpacity)),
                fileEvents,
                attachmentWidgets(),
                attachmentSelection,
                wholeLines,
                attachmentTheme,
                endKeeping,
                EditorView.updateListener.of(update => {
                    if(update.docChanged) {
                        emit('update:modelValue', update.state.doc.toString())
                    }
                })
            ]
        })
    })
    view.focus()
    view.dispatch({ selection: { anchor: view.state.doc.length } })
    scrollToEnd()
})

watch(() => [props.textColor, props.attachmentOpacity], ([color, opacity]) => {
    view?.dispatch({ effects: colors.reconfigure(colorTheme(color, opacity)) })
})

onBeforeUnmount(() => {
    cancelAnimationFrame(endFrame)
    view?.destroy()
    view = null
})
</script>

<template>
    <div
        ref="host"
        class="note-editor"
        @wheel.capture.passive="stopKeepingAtEnd"
        @touchstart.capture.passive="stopKeepingAtEnd"
        @mousedown.capture="stopKeepingAtEnd"
        @keydown.capture="stopKeepingAtEnd"
        @drop.capture="stopKeepingAtEnd"
    ></div>
</template>

<style scoped>
.note-editor {
    display: grid;
    min-height: 0;
}

.note-editor :deep(.cm-editor) {
    font: inherit;
    height: 100%;
    outline: 0;
}

.note-editor :deep(.cm-scroller) {
    font: inherit;
    line-height: normal;
}

.note-editor :deep(.cm-content) {
    padding: 1rem 1rem 4rem 1rem;
    caret-color: black;
}

.note-editor :deep(.cm-line) {
    padding: 0;
}

.note-editor :deep(.cm-placeholder) {
    color: #757575;
}
</style>
