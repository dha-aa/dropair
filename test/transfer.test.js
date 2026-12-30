import test, { mock } from "node:test"
import assert from "node:assert/strict"
import crypto from "crypto"
import fs from "fs"
import net from "net"
import os from "os"
import path from "path"
import { spawn } from "child_process"
import { once } from "events"
import QuickShareConnection from "../quickshare/connection.js"
import Phone, { BYTES, FILE } from "./phone.js"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A receiver in its own temporary folder. */
async function receiver(t, { accept = true, ...options } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dropair-test-"))
    const logs = []
    const requests = []
    const askConsent = async (request) => {
        requests.push(request)
        return typeof accept === "function" ? accept(request) : accept
    }
    const sockets = new Set()
    const server = net.createServer((socket) => {
        sockets.add(socket)
        new QuickShareConnection(socket, { dir, askConsent, log: (line) => logs.push(line), ...options })
    })
    await once(server.listen(0, "127.0.0.1"), "listening")
    t.after(() => {
        for (const socket of sockets) socket.destroy()
        server.close()
        fs.rmSync(dir, { recursive: true, force: true })
    })

    const { port } = server.address()
    return {
        dir, logs, requests, port,
        phone: (options) => new Phone(port, options).connect(),
        saved: () => Object.fromEntries(fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name))])),
        logged: async (pattern) => {
            for (let i = 0; i < 100 && !logs.some((line) => pattern.test(line)); i++) await sleep(20)
            assert.match(logs.join("\n"), pattern)
        },
    }
}

test("saves files and text exactly, and shows the phone's PIN", async (t) => {
    const mac = await receiver(t)
    const phone = await mac.phone()
    const movie = crypto.randomBytes(20_000_000)
    assert.equal(await phone.offer([["movie.mkv", movie], ["शादी 🎉.jpg", Buffer.from("photo")], ["empty.txt", Buffer.alloc(0)]], ["hello"]), true)
    await phone.sendAll()

    const files = mac.saved()
    assert.ok(files["movie.mkv"].equals(movie))
    assert.equal(String(files["शादी 🎉.jpg"]), "photo")
    assert.equal(files["empty.txt"].length, 0)
    assert.equal(String(files[Object.keys(files).find((name) => name.startsWith("Quick Share"))]), "hello")
    assert.equal(mac.requests[0].pin, phone.pin)
    assert.equal(mac.logs.filter((line) => line.startsWith("Saved")).length, 4)
})

test("saves nothing when declined", async (t) => {
    const mac = await receiver(t, { accept: false })
    const phone = await mac.phone()
    assert.equal(await phone.offer([["a.txt", Buffer.from("a")]]), false)
    assert.deepEqual(mac.saved(), {})
})

test("keeps every file when names repeat", async (t) => {
    const mac = await receiver(t)
    fs.writeFileSync(path.join(mac.dir, "IMG.jpg"), "old")
    const phone = await mac.phone()
    await phone.offer([["IMG.jpg", Buffer.from("one")], ["IMG.jpg", Buffer.from("two")]])
    await phone.sendAll()
    assert.deepEqual(Object.entries(mac.saved()).map(([name, data]) => `${name}: ${data}`), ["IMG (1).jpg: one", "IMG (2).jpg: two", "IMG.jpg: old"])
})

test("keeps names inside the folder, visible, short enough and free of terminal codes", async (t) => {
    const mac = await receiver(t)
    const phone = await mac.phone({ name: "Mom\x1b[2J\r\n[Quick Share] ok" })
    await phone.offer([["../../evil.sh", Buffer.from("1")], [" .hidden", Buffer.from("2")], ["a\x1b[8m\u202Egpj.exe", Buffer.from("3")], [`${"श".repeat(200)}.jpg`, Buffer.from("4")]])
    await phone.sendAll()

    const names = Object.keys(mac.saved())
    assert.equal(names.length, 4)
    assert.ok(names.includes("evil.sh") && names.includes("hidden") && names.includes("a[8mgpj.exe"))
    assert.ok(names.every((name) => Buffer.byteLength(name) <= 255))
    assert.ok(names.some((name) => name.startsWith("श") && name.endsWith(".jpg")))
    assert.equal(mac.requests[0].device, "Mom[2J[Quick Share] ok")
})

test("does not call a file saved when the disk write fails", async (t) => {
    const mac = await receiver(t)
    const phone = await mac.phone()
    await phone.offer([["photo.jpg", Buffer.alloc(1000)]])
    const failing = mock.method(fs, "write", (...args) => setTimeout(args.at(-1), 50, Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })))
    t.after(() => failing.mock.restore())
    await phone.sendAll()
    await mac.logged(/ENOSPC/)
    await sleep(50)
    assert.deepEqual(mac.saved(), {})
    assert.doesNotMatch(mac.logs.join("\n"), /Saved/)
})

test("does not save a file that ends early", async (t) => {
    const mac = await receiver(t)
    const phone = await mac.phone()
    await phone.offer([["movie.mp4", Buffer.alloc(4_000_000)]])
    await phone.sendAll({ upTo: 2_000_000 })
    await mac.logged(/incomplete \(2000000 of 4000000 bytes\)/)
    await sleep(50)
    assert.deepEqual(mac.saved(), {})
})

