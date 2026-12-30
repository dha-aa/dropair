import test from "node:test"
import assert from "node:assert/strict"
import crypto from "crypto"
import fs from "fs"
import net from "net"
import os from "os"
import path from "path"
import readline from "readline"
import { fileURLToPath } from "url"
import { spawn } from "child_process"
import { once } from "events"
import Phone from "./phone.js"
import QuickShareConnection from "../quickshare/connection.js"

// Runs quickshare/app.js the way the Mac app does.

const ENGINE = fileURLToPath(new URL("../quickshare/app.js", import.meta.url))
const onlyMac = { skip: process.platform !== "darwin" }

function folder(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dropair-test-"))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return dir
}

/** @param {string} dnsSd shell script in place of macOS's dns-sd */
function engine(t, dnsSd, ...args) {
    const bin = folder(t)
    fs.writeFileSync(path.join(bin, "dns-sd"), `#!/bin/sh\n${dnsSd}\n`, { mode: 0o755 })
    const child = spawn(process.execPath, [ENGINE, ...args], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: ["pipe", "pipe", "inherit"] })
    t.after(() => child.kill())

    const events = []
    const waiting = []
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
        events.push(JSON.parse(line))
        waiting.splice(0).forEach((check) => check())
    })
    return {
        child, events, bin,
        tell: (message) => child.stdin.write(`${JSON.stringify(message)}\n`),
        /** The first event of this kind, now or later. */
        event: async (name) => {
            for (;;) {
                const found = events.find(({ event }) => event === name)
                if (found) return found
                await new Promise((resolve) => waiting.push(resolve))
            }
        },
    }
}

/** Starts the receiver. The fake dns-sd writes down the port it is told to announce. */
async function receiver(t, { gateway } = {}) {
    const dir = folder(t)
    const app = engine(t, 'echo "$5" > "$(dirname "$0")/port.new"; mv "$(dirname "$0")/port.new" "$(dirname "$0")/port"; exec sleep 20', "receive", dir)
    if (gateway) fs.writeFileSync(path.join(app.bin, "route"), `#!/bin/sh\necho "    gateway: ${gateway}"\n`, { mode: 0o755 })
    const { name } = await app.event("ready")
    assert.ok(name)
    while (!fs.existsSync(path.join(app.bin, "port"))) await new Promise((resolve) => setTimeout(resolve, 10))
    const port = Number(fs.readFileSync(path.join(app.bin, "port"), "utf8"))
    return { ...app, dir, phone: await new Phone(port).connect() }
}

test("app: receives after the user accepts", onlyMac, async (t) => {
    const app = await receiver(t)
    const photo = crypto.randomBytes(3_000_000)
    const accepted = app.phone.offer([["photo.jpg", photo], ["notes.txt", Buffer.from("hi")]])
    const request = await app.event("request")
    assert.equal(request.pin.length, 4)
    assert.deepEqual(request.files, [{ name: "photo.jpg", size: 3_000_000 }, { name: "notes.txt", size: 2 }])
    app.tell({ do: "answer", id: request.id, accept: true })
    assert.equal(await accepted, true)
    await app.phone.sendAll()
    while (app.events.filter(({ event }) => event === "saved").length < 2) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.ok(fs.readFileSync(path.join(app.dir, "photo.jpg")).equals(photo))
    assert.deepEqual(app.events.filter(({ event }) => event === "progress").at(-1), { event: "progress", id: request.id, bytes: 3_000_002, total: 3_000_002 })
    assert.ok(!app.events.some(({ event }) => event === "failed"))
})

test("app: saves nothing when the user declines, and stops when the app is gone", onlyMac, async (t) => {
    const app = await receiver(t)
    const accepted = app.phone.offer([["photo.jpg", Buffer.from("x")]])
    const { id } = await app.event("request")
    app.tell({ do: "answer", id, accept: false })
    assert.equal(await accepted, false)
    assert.equal((await app.event("over")).id, id)
    assert.deepEqual(fs.readdirSync(app.dir), [])
    app.child.stdin.end()
    await once(app.child, "exit")
})

