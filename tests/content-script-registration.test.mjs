import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerContentScript, ensureMeetContentScript } from '../extension/background-script/platforms.js'
import { PLATFORM_CONFIGS } from '../extension/background-script/config.js'

test('an existing registration receives the new live-panel script after extension update', async () => {
    const config = PLATFORM_CONFIGS.google_meet
    let updated
    globalThis.chrome = {
        permissions: { contains: async () => true },
        scripting: {
            getRegisteredContentScripts: async () => [{ id: config.id, js: ['content-scripts/common-utils.js'] }],
            updateContentScripts: async scripts => { updated = scripts[0] },
            registerContentScripts: async () => { throw Error('should update the existing registration') },
        },
    }
    try {
        assert.equal(await registerContentScript('google_meet', false), 'Content script updated')
        assert.deepEqual(updated.js, config.js)
        assert.ok(updated.js.includes('content-scripts/live-panel.js'))
    } finally {
        delete globalThis.chrome
    }
})

test('a Meet call opened without a page load gets the content scripts once', async () => {
    const config = PLATFORM_CONFIGS.google_meet
    const injected = []
    let registered = [{ id: config.id }]
    globalThis.chrome = {
        scripting: {
            getRegisteredContentScripts: async () => registered,
            executeScript: async ({ func, files }) => files ? void injected.push(files) : [{ result: func() }],
        },
    }
    try {
        await ensureMeetContentScript(1, 'https://meet.google.com/landing')
        registered = []
        await ensureMeetContentScript(1, 'https://meet.google.com/abc-defg-hij')
        assert.deepEqual(injected, [], 'not on the home page, nor with Google Meet turned off')

        registered = [{ id: config.id }]
        await Promise.all([1, 2].map(() => ensureMeetContentScript(1, 'https://meet.google.com/abc-defg-hij?authuser=0')))
        assert.deepEqual(injected, [config.js])
    } finally {
        delete globalThis.chrome
        delete globalThis.isTapeInjecting
    }
})

test("a failed injection into a Meet call is tried again on the next URL change", async () => {
    const config = PLATFORM_CONFIGS.google_meet
    let attempts = 0
    globalThis.chrome = {
        scripting: {
            getRegisteredContentScripts: async () => [{ id: config.id }],
            executeScript: async ({ func, files }) => {
                if (func) return [{ result: func() }]
                if (++attempts === 1) throw new Error("navigating")
            },
        },
    }
    try {
        await assert.rejects(ensureMeetContentScript(1, 'https://meet.google.com/abc-defg-hij'))
        await ensureMeetContentScript(1, 'https://meet.google.com/abc-defg-hij')
        assert.equal(attempts, 2)
    } finally {
        delete globalThis.chrome
        delete globalThis.isTapeInjecting
    }
})
