import crypto from "crypto"
import fs from "fs"
import path from "path"
import { encode, decode } from "./protobuf.js"

/**
 * One incoming Quick Share transfer (we are always the receiving "server").
 * Protocol reference: https://github.com/grishka/NearDrop/blob/master/PROTOCOL.md
 */

const MAX_FRAME = 5 * 1024 * 1024
const KEEP_ALIVE_MS = 10_000
const LAST_CHUNK = 1

// OfflineFrame V1 types
const CONNECTION_REQUEST = 1
const CONNECTION_RESPONSE = 2
const PAYLOAD_TRANSFER = 3
const KEEP_ALIVE = 5
const DISCONNECTION = 6

// Payload types
const BYTES = 1
const FILE = 2

// Sharing frame V1 types
const INTRODUCTION = 1
const RESPONSE = 2
const PAIRED_KEY_ENCRYPTION = 3
const PAIRED_KEY_RESULT = 4
const CANCEL = 6

// Ukey2Message types
const UKEY_CLIENT_INIT = 2
const UKEY_SERVER_INIT = 3
const UKEY_CLIENT_FINISH = 4
const P256_SHA512 = 100

// Sharing ConnectionResponse statuses
const ACCEPT = 1
const REJECT = 2
const UNSUPPORTED_ATTACHMENT_TYPE = 4

const D2D_SALT = crypto.createHash("sha256").update("D2D").digest()
const SECURE_MESSAGE_SALT = crypto.createHash("sha256").update("SecureMessage").digest()

const hkdf = (ikm, salt, info) => Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, 32))

// ---- frame builders ----

function offlineFrame(v1Fields) {
    return encode([[1, "varint", 1], [2, "bytes", encode(v1Fields)]])
}

function sharingFrame(v1Fields) {
    return encode([[1, "varint", 1], [2, "bytes", encode(v1Fields)]])
}

function keepAliveFrame(ack) {
    return offlineFrame([[1, "varint", KEEP_ALIVE], [6, "bytes", encode([[1, "varint", ack]])]])
}

function disconnectionFrame() {
    return offlineFrame([[1, "varint", DISCONNECTION], [7, "bytes", Buffer.alloc(0)]])
}

function responseFrame(status) {
    return sharingFrame([[1, "varint", RESPONSE], [3, "bytes", encode([[1, "varint", status]])]])
}

// P-256 coordinates are sent as big-endian two's-complement integers, so a
// leading 0x00 is added when the high bit is set (and may need stripping).
function toSignedBytes(buf) {
    return buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf
}

function to32Bytes(buf) {
    if (buf.length === 32) return buf
    if (buf.length > 32) return buf.subarray(buf.length - 32)
    return Buffer.concat([Buffer.alloc(32 - buf.length), buf])
}

function pinFromAuthKey(authKey) {
    let hash = 0
    let multiplier = 1
    for (const byte of authKey) {
        const signed = byte > 127 ? byte - 256 : byte
        hash = (hash + signed * multiplier) % 9973
        multiplier = (multiplier * 31) % 9973
    }
    return String(Math.abs(hash)).padStart(4, "0")
}

/**
 * Keeps only the final file name: no directories or path tricks, and no
 * leading dots, so a received file is never hidden.
 */
function safeFileName(name) {
    const base = path.posix.basename(String(name || "").replace(/\\/g, "/"))
    return base.replace(/\0/g, "").replace(/^\.+/, "").trim() || "file"
}

function uniquePath(dir, name) {
    const ext = path.extname(name)
    const stem = name.slice(0, name.length - ext.length)
    let candidate = path.join(dir, name)
    for (let i = 1; fs.existsSync(candidate); i++) {
        candidate = path.join(dir, `${stem} (${i})${ext}`)
    }
    return candidate
}

function timestampName() {
    const d = new Date()
    const pad = (n) => String(n).padStart(2, "0")
    return `Quick Share ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}.txt`
}

export default class QuickShareConnection {
    /**
     * @param {import("net").Socket} socket
     * @param {{ dir: string, askConsent: Function, log: Function }} options
     */
    constructor(socket, { dir, askConsent, log }) {
        this.socket = socket
        this.dir = dir
        this.askConsent = askConsent
        this.log = log

        this.state = "connectionRequest"
        this.buffer = Buffer.alloc(0)
        this.closed = false
        this.deviceName = "Unknown device"

        this.encrypted = false
        this.serverSeq = 0
        this.clientSeq = 0

        this.bytesPayloads = new Map() // payload id -> Buffer[] (setup frames, text)
        this.files = new Map() // payload id -> { name, filePath, size, received, stream }

        socket.on("data", (chunk) => this.onData(chunk))
        socket.on("close", () => this.cleanup())
        socket.on("error", (err) => this.fail(err))
    }

