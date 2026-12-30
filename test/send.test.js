import test from "node:test"
import assert from "node:assert/strict"
import crypto from "crypto"
import fs from "fs"
import net from "net"
import os from "os"
import path from "path"
import { once } from "events"
import { PassThrough } from "stream"
import QuickShareConnection from "../quickshare/connection.js"
import OutgoingConnection from "../quickshare/outgoing.js"
import createLink from "../quickshare/link.js"
import { CANCEL, sharingFrame } from "../quickshare/channel.js"
import { parseAvahiLine } from "../quickshare/mdns.js"
import { qrCode } from "../quickshare/qr.js"
import { computerName } from "../quickshare/endpoint.js"
import { describeFile, findPhone } from "../quickshare/send.js"

// The receiver, which works with real phones, plays the phone here.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function folder(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dropair-test-"))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return dir
}

async function setUp(t, contents, { accept = true, Phone = QuickShareConnection, ...options } = {}) {
    const from = folder(t)
    const files = Object.entries(contents).map(([name, data]) => {
        fs.writeFileSync(path.join(from, name), data)
        return describeFile(path.join(from, name))
    })

    const phone = { dir: folder(t), requests: [], logs: [] }
    const server = net.createServer((socket) => {
        phone.connection = new Phone(socket, {
            dir: phone.dir,
            log: (line) => phone.logs.push(line),
            askConsent: async (request) => {
                phone.requests.push(request)
                return accept
            },
        })
    })
    await once(server.listen(0, "127.0.0.1"), "listening")
    const socket = net.connect(server.address().port, "127.0.0.1")
    await once(socket, "connect")
    t.after(() => {
        socket.destroy()
        phone.connection?.socket.destroy()
        server.close()
    })

    const sender = new OutgoingConnection(socket, { name: "Test Mac", files, ...options })
    sender.finished.catch(() => {})
    return { from, phone, sender, saved: (name) => fs.readFileSync(path.join(phone.dir, name)) }
}

test("sends files exactly, with the same PIN on both sides", async (t) => {
    const movie = crypto.randomBytes(20_000_000)
    let pin
    const progress = []
    const { phone, sender, saved } = await setUp(t, { "movie.mkv": movie, "शादी 🎉.jpg": "photo", "empty.txt": "" }, {
        onAsked: (value) => { pin = value },
        onProgress: (sent) => progress.push(sent),
    })
    assert.equal(await sender.finished, true)
    assert.ok(saved("movie.mkv").equals(movie))
    assert.equal(String(saved("शादी 🎉.jpg")), "photo")
    assert.equal(saved("empty.txt").length, 0)
    assert.equal(phone.requests[0].device, "Test Mac")
    assert.match(pin, /^\d{4}$/)
    assert.equal(phone.requests[0].pin, pin)
    assert.equal(progress[0], 0)
    assert.equal(progress.at(-1), 20_000_005)
})

test("reports that it was declined on the phone", async (t) => {
    const { phone, sender } = await setUp(t, { "a.txt": "a" }, { accept: false })
    await assert.rejects(sender.finished, /declined on the phone/)
    assert.deepEqual(fs.readdirSync(phone.dir), [])
})

test("reports that it was cancelled on the phone", async (t) => {
    const { phone, sender } = await setUp(t, { "movie.mkv": Buffer.alloc(50_000_000) }, {
        onProgress: (sent) => {
            if (sent > 1_000_000) phone.connection.sendSharingFrame(sharingFrame([[1, "varint", CANCEL]]))
        },
    })
    await assert.rejects(sender.finished, /cancelled on the phone/)
})

test("notices when the phone is gone", async (t) => {
    const { phone, sender } = await setUp(t, { "movie.mkv": Buffer.alloc(50_000_000) }, {
        keepAliveMs: 30,
        onProgress: (sent) => {
            if (sent > 1_000_000) phone.connection.socket.pause()
        },
    })
    await assert.rejects(sender.finished, /connection was lost/)
})

test("notices when the phone disconnects early", async (t) => {
    const { phone, sender } = await setUp(t, { "movie.mkv": Buffer.alloc(50_000_000) }, {
        onProgress: (sent) => {
            if (sent > 1_000_000) phone.connection.disconnect()
        },
    })
    await assert.rejects(sender.finished, /the phone disconnected|ECONNRESET|EPIPE/)
})

test("says when the phone never confirmed", async (t) => {
    class SilentPhone extends QuickShareConnection {
        disconnect() {}
    }
    const { phone, sender, saved } = await setUp(t, { "a.txt": "hello" }, { Phone: SilentPhone, hangUpMs: 100 })
    t.after(() => phone.connection.cleanup()) // disconnect() would have stopped its keep-alives
    assert.equal(await sender.finished, false)
    assert.equal(String(saved("a.txt")), "hello")
})

