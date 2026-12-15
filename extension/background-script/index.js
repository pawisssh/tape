import { runLiveAssist, getLiveAssistPreview } from "./live-assist.js"
import { ALARM_NAME } from "./config.js"
import { createMeetingLifecycle } from "./meetings.js"
import { exportFinalizedMeeting } from "./after-finalize.js"
import { saveLiveTranscript } from "./live-transcript.js"
import { downloadTranscript, postTranscriptToWebhook } from "./exporters.js"
import {
    getPermissionStatus,
    requestPlatformPermission,
    getContentScriptStatus,
    registerContentScript,
    deregisterContentScript,
    reRegisterContentScripts,
    registerZoomRedirect,
    deregisterZoomRedirect,
    ensureMeetContentScript,
    isMeetCallUrl,
} from "./platforms.js"
import {
    applyDeferredUpdateIfIdle,
    openExtensionPopup,
    checkAndCreateAlarm,
    openSidePanel,
    showCaptureWarning
} from "./utils.js"

const meetingLifecycle = createMeetingLifecycle({ afterFinalize: exportFinalizedMeeting })

/**
 * Maps a lifecycle result to the {success, message} shape content scripts and the Meetings
 * page already branch on: a recovered Meeting reports "Recovered last meeting", anything
 * skipped reports "No recovery needed".
 * @param {LifecycleResult} result
 * @returns {ExtensionResponse}
 */
function toExtensionResponse(result) {
    if (result.outcome === "failed") return { success: false, message: result.error }
    if (result.outcome === "skipped") return { success: true, message: "No recovery needed" }
    if (result.afterFinalizeError) return { success: false, message: result.afterFinalizeError }
    return { success: true, message: "Recovered last meeting" }
}

