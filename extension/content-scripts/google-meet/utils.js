/**
 * @description Returns all elements of the specified selector type and specified textContent. Return array contains the actual element as well as all the parents.
 * @param {string} selector
 * @param {string | RegExp} text
 */
function selectElements(selector, text) {
    var elements = document.querySelectorAll(selector)
    return Array.prototype.filter.call(elements, function (element) {
        return RegExp(text).test(element.textContent)
    })
}

/**
   * @description Shows a responsive notification of specified type and message
   * @param {ExtensionStatusJSON} extensionStatusJSON
   */
function showNotificationGoogleMeet(extensionStatusJSON) {
    // Banner CSS
    let html = document.querySelector("html")
    let obj = document.createElement("div")
    let dot = document.createElement("span")
    let logo = document.createElement("img")
    let text = document.createElement("p")

    logo.setAttribute(
        "src",
        LOGO_URL
    )
    logo.setAttribute("height", "32px")
    logo.setAttribute("width", "32px")
    logo.style.cssText = "border-radius: 8px"

    // Remove banner after 5s
    setTimeout(() => {
        obj.style.display = "none"
    }, 5000)

    obj.style.cssText = `top: 5%; ${commonCSS}`
    dot.style.cssText = `width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: ${extensionStatusJSON.status === 200 ? "#f34f16" : "orange"};`
    text.innerHTML = extensionStatusJSON.message

    obj.prepend(text)
    obj.prepend(logo)
    obj.prepend(dot)
    if (html)
        html.append(obj)
}

/**
 * @description Grabs updated meeting title, if available
 * @param {ContentScriptState} state
 */
function updateMeetingTitleGoogleMeet(state) {
    waitForElement(SELECTORS_GOOGLE_MEET.MEETING_TITLE).then((element) => {
        const meetingTitleElement = /** @type {HTMLDivElement} */ (element)
        meetingTitleElement?.setAttribute("contenteditable", "true")
        meetingTitleElement.title = "Edit meeting title for Tape"
        meetingTitleElement.style.cssText = `text-decoration: underline white; text-underline-offset: 4px;`

        meetingTitleElement?.addEventListener("input", handleMeetingTitleElementChange)

        // Pick up meeting name after a delay, since Google meet updates meeting name after a delay
        setTimeout(() => {
            handleMeetingTitleElementChange()
            if (location.pathname === `/${meetingTitleElement.innerText}`) {
                showNotificationGoogleMeet({ status: 200, message: "<b>Give this meeting a title?</b><br/>Edit the underlined text in the bottom left corner" })
            }
        }, 7000)

        function handleMeetingTitleElementChange() {
            state.meetingTitle = meetingTitleElement.innerText
            overWriteChromeStorage(state, ["meetingTitle"], false)
        }
    })
}

/**
 * @description Attempt to get username before meeting starts. Abort interval if valid username is found or if meeting starts and default to "You"
 * @param {ContentScriptState} state
 */
function captureUserName(state) {
    waitForElement(SELECTORS_GOOGLE_MEET.USER_NAME).then(() => {
        // Poll the element until the textContent loads from network or until meeting starts
        const captureUserNameInterval = setInterval(() => {
            if (!state.hasMeetingStarted) {
                const capturedUserName = document.querySelector(SELECTORS_GOOGLE_MEET.USER_NAME)?.textContent
                if (capturedUserName) {
                    state.userName = capturedUserName
                    clearInterval(captureUserNameInterval)
                }
            }
            else {
                clearInterval(captureUserNameInterval)
            }
        }, 100)
    })
}

/**
 * @description Pushes object to array only if it doesn't already exist.
 * @param {ContentScriptState} state
 * @param {ChatMessage} chatBlock
 */
function pushUniqueChatBlock(state, chatBlock) {
    const isExisting = state.chatMessages.some(item =>
        (item.personName === chatBlock.personName) &&
        (item.chatMessageText === chatBlock.chatMessageText)
    )
    if (!isExisting) {
        console.log(chatBlock)
        state.chatMessages.push(chatBlock)
        overWriteChromeStorage(state, ["chatMessages"], false)
    }
}
/**
 * @description Classifies Meet's captions toggle from its icon ligature and its button's
 * aria-pressed. aria-pressed wins when present. Without it, only the older
 * closed_caption_off / closed_caption pair says which state it's in; translate_cc looks
 * the same on and off, so it's "unknown".
 * @param {string | null} iconText
 * @param {string | null | undefined} ariaPressed
 * @returns {"on" | "off" | "unknown"}
 */
