/**
 * Ring buffer storing messages per thread with cursor-based incremental reads.
 * Shared by both stdio and HTTP MCP transports.
 */

import type { BufferedMessage } from "./message-normalize.ts";

/** A buffered message with its read cursor. */
export type CursorMessage = BufferedMessage & { _cursor: number };

export class MessageBuffer {
    _globalCursor: number;
    _threads: Map<string, { messages: CursorMessage[]; lastActivity: number }>;
    _maxAge: number;
    _maxSize: number;
    /**
     * @param maxSize - Max messages per thread before eviction
     * @param maxAge - Max message age in ms before eviction (default 2h)
     */
    constructor(maxSize: number = 500, maxAge: number = 2 * 60 * 60 * 1000) {
        this._threads = new Map();
        this._maxSize = maxSize;
        this._maxAge = maxAge;
        this._globalCursor = 0;
    }

    /**
     * Add message to thread buffer. Auto-evicts stale messages.
     * @param message - Normalized message object
     */
    push(threadId: string, message: BufferedMessage) {
        if (!this._threads.has(threadId)) {
            this._threads.set(threadId, { messages: [], lastActivity: Date.now() });
        }
        const thread = this._threads.get(threadId)!;
        // Assign global cursor for incremental reads (on the caller's object, as before)
        const stored = Object.assign(message, { _cursor: ++this._globalCursor });
        thread.messages.push(stored);
        thread.lastActivity = Date.now();
        this._evict(threadId);
    }

    /**
     * Whether a thread already holds a message with this id (used before feeding replayed messages).
     */
    has(threadId: string, id: string | number | null | undefined): boolean {
        const thread = this._threads.get(threadId);
        if (!thread || id === null || id === undefined) return false;
        const key = String(id);
        return thread.messages.some((m) => String(m.id) === key);
    }

    /**
     * The buffered message with this id in a thread, or null (zalo_add_reaction looks up its cliMsgId here).
     */
    find(threadId: string, id: string | number): CursorMessage | null {
        const thread = this._threads.get(threadId);
        if (!thread || id === null || id === undefined) return null;
        const key = String(id);
        return thread.messages.find((m) => String(m.id) === key) || null;
    }

    /**
     * Read messages from a thread, optionally since a cursor.
     * @param threadId - If omitted, reads from all threads
     * @param since - Cursor to read from (exclusive)
     * @param maxCount - Max messages to return
     */
    read(
        threadId?: string | null,
        since: number = 0,
        maxCount: number = 20,
    ): { messages: CursorMessage[]; cursor: number; hasMore: boolean } {
        const one = threadId ? this._threads.get(threadId) : undefined;
        const sources = threadId ? (one ? [one] : []) : Array.from(this._threads.values());

        // Collect all messages after cursor, sorted by cursor
        const all: CursorMessage[] = [];
        for (const thread of sources) {
            for (const msg of thread.messages) {
                if (msg._cursor > since) all.push(msg);
            }
        }
        all.sort((a, b) => a._cursor - b._cursor);

        const hasMore = all.length > maxCount;
        const messages = all.slice(0, maxCount);
        const cursor = messages.length > 0 ? messages[messages.length - 1]._cursor : since;

        return { messages, cursor, hasMore };
    }

    /**
     * Advance read cursor — discard messages at or before given cursor.
     * @returns Count of discarded messages
     */
    markRead(cursor: number): number {
        let discarded = 0;
        for (const [, thread] of this._threads) {
            const before = thread.messages.length;
            thread.messages = thread.messages.filter((m) => m._cursor > cursor);
            discarded += before - thread.messages.length;
        }
        return discarded;
    }

    /**
     * Get stats for all threads with buffered messages.
     * @param readCursor - Messages after this cursor are "unread"
     */
    getStats(readCursor: number = 0): Array<{ threadId: string; unread: number; total: number; lastActivity: number }> {
        const stats: { threadId: string; unread: number; total: number; lastActivity: number }[] = [];
        for (const [threadId, thread] of this._threads) {
            if (thread.messages.length === 0) continue;
            const unread = thread.messages.filter((m) => m._cursor > readCursor).length;
            stats.push({
                threadId,
                unread,
                total: thread.messages.length,
                lastActivity: thread.lastActivity,
            });
        }
        return stats;
    }

    /**
     * Get thread type from first buffered message.
     */
    getThreadType(threadId: string): string | null {
        const thread = this._threads.get(threadId);
        return thread?.messages?.[0]?.threadType ?? null;
    }

    /**
     * Evict messages that exceed maxSize or maxAge for a given thread.
     */
    _evict(threadId: string) {
        const thread = this._threads.get(threadId);
        if (!thread) return;

        const now = Date.now();
        // Remove messages older than maxAge
        thread.messages = thread.messages.filter((m) => now - m.timestamp < this._maxAge);
        // Trim to maxSize (keep newest)
        if (thread.messages.length > this._maxSize) {
            thread.messages = thread.messages.slice(thread.messages.length - this._maxSize);
        }
        // Clean up empty threads
        if (thread.messages.length === 0) {
            this._threads.delete(threadId);
        }
    }
}
