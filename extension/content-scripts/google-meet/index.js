initGoogleMeet()

function initGoogleMeet() {
    // A warning from before the page was reloaded
    chrome.runtime.sendMessage({ type: "set_capture_warning", warning: null }, () => void chrome.runtime.lastError)

    // Attempt to recover last meeting, if any. Abort if it takes more than 15 seconds to prevent current meeting getting messed up.
    Promise.race([
        recoverLastMeeting(),
        new Promise((_, reject) =>
            setTimeout(() => reject({ errorCode: "016", errorMessage: "Recovery timed out" }), 15000)
        )
    ]).catch((error) => {
        const parsedError = /** @type {ErrorObject} */ (error)
        if ((parsedError.errorCode !== "013") && (parsedError.errorCode !== "014")) {
            console.error(parsedError.errorMessage)
        }
    }).finally(() => {
        // Initialise new state for current meeting
        const state = createContentScriptState("Google Meet", "google_meet")
        // Push fresh state to chrome storage
        overWriteChromeStorage(state, ["meetingSoftware", "meetingStartTimestamp", "meetingTitle", "transcript", "chatMessages", "liveCommentNotes"], false)

        // The status comes from upstream's server and can tell old TranscripTonic versions to
        // stop. Tape mentions it but captures anyway, and doesn't wait for it: a slow server or
        // an upstream version bump must not cost the user a meeting.
        checkExtensionStatus(state)
            .then(() => {
                console.log("Extension status " + state.extensionStatusJSON.status)
                if (state.extensionStatusJSON.status !== 200) {
                    showNotificationGoogleMeet({ status: 400, message: "<b>Google Meet captions may have a known problem</b><br/>Tape still tries to capture. Check that the transcript is filling up." })
                }
            })
            .catch(() => { })

        // Skip starting capture routines entirely when the user has turned capture off.
        chrome.storage.sync.get(["operationMode"], function (resultSyncUntyped) {
            const resultSync = /** @type {ResultSync} */ (resultSyncUntyped)
            if (resultSync.operationMode === "off") {
                console.log("Capture mode is off, not starting capture routines")
                return
            }
            // Manual mode leaves captions alone until the user presses Start capture
            state.captionsWatch = createCaptionsWatchGoogleMeet(resultSync.operationMode !== "manual")
            googleMeetRoutines(state)
        })
    })
}

/**
 * @description Starts over for the next call in this page, once this one was ended: Rejoin,
 * or another call opened from Meet's home page, doesn't necessarily reload it. The end-call
 * button still showing after 10 seconds means the user didn't leave after all (a host gets a
 * menu first), so the rest of the call is captured as a new meeting.
 * @param {boolean} isInNextCall the page has already moved on to the next call
 */
async function restartForNextCallGoogleMeet(isInNextCall) {
    const isCallVisible = () => hasIconGoogleMeet(SELECTORS_GOOGLE_MEET.TEXT_CALL_END)
    const endedAt = Date.now()
    // Either way, the ended meeting gets a moment to be handed to the background script
    const patience = isInNextCall ? 1000 : 10000
    while (isCallVisible() && Date.now() - endedAt < patience) await nextPoll()
    await waitForElement(SELECTORS_GOOGLE_MEET.GOOGLE_SYMBOLS, SELECTORS_GOOGLE_MEET.TEXT_CALL_END)
    console.log("Another call in the same page, starting over")
    initGoogleMeet()
}

/**
 * @description Flips the FAB between capturing and not capturing to match what Meet is
 * actually doing. Runs every second for the whole meeting.
 * @param {ContentScriptState} state
 */
function syncCaptureStateGoogleMeet(state) {
    const isCapturing = isCapturingGoogleMeet({
        captionsToggle: readCaptionsToggleGoogleMeet(),
        isObserverAttached: !!state.transcriptTargetNode?.isConnected,
        hasCaptionArrived: state.hasCaptionArrived,
    })
    if (isCapturing === state.isCapturing) return
    state.isCapturing = isCapturing
    console.log(isCapturing ? "Capturing captions" : "Not capturing captions")
    setFabRecordingState(isCapturing)
}

/**
 * @description FAB "Start capture" press: restarts the captions watch, which turns captions
 * on if they're off and warns if that doesn't work. The transcript monitor attaches on its
 * next tick, and syncCaptureStateGoogleMeet() flips the FAB once it has.
 * @param {ContentScriptState} state
 */
