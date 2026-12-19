// Switches attachments on or off for an account (see docs/attachments/format.md).
//
//   npm run attachments enable <email> <limit>    limit in bytes, or with MB, GB or TB (powers of 1024)
//   npm run attachments disable <email>
//   npm run attachments list
import 'dotenv/config'
import sql from '../sql.js'
import { enableAttachments, disableAttachments, listAttachmentAccounts, parseLimit } from '../accounts.js'

// the limit may be written with a space, such as 5 GB
const [command, email, ...limitWords] = process.argv.slice(2)
const limit = limitWords.join(' ')
let failed = false
const formatBytes = bytes => `${bytes.toLocaleString('en-US')} bytes (${(bytes / 1024 ** 3).toFixed(2)} GB)`

try {
    if(command === 'enable' && email && limit) {
        const bytes = parseLimit(limit)
        await enableAttachments(email, bytes)
        console.log(`Attachments on for ${email}, limit ${formatBytes(bytes)}`)
    } else if(command === 'disable' && email) {
        await disableAttachments(email)
        console.log(`Attachments off for ${email}. Existing attachments stay viewable.`)
    } else if(command === 'list') {
        const accounts = await listAttachmentAccounts()
        if(accounts.length === 0) {
            console.log('No account has attachments on')
        }
        for(const account of accounts) {
            console.log(`${account.email}: uses ${formatBytes(account.used)} of ${formatBytes(account.limit)}`)
        }
    } else {
        console.error('Usage: npm run attachments enable <email> <limit> | disable <email> | list')
        failed = true
    }
} catch(error) {
    console.error(error.message)
    failed = true
}

await sql.end()
process.exit(failed ? 1 : 0)
