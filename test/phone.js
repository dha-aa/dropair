import crypto from "crypto"
import net from "net"
import { encode, decode } from "../quickshare/protobuf.js"

/**
 * Plays the phone's side of Quick Share, for tests. It shares encode/decode
 * with the code under test, so protobuf.test.js checks those on their own.
 */

const hash = (name, data) => crypto.createHash(name).update(data).digest()
const hkdf = (key, salt, info) => Buffer.from(crypto.hkdfSync("sha256", key, salt, info, 32))
const signed = (buf) => (buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf)
const to32 = (buf) => (buf.length > 32 ? buf.subarray(-32) : Buffer.concat([Buffer.alloc(32 - buf.length), buf]))
const frame = (fields) => encode([[1, "varint", 1], [2, "bytes", encode(fields)]])
const randomId = () => crypto.randomBytes(8).readBigInt64BE()

export const FILE = 2
export const BYTES = 1

export default class Phone {
    constructor(port, { name = "Test Phone" } = {}) {
        this.name = Buffer.from(name)
        this.socket = net.connect(port, "127.0.0.1")
        this.buffer = Buffer.alloc(0)
        this.frames = []
        this.waiting = []
        this.payloads = new Map()
        this.seq = 0
        this.closed = new Promise((resolve) => this.socket.on("close", resolve))
        this.socket.on("error", () => {})
        this.socket.on("data", (data) => {
            this.buffer = Buffer.concat([this.buffer, data])
            while (this.buffer.length >= 4 && this.buffer.length >= 4 + this.buffer.readUInt32BE(0)) {
                const end = 4 + this.buffer.readUInt32BE(0)
                this.push(Buffer.from(this.buffer.subarray(4, end)))
                this.buffer = this.buffer.subarray(end)
            }
        })
        this.closed.then(() => this.push(null))
    }

    push(item) {
        const next = this.waiting.shift()
        if (next) next(item)
        else this.frames.push(item)
    }

    /** The next frame, or null once the computer has closed the connection. */
    nextFrame() {
        return this.frames.length ? Promise.resolve(this.frames.shift()) : new Promise((resolve) => this.waiting.push(resolve))
    }

    /** Resolves when more can be written. */
    async write(data) {
        if (this.socket.destroyed) return
        const length = Buffer.alloc(4)
        length.writeUInt32BE(data.length)
        if (this.socket.write(Buffer.concat([length, data]))) return
        await Promise.race([new Promise((resolve) => this.socket.once("drain", resolve)), this.closed])
    }

    async connect() {
        const ecdh = crypto.createECDH("prime256v1")
        const key = ecdh.generateKeys()
        const finish = encode([[1, "varint", 4], [2, "bytes", encode([[1, "bytes", encode([
            [1, "varint", 1],
            [2, "bytes", encode([[1, "bytes", signed(key.subarray(1, 33))], [2, "bytes", signed(key.subarray(33))]])],
        ])]])]])
        const init = encode([[1, "varint", 2], [2, "bytes", encode([
            [1, "varint", 1],
            [2, "bytes", crypto.randomBytes(32)],
            [3, "bytes", encode([[1, "varint", 100], [2, "bytes", hash("sha512", finish)]])],
            [4, "bytes", "AES_256_CBC-HMAC_SHA256"],
        ])]])
        const info = Buffer.concat([Buffer.from([2]), crypto.randomBytes(16), Buffer.from([this.name.length]), this.name])
        this.write(frame([[1, "varint", 1], [2, "bytes", encode([[1, "bytes", "ABCD"], [2, "bytes", this.name], [6, "bytes", info]])]]))
        this.write(init)

        const serverInit = await this.nextFrame()
        const peer = decode(serverInit).message(2).message(4).message(2)
        const secret = hash("sha256", ecdh.computeSecret(Buffer.concat([Buffer.from([4]), to32(peer.bytes(1)), to32(peer.bytes(2))])))
        const transcript = Buffer.concat([init, serverInit])
        const next = hkdf(secret, "UKEY2 v1 next", transcript)
        const client = hkdf(next, hash("sha256", "D2D"), "client")
        const server = hkdf(next, hash("sha256", "D2D"), "server")
        const salt = hash("sha256", "SecureMessage")
        this.keys = { encrypt: hkdf(client, salt, "ENC:2"), sign: hkdf(client, salt, "SIG:1"), decrypt: hkdf(server, salt, "ENC:2") }

        let sum = 0
        let multiplier = 1
        for (const byte of hkdf(secret, "UKEY2 v1 auth", transcript)) {
            sum = (sum + (byte << 24 >> 24) * multiplier) % 9973
            multiplier = (multiplier * 31) % 9973
        }
        this.pin = String(Math.abs(sum)).padStart(4, "0")

        this.write(finish)
        this.write(frame([[1, "varint", 2], [3, "bytes", encode([[1, "varint", 0], [3, "varint", 1]])]]))
        await this.nextFrame()

        await this.nextSharingFrame()
        this.sendSharingFrame([[1, "varint", 3], [4, "bytes", encode([[1, "bytes", crypto.randomBytes(72)], [2, "bytes", crypto.randomBytes(6)]])]])
        await this.nextSharingFrame()
        this.sendSharingFrame([[1, "varint", 4], [5, "bytes", encode([[1, "varint", 3]])]])
        return this
    }