test("app: withdraws the question when the phone leaves, and keeps running", onlyMac, async (t) => {
    const app = await receiver(t)
    app.phone.offer([["photo.jpg", Buffer.from("x")]]).catch(() => {})
    const { id } = await app.event("request")
    app.phone.socket.destroy()
    assert.equal((await app.event("over")).id, id)
    app.tell({ do: "answer", id, accept: true }) // too late
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(app.child.exitCode, null)
})

for (const [gateway, hotspot] of [["127.0.0.1", true], ["127.0.0.10", false], [undefined, false]]) {
    test(`app: knows whether the phone is our hotspot (gateway ${gateway})`, onlyMac, async (t) => {
        const app = await receiver(t, { gateway })
        app.phone.offer([["photo.jpg", Buffer.from("x")]]).catch(() => {})
        assert.equal((await app.event("request")).hotspot, hotspot)
    })
}

/** The receiver, which works with real phones, plays a phone that dns-sd announces. */
async function sender(t, contents, { accept = true } = {}) {
    const phone = { dir: folder(t), problems: [] }
    const server = net.createServer((socket) => {
        phone.connection = new QuickShareConnection(socket, { dir: phone.dir, log: () => {}, onProblem: (message) => phone.problems.push(message), askConsent: async (request) => {
            phone.request = request
            return accept
        } })
    })
    await once(server.listen(0, "127.0.0.1"), "listening")
    t.after(() => {
        phone.connection?.socket.destroy()
        server.close()
    })

    const file = path.join(folder(t), "movie.mp4")
    fs.writeFileSync(file, contents)
    const info = Buffer.concat([Buffer.from([0x22]), Buffer.alloc(16), Buffer.from([5]), Buffer.from("Pixel")]).toString("base64url")
    const app = engine(t, `if [ "$1" = -B ]; then
    echo "22:24:27.250  Add        2  14 local.               _FC9F5ED42C8A._tcp.  Iphone1"
else
    echo "22:24:27.252  $2._FC9F5ED42C8A._tcp.local. can be reached at 127.0.0.1:${server.address().port} (interface 14)"
    echo " n=${info}"
fi
exec sleep 20`, "send", file)
    const { phones } = await app.event("phones")
    assert.deepEqual(phones, [{ id: "Iphone1", name: "Pixel" }])
    return { ...app, phone }
}

test("app: sends to the phone the user clicks", onlyMac, async (t) => {
    const movie = crypto.randomBytes(3_000_000)
    const app = await sender(t, movie)
    assert.equal(app.phone.connection, undefined)
    app.tell({ do: "choose", phone: "Iphone1" })
    assert.equal((await app.event("sent")).confirmed, true)
    assert.equal((await app.event("asked")).pin, app.phone.request.pin)
    assert.ok(fs.readFileSync(path.join(app.phone.dir, "movie.mp4")).equals(movie))
    assert.equal(app.child.exitCode ?? (await once(app.child, "exit"))[0], 0)
})

test("app: says when the phone declined", onlyMac, async (t) => {
    const app = await sender(t, "x", { accept: false })
    app.tell({ do: "choose", phone: "Iphone1" })
    assert.match((await app.event("failed")).message, /declined on the phone/)
})

test("app: cancelling tells the phone and leaves nothing there", onlyMac, async (t) => {
    const app = await sender(t, Buffer.alloc(300_000_000))
    app.tell({ do: "choose", phone: "Iphone1" })
    await app.event("progress")
    app.tell({ do: "cancel" })
    await once(app.child, "exit")
    while (!app.phone.problems.length || fs.readdirSync(app.phone.dir).length) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.match(app.phone.problems[0], /cancelled the transfer/)
})
