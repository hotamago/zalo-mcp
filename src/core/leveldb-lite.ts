/**
 * Read-only LevelDB reader, just enough for Chromium's "Local Storage/leveldb" folder: write-ahead
 * logs (*.log) and sorted tables (*.ldb, *.sst) with snappy or no compression. No dependency.
 *
 * Used to read Zalo Web's device id (`z_uuid`) from the browser profile on disk. A byte search over
 * the files works most of the time but misses a value split by snappy compression, and cannot tell
 * the newest value from an old one; this reader decodes the blocks and keeps the entry with the
 * highest sequence number.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface LevelEntry {
    key: Buffer;
    value: Buffer | null;
    seq: bigint;
}

/**
 * Decode a varint32/64 (LevelDB uses unsigned LEB128).
 * @returns [value, next position]
 */
export function readVarint(buf: Buffer, pos: number): [number, number] {
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 10; i++) {
        if (pos >= buf.length) throw new Error("varint past end of buffer");
        const b = buf[pos++];
        result += (b & 0x7f) * mul;
        if (!(b & 0x80)) return [result, pos];
        mul *= 128;
    }
    throw new Error("varint too long");
}

/**
 * Snappy raw-format decompression (the block compression LevelDB uses).
 */
export function snappyUncompress(buf: Buffer): Buffer {
    const [len, start] = readVarint(buf, 0);
    let pos = start;
    const out = Buffer.alloc(len);
    let op = 0;
    while (pos < buf.length) {
        const tag = buf[pos++];
        const kind = tag & 3;
        if (kind === 0) {
            let l = tag >> 2;
            if (l >= 60) {
                const n = l - 59;
                l = 0;
                for (let i = 0; i < n; i++) l += buf[pos++] * 2 ** (8 * i);
            }
            l += 1;
            if (pos + l > buf.length || op + l > out.length) throw new Error("snappy literal out of range");
            buf.copy(out, op, pos, pos + l);
            pos += l;
            op += l;
            continue;
        }
        let l;
        let off;
        if (kind === 1) {
            l = ((tag >> 2) & 7) + 4;
            off = ((tag >> 5) << 8) | buf[pos++];
        } else if (kind === 2) {
            l = (tag >> 2) + 1;
            off = buf.readUInt16LE(pos);
            pos += 2;
        } else {
            l = (tag >> 2) + 1;
            off = buf.readUInt32LE(pos);
            pos += 4;
        }
        if (off === 0 || off > op || op + l > out.length) throw new Error("snappy copy out of range");
        for (let i = 0; i < l; i++, op++) out[op] = out[op - off];
    }
    if (op !== out.length) throw new Error("snappy length mismatch");
    return out;
}

/**
 * Split an internal key into user key, sequence and type.
 */
function splitInternalKey(ikey: Buffer): { key: Buffer; seq: bigint; type: number } {
    if (ikey.length < 8) return { key: ikey, seq: 0n, type: 1 };
    const tag = ikey.readBigUInt64LE(ikey.length - 8);
    return { key: ikey.subarray(0, ikey.length - 8), seq: tag >> 8n, type: Number(tag & 0xffn) };
}

/**
 * Entries of one table block (prefix-compressed keys, restart array at the end).
 */
function blockEntries(block: Buffer): Array<{ key: Buffer; value: Buffer }> {
    if (block.length < 4) return [];
    const numRestarts = block.readUInt32LE(block.length - 4);
    const limit = block.length - 4 - 4 * numRestarts;
    const entries = [];
    let pos = 0;
    let last = Buffer.alloc(0);
    while (pos < limit) {
        let shared;
        let nonShared;
        let valueLen;
        [shared, pos] = readVarint(block, pos);
        [nonShared, pos] = readVarint(block, pos);
        [valueLen, pos] = readVarint(block, pos);
        const key = Buffer.concat([last.subarray(0, shared), block.subarray(pos, pos + nonShared)]);
        pos += nonShared;
        const value = block.subarray(pos, pos + valueLen);
        pos += valueLen;
        entries.push({ key, value });
        last = key;
    }
    return entries;
}

/**
 * Read a block by handle, strip its 5-byte trailer and decompress.
 */
function readBlock(file: Buffer, offset: number, size: number): Buffer {
    const data = file.subarray(offset, offset + size);
    const type = file[offset + size];
    if (type === 0) return data;
    if (type === 1) return snappyUncompress(data);
    throw new Error(`unsupported block compression ${type}`);
}

/**
 * Every entry of a sorted table file.
 */
