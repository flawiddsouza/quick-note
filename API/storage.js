import { AwsClient } from 'aws4fetch'
import { b2Settings } from './settings.js'

// Where attachment parts live: a B2 bucket through its S3 API. Every call has a 30-second
// timeout and moves one part held in memory. A missing object reads as null, and deleting
// one that does not exist counts as done.
function b2Storage({ keyId, applicationKey, bucket, endpoint }, timeout) {
    // B2's hosts are s3.<region>.backblazeb2.com
    const labels = new URL(endpoint).hostname.split('.')
    const region = labels.length >= 4 && labels[0] === 's3' ? labels[1] : 'us-east-1'
    // a 429 or 5xx is retried after growing waits, all within the timeout. Eight retries wait 13
    // seconds at most, so B2's own answer reaches the log when it keeps refusing, not a timeout.
    const client = new AwsClient({ accessKeyId: keyId, secretAccessKey: applicationKey, service: 's3', region, retries: 8 })
    const url = key => `${endpoint}/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`
    const call = (key, init) => client.fetch(url(key), { ...init, signal: AbortSignal.timeout(timeout) })

    return {
        async put(key, bytes) {
            const response = await call(key, { method: 'PUT', body: bytes, headers: { 'Content-Type': 'application/octet-stream' } })
            if(!response.ok) {
                throw new Error(`B2 put ${key}: ${response.status} ${await response.text()}`)
            }
        },
        async get(key) {
            const response = await call(key, { method: 'GET' })
            if(response.status === 404) {
                return null
            }
            if(!response.ok) {
                throw new Error(`B2 get ${key}: ${response.status} ${await response.text()}`)
            }
            return Buffer.from(await response.arrayBuffer())
        },
        async delete(key) {
            const response = await call(key, { method: 'DELETE' })
            if(!response.ok && response.status !== 404) {
                throw new Error(`B2 delete ${key}: ${response.status} ${await response.text()}`)
            }
        }
    }
}

// The storage the server uses, built from the settings each time so a change applies at once.
// Null while the B2 settings are not set. `timeout` is shorter only in tests.
export async function configuredStorage({ timeout = 30000 } = {}) {
    const settings = await b2Settings()
    return settings ? b2Storage(settings, timeout) : null
}