    // ---- transport ----

    onData(chunk) {
        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
        while (!this.closed && this.buffer.length >= 4) {
            const length = this.buffer.readUInt32BE(0)
            if (length > MAX_FRAME) return this.fail(new Error(`Frame too large (${length} bytes)`))
            if (this.buffer.length < 4 + length) break
            const frame = this.buffer.subarray(4, 4 + length)
            this.buffer = this.buffer.subarray(4 + length)
            try {
                this.handleFrame(frame)
            } catch (err) {
                this.fail(err)
            }
        }
    }

    sendRaw(data) {
        if (this.closed) return
        const prefix = Buffer.alloc(4)
        prefix.writeUInt32BE(data.length)
        this.socket.write(Buffer.concat([prefix, data]))
    }

    sendOffline(frame) {
        if (!this.encrypted) return this.sendRaw(frame)

        const d2d = encode([[1, "bytes", frame], [2, "varint", ++this.serverSeq]])
        const iv = crypto.randomBytes(16)
        const cipher = crypto.createCipheriv("aes-256-cbc", this.encryptKey, iv)
        const body = Buffer.concat([cipher.update(d2d), cipher.final()])

        const metadata = encode([[1, "varint", 13 /* DEVICE_TO_DEVICE_MESSAGE */], [2, "varint", 1]])
        const header = encode([
            [1, "varint", 1], // HMAC_SHA256
            [2, "varint", 2], // AES_256_CBC
            [5, "bytes", iv],
            [6, "bytes", metadata],
        ])
        const headerAndBody = encode([[1, "bytes", header], [2, "bytes", body]])
        const signature = crypto.createHmac("sha256", this.sendHmacKey).update(headerAndBody).digest()
        this.sendRaw(encode([[1, "bytes", headerAndBody], [2, "bytes", signature]]))
    }

    /** Setup frames travel as BYTES payloads: one data chunk, then an empty last chunk. */
    sendSharingFrame(frame) {
        const id = crypto.randomBytes(8).readBigInt64BE()
        const transfer = (chunk) => offlineFrame([
            [1, "varint", PAYLOAD_TRANSFER],
            [4, "bytes", encode([
                [1, "varint", 1], // DATA
                [2, "bytes", encode([[1, "varint", id], [2, "varint", BYTES], [3, "varint", frame.length], [4, "varint", false]])],
                [3, "bytes", encode(chunk)],
            ])],
        ])
        this.sendOffline(transfer([[1, "varint", 0], [2, "varint", 0], [3, "bytes", frame]]))
        this.sendOffline(transfer([[1, "varint", LAST_CHUNK], [2, "varint", frame.length]]))
    }

    disconnect() {
        if (this.closed) return
        this.sendOffline(disconnectionFrame())
        this.socket.end()
        this.cleanup()
    }

    fail(err) {
        if (this.closed) return
        this.log(`Transfer from ${this.deviceName} failed: ${err.message}`)
        this.socket.destroy()
        this.cleanup()
    }

    cleanup() {
        if (this.closed) return
        this.closed = true
        clearInterval(this.keepAliveTimer)

        // Remove anything left half-written.
        for (const file of this.files.values()) {
            if (!file.stream) continue
            file.stream.destroy()
            fs.rm(file.filePath, { force: true }, () => {})
        }
        this.files.clear()
    }

    // ---- handshake ----

    handleFrame(frame) {
        switch (this.state) {
            case "connectionRequest": return this.onConnectionRequest(decode(frame))
            case "ukeyClientInit": return this.onUkeyClientInit(frame)
            case "ukeyClientFinish": return this.onUkeyClientFinish(frame)
            case "connectionResponse": return this.onConnectionResponse(decode(frame))
            default: return this.onSecureMessage(decode(frame))
        }
    }

    onConnectionRequest(frame) {
        const v1 = frame.message(2)
        if (v1?.int(1) !== CONNECTION_REQUEST) throw new Error("Expected a connection request")

        // Endpoint info: 1 byte flags, 16 bytes id, 1 byte name length, name.
        const info = v1.message(2)?.bytes(6)
        if (info && info.length > 17 && info.length >= 18 + info[17]) {
            this.deviceName = info.subarray(18, 18 + info[17]).toString("utf8") || this.deviceName
        }
        this.state = "ukeyClientInit"
    }

