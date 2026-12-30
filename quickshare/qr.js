/**
 * QR codes for the terminal. Always version 5 (37x37 squares) with error
 * correction level L: that holds 106 bytes, enough for a Quick Share link,
 * and keeps everything in a single block.
 */

const SIZE = 37
const DATA_BYTES = 108
const CHECK_BYTES = 26
const MAX_TEXT_BYTES = 106
const ALIGNMENT_CENTER = 30
const QUIET_ZONE = 2

const MASKS = [
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]

/** Multiplication in the field QR codes use, GF(256) modulo 0x11d. */
function multiply(a, b) {
    let result = 0
    for (let bit = 7; bit >= 0; bit--) {
        result = (result << 1) ^ ((result >> 7) * 0x11d)
        result ^= ((b >> bit) & 1) * a
    }
    return result
}

/** Reed-Solomon check bytes: the remainder of dividing the data by the generator polynomial. */
function checkBytes(data) {
    const generator = new Array(CHECK_BYTES).fill(0)
    generator[CHECK_BYTES - 1] = 1
    let root = 1
    for (let i = 0; i < CHECK_BYTES; i++) {
        for (let j = 0; j < CHECK_BYTES; j++) generator[j] = multiply(generator[j], root) ^ (generator[j + 1] || 0)
        root = multiply(root, 2)
    }

    const remainder = new Array(CHECK_BYTES).fill(0)
    for (const byte of data) {
        const factor = byte ^ remainder.shift()
        remainder.push(0)
        generator.forEach((coefficient, i) => { remainder[i] ^= multiply(coefficient, factor) })
    }
    return remainder
}

function codewords(text) {
    const bytes = [...Buffer.from(text)]
    if (bytes.length > MAX_TEXT_BYTES) throw new Error("Too long for a QR code")

    // 4 bits mode (0100, bytes), 8 bits length, the bytes, 4 bits end: that adds up to whole bytes.
    const nibbles = [4, bytes.length >> 4, bytes.length & 15, ...bytes.flatMap((byte) => [byte >> 4, byte & 15]), 0]
    const data = []
    for (let i = 0; i < nibbles.length; i += 2) data.push((nibbles[i] << 4) | nibbles[i + 1])
    for (let pad = 0xec; data.length < DATA_BYTES; pad ^= 0xec ^ 0x11) data.push(pad)
    return [...data, ...checkBytes(data)]
}

/** The error correction level and mask, protected by their own check bits. */
function formatBits(mask) {
    const data = (1 << 3) | mask // 1 is level L
    let remainder = data
    for (let i = 0; i < 10; i++) remainder = (remainder << 1) ^ ((remainder >> 9) * 0x537)
    return ((data << 10) | remainder) ^ 0x5412
}

/** How hard a pattern is to scan, by the four rules of the QR standard. Lower is better. */
function penalty(grid) {
    let score = 0
    const columns = grid.map((_, x) => grid.map((row) => row[x]))
    for (const line of [...grid, ...columns]) {
        const text = line.map(Number).join("")
        for (const run of text.match(/0{5,}|1{5,}/g) || []) score += run.length - 2
        score += 40 * (text.match(/(?=10111010000|00001011101)/g) || []).length
    }
    for (let y = 1; y < SIZE; y++) {
        for (let x = 1; x < SIZE; x++) {
            if (grid[y][x] === grid[y - 1][x] && grid[y][x] === grid[y][x - 1] && grid[y][x] === grid[y - 1][x - 1]) score += 3
        }
    }
    const dark = grid.flat().filter(Boolean).length / (SIZE * SIZE)
    return score + 10 * Math.floor(Math.abs(dark - 0.5) * 20)
}

function draw(words, mask) {
    const grid = Array.from({ length: SIZE }, () => new Array(SIZE).fill(false))
    const reserved = Array.from({ length: SIZE }, () => new Array(SIZE).fill(false))
    const set = (x, y, dark) => {
        if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return
        grid[y][x] = Boolean(dark)
        reserved[y][x] = true
    }

    for (let i = 0; i < SIZE; i++) {
        set(6, i, i % 2 === 0)
        set(i, 6, i % 2 === 0)
    }
    const square = (centerX, centerY, radius, isDark) => {
        for (let y = -radius; y <= radius; y++) {
            for (let x = -radius; x <= radius; x++) set(centerX + x, centerY + y, isDark(Math.max(Math.abs(x), Math.abs(y))))
        }
    }
    for (const [x, y] of [[3, 3], [SIZE - 4, 3], [3, SIZE - 4]]) square(x, y, 4, (ring) => ring !== 2 && ring !== 4)
    square(ALIGNMENT_CENTER, ALIGNMENT_CENTER, 2, (ring) => ring !== 1)

    // Two copies of the format bits, next to the corner squares.
    const format = formatBits(mask)
    for (let i = 0; i < 15; i++) {
        const bit = (format >> i) & 1
        if (i < 8) set(SIZE - 1 - i, 8, bit)
        else set(8, SIZE - 15 + i, bit)
        if (i < 6) set(8, i, bit)
        else if (i < 8) set(8, i + 1, bit)
        else if (i === 8) set(7, 8, bit)
        else set(14 - i, 8, bit)
    }
    set(8, SIZE - 8, true)

    // Data goes up and down in columns two wide, from the right, skipping the vertical timing line.
    let bit = 0
    for (let right = SIZE - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5
        const up = ((right + 1) & 2) === 0
        for (let i = 0; i < SIZE; i++) {
            const y = up ? SIZE - 1 - i : i
            for (const x of [right, right - 1]) {
                if (reserved[y][x]) continue
                const dark = ((words[bit >> 3] ?? 0) >> (7 - (bit & 7))) & 1
                grid[y][x] = Boolean(dark) !== MASKS[mask](x, y)
                bit++
            }
        }
    }
    return grid
}

/** @returns {boolean[][]} rows of squares, true for dark */
export function qrCode(text, mask) {
    const words = codewords(text)
    if (mask !== undefined) return draw(words, mask)
    const grids = MASKS.map((_, i) => draw(words, i))
    const scores = grids.map(penalty)
    return grids[scores.indexOf(Math.min(...scores))]
}

/** Two squares per character, always black on white so that it scans with any terminal theme. */
export function renderQrCode(text) {
    const grid = qrCode(text)
    const color = (x, y) => (grid[y - QUIET_ZONE]?.[x - QUIET_ZONE] ? 16 : 231)
    const width = SIZE + 2 * QUIET_ZONE
    const lines = []
    for (let y = 0; y < width; y += 2) {
        let line = ""
        for (let x = 0; x < width; x++) line += `\x1b[38;5;${color(x, y)};48;5;${color(x, y + 1)}m▀`
        lines.push(`${line}\x1b[0m`)
    }
    return lines.join("\n")
}
