import os from "os"
import readline from "readline"
import { execFileSync } from "child_process"
import createLink from "./link.js"
import OutgoingConnection from "./outgoing.js"
import QuickShareConnection from "./connection.js"
import { browse } from "./mdns.js"
import { computerName } from "./endpoint.js"
import { connect, describeFile, nameOfOther } from "./send.js"
import { listen } from "./index.js"

/**
 * What the Mac app (mac/) runs: the same transfers, with one JSON object per line
 * on stdout and stdin instead of a terminal.
 *
 *   node app.js receive FOLDER   runs until stdin closes
 *   node app.js send FILE...     one process per transfer
 */

const ANSWER_TIMEOUT_MS = 60_000
const PROGRESS_EVERY_MS = 100
const APP = "DropAir"

const tell = (event, data) => process.stdout.write(`${JSON.stringify({ event, ...data })}\n`)

/** @param {Record<string, (message: object) => void>} handlers by the message's "do" */
function onCommand(handlers) {
    const lines = readline.createInterface({ input: process.stdin })
    lines.on("line", (line) => {
        const message = JSON.parse(line)
        handlers[message.do]?.(message)
    })
    lines.on("close", () => process.exit()) // the app is gone
    process.stdout.on("error", () => process.exit())
}

function progress(total, report) {
    let shown = 0
    return (bytes) => {
        if (bytes && bytes < total && Date.now() - shown < PROGRESS_EVERY_MS) return
        shown = Date.now()
        report({ bytes, total })
    }
}

/**
 * Whether the phone is the one whose hotspot this computer uses. Any device can call itself
 * anything, but others on the network can't have the address of the hotspot.
 */
function isOurHotspot({ localAddress = "", remoteAddress = "" }) {
    const [ours, theirs] = [localAddress, remoteAddress].map((address) => address.replace(/^::ffff:/, ""))
    const [network] = Object.entries(os.networkInterfaces()).find(([, addresses]) => addresses.some(({ address }) => address === ours)) || []
    if (!network) return false
    try {
        const route = execFileSync("route", ["-n", "get", "-ifscope", network, "default"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        return route.match(/gateway: (\S+)/)?.[1] === theirs
    } catch {
        return false // no way out through this network
    }
}

function receive(dir) {
    const transfers = new Map() // id -> { connection, answer }
    let lastId = 0

    function ask(id, transfer, { device, pin, files, signal }) {
        return new Promise((resolve) => {
            if (signal.aborted) return resolve(false)
            const answer = (accepted) => {
                clearTimeout(timer)
                signal.removeEventListener("abort", decline)
                transfer.answer = undefined
                if (!accepted) tell("over", { id })
                resolve(accepted)
            }
            const decline = () => answer(false)
            const timer = setTimeout(decline, ANSWER_TIMEOUT_MS)
            signal.addEventListener("abort", decline)
            transfer.answer = answer
            tell("request", { id, device, pin, files, hotspot: isOurHotspot(transfer.connection.socket) })
        })
    }

    onCommand({
        answer: ({ id, accept }) => transfers.get(id)?.answer?.(accept === true),
        cancel: ({ id }) => transfers.get(id)?.connection.cancel(),
    })

    let queue = Promise.resolve() // one question at a time, even if several phones send at once
    listen({
        onReady: (name) => tell("ready", { name }),
        onStop: (message) => {
            tell("stopped", { message })
            process.exitCode = 1
            process.stdout.write("", () => process.exit())
        },
        onPhone: (socket) => {
            const id = ++lastId
            const transfer = {}
            transfers.set(id, transfer)
            socket.once("close", () => transfers.delete(id))
            transfer.connection = new QuickShareConnection(socket, {
                dir,
                log: () => {},
                askConsent: (request) => {
                    const total = request.files.reduce((sum, file) => sum + file.size, 0)
                    transfer.showProgress = progress(total, (state) => tell("progress", { id, ...state }))
                    const answer = queue.then(() => ask(id, transfer, request))
                    queue = answer.catch(() => {})
                    return answer
                },
                onProgress: (bytes) => transfer.showProgress(bytes),
                onSaved: (path) => tell("saved", { id, path }),
                onProblem: (message) => tell("failed", { id, message }),
            })
        },
    })
}

async function send(paths) {
    let choose = () => {}
    let cancel = () => process.exit()
    onCommand({ choose: ({ phone }) => choose(phone), cancel: () => cancel() })

    try {
        const files = paths.map(describeFile)
        const total = files.reduce((sum, file) => sum + file.size, 0)
        const link = createLink()

        const phone = await new Promise((resolve, reject) => {
            const visible = new Map() // id -> device
            const show = () => tell("phones", { phones: [...visible.values()].map(({ id, name }) => ({ id, name })) })
            const found = (device) => {
                stop()
                resolve(device)
            }
            choose = (id) => visible.has(id) && found(visible.get(id))

            tell("searching", { link: link.url })
            const stop = browse({
                onDevice: (device) => {
                    // A phone that scanned the code is the right one. Others need a click: they could be anybody's.
                    const scannedBy = link.match(device.endpointInfo)
                    if (scannedBy) return found({ ...device, name: scannedBy, scanned: true })
                    const name = nameOfOther(device)
                    if (!name) return
                    visible.set(device.id, { ...device, name })
                    show()
                },
                onGone: (id) => visible.delete(id) && show(),
                onStop: (reason) => reject(new Error(`can't look for phones: ${reason}`)),
            })
        })

        choose = () => {}
        tell("connecting", { device: phone.name })
        const connection = new OutgoingConnection(await connect(phone, APP), {
            name: computerName(),
            files,
            qrPrivateKey: phone.scanned ? link.privateKey : undefined,
            onAsked: (pin) => tell("asked", { pin }),
            onProgress: progress(total, (state) => tell("progress", state)),
        })
        cancel = () => {
            connection.socket.once("close", () => process.exit())
            connection.cancel()
        }
        tell("sent", { confirmed: await connection.finished })
        process.exitCode = 0
    } catch (err) {
        tell("failed", { message: err.message })
        process.exitCode = 1
    }
    process.stdout.write("", () => process.exit())
}

const [mode, ...args] = process.argv.slice(2)
if (mode === "receive") receive(args[0])
else send(args)
