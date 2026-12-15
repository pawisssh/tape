import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import vm from "node:vm"

const source = fs.readFileSync(new URL("../extension/content-scripts/google-meet/utils.js", import.meta.url), "utf8")

function loadMeetUtils() {
    const sandbox = { console }
    vm.createContext(sandbox)
    new vm.Script(source, { filename: "google-meet/utils.js" }).runInContext(sandbox)
    return sandbox
}

const { isCapturingGoogleMeet } = loadMeetUtils()

test("captions turned on after joining count as capturing once the observer attaches", () => {
    assert.equal(isCapturingGoogleMeet({ captionsToggle: "off", isObserverAttached: true, hasCaptionArrived: false }), false)
    assert.equal(isCapturingGoogleMeet({ captionsToggle: "on", isObserverAttached: false, hasCaptionArrived: false }), false)
    assert.equal(isCapturingGoogleMeet({ captionsToggle: "on", isObserverAttached: true, hasCaptionArrived: false }), true)
})

// The captions region can exist while CC is off, so an attached observer alone must not
// show the FAB as recording.
test("captions turned off mid-meeting stop capture even with captions captured earlier", () => {
    assert.equal(isCapturingGoogleMeet({ captionsToggle: "off", isObserverAttached: true, hasCaptionArrived: true }), false)
})

test("with the CC toggle out of sight, an arrived caption stands in for captions on", () => {
    assert.equal(isCapturingGoogleMeet({ captionsToggle: "unknown", isObserverAttached: true, hasCaptionArrived: false }), false)
    assert.equal(isCapturingGoogleMeet({ captionsToggle: "unknown", isObserverAttached: true, hasCaptionArrived: true }), true)
})

const { classifyCaptionsToggleGoogleMeet } = (() => {
    const sandbox = { console }
    vm.createContext(sandbox)
    const config = fs.readFileSync(new URL("../extension/content-scripts/google-meet/config.js", import.meta.url), "utf8")
    new vm.Script(`${config}\n${source}`, { filename: "google-meet/config+utils.js" }).runInContext(sandbox)
    return sandbox
})()

test("the newer translate_cc toggle is read from aria-pressed only", () => {
    assert.equal(classifyCaptionsToggleGoogleMeet("translate_cc", "true"), "on")
    assert.equal(classifyCaptionsToggleGoogleMeet("translate_cc", "false"), "off")
    // Same icon on and off: without aria-pressed, never guess (the "c" shortcut toggles).
    assert.equal(classifyCaptionsToggleGoogleMeet("translate_cc", null), "unknown")
})

test("the older CC toggle falls back to its icon when aria-pressed is missing", () => {
    assert.equal(classifyCaptionsToggleGoogleMeet("closed_caption_off", null), "off")
    assert.equal(classifyCaptionsToggleGoogleMeet("closed_caption", null), "on")
    assert.equal(classifyCaptionsToggleGoogleMeet("closed_caption_off", "true"), "on")
})

test("icons that aren't a captions toggle read as unknown", () => {
    assert.equal(classifyCaptionsToggleGoogleMeet("call_end", "true"), "unknown")
    assert.equal(classifyCaptionsToggleGoogleMeet(null, null), "unknown")
})

const { createCaptionsWatchGoogleMeet, stepCaptionsWatchGoogleMeet } = loadMeetUtils()

// Runs the watch once a second. `read(second, presses)` returns what the page shows then.
function runWatch(seconds, read, watch = createCaptionsWatchGoogleMeet(true)) {
    const pressedAt = []
    const warnings = []
    for (let second = 0; second <= seconds; second++) {
        const { press, warning } = stepCaptionsWatchGoogleMeet(watch, {
            now: 1_000_000 + second * 1000,
            captionsToggle: "off", isCallVisible: true, isInCall: true, hasRegion: false, hasCaptionArrived: false,
            ...read(second, pressedAt.length),
        })
        if (press) pressedAt.push(second)
        if (warning !== (warnings.at(-1)?.warning ?? null)) warnings.push({ second, warning })
    }
    return { pressedAt, warnings }
}

