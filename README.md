# DropAir

Send files between your Mac and an Android phone with the phone's own Quick Share. No app to install on the phone, no browser, no cable.

## Installation

```bash
curl -fsSL https://raw.githubusercontent.com/dha-aa/dropair/refs/heads/main/install.sh | bash
```

This will:
- Clone the repository to `~/.dropair`
- Create a global `dropair` command with npm

## Mac app

```bash
dropair app
```

This builds a small app from the source and puts it in `~/Applications`. It lives in the menu bar, so no terminal is needed:

- **Mac to phone:** right-click a file, then **Share > DropAir**, and click the phone. On the phone, Quick Share's **Receive** page has to be open: Android stays invisible otherwise.
- **Phone to Mac:** the Mac is always in the phone's Quick Share list. Click **Accept** in the card that appears. Files go to Downloads. If the Mac uses the phone's own hotspot, you can tick **Always accept from this phone on its hotspot**; DropAir's menu lists such phones, to undo it.

The first time, macOS asks to allow the local network and the Downloads folder. Turn on **Open at Login** in DropAir's menu to have it always there. It needs macOS 13 or newer and Apple's Command Line Tools (`xcode-select --install`), not Xcode.

The rest of this page is about the terminal commands, which work without the app.

## Phone to computer

1. Connect the phone and the computer to the same Wi-Fi. The phone's own hotspot can work too.
2. In the folder where you want the files, run `dropair`.
3. On the phone, open a file and tap **Share > Quick Share**, then pick your computer.
4. Check that the PIN matches the one on the phone, then type `y` and press Enter.

There is no file size limit. A file never overwrites one with the same name.

## Computer to phone

```bash
dropair send photo.jpg movie.mp4
```

1. Connect the phone and the computer to the same Wi-Fi.
2. On the phone, open Quick Share and go to its **Receive** page.
3. When the terminal shows the phone's name, press Enter.
4. If the phone asks, accept there. The PIN should match the one in the terminal.

If the phone doesn't show up, scan the QR code in the terminal with its camera and open the link. Some phones, such as Samsung's, may only work that way. Folders can't be sent; make a zip first.

Some newer phones can also receive from a Mac's own AirDrop, without DropAir: look for **Share with Apple devices** in the phone's Quick Share settings.

## All commands

```bash
dropair              # Receive files into the current folder
dropair send FILE..  # Send files to a phone
dropair app          # Install the Mac app
dropair --help       # Show help
dropair --uninstall  # Uninstall dropair
dropair --update     # Update dropair
```

## Computer not listed on the phone?

- Turn off **Share with Apple devices** in the phone's Quick Share settings. On some phones it disconnects Wi-Fi while sharing.
- Some office, hotel and cafe networks don't let devices see each other. Try another network.

## Slow?

The Wi-Fi is the limit, not DropAir. A phone's hotspot often uses 2.4 GHz: switch it to 5 GHz in the phone's hotspot settings (on some phones, turn off "Maximise compatibility").

## How it works

DropAir speaks the same protocol as Quick Share, so the phone treats your computer like any other nearby device.

1. **Discovery:** the computer announces itself on the local network with mDNS, as service `_FC9F5ED42C8A._tcp`. The phone looks for that service when you open Quick Share. macOS does this with its built-in `dns-sd`.
2. **Secure connection:** the phone connects directly to the computer. Both sides agree on a secret key (UKEY2 handshake, P-256) and derive the same 4-digit PIN from it, so a matching PIN means nobody is in between.
3. **Your approval:** the phone sends the file names and sizes. Nothing is saved until you accept (the Mac app can remember that for a phone's own hotspot). With no answer in 60 seconds, the transfer is declined.
4. **Transfer:** files arrive in chunks, encrypted with AES-256 and signed with HMAC-SHA256. Each chunk is checked and written straight to disk. If the transfer fails, the unfinished file is deleted.

Sending works the same way with the roles swapped. A phone announces itself while its Receive page is open. The QR code is another way to get it to do that: it holds a link with a one-time key, and the phone that opens it adds a mark made from that key, so DropAir knows it is the right one and connects without asking.

Files go straight between the phone and the computer, not through the internet. It is plain Node.js with no npm packages.

```
cli.js                    The dropair command
quickshare/index.js       Receiving: announces the computer and waits for phones
quickshare/prompt.js      Receiving: asks for approval in the terminal
quickshare/connection.js  Receiving: handshake and saving files
quickshare/send.js        Sending: the send command
quickshare/outgoing.js    Sending: handshake and sending files
quickshare/link.js        Sending: the link in the QR code
quickshare/qr.js          Sending: draws the QR code
quickshare/channel.js     Encryption and messages, for both
quickshare/mdns.js        Announces the computer and finds phones
quickshare/endpoint.js    Device names
quickshare/app.js         What the Mac app runs to do the transfers
quickshare/protobuf.js    Reads and writes the protocol's messages
mac/                      The Mac app and its share menu extension (Swift)
```

Run the tests with `npm test`. They use a simulated phone.

Protocol reference: [NearDrop's PROTOCOL.md](https://github.com/grishka/NearDrop/blob/master/PROTOCOL.md).

## Limitations

- Android only: iPhones don't have Quick Share.
- On Linux, avahi-utils must be installed. DropAir has not been tested there.

## License

MIT