test("fails when a file becomes shorter meanwhile", async (t) => {
    const { from, phone, sender } = await setUp(t, { "log.txt": Buffer.alloc(3_000_000) }, {
        onProgress: (sent) => {
            if (!sent) fs.truncateSync(path.join(from, "log.txt"), 1_000_000)
        },
    })
    await assert.rejects(sender.finished, /became shorter/)
    await sleep(50)
    assert.deepEqual(fs.readdirSync(phone.dir), [])
})

test("proves to the phone that it scanned our code", async (t) => {
    const link = createLink()
    let proof
    class ScanningPhone extends QuickShareConnection {
        onSharingFrame(v1) {
            proof ??= v1.message(4)?.bytes(4)
            super.onSharingFrame(v1)
        }
    }
    const { phone, sender } = await setUp(t, { "a.txt": "a" }, { Phone: ScanningPhone, qrPrivateKey: link.privateKey })
    await sender.finished

    const key = Buffer.from(link.url.split("#key=")[1], "base64url")
    assert.equal(key.length, 35)
    const point = crypto.ECDH.convertKey(key.subarray(2), "prime256v1", undefined, undefined, "uncompressed")
    const publicKey = crypto.createPublicKey({ format: "jwk", key: {
        kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url"),
    } })
    assert.equal(proof.length, 64)
    assert.ok(crypto.verify("sha256", phone.connection.authKey, { key: publicKey, dsaEncoding: "ieee-p1363" }, proof))
})

test("recognises the phone that scanned the code", () => {
    const link = createLink()
    const key = Buffer.from(link.url.split("#key=")[1], "base64url")
    const derive = (info) => Buffer.from(crypto.hkdfSync("sha256", key, "", info, 16))
    const token = derive("advertisingContext")
    const record = (data) => Buffer.concat([Buffer.from([1, data.length]), data])
    const visible = (...records) => Buffer.concat([Buffer.from([2]), Buffer.alloc(16), Buffer.from([5]), Buffer.from("Pixel"), ...records])

    assert.equal(link.match(visible(record(token))), "Pixel")
    assert.equal(link.match(visible(Buffer.from([9, 1, 0]), record(token))), "Pixel")
    assert.equal(link.match(visible()), undefined)
    assert.equal(link.match(visible(record(crypto.randomBytes(16)))), undefined)

    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv("aes-128-gcm", derive("encryptionKey"), iv).setAAD(token)
    const hidden = Buffer.concat([iv, cipher.update("Galaxy"), cipher.final(), cipher.getAuthTag()])
    const hiddenInfo = Buffer.concat([Buffer.from([0x12]), Buffer.alloc(16), record(hidden)])
    assert.equal(link.match(hiddenInfo), "Galaxy")
    assert.equal(createLink().match(hiddenInfo), undefined)
    assert.equal(link.match(Buffer.alloc(3)), undefined)
})

/**
 * Puts a dns-sd on the PATH that announces what the returned function is told, in that order:
 * ("Add" | "Rmv", id, port, endpoint info)
 */
function announcer(t) {
    const dir = folder(t)
    // Same output as macOS's dns-sd.
    fs.writeFileSync(path.join(dir, "dns-sd"), `#!/bin/sh
cd "${dir}"
if [ "$1" = -B ]; then
    echo "Timestamp     A/R    Flags  if Domain               Service Type         Instance Name"
    n=1
    while [ -d "${dir}" ]; do
        if [ -f "event$n" ]; then
            read -r event id port info < "event$n"
            [ "$event" = Rmv ] || echo "$port $info" > "$id"
            echo "22:24:27.250  $event        2  14 local.               _FC9F5ED42C8A._tcp.  $id"
            n=$((n + 1))
        else
            sleep 0.02
        fi
    done
else
    read -r port info < "$2"
    echo "22:24:27.252  $2._FC9F5ED42C8A._tcp.local. can be reached at Android.local.:$port (interface 14)"
    echo " b=RDg6 f=-1 n=$info IPv4=10.0.0.2"
    exec sleep 20
fi
`, { mode: 0o755 })
    const PATH = process.env.PATH
    process.env.PATH = `${dir}:${PATH}`
    t.after(() => { process.env.PATH = PATH })

    let count = 0
    return (...event) => {
        fs.writeFileSync(path.join(dir, "next"), `${event.join(" ")}\n`)
        fs.renameSync(path.join(dir, "next"), path.join(dir, `event${++count}`)) // never seen half written
    }
}

const visiblePhone = (name) => Buffer.concat([Buffer.from([0x22]), Buffer.alloc(16), Buffer.from([Buffer.byteLength(name)]), Buffer.from(name)]).toString("base64url")
const onlyMac = { skip: process.platform !== "darwin" }

