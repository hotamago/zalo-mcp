import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localStorageKey, readLocalStorage, readLog, readTable, snappyUncompress } from "./leveldb-lite.ts";
import type { WithImplicitCoercion } from "buffer";
import { must } from "../../test/support.ts";

function varint(n: number) {
    const out = [];
    while (n >= 0x80) {
        out.push((n & 0x7f) | 0x80);
        n = Math.floor(n / 128);
    }
    out.push(n);
    return Buffer.from(out);
}

/** Snappy stream: a literal of `lit`, then a copy of `copyLen` bytes from `offset` back (kind 2). */
function snappy(lit: Buffer, copyLen: number, offset: number) {
    const parts: Buffer[] = [varint(lit.length + copyLen)];
    parts.push(Buffer.from([((lit.length - 1) << 2) | 0]), lit);
    if (copyLen) {
        const b = Buffer.alloc(3);
        b[0] = ((copyLen - 1) << 2) | 2;
        b.writeUInt16LE(offset, 1);
        parts.push(b);
    }
    return Buffer.concat(parts);
}

/** Internal key: user key + (seq << 8 | type) little endian. */
function ikey(
    key: Uint8Array<ArrayBufferLike> | Buffer<ArrayBufferLike>,
    seq: string | number | bigint | boolean,
    type = 1,
) {
    const t = Buffer.alloc(8);
    t.writeBigUInt64LE((BigInt(seq) << 8n) | BigInt(type));
    return Buffer.concat([key, t]);
}

/** One table block (no prefix sharing) with a single restart point. */
function block(entries: Buffer<ArrayBuffer>[][]) {
    const parts = [];
    for (const [k, v] of entries) parts.push(varint(0), varint(k.length), varint(v.length), k, v);
    const restarts = Buffer.alloc(8);
    restarts.writeUInt32LE(0, 0);
    restarts.writeUInt32LE(1, 4);
    return Buffer.concat([...parts, restarts]);
}

/** A sorted-table file: one data block (optionally snappy) + index block + footer. */
function table(entries: Buffer<ArrayBuffer>[][], { compress = false } = {}) {
    let data = block(entries);
    let type = 0;
    if (compress) {
        data = snappy(data, 0, 0);
        type = 1;
    }
    const dataPart = Buffer.concat([data, Buffer.from([type, 0, 0, 0, 0])]);
    const handle = Buffer.concat([varint(0), varint(data.length)]);
    const index = block([[Buffer.from("zzzz"), handle]]);
    const indexOff = dataPart.length;
    const indexPart = Buffer.concat([index, Buffer.from([0, 0, 0, 0, 0])]);
    const footer = Buffer.alloc(48);
    const hs = Buffer.concat([varint(0), varint(0), varint(indexOff), varint(index.length)]);
    hs.copy(footer, 0);
    footer.writeBigUInt64LE(0xdb4775248b80fb57n, 40);
    return Buffer.concat([dataPart, indexPart, footer]);
}

/** A log file with one FULL record holding one batch of puts. */
function log(seq: number | bigint, puts: [Buffer, Buffer][]) {
    const parts: Buffer[] = [Buffer.alloc(12)];
    parts[0].writeBigUInt64LE(BigInt(seq), 0);
    parts[0].writeUInt32LE(puts.length, 8);
    for (const [k, v] of puts) parts.push(Buffer.from([1]), varint(k.length), k, varint(v.length), v);
    const batch = Buffer.concat(parts);
    const head = Buffer.alloc(7);
    head.writeUInt16LE(batch.length, 4);
    head[6] = 1;
    return Buffer.concat([head, batch]);
}

const val = (s: WithImplicitCoercion<string>) => Buffer.concat([Buffer.from([1]), Buffer.from(s, "latin1")]);
const ORIGIN = "https://chat.zalo.me";

test("snappy: literals and back-references", () => {
    assert.equal(snappyUncompress(snappy(Buffer.from("abcd"), 6, 4)).toString(), "abcdabcdab");
});

test("sorted table entries are decoded, compressed or not", () => {
    for (const compress of [false, true]) {
        const k = localStorageKey(ORIGIN, "z_uuid");
        const entries = readTable(table([[ikey(k, 5), val("old")]], { compress }));
        assert.equal(entries.length, 1);
        assert.equal(entries[0].seq, 5n);
        assert.equal(must(entries[0].value).subarray(1).toString(), "old");
    }
});

test("log batches are decoded with consecutive sequence numbers", () => {
    const k1 = localStorageKey(ORIGIN, "a");
    const k2 = localStorageKey(ORIGIN, "b");
    const e = readLog(
        log(10, [
            [k1, val("1")],
            [k2, val("2")],
        ]),
    );
    assert.deepEqual(
        e.map((x) => x.seq),
        [10n, 11n],
    );
});

test("readLocalStorage keeps the newest value across files, ignores other origins and torn files", () => {
    const dir = mkdtempSync(join(tmpdir(), "ldb-"));
    const k = localStorageKey(ORIGIN, "z_uuid");
    writeFileSync(
        join(dir, "000005.ldb"),
        table(
            [
                [ikey(k, 3), val("older")],
                [ikey(localStorageKey("https://evil.example", "z_uuid"), 99), val("evil")],
            ],
            { compress: true },
        ),
    );
    writeFileSync(join(dir, "000007.log"), log(8, [[k, val("newest")]]));
    writeFileSync(
        join(dir, "000009.ldb"),
        Buffer.from("garbage that is not a table at all, longer than forty-eight bytes......"),
    );
    const utf16 = Buffer.concat([Buffer.from([0]), Buffer.from("tiếng", "utf16le")]);
    writeFileSync(join(dir, "000010.log"), log(20, [[localStorageKey(ORIGIN, "zlang"), utf16]]));
    assert.deepEqual(readLocalStorage(dir, ORIGIN, ["z_uuid", "zlang", "missing"]), {
        z_uuid: "newest",
        zlang: "tiếng",
        missing: null,
    });
});
