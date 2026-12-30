import { spawn } from "child_process"
import { randomEndpointId } from "./endpoint.js"

/** Announces and finds Quick Share devices with the OS's own mDNS tools (no extra packages). */

const SERVICE_TYPE = "_FC9F5ED42C8A._tcp"
const MAX_DEVICES = 20
const isMac = process.platform === "darwin"

// A tool left behind would keep announcing a computer that no longer answers.
const running = new Set()
process.on("exit", () => {
    for (const child of running) child.kill()
})
// SIGHUP: the terminal window was closed.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => process.exit())

/** @returns {Function} stops the tool */
function runTool(cmd, args, { onLine, onStop }) {
    const child = spawn(cmd, args, { stdio: ["ignore", onLine ? "pipe" : "ignore", "ignore"] })
    running.add(child)

    let rest = ""
    child.stdout?.setEncoding("utf8").on("data", (text) => {
        const lines = (rest + text).split("\n")
        rest = lines.pop()
        lines.forEach(onLine)
    })

    const stopped = (reason) => {
        if (running.delete(child)) onStop(reason)
    }
    child.on("error", () => stopped(`could not run ${cmd}`))
    child.on("exit", () => stopped(`${cmd} stopped`))
    return () => {
        running.delete(child)
        child.kill()
    }
}

/** @param {(reason: string) => void} onStop called when the computer is no longer announced */
export function advertise(port, endpointInfo, onStop) {
    // PCP byte, 4-byte endpoint id, service id hash (SHA256("NearbySharing")), 2 reserved bytes.
    const instance = Buffer.concat([Buffer.from([0x23]), Buffer.from(randomEndpointId()), Buffer.from([0xfc, 0x9f, 0x5e, 0, 0])]).toString("base64url")
    const txt = `n=${endpointInfo.toString("base64url")}`
    return isMac
        ? runTool("dns-sd", ["-R", instance, SERVICE_TYPE, "local", String(port), txt], { onStop })
        : runTool("avahi-publish-service", [instance, SERVICE_TYPE, String(port), txt], { onStop })
}

const endpointInfoFrom = (txt) => {
    const value = txt.match(/(?:^|[\s"])n=([\w-]+)/)?.[1]
    return value && Buffer.from(value, "base64url")
}

/** One line of `avahi-browse --parsable --resolve`. */
export function parseAvahiLine(line) {
    const [event, , protocol, id, , , host, address, port, ...txt] = line.split(";")
    if (event === "-") return { id }
    const endpointInfo = event === "=" && protocol === "IPv4" && endpointInfoFrom(txt.join(";"))
    return endpointInfo ? { id, host: address || host, port: Number(port), endpointInfo } : undefined
}

/**
 * @param {object} handlers
 * @param {(device: { id: string, host: string, port: number, endpointInfo: Buffer }) => void} handlers.onDevice
 *   called for every device found, and again when it changes what it announces
 * @param {(id: string) => void} handlers.onGone
 * @param {(reason: string) => void} handlers.onStop can't look any further
 * @returns {Function} stops looking
 */
export function browse({ onDevice, onGone, onStop }) {
    if (!isMac) {
        return runTool("avahi-browse", ["--parsable", "--resolve", SERVICE_TYPE], {
            onStop,
            onLine: (line) => {
                const device = parseAvahiLine(line)
                if (device?.endpointInfo) onDevice(device)
                else if (device) onGone(device.id)
            },
        })
    }

    const lookups = new Map() // instance name -> stop
    const lookUp = (instance) => {
        if (lookups.has(instance) || lookups.size >= MAX_DEVICES) return
        let address
        lookups.set(instance, runTool("dns-sd", ["-L", instance, SERVICE_TYPE, "local"], {
            onStop: () => lookups.delete(instance),
            // "<time> <service> can be reached at Android.local.:1234 (interface 14)", then the TXT record.
            onLine: (line) => {
                const found = line.match(/ can be reached at (\S+?)\.?:(\d+) /)
                if (found) return void (address = { host: found[1], port: Number(found[2]) })
                const endpointInfo = endpointInfoFrom(line)
                if (address && endpointInfo) onDevice({ id: instance, ...address, endpointInfo })
            },
        }))
    }

    const stopBrowsing = runTool("dns-sd", ["-B", SERVICE_TYPE, "local"], {
        onStop,
        // "<time> Add <flags> <interface> <domain> <type> <instance>"
        onLine: (line) => {
            const [, event, instance] = line.match(/^\s*\S+\s+(Add|Rmv)\s.*\s([A-Za-z0-9][\w-]*)\s*$/) || []
            if (event === "Add") lookUp(instance)
            if (event === "Rmv") {
                lookups.get(instance)?.()
                lookups.delete(instance)
                onGone(instance)
            }
        },
    })
    return () => {
        stopBrowsing()
        for (const stop of lookups.values()) stop()
        lookups.clear()
    }
}
