// Settings > Logout does what its dialog said, even when the account changes before the answer.
import { it, expect } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { createPinia } from 'pinia'
import Settings from '../../src/views/Settings.vue'
import { useStore } from '../../src/store'
import { db } from '../../src/db'
import { currentDialog, closeDialog } from '../../src/dialogs'
import { ACCOUNT, cleanDevice } from './helpers'

it('keeps the notes the logout dialog said stay, when the account was encrypted elsewhere before the answer', async() => {
    await cleanDevice()
    await db.notes.put({ id: 'n1', categoryId: null, title: 'Kept', created: '', modified: '', version: 1, dirty: 0, rev: 1 })
    const host = document.createElement('div')
    document.body.append(host)
    const pinia = createPinia()
    const app = createApp({ render: () => h(Settings) })
    app.use(pinia)
    const store = useStore(pinia)
    store.settings = { ...store.settings, email: ACCOUNT, encrypted: false }
    app.mount(host)
    try {
        const loggedOut = new Promise(resolve => store.$onAction(({ name, after }) => name === 'logout' && after(resolve)))
        await nextTick()
        const logoutButton = [...host.querySelectorAll('button')].find(button => button.textContent === 'Logout')
        logoutButton.click()
        await expect.poll(() => currentDialog.value?.message).toContain('remain on this device')

        // another device turned encryption on, and this one signed in again while the dialog was open
        store.useLogin({ token: null, encrypted: true, dataKey: null, keyCache: null })
        closeDialog(true)
        await loggedOut

        expect(await db.notes.get('n1')).toMatchObject({ title: 'Kept' })
    } finally {
        app.unmount()
        host.remove()
        while(currentDialog.value) {
            closeDialog(false)
        }
    }
})
