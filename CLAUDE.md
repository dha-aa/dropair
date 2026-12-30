# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

DropAir is a CLI that exchanges files with Android's own Quick Share: `dropair` makes the computer show up in the phone's share sheet and saves what it sends, `dropair send` sends files to a phone that has Quick Share's Receive page open or scans the QR code. It is plain Node.js (ES modules) with no npm dependencies.

`AGENTS.md` was written for an earlier version with a web UI. The folders it names (`public/`, `upload/`, `downlaod/`, `server.js`) no longer exist; the last commit that has them is `13ff207`.

## Commands

There is no build step or linter.

```bash
npm test                                     # all tests, about a second
node --test --test-name-pattern="names repeat" test/*.test.js   # one test

# Run the working copy. Files are saved in the current folder, so don't run it from the repo.
mkdir -p /tmp/dropair-test && cd /tmp/dropair-test && node <repo>/cli.js

node --check quickshare/connection.js        # syntax check one file
dns-sd -B _FC9F5ED42C8A._tcp local           # macOS: is the computer being announced?
pgrep -fl "dns-sd -R"                        # announcement left running after exit?
```

- The global `dropair` command runs a separate clone in `~/.dropair`, not this repo. `dropair --update` does a `git pull` there, so whatever is pushed to `main` is what users get.
- Accepting a transfer needs a real terminal: when stdin is not a TTY, every transfer is declined. Automated runs need a pty.
- `test/phone.js` is a simulated phone for the receiving tests; the sending tests use the receiver as the phone. Both come from the same reading of the protocol, so confirm protocol changes with a real phone. `test/app.test.js` runs `quickshare/app.js` as the Mac app does. The tests don't cover the Swift code, `send.js` as a command and signals: check those by running the app in a pty, and keep reading its output, because Node waits for the terminal to take it.
- To try discovery without announcing anything on the network, put a `dns-sd` script on the `PATH` that runs `/usr/bin/dns-sd -lo "$@"`.

## Architecture

**Receiving:** `cli.js` calls `startQuickShare()` in `quickshare/index.js`, which opens a TCP server on a random port, announces it over mDNS and creates one `QuickShareConnection` (`quickshare/connection.js`) per incoming socket. `connection.js` owns the protocol and saving files, and gets `askConsent` (from `quickshare/prompt.js`, the terminal question), `log` and the target folder passed in.

**Sending:** `send.js` shows the QR code (`link.js`, `qr.js`) and looks for phones (`mdns.js`). It connects by itself only to the phone that opened the link; a phone that is merely visible could be anybody's, so that takes a key press. Then it connects and runs an `OutgoingConnection` (`outgoing.js`).

`Channel` (`channel.js`) is the base class of both connections: framing, key derivation, encryption, keep-alives and BYTES payloads. The connecting side is the UKEY2 "client", so roles and keys are swapped when sending.

**Mac app** (`mac/`, installed by `dropair app` = `mac/build.sh`): a menu bar app that only draws the cards. Transfers are done by `quickshare/app.js`, copied into the app and run as a child process: one for receiving, one per send, with JSON lines on stdin/stdout (`Event` in `Engine.swift` is the other end). It exits when stdin closes, so nothing outlives the app. `Share.swift` is the share menu extension; it is sandboxed, so it only hands the files to the app.

- It has to build with just the Command Line Tools: no Xcode project and no `@State` (a macro that comes with Xcode).
- The cards' window never becomes active, so that typing can't answer a request. macOS draws standard buttons and progress bars grey there; that's why `Cards.swift` draws its own.
- The app keeps announcing this Mac, so lists of phones leave out this computer's own name (`nameOfOther()`).
- Accepting without a question is only possible for the phone whose hotspot the Mac uses (`isOurHotspot()`). A device's name can be faked and we can't check Google's certificates, so never trust a name alone.
- It is signed ad hoc, so macOS may ask for its permissions again after a rebuild.
- `NO_INSTALL=1 mac/build.sh <folder>` builds without installing. To run the app's code without touching the real Downloads folder, set `CFFIXED_USER_HOME`.

**Discovery** (`mdns.js`) uses the OS's tools as child processes: `dns-sd` on macOS, `avahi-publish-service` and `avahi-browse` on Linux. The child must be killed on every way out (exit, SIGINT, SIGTERM, SIGHUP), otherwise the phone keeps listing a computer that no longer answers.

**Connections** are state machines; `handleHandshake` and `onSharingFrame` dispatch on `this.state`. Receiving:

`connectionRequest → ukeyClientInit → ukeyClientFinish → connectionResponse → pairedKeyEncryption → pairedKeyResult → introduction → waitingForConsent → receiving`

Sending: `ukeyServerInit → connectionResponse → pairedKeyEncryption → pairedKeyResult → waitingForAccept → sending → sent`

Frames up to `connectionResponse` are plain; after it `this.encrypted` is set and everything goes through the encrypted layer. A file chunk is nested like this:

length-prefixed TCP frame → SecureMessage (HMAC-SHA256, AES-256-CBC) → device-to-device message (sequence number) → OfflineFrame → payload transfer → file bytes

Setup messages ("sharing frames") and shared text travel as BYTES payloads through the same path; files are FILE payloads. The protocol reference is [NearDrop's PROTOCOL.md](https://github.com/grishka/NearDrop/blob/master/PROTOCOL.md).

Things that are easy to break:

- `decode()` returns views into the receive or decryption buffer. Copy with `Buffer.from()` anything kept beyond the current call.
- Payload ids are signed 64-bit: read them with `bigint()`, not `int()`.
- A file counts as saved only in `onFileClosed()`: disk errors can show up after the last write. Every other ending has to delete it, including the program being stopped (`unfinishedFiles`).
- When the disk is slower than the network the socket is paused until the stream drains. An ended stream never emits `drain`, so `onFileClosed()` has to unblock the socket too.
- File names from the phone go through `safeFileName()` and `createFile()`: nothing may leave the target folder or overwrite an existing file. All text from the phone goes through `cleanText()` before it reaches the terminal.
- Anyone on the network can connect. Whatever is stored before the user accepts needs a limit (`MAX_FRAME`, `bytesCost`, `handshakeTimeoutMs`, `MAX_CONNECTIONS`).
- Keys pressed before the question is shown must not answer it (`discardTypedInput()`), and `signal` withdraws the question when the phone leaves.

## Discovery notes

- Sending to a Mac connected through the phone's own hotspot has worked with a real phone, although other projects report that it can't.
- According to rquickshare users, "Share with Apple devices" in the phone's Quick Share settings can disconnect Wi-Fi while sharing, which hides the computer. The startup message mentions it for that reason.
- Android doesn't announce itself all the time. Normally a Bluetooth LE broadcast triggers it, which macOS doesn't let apps send. Opening Quick Share's Receive page works too (tried with a real phone), and so does opening a `quickshare.google/qrcode#key=` link; NearDrop says Samsung phones need the link.
