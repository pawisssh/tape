import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import vm from "node:vm"

// The Meet content script against a fake page and clock: where one meeting ends and the next
// one starts.

const read = (file) => fs.readFileSync(new URL(`../extension/content-scripts/${file}`, import.meta.url), "utf8")
const source = ["common-utils.js", "google-meet/config.js", "google-meet/utils.js", "google-meet/index.js"].map(read).join("\n")

const START = Date.parse("2026-11-25T14:30:00Z")

function openMeet(path) {
    let now = START
    let timers = []
    let nextId = 1
    const local = {}
    const messages = []
    const chatClicks = []

    const fakeDocument = () => {
        const listeners = []
        return {
            icons: [],
            title: "Standup",
            documentElement: { append() { } },
            querySelectorAll(selector) { return selector === ".google-symbols" ? this.icons : [] },
            querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null },
            dispatchEvent() { },
            addEventListener: (_type, listener, { signal } = {}) => {
                listeners.push(listener)
                signal?.addEventListener("abort", () => listeners.splice(listeners.indexOf(listener), 1))
            },
            click: (target) => [...listeners].forEach((listener) => listener({ target })),
        }
    }
    const icon = (textContent) => {
        const self = { textContent, closest: () => ({ getAttribute: () => "true" }), click: () => chatClicks.push(now) }
        self.parentElement = { parentElement: { contains: (target) => target === self } }
        return self
    }
    const document = fakeDocument()
    const addTimer = (run, delay, every) => {
        timers.push({ id: nextId, run, at: now + delay, every })
        return nextId++
    }
    const clear = (id) => { timers = timers.filter((timer) => timer.id !== id) }
    const pictureInPicture = { window: null, enter: [], addEventListener: (_type, listener) => pictureInPicture.enter.push(listener) }

    const sandbox = {
        document, AbortController, KeyboardEvent: class { }, documentPictureInPicture: pictureInPicture,
        location: { pathname: path },
        console: { log() { }, warn() { }, error: console.error },
        requestAnimationFrame: () => 0, cancelAnimationFrame() { }, // a hidden tab
        setTimeout: (run, delay) => addTimer(run, delay), clearTimeout: clear,
        setInterval: (run, delay) => addTimer(run, delay, delay), clearInterval: clear,
        Date: class extends Date {
            constructor(...args) { super(...(args.length ? args : [now])) }
            static now() { return now }
        },
        chrome: {
            runtime: {
                onMessage: { addListener() { } },
                sendMessage(message, respond) {
                    messages.push({ ...message, live: structuredClone(local) })
                    respond?.({ success: true, message: "saved" })
                },
            },
            storage: {
                local: {
                    get: (_keys, done) => done(structuredClone(local)),
                    set: (items, done) => { Object.assign(local, structuredClone(items)); done?.() },
                },
                sync: { get: (_keys, done) => done({ operationMode: "auto" }) },
            },
        },
    }
    vm.createContext(sandbox)
    // Not under test, and they need a real page
    new vm.Script(`${source}
        var states = []
        checkExtensionStatus = async () => {}
        showNotificationGoogleMeet = () => {}
        renderFab = unmountFab = setFabJoinedState = setFabRecordingState = () => {}
        startTranscriptMonitor = (state) => { states.push(state) }
    `).runInContext(sandbox)

    const settle = () => new Promise((resolve) => setImmediate(resolve))
    return {
        sandbox, document, local, messages, chatClicks, icon, fakeDocument, pictureInPicture,
        joined: ["call_end", "closed_caption", "chat"].map(icon),
        ended: () => messages.filter(({ type }) => type === "meeting_ended").length,
        started: () => messages.filter(({ type }) => type === "new_meeting_started").length,
        say(personName, transcriptTextBuffer) {
            Object.assign(sandbox.states.at(-1).stateTranscriptBlock, { personName, transcriptTextBuffer, timestamp: new Date(now).toISOString() })
        },
        async run(seconds) {
            const until = now + seconds * 1000
            await settle()
            while (true) {
                const timer = timers.filter(({ at }) => at <= until).sort((a, b) => a.at - b.at)[0]
                if (!timer) break
                now = timer.at
                if (timer.every) timer.at += timer.every
                else clear(timer.id)
                timer.run()
                await settle()
            }
            now = until
        },
    }
}

