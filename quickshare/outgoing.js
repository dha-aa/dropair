import crypto from "crypto"
import fs from "fs"
import { encode, decode } from "./protobuf.js"
import { encodeEndpointInfo, randomEndpointId } from "./endpoint.js"
import Channel, {
    CONNECTION_REQUEST, CONNECTION_RESPONSE, KEEP_ALIVE,
    UKEY_CLIENT_INIT, UKEY_SERVER_INIT, UKEY_CLIENT_FINISH, P256_SHA512, NEXT_PROTOCOL,
    INTRODUCTION, RESPONSE, PAIRED_KEY_ENCRYPTION, PAIRED_KEY_RESULT, CANCEL,
    ACCEPT, NOT_ENOUGH_SPACE, UNSUPPORTED_ATTACHMENT_TYPE, TIMED_OUT, FILE,
    offlineFrame, sharingFrame, connectionResponseFrame, pairedKeyEncryptionFrame, pairedKeyResultFrame, randomId,
} from "./channel.js"

/** One outgoing Quick Share transfer: we connect to the phone, so we are the "client". */

const CHUNK_SIZE = 512 * 1024
const WIFI_LAN = 5
const CONNECTION_REJECTED = 2
// The receiver normally hangs up when it has everything. If it doesn't, we do after this long.
const HANG_UP_MS = 10_000

const REFUSALS = {
    [NOT_ENOUGH_SPACE]: "the phone doesn't have enough space",
    [UNSUPPORTED_ATTACHMENT_TYPE]: "the phone can't receive this type of file",
    [TIMED_OUT]: "nobody accepted it on the phone in time",
}

function fileType({ name, mimeType }) {
    if (mimeType.startsWith("image/")) return 1
    if (mimeType.startsWith("video/")) return 2
    if (name.toLowerCase().endsWith(".apk")) return 3
    if (mimeType.startsWith("audio/")) return 4
    return 0
}

export default class OutgoingConnection extends Channel {
    /**
     * @param {import("net").Socket} socket already connected to the phone
     * @param {object} options
     * @param {string} options.name this computer's name
     * @param {{ path: string, name: string, size: number, mimeType: string }[]} options.files
     * @param {crypto.KeyObject} [options.qrPrivateKey] proves that the phone scanned our QR code
     * @param {(pin: string) => void} [options.onAsked] the phone is now asking to accept
     * @param {(sentBytes: number) => void} [options.onProgress] starts with 0 when the phone accepts
     * @param {number} [options.hangUpMs]
     */
    constructor(socket, { name, files, qrPrivateKey, onAsked = () => {}, onProgress = () => {}, hangUpMs = HANG_UP_MS, ...options }) {
        super(socket, options)
        this.name = name
        this.files = files.map((file) => ({ ...file, id: randomId() }))
        this.qrPrivateKey = qrPrivateKey
        this.onAsked = onAsked
        this.onProgress = onProgress
        this.hangUpMs = hangUpMs
        this.onWritable = () => {}

        /**
         * Rejects with what went wrong. Resolves when everything was sent: to true if
         * the phone then hung up by itself, which it does when it has everything.
         */
        this.finished = new Promise((resolve, reject) => {
            this.succeed = resolve
            this.onFailed = reject
        })
        this.connect()
    }

    // ---- how it can end ----

    /** Waiting for the user to accept can take long, but data has to keep moving. */
    isWaiting() {
        return this.state === "sending" || this.state === "sent"
    }

    onPhoneLeft() {
        if (this.state === "sent") this.end(true)
        else this.fail(new Error("the phone disconnected"))
    }

    onSocketError(err) {
        if (this.state === "sent") this.end(false)
        else this.fail(err)
    }

    end(confirmed) {
        this.disconnect()
        this.succeed(confirmed)
    }

    cleanup() {
        super.cleanup()
        clearTimeout(this.hangUpTimer)
        this.onWritable()
    }

    // ---- handshake ----

    connect() {
        this.sendRaw(offlineFrame([
            [1, "varint", CONNECTION_REQUEST],
            [2, "bytes", encode([
                [1, "bytes", randomEndpointId()],
                [2, "bytes", this.name],
                [5, "varint", WIFI_LAN],
                [6, "bytes", encodeEndpointInfo(this.name)],
            ])],
        ]))

        // The finish message is sent later, but its hash goes first so that it can't be changed.
        this.clientFinishRaw = encode([[1, "varint", UKEY_CLIENT_FINISH], [2, "bytes", encode([[1, "bytes", this.createKeyPair()]])]])
        const commitment = crypto.createHash("sha512").update(this.clientFinishRaw).digest()
        this.clientInitRaw = encode([[1, "varint", UKEY_CLIENT_INIT], [2, "bytes", encode([
            [1, "varint", 1],
            [2, "bytes", crypto.randomBytes(32)],
            [3, "bytes", encode([[1, "varint", P256_SHA512], [2, "bytes", commitment]])],
            [4, "bytes", NEXT_PROTOCOL],
        ])]])
        this.sendRaw(this.clientInitRaw)
        this.state = "ukeyServerInit"
    }

