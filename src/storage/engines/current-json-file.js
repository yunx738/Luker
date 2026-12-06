import fs from 'node:fs';
import path from 'node:path';
import { HAS_WASM } from '../../runtime-capabilities.js';
import { ByteBoundedLruMap, createTrackedDerivedMap, estimateHeapBytes } from '../../util/byte-budget.js';

// Embedded mobile Node runtimes (Android / jitless iOS) run under ~300-500 MB
// process ceilings, whereas desktop/server Node has a ~4 GB default old-space.
// Bounding parsed JSON documents + lazily attached serialized HTTP
// representations prevents repeated preset / world-book reads across accounts
// from exhausting the Node heap.
const IS_TIGHT_MEMORY_RUNTIME = process.platform === 'android' || !HAS_WASM;
const DEFAULT_JSON_FILE_CACHE_BYTES = IS_TIGHT_MEMORY_RUNTIME
    ? 16 * 1024 * 1024
    : 64 * 1024 * 1024;

function fingerprint(stat) {
    return `${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function estimateEntryBytes(entry) {
    return entry._baseBytes + estimateHeapBytes(entry.derived);
}

/**
 * Creates an isolated byte-bounded LRU cache for parsed JSON files and their
 * fingerprint-bound derived HTTP representations.
 *
 * Parse failures throw and leave any previous cache entry untouched.
 * @param {number} [budgetBytes]
 */
export function createCurrentJsonFileCache(budgetBytes = DEFAULT_JSON_FILE_CACHE_BYTES) {
    const cache = new ByteBoundedLruMap(budgetBytes, { sizeOf: estimateEntryBytes });

    function readCurrentJsonFileEntry(filePath) {
        const key = path.resolve(filePath);
        let stat;
        try {
            stat = fs.statSync(key, { bigint: true });
        } catch (error) {
            if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
                cache.delete(key);
                return null;
            }
            throw error;
        }
        if (!stat.isFile()) {
            cache.delete(key);
            return null;
        }

        const fingerprintValue = fingerprint(stat);
        const cached = cache.get(key);
        if (cached?.fingerprint === fingerprintValue) {
            return cached;
        }

        const value = JSON.parse(fs.readFileSync(key, 'utf8'));
        const entry = {
            fingerprint: fingerprintValue,
            value,
            derived: createTrackedDerivedMap(() => {
                if (cache.peek(key) === entry) {
                    cache.updateSize(key);
                }
            }),
            _baseBytes: estimateHeapBytes(value) + 128,
        };
        cache.set(key, entry);
        return entry;
    }

    function readCurrentJsonFile(filePath) {
        return readCurrentJsonFileEntry(filePath)?.value ?? null;
    }

    function invalidateCurrentJsonFile(filePath) {
        cache.delete(path.resolve(filePath));
    }

    return {
        readCurrentJsonFileEntry,
        readCurrentJsonFile,
        invalidateCurrentJsonFile,
    };
}

const defaultCache = createCurrentJsonFileCache();

const DEFAULT_SINGLETON_IDLE_TTL_MS = 15_000;
const DEFAULT_SINGLETON_MAX_ENTRIES = 4;

/**
 * Fingerprint-validated burst cache for singleton per-account documents such as
 * `settings.json`. Unlike the shared multi-file LRU, an oversized settings
 * document is never declined or self-evicted mid-burst while `/api/settings/fields`
 * and `/api/settings/field` assemble dozens of leaf responses; on tight-memory
 * runtimes an idle timer releases the parsed entry shortly after the burst ends.
 *
 * @param {{ idleTtlMs?: number, maxEntries?: number, expireOnIdle?: boolean }} [options]
 */
export function createSingletonJsonFileCache({
    idleTtlMs = DEFAULT_SINGLETON_IDLE_TTL_MS,
    maxEntries = DEFAULT_SINGLETON_MAX_ENTRIES,
    expireOnIdle = IS_TIGHT_MEMORY_RUNTIME,
} = {}) {
    const entries = new Map();
    const timers = new Map();
    const safeMaxEntries = Math.max(1, Math.floor(Number(maxEntries) || DEFAULT_SINGLETON_MAX_ENTRIES));
    const safeIdleTtlMs = Math.max(0, Math.floor(Number(idleTtlMs) || 0));

    function clearIdleTimer(key) {
        const timer = timers.get(key);
        if (timer !== undefined) {
            clearTimeout(timer);
            timers.delete(key);
        }
    }

    function deleteEntry(key) {
        clearIdleTimer(key);
        entries.delete(key);
    }

    function touchIdleTimer(key, entry) {
        if (!expireOnIdle || safeIdleTtlMs <= 0) {
            return;
        }
        clearIdleTimer(key);
        const timer = setTimeout(() => {
            timers.delete(key);
            if (entries.get(key) === entry) {
                entries.delete(key);
            }
        }, safeIdleTtlMs);
        timer.unref?.();
        timers.set(key, timer);
    }

    function readSingletonJsonFileEntry(filePath) {
        const key = path.resolve(filePath);
        let stat;
        try {
            stat = fs.statSync(key, { bigint: true });
        } catch (error) {
            if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
                deleteEntry(key);
                return null;
            }
            throw error;
        }
        if (!stat.isFile()) {
            deleteEntry(key);
            return null;
        }

        const fingerprintValue = fingerprint(stat);
        const cached = entries.get(key);
        if (cached?.fingerprint === fingerprintValue) {
            entries.delete(key);
            entries.set(key, cached);
            touchIdleTimer(key, cached);
            return cached;
        }

        const value = JSON.parse(fs.readFileSync(key, 'utf8'));
        deleteEntry(key);
        while (entries.size >= safeMaxEntries) {
            const oldestKey = entries.keys().next().value;
            if (oldestKey === undefined) break;
            deleteEntry(oldestKey);
        }

        const entry = {
            fingerprint: fingerprintValue,
            value,
            derived: new Map(),
        };
        entries.set(key, entry);
        touchIdleTimer(key, entry);
        return entry;
    }

    function readSingletonJsonFile(filePath) {
        return readSingletonJsonFileEntry(filePath)?.value ?? null;
    }

    function invalidateSingletonJsonFile(filePath) {
        deleteEntry(path.resolve(filePath));
    }

    return {
        readSingletonJsonFileEntry,
        readSingletonJsonFile,
        invalidateSingletonJsonFile,
    };
}

const defaultSingletonCache = createSingletonJsonFileCache();

export const readCurrentJsonFileEntry = defaultCache.readCurrentJsonFileEntry;
export const readCurrentJsonFile = defaultCache.readCurrentJsonFile;
export const readSingletonJsonFileEntry = defaultSingletonCache.readSingletonJsonFileEntry;
export const readSingletonJsonFile = defaultSingletonCache.readSingletonJsonFile;
export function invalidateCurrentJsonFile(filePath) {
    defaultCache.invalidateCurrentJsonFile(filePath);
    defaultSingletonCache.invalidateSingletonJsonFile(filePath);
}