    onUkeyClientInit(raw) {
        const msg = decode(raw)
        if (msg.int(1) !== UKEY_CLIENT_INIT) throw new Error("Expected UKEY2 client init")

        const init = msg.message(2)
        if (init.int(1) !== 1 || init.bytes(2)?.length !== 32) throw new Error("Bad UKEY2 client init")
        if (init.string(4) !== "AES_256_CBC-HMAC_SHA256") throw new Error("Unsupported next protocol")

        const commitment = init.messages(3).find((c) => c.int(1) === P256_SHA512)
        if (!commitment) throw new Error("Peer does not support P-256")
        this.commitment = commitment.bytes(2)
        this.clientInitRaw = Buffer.from(raw)

        this.ecdh = crypto.createECDH("prime256v1")
        const publicKey = this.ecdh.generateKeys() // 0x04 || X || Y
        const genericPublicKey = encode([
            [1, "varint", 1], // EC_P256
            [2, "bytes", encode([
                [1, "bytes", toSignedBytes(publicKey.subarray(1, 33))],
                [2, "bytes", toSignedBytes(publicKey.subarray(33, 65))],
            ])],
        ])
        const serverInit = encode([
            [1, "varint", 1],
            [2, "bytes", crypto.randomBytes(32)],
            [3, "varint", P256_SHA512],
            [4, "bytes", genericPublicKey],
        ])
        this.serverInitRaw = encode([[1, "varint", UKEY_SERVER_INIT], [2, "bytes", serverInit]])
        this.sendRaw(this.serverInitRaw)
        this.state = "ukeyClientFinish"
    }

    onUkeyClientFinish(raw) {
        const msg = decode(raw)
        if (msg.int(1) !== UKEY_CLIENT_FINISH) throw new Error("Expected UKEY2 client finish")

        const hash = crypto.createHash("sha512").update(raw).digest()
        if (!this.commitment || !crypto.timingSafeEqual(hash, this.commitment)) throw new Error("UKEY2 commitment mismatch")

        const peerKey = msg.message(2).message(1).message(2)
        const peerPoint = Buffer.concat([Buffer.from([4]), to32Bytes(peerKey.bytes(1)), to32Bytes(peerKey.bytes(2))])
        const sharedSecret = crypto.createHash("sha256").update(this.ecdh.computeSecret(peerPoint)).digest()

        const ukeyInfo = Buffer.concat([this.clientInitRaw, this.serverInitRaw])
        const authKey = hkdf(sharedSecret, "UKEY2 v1 auth", ukeyInfo)
        const nextSecret = hkdf(sharedSecret, "UKEY2 v1 next", ukeyInfo)
        this.pin = pinFromAuthKey(authKey)

        const clientKey = hkdf(nextSecret, D2D_SALT, "client")
        const serverKey = hkdf(nextSecret, D2D_SALT, "server")
        this.decryptKey = hkdf(clientKey, SECURE_MESSAGE_SALT, "ENC:2")
        this.recvHmacKey = hkdf(clientKey, SECURE_MESSAGE_SALT, "SIG:1")
        this.encryptKey = hkdf(serverKey, SECURE_MESSAGE_SALT, "ENC:2")
        this.sendHmacKey = hkdf(serverKey, SECURE_MESSAGE_SALT, "SIG:1")

        this.state = "connectionResponse"
    }

    onConnectionResponse(frame) {
        const type = frame.message(2)?.int(1)
        if (type === KEEP_ALIVE) return
        if (type !== CONNECTION_RESPONSE) throw new Error("Expected a connection response")

        const osType = process.platform === "darwin" ? 4 /* APPLE */ : 100 /* LINUX */
        this.sendRaw(offlineFrame([
            [1, "varint", CONNECTION_RESPONSE],
            [3, "bytes", encode([
                [1, "varint", 0],
                [3, "varint", 1], // ACCEPT
                [4, "bytes", encode([[1, "varint", osType]])],
            ])],
        ]))

        this.encrypted = true
        // Android drops connections that don't send their own keep-alives.
        this.keepAliveTimer = setInterval(() => this.sendOffline(keepAliveFrame(false)), KEEP_ALIVE_MS)

        // Contact-based pairing needs Google's servers; random data makes the
        // sender fall back to showing a PIN.
        this.sendSharingFrame(sharingFrame([
            [1, "varint", PAIRED_KEY_ENCRYPTION],
            [4, "bytes", encode([[1, "bytes", crypto.randomBytes(72)], [2, "bytes", crypto.randomBytes(6)]])],
        ]))
        this.state = "pairedKeyEncryption"
    }

    // ---- encrypted layer ----

    onSecureMessage(msg) {
        const headerAndBody = msg.bytes(1)
        const signature = msg.bytes(2)
        if (!headerAndBody || !signature) throw new Error("Malformed secure message")

        const expected = crypto.createHmac("sha256", this.recvHmacKey).update(headerAndBody).digest()
        if (signature.length !== expected.length || !crypto.timingSafeEqual(signature, expected)) {
            throw new Error("Bad message signature")
        }

        const hb = decode(headerAndBody)
        const decipher = crypto.createDecipheriv("aes-256-cbc", this.decryptKey, hb.message(1).bytes(5))
        const d2d = decode(Buffer.concat([decipher.update(hb.bytes(2)), decipher.final()]))
        if (d2d.int(2) !== ++this.clientSeq) throw new Error("Unexpected sequence number")

        const v1 = decode(d2d.bytes(1)).message(2)
        switch (v1?.int(1)) {
            case PAYLOAD_TRANSFER: return this.onPayloadTransfer(v1.message(4))
            case KEEP_ALIVE: return this.sendOffline(keepAliveFrame(true))
            case DISCONNECTION: return this.finish()
        }
    }