function keyboard() {
    const screen = []
    const input = Object.assign(new PassThrough(), { isTTY: true })
    return {
        screen, input,
        print: (line) => screen.push(line),
        shown: async (pattern) => {
            for (let i = 0; i < 500 && !screen.some((line) => pattern.test(line)); i++) await sleep(20)
            assert.match(screen.join("\n"), pattern)
        },
    }
}

test("sends to a visible phone only after a key press", onlyMac, async (t) => {
    const announce = announcer(t)
    const { screen, input, print, shown } = keyboard()
    const phone = findPhone(createLink(), { input, print })
    input.write("\n") // before any phone was there
    await sleep(50)
    announce("Add", "Ithismac", 9, visiblePhone(computerName())) // may be receiving meanwhile
    announce("Add", "Iphone1", 1111, visiblePhone("Pixel"))
    await shown(/Found Pixel\. Press Enter/)
    assert.equal(await Promise.race([phone, sleep(200)]), undefined)
    input.write("\n")
    const { name, host, port, scanned } = await phone
    assert.deepEqual([name, host, port, scanned], ["Pixel", "Android.local", 1111, undefined])
    assert.equal(screen.length, 1)
})

test("lets the user choose between phones, and follows them when they move", onlyMac, async (t) => {
    const announce = announcer(t)
    const { screen, input, print, shown } = keyboard()
    const phone = findPhone(createLink(), { input, print })
    announce("Add", "Iphone1", 1111, visiblePhone("Pixel"))
    announce("Add", "Iphone2", 2222, visiblePhone("Galaxy"))
    await shown(/1 = .*, 2 = /)
    const number = screen.join().match(/(\d) = Galaxy/)[1]
    input.write("\n9\nabc\n") // none of these is a choice

    announce("Rmv", "Iphone2")
    announce("Add", "Iphone3", 3333, visiblePhone("Nokia"))
    await shown(/found Nokia/) // so Galaxy's leaving was seen too
    input.write(`${number}\n`)
    await shown(/Galaxy is no longer visible/)

    announce("Add", "Iphone2", 4444, visiblePhone("Galaxy"))
    let chosen
    while (!(chosen = await Promise.race([phone, sleep(50)]))) input.write(`${number}\n`)
    assert.deepEqual([chosen.name, chosen.port], ["Galaxy", 4444])
})

test("sends right away to the phone that scanned the code", onlyMac, async (t) => {
    const announce = announcer(t)
    const link = createLink()
    const token = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(link.url.split("#key=")[1], "base64url"), "", "advertisingContext", 16))
    const scanned = Buffer.concat([Buffer.from(visiblePhone("Pixel"), "base64url"), Buffer.from([1, 16]), token]).toString("base64url")
    const { input, print, shown } = keyboard()
    const phone = findPhone(link, { input, print })
    announce("Add", "Iphone1", 1111, visiblePhone("Stranger"))
    await shown(/Found Stranger/)
    announce("Add", "Iphone2", 2222, scanned)
    const { name, port, scanned: byCode } = await phone
    assert.deepEqual([name, port, byCode], ["Pixel", 2222, true])
})

test("reads avahi-browse output", () => {
    const line = '=;wlan0;IPv4;I0FCQ0T8n14AAA;_FC9F5ED42C8A._tcp;local;Android.local;192.168.1.5;45678;"n=AAAA"'
    assert.deepEqual(parseAvahiLine(line), { id: "I0FCQ0T8n14AAA", host: "192.168.1.5", port: 45678, endpointInfo: Buffer.alloc(3) })
    assert.deepEqual(parseAvahiLine("-;wlan0;IPv4;I0FCQ0T8n14AAA;_FC9F5ED42C8A._tcp;local"), { id: "I0FCQ0T8n14AAA" })
    assert.equal(parseAvahiLine("+;wlan0;IPv4;I0FCQ0T8n14AAA;_FC9F5ED42C8A._tcp;local"), undefined)
})

test("draws QR codes that scan", () => {
    // Apple's QR reader read this text from the code with this hash.
    const text = "https://quickshare.google/qrcode#key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    const squares = qrCode(text).map((row) => row.map(Number).join("")).join("\n")
    assert.equal(crypto.createHash("sha256").update(squares).digest("hex"), "36cbc10d000b0c11b98d4cdee6f50ebc1c89c778626409e69969529cdf6f6394")
    assert.throws(() => qrCode("x".repeat(107)), /Too long/)
})

test("refuses what it can't send, before showing a code", (t) => {
    const dir = folder(t)
    assert.throws(() => describeFile(path.join(dir, "missing.txt")), /No such file/)
    assert.throws(() => describeFile(dir), /is a folder/)
    fs.writeFileSync(path.join(dir, "a: b?.MP4"), "x")
    const file = describeFile(path.join(dir, "a: b?.MP4"))
    assert.deepEqual([file.name, file.size, file.mimeType], ["a_ b_.MP4", 1, "video/mp4"])
})