    handleHandshake(frame) {
        if (this.state === "ukeyServerInit") return this.onUkeyServerInit(frame)
        return this.onConnectionResponse(decode(frame))
    }

    onUkeyServerInit(raw) {
        const msg = decode(raw)
        if (msg.int(1) !== UKEY_SERVER_INIT) throw new Error("Expected UKEY2 server init")
        const init = msg.message(2)
        if (init.int(1) !== 1 || init.bytes(2)?.length !== 32 || init.int(3) !== P256_SHA512) throw new Error("Bad UKEY2 server init")

        this.deriveKeys("client", init.message(4), this.clientInitRaw, Buffer.from(raw))
        this.sendRaw(this.clientFinishRaw)
        this.sendRaw(connectionResponseFrame())
        this.state = "connectionResponse"
    }

    onConnectionResponse(frame) {
        const v1 = frame.message(2)
        if (v1?.int(1) === KEEP_ALIVE) return
        if (v1?.int(1) !== CONNECTION_RESPONSE) throw new Error("Expected a connection response")
        const response = v1.message(3)
        if (response?.int(3) === CONNECTION_REJECTED || response?.int(1)) throw new Error("the phone refused the connection")

        this.startEncryption()
        const signature = this.qrPrivateKey && crypto.sign("sha256", this.authKey, { key: this.qrPrivateKey, dsaEncoding: "ieee-p1363" })
        this.sendSharingFrame(pairedKeyEncryptionFrame(signature))
        this.state = "pairedKeyEncryption"
    }

    onSharingFrame(v1) {
        const type = v1.int(1)
        if (type === CANCEL) throw new Error("cancelled on the phone")

        if (this.state === "pairedKeyEncryption" && type === PAIRED_KEY_ENCRYPTION) {
            this.sendSharingFrame(pairedKeyResultFrame())
            this.state = "pairedKeyResult"
        } else if (this.state === "pairedKeyResult" && type === PAIRED_KEY_RESULT) {
            this.introduce()
        } else if (this.state === "waitingForAccept" && type === RESPONSE) {
            const status = v1.message(3)?.int(1)
            if (status !== ACCEPT) throw new Error(REFUSALS[status] || "declined on the phone")
            this.state = "sending"
            this.quietIntervals = 0
            this.sendFiles().catch((err) => this.fail(err))
        }
    }

    // ---- sending ----

    introduce() {
        clearTimeout(this.handshakeTimer)
        const files = this.files.map((file) => [1, "bytes", encode([
            [1, "bytes", file.name],
            [2, "varint", fileType(file)],
            [3, "varint", file.id],
            [4, "varint", file.size],
            [5, "bytes", file.mimeType],
        ])])
        this.sendSharingFrame(sharingFrame([[1, "varint", INTRODUCTION], [2, "bytes", encode(files)]]))
        this.state = "waitingForAccept"
        this.onAsked(this.pin)
    }

    async sendFiles() {
        let sentBytes = 0
        this.onProgress(sentBytes)
        for (const [index, { path, name, size, id }] of this.files.entries()) {
            const payload = { id, type: FILE, size }
            const handle = await fs.promises.open(path)
            try {
                for (let offset = 0; offset < size;) {
                    const body = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, size - offset))
                    const { bytesRead } = await handle.read(body, 0, body.length, offset)
                    if (this.closed) return
                    if (!bytesRead) throw new Error(`${name} became shorter while it was being sent`)

                    await this.sendFully({ ...payload, offset, body: body.subarray(0, bytesRead) })
                    if (this.closed) return
                    offset += bytesRead
                    this.onProgress(sentBytes += bytesRead)
                }
            } finally {
                await handle.close()
            }
            // Set before sending: the phone can hang up as soon as it has the very last chunk.
            if (index === this.files.length - 1) this.state = "sent"
            await this.sendFully({ ...payload, offset: size })
            if (this.closed) return
        }
        this.hangUpTimer = setTimeout(() => this.end(false), this.hangUpMs)
    }

    /** Backpressure: waits until the network has caught up, or the connection has ended. */
    async sendFully(chunk) {
        if (this.sendPayloadChunk(chunk)) return
        await new Promise((resolve) => {
            this.onWritable = resolve
            this.socket.once("drain", resolve)
        })
        this.quietIntervals = 0
    }
}
