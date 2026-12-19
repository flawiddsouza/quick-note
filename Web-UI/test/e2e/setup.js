// Starts the API, its database and a stand-in for B2 in Docker for the end-to-end tests and
// stops them after.
import { compose, composeOutput, apiCommand } from './compose.js'

export default async function({ provide }) {
    compose('up', '--build', '--wait', '--quiet-pull')
    const down = () => compose('down', '--volumes')
    try {
        // the stand-in in docker-compose.test.yml, which takes any key
        for(const [key, value] of [['b2.keyId', 'test'], ['b2.applicationKey', 'test'], ['b2.bucket', 'attachments'], ['b2.endpoint', 'http://b2:9000']]) {
            await apiCommand('cli/settings.js', 'set', key, value)
        }
        // the host port Docker picked, such as 127.0.0.1:54321
        const address = (await composeOutput('port', 'api', '6943')).split(/\r?\n/)[0]
        provide('apiUrl', `http://${address}`)
        provide('websocketUrl', `ws://${address}`)
    } catch(error) {
        down()
        throw error
    }

    return down
}
