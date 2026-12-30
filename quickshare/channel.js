import crypto from "crypto"
import { encode, decode } from "./protobuf.js"

/**
 * What both directions of a Quick Share connection have in common: framing,
 * keys, encryption, keep-alives and small (BYTES) payloads.
 * Protocol reference: https://github.com/grishka/NearDrop/blob/master/PROTOCOL.md
 */

const MAX_FRAME = 5 * 1024 * 1024
const KEEP_ALIVE_MS = 10_000
// This many keep-alive intervals without any progress mean the phone is gone.
const MAX_QUIET_INTERVALS = 4
// From connecting until it is clear what is being sent.
const HANDSHAKE_TIMEOUT_MS = 30_000
// Counted for every stored chunk on top of its bytes, so tiny chunks can't fill the memory either.
const CHUNK_OVERHEAD = 128
const LAST_CHUNK = 1

// OfflineFrame V1 types
export const CONNECTION_REQUEST = 1
export const CONNECTION_RESPONSE = 2
const PAYLOAD_TRANSFER = 3
export const KEEP_ALIVE = 5
const DISCONNECTION = 6

// Payload types
const BYTES = 1
export const FILE = 2

// Sharing frame V1 types
export const INTRODUCTION = 1
export const RESPONSE = 2
export const PAIRED_KEY_ENCRYPTION = 3
export const PAIRED_KEY_RESULT = 4
export const CANCEL = 6

// Ukey2Message types
export const UKEY_CLIENT_INIT = 2
export const UKEY_SERVER_INIT = 3
export const UKEY_CLIENT_FINISH = 4
export const P256_SHA512 = 100
export const NEXT_PROTOCOL = "AES_256_CBC-HMAC_SHA256"

// Sharing ConnectionResponse statuses
export const ACCEPT = 1
export const REJECT = 2
export const NOT_ENOUGH_SPACE = 3
export const UNSUPPORTED_ATTACHMENT_TYPE = 4
export const TIMED_OUT = 5

const D2D_SALT = crypto.createHash("sha256").update("D2D").digest()
const SECURE_MESSAGE_SALT = crypto.createHash("sha256").update("SecureMessage").digest()

const hkdf = (ikm, salt, info) => Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, 32))

export const randomId = () => crypto.randomBytes(8).readBigInt64BE()

// ---- frame builders ----

export function offlineFrame(v1Fields) {
    return encode([[1, "varint", 1], [2, "bytes", encode(v1Fields)]])
}

export function sharingFrame(v1Fields) {
    return encode([[1, "varint", 1], [2, "bytes", encode(v1Fields)]])
}

function keepAliveFrame(ack) {
    return offlineFrame([[1, "varint", KEEP_ALIVE], [6, "bytes", encode([[1, "varint", ack]])]])
}

function disconnectionFrame() {
    return offlineFrame([[1, "varint", DISCONNECTION], [7, "bytes", Buffer.alloc(0)]])
}

export function connectionResponseFrame() {
    const osType = process.platform === "darwin" ? 4 /* APPLE */ : 100 /* LINUX */
    return offlineFrame([
        [1, "varint", CONNECTION_RESPONSE],
        [3, "bytes", encode([
            [1, "varint", 0],
            [3, "varint", 1], // ACCEPT
            [4, "bytes", encode([[1, "varint", osType]])],
        ])],
    ])
}

/**
 * Contact-based pairing needs Google's servers; random data makes the phone
 * fall back to a PIN, or to the QR code when its signature is given.
 */
export function pairedKeyEncryptionFrame(qrSignature) {
    return sharingFrame([
        [1, "varint", PAIRED_KEY_ENCRYPTION],
        [4, "bytes", encode([[1, "bytes", crypto.randomBytes(72)], [2, "bytes", crypto.randomBytes(6)], [4, "bytes", qrSignature]])],
    ])
}

