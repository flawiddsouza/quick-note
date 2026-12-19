import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import { playwright } from '@vitest/browser-playwright'
import { createServer } from 'node:net'
import { UNREACHABLE } from './test/browser/unreachable.js'

// Vitest reads port 0 as its fixed default, which may belong to another app, so the system picks
// one here and the server then refuses to move off it
const freePort = () => new Promise((resolve, reject) => {
    const probe = createServer()
    probe.on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address()
        probe.close(() => resolve(port))
    })
})

// Chrome on an Android phone, as CodeMirror tells it apart: by this name alone. There it takes text
// through an EditContext and treats a deletion that arrives as a text change as a key press.
const ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36'
const ANDROID_TESTS = 'test/browser/android/**/*.test.js'

// Tests that need a real browser: the editor with real key presses and a phone keyboard's
// composing, and attaching through the browser's own image and video codecs. They run in the
// installed Google Chrome, headless, since Playwright's own Chromium has no H.264 or AAC. The tests
// under test/browser/android run in the same Chrome named as Chrome on Android.
export default defineConfig({
    plugins: [vue()],
    // The app's server addresses are never read from .env, which may point at production. They are
    // set to addresses where nothing listens, and test/browser/setup.js checks that.
    define: Object.fromEntries(Object.entries(UNREACHABLE).map(([name, value]) => [`import.meta.env.${name}`, JSON.stringify(value)])),
    // found up front, since Vite reloads a running test when it finds one late
    optimizeDeps: {
        include: ['vue', 'pinia', 'dexie', 'dayjs', 'mediabunny', 'nanoid','node-diff3', '@codemirror/state', '@codemirror/view', '@codemirror/commands', '@scure/bip39', '@scure/bip39/wordlists/english.js']
    },
    test: {
        include: ['test/browser/**/*.test.js'],
        setupFiles: ['./test/browser/setup.js'],
        testTimeout: 60000,
        // the server the browser loads the tests from
        api: { host: '127.0.0.1', port: await freePort(), strictPort: true },
        browser: {
            enabled: true,
            headless: true,
            // a screenshot of a failure would be written into the repo
            screenshotFailures: false,
            provider: playwright({ launchOptions: { channel: 'chrome' } }),
            instances: [
                { browser: 'chromium', exclude: [ANDROID_TESTS] },
                {
                    browser: 'chromium',
                    name: 'android',
                    include: [ANDROID_TESTS],
                    provider: playwright({ launchOptions: { channel: 'chrome' }, contextOptions: { userAgent: ANDROID_CHROME } })
                }
            ]
        }
    }
})
