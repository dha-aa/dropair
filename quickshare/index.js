import crypto from "crypto"
import net from "net"
import os from "os"
import readline from "readline"
import { spawn, execFileSync } from "child_process"
import getCwd from "../utils/cwd.js"
import QuickShareConnection from "./connection.js"

/**
 * Makes this computer show up in Android's Quick Share sheet (same Wi-Fi only)
 * and saves received files into the folder Dropair was started in.
 */

const SERVICE_TYPE = "_FC9F5ED42C8A._tcp"
const DEVICE_TYPE_LAPTOP = 3
const CONSENT_TIMEOUT_MS = 60_000

const log = (msg) => console.log(`[Quick Share] ${msg}`)

function urlSafeBase64(buf) {
    return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function deviceName() {
    if (process.platform === "darwin") {
        try {
            return execFileSync("scutil", ["--get", "ComputerName"], { encoding: "utf8" }).trim()
        } catch { /* fall through to hostname */ }
    }
    return os.hostname().replace(/\.local$/, "")
}

function serviceName() {
    const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
    const endpointId = Array.from(crypto.randomBytes(4), (b) => alphabet.charCodeAt(b % alphabet.length))
    // PCP byte, 4-byte endpoint id, service id hash (SHA256("NearbySharing")), 2 reserved bytes.
    return urlSafeBase64(Buffer.from([0x23, ...endpointId, 0xfc, 0x9f, 0x5e, 0, 0]))
}

function endpointInfo(name) {
    const nameBytes = Buffer.from(name, "utf8").subarray(0, 255)
    return Buffer.concat([
        Buffer.from([DEVICE_TYPE_LAPTOP << 1]), // version 0, visible
        crypto.randomBytes(16),
        Buffer.from([nameBytes.length]),
        nameBytes,
    ])
}

/** Advertises the receiver over mDNS using the OS's own tools (no extra packages). */
function advertise(port, name) {
    const txt = `n=${urlSafeBase64(endpointInfo(name))}`
    const instance = serviceName()
    const [cmd, args] = process.platform === "darwin"
        ? ["dns-sd", ["-R", instance, SERVICE_TYPE, "local", String(port), txt]]
        : ["avahi-publish-service", [instance, SERVICE_TYPE, String(port), txt]]

    const child = spawn(cmd, args, { stdio: "ignore" })
    child.on("error", () => log(`Could not run ${cmd}, so this computer won't be visible to phones.`))

    const stop = () => child.kill()
    process.on("exit", stop)
    // SIGHUP: the terminal window was closed.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
        process.once(signal, () => {
            stop()
            process.exit(0)
        })
    }
}

function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`
    const units = ["KB", "MB", "GB"]
    let size = bytes / 1024
    let unit = 0
    while (size >= 1024 && unit < units.length - 1) {
        size /= 1024
        unit++
    }
    return `${size.toFixed(1)} ${units[unit]}`
}

// One prompt at a time, even if two phones send at once.
let consentQueue = Promise.resolve()

function askConsent({ device, pin, files }) {
    const ask = () => new Promise((resolve) => {
        if (!process.stdin.isTTY) {
            log(`Rejected a transfer from ${device}: no terminal to confirm it in.`)
            return resolve(false)
        }

        console.log(`\n[Quick Share] ${device} wants to send:`)
        for (const file of files) console.log(`    ${file.name} (${formatSize(file.size)})`)
        console.log(`  PIN: ${pin}  (check it matches the one on the phone)`)

        const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
        const timer = setTimeout(() => {
            rl.close()
            log("No answer, transfer declined.")
            resolve(false)
        }, CONSENT_TIMEOUT_MS)

        rl.question("  Accept? [y/N] ", (answer) => {
            clearTimeout(timer)
            rl.close()
            resolve(/^y(es)?$/i.test(answer.trim()))
        })
    })

    const result = consentQueue.then(ask)
    consentQueue = result.catch(() => {})
    return result
}

export default function startQuickShare() {
    const name = deviceName()

    const server = net.createServer((socket) => {
        socket.setNoDelay(true)
        new QuickShareConnection(socket, {
            dir: getCwd(),
            askConsent,
            log,
        })
    })

    server.on("error", (err) => log(`Receiver stopped: ${err.message}`))
    server.listen(0, () => {
        advertise(server.address().port, name)
        log(`Visible as "${name}" to Android phones on this Wi-Fi.`)
        log(`Files will be saved in ${getCwd()}`)
        log("On the phone: Share > Quick Share > pick this computer. Not listed? Turn off \"Share with Apple devices\" in its Quick Share settings.")
    })

    return server
}
