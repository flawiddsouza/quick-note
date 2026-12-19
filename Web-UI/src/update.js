// Whether a newer build's service worker took over this tab since it loaded, as when another tab
// applied an update (sw.js claims every open tab). The old build's files are then gone from the
// cache and from the host, so code this tab has not loaded yet, such as the video encoder, cannot
// load until the tab reloads. AutoUpdate.vue reloads it once it is idle.
//
// A tab opened before any worker was installed is claimed once by the worker of its own build.
// That first change is no update. A tab loaded past an installed worker, as Shift+Reload does, is
// never claimed by it, so there the first change is an update.
let claimPending = false
let updated = false
const listeners = new Set()

export const updateTookOver = () => updated

export function onUpdateTookOver(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
}

// called once at start, with the browser's service worker container
export function watchForUpdates(container = globalThis.navigator?.serviceWorker) {
    if(!container) {
        return
    }
    claimPending = !container.controller
    if(claimPending) {
        container.getRegistration?.().then(registration => {
            if(registration?.active) {
                claimPending = false
            }
        }, () => {})
    }
    container.addEventListener('controllerchange', () => {
        if(claimPending) {
            claimPending = false
            return
        }
        updated = true
        listeners.forEach(listener => listener())
    })
}
