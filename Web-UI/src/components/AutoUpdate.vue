<script setup>
import { useRegisterSW } from 'virtual:pwa-register/vue'
import { ref, watch } from 'vue'
import { preparingCount, onPreparingChange } from '../attachments/attach'
import { uploadingNow, onUploadingChange } from '../attachments/remote'
import { updateTookOver, onUpdateTookOver } from '../update'
import { useStore } from '../store'

const store = useStore()

// When another tab applies an update, the new worker takes over this tab too. Reloading then
// would lose an open note's text or an attachment being made, so this tab reloads only once it
// is idle as well. update.js sees every takeover: vite-plugin-pwa's onNeedReload misses one in a
// tab that had no worker when it loaded.
const reloadWanted = ref(updateTookOver())
onUpdateTookOver(() => { reloadWanted.value = true })

const { needRefresh, updateServiceWorker } = useRegisterSW({
    // set, so the plugin does not reload at once
    onNeedReload() {
        reloadWanted.value = true
    },
    onRegisteredSW(_swUrl, registration) {
        if(registration) {
            setInterval(() => registration.update(), 60 * 60 * 1000)
        }
    }
})

// attachments being made in this tab would be lost by a reload, and a part being sent would be
// sent again
const preparing = ref(preparingCount())
onPreparingChange(count => { preparing.value = count })
const uploading = ref(uploadingNow())
onUploadingChange(value => { uploading.value = value })

// a note is only saved when the user leaves it, so never reload while one is open,
// and not on the settings page either, where a form may be half filled in
watch([needRefresh, reloadWanted, () => store.currentView, preparing, uploading], ([updateAvailable, reload, currentView, count, sending]) => {
    if(currentView !== 'Home' || count > 0 || sending) {
        return
    }
    if(reload) {
        location.reload()
    } else if(updateAvailable) {
        updateServiceWorker(true)
    }
})
</script>

<template></template>
