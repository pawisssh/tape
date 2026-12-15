import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"

// The live file through its real callers: the content script's periodic save, and the
// Meeting lifecycle finalizing the meeting — against in-memory storage, IndexedDB and folder.

const TAB = 7
const START = new Date(2026, 10, 25, 14, 30).toISOString()
const NAME = "2026-11-25 14-30 Standup.md"
const block = (personName, transcriptText, minute = 31) => ({ personName, transcriptText, timestamp: new Date(2026, 10, 25, 14, minute).toISOString() })

let sync, local, downloads, idb, files, permission

function area(get) {
    return {
        get(keys, cb) {
            const out = structuredClone(Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((k) => [k, get()[k]])))
            return cb ? void queueMicrotask(() => cb(out)) : Promise.resolve(out)
        },
        set(items, cb) {
            Object.assign(get(), structuredClone(items))
            return cb ? void queueMicrotask(cb) : Promise.resolve()
        },
    }
}
globalThis.chrome = {
    runtime: {},
    storage: { sync: area(() => sync), local: area(() => local) },
    downloads: { download: async (o) => { downloads.push(decodeURIComponent(o.url)) } },
    tabs: { get: (_id, cb) => cb({}), create() {} },
}
globalThis.indexedDB = {
    open() {
        const request = {}
        queueMicrotask(() => {
            request.result = {
                close() {},
                transaction() {
                    const tx = { objectStore: () => ({ get: (k) => ({ result: idb[k] }), put: (v, k) => { idb[k] = v; return {} } }) }
                    queueMicrotask(() => tx.oncomplete?.())
                    return tx
                },
            }
            request.onsuccess()
        })
        return request
    },
}
function makeFolder(contents) {
    return {
        queryPermission: async () => permission,
        resolve: async (file) => (file.contents === contents ? [file.name] : null),
        async getFileHandle(name, options) {
            if (!(name in contents)) {
                if (!options?.create) throw Object.assign(new Error(), { name: "NotFoundError" })
                contents[name] = ""
            }
            return {
                name, contents,
                getFile: async () => ({ text: async () => contents[name] }),
                createWritable: async () => {
                    let next = ""
                    return { write: async (c) => { next += c }, close: async () => { contents[name] = next } }
                },
            }
        },
    }
}

const { saveLiveTranscript, updateTranscriptText } = await import("../extension/background-script/live-transcript.js")
const { createMeetingLifecycle } = await import("../extension/background-script/meetings.js")
const { exportFinalizedMeeting } = await import("../extension/background-script/after-finalize.js")

const endMeeting = () => createMeetingLifecycle({ afterFinalize: exportFinalizedMeeting }).meetingEnded({ via: "message" })
const texts = (content) => content.split("\n").filter((line) => line && !/\(.*\)$/.test(line))

beforeEach(() => {
    files = {}
    downloads = []
    permission = "granted"
    idb = { folder: makeFolder(files) }
    sync = { autoDownloadFileAfterMeeting: true }
    local = { meetingTabId: TAB, meetingTitle: "Standup", meetingSoftware: "Google Meet", meetingStartTimestamp: START, transcript: [], chatMessages: [] }
})

test("the file grows during the meeting and is completed, not duplicated, at the end", async () => {
    local.pendingTranscriptBlock = block("Ann", "hello every")
    assert.equal(await saveLiveTranscript(TAB), "saved")
    assert.deepEqual(texts(files[NAME]), ["hello every"])

    // Meet corrects and extends the block being spoken
    local.pendingTranscriptBlock = block("Ann", "Hello everyone, welcome")
    await saveLiveTranscript(TAB)
    assert.deepEqual(texts(files[NAME]), ["Hello everyone, welcome"])

    local.transcript = [block("Ann", "Hello everyone, welcome.")]
    local.pendingTranscriptBlock = block("Bob", "สวัสดี", 32)
    await saveLiveTranscript(TAB)
    assert.deepEqual(texts(files[NAME]), ["Hello everyone, welcome.", "สวัสดี"])

    local.transcript.push(block("Bob", "สวัสดีครับ", 32))
    local.pendingTranscriptBlock = null
    local.chatMessages = [{ personName: "Ann", timestamp: START, chatMessageText: "link" }]
    await endMeeting()
    assert.deepEqual(Object.keys(files), [NAME])
    assert.deepEqual(texts(files[NAME]), ["Hello everyone, welcome.", "สวัสดีครับ", "---------------", "CHAT MESSAGES", "---------------", "link"])
    assert.equal(downloads.length, 0)
})

test("notes the user types into the file survive", async () => {
    local.pendingTranscriptBlock = block("Ann", "one")
    await saveLiveTranscript(TAB)
    files[NAME] = `# My notes\n${files[NAME]}ask about budget\n`
    local.transcript = [block("Ann", "one two")]
    local.pendingTranscriptBlock = null
    await saveLiveTranscript(TAB)
    assert.deepEqual(texts(files[NAME]), ["# My notes", "one two", "ask about budget"])
})

test("a meeting tab closed mid-sentence keeps the block being spoken", async () => {
    local.pendingTranscriptBlock = block("Ann", "a long monologue")
    await createMeetingLifecycle({ afterFinalize: exportFinalizedMeeting }).meetingEnded({ via: "tab-closed", tabId: TAB })
    assert.equal(local.meetings[0].transcript[0].transcriptText, "a long monologue")
    assert.match(files[NAME], /a long monologue/)
})

