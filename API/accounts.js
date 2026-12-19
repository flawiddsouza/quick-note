import sql from './sql.js'
import { b2Settings } from './settings.js'

// The per-account attachment switch: users.attachments_limit_bytes, null while off.
const MB = 1024 ** 2
const units = { '': 1, MB, GB: 1024 ** 3, TB: 1024 ** 4 }

export function parseLimit(text) {
    const match = /^([0-9]+)\s*(MB|GB|TB)?$/i.exec(String(text).trim())
    if(!match) {
        throw new Error('The limit is a whole number of bytes, or one with MB, GB or TB')
    }
    const bytes = Number(match[1]) * units[(match[2] ?? '').toUpperCase()]
    if(bytes < MB) {
        throw new Error('The limit must be at least 1 MB')
    }
    // a larger number would lose precision as a JSON number in the 507 answer
    if(!Number.isSafeInteger(bytes)) {
        throw new Error(`The limit must be at most ${Number.MAX_SAFE_INTEGER.toLocaleString('en-US')} bytes`)
    }
    return bytes
}

export async function enableAttachments(email, bytes) {
    if(!await b2Settings()) {
        throw new Error('Set the B2 settings first: npm run --silent settings set b2.keyId|b2.applicationKey|b2.bucket|b2.endpoint <value>')
    }
    const updated = await sql`update users set attachments_limit_bytes = ${String(bytes)} where email = ${email} returning id`
    if(updated.length === 0) {
        throw new Error(`No account with the email ${email}`)
    }
}

export async function disableAttachments(email) {
    const updated = await sql`update users set attachments_limit_bytes = null where email = ${email} returning id`
    if(updated.length === 0) {
        throw new Error(`No account with the email ${email}`)
    }
}

export async function listAttachmentAccounts() {
    const rows = await sql`
        select u.email, u.attachments_limit_bytes as limit, coalesce(sum(a.size), 0) as used
        from users u left join attachments a on a.user_id = u.id
        where u.attachments_limit_bytes is not null
        group by u.id order by u.email
    `
    return rows.map(row => ({ email: row.email, limit: Number(row.limit), used: Number(row.used) }))
}