function startCaptureGoogleMeet(state) {
    if (state.isCapturing) return
    const captionsToggle = readCaptionsToggleGoogleMeet()
    console.log(`Start capture pressed, captions ${captionsToggle}`)
    const watch = createCaptionsWatchGoogleMeet(true)
    watch.lastPressAt = state.captionsWatch?.lastPressAt ?? -Infinity
    // Captions from before the press don't show that they're on now
    state.hasCaptionArrived = false
    if (captionsToggle === "unknown") {
        // Asked to press C, the user may do so just before a blind press would undo it
        watch.hasPressedBlind = true
        showNotificationGoogleMeet({ status: 200, message: "<b>Turn on captions to start capture</b><br/>Press C, or use the captions button in Meet's toolbar" })
    }
    state.captionsWatch = watch
    watchCaptionsGoogleMeet(state)
}

/**
 * @param {ContentScriptState} state
 */
function googleMeetRoutines(state) {
    renderFab(() => startCaptureGoogleMeet(state))

    // NON CRITICAL DOM DEPENDENCY
    captureUserName(state)

    // CRITICAL DOM DEPENDENCY. Wait until the meeting end icon appears, used to detect meeting start
    waitForElement(SELECTORS_GOOGLE_MEET.GOOGLE_SYMBOLS, SELECTORS_GOOGLE_MEET.TEXT_CALL_END).then(() => {
        console.log("Meeting started")
        /** @type {ExtensionMessage} */
        const message = {
            type: "new_meeting_started"
        }
        chrome.runtime.sendMessage(message, function () { })
        state.hasMeetingStarted = true
        // Not capturing until captions are actually on and the observer has attached
        setFabJoinedState(true, false)
        // Update meeting startTimestamp
        state.meetingStartTimestamp = new Date().toISOString()
        overWriteChromeStorage(state, ["meetingStartTimestamp"], false)


        //*********** MEETING START ROUTINES **********//
        updateMeetingTitle(state)

        // **** REGISTER TRANSCRIPT AND CHAT MESSAGES LISTENERS **** //

        // REGISTER TRANSCRIPT LISTENER
        // The monitor polls for the captions region from the moment the user joins, so
        // captions turned on at any point — by Tape, the FAB or the user — get captured.
        startTranscriptMonitor(state)
        waitForElement(SELECTORS_GOOGLE_MEET.GOOGLE_SYMBOLS, SELECTORS_GOOGLE_MEET.TEXT_CAPTIONS_ALL).then(() => {
            // Shows which toggle this Meet build renders and whether its state is readable
            const toggle = findCaptionsToggleGoogleMeet()
            console.log(`Captions toggle found: ${toggle?.iconText}, aria-pressed=${toggle?.ariaPressed}, reads ${readCaptionsToggleGoogleMeet()}`)
        })
        syncCaptureStateGoogleMeet(state)
        let meetingCode = getMeetingCodeGoogleMeet(location.pathname)
        const captureStateInterval = setInterval(() => {
            if (state.hasMeetingEnded) {
                clearInterval(captureStateInterval)
                return
            }
            // The host ended the call or removed the user, who then opened another one
            const currentCode = getMeetingCodeGoogleMeet(location.pathname)
            if (meetingCode && currentCode && currentCode !== meetingCode) {
                endMeeting(true)
                return
            }
            meetingCode ??= currentCode
            syncCaptureStateGoogleMeet(state)
            watchCaptionsGoogleMeet(state)
        }, 1000)

        // Keep the transcript readable during the meeting
        const liveSave = { problem: null, isReported: false }
        const liveSaveInterval = setInterval(() => {
            if (state.hasMeetingEnded) {
                clearInterval(liveSaveInterval)
                return
            }
            saveLiveTranscriptGoogleMeet(state, liveSave)
        }, 5000)

        // REGISTER CHAT MESSAGES LISTENER
        registerChatListenerGoogleMeet(state)

        //*********** MEETING END ROUTINES **********//
        // Captures a click on the meeting end button. Listens on the document, since Meet renders
        // a new button when the user drops out and comes back, and on the picture-in-picture
        // window's document, where the button can be too.
        const endListening = new AbortController()
        const listenForEndClick = (/** @type {Document} */ doc) => doc.addEventListener("click", (event) => {
            if (!state.hasMeetingEnded && isEndCallClickGoogleMeet(event)) endMeeting()
        }, { capture: true, signal: endListening.signal })
        getDocumentsGoogleMeet().forEach(listenForEndClick)
        const pictureInPicture = /** @type {any} */ (globalThis).documentPictureInPicture
        pictureInPicture?.addEventListener("enter", (/** @type {any} */ event) => listenForEndClick(event.window.document), { signal: endListening.signal })

        /** @param {boolean} [isInNextCall] the page already shows another call, so there's no leaving to wait for */
        function endMeeting(isInNextCall = false) {
            endListening.abort()

            // To suppress further errors
            state.hasMeetingEnded = true
            setCaptureWarningGoogleMeet(state, null)

            if (state.transcriptObserver) {
                state.transcriptObserver.disconnect()
            }
            if (state.chatMessagesObserver) {
                state.chatMessagesObserver.disconnect()
            }

            // Push any data in the buffer variables to the transcript array. Needed to handle one or more speaking when meeting ends.
            pushBufferToTranscript(state)
            // Save to chrome storage and send message to download transcript from background script.
            // Deliberately excludes "liveCommentNotes" — unlike transcript/chatMessages,
            // state.liveCommentNotes is never kept in sync with storage (the floating
            // widget's note panel writes straight to chrome.storage.local, bypassing
            // `state` entirely), so re-flushing it here would overwrite the real saved
            // notes with the always-empty in-memory array right before the background
            // script reads them to finalize the meeting.
            overWriteChromeStorage(state, ["transcript", "chatMessages"], true)

            unmountFab()
            restartForNextCallGoogleMeet(isInNextCall)
        }
    })
}