    onPayloadTransfer(transfer) {
        const header = transfer.message(2)
        const chunk = transfer.message(3)
        if (!header || !chunk) return

        const id = header.bigint(1)
        const offset = chunk.int(2)
        const body = chunk.bytes(3) || Buffer.alloc(0)
        const last = (chunk.int(1) & LAST_CHUNK) !== 0

        if (header.int(2) === FILE) return this.onFileChunk(id, offset, body, last)
        if (header.int(2) !== BYTES) return

        if (header.int(3) > MAX_FRAME) throw new Error("Bytes payload too large")
        const parts = this.bytesPayloads.get(id) || []
        const received = parts.reduce((n, p) => n + p.length, 0)
        if (offset !== received) throw new Error("Unexpected payload offset")
        if (body.length) parts.push(Buffer.from(body))
        this.bytesPayloads.set(id, parts)
        if (!last) return

        this.bytesPayloads.delete(id)
        const payload = Buffer.concat(parts)

        // Shared text arrives as a BYTES payload announced in the introduction.
        if (this.files.has(id)) return this.writeTextPayload(id, payload)
        this.onSharingFrame(decode(payload))
    }

    onSharingFrame(frame) {
        const v1 = frame.message(2)
        const type = v1?.int(1)

        if (type === CANCEL) {
            this.log(`${this.deviceName} cancelled the transfer`)
            return this.disconnect()
        }

        if (this.state === "pairedKeyEncryption" && type === PAIRED_KEY_ENCRYPTION) {
            this.sendSharingFrame(sharingFrame([
                [1, "varint", PAIRED_KEY_RESULT],
                [5, "bytes", encode([[1, "varint", 3 /* UNABLE */]])],
            ]))
            this.state = "pairedKeyResult"
        } else if (this.state === "pairedKeyResult" && type === PAIRED_KEY_RESULT) {
            this.state = "introduction"
        } else if (this.state === "introduction" && type === INTRODUCTION) {
            this.onIntroduction(v1.message(2))
        }
    }

    onIntroduction(intro) {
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

        this.askConsent({ device: this.deviceName, pin: this.pin, files: items }).then((accepted) => {
            if (this.closed) return
            if (!accepted) {
                this.sendSharingFrame(responseFrame(REJECT))
                return this.disconnect()
            }
            this.acceptTransfer()
        })
    }

    acceptTransfer() {
        for (const file of this.files.values()) {
            file.filePath = uniquePath(this.dir, file.name)
            file.stream = fs.createWriteStream(file.filePath, { flags: "wx" })
            file.stream.on("error", (err) => this.fail(err))
        }
        this.state = "receiving"
        this.sendSharingFrame(responseFrame(ACCEPT))
        this.log(`Receiving ${this.files.size} file(s) from ${this.deviceName}...`)
    }

    onFileChunk(id, offset, body, last) {
        const file = this.files.get(id)
        if (this.state !== "receiving" || !file?.stream) throw new Error("Unexpected file data")
        if (offset !== file.received) throw new Error(`Unexpected offset ${offset} for ${file.name}`)
        if (file.received + body.length > file.size) throw new Error(`${file.name} is larger than announced`)

        if (body.length) {
            file.received += body.length
            // Copy: the chunk is a view into a buffer that gets reused for decryption.
            // Backpressure: stop reading from the phone until the disk catches up.
            // completeFile() also resumes, since an ended stream never emits "drain".
            if (!file.stream.write(Buffer.from(body))) {
                this.socket.pause()
                file.stream.once("drain", () => this.socket.resume())
            }
        }
        if (last) this.completeFile(id)
    }

    writeTextPayload(id, payload) {
        const file = this.files.get(id)
        if (this.state !== "receiving" || !file?.stream) return
        file.received = payload.length
        file.stream.write(payload)
        this.completeFile(id)
    }

    completeFile(id) {
        const file = this.files.get(id)
        this.files.delete(id)
        const stream = file.stream
        file.stream = null
        stream.end(() => {
            this.socket.resume()
            this.log(`Saved ${path.basename(file.filePath)}`)
            if (this.files.size === 0) this.finish()
        })
    }

    finish() {
        if (!this.closed) this.disconnect()
    }
}
