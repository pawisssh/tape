// @ts-check

// The live file: the transcript of the live meeting, kept up to date in the chosen save
// folder while the meeting runs, and completed when it ends (see GLOSSARY.md). Only a folder
// the user picked can be updated in place — chrome.downloads can only add whole files — so
// without one the transcript is saved at the end of the meeting, as before.

import { getWords } from "../obsidian/dictionary.js"
import { applyDictionaryReplacements, escapeRegExp, getChatSection, getTranscriptString } from "./utils.js"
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
 * Finds the last place `block` was written in `text`. Editors may change line endings, or trim
 * spaces and empty lines at the end, when the user saves the file, so those don't count.
 * @param {string} text
 * @param {string} block
 * @returns {{ start: number, end: number } | null}
 */
function findBlock(text, block) {
    if (!block.trim()) return null
    const lines = block.trimEnd().split("\n").map((line) => escapeRegExp(line.trimEnd()))
    const pattern = new RegExp(`${lines.join("[ \\t]*\\r?\\n")}[ \\t]*(?:(?:\\r?\\n){1,2}|$)`, "g")
    const match = [...text.matchAll(pattern)].pop()
    return match ? { start: match.index, end: match.index + match[0].length } : null
}

/**
 * Adds to the transcript in `text` without touching the rest, so notes the user typed into
 * the file are kept. Best effort: an editor saving during an update can still lose them. Only
 * the block still being spoken is replaced, since Meet keeps correcting it.
 * @param {string} text the file as it is now
 * @param {string} pending the still-being-spoken block as last written, "" if none
 * @param {string} added finished blocks, then the block being spoken now
 * @returns {string}
 */
export function updateTranscriptText(text, pending, added) {
    const found = findBlock(text, pending)
    if (found) return text.slice(0, found.start) + added + text.slice(found.end)
    // An empty line between blocks, also when an editor trimmed the end of the file
    const gap = !text || /\n\r?\n$/.test(text) ? "" : text.endsWith("\n") ? "\n" : "\n\n"
    return text + gap + added
}

/**
 * What the file holds. An update that was interrupted left `record.next`, and only the file
 * itself tells whether that update made it.
 * @param {any} file FileSystemFileHandle
 * @param {LiveFile} record
 * @returns {Promise<{ blockCount: number, pending: string }>}
 */
async function getWritten(file, record) {
    if (!record.next) return record
    const text = await (await file.getFile()).text()
    return findBlock(text, record.next.added) ? record.next : record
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
        const written = file && record ? await getWritten(file, record) : { blockCount: 0, pending: "" }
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
        const next = { blockCount: transcript.length, pending }
        // Noted before writing, so an update interrupted halfway isn't written twice
        await setLiveFile({ meetingStartTimestamp: start, file, blockCount: written.blockCount, pending: written.pending, next: { ...next, added } })
        await updateFile(file, written.pending, added)
        await setLiveFile({ meetingStartTimestamp: start, file, ...next })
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

        const written = await getWritten(file, record)
        const added = getTranscriptString(meeting.transcript.slice(written.blockCount)) + getChatSection(meeting.chatMessages)
        if (added !== written.pending) await updateFile(file, written.pending, added)
        return true
    }).catch((err) => {
        console.error("Could not complete the live transcript file:", err)
        return false
    })
}
