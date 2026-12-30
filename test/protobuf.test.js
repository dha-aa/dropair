import test from "node:test"
import assert from "node:assert/strict"
import { encode, decode } from "../quickshare/protobuf.js"

// Bytes from the protobuf encoding guide, not produced by encode() itself.
test("matches the protobuf wire format", () => {
    assert.equal(encode([[1, "varint", 150]]).toString("hex"), "089601")
    assert.equal(encode([[2, "bytes", "testing"]]).toString("hex"), "120774657374696e67")
    assert.equal(encode([[1, "varint", -2n]]).toString("hex"), "08feffffffffffffffff01")

    const message = decode(Buffer.from("089601120774657374696e67", "hex"))
    assert.equal(message.int(1), 150)
    assert.equal(message.string(2), "testing")
    assert.equal(decode(Buffer.from("08feffffffffffffffff01", "hex")).bigint(1), -2n)
})

test("refuses cut-off messages", () => {
    assert.throws(() => decode(Buffer.from("1207746573", "hex")), /Truncated field/)
    assert.throws(() => decode(Buffer.from("0896", "hex")), /Truncated varint/)
})
