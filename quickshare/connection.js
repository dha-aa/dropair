import crypto from "crypto"
import fs from "fs"
import path from "path"
import { encode, decode } from "./protobuf.js"
import { cleanText, parseEndpointInfo } from "./endpoint.js"
import Channel, {
    CONNECTION_REQUEST, CONNECTION_RESPONSE, KEEP_ALIVE,
    UKEY_CLIENT_INIT, UKEY_SERVER_INIT, UKEY_CLIENT_FINISH, P256_SHA512, NEXT_PROTOCOL,
    INTRODUCTION, RESPONSE, PAIRED_KEY_ENCRYPTION, PAIRED_KEY_RESULT, CANCEL,
    ACCEPT, REJECT, UNSUPPORTED_ATTACHMENT_TYPE,
    sharingFrame, connectionResponseFrame, pairedKeyEncryptionFrame, pairedKeyResultFrame,
} from "./channel.js"

/** One incoming Quick Share transfer: the phone connects, so we are the "server". */

const MAX_NAME_BYTES = 255

function responseFrame(status) {
    return sharingFrame([[1, "varint", RESPONSE], [3, "bytes", encode([[1, "varint", status]])]])
}

/**
 * Keeps only the final file name: no directories or path tricks, and no
 * leading dots, so a received file is never hidden.
 */
function safeFileName(name) {
    const base = path.posix.basename(String(name || "").replace(/\\/g, "/"))
    return cleanText(base).replace(/^[\s.]+/, "").trim() || "file"
}

function shorten(text, maxBytes) {
    const chars = [...text.slice(0, maxBytes)]
    while (Buffer.byteLength(chars.join("")) > maxBytes) chars.pop()
    return chars.join("")
}

/** Creates a new file, numbering the name while it is taken. Never opens an existing file. */
function createFile(dir, name) {
    const ext = path.extname(name).length <= 20 ? path.extname(name) : ""
    const stem = name.slice(0, name.length - ext.length)
    for (let i = 0; ; i++) {
        const ending = (i ? ` (${i})` : "") + ext
        const filePath = path.join(dir, shorten(stem, MAX_NAME_BYTES - Buffer.byteLength(ending)) + ending)
        try {
            return { filePath, fd: fs.openSync(filePath, "wx") }
        } catch (err) {
            if (err.code !== "EEXIST") throw err
        }
    }
}

// Files that are not completely on disk yet. Removed if the program stops now.
const unfinishedFiles = new Set()
process.on("exit", () => {
    for (const filePath of unfinishedFiles) fs.rmSync(filePath, { force: true })
})

function timestampName() {
    const d = new Date()
    const pad = (n) => String(n).padStart(2, "0")
    return `Quick Share ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}.txt`
}

export default class QuickShareConnection extends Channel {
    /**
     * @param {import("net").Socket} socket
     * @param {object} options
     * @param {string} options.dir where files are saved
     * @param {(request: object) => Promise<boolean>} options.askConsent
     * @param {(message: string) => void} options.log
     * @param {(receivedBytes: number) => void} [options.onProgress]
     * @param {(filePath: string) => void} [options.onSaved] called for every file
     * @param {(message: string) => void} [options.onProblem] why it ended early
     */
    constructor(socket, { dir, askConsent, log, onProgress = () => {}, onSaved = () => {}, onProblem = () => {}, ...options }) {
        super(socket, options)
        this.dir = dir
        this.askConsent = askConsent
        this.log = log
        this.onProgress = onProgress
        this.onSaved = onSaved
        this.onProblem = onProblem
        this.receivedBytes = 0

        this.state = "connectionRequest"
        this.deviceName = "Unknown device"
        this.files = new Map() // payload id -> { name, filePath, size, received, stream, complete }, until saved
        this.blocked = new Set() // files whose disk writes are behind; the socket is paused meanwhile
        this.consent = new AbortController() // aborted when the connection ends
    }

    // ---- how it can end ----

    /** Only while receiving: before that, the phone may have nothing to say. */
    isWaiting() {
        return this.state === "receiving" && this.blocked.size === 0
    }

    problem(message) {
        this.log(message)
        this.onProblem(message)
    }

    everythingArrived() {
        return this.state === "receiving" && [...this.files.values()].every((file) => file.complete)
    }

