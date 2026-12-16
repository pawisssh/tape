import { test } from "node:test"
import assert from "node:assert/strict"

// The toolbar badge through the service worker's own listeners.

const listeners = {}
let badge = ""
const session = {}
const event = (name) => ({ addListener: (listener) => (listeners[name] ||= []).push(listener) })
// Anything the service worker touches that isn't part of these tests
const anything = new Proxy(function () { }, { get: (_, key) => (key === "then" ? undefined : anything), apply: () => anything })
globalThis.chrome = new Proxy({
    runtime: new Proxy({ onMessage: event("message"), lastError: undefined }, { get: (target, key) => (key in target ? target[key] : anything) }),
    tabs: { onRemoved: event("removed"), onUpdated: event("updated") },
    action: { setBadgeText: ({ text }) => { badge = text }, setBadgeBackgroundColor() { }, setTitle() { } },
    storage: {
        session: { get: async () => ({ ...session }), set: async (items) => void Object.assign(session, items) },
        local: { get: (_keys, done) => done({}), set: (_items, done) => done() },
        sync: anything,
        onChanged: anything,
    },
    notifications: undefined,
}, { get: (target, key) => (key in target ? target[key] : anything) })

await import("../extension/background-script/index.js")

const emit = async (name, ...args) => {
    listeners[name].forEach((listener) => listener(...args))
    await new Promise((resolve) => setImmediate(resolve))
}
const warn = (warning, id) => emit("message", { type: "set_capture_warning", warning }, { tab: { id } }, () => { })

test("a warning's badge goes away when its tab leaves the call's page, loads Tape anew or closes", async () => {
    for (const leave of [
        () => emit("updated", 1, { status: "loading" }, {}),
        () => emit("updated", 1, { status: "loading" }, { url: "https://meet.google.com/landing" }),
        () => warn(null, 1),
        () => emit("removed", 1),
    ]) {
        await warn("captions are off", 1)
        assert.equal(badge, "!")
        await leave()
        assert.equal(badge, "")
    }
})

test("a URL change within the call, or another tab, leaves the badge alone", async () => {
    await warn("captions are off", 1)
    await emit("updated", 1, { status: "loading" }, { url: "https://meet.google.com/abc-defg-hij?authuser=1" })
    await emit("updated", 2, { status: "loading" }, {})
    await emit("removed", 2)
    await warn(null, 2)
    assert.equal(badge, "!")
    await warn(null, 1)
    assert.equal(badge, "")
})
