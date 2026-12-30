import readline from "readline"

/** Asks in the terminal whether to accept a transfer. */

const TIMEOUT_MS = 60_000
const DISCARD_MS = 100
const MAX_LISTED_FILES = 20
const MAX_LISTED_NAME = 120

export function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`
    const units = ["KB", "MB", "GB"]
    let size = bytes / 1024
    let unit = 0
    while (size >= 1024 && unit < units.length - 1) {
        size /= 1024
        unit++
    }
    return `${size.toFixed(1)} ${units[unit]}`
}

/**
 * @param {{ log: Function, onInterrupt: Function, input?: object, output?: object, timeoutMs?: number }} options
 * @returns {(request: { device: string, pin: string, files: {name: string, size: number}[], signal: AbortSignal }) => Promise<boolean>}
 */
export default function createPrompt({ log, onInterrupt, input = process.stdin, output = process.stdout, timeoutMs = TIMEOUT_MS }) {
    /** Keys pressed before the question was on screen must not answer it. */
    function discardTypedInput() {
        return new Promise((resolve) => {
            let interrupted = false
            const onData = (data) => { interrupted ||= String(data).includes("\x03") }
            input.setRawMode(true)
            input.on("data", onData)
            input.resume()
            setTimeout(() => {
                input.off("data", onData)
                input.pause()
                input.setRawMode(false)
                if (interrupted) onInterrupt()
                resolve()
            }, DISCARD_MS)
        })
    }

    function printRequest({ device, pin, files }) {
        const lines = files.slice(0, MAX_LISTED_FILES).map(({ name, size }) => {
            const shown = name.length > MAX_LISTED_NAME ? `${name.slice(0, MAX_LISTED_NAME)}…` : name
            return `    ${shown} (${formatSize(size)})`
        })
        if (files.length > MAX_LISTED_FILES) lines.push(`    … and ${files.length - MAX_LISTED_FILES} more`)
        output.write(`\n[Quick Share] ${device} wants to send:\n${lines.join("\n")}\n`)
        output.write(`  PIN: ${pin}  (check it matches the one on the phone)\n`)
    }

    async function ask(request) {
        const { device, signal } = request
        if (signal.aborted) return false
        if (!input.isTTY) {
            log(`Rejected a transfer from ${device}: no terminal to confirm it in.`)
            return false
        }

        await discardTypedInput()
        if (signal.aborted) return false
        printRequest(request)

        return new Promise((resolve) => {
            const rl = readline.createInterface({ input, output })
            let answered = false
            const answer = (accepted) => {
                if (answered) return
                answered = true
                clearTimeout(timer)
                signal.removeEventListener("abort", onAbort)
                rl.close()
                resolve(accepted)
            }
            const onAbort = () => {
                output.write("\n")
                answer(false)
            }
            const timer = setTimeout(() => {
                output.write("\n")
                answer(false)
                log("No answer, transfer declined.")
            }, timeoutMs)

            signal.addEventListener("abort", onAbort)
            rl.on("close", () => answer(false)) // Ctrl+D
            rl.on("SIGINT", () => {
                output.write("\n")
                answer(false)
                onInterrupt()
            })
            rl.question("  Accept? [y/N] ", (text) => answer(/^y(es)?$/i.test(text.trim())))
        })
    }

    // One question at a time, even if two phones send at once.
    let queue = Promise.resolve()
    return (request) => {
        const result = queue.then(() => ask(request))
        queue = result.catch(() => {})
        return result
    }
}