test("a save that arrives after the meeting was finalized writes nothing", async () => {
    local.pendingTranscriptBlock = block("Ann", "done")
    await saveLiveTranscript(TAB)
    await endMeeting()
    const final = files[NAME]
    local.meetingTabId = TAB
    local.pendingTranscriptBlock = block("Ann", "stale")
    assert.equal(await saveLiveTranscript(TAB), "skipped")
    assert.equal(files[NAME], final)
})

test("a save racing the end of the meeting doesn't duplicate or drop anything", async () => {
    local.pendingTranscriptBlock = block("Ann", "last words")
    await saveLiveTranscript(TAB)
    local.transcript = [block("Ann", "last words.")]
    local.pendingTranscriptBlock = null
    await Promise.all([saveLiveTranscript(TAB), endMeeting(), saveLiveTranscript(TAB)])
    assert.deepEqual(texts(files[NAME]), ["last words."])
})

test("an existing file with the same name is left alone", async () => {
    files[NAME] = "someone else's"
    local.transcript = [block("Ann", "hi")]
    await saveLiveTranscript(TAB)
    assert.equal(files[NAME], "someone else's")
    assert.match(files["2026-11-25 14-30 Standup (2).md"], /hi/)
})

test("a file deleted, or a folder changed, mid-meeting is started over in full", async () => {
    local.transcript = [block("Ann", "one")]
    await saveLiveTranscript(TAB)
    delete files[NAME]
    local.transcript.push(block("Bob", "two"))
    await saveLiveTranscript(TAB)
    assert.deepEqual(texts(files[NAME]), ["one", "two"])

    const other = { [NAME]: "unrelated" }
    idb.folder = makeFolder(other)
    await saveLiveTranscript(TAB)
    assert.equal(other[NAME], "unrelated")
    assert.deepEqual(texts(other["2026-11-25 14-30 Standup (2).md"]), ["one", "two"])
})

test("without a writable folder it says why, and the whole transcript is saved at the end", async () => {
    local.transcript = [block("Ann", "one")]
    await saveLiveTranscript(TAB)
    permission = "prompt"
    local.transcript.push(block("Bob", "two"))
    assert.equal(await saveLiveTranscript(TAB), "unavailable")
    await endMeeting()
    assert.match(downloads[0], /one[\s\S]*two/)

    idb.folder = undefined
    local.meetingTabId = TAB
    local.meetingStartTimestamp = new Date(2026, 10, 25, 16, 0).toISOString()
    assert.equal(await saveLiveTranscript(TAB), "none")
})

test("another tab, or file saving turned off, writes nothing", async () => {
    local.transcript = [block("Ann", "one")]
    assert.equal(await saveLiveTranscript(TAB + 1), "skipped")
    sync.autoDownloadFileAfterMeeting = false
    assert.equal(await saveLiveTranscript(TAB), "skipped")
    assert.deepEqual(files, {})
})

test("text is appended after an empty line when the block being spoken can't be found in the file", () => {
    assert.equal(updateTranscriptText("edited", "gone", "new"), "edited\n\nnew")
    assert.equal(updateTranscriptText("a\n", "", "b"), "a\n\nb")
    assert.equal(updateTranscriptText("a\n\n", "", "b"), "a\n\nb")
    assert.equal(updateTranscriptText("", "", "b"), "b")
})

test("an editor that trims the file or changes its line endings doesn't duplicate anything", async () => {
    for (const saveInEditor of [(text) => text.trimEnd(), (text) => `${text.trimEnd()}\n`, (text) => text.replaceAll("\n", "\r\n")]) {
        files = {}
        idb = { folder: makeFolder(files) }
        local.transcript = [block("Ann", "what (a+b)?")]
        local.pendingTranscriptBlock = block("Bob", "one ", 32)
        await saveLiveTranscript(TAB)
        files[NAME] = saveInEditor(files[NAME])
        local.pendingTranscriptBlock = block("Bob", "one two", 32)
        await saveLiveTranscript(TAB)
        files[NAME] = saveInEditor(files[NAME])
        local.transcript.push(block("Bob", "one two", 32), block("Cat", "three", 33))
        local.pendingTranscriptBlock = null
        await saveLiveTranscript(TAB)
        assert.deepEqual(texts(files[NAME].replaceAll("\r", "")), ["what (a+b)?", "one two", "three"])
    }
})

test("a save interrupted before or after the file was written repeats and loses nothing", async () => {
    for (const isFileWritten of [true, false]) {
        files = {}
        idb = { folder: makeFolder(files) }
        local.lastFinalizedMeetingStartTimestamp = undefined
        local.meetingTabId = TAB
        local.transcript = [block("Ann", "one")]
        local.pendingTranscriptBlock = block("Bob", "tw", 32)
        await saveLiveTranscript(TAB)

        const before = files[NAME]
        let record = idb["live-file"]
        Object.defineProperty(idb, "live-file", {
            configurable: true,
            get: () => record,
            set(value) {
                if (!value.next) throw new Error("the browser stopped")
                record = value
            },
        })
        local.transcript = [block("Ann", "one"), block("Bob", "two", 32)]
        local.pendingTranscriptBlock = block("Cat", "thr", 33)
        await saveLiveTranscript(TAB)
        Object.defineProperty(idb, "live-file", { value: record, writable: true })
        if (!isFileWritten) files[NAME] = before

        local.transcript.push(block("Cat", "three", 33))
        local.pendingTranscriptBlock = null
        local.meetings = []
        await endMeeting()
        assert.deepEqual(texts(files[NAME]), ["one", "two", "three"])
    }
})
