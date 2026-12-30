/**
 * Minimal protobuf wire-format encoder/decoder, just enough for Quick Share.
 * Messages are encoded from [fieldNumber, kind, value] triples and decoded
 * into a Map of fieldNumber -> array of raw values.
 */

const VARINT = 0
const I64 = 1
const LEN = 2
const I32 = 5

function encodeVarint(value) {
    // int64 fields (payload ids) may be negative: encode as 64-bit two's complement.
    let n = BigInt.asUintN(64, BigInt(value))
    const bytes = []
    do {
        let byte = Number(n & 0x7fn)
        n >>= 7n
        if (n) byte |= 0x80
        bytes.push(byte)
    } while (n)
    return Buffer.from(bytes)
}

/**
 * @param {Array<[number, "varint"|"bytes", any]>} fields
 *   "varint" takes a number, bigint or boolean; "bytes" takes a Buffer or string.
 *   Fields whose value is undefined are skipped.
 */
export function encode(fields) {
    const parts = []
    for (const [field, kind, value] of fields) {
        if (value === undefined) continue
        if (kind === "varint") {
            parts.push(encodeVarint((field << 3) | VARINT), encodeVarint(typeof value === "boolean" ? Number(value) : value))
        } else {
            const buf = Buffer.isBuffer(value) ? value : Buffer.from(value)
            parts.push(encodeVarint((field << 3) | LEN), encodeVarint(buf.length), buf)
        }
    }
    return Buffer.concat(parts)
}

function readVarint(buf, pos) {
    let result = 0n
    let shift = 0n
    for (;;) {
        if (pos >= buf.length) throw new Error("Truncated varint")
        const byte = buf[pos++]
        result |= BigInt(byte & 0x7f) << shift
        if (!(byte & 0x80)) return [result, pos]
        shift += 7n
        if (shift > 63n) throw new Error("Varint too long")
    }
}

export class Message {
    constructor(fields) {
        this.fields = fields
    }

    has(field) {
        return this.fields.has(field)
    }

    /** Raw values for a repeated field. */
    all(field) {
        return this.fields.get(field) || []
    }

    /** Signed 64-bit integer as a BigInt (use for ids). */
    bigint(field, fallback = 0n) {
        const values = this.fields.get(field)
        return values ? BigInt.asIntN(64, values[values.length - 1]) : fallback
    }

    int(field, fallback = 0) {
        return this.has(field) ? Number(this.bigint(field)) : fallback
    }

    bytes(field) {
        const values = this.fields.get(field)
        return values ? values[values.length - 1] : undefined
    }

    string(field) {
        return this.bytes(field)?.toString("utf8")
    }

    message(field) {
        const buf = this.bytes(field)
        return buf ? decode(buf) : undefined
    }

    messages(field) {
        return this.all(field).map(decode)
    }
}

export function decode(buf) {
    const fields = new Map()
    let pos = 0
    while (pos < buf.length) {
        let key
        ;[key, pos] = readVarint(buf, pos)
        const field = Number(key >> 3n)
        const type = Number(key & 7n)
        let value
        if (type === VARINT) {
            ;[value, pos] = readVarint(buf, pos)
        } else if (type === LEN) {
            let length
            ;[length, pos] = readVarint(buf, pos)
            const end = pos + Number(length)
            if (end > buf.length) throw new Error("Truncated field")
            value = buf.subarray(pos, end)
            pos = end
        } else if (type === I64) {
            value = buf.readBigInt64LE(pos)
            pos += 8
        } else if (type === I32) {
            value = BigInt(buf.readInt32LE(pos))
            pos += 4
        } else {
            throw new Error(`Unsupported wire type ${type}`)
        }
        if (!fields.has(field)) fields.set(field, [])
        fields.get(field).push(value)
    }
    return new Message(fields)
}