function classifyCaptionsToggleGoogleMeet(iconText, ariaPressed) {
    if (!iconText || !SELECTORS_GOOGLE_MEET.TEXT_CAPTIONS_ALL.includes(iconText)) return "unknown"
    if (ariaPressed === "true") return "on"
    if (ariaPressed === "false") return "off"
    if (iconText === SELECTORS_GOOGLE_MEET.TEXT_CAPTIONS_OFF) return "off"
    if (iconText === SELECTORS_GOOGLE_MEET.TEXT_CAPTIONS_ON) return "on"
    return "unknown"
}

/**
 * @description Reads whether Meet's captions toggle is on. "unknown" when the toggle isn't
 * in the toolbar (e.g. folded into More options in a narrow window) or its state can't be
 * read.
 * @returns {"on" | "off" | "unknown"}
 */
function readCaptionsToggleGoogleMeet() {
    const toggle = findCaptionsToggleGoogleMeet()
    if (!toggle) return "unknown"
    return classifyCaptionsToggleGoogleMeet(toggle.iconText, toggle.ariaPressed)
}

/**
 * @description Meet's page, and its picture-in-picture window when one is open: Meet can show
 * the call's controls there instead.
 * @returns {Document[]}
 */
function getDocumentsGoogleMeet() {
    const pictureInPicture = /** @type {any} */ (globalThis).documentPictureInPicture?.window?.document
    return pictureInPicture ? [document, pictureInPicture] : [document]
}

/** @param {string} selector @returns {Element[]} */
function queryAllGoogleMeet(selector) {
    return getDocumentsGoogleMeet().flatMap(doc => Array.from(doc.querySelectorAll(selector)))
}

/**
 * @description The captions toggle's raw signals: its icon ligature and its button's
 * aria-pressed. null when no captions icon is in the toolbar.
 * @returns {{ iconText: string, ariaPressed: string | null } | null}
 */
function findCaptionsToggleGoogleMeet() {
    // CRITICAL DOM DEPENDENCY
    const icon = queryAllGoogleMeet(SELECTORS_GOOGLE_MEET.GOOGLE_SYMBOLS)
        .find(element => SELECTORS_GOOGLE_MEET.TEXT_CAPTIONS_ALL.includes(element.textContent ?? ""))
    if (!icon) return null
    return { iconText: icon.textContent ?? "", ariaPressed: icon.closest("button")?.getAttribute("aria-pressed") ?? null }
}

// Time between "c" presses while captions stay off: Meet needs a moment to update
// aria-pressed, and a second press too early would toggle captions back off.
const CAPTIONS_PRESS_INTERVAL_MS = 2000
// Captions must stay on this long before Tape treats them as on for good.
const CAPTIONS_SETTLE_MS = 5000
// How long the toggle may be unreadable, with no captions region either, before one blind "c".
const CAPTIONS_BLIND_PRESS_MS = 8000
const CAPTIONS_OFF_WARNING_MS = 20000
const CAPTIONS_NO_TEXT_WARNING_MS = 60000
// The end-call button must be gone this long before the user counts as out of the call.
const CALL_GONE_MS = 5000
// call_end also shows in the lobby. Without any sign of being admitted, wait much longer.
const CAPTIONS_UNSURE_WARNING_MS = 180000

/**
 * @description Fresh memory for stepCaptionsWatchGoogleMeet(), which keeps it up to date.
 * @param {boolean} isWanted whether Tape should turn captions on: auto mode, or Start capture pressed
 * @returns {CaptionsWatch}
 */
function createCaptionsWatchGoogleMeet(isWanted) {
    return {
        isWanted,
        isSettled: false,
        hasPressedBlind: false,
        lastPressAt: -Infinity,
        goneSince: null,
        callSince: null,
        inCallSince: null,
        toggle: "unknown",
        toggleSince: 0,
    }
}

/**
 * @description One check of the captions watch, run every second for the whole meeting:
 * whether to press Meet's "c" shortcut now, and what to warn about. Keeps pressing for as
 * long as captions are off, until they have really come on. After that the toggle is the
 * user's: captions they turn off stay off, with a warning that capture stopped.
 *
 * "c" toggles, so it is only pressed while the toggle reads "off". The one exception is a
 * toggle that can't be read (folded into More options) with no captions region on the page:
 * nothing is being captured then, so a single press has nothing to lose.
 * @param {CaptionsWatch} watch updated in place
 * @param {CaptionsSignals} signals
 * @returns {{ press: boolean, warning: CaptureWarning | null, hasLeft?: boolean }} hasLeft: the
 * user is out of the call, so if they come back the watch must start afresh
 */
