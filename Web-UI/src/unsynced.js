// The warnings before logging out of an encrypted account and before resetting the app, both of
// which delete everything on this device. Every change that has not synced is lost: a note or
// category written or deleted here, and an attachment not uploaded. That includes one the server
// refused as invalid, which is never tried again, so the text never says it will upload.
// `counts` is store.unsyncedCounts(): { notes, categories, attachments }.

const counted = (count, one, many) => `${count} ${count === 1 ? one : many}`

// "Changes to 2 notes and 1 category haven't synced yet. 1 attachment is only on this device.",
// and whether "it" or "them" names it, or null when nothing is lost
function lostSentence({ notes, categories, attachments }) {
    const changed = []
    if(notes > 0) {
        changed.push(counted(notes, 'note', 'notes'))
    }
    if(categories > 0) {
        changed.push(counted(categories, 'category', 'categories'))
    }
    const sentences = []
    if(changed.length > 0) {
        sentences.push(`Changes to ${changed.join(' and ')} haven't synced yet.`)
    }
    if(attachments > 0) {
        sentences.push(`${counted(attachments, 'attachment', 'attachments')} ${attachments === 1 ? 'is' : 'are'} only on this device.`)
    }
    if(sentences.length === 0) {
        return null
    }
    return { text: sentences.join(' '), one: changed.length === 0 && attachments === 1 }
}

// The line under the sync status while attachments made here have not uploaded, or '' once they
// have. `counts` is { waiting, refused } from local.notUploaded(). Each refused one says why under
// its picture in the note.
export function uploadStatus({ waiting, refused }) {
    const all = waiting + refused
    if(all === 0) {
        return ''
    }
    return `${counted(all, 'attachment', 'attachments')} ${refused > 0 ? 'not uploaded' : 'waiting to upload'}`
}

// The confirm dialog for logging out of an encrypted account
export function logoutDialog(counts) {
    const lost = lostSentence(counts)
    if(!lost) {
        return { title: 'Log out?', message: 'Your notes and attachments will be deleted from this device. They stay in your account.', confirmLabel: 'Log out' }
    }
    return { title: 'Log out?', message: `${lost.text} Logging out loses ${lost.one ? 'it' : 'them'}.`, confirmLabel: 'Log out anyway', destructive: true }
}

// The confirm dialog for resetting the app
export function resetDialog(counts) {
    const lost = lostSentence(counts)
    let message = 'This will delete all local notes and settings from this device. Notes in a sync account can be restored by logging in again.'
    if(lost) {
        message += ` ${lost.text} ${lost.one ? 'It' : 'They'} will be lost.`
    }
    return { title: 'Reset application?', message, confirmLabel: 'Reset application', destructive: true }
}