    onPhoneLeft() {
        if (this.closed) return
        const incomplete = !this.everythingArrived()
        this.disconnect()
        if (this.state === "receiving" && incomplete) {
            this.problem(`${this.deviceName} disconnected before everything arrived. Unfinished files were removed.`)
        } else if (this.state === "waitingForConsent") {
            this.problem(`${this.deviceName} disconnected`)
        }
    }

    onSocketError(err) {
        // Once everything has arrived, how the phone hangs up doesn't matter.
        if (!this.everythingArrived()) this.fail(err)
    }

    onFailed(err) {
        this.problem(`Transfer from ${this.deviceName} failed: ${err.message}`)
    }

    cleanup() {
        super.cleanup()
        this.consent.abort()

        // onFileClosed() deletes these. Complete files are left to finish writing.
        for (const file of this.files.values()) {
            if (!file.complete) file.stream?.destroy()
        }
    }

    // ---- handshake ----

    handleHandshake(frame) {
        switch (this.state) {
            case "connectionRequest": return this.onConnectionRequest(decode(frame))
            case "ukeyClientInit": return this.onUkeyClientInit(frame)
            case "ukeyClientFinish": return this.onUkeyClientFinish(frame)
            case "connectionResponse": return this.onConnectionResponse(decode(frame))
        }
    }

    onConnectionRequest(frame) {
        const v1 = frame.message(2)
        if (v1?.int(1) !== CONNECTION_REQUEST) throw new Error("Expected a connection request")
        this.deviceName = parseEndpointInfo(v1.message(2)?.bytes(6)).name || this.deviceName
        this.state = "ukeyClientInit"
    }

    onUkeyClientInit(raw) {
        const msg = decode(raw)
        if (msg.int(1) !== UKEY_CLIENT_INIT) throw new Error("Expected UKEY2 client init")

        const init = msg.message(2)
        if (init.int(1) !== 1 || init.bytes(2)?.length !== 32) throw new Error("Bad UKEY2 client init")
        if (init.string(4) !== NEXT_PROTOCOL) throw new Error("Unsupported next protocol")

        const commitment = init.messages(3).find((c) => c.int(1) === P256_SHA512)
        if (!commitment) throw new Error("Peer does not support P-256")
        this.commitment = Buffer.from(commitment.bytes(2))
        this.clientInitRaw = Buffer.from(raw)

        const serverInit = encode([
            [1, "varint", 1],
            [2, "bytes", crypto.randomBytes(32)],
            [3, "varint", P256_SHA512],
            [4, "bytes", this.createKeyPair()],
        ])
        this.serverInitRaw = encode([[1, "varint", UKEY_SERVER_INIT], [2, "bytes", serverInit]])
        this.sendRaw(this.serverInitRaw)
        this.state = "ukeyClientFinish"
    }

    onUkeyClientFinish(raw) {
        const msg = decode(raw)
        if (msg.int(1) !== UKEY_CLIENT_FINISH) throw new Error("Expected UKEY2 client finish")

        const hash = crypto.createHash("sha512").update(raw).digest()
        if (hash.length !== this.commitment.length || !crypto.timingSafeEqual(hash, this.commitment)) {
            throw new Error("UKEY2 commitment mismatch")
        }

        this.deriveKeys("server", msg.message(2).message(1), this.clientInitRaw, this.serverInitRaw)
        this.state = "connectionResponse"
    }

    onConnectionResponse(frame) {
        const type = frame.message(2)?.int(1)
        if (type === KEEP_ALIVE) return
        if (type !== CONNECTION_RESPONSE) throw new Error("Expected a connection response")

        this.sendRaw(connectionResponseFrame())
        this.startEncryption()
        this.sendSharingFrame(pairedKeyEncryptionFrame())
        this.state = "pairedKeyEncryption"
    }

    onBytes(id, payload) {
        // Shared text arrives as a BYTES payload announced in the introduction.
        if (this.files.has(id)) return this.writeTextPayload(id, payload)
        super.onBytes(id, payload)
    }

    onSharingFrame(v1) {
        const type = v1.int(1)
        if (type === CANCEL) {
            this.disconnect()
            return this.problem(`${this.deviceName} cancelled the transfer`)
        }

        if (this.state === "pairedKeyEncryption" && type === PAIRED_KEY_ENCRYPTION) {
            this.sendSharingFrame(pairedKeyResultFrame())
            this.state = "pairedKeyResult"
        } else if (this.state === "pairedKeyResult" && type === PAIRED_KEY_RESULT) {
            this.state = "introduction"
        } else if (this.state === "introduction" && type === INTRODUCTION) {
            this.onIntroduction(v1.message(2))
        }
    }