function stepCaptionsWatchGoogleMeet(watch, { now, captionsToggle, isCallVisible, isInCall, hasRegion, hasCaptionArrived }) {
    if (!watch.isWanted) return { press: false, warning: null }
    // Left, removed from the call, or the host ended it
    if (!isCallVisible) {
        watch.goneSince ??= now
        watch.callSince = null
        watch.inCallSince = null
        return { press: false, warning: null, hasLeft: now - watch.goneSince >= CALL_GONE_MS }
    }
    watch.goneSince = null
    watch.callSince ??= now
    if (isInCall) watch.inCallSince ??= now
    if (captionsToggle !== watch.toggle) {
        watch.toggle = captionsToggle
        watch.toggleSince = now
    }
    const toggleFor = now - watch.toggleSince
    const inCallFor = watch.inCallSince === null ? 0 : now - watch.inCallSince

    if (hasCaptionArrived || (captionsToggle === "on" && toggleFor >= CAPTIONS_SETTLE_MS)) watch.isSettled = true

    const isMissingText = !hasCaptionArrived && inCallFor >= CAPTIONS_NO_TEXT_WARNING_MS
    if (watch.isSettled) {
        if (captionsToggle === "off") return { press: false, warning: toggleFor >= CAPTIONS_SETTLE_MS ? "stopped" : null }
        return { press: false, warning: isMissingText ? "no-text" : null }
    }
    if (captionsToggle === "on") return { press: false, warning: null }

    let press = false
    if (captionsToggle === "off") {
        press = now - watch.lastPressAt >= CAPTIONS_PRESS_INTERVAL_MS
    }
    else if (!hasRegion && !watch.hasPressedBlind && inCallFor >= CAPTIONS_BLIND_PRESS_MS) {
        press = true
        watch.hasPressedBlind = true
    }
    if (press) watch.lastPressAt = now

    // An unreadable toggle with a captions region may well be on: only missing text tells.
    if (captionsToggle === "unknown" && hasRegion) return { press, warning: isMissingText ? "no-text" : null }
    const isOverdue = inCallFor >= CAPTIONS_OFF_WARNING_MS || now - watch.callSince >= CAPTIONS_UNSURE_WARNING_MS
    return { press, warning: isOverdue ? "captions-off" : null }
}

/**
 * @description Whether an icon with exactly this ligature is on the page.
 * @param {string} iconText
 */
function hasIconGoogleMeet(iconText) {
    return queryAllGoogleMeet(SELECTORS_GOOGLE_MEET.GOOGLE_SYMBOLS).some(element => element.textContent === iconText)
}

/**
 * @description Whether a click landed on Meet's end-call button.
 * @param {Event} event
 */
function isEndCallClickGoogleMeet(event) {
    // CRITICAL DOM DEPENDENCY
    return queryAllGoogleMeet(SELECTORS_GOOGLE_MEET.GOOGLE_SYMBOLS)
        .some(icon => icon.textContent === SELECTORS_GOOGLE_MEET.TEXT_CALL_END && icon.parentElement?.parentElement?.contains(/** @type {Node} */ (event.target)))
}

/**
 * @description The meeting code in a Meet URL's path, e.g. "abc-defg-hij". null on pages that
 * aren't a call, such as the home page.
 * @param {string} pathname
 * @returns {string | null}
 */
function getMeetingCodeGoogleMeet(pathname) {
    return pathname.match(/^\/([a-z]{3,4}-[a-z]{4}-[a-z]{3,4})(?:\/|$)/)?.[1] ?? null
}

/**
 * @description Reads the page, runs one check of the captions watch and acts on it.
 * @param {ContentScriptState} state
 */
function watchCaptionsGoogleMeet(state) {
    if (!state.captionsWatch || state.hasMeetingEnded) return
    const { press, warning, hasLeft } = stepCaptionsWatchGoogleMeet(state.captionsWatch, {
        now: Date.now(),
        captionsToggle: readCaptionsToggleGoogleMeet(),
        // CRITICAL DOM DEPENDENCY
        isCallVisible: hasIconGoogleMeet(SELECTORS_GOOGLE_MEET.TEXT_CALL_END),
        // Neither icon shows in the lobby
        isInCall: !!findCaptionsToggleGoogleMeet() || hasIconGoogleMeet(SELECTORS_GOOGLE_MEET.TEXT_CHAT),
        hasRegion: queryAllGoogleMeet(SELECTORS_GOOGLE_MEET.TRANSCRIPT_REGION).length > 0,
        hasCaptionArrived: state.hasCaptionArrived,
    })
    if (hasLeft) {
        // Meet starts with captions off again if the user comes back
        state.captionsWatch = createCaptionsWatchGoogleMeet(state.captionsWatch.isWanted)
        state.hasCaptionArrived = false
    }
    if (press) {
        console.log("Captions are off, pressing C")
        dispatchKeyboardShortcut("c", "KeyC", { bubbles: true })
    }
    setCaptureWarningGoogleMeet(state, warning)
}

