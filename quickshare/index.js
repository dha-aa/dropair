import net from "net"
import getCwd from "../utils/cwd.js"
import QuickShareConnection from "./connection.js"
import createPrompt from "./prompt.js"
import { computerName, encodeEndpointInfo } from "./endpoint.js"
import { advertise } from "./mdns.js"

/** Makes this computer show up in Android's Quick Share sheet (same Wi-Fi only). */

// Plenty for a few phones, and a limit on what other devices on the network can use up.
const MAX_CONNECTIONS = 10

const log = (msg) => console.log(`[Quick Share] ${msg}`)

/**
 * @param {object} handlers
 * @param {(socket: net.Socket) => void} handlers.onPhone a phone has connected
 * @param {(name: string) => void} handlers.onReady phones can see this computer, under this name
 * @param {(problem: string) => void} handlers.onStop they no longer can
 */
export function listen({ onPhone, onReady, onStop }) {
    const name = computerName()
    const server = net.createServer((socket) => {
        socket.setNoDelay(true)
        onPhone(socket)
    })

    server.maxConnections = MAX_CONNECTIONS
    server.on("error", (err) => onStop(`Receiver stopped: ${err.message}`))
    server.listen(0, () => {
        advertise(server.address().port, encodeEndpointInfo(name), (reason) => {
            onStop(`Phones can't see this computer: ${reason}.`)
        })
        onReady(name)
    })
    return server
}

/** The `dropair` command: saves received files into the folder it was started in. */
export default function startQuickShare() {
    // Ctrl+C in the prompt arrives as a key, so pass it on as the usual signal.
    const askConsent = createPrompt({ log, onInterrupt: () => process.kill(process.pid, "SIGINT") })

    return listen({
        onPhone: (socket) => new QuickShareConnection(socket, { dir: getCwd(), askConsent, log }),
        onStop: log,
        onReady: (name) => {
            log(`Visible as "${name}" to Android phones on this Wi-Fi.`)
            log(`Files will be saved in ${getCwd()}`)
            log("On the phone: Share > Quick Share > pick this computer. Not listed? Turn off \"Share with Apple devices\" in its Quick Share settings.")
        },
    })
}