    onIntroduction(intro) {
        clearTimeout(this.handshakeTimer)
        for (const meta of intro.messages(1)) {
            this.files.set(meta.bigint(3), { name: safeFileName(meta.string(1)), size: meta.int(4), received: 0 })
        }

        // Plain text and links are saved as a .txt file.
        for (const meta of intro.messages(2)) {
            this.files.set(meta.bigint(4), { name: timestampName(), size: meta.int(5), received: 0, text: true })
        }

        if (this.files.size === 0) {
            this.sendSharingFrame(responseFrame(UNSUPPORTED_ATTACHMENT_TYPE))
            return this.disconnect()
        }

        this.state = "waitingForConsent"
        const items = [...this.files.values()].map(({ name, size }) => ({ name, size }))

        const request = { device: this.deviceName, pin: this.pin, files: items, signal: this.consent.signal }
        this.askConsent(request).then((accepted) => {
            if (this.closed) return
            if (!accepted) {
                this.sendSharingFrame(responseFrame(REJECT))
                return this.disconnect()
            }
            this.acceptTransfer()
        }).catch((err) => this.fail(err))
    }

    acceptTransfer() {
        this.state = "receiving"
        this.sendSharingFrame(responseFrame(ACCEPT))
        this.log(`Receiving ${this.files.size} file(s) from ${this.deviceName}...`)
    }

    // ---- saving files ----

    openFile(id, file) {
        const { filePath, fd } = createFile(this.dir, file.name)
        unfinishedFiles.add(filePath)
        file.filePath = filePath
        file.stream = fs.createWriteStream(null, { fd })
        file.stream.on("error", (err) => {
            file.error = err
            if (this.closed) this.problem(`${path.basename(filePath)} could not be saved: ${err.message}`)
            else this.fail(err)
        })
        file.stream.on("close", () => this.onFileClosed(id, file))
    }

    onFileChunk(id, totalSize, offset, body, last) {
        const file = this.files.get(id)
        if (this.state !== "receiving" || !file || file.complete) throw new Error("Unexpected file data")
        if (offset !== file.received) throw new Error(`Unexpected offset ${offset} for ${file.name}`)
        if (file.received + body.length > file.size) throw new Error(`${file.name} is larger than announced`)

        if (!file.stream) this.openFile(id, file)
        if (body.length) {
            file.received += body.length
            this.receivedBytes += body.length
            this.onProgress(this.receivedBytes)
            // Copy: the chunk is a view into a buffer that gets reused for decryption.
            if (!file.stream.write(Buffer.from(body))) this.block(file)
        }
        if (!last) return

        const expected = totalSize > 0 ? totalSize : file.size
        if (file.received !== expected) throw new Error(`${file.name} is incomplete (${file.received} of ${expected} bytes)`)
        this.completeFile(file)
    }

    writeTextPayload(id, payload) {
        const file = this.files.get(id)
        if (this.state !== "receiving" || file.complete) throw new Error("Unexpected text")
        this.openFile(id, file)
        file.stream.write(payload)
        this.completeFile(file)
    }

    /** Backpressure: stop reading from the phone until the disk catches up. */
    block(file) {
        if (this.blocked.has(file)) return
        this.blocked.add(file)
        this.socket.pause()
        file.stream.once("drain", () => this.unblock(file))
    }

    unblock(file) {
        this.blocked.delete(file)
        if (this.blocked.size === 0) this.socket.resume()
    }

    completeFile(file) {
        file.complete = true
        file.stream.end()
    }

    /** Only now is the outcome known: disk errors can still show up after the last write. */
    onFileClosed(id, file) {
        this.files.delete(id)
        if (file.complete && !file.error) {
            unfinishedFiles.delete(file.filePath)
            this.log(`Saved ${path.basename(file.filePath)}`)
            this.onSaved(file.filePath)
        } else {
            fs.rm(file.filePath, { force: true }, () => unfinishedFiles.delete(file.filePath))
        }

        this.unblock(file) // an ended stream never emits "drain"
        if (this.files.size === 0) this.disconnect()
    }
}
