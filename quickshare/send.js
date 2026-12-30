import fs from "fs"
import net from "net"
import path from "path"
import readline from "readline"
import createLink from "./link.js"
import OutgoingConnection from "./outgoing.js"
import { browse } from "./mdns.js"
import { cleanText, computerName, parseEndpointInfo } from "./endpoint.js"
import { formatSize } from "./prompt.js"
import { renderQrCode } from "./qr.js"

/** The `dropair send` command: sends files to a phone that is on its Receive page or scans the QR code. */

const CONNECT_TIMEOUT_MS = 10_000
const HINT_AFTER_MS = 30_000
const PROGRESS_EVERY_MS = 200

// Lets the phone show the right icon and put photos and videos in the gallery.
const MIME_TYPES = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic", heif: "image/heif", bmp: "image/bmp",
    mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska", webm: "video/webm", avi: "video/x-msvideo", "3gp": "video/3gpp",
    mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", flac: "audio/flac", ogg: "audio/ogg", opus: "audio/ogg",
    pdf: "application/pdf", txt: "text/plain", csv: "text/csv", html: "text/html", json: "application/json", zip: "application/zip", epub: "application/epub+zip",
    doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    apk: "application/vnd.android.package-archive",
}

const log = (msg) => console.log(`[Quick Share] ${msg}`)

export function describeFile(filePath) {
    let stats
    try {
        stats = fs.statSync(filePath)
        fs.accessSync(filePath, fs.constants.R_OK)
    } catch (err) {
        throw new Error(err.code === "ENOENT" ? `No such file: ${filePath}` : `Can't read ${filePath}: ${err.message}`)
    }
    if (stats.isDirectory()) throw new Error(`${filePath} is a folder. Send files, or make a zip of it first.`)
    if (!stats.isFile()) throw new Error(`${filePath} is not a regular file.`)

    return {
        path: filePath,
        // These characters are not allowed in Android file names.
        name: cleanText(path.basename(filePath)).normalize("NFC").replace(/[/\\?%*:|"<>=]/g, "_"),
        size: stats.size,
        mimeType: MIME_TYPES[path.extname(filePath).slice(1).toLowerCase()] || "application/octet-stream",
    }
}

/** The name to show for a device, unless it is this computer, which can be receiving meanwhile. */
export function nameOfOther({ endpointInfo }) {
    const { name } = parseEndpointInfo(endpointInfo)
    return name === computerName() ? undefined : name
}

/**
 * A phone that scanned the code is chosen right away. One that is merely
 * visible could be anybody's, so that takes a key press.
 */
export function findPhone(link, { input = process.stdin, print = log } = {}) {
    return new Promise((resolve, reject) => {
        const visible = new Map() // id -> device, in the order found; without an address while it is gone
        const lines = input.isTTY && readline.createInterface({ input })
        const hint = setTimeout(() => {
            if (!visible.size) print("No phone yet. Is it on the same Wi-Fi as this computer? Keep Quick Share open on its Receive page.")
        }, HINT_AFTER_MS)

        const finish = () => {
            clearTimeout(hint)
            stop()
            if (lines) lines.close()
        }

        const stop = browse({
            onDevice: (device) => {
                const scannedBy = link.match(device.endpointInfo)
                if (scannedBy) {
                    finish()
                    return resolve({ ...device, name: scannedBy, scanned: true })
                }
                const name = nameOfOther(device)
                if (!name) return
                const isNew = !visible.has(device.id)
                visible.set(device.id, { ...device, name })
                if (!isNew || !lines) return
                print(visible.size === 1
                    ? `Found ${name}. Press Enter to send to it.`
                    : `Also found ${name}. Type a number and press Enter: ${[...visible.values()].map((phone, i) => `${i + 1} = ${phone.name}`).join(", ")}`)
            },
            onGone: (id) => {
                if (visible.has(id)) visible.set(id, { name: visible.get(id).name })
            },
            onStop: (reason) => {
                finish()
                reject(new Error(`can't look for phones: ${reason}`))
            },
        })

        if (lines) lines.on("line", (line) => {
            const phones = [...visible.values()]
            const phone = phones[line.trim() ? Number(line) - 1 : phones.length === 1 ? 0 : -1]
            if (!phone) return
            if (!phone.host) return print(`${phone.name} is no longer visible. Open Quick Share on its Receive page again.`)
            finish()
            resolve(phone)
        })
    })
}

/** @param {string} app what has to be allowed to use the local network */
export function connect({ host, port, name }, app = "this terminal") {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host, port, family: 4 })
        const timer = setTimeout(() => socket.destroy(new Error("no answer")), CONNECT_TIMEOUT_MS)
        socket.once("error", (err) => {
            clearTimeout(timer)
            const blocked = process.platform === "darwin" && err.code === "EHOSTUNREACH"
            reject(new Error(`can't connect to ${name}: ${err.message}${blocked ? ". Allow ${app} in System Settings > Privacy & Security > Local Network." : ""}`))
        })
        socket.once("connect", () => {
            clearTimeout(timer)
            socket.removeAllListeners("error")
            socket.setNoDelay(true)
            resolve(socket)
        })
    })
}

function progressLine(total) {
    let start
    let shown = 0
    return (sent) => {
        const now = Date.now()
        start ??= now
        if (!process.stdout.isTTY || (now - shown < PROGRESS_EVERY_MS && sent < total)) return
        shown = now
        const speed = now > start ? `  ${formatSize(Math.round(sent / (now - start) * 1000))}/s` : ""
        const percent = total ? Math.floor(sent / total * 100) : 100
        process.stdout.write(`\r\x1b[K  ${percent}%  ${formatSize(sent)} of ${formatSize(total)}${speed}${sent === total ? "\n" : ""}`)
    }
}

export default async function sendFiles(paths) {
    process.exitCode = 1 // until everything was sent, also for Ctrl+C
    try {
        if (!paths.length) throw new Error("which files? For example: dropair send photo.jpg movie.mp4")
        const files = paths.map(describeFile)
        const total = files.reduce((sum, file) => sum + file.size, 0)
        const link = createLink()

        console.log(renderQrCode(link.url))
        log(`Sending ${files.length === 1 ? files[0].name : `${files.length} files`} (${formatSize(total)}).`)
        log("On the phone, open Quick Share > Receive, or scan the code with its camera.")

        const phone = await findPhone(link)
        const connection = new OutgoingConnection(await connect(phone), {
            name: computerName(),
            files,
            qrPrivateKey: phone.scanned ? link.privateKey : undefined,
            onAsked: (pin) => log(`Accept it on ${phone.name}. PIN: ${pin}`),
            onProgress: progressLine(total),
        })
        const confirmed = await connection.finished
        log(confirmed ? `Sent to ${phone.name}.` : `Everything was sent, but ${phone.name} didn't confirm it. Check the files there.`)
        process.exitCode = 0
    } catch (err) {
        if (process.stdout.isTTY) process.stdout.write("\r\x1b[K")
        log(`Not sent: ${err.message}`)
    }
}