chrome.runtime.onMessage.addListener(function (messageUnTyped, sender, sendResponse) {
    const message = /** @type {ExtensionMessage} */ (messageUnTyped)
    console.log(message.type)

    if (message.type === "live_assist" || message.type === "live_assist_preview") {
        const action = message.type === "live_assist" ? runLiveAssist : getLiveAssistPreview
        action(message.mode, sender.tab?.id).then(sendResponse)
        return true
    }

    if (message.type === "new_meeting_started") {
        // Use the capture sender, including a tab in an installed web-app window.
        // Querying the active browser tab can pick a different meeting/window.
        if (typeof sender.tab?.id === "number") {
            meetingLifecycle.meetingStarted(sender.tab.id)
        }
    }

    if (message.type === "meeting_ended") {
        meetingLifecycle.meetingEnded({ via: "message" }).then((result) => {
            sendResponse(toExtensionResponse(result))
            applyDeferredUpdateIfIdle()
        })
    }

    if (message.type === "save_live_transcript") {
        saveLiveTranscript(sender.tab?.id).then((outcome) => sendResponse({ success: true, message: outcome }))
    }

    if (message.type === "set_capture_warning") {
        showCaptureWarning(message.warning || null, sender.tab?.id)
        sendResponse({ success: true })
    }

    if (message.type === "download_transcript_at_index") {
        if ((typeof message.index === "number") && (message.index >= 0)) {
            // Download the requested item
            downloadTranscript(message.index, false)
                .then((savedMessage) => {
                    /** @type {ExtensionResponse} */
                    const response = { success: true, message: savedMessage }
                    sendResponse(response)
                })
                .catch((error) => {
                    // Fails with error codes: 009, 010
                    const parsedError = /** @type {ErrorObject} */ (error)

                    /** @type {ExtensionResponse} */
                    const response = { success: false, message: parsedError }
                    sendResponse(response)
                })
        }
        else {
            /** @type {ExtensionResponse} */
            const response = { success: false, message: { errorCode: "015", errorMessage: "Invalid index" } }
            sendResponse(response)
        }
    }

    if (message.type === "post_webhook_at_index") {
        if ((typeof message.index === "number") && (message.index >= 0)) {
            // Handle webhook retry
            postTranscriptToWebhook(message.index)
                .then(() => {
                    /** @type {ExtensionResponse} */
                    const response = { success: true }
                    sendResponse(response)
                })
                .catch(error => {
                    // Fails with error codes: 009, 010, 011, 012
                    const parsedError = /** @type {ErrorObject} */ (error)

                    console.error("Webhook retry failed:", parsedError)
                    /** @type {ExtensionResponse} */
                    const response = { success: false, message: parsedError }
                    sendResponse(response)
                })
        }
        else {
            /** @type {ExtensionResponse} */
            const response = { success: false, message: { errorCode: "015", errorMessage: "Invalid index" } }
            sendResponse(response)
        }
    }

    if (message.type === "recover_last_meeting") {
        meetingLifecycle.recover(message.recoveryContext || "meetings-page").then((result) => {
            sendResponse(toExtensionResponse(result))
            applyDeferredUpdateIfIdle()
        })
    }

    if (message.type === "get_platform_enablement_status") {
        /** @type {Platform | Platform[]} */
        let platform = message.platform || "google_meet"

        getContentScriptStatus(platform)
            .then((status) => {
                /** @type {ExtensionResponse} */
                const response = {
                    success: true,
                    message: status
                }
                sendResponse(response)
            })
            .catch((error) => {
                const parsedError = /** @type {ErrorObject} */ (error)
                /** @type {ExtensionResponse} */
                const response = { success: false, message: parsedError }
                sendResponse(response)
            })
    }

    if (message.type === "get_platform_permission_status") {
        /** @type {Platform | Platform[]} */
        let platform = message.platform || "google_meet"

        getPermissionStatus(platform)
            .then((status) => {
                /** @type {ExtensionResponse} */
                const response = {
                    success: true,
                    message: status
                }
                sendResponse(response)
            })
            .catch((error) => {
                const parsedError = /** @type {ErrorObject} */ (error)
                /** @type {ExtensionResponse} */
                const response = { success: false, message: parsedError }
                sendResponse(response)
            })
    }

    if ((message.type === "enable_platform")) {
        /** @type {Platform | Platform[]} */
        let platform = message.platform || "google_meet"

        requestPlatformPermission(platform).then(() => {
            // After permissions are granted, register both the scripts and the redirect rule for zoom
            const promises = [registerContentScript(platform)]

            const platformsArray = Array.isArray(platform) ? platform : [platform]
            const hasZoom = platformsArray.includes("zoom")

            if (hasZoom) {
                promises.push(registerZoomRedirect())
            }

            Promise.all(promises).then((results) => {
                /** @type {ExtensionResponse} */
                const response = { success: true, message: results[0] }
                sendResponse(response)
            }).catch((error) => {
                // Fails with error codes: not defined
                const parsedError = /** @type {ErrorObject} */ (error)

                /** @type {ExtensionResponse} */
                const response = { success: false, message: parsedError }
                sendResponse(response)
            })
        })
            .catch((error) => {
                // Fails with error codes: not defined
                const parsedError = /** @type {ErrorObject} */ (error)

                /** @type {ExtensionResponse} */
                const response = { success: false, message: parsedError }
                sendResponse(response)
            })
    }

    if (message.type === "disable_platform") {
        /** @type {Platform | Platform[]} */
        let platform = message.platform || "google_meet"

        // To disable, we simply unregister the content scripts and any redirect rules
        const promises = [deregisterContentScript(platform)]

        const platformsArray = Array.isArray(platform) ? platform : [platform]
        const hasZoom = platformsArray.includes("zoom")

        if (hasZoom) {
            promises.push(deregisterZoomRedirect())
        }

        Promise.all(promises).then((results) => {
            /** @type {ExtensionResponse} */
            const response = { success: true, message: results[0] }
            sendResponse(response)
        }).catch((error) => {
            const parsedError = /** @type {ErrorObject} */ (error)

            /** @type {ExtensionResponse} */
            const response = { success: false, message: parsedError }
            sendResponse(response)
        })
    }

    if (message.type === "open_popup") {
        /** @type {Platform} */

        openExtensionPopup().then((message) => {
            /** @type {ExtensionResponse} */
            const response = { success: true, message: message }
            sendResponse(response)
        }).catch((error) => {
            const parsedError = /** @type {ErrorObject} */ (error)

            /** @type {ExtensionResponse} */
            const response = { success: false, message: parsedError }
            sendResponse(response)
        })
    }

    if (message.type === "open_side_panel") {
        /** @type {Platform} */

        openSidePanel().then((message) => {
            /** @type {ExtensionResponse} */
            const response = { success: true, message: message }
            sendResponse(response)
        }).catch((error) => {
            const parsedError = /** @type {ErrorObject} */ (error)

            /** @type {ExtensionResponse} */
            const response = { success: false, message: parsedError }
            sendResponse(response)
        })
    }


    return true
})