test("removes the unfinished file and says so when the phone disconnects", async (t) => {
    const mac = await receiver(t)
    const phone = await mac.phone()
    await phone.offer([["done.txt", Buffer.from("done")], ["movie.mp4", Buffer.alloc(4_000_000)]])
    await phone.sendFile(phone.files[0])
    await phone.sendFile(phone.files[1], { upTo: 1_000_000, last: false })
    phone.socket.end()
    await mac.logged(/disconnected before everything arrived/)
    await sleep(50)
    assert.deepEqual(Object.keys(mac.saved()), ["done.txt"])
})

test("keeps a complete file when the phone leaves right after sending it", async (t) => {
    const mac = await receiver(t)
    const phone = await mac.phone()
    const data = crypto.randomBytes(3_000_000)
    await phone.offer([["a.bin", data]])
    await phone.sendFile(phone.files[0])
    phone.socket.end()
    await mac.logged(/Saved a\.bin/)
    assert.ok(mac.saved()["a.bin"].equals(data))
})

test("refuses changed data", async (t) => {
    const mac = await receiver(t)
    const phone = await mac.phone()
    await phone.offer([["a.bin", Buffer.alloc(1000)]])
    phone.sendChunk({ id: phone.files[0].id, type: FILE, size: 1000, offset: 0, body: Buffer.alloc(500) })
    phone.sendChunk({ id: phone.files[0].id, type: FILE, size: 1000, offset: 500, body: Buffer.alloc(500), last: true }, { tamper: true })
    await phone.closed
    await mac.logged(/Bad message signature/)
    await sleep(50)
    assert.deepEqual(mac.saved(), {})
})

test("withdraws the question when the phone cancels", async (t) => {
    let withdrawn
    const mac = await receiver(t, { accept: ({ signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(withdrawn = true))) })
    const phone = await mac.phone()
    phone.offer([["a.txt", Buffer.from("a")]])
    while (!mac.requests.length) await sleep(10)
    phone.cancel()
    await phone.closed
    assert.equal(withdrawn, true)
    assert.deepEqual(mac.saved(), {})
    await mac.logged(/cancelled the transfer/)
})

for (const [kind, body] of [["large", Buffer.alloc(1024 * 1024)], ["tiny", Buffer.alloc(1)]]) {
    test(`limits what a phone can store in memory before it is accepted (${kind} chunks)`, async (t) => {
        const mac = await receiver(t)
        const phone = await mac.phone()
        let sent = 0
        while (!phone.socket.destroyed && sent < 60_000) await phone.sendChunk({ id: 7n, type: BYTES, size: 10, offset: sent++ * body.length, body })
        await mac.logged(/too large/)
        assert.equal(mac.requests.length, 0)
    })
}

test("gives up on phones that go silent", async (t) => {
    const mac = await receiver(t, { keepAliveMs: 20, handshakeTimeoutMs: 300 })
    const idle = new Phone(mac.port)
    await idle.closed
    await mac.logged(/took too long to connect/)

    const phone = await mac.phone()
    await phone.offer([["a.bin", Buffer.alloc(1000)]])
    await phone.sendFile(phone.files[0], { upTo: 500, last: false })
    await phone.closed
    await mac.logged(/connection was lost/)
    await sleep(50)
    assert.deepEqual(mac.saved(), {})
})

test("handles many small chunks without warnings", async (t) => {
    const warnings = []
    const onWarning = (warning) => warnings.push(warning.message)
    process.on("warning", onWarning)
    t.after(() => process.off("warning", onWarning))
    const mac = await receiver(t)
    const phone = await mac.phone()
    const data = crypto.randomBytes(3_000_000)
    await phone.offer([["a.bin", data]])
    await phone.sendAll({ chunkSize: 2000 })
    assert.ok(mac.saved()["a.bin"].equals(data))
    assert.deepEqual(warnings, [])
})

test("removes the unfinished file when the program stops", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dropair-test-"))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const program = `
        import net from "net"
        import QuickShareConnection from ${JSON.stringify(new URL("../quickshare/connection.js", import.meta.url).href)}
        const options = { dir: process.argv[1], askConsent: async () => true, log: () => {} }
        const server = net.createServer((socket) => new QuickShareConnection(socket, options))
        server.listen(0, "127.0.0.1", () => console.log(server.address().port))
        process.on("SIGINT", () => process.exit())
    `
    const child = spawn(process.execPath, ["--input-type=module", "-e", program, dir], { stdio: ["ignore", "pipe", "inherit"] })
    const phone = await new Phone(Number(await once(child.stdout, "data"))).connect()
    await phone.offer([["movie.mp4", Buffer.alloc(4_000_000)]])
    await phone.sendFile(phone.files[0], { upTo: 2_000_000, last: false })
    while (!fs.readdirSync(dir).length) await sleep(10)
    child.kill("SIGINT")
    await once(child, "exit")
    assert.deepEqual(fs.readdirSync(dir), [])
})