/**
 * @description Opens and closes the chat once, so Meet renders it, then observes it. Stops if
 * the meeting ends first: the next call in the same page registers its own listener.
 * @param {ContentScriptState} state
 */
async function registerChatListenerGoogleMeet(state) {
    try {
        // Wait for chat icon to be visible. When user is waiting in meeting lobbing for someone to let them in, the call end icon is visible, but the chat icon is still not visible.
        await waitForElement(SELECTORS_GOOGLE_MEET.GOOGLE_SYMBOLS, SELECTORS_GOOGLE_MEET.TEXT_CHAT)
        if (state.hasMeetingEnded) return
        const chatMessagesButton = selectElements(SELECTORS_GOOGLE_MEET.GOOGLE_SYMBOLS, SELECTORS_GOOGLE_MEET.TEXT_CHAT)[0]
        // Force open chat messages to make the required DOM to appear. Otherwise, the required chatMessages DOM element is not available.
        chatMessagesButton.click()

        // CRITICAL DOM DEPENDENCY. Grab the chat messages element. This element is present, irrespective of chat ON/OFF, once it appears for this first time.
        const targetNode = await waitForElement(SELECTORS_GOOGLE_MEET.CHAT_LIVE_REGION)
        // Click again to close the chat messages
        chatMessagesButton.click()
        if (state.hasMeetingEnded) return
        if (!targetNode) throw new Error("Chat messages element not found in DOM")
        state.chatMessagesTargetNode = targetNode

        // Create chat messages observer instance linked to the callback function. Registered irrespective of operation mode.
        state.chatMessagesObserver = new MutationObserver((mutations) =>
            chatMessagesMutationCallback(state, mutations)
        )
        state.chatMessagesObserver.observe(targetNode, mutationConfig)
    } catch (err) {
        console.error(err)
        state.isChatMessagesDomErrorCaptured = true
        showNotificationGoogleMeet(extensionStatusJSON_bug)

        logError(state, "003", err)
    }
}

/**
 * @description Callback function to execute when transcription mutations are observed.
 * @param {ContentScriptState} state
 * @param {MutationRecord[]} mutationsList
 */