/** @type {Record<CaptureWarning, string>} */
const CAPTURE_WARNINGS_GOOGLE_MEET = {
    "captions-off": "Tape is not capturing this meeting. Turn on captions: press C, or use the captions button in Meet's toolbar.",
    "no-text": "Tape has not received any caption text yet. If people are talking, check that captions are on and set to the language being spoken.",
    "stopped": "Captions are off, so Tape stopped capturing. Turn them on again to continue.",
}

/**
 * @description Shows a capture warning until it's resolved or dismissed, on the page and —
 * since the user may be looking at another tab — on Tape's toolbar icon. null clears it.
 * @param {ContentScriptState} state
 * @param {CaptureWarning | null} warning
 */
function setCaptureWarningGoogleMeet(state, warning) {
    if (warning === state.captureWarning) return
    state.captureWarning = warning
    document.querySelector("#tape-capture-warning")?.remove()
    const text = warning ? CAPTURE_WARNINGS_GOOGLE_MEET[warning] : null

    if (text) {
        console.warn(text)
        const banner = document.createElement("div")
        banner.id = "tape-capture-warning"
        banner.setAttribute("role", "alert")
        banner.style.cssText = `top: 5%; ${commonCSS}`
        const dot = document.createElement("span")
        dot.style.cssText = "width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: orange;"
        const message = document.createElement("p")
        message.textContent = text
        const dismiss = document.createElement("button")
        dismiss.type = "button"
        dismiss.textContent = "Dismiss"
        dismiss.style.cssText = "background: none; border: 0; color: inherit; font: inherit; text-decoration: underline; cursor: pointer;"
        dismiss.addEventListener("click", () => banner.remove())
        banner.append(dot, message, dismiss)
        document.documentElement.append(banner)
    }

    /** @type {ExtensionMessage} */
    const message = { type: "set_capture_warning", warning: text }
    chrome.runtime.sendMessage(message, () => void chrome.runtime.lastError)
}

/**
 * @description Stores the block still being spoken, so a closed tab doesn't lose it, then has
 * the background script update the live file. Tells the user once if the file can't be
 * written; the second failure in a row counts, since one can be another app holding the file.
 * Does nothing once another tab's meeting is the live one: the block would end up in that one.
 * @param {ContentScriptState} state
 * @param {{ problem: string | null, isReported: boolean }} liveSave kept between calls
 */
function saveLiveTranscriptGoogleMeet(state, liveSave) {
    chrome.storage.local.get(["meetingStartTimestamp"], (resultUntyped) => {
        const { meetingStartTimestamp } = /** @type {ResultLocal} */ (resultUntyped)
        if (meetingStartTimestamp !== state.meetingStartTimestamp || state.hasMeetingEnded) return
        const pendingTranscriptBlock = getPendingTranscriptBlock(state)
        if (!state.transcript.length && !pendingTranscriptBlock) return
        chrome.storage.local.set({ pendingTranscriptBlock }, () => requestLiveSave())
    })

    function requestLiveSave() {
        /** @type {ExtensionMessage} */
        const message = { type: "save_live_transcript" }
        chrome.runtime.sendMessage(message, (responseUntyped) => {
            if (chrome.runtime.lastError) return
            const outcome = /** @type {ExtensionResponse} */ (responseUntyped)?.message
            const problem = outcome === "none" || outcome === "unavailable" ? outcome : null
            if (problem && problem === liveSave.problem && !liveSave.isReported) {
                liveSave.isReported = true
                showNotificationGoogleMeet({
                    status: 400,
                    message: problem === "none"
                        ? "<b>The transcript file will be saved when the meeting ends</b><br/>To read it during meetings, choose a folder in Tape's Settings → Files"
                        : "<b>Tape can't write to your chosen folder</b><br/>Allow access again in Tape's Settings → Files. The transcript will still be saved when the meeting ends",
                })
            }
            liveSave.problem = problem
        })
    }
}

/**
 * @description Whether Tape is capturing Meet captions right now: the transcript observer
 * is attached to a live captions region and captions are on. When the CC toggle can't be
 * read, a caption having arrived through the observer stands in for "captions on".
 * @param {{ captionsToggle: "on" | "off" | "unknown", isObserverAttached: boolean, hasCaptionArrived: boolean }} signals
 */
function isCapturingGoogleMeet({ captionsToggle, isObserverAttached, hasCaptionArrived }) {
    if (!isObserverAttached || captionsToggle === "off") return false
    return captionsToggle === "on" || hasCaptionArrived
}
