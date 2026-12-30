import crypto from "crypto"
import os from "os"
import { execFileSync } from "child_process"

/** The "endpoint info" with which Quick Share devices introduce themselves. */

const DEVICE_TYPE_LAPTOP = 3
const HIDDEN = 0x10
const QR_CODE_RECORD = 1

/** Drops characters that could move the cursor, hide text or reverse it in the terminal. */
export function cleanText(text) {
    return String(text || "").replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, "")
}

/** This computer's name, as shown on phones. */
export function computerName() {
    if (process.platform === "darwin") {
        try {
            return execFileSync("scutil", ["--get", "ComputerName"], { encoding: "utf8" }).trim()
        } catch { /* fall through to hostname */ }
    }
    return os.hostname().replace(/\.local$/, "")
}

export function randomEndpointId() {
    const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
    return Array.from(crypto.randomBytes(4), (b) => alphabet[b % alphabet.length]).join("")
}

// 1 byte version, visibility and device type, 16 random bytes, 1 byte name length, name.
export function encodeEndpointInfo(name) {
    const nameBytes = Buffer.from(name, "utf8").subarray(0, 255)
    return Buffer.concat([
        Buffer.from([DEVICE_TYPE_LAPTOP << 1]), // version 0, visible
        crypto.randomBytes(16),
        Buffer.from([nameBytes.length]),
        nameBytes,
    ])
}

/** @returns {{ name?: string, qrData?: Buffer }} hidden devices have no name */
export function parseEndpointInfo(info) {
    if (!info || info.length < 17) return {}
    let pos = 17
    let name
    if (!(info[0] & HIDDEN)) {
        const end = 18 + info[17]
        if (!(info.length >= end)) return {}
        name = cleanText(info.subarray(18, end).toString("utf8"))
        pos = end
    }

    // Then records of 1 byte type, 1 byte length, value.
    let qrData
    while (pos + 2 <= info.length) {
        const end = pos + 2 + info[pos + 1]
        if (info[pos] === QR_CODE_RECORD && end <= info.length) qrData = info.subarray(pos + 2, end)
        pos = end
    }
    return { name, qrData }
}