export function pairedKeyResultFrame() {
    return sharingFrame([[1, "varint", PAIRED_KEY_RESULT], [5, "bytes", encode([[1, "varint", 3 /* UNABLE */]])]])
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
 * Subclasses set `state` and provide handleHandshake(frame), onSharingFrame(v1),
 * onFailed(err), onPhoneLeft() and isWaiting(). They may override onBytes,
 * onFileChunk, onSocketError and cleanup.
 */
export default class Channel {
    /**
     * @param {import("net").Socket} socket
     * @param {{ keepAliveMs?: number, handshakeTimeoutMs?: number }} options
     */
    constructor(socket, { keepAliveMs = KEEP_ALIVE_MS, handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS }) {
        this.socket = socket
        this.keepAliveMs = keepAliveMs
        this.buffer = Buffer.alloc(0)
        this.closed = false

        this.encrypted = false
        this.sentSeq = 0
        this.receivedSeq = 0

        this.bytesPayloads = new Map() // payload id -> { parts, received, cost } (setup frames, text)
        this.bytesCost = 0
        this.quietIntervals = 0

        this.handshakeTimer = setTimeout(() => this.fail(new Error("the phone took too long to connect")), handshakeTimeoutMs)

        socket.on("data", (chunk) => this.onData(chunk))
        socket.on("close", () => this.onPhoneLeft())
        socket.on("error", (err) => this.onSocketError(err))
    }

    // ---- transport ----

    onData(chunk) {
        this.quietIntervals = 0
        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
        while (!this.closed && this.buffer.length >= 4) {
            const length = this.buffer.readUInt32BE(0)
            if (length > MAX_FRAME) return this.fail(new Error(`Frame too large (${length} bytes)`))
            if (this.buffer.length < 4 + length) break
            const frame = this.buffer.subarray(4, 4 + length)
            this.buffer = this.buffer.subarray(4 + length)
            try {
                if (this.encrypted) this.onSecureMessage(decode(frame))
                else this.handleHandshake(frame)
            } catch (err) {
                this.fail(err)
            }
        }
    }

    /** @returns {boolean} false when the network is behind and "drain" should be awaited */
    sendRaw(data) {
        if (this.closed) return true
        const prefix = Buffer.alloc(4)
        prefix.writeUInt32BE(data.length)
        return this.socket.write(Buffer.concat([prefix, data]))
    }

    sendOffline(frame) {
        if (!this.encrypted) return this.sendRaw(frame)

        const d2d = encode([[1, "bytes", frame], [2, "varint", ++this.sentSeq]])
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
        return this.sendRaw(encode([[1, "bytes", headerAndBody], [2, "bytes", signature]]))
    }

    /** A payload is any number of data chunks, then an empty one marked as the last. */
    sendPayloadChunk({ id, type, size, offset, body }) {
        return this.sendOffline(offlineFrame([
            [1, "varint", PAYLOAD_TRANSFER],
            [4, "bytes", encode([
                [1, "varint", 1], // DATA
                [2, "bytes", encode([[1, "varint", id], [2, "varint", type], [3, "varint", size], [4, "varint", false]])],
                [3, "bytes", encode([[1, "varint", body ? 0 : LAST_CHUNK], [2, "varint", offset], [3, "bytes", body]])],
            ])],
        ]))
    }

    /** Setup frames travel as BYTES payloads. */
    sendSharingFrame(frame) {
        const payload = { id: randomId(), type: BYTES, size: frame.length }
        this.sendPayloadChunk({ ...payload, offset: 0, body: frame })
        this.sendPayloadChunk({ ...payload, offset: frame.length })
    }

    keepAlive() {
        if (this.isWaiting() && ++this.quietIntervals > MAX_QUIET_INTERVALS) return this.fail(new Error("the connection was lost"))
        this.sendOffline(keepAliveFrame(false))
    }

    disconnect() {
        if (this.closed) return
        this.sendOffline(disconnectionFrame())
        this.cleanup()
        this.socket.end()
        this.socket.resume() // so that the phone's side of the close is seen
        setTimeout(() => this.socket.destroy(), 5000).unref()
    }

    /** Tells the phone that the user here stopped the transfer. */
    cancel() {
        if (this.encrypted) this.sendSharingFrame(sharingFrame([[1, "varint", CANCEL]]))
        this.disconnect()
    }

    fail(err) {
        if (this.closed) return
        this.socket.destroy()
        this.cleanup()
        this.onFailed(err)
    }

    onSocketError(err) {
        this.fail(err)
    }

    cleanup() {
        this.closed = true
        clearInterval(this.keepAliveTimer)
        clearTimeout(this.handshakeTimer)
    }

    // ---- keys ----

    /** Creates this side's key pair. Returns it as a GenericPublicKey message. */
    createKeyPair() {
        this.ecdh = crypto.createECDH("prime256v1")
        const publicKey = this.ecdh.generateKeys() // 0x04 || X || Y
        return encode([
            [1, "varint", 1], // EC_P256
            [2, "bytes", encode([
                [1, "bytes", toSignedBytes(publicKey.subarray(1, 33))],
                [2, "bytes", toSignedBytes(publicKey.subarray(33, 65))],
            ])],
        ])
    }

    /** The connecting side is the client, the listening side the server. */
    deriveKeys(role, peerPublicKey, clientInitRaw, serverInitRaw) {
        const peerKey = peerPublicKey.message(2)
        const peerPoint = Buffer.concat([Buffer.from([4]), to32Bytes(peerKey.bytes(1)), to32Bytes(peerKey.bytes(2))])
        const sharedSecret = crypto.createHash("sha256").update(this.ecdh.computeSecret(peerPoint)).digest()

        const ukeyInfo = Buffer.concat([clientInitRaw, serverInitRaw])
        this.authKey = hkdf(sharedSecret, "UKEY2 v1 auth", ukeyInfo)
        this.pin = pinFromAuthKey(this.authKey)

        const nextSecret = hkdf(sharedSecret, "UKEY2 v1 next", ukeyInfo)
        const own = hkdf(nextSecret, D2D_SALT, role)
        const peer = hkdf(nextSecret, D2D_SALT, role === "client" ? "server" : "client")
        this.encryptKey = hkdf(own, SECURE_MESSAGE_SALT, "ENC:2")
        this.sendHmacKey = hkdf(own, SECURE_MESSAGE_SALT, "SIG:1")
        this.decryptKey = hkdf(peer, SECURE_MESSAGE_SALT, "ENC:2")
        this.recvHmacKey = hkdf(peer, SECURE_MESSAGE_SALT, "SIG:1")
    }

    // ---- encrypted layer ----

    startEncryption() {
        this.encrypted = true
        // Android drops connections that don't send their own keep-alives.
        this.keepAliveTimer = setInterval(() => this.keepAlive(), this.keepAliveMs)
    }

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
        if (d2d.int(2) !== ++this.receivedSeq) throw new Error("Unexpected sequence number")

        const v1 = decode(d2d.bytes(1)).message(2)
        switch (v1?.int(1)) {
            case PAYLOAD_TRANSFER: return this.onPayloadTransfer(v1.message(4))
            case KEEP_ALIVE: return void this.sendOffline(keepAliveFrame(true))
            case DISCONNECTION: return this.onPhoneLeft()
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

        if (header.int(2) === FILE) return this.onFileChunk(id, header.int(3), offset, body, last)
        if (header.int(2) !== BYTES) return

        const pending = this.bytesPayloads.get(id) || { parts: [], received: 0, cost: 0 }
        if (offset !== pending.received) throw new Error("Unexpected payload offset")
        const cost = body.length + CHUNK_OVERHEAD
        if (this.bytesCost + cost > MAX_FRAME) throw new Error("Bytes payload too large")
        this.bytesCost += cost
        pending.cost += cost
        pending.received += body.length
        if (body.length) pending.parts.push(Buffer.from(body))
        this.bytesPayloads.set(id, pending)
        if (!last) return

        this.bytesPayloads.delete(id)
        this.bytesCost -= pending.cost
        this.onBytes(id, Buffer.concat(pending.parts))
    }

    onBytes(id, payload) {
        const v1 = decode(payload).message(2)
        if (v1) this.onSharingFrame(v1)
    }

    onFileChunk() {
        throw new Error("Unexpected file data")
    }
}