function transcriptMutationCallbackGoogleMeet(state, mutationsList) {
    mutationsList.forEach((mutation) => {
        try {
            if (mutation.type === "characterData") {
                const mutationTargetElement = mutation.target.parentElement
                const transcriptUIBlocks = [...mutationTargetElement?.parentElement?.parentElement?.children || []]
                const isLastButSecondElement = transcriptUIBlocks[transcriptUIBlocks.length - 3] === mutationTargetElement?.parentElement ? true : false

                // Pick up only last second element (the last and last but one are non transcript elements), since Meet mutates previous blocks to make minor corrections. Picking them up leads to repetitive transcript blocks in the result.
                if (isLastButSecondElement) {
                    const currentPersonName = mutationTargetElement?.previousSibling?.textContent
                    const currentTranscriptText = mutationTargetElement?.textContent

                    if (currentPersonName && currentTranscriptText) {
                        state.hasCaptionArrived = true
                        // Starting fresh in a meeting or resume from no active transcript
                        if (!state.stateTranscriptBlock.mutationTargetElement) {
                            state.stateTranscriptBlock.mutationTargetElement = mutation.target.parentElement
                            state.stateTranscriptBlock.personName = currentPersonName
                            state.stateTranscriptBlock.timestamp = new Date().toISOString()
                            state.stateTranscriptBlock.transcriptTextBuffer = currentTranscriptText
                        }
                        // Some prior transcript buffer exists
                        else {
                            // New person started speaking 
                            if (state.stateTranscriptBlock.mutationTargetElement !== mutation.target.parentElement) {
                                // Push previous person's transcript as a block
                                pushBufferToTranscript(state)

                                // Update stateTranscriptBlock for next mutation and store transcript block timestamp
                                state.stateTranscriptBlock.mutationTargetElement = mutation.target.parentElement
                                state.stateTranscriptBlock.personName = currentPersonName
                                state.stateTranscriptBlock.timestamp = new Date().toISOString()
                                state.stateTranscriptBlock.transcriptTextBuffer = currentTranscriptText
                            }
                            // Same person speaking more
                            else {
                                // When the same person speaks for more than 30 min (approx), Meet drops very long transcript for current person and starts over, which is detected by current transcript string being significantly smaller than the previous one
                                // TO VERIFY IF NEEDED
                                if ((currentTranscriptText.length - state.stateTranscriptBlock.transcriptTextBuffer.length) < -250) {
                                    // Push the long transcript
                                    pushBufferToTranscript(state)

                                    // Store transcript block timestamp for next transcript block of same person
                                    state.stateTranscriptBlock.mutationTargetElement = mutation.target.parentElement
                                    state.stateTranscriptBlock.timestamp = new Date().toISOString()
                                }

                                // Update stateTranscriptBlock for next mutation
                                state.stateTranscriptBlock.transcriptTextBuffer = currentTranscriptText
                            }
                        }
                    }
                    // No people found in transcript DOM
                    else {
                        // No transcript yet or the last person stopped speaking(and no one has started speaking next)
                        console.log("No active transcript")
                        // Push data in the buffer variables to the transcript array
                        pushBufferToTranscript(state)
                        // Update stateTranscriptBlock for the next person in the next mutation
                        state.stateTranscriptBlock.mutationTargetElement = null
                        state.stateTranscriptBlock.personName = ""
                        state.stateTranscriptBlock.transcriptTextBuffer = ""
                    }
                }
            }

            // Rendered by the side panel
            broadcastLiveBuffer(state)
        } catch (err) {
            console.error(err)
            if (!state.isTranscriptDomErrorCaptured && !state.hasMeetingEnded) {
                console.log(reportErrorMessage)
                showNotificationGoogleMeet(extensionStatusJSON_bug)

                logError(state, "005", err)
            }
            // Report a parse failure once. The FAB's capture look follows syncCaptureStateGoogleMeet().
            state.isTranscriptDomErrorCaptured = true
        }
    })
}

/**
 * @description Callback function to execute when chat messages mutations are observed.
 * @param {ContentScriptState} state
 * @param {MutationRecord[]} mutationsList
 */
function chatMessagesMutationCallback(state, mutationsList) {
    mutationsList.forEach(() => {
        try {
            // CRITICAL DOM DEPENDENCY
            const chatMessagesElement = document.querySelector(SELECTORS_GOOGLE_MEET.CHAT_LIVE_REGION)
            // Attempt to parse messages only if at least one message exists
            if (chatMessagesElement && chatMessagesElement.children.length > 0) {
                // CRITICAL DOM DEPENDENCY. Get the last message that was sent/received.
                const chatMessageElement = chatMessagesElement.lastChild?.firstChild?.firstChild?.lastChild
                // CRITICAL DOM DEPENDENCY
                const personAndTimestampElement = chatMessageElement?.firstChild
                const personName = personAndTimestampElement?.childNodes.length === 1 ? state.userName : personAndTimestampElement?.firstChild?.textContent
                const timestamp = new Date().toISOString()
                // CRITICAL DOM DEPENDENCY
                const chatMessageText = chatMessageElement?.lastChild?.lastChild?.firstChild?.firstChild?.firstChild?.textContent

                if (personName && chatMessageText) {
                    /**@type {ChatMessage} */
                    const chatMessageBlock = {
                        "personName": personName,
                        "timestamp": timestamp,
                        "chatMessageText": chatMessageText
                    }

                    // Lot of mutations fire for each message, pick them only once
                    pushUniqueChatBlock(state, chatMessageBlock)
                }
            }
        }
        catch (err) {
            console.error(err)
            if (!state.isChatMessagesDomErrorCaptured && !state.hasMeetingEnded) {
                console.log(reportErrorMessage)
                showNotificationGoogleMeet(extensionStatusJSON_bug)

                logError(state, "006", err)
            }
            state.isChatMessagesDomErrorCaptured = true
        }
    })
}

