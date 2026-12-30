import crypto from "crypto"
import { cleanText, parseEndpointInfo } from "./endpoint.js"

/**
 * Android only announces itself after a Bluetooth signal that macOS doesn't let
 * apps send, or after opening a link like this one, usually by scanning it.
 * The phone then marks its announcement so that we know it is the one.
 */

const hkdf = (key, info) => Buffer.from(crypto.hkdfSync("sha256", key, "", info, 16))
const IV_BYTES = 12
const TAG_BYTES = 16

export default function createLink() {
    const ecdh = crypto.createECDH("prime256v1")
    ecdh.generateKeys()
    // 2 bytes version (0), then the compressed public key.
    const key = Buffer.concat([Buffer.alloc(2), ecdh.getPublicKey(null, "compressed")])
    const token = hkdf(key, "advertisingContext")
    const nameKey = hkdf(key, "encryptionKey")

    const point = ecdh.getPublicKey()
    const privateKey = crypto.createPrivateKey({ format: "jwk", key: {
        kty: "EC",
        crv: "P-256",
        x: point.subarray(1, 33).toString("base64url"),
        y: point.subarray(33).toString("base64url"),
        d: Buffer.concat([Buffer.alloc(32), ecdh.getPrivateKey()]).subarray(-32).toString("base64url"),
    } })

    /** @returns {string | undefined} the phone's name if it opened this link */
    function match(endpointInfo) {
        const { name, qrData } = parseEndpointInfo(endpointInfo)
        if (!qrData) return
        if (qrData.equals(token)) return name || "the phone"
        if (qrData.length <= IV_BYTES + TAG_BYTES) return

        // A phone that isn't visible to everyone gives its name encrypted instead.
        const decipher = crypto.createDecipheriv("aes-128-gcm", nameKey, qrData.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES })
        decipher.setAAD(token)
        decipher.setAuthTag(qrData.subarray(-TAG_BYTES))
        try {
            const hiddenName = Buffer.concat([decipher.update(qrData.subarray(IV_BYTES, -TAG_BYTES)), decipher.final()])
            return cleanText(hiddenName.toString("utf8")) || "the phone"
        } catch { /* it opened another computer's link */ }
    }

    return { url: `https://quickshare.google/qrcode#key=${key.toString("base64url")}`, privateKey, match }
}
