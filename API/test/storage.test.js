// The B2 storage through its S3 API, against a local server standing in for B2.
import http from 'node:http'
import { describe, it, expect, afterAll, vi } from 'vitest'
import { configuredStorage } from '../storage.js'
import { setSetting } from '../settings.js'
import sql from '../sql.js'

afterAll(async() => {
    await sql.end()
})

// objects by path, a 404 for a missing one, a 403 for any key holding "refused", a 503 for one
// holding "busy", and no answer at all for one holding "hang"
function fakeB2() {
    const objects = new Map()
    const requests = []
    const server = http.createServer((req, res) => {
        if(req.url.includes('hang')) {
            return
        }
        const chunks = []
        req.on('data', chunk => chunks.push(chunk))
        req.on('end', () => {
            requests.push({ method: req.method, url: req.url, signed: String(req.headers.authorization).startsWith('AWS4-HMAC-SHA256 ') })
            if(req.url.includes('refused')) {
                res.statusCode = 403
                return res.end('<Error><Code>AccessDenied</Code></Error>')
            }
            if(req.url.includes('busy')) {
                res.statusCode = 503
                return res.end('<Error><Code>ServiceUnavailable</Code></Error>')
            }
            if(req.method === 'PUT') {
                objects.set(req.url, Buffer.concat(chunks))
                return res.end()
            }
            if(!objects.has(req.url)) {
                res.statusCode = 404
                return res.end('<Error><Code>NoSuchKey</Code></Error>')
            }
            if(req.method === 'GET') {
                return res.end(objects.get(req.url))
            }
            objects.delete(req.url)
            res.statusCode = 204
            res.end()
        })
    })
    return { server, requests }
}

describe('B2 storage', () => {
    it('reads a missing object as null, counts deleting a missing one as done, and throws on any other refusal', async() => {
        const b2 = fakeB2()
        await new Promise(resolve => b2.server.listen(0, '127.0.0.1', resolve))
        // the settings are the database's own, so put back what this test changes
        const before = await sql`select key, value from settings where key like 'b2.%'`
        try {
            await setSetting('b2.keyId', 'key')
            await setSetting('b2.applicationKey', 'secret')
            await setSetting('b2.bucket', 'bucket')
            await setSetting('b2.endpoint', `http://127.0.0.1:${b2.server.address().port}`)
            const storage = await configuredStorage()

            await storage.put('attachments/1/abc/0', Buffer.from([1, 2, 3]))
            expect(b2.requests[0]).toEqual({ method: 'PUT', url: '/bucket/attachments/1/abc/0', signed: true })
            expect(await storage.get('attachments/1/abc/0')).toEqual(Buffer.from([1, 2, 3]))
            await storage.delete('attachments/1/abc/0')
            expect(await storage.get('attachments/1/abc/0')).toBe(null)
            await storage.delete('attachments/1/abc/0')

            await expect(storage.get('refused')).rejects.toThrow('403')
            await expect(storage.put('refused', Buffer.alloc(1))).rejects.toThrow('403')
            await expect(storage.delete('refused')).rejects.toThrow('403')

            // B2 refuses a signature made for another region than the one in its address
            await setSetting('b2.endpoint', 'https://s3.us-west-004.backblazeb2.com')
            const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response())
            try {
                await (await configuredStorage()).put('attachments/1/abc/0', Buffer.alloc(1))
                expect(fetched.mock.calls[0][0].headers.get('authorization')).toContain('/us-west-004/s3/aws4_request')
                // a host with no region in it, or s3 only inside a longer name
                for (const endpoint of ['https://s3.amazonaws.com', 'https://mys3.example.com']) {
                    fetched.mockClear()
                    await setSetting('b2.endpoint', endpoint)
                    await (await configuredStorage()).put('attachments/1/abc/0', Buffer.alloc(1))
                    expect(fetched.mock.calls[0][0].headers.get('authorization')).toContain('/us-east-1/s3/aws4_request')
                }
            } finally {
                fetched.mockRestore()
            }
            await setSetting('b2.endpoint', `http://127.0.0.1:${b2.server.address().port}`)

            // a B2 that stays busy is asked again, then its own answer is the error, not a timeout
            const random = vi.spyOn(Math, 'random').mockReturnValue(0.5) // the waits between tries
            try {
                await expect((await configuredStorage({ timeout: 10000 })).put('busy', Buffer.alloc(1))).rejects.toThrow('503')
            } finally {
                random.mockRestore()
            }
            expect(b2.requests.filter(request => request.url.includes('busy')).length).toBeGreaterThan(1)

            // a B2 that never answers ends each call at the timeout, so a part request cannot hang
            const impatient = await configuredStorage({ timeout: 200 })
            const started = Date.now()
            await expect(impatient.put('hang', Buffer.alloc(1))).rejects.toThrow()
            await expect(impatient.get('hang')).rejects.toThrow()
            await expect(impatient.delete('hang')).rejects.toThrow()
            expect(Date.now() - started).toBeLessThan(5000)
        } finally {
            await sql`delete from settings where key like 'b2.%'`
            for(const row of before) {
                await sql`insert into settings(key, value) values(${row.key}, ${row.value})`
            }
            b2.server.closeAllConnections()
            await new Promise(resolve => b2.server.close(resolve))
        }
    }, 30000)
})