// Finalize the live meeting if its meeting tab is closed
chrome.tabs.onRemoved.addListener(function (tabId) {
    showCaptureWarning(null, tabId)
    meetingLifecycle.meetingEnded({ via: "tab-closed", tabId }).then(() => {
        applyDeferredUpdateIfIdle()
    })
})

// Leaving the call's page takes the content script that would clear its warning with it. On a
// call's URL the content script clears it on load, as "loading" can also be a URL change within
// the page, with the warning still showing.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === "loading" && !isMeetCallUrl(tab.url)) showCaptureWarning(null, tabId)
})

// Registered content scripts have run by the time a loading tab is "complete". A URL change
// in a tab that isn't loading is navigation within the page, which runs none.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (tab.status !== "complete" || (!changeInfo.url && changeInfo.status !== "complete")) return
    ensureMeetContentScript(tabId, tab.url).catch((error) => console.error("Could not check the Meet tab:", error))
})

// Listen for extension updates
chrome.runtime.onUpdateAvailable.addListener(() => {
    // Check if there is an active meeting
    chrome.storage.local.get(["meetingTabId"], function (resultUntyped) {
        const result = /** @type {ResultLocal} */ (resultUntyped)

        if (result.meetingTabId) {
            // There is an active meeting(values: tabId or processing), defer the update
            chrome.storage.local.set({ isDeferredUpdatedAvailable: true }, function () {
                console.log("Deferred update flag set")
            })
        } else {
            // No active meeting, apply the update immediately. Meeting tab id is nullified only post meeting operations are done, so no race conditions.
            console.log("No active meeting, applying update immediately")
            chrome.runtime.reload()
        }
    })
})

// Register content scripts and Zoom redirect whenever runtime permission change—mostly serves as a backup for changes made outside the UI.
chrome.permissions.onAdded.addListener((event) => {
    // Prevent competing with explicit content script registrations
    setTimeout(() => {
        /** @type {Platform[]} */
        const platforms = ["google_meet", "teams", "zoom"]
        /** @type {Promise<any>[]} */
        const deRegisterPromises = [deregisterContentScript(platforms), deregisterZoomRedirect()]

        Promise.all(deRegisterPromises)
            .then(() => {
                console.log("De-registered all content scripts. Starting re-registration...")
                reRegisterContentScripts()
            })
            .catch((error) => console.error("Could not refresh content scripts after permission change:", error))
    }, 2000)
})


chrome.runtime.onInstalled.addListener(() => {
    // Set defaults values
    chrome.storage.sync.get(null, function (resultSyncUntyped) {
        const resultSync = /** @type {ResultSync} */ (resultSyncUntyped)

        console.log(resultSync.wantTeams)

        chrome.storage.sync.set({
            autoPostWebhookAfterMeeting: resultSync.autoPostWebhookAfterMeeting === false ? false : true,
            autoDownloadFileAfterMeeting: resultSync.autoDownloadFileAfterMeeting === false ? false : true,
            operationMode: resultSync.operationMode === "manual" ? "manual" : resultSync.operationMode === "off" ? "off" : "auto",
            hideCaptions: resultSync.hideCaptions === true ? true : false,
            webhookBodyType: resultSync.webhookBodyType === "advanced" ? "advanced" : "simple",
            wantGoogleMeet: resultSync.wantGoogleMeet === false ? false : true,
            wantTeams: resultSync.wantTeams === true ? true : false,
            wantZoom: resultSync.wantZoom === true ? true : false
        }, function () {
            // Re-register content scripts whenever extension is installed or updated, provided permissions are available. Suppress notification for silent background operation.
            reRegisterContentScripts()
        })

        checkAndCreateAlarm()
    })
})

// Recover a meeting stranded mid-transcript by a browser crash/relaunch, without waiting
// for the user to either join another meeting (which already triggers recovery, see each
// platform's content-script init) or open the Meetings page.
chrome.runtime.onStartup.addListener(() => {
    meetingLifecycle.recover("startup").then((result) => {
        if (result.outcome === "failed") console.error("Startup meeting recovery error:", result.error)
    })
})

chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_NAME) {
        console.log("Alarm triggered: Running daily check...")
        // checkPermissionsAndOpenMeetingsPage()
    }
})