test("a rejoined call is a meeting of its own, and so is the rest of one the user didn't leave", async () => {
    const meet = openMeet("/abc-defg-hij")
    assert.deepEqual([meet.messages[0].type, meet.messages[0].warning], ["set_capture_warning", null], "a reload clears the old warning")
    meet.document.icons = meet.joined
    await meet.run(3)
    assert.equal(meet.started(), 1)

    meet.document.click(meet.joined[0])
    meet.document.click(meet.joined[0])
    meet.document.icons = []
    await meet.run(30)
    assert.deepEqual([meet.ended(), meet.started()], [1, 1], "a second click on the same button ends nothing")

    meet.document.icons = meet.joined
    await meet.run(3)
    assert.deepEqual([meet.ended(), meet.started()], [1, 2])

    meet.document.click(meet.joined[0])
    await meet.run(5)
    assert.equal(meet.started(), 2, "the host may still be in the end-call menu")
    await meet.run(10)
    assert.deepEqual([meet.ended(), meet.started()], [2, 3])
})

test("another call opened after the host ended this one isn't added to it", async () => {
    const meet = openMeet("/abc-defg-hij")
    meet.document.icons = meet.joined
    await meet.run(3)
    meet.say("Ann", "first call")

    meet.document.icons = []
    meet.sandbox.location.pathname = "/"
    await meet.run(20)
    assert.equal(meet.ended(), 0, "the user may still come back to it")

    meet.sandbox.location.pathname = "/xyz-abcd-efg"
    meet.document.icons = meet.joined
    await meet.run(5)
    assert.deepEqual([meet.ended(), meet.started()], [1, 2])
    const { live } = meet.messages.find(({ type }) => type === "meeting_ended")
    assert.deepEqual(live.transcript.map((block) => block.transcriptText), ["first call"])
    assert.deepEqual(meet.local.transcript, [])
    assert.ok(Date.parse(meet.local.meetingStartTimestamp) > Date.parse(live.meetingStartTimestamp))
})

test("coming back to the same call continues its meeting", async () => {
    const meet = openMeet("/abc-defg-hij")
    meet.document.icons = meet.joined
    await meet.run(3)
    meet.document.icons = []
    await meet.run(20)
    meet.document.icons = meet.joined
    await meet.run(10)
    assert.deepEqual([meet.ended(), meet.started()], [0, 1])
})

test("leaving from the lobby leaves nothing behind that clicks Meet's chat button in the next call", async () => {
    const meet = openMeet("/abc-defg-hij")
    meet.document.icons = [meet.joined[0]]
    await meet.run(5)
    meet.document.click(meet.joined[0])
    meet.document.icons = []
    await meet.run(5)
    meet.document.icons = meet.joined
    await meet.run(5)
    assert.equal(meet.started(), 2)
    assert.equal(meet.chatClicks.length, 1)
})

test("the end-call button also counts in Meet's picture-in-picture window", async () => {
    const meet = openMeet("/abc-defg-hij")
    meet.document.icons = meet.joined
    await meet.run(3)
    const popOut = meet.fakeDocument()
    popOut.icons = [meet.icon("call_end")]
    meet.pictureInPicture.window = { document: popOut }
    meet.pictureInPicture.enter.forEach((listener) => listener({ window: { document: popOut } }))
    popOut.click(popOut.icons[0])
    assert.equal(meet.ended(), 1)
})

test("a tab whose meeting is no longer the live one doesn't store what's said there", async () => {
    const meet = openMeet("/abc-defg-hij")
    meet.document.icons = meet.joined
    await meet.run(3)
    meet.say("Ann", "mine")
    await meet.run(5)
    assert.equal(meet.local.pendingTranscriptBlock.transcriptText, "mine")

    meet.local.meetingStartTimestamp = "2026-11-25T15:00:00.000Z"
    meet.local.pendingTranscriptBlock = null
    meet.say("Ann", "still mine")
    await meet.run(10)
    assert.equal(meet.local.pendingTranscriptBlock, null)
})
