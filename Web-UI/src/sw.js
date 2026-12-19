// The app's service worker: the precached app shell, as the generated one did, plus a relay for
// playing attachment videos. For /attachment-stream/<id> it asks the page that made the request
// for the bytes, since the page holds the key, the token and the cache. Nothing is lost when
// the browser stops an idle service worker. See docs/attachments/design.md, Playing on the web.
import { precacheAndRoute, cleanupOutdatedCaches, createHandlerBoundToURL } from 'workbox-precaching'
import { NavigationRoute, registerRoute } from 'workbox-routing'
import { clientsClaim } from 'workbox-core'

precacheAndRoute(self.__WB_MANIFEST)
cleanupOutdatedCaches()
// a navigation to a video stream, such as "open in new tab", goes to the relay below, not the app
registerRoute(new NavigationRoute(createHandlerBoundToURL('index.html'), { denylist: [/^\/attachment-stream\//] }))
clientsClaim()

// updateServiceWorker(true) in AutoUpdate.vue asks the waiting worker to take over
self.addEventListener('message', event => {
    if(event.data?.type === 'SKIP_WAITING') {
        self.skipWaiting()
    }
})

const STREAM_PATH = '/attachment-stream/'
// Chrome ends a fetch event not answered within 5 minutes and stops the worker, so the worker gives
// up before that. The page answers a range that waits longer than RANGE_TIMEOUT (4 minutes) in
// src/attachments/stream.js itself, with the reason, so this is only for a page that never answers.
const ANSWER_TIMEOUT = 4.5 * 60000

async function relay(event, id) {
    // "open in new tab" and the like come from no page that can answer
    const client = event.clientId ? await self.clients.get(event.clientId) : null
    if(!client) {
        return new Response('Open the note to play this video', { status: 404 })
    }
    const channel = new MessageChannel()
    const answer = new Promise(resolve => {
        channel.port1.onmessage = message => resolve(message.data)
        setTimeout(() => resolve({ status: 504, headers: {}, body: null }), ANSWER_TIMEOUT)
    })
    client.postMessage({ type: 'attachment-range', id, range: event.request.headers.get('range') }, [channel.port2])
    const { status, headers, body } = await answer
    return new Response(body, { status, headers })
}

self.addEventListener('fetch', event => {
    const url = new URL(event.request.url)
    if(url.origin === self.location.origin && url.pathname.startsWith(STREAM_PATH)) {
        event.respondWith(relay(event, url.pathname.slice(STREAM_PATH.length)))
    }
})
