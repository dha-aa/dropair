import test from "node:test"
import assert from "node:assert/strict"
import { PassThrough } from "stream"
import createPrompt from "../quickshare/prompt.js"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function terminal(options) {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} })
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 })
    const screen = { text: "", interrupts: 0, logs: [] }
    output.on("data", (data) => { screen.text += data })
    const ask = createPrompt({ input, output, log: (line) => screen.logs.push(line), onInterrupt: () => screen.interrupts++, ...options })
    return {
        screen,
        type: (text) => input.write(text),
        ask: (name = "a.txt", signal = new AbortController().signal, files = [{ name, size: 5 }]) => ask({ device: "Phone", pin: "1234", files, signal }),
        shown: async (text) => {
            for (let i = 0; i < 100 && !screen.text.includes(text); i++) await sleep(10)
            assert.ok(screen.text.includes(text), `not on screen: ${text}`)
            await sleep(20)
        },
    }
}

for (const [typed, accepted] of [["y\r", true], ["YES\r", true], ["n\r", false], ["\r", false], ["\x04", false]]) {
    test(`${JSON.stringify(typed)} ${accepted ? "accepts" : "declines"}`, async () => {
        const { ask, shown, type } = terminal()
        const answer = ask()
        await shown("Accept?")
        type(typed)
        assert.equal(await answer, accepted)
    })
}

for (const typed of ["y\n", "\n"]) {
    test(`${JSON.stringify(typed)} typed before the question does not answer it`, async () => {
        const { ask, shown, type } = terminal()
        type(typed)
        const answer = ask()
        await shown("Accept?")
        assert.equal(await Promise.race([answer, sleep(200).then(() => "still asking")]), "still asking")
        type("y\r")
        assert.equal(await answer, true)
    })
}

test("Ctrl+C stops the program", async () => {
    const { ask, shown, type, screen } = terminal()
    const answer = ask()
    await shown("Accept?")
    type("\x03")
    assert.equal(await answer, false)
    assert.equal(screen.interrupts, 1)
})

test("a withdrawn question makes room for the next one", async () => {
    const { ask, shown, type } = terminal()
    const phone = new AbortController()
    const first = ask("first.txt", phone.signal)
    await shown("first.txt")
    const second = ask("second.txt")
    phone.abort()
    assert.equal(await first, false)
    await shown("second.txt")
    type("y\r")
    assert.equal(await second, true)
})

test("no answer declines", async () => {
    const { ask, screen } = terminal({ timeoutMs: 50 })
    assert.equal(await ask(), false)
    assert.deepEqual(screen.logs, ["No answer, transfer declined."])
})

test("a long list of files is cut short", async () => {
    const { ask, shown, type, screen } = terminal()
    const answer = ask(undefined, undefined, Array.from({ length: 500 }, (_, i) => ({ name: `${i}.jpg`, size: 2048 })))
    await shown("and 480 more")
    assert.ok(!screen.text.includes("20.jpg"))
    type("n\r")
    await answer
})