test("C is pressed until captions come on, long past the old 10 tries", () => {
    const { pressedAt } = runWatch(120, (_, presses) => ({ captionsToggle: presses < 30 ? "off" : "on" }))
    assert.equal(pressedAt.length, 30)
    assert.ok(pressedAt.every((second, i) => i === 0 || second - pressedAt[i - 1] >= 2), "Meet gets time to update the toggle")
})

test("captions that flip back off right after coming on are turned on again", () => {
    const { pressedAt } = runWatch(30, (second) => ({ captionsToggle: second === 1 || second === 2 || second > 5 ? "on" : "off" }))
    assert.deepEqual(pressedAt, [0, 3, 5])
})

test("captions the user turns off later stay off, with a warning that capture stopped", () => {
    const { pressedAt, warnings } = runWatch(60, (second) => ({ captionsToggle: second < 20 ? "on" : "off", hasCaptionArrived: second > 3 }))
    assert.deepEqual(pressedAt, [])
    assert.deepEqual(warnings, [{ second: 25, warning: "stopped" }])
})

test("captions that won't come on are warned about until they do", () => {
    const { warnings } = runWatch(60, (second) => ({ captionsToggle: second < 40 ? "off" : "on" }))
    assert.deepEqual(warnings.slice(0, 2), [{ second: 20, warning: "captions-off" }, { second: 40, warning: null }])
})

test("captions on without any text are warned about after a minute, until text arrives", () => {
    const { warnings } = runWatch(120, (second) => ({ captionsToggle: "on", hasRegion: true, hasCaptionArrived: second >= 90 }))
    assert.deepEqual(warnings, [{ second: 60, warning: "no-text" }, { second: 90, warning: null }])
})

test("an unreadable toggle gets one press, and only with no captions region on the page", () => {
    const missing = runWatch(120, () => ({ captionsToggle: "unknown" }))
    assert.deepEqual(missing.pressedAt, [8])
    assert.deepEqual(missing.warnings, [{ second: 20, warning: "captions-off" }])

    const present = runWatch(120, () => ({ captionsToggle: "unknown", hasRegion: true }))
    assert.deepEqual(present.pressedAt, [])
    assert.deepEqual(present.warnings, [{ second: 60, warning: "no-text" }])
})

test("a long wait in the lobby neither warns nor uses up the tries", () => {
    const { pressedAt, warnings } = runWatch(150, (second) => second < 120
        ? { captionsToggle: "unknown", isInCall: false }
        : { captionsToggle: second < 123 ? "off" : "on" })
    assert.deepEqual(pressedAt, [120, 122])
    assert.deepEqual(warnings, [])
})

test("only a call gone for 5 seconds counts as left", () => {
    const watch = createCaptionsWatchGoogleMeet(true)
    const step = (second, isCallVisible) => stepCaptionsWatchGoogleMeet(watch, {
        now: second * 1000, captionsToggle: "on", isCallVisible, isInCall: isCallVisible, hasRegion: true, hasCaptionArrived: true,
    }).hasLeft ?? false
    assert.deepEqual([step(0, true), step(1, false), step(4, false), step(5, true), step(6, false), step(10, false), step(11, false)],
        [false, false, false, false, false, false, true])
})

test("manual mode, and a call that's over, are left alone", () => {
    const manual = runWatch(200, () => ({}), createCaptionsWatchGoogleMeet(false))
    const over = runWatch(200, () => ({ isCallVisible: false }))
    for (const { pressedAt, warnings } of [manual, over]) {
        assert.deepEqual(pressedAt, [])
        assert.deepEqual(warnings, [])
    }
})

// Chrome never runs animation frames in a hidden tab.
test("waitForElement finds an element that appears while the tab is hidden", async () => {
    const common = fs.readFileSync(new URL("../extension/content-scripts/common-utils.js", import.meta.url), "utf8")
    let polls = 0
    const button = { textContent: "call_end" }
    const sandbox = {
        console,
        document: { querySelectorAll: () => (++polls > 2 ? [button] : []), querySelector: () => button },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
        setTimeout: (run) => setImmediate(run),
        clearTimeout() {},
    }
    vm.createContext(sandbox)
    new vm.Script(common, { filename: "common-utils.js" }).runInContext(sandbox)
    assert.equal(await sandbox.waitForElement(".google-symbols", "call_end"), button)
})
