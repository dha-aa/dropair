# DropAir

Receive files from an Android phone on your Mac with the phone's own Quick Share. No app to install on the phone, no QR code, no browser.

## Installation

```bash
curl -fsSL https://raw.githubusercontent.com/dha-aa/dropair/refs/heads/main/install.sh | bash
```

This will:
- Clone the repository to `~/.dropair`
- Create a global `dropair` command with npm

## Usage

1. Connect the phone and the computer to the same Wi-Fi. The phone's own hotspot can work too.
2. In the folder where you want the files, run `dropair`.
3. On the phone, open a file and tap **Share > Quick Share**, then pick your computer.
4. Check that the PIN matches the one on the phone, then type `y` and press Enter.

There is no file size limit. A file never overwrites one with the same name.

```bash
dropair              # Receive files into the current folder
dropair --help       # Show help
dropair --uninstall  # Uninstall dropair
dropair --update     # Update dropair
```

## Computer not listed on the phone?

- Turn off **Share with Apple devices** in the phone's Quick Share settings. On some phones it disconnects Wi-Fi while sharing.
- Some office, hotel and cafe networks don't let devices see each other. Try another network.

## How it works

DropAir speaks the same protocol as Quick Share, so the phone treats your computer like any other nearby device.

1. **Discovery:** the computer announces itself on the local network with mDNS, as service `_FC9F5ED42C8A._tcp`. The phone looks for that service when you open Quick Share. macOS does this with its built-in `dns-sd`.
2. **Secure connection:** the phone connects directly to the computer. Both sides agree on a secret key (UKEY2 handshake, P-256) and derive the same 4-digit PIN from it, so a matching PIN means nobody is in between.
3. **Your approval:** the phone sends the file names and sizes. Nothing is saved until you type `y`. With no answer in 60 seconds, the transfer is declined.
4. **Transfer:** files arrive in chunks, encrypted with AES-256 and signed with HMAC-SHA256. Each chunk is checked and written straight to disk. If the transfer fails, the unfinished file is deleted.

Files go straight from the phone to the computer, not through the internet. It is plain Node.js with no npm packages.

```
cli.js                    The dropair command
quickshare/index.js       Announces the computer, asks for approval
quickshare/connection.js  Handshake, encryption and saving files
quickshare/protobuf.js    Reads and writes the protocol's messages
```

Protocol reference: [NearDrop's PROTOCOL.md](https://github.com/grishka/NearDrop/blob/master/PROTOCOL.md).

## Limitations

- Receives only: it can't send files to the phone.
- Android only: iPhones don't have Quick Share.
- On Linux, `avahi-publish-service` (avahi-utils) must be installed.

## License

MIT
