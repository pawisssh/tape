// @ts-check

// The live file: the transcript of the live meeting, kept up to date in the chosen save
// folder while the meeting runs, and completed when it ends (see GLOSSARY.md). Only a folder
// the user picked can be updated in place — chrome.downloads can only add whole files — so
// without one the transcript is saved at the end of the meeting, as before.

import { getWords } from "../obsidian/dictionary.js"
import { applyDictionaryReplacements, getChatSection, getTranscriptString } from "./utils.js"
import { getTranscriptFilename } from "./exporters.js"
import { getLiveFile, getWritableSaveFolder, setLiveFile, uniqueName } from "./save-folder.js"

// One write at a time, so an update still in flight can't land after the final one.
/** @type {Promise<unknown>} */
let queue = Promise.resolve()

/**
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function enqueue(task) {
    const run = queue.then(task)
    queue = run.catch(() => { })
    return run
}

/**
 * Adds to the transcript in `text` without touching the rest, so notes the user typed into
 * the file are kept. Best effort: an editor saving during an update can still lose them. Only the block still being spoken is replaced, since
 * Meet keeps correcting it.
 * @param {string} text the file as it is now
 * @param {string} pending the still-being-spoken block as last written, "" if none
 * @param {string} added finished blocks, then the block being spoken now
 * @returns {string}
 */
export function updateTranscriptText(text, pending, added) {
    const at = pending ? text.lastIndexOf(pending) : -1
    if (at === -1) return text + added
    return text.slice(0, at) + added + text.slice(at + pending.length)
}

/**
 * @param {any} folder FileSystemDirectoryHandle
 * @param {LiveFile | undefined} record
 * @param {string} meetingStartTimestamp
 * @returns {Promise<any>} this meeting's FileSystemFileHandle, or null if there is none in
 * `folder`: not created yet, another folder was picked, or the user moved or deleted it
 */
async function findLiveFile(folder, record, meetingStartTimestamp) {
    if (record?.meetingStartTimestamp !== meetingStartTimestamp) return null
    const path = await folder.resolve(record.file)
    if (!path) return null
    try {
        return await folder.getFileHandle(path[path.length - 1])
    } catch (err) {
        if (/** @type {any} */ (err)?.name === "NotFoundError") return null
        throw err
    }
}

/**
 * @param {any} file FileSystemFileHandle
 * @param {string} pending
 * @param {string} added
 */
async function updateFile(file, pending, added) {
    const text = await (await file.getFile()).text()
    const writable = await file.createWritable()
    await writable.write(updateTranscriptText(text, pending, added))
    await writable.close()
}

/**
 * Brings the live file up to date with the live meeting in storage, creating it on the first
 * caption.
 * @param {number | undefined} tabId the tab asking; only the meeting tab's meeting is written
 * @returns {Promise<LiveFileOutcome>}
 */
export function saveLiveTranscript(tabId) {
    return enqueue(/** @returns {Promise<LiveFileOutcome>} */ async () => {
        const live = /** @type {ResultLocal} */ (await chrome.storage.local.get([
            "meetingTabId", "meetingSoftware", "meetingTitle", "meetingStartTimestamp",
            "transcript", "pendingTranscriptBlock", "lastFinalizedMeetingStartTimestamp",
        ]))
        const start = live.meetingStartTimestamp
        if (!start || live.meetingTabId !== tabId || start === live.lastFinalizedMeetingStartTimestamp) return "skipped"

        const { autoDownloadFileAfterMeeting } = await chrome.storage.sync.get(["autoDownloadFileAfterMeeting"])
        if (autoDownloadFileAfterMeeting === false) return "skipped"

        const folder = await getWritableSaveFolder()
        if (typeof folder === "string") return /** @type {LiveFileOutcome} */ (folder)

        const words = await getWords()
        const transcript = applyDictionaryReplacements(live.transcript || [], words)
        const pending = live.pendingTranscriptBlock
            ? getTranscriptString(applyDictionaryReplacements([live.pendingTranscriptBlock], words))
            : ""

        const record = await getLiveFile()
        let file = await findLiveFile(folder, record, start)
        const written = file ? record : { blockCount: 0, pending: "" }
        const added = getTranscriptString(transcript.slice(written.blockCount)) + pending
        if (added === written.pending) return "saved"

        if (!file) {
            const filename = await getTranscriptFilename({
                meetingSoftware: live.meetingSoftware,
                meetingTitle: live.meetingTitle,
                meetingStartTimestamp: start,
                meetingEndTimestamp: new Date().toISOString(),
                transcript, chatMessages: [], webhookPostStatus: "new",
            })
            file = await folder.getFileHandle(await uniqueName(folder, filename), { create: true })
        }
        await updateFile(file, written.pending, added)
        await setLiveFile({ meetingStartTimestamp: start, file, blockCount: transcript.length, pending })
        return "saved"
    }).catch((err) => {
        console.error("Could not update the live transcript file:", err)
        return "unavailable"
    })
}

/**
 * Completes the live file of a meeting that was just finalized: the last blocks, then the
 * chat messages.
 * @param {Meeting} meeting
 * @returns {Promise<boolean>} false if it has no live file that can be completed, in which
 * case the whole transcript still needs saving
 */
export function finishLiveTranscript(meeting) {
    return enqueue(async () => {
        const record = await getLiveFile()
        if (record?.meetingStartTimestamp !== meeting.meetingStartTimestamp) return false
        const folder = await getWritableSaveFolder()
        if (typeof folder === "string") return false
        const file = await findLiveFile(folder, record, meeting.meetingStartTimestamp)
        if (!file) return false

        const added = getTranscriptString(meeting.transcript.slice(record.blockCount)) + getChatSection(meeting.chatMessages)
        if (added !== record.pending) await updateFile(file, record.pending, added)
        return true
    }).catch((err) => {
        console.error("Could not complete the live transcript file:", err)
        return false
    })
}
