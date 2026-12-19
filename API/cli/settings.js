// Operator settings, kept in the database (see settings.js and docs/attachments/format.md).
//
//   npm run --silent settings list
//   npm run --silent settings get <key>
//   npm run --silent settings set <key> <value>
//   npm run --silent settings unset <key>
import 'dotenv/config'
import sql from '../sql.js'
import { settingKeys, getSettings, setSetting, unsetSetting, shownValue } from '../settings.js'

const [command, key, value] = process.argv.slice(2)
let failed = false

try {
    if(command === 'list') {
        const settings = await getSettings()
        for(const name of settingKeys) {
            console.log(`${name} = ${shownValue(name, settings[name]) ?? '(not set)'}`)
        }
    } else if(command === 'get' && key) {
        // a mistyped key would otherwise read as not set
        if(!settingKeys.includes(key)) {
            throw new Error(`Unknown setting. Settings: ${settingKeys.join(', ')}`)
        }
        const settings = await getSettings()
        console.log(shownValue(key, settings[key]) ?? '(not set)')
    } else if(command === 'set' && key && value !== undefined) {
        await setSetting(key, value)
        console.log(`${key} set`)
    } else if(command === 'unset' && key) {
        await unsetSetting(key)
        console.log(`${key} unset`)
    } else {
        console.error('Usage: npm run --silent settings list | get <key> | set <key> <value> | unset <key>')
        failed = true
    }
} catch(error) {
    console.error(error.message)
    failed = true
}

await sql.end()
process.exit(failed ? 1 : 0)
