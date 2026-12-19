// The app's attachment upload and download against the real API in Docker (see setup.js): the
// same scenarios as against the in-memory server. Attachments are switched on with the API's own
// command, as an operator does.
import { inject } from 'vitest'
import { attachmentScenarios } from '../attachment-scenarios'
import { apiCommand } from './compose'

attachmentScenarios({
    apiUrl: inject('apiUrl'),
    enableAttachments: (email, limit) => apiCommand('cli/attachments.js', 'enable', email, String(limit)),
    disableAttachments: email => apiCommand('cli/attachments.js', 'disable', email)
})
