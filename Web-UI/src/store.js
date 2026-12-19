import { defineStore } from 'pinia'
import { getItem, setItem, deleteItem } from './db'
import { nanoid } from 'nanoid'
import * as sync from './sync'
import * as account from './account'
import { showMessage } from './dialogs'
import * as attachmentsRemote from './attachments/remote'
import * as attachmentsLocal from './attachments/local'
import { attach as attachFile, cancel as cancelAttach, cancelAll as cancelAttaching } from './attachments/attach'
import { withoutKeys } from './attachments/format'

const apiUrl = import.meta.env.QUICK_NOTE_API_URL
const websocketUrl = import.meta.env.QUICK_NOTE_WEBSOCKET_URL

let loginRetry = null
let loginRetryDelay = 5000
let loginInFlight = null

// password is kept for an account without encryption; an encrypted account keeps keyCache
// instead, the stretched password and its salt, and the password itself is never stored
const defaultSettings = () => ({
    privacyModeEnabled: false,
    privacyModePercent: 50,
    email: '',
    password: '',
    encrypted: false,
    // whether the server's operator switched attachments on for the account, read again at every pull
    attachmentsEnabled: false,
    keyCache: null
})

export const useStore = defineStore('store', {
    state: () => {
        return {
            categories: [],
            currentCategoryId: null,
            search: '',
            notes: [],
            note: null,
            // true while Back saves the open note, whose text has already been read
            noteClosing: false,
            noteCopy: { title: '', content: '' },
            drawerOpen: false,
            currentView: 'Home',
            settings: defaultSettings(),
            skipSettingsUpdate: true,
            token: null,
            dataKey: null,
            connectionStatus: 'Connecting',
            contentsVersion: 0
        }
    },
    getters: {
        filteredNotes() {
            const searchString = this.search.toLowerCase()

            let notes = this.notes.filter(note => note.categoryId === this.currentCategoryId)

            if(searchString !== '') {
                // the note texts are read from the database on the first search, see loadContents
                this.contentsVersion
                notes = notes.filter(note => {
                    // a search never matches the key inside a reference line
                    return withoutKeys(note.title).toLowerCase().includes(searchString) || withoutKeys(sync.contentOf(note.id) ?? note.snippet).toLowerCase().includes(searchString)
                })
            }

            return notes.sort((a, b) => b.modified.localeCompare(a.modified))
        },
        // attaching exists only while the account is encrypted and has attachments switched on
        canAttach() {
            return this.settings.encrypted && this.settings.attachmentsEnabled && this.settings.email !== ''
        }
    },
    actions: {
        // called by sync whenever the rows change, locally or from another device or tab
        applyRows({ categories, notes }) {
            this.categories = [{ id: null, name: 'Main' }, ...categories]
            this.notes = notes
            this.contentsVersion++
        },
        // should be run only once when the app is first loaded
        async loadDB() {
            this.settings = { ...defaultSettings(), ...(await getItem('settings') ?? {}) }
            account.configure(apiUrl)
            if(this.settings.email !== '') {
                // attachments say "Loading" until the sign in below ends, not "Log in to load"
                attachmentsRemote.setSession(null, { why: 'signingIn' })
            }
            // A connection that comes back after a sign in could not reach the server signs in at
            // once, so attachments stop saying "Connect to load" without waiting for the retry.
            globalThis.window?.addEventListener('online', () => {
                if(this.settings.email !== '' && attachmentsRemote.whyNoSession() === 'offline') {
                    loginRetryDelay = 5000
                    this.login()
                }
            })

            try {
                await sync.start({
                    onChange: rows => this.applyRows(rows),
                    onConnection: connected => { this.connectionStatus = connected ? 'Connected' : 'Disconnected' },
                    onLocked: () => this.login(),
                    onAccount: ({ encrypted, attachmentsEnabled }) => {
                        if(this.settings.encrypted !== encrypted || this.settings.attachmentsEnabled !== attachmentsEnabled) {
                            this.settings.encrypted = encrypted
                            this.settings.attachmentsEnabled = attachmentsEnabled
                            this.saveSettings()
                            this.updateAttachmentSession()
                        }
                    },
                    onSynced: () => attachmentsRemote.synced(),
                    // another tab logged out of an encrypted account and cleared this device
                    onLoggedOutElsewhere: () => {
                        this.token = null
                        this.dataKey = null
                        location.reload()
                    },
                    onSyncFailed: error => {
                        this.connectionStatus = 'Sync failed'
                        if(error.status === 401) {
                            this.login()
                        }
                    }
                })
            } catch(e) {
                console.error('Could not open notes', e)
                showMessage({ title: 'Could not open notes', message: 'Please reload the app and try again.' })
                return
            }

            await attachmentsLocal.tidy().catch(error => console.error('Could not tidy attachments', error))

            // to avoid unncessary db write when settings are loaded from the db for the first time
            this.skipSettingsUpdate = false

            if(this.settings.email !== '') {
                await this.login()
            }
        },
        // Logs in with what settings hold and starts syncing; also how a device gets the data
        // key once the account was encrypted from another device, and how a token past its
        // 30 days is replaced. A server that cannot be reached is tried again, slower each time.
        login() {
            if(this.settings.email === '') {
                return Promise.resolve()
            }
            // one login at a time, whoever asks; a failure is handled inside, never thrown
            loginInFlight ??= this.tryLogin().finally(() => { loginInFlight = null })
            return loginInFlight
        },
        async tryLogin() {
            this.connectionStatus = 'Connecting'
            clearTimeout(loginRetry)
            const { email } = this.settings
            // Logging out or switching accounts while the server answers makes the answer stale. Used, it
            // would sign the device back in and pull the notes just deleted from it.
            const stale = () => this.settings.email !== email
            let result

            try {
                result = await account.login({ email: this.settings.email, password: this.settings.password, keyCache: this.settings.keyCache })
            } catch(e) {
                if(stale()) {
                    return
                }
                if(e.status === 400) {
                    // the password or the account changed elsewhere
                    // the automatic sign-out keeps the device's notes, so nothing unsynced is lost
                    await this.logout({ clear: false })
                    showMessage({ title: 'Login failed', message: `${e.message}. Please log in again.` })
                } else {
                    this.connectionStatus = 'Disconnected'
                    // attachments say "Connect to load" until a sign in reaches the server
                    attachmentsRemote.setSession(null, { why: 'offline' })
                    loginRetry = setTimeout(() => this.login(), loginRetryDelay)
                    loginRetryDelay = Math.min(loginRetryDelay * 2, 60000)
                }
                return
            }

            if(stale()) {
                return
            }
            loginRetryDelay = 5000
            this.useLogin(result)
        },
        useLogin({ token, encrypted, attachmentsEnabled = this.settings.attachmentsEnabled, dataKey, keyCache }) {
            this.settings.encrypted = encrypted
            this.settings.attachmentsEnabled = attachmentsEnabled
            this.settings.keyCache = keyCache
            if(encrypted) {
                this.settings.password = ''
            }
            this.dataKey = dataKey
            this.token = token
            // the token may be the same, as after turning encryption on, so the watch on it does not run
            this.updateAttachmentSession()
        },
        // called whenever store.token changes, watch handler in App.vue
        async connect() {
            await sync.attach(this.settings.email)
            sync.setSession({ apiUrl, token: this.token, dataKey: this.dataKey, account: this.settings.email })
            sync.connect(`${websocketUrl}?token=${this.token}`)
        },
        updateAttachmentSession() {
            attachmentsRemote.setSession(this.token ? {
                apiUrl,
                token: this.token,
                account: this.settings.email,
                encrypted: this.settings.encrypted,
                enabled: this.settings.attachmentsEnabled
            } : null, {
                // the server refused the token: attachments wait for the sign in this starts
                unauthorized: () => {
                    attachmentsRemote.setSession(null, { why: 'signingIn' })
                    this.login()
                }
            })
        },
        // the reference line for a picked, pasted or dropped file. Its parts are made in the background
        async attachFile(file) {
            return attachFile(file, this.settings.email)
        },
        // a line that could not go into its note
        async cancelAttach(line) {
            await cancelAttach(line)
        },
        // what has not reached the account, for the logout and reset warnings
        async unsyncedCounts() {
            return { ...await sync.unsyncedRows(), attachments: await attachmentsLocal.unsyncedCount() }
        },
        async signIn(email, password) {
            const result = await account.login({ email, password })
            this.settings.email = email
            this.settings.password = password
            this.useLogin(result)
        },
        // returns the recovery phrase, to be shown once
        async register(email, password) {
            const result = await account.register({ email, password })
            this.settings.email = email
            this.useLogin(result)
            return result.phrase
        },
        // turns an account without encryption on to it; returns the recovery phrase
        async encryptAccount() {
            const { password, encryption, dataKey, keyCache, phrase } = await account.encryptionFor(this.settings.password)
            await sync.encryptAccount({ password, encryption, dataKey })
            this.useLogin({ token: this.token, encrypted: true, dataKey, keyCache })
            return phrase
        },
        async changePassword(currentPassword, newPassword) {
            const { keyCache } = await account.changePassword({
                token: this.token,
                encrypted: this.settings.encrypted,
                keyCache: this.settings.keyCache,
                dataKey: this.dataKey,
                currentPassword,
                newPassword
            })
            this.settings.keyCache = keyCache
            if(!this.settings.encrypted) {
                this.settings.password = newPassword
            }
        },
        async resetPassword(email, phrase, newPassword) {
            await account.resetPassword({ email, phrase, newPassword })
            await this.signIn(email, newPassword)
        },
        async newRecoveryPhrase() {
            return account.newRecoveryPhrase({ token: this.token, dataKey: this.dataKey })
        },
        async openNote(note) {
            this.note = { ...note, content: await sync.getContent(note.id) }
        },
        async loadContents() {
            await sync.loadContents()
            this.contentsVersion++
        },
        async addCategory(name, fieldOverrides={}) {
            sync.saveCategory({
                id: 'id' in fieldOverrides ? fieldOverrides.id : nanoid(),
                name,
                created: 'created' in fieldOverrides ? fieldOverrides.created : new Date().toISOString(),
                modified: 'modified' in fieldOverrides ? fieldOverrides.modified : new Date().toISOString()
            })
        },
        async updateCategory(existingCategory, name) {
            if(existingCategory.name === name) {
                return
            }

            sync.saveCategory({ ...existingCategory, name, modified: new Date().toISOString() })
        },
        async deleteCategory(id) {
            // switch current category to Main if the category being deleted is the active one
            if(this.currentCategoryId === id) {
                this.currentCategoryId = null
            }

            sync.deleteCategory(id)
        },
        async addNote(title, content, fieldOverrides={}) {
            if(title === '' && content === '') {
                return
            }

            // awaited, so leaving the note never lets an update reload cut off its save
            await sync.saveNote({
                id: 'id' in fieldOverrides ? fieldOverrides.id : nanoid(),
                categoryId: 'categoryId' in fieldOverrides ? fieldOverrides.categoryId : this.currentCategoryId,
                title,
                content,
                created: 'created' in fieldOverrides ? fieldOverrides.created : new Date().toISOString(),
                modified: 'modified' in fieldOverrides ? fieldOverrides.modified : new Date().toISOString()
            })
        },
        async updateNote(originalNote, title, content) {
            if(title === '' && content === '') {
                await this.deleteNote(originalNote.id)
                return
            }

            if(originalNote.title === title && originalNote.content === content) {
                return
            }

            await sync.saveNote({ ...originalNote, title, content, modified: new Date().toISOString() })
        },
        async deleteNote(id) {
            await sync.deleteNote(id)
        },
        // whether `note` still takes changes, such as the line of a file read while it was open
        isOpen(note) {
            return this.note === note && !this.noteClosing
        },
        async goBack() {
            // a second Back during the save would save a new note twice
            if(this.noteClosing) {
                return
            }
            this.noteClosing = true
            try {
                if(this.note.id) {
                    await this.updateNote(this.note, this.noteCopy.title, this.noteCopy.content)
                } else {
                    await this.addNote(this.noteCopy.title, this.noteCopy.content)
                }
                this.note = null
            } finally {
                this.noteClosing = false
            }
        },
        // the browser's Back, and the Go Back buttons, which call history.back()
        async back() {
            if(this.currentView === 'Note') {
                await this.goBack()
                window.history.replaceState({}, '', '/')
                this.currentView = 'Home'
            }

            if(this.currentView === 'Settings') {
                window.history.replaceState({}, '', '/')
                this.currentView = 'Home'
            }
        },
        async saveSettings() {
            await setItem('settings', JSON.parse(JSON.stringify(this.settings)))
        },
        // Logging out of an encrypted account deletes the device's notes and attachments, since they
        // are stored decrypted here. Without encryption the notes stay, as before.
        async logout({ clear = this.settings.encrypted } = {}) {
            clearTimeout(loginRetry)
            // attachments being made stop first, since waiting for them can take a moment, and the
            // device data must go right after the sign-in does
            if(clear) {
                await cancelAttaching()
            }
            sync.disconnect()
            sync.setSession(null)
            attachmentsRemote.setSession(null)
            this.settings.attachmentsEnabled = false
            this.settings.email = ''
            this.settings.password = ''
            this.settings.encrypted = false
            this.settings.keyCache = null
            this.token = null
            this.dataKey = null
            // saved before other tabs hear of the logout, so none reads the old sign-in on reload
            await this.saveSettings()
            if(clear) {
                await sync.clearForLogout()
            }
        },
        async resetApplication() {
            clearTimeout(loginRetry)
            this.settings.email = '' // a login still being answered is then stale, see tryLogin
            this.token = null
            this.dataKey = null
            attachmentsRemote.setSession(null)
            await cancelAttaching()
            await deleteItem('settings')
            // every other tab stops and reloads too, so none pulls the notes back
            await sync.clearForLogout()
            this.settings = defaultSettings()
        }
    }
})