export function readTable(file: Buffer): LevelEntry[] {
    if (file.length < 48) return [];
    const footer = file.subarray(file.length - 48);
    // Footer: metaindex handle, index handle (varint offset + size each), padding, magic.
    const [, p1] = readVarint(footer, 0);
    const [, p2] = readVarint(footer, p1);
    const [indexOff, p3] = readVarint(footer, p2);
    const [indexSize] = readVarint(footer, p3);
    const out = [];
    for (const { value: handle } of blockEntries(readBlock(file, indexOff, indexSize))) {
        const [off, q] = readVarint(handle, 0);
        const [size] = readVarint(handle, q);
        for (const { key: ikey, value } of blockEntries(readBlock(file, off, size))) {
            const { key, seq, type } = splitInternalKey(ikey);
            out.push({ key, value: type === 1 ? value : null, seq });
        }
    }
    return out;
}

/**
 * Every entry of a write-ahead log file (32 KiB blocks of records holding write batches).
 * A torn tail (the browser is writing) is ignored.
 */
export function readLog(file: Buffer): LevelEntry[] {
    const BLOCK = 32768;
    const batches: Buffer[] = [];
    let pending: Buffer[] = [];
    let pos = 0;
    while (pos + 7 <= file.length) {
        const left = BLOCK - (pos % BLOCK);
        if (left < 7) {
            pos += left;
            continue;
        }
        const length = file.readUInt16LE(pos + 4);
        const type = file[pos + 6];
        const start = pos + 7;
        if (type === 0 && length === 0) {
            pos += left; // zero padding up to the block end
            continue;
        }
        if (start + length > file.length) break;
        const frag = file.subarray(start, start + length);
        pos = start + length;
        if (type === 1) batches.push(frag);
        else if (type === 2) pending = [frag];
        else if (type === 3) pending.push(frag);
        else if (type === 4) {
            pending.push(frag);
            batches.push(Buffer.concat(pending));
            pending = [];
        } else break;
    }
    const out = [];
    for (const batch of batches) {
        if (batch.length < 12) continue;
        let seq = batch.readBigUInt64LE(0);
        const count = batch.readUInt32LE(8);
        let p = 12;
        try {
            for (let i = 0; i < count; i++) {
                const tag = batch[p++];
                let klen;
                [klen, p] = readVarint(batch, p);
                const key = batch.subarray(p, p + klen);
                p += klen;
                if (tag === 1) {
                    let vlen;
                    [vlen, p] = readVarint(batch, p);
                    out.push({ key, value: batch.subarray(p, p + vlen), seq });
                    p += vlen;
                } else {
                    out.push({ key, value: null, seq });
                }
                seq += 1n;
            }
        } catch {
            // a malformed batch ends this file's useful content
        }
    }
    return out;
}

/**
 * Encode a Local Storage key the way Chromium stores it: "_" + origin + "\0" + 0x01 + latin1 key.
 * @param origin - e.g. "https://chat.zalo.me"
 */
export function localStorageKey(origin: string, key: string): Buffer {
    return Buffer.concat([Buffer.from(`_${origin}\x00`, "latin1"), Buffer.from([1]), Buffer.from(key, "latin1")]);
}

/**
 * Decode a Chromium Local Storage value: 0x01 + latin1, or 0x00 + UTF-16LE.
 */
export function decodeLocalStorageValue(value: Buffer): string {
    if (!value || value.length === 0) return "";
    if (value[0] === 1) return value.subarray(1).toString("latin1");
    if (value[0] === 0) return value.subarray(1).toString("utf16le");
    return value.toString("utf8");
}

/**
 * Newest value of some Local Storage keys of one origin, read from a profile's leveldb folder.
 * @param dir - ".../<profile>/Local Storage/leveldb"
 * @returns missing or deleted keys map to null
 */
export function readLocalStorage(dir: string, origin: string, keys: string[]): Record<string, string | null> {
    const wanted = new Map(keys.map((k) => [localStorageKey(origin, k).toString("latin1"), k]));
    const best: Map<string, LevelEntry> = new Map();
    let files: string[] = [];
    try {
        files = readdirSync(dir).filter((f) => /\.(log|ldb|sst)$/.test(f));
    } catch {
        files = [];
    }
    for (const f of files) {
        let entries = [];
        try {
            const buf = readFileSync(join(dir, f));
            entries = f.endsWith(".log") ? readLog(buf) : readTable(buf);
        } catch {
            continue; // a file being rewritten by the browser; the others still count
        }
        for (const e of entries) {
            const name = wanted.get(e.key.toString("latin1"));
            if (!name) continue;
            const cur = best.get(name);
            if (!cur || e.seq > cur.seq) best.set(name, e);
        }
    }
    const out: Record<string, string | null> = {};
    for (const k of keys) {
        const e = best.get(k);
        out[k] = e && e.value ? decodeLocalStorageValue(e.value) : null;
    }
    return out;
}
