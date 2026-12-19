// The server addresses the browser tests give the app, where nothing listens. Web-UI/.env may point
// at production, so vitest.browser.config.js sets these whatever .env or the shell says, and
// setup.js stops every test file that would see anything else.
export const UNREACHABLE = {
    QUICK_NOTE_API_URL: 'http://127.0.0.1:9',
    QUICK_NOTE_WEBSOCKET_URL: 'ws://127.0.0.1:9'
}