    sendEncrypted(offlineFrame, { tamper = false } = {}) {
        const iv = crypto.randomBytes(16)
        const cipher = crypto.createCipheriv("aes-256-cbc", this.keys.encrypt, iv)
        const body = Buffer.concat([cipher.update(encode([[1, "bytes", offlineFrame], [2, "varint", ++this.seq]])), cipher.final()])
        const metadata = encode([[1, "varint", 13], [2, "varint", 1]])
        const header = encode([[1, "varint", 1], [2, "varint", 2], [5, "bytes", iv], [6, "bytes", metadata]])
        const signedPart = encode([[1, "bytes", header], [2, "bytes", body]])
        const signature = crypto.createHmac("sha256", this.keys.sign).update(signedPart).digest()
        if (tamper) signature[0] ^= 1
        return this.write(encode([[1, "bytes", signedPart], [2, "bytes", signature]]))
    }

    sendChunk({ id, type, size, offset, body, last = false }, options) {
        const chunk = encode([[1, "varint", last], [2, "varint", offset], [3, "bytes", body]])
        const header = encode([[1, "varint", id], [2, "varint", type], [3, "varint", size]])
        return this.sendEncrypted(frame([[1, "varint", 3], [4, "bytes", encode([[1, "varint", 1], [2, "bytes", header], [3, "bytes", chunk]])]]), options)
    }

    sendBytes(id, data) {
        this.sendChunk({ id, type: BYTES, size: data.length, offset: 0, body: data })
        return this.sendChunk({ id, type: BYTES, size: data.length, offset: data.length, last: true })
    }

    sendSharingFrame(fields) {
        return this.sendBytes(randomId(), frame(fields))
    }

    async nextSharingFrame() {
        for (;;) {
            const data = await this.nextFrame()
            if (!data) return null
            const signedPart = decode(decode(data).bytes(1))
            const decipher = crypto.createDecipheriv("aes-256-cbc", this.keys.decrypt, signedPart.message(1).bytes(5))
            const message = decode(Buffer.concat([decipher.update(signedPart.bytes(2)), decipher.final()]))
            const v1 = decode(message.bytes(1)).message(2)
            if (v1.int(1) !== 3) continue
            const id = v1.message(4).message(2).bigint(1)
            const chunk = v1.message(4).message(3)
            if (chunk.bytes(3)) this.payloads.set(id, Buffer.from(chunk.bytes(3)))
            if (chunk.int(1) & 1) return decode(this.payloads.get(id)).message(2)
        }
    }

    /** Offers [name, Buffer] files and texts. Resolves to true when accepted. */
    async offer(files, texts = []) {
        this.files = files.map(([name, data]) => ({ id: randomId(), name, data }))
        this.texts = texts.map((text) => ({ id: randomId(), data: Buffer.from(text) }))
        this.sendSharingFrame([[1, "varint", 1], [2, "bytes", encode([
            ...this.files.map(({ id, name, data }) => [1, "bytes", encode([[1, "bytes", name], [2, "varint", 1], [3, "varint", id], [4, "varint", data.length]])]),
            ...this.texts.map(({ id, data }) => [2, "bytes", encode([[2, "bytes", "text"], [4, "varint", id], [5, "varint", data.length]])]),
        ])]])
        const response = await this.nextSharingFrame()
        return response?.message(3)?.int(1) === 1
    }

    cancel() {
        return this.sendSharingFrame([[1, "varint", 6]])
    }

    async sendFile({ id, data }, { upTo = data.length, chunkSize = 512 * 1024, last = true } = {}) {
        for (let offset = 0; offset < upTo; offset += chunkSize) {
            await this.sendChunk({ id, type: FILE, size: data.length, offset, body: data.subarray(offset, Math.min(upTo, offset + chunkSize)) })
        }
        if (last) await this.sendChunk({ id, type: FILE, size: data.length, offset: upTo, last: true })
    }

    async sendAll(options) {
        for (const file of this.files) await this.sendFile(file, options)
        for (const { id, data } of this.texts) await this.sendBytes(id, data)
        await this.closed
    }
}
