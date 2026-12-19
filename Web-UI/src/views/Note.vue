<script setup>
import { ref, watch } from 'vue'
import { useStore } from '../store'
import Frame from '../components/Frame.vue'
import NoteEditor from '../components/NoteEditor.vue'
import { storeToRefs } from 'pinia'
import { showMessage } from '../dialogs'
import { attachEach, attachMessages } from '../attachments/attach'

const store = useStore()
const { note } = storeToRefs(store)
const editor = ref(null)
const fileInput = ref(null)

// the editor's Mod-i, Cmd on Apple devices as CodeMirror reads it
const attachShortcut = /Mac|iP(hone|[oa]d)/.test(navigator.platform) ? 'Cmd+I' : 'Ctrl+I'

function goBack() {
    history.back()
}

watch(note, () => {
    if(store.note) {
        store.noteCopy.title = store.note.title
        store.noteCopy.content = store.note.content
    }
})

// files from paste, drop or the picker, or null to open the picker (Ctrl+I)
async function attach(files) {
    if(files === null) {
        fileInput.value?.click()
        return
    }
    // each line goes into the note it was attached in, as soon as its file has been read
    const targetNote = store.note
    const targetEditor = editor.value
    const selection = targetEditor?.selection()
    const outcome = await attachEach(files, {
        // the picker's input is gone once attaching is off, but a dialog left open still gives its files
        refusal: () => store.canAttach ? null : store.settings.email === '' ? 'loggedOut' : 'switchedOff',
        attach: file => store.attachFile(file),
        stillOpen: () => store.isOpen(targetNote) && editor.value === targetEditor && Boolean(targetEditor),
        insert: line => targetEditor.insertLines([line], selection),
        cancel: line => store.cancelAttach(line)
    })
    for(const message of attachMessages(outcome)) {
        showMessage(message)
    }
}

function picked(event) {
    const files = [...event.target.files]
    event.target.value = ''
    if(files.length > 0) {
        attach(files)
    }
}
</script>

<template>
    <Frame v-if="store.note">
        <template #app-bar>
            <button class="app-bar-action-button" title="Go Back" style="margin-right: 0.5rem; margin-left: -0.5rem;" @click="goBack()">
                <img src="/icons/ic_menu_back.png">
            </button>
            <input type="text" spellcheck="false" v-model="store.noteCopy.title">
            <button v-if="store.canAttach" class="app-bar-action-button attach-button" :title="`Attach image or video (${attachShortcut})`" @click="attach(null)">
                <img src="/icons/attach_white_24dp.svg" alt="Attach">
            </button>
            <input v-if="store.canAttach" ref="fileInput" type="file" accept="image/*,video/*" multiple hidden @change="picked">
        </template>
        <template #app-content>
            <NoteEditor
                ref="editor"
                v-model="store.noteCopy.content"
                placeholder="Type here..."
                :text-color="store.settings.privacyModeEnabled ? `rgb(0 0 0 / ${100 - store.settings.privacyModePercent}%)` : null"
                :attachment-opacity="store.settings.privacyModeEnabled ? (100 - store.settings.privacyModePercent) / 100 : 1"
                :can-attach="store.canAttach"
                @attach="attach"
            />
        </template>
    </Frame>
</template>

<style scoped>
.app-bar-action-button {
    padding: 0;
    border: 0;
    background-color: transparent;
    cursor: pointer;
}

.app-bar-action-button img {
    height: 28px;
}

.attach-button {
    margin-left: 0.75rem;
    margin-right: -0.25rem;
    display: flex;
}

input[type="text"] {
    font: inherit;
    background-color: transparent;
    color: white;
    outline: 0;
    border: 0;
    width: 100%;
}
</style>
