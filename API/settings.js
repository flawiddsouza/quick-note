import sql from './sql.js'

// Operator settings, kept in the database and changed with npm run settings. Read when used,
// so a change takes effect without a restart. See docs/attachments/format.md, Settings.
export const settingKeys = ['b2.keyId', 'b2.applicationKey', 'b2.bucket', 'b2.endpoint', 'attachments.retentionDays']
const b2Keys = settingKeys.filter(key => key.startsWith('b2.'))
const secretKeys = ['b2.applicationKey']
const defaults = { 'attachments.retentionDays': '90' }

export async function getSettings() {
    const rows = await sql`select key, value from settings`
    return { ...defaults, ...Object.fromEntries(rows.map(row => [row.key, row.value])) }
}

export async function b2Settings() {
    const settings = await getSettings()
    if(b2Keys.some(key => !settings[key])) {
        return null
    }
    return {
        keyId: settings['b2.keyId'],
        applicationKey: settings['b2.applicationKey'],
        bucket: settings['b2.bucket'],
        endpoint: settings['b2.endpoint']
    }
}

export async function retentionDays() {
    return Number((await getSettings())['attachments.retentionDays'])
}

// what `settings get` may show: a secret only as set or not
export const shownValue = (key, value) => secretKeys.includes(key) && value !== undefined ? '(set)' : value

function checkSetting(key, value) {
    if(!settingKeys.includes(key)) {
        throw new Error(`Unknown setting. Settings: ${settingKeys.join(', ')}`)
    }
    if(String(value).trim() === '') {
        throw new Error(`${key} cannot be empty. Use unset to remove it.`)
    }
    // at most a million days, since cleanup subtracts it from now() and Postgres timestamps end
    // about 2.4 million days back
    if(key === 'attachments.retentionDays' && (!/^[0-9]+$/.test(value) || Number(value) < 7 || Number(value) > 1000000)) {
        throw new Error('attachments.retentionDays must be a whole number from 7 to 1000000')
    }
    // storage.js reads it with new URL, so one it refuses, such as port 99999, would fail every
    // upload. It also puts the bucket and key right after it, so a query, a fragment or user info,
    // even an empty one, or a backslash, which URLs read as a slash, would ask the wrong address.
    if(key === 'b2.endpoint' && (!/^https?:\/\/[^/?#@\\]+$/.test(value) || !URL.canParse(value))) {
        throw new Error('b2.endpoint must look like https://s3.us-west-004.backblazeb2.com')
    }
}

export async function setSetting(key, value) {
    checkSetting(key, value)
    await sql`insert into settings(key, value) values(${key}, ${value}) on conflict(key) do update set value = excluded.value`
}

export async function unsetSetting(key) {
    if(!settingKeys.includes(key)) {
        throw new Error(`Unknown setting. Settings: ${settingKeys.join(', ')}`)
    }
    if(b2Keys.includes(key)) {
        const [{ count }] = await sql`select count(*) from users where attachments_limit_bytes is not null`
        if(Number(count) > 0) {
            throw new Error(`${key} cannot be unset while ${count} accounts have attachments on`)
        }
    }
    await sql`delete from settings where key = ${key}`
}
