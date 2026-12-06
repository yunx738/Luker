// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { write as writeCardChunk } from '../src/character-card-parser.js';
import {
    diskCache,
    getCacheKey,
    getCachedShallowCharacter,
    invalidateCharacterCardMemoryCache,
    primeCharacterCardCache,
    rememberShallowCharacter,
} from '../src/characters/cache.js';
import { getCharactersSnapshot } from '../src/characters/service.js';
import { resolveJsonResourceRepresentation } from '../src/http-resource-cache.js';
import { createSingletonJsonFileCache } from '../src/storage/engines/current-json-file.js';
import { getChatRepo, initStorage } from '../src/storage/index.js';
import {
    MAX_PARSED_FETCH_LOG_BODY_CHARS,
    clearFrontendLogs,
    installFrontendLogCapture,
    setFrontendConsoleDebugLoggingEnabled,
    summarizeRequestBodyForLog,
} from '../public/scripts/frontend-log-manager.js';
import {
    createSettingsSaveCoordinator,
    createSettingsSnapshotStore,
} from '../public/scripts/lib/settings-save-coordinator.js';
import { applyCommittedSnapshotOperations, compare } from '../public/scripts/util/fast-json-patch.js';
import {
    createCanonicalNameIndex,
    findCanonicalIndexInList,
    findCanonicalNameInList,
} from '../public/scripts/util/lookup-name.js';

const seedPath = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));

describe('createSingletonJsonFileCache burst retention and invalidation', () => {
    let tempDir;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-singleton-json-'));
    });

    afterEach(() => {
        jest.useRealTimers();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('retains oversized settings document and derived field representations across bursts until invalidated or idle', () => {
        jest.useFakeTimers();
        const fp = path.join(tempDir, 'settings.json');
        const payload = {
            extension_settings: {
                heavy_a: { blob: 'a'.repeat(50_000) },
                heavy_b: { blob: 'b'.repeat(50_000) },
            },
            swipes: true,
        };
        fs.writeFileSync(fp, JSON.stringify(payload), 'utf8');

        const cache = createSingletonJsonFileCache({ idleTtlMs: 5_000, maxEntries: 2, expireOnIdle: true });
        const parseSpy = jest.spyOn(JSON, 'parse');
        try {
            const first = cache.readSingletonJsonFileEntry(fp);
            expect(parseSpy).toHaveBeenCalledTimes(1);

            const repr = resolveJsonResourceRepresentation({
                account: 'u1',
                resource: 'settings:field:/extension_settings/heavy_a',
                value: first.value.extension_settings.heavy_a,
                cacheEntry: first,
            });
            expect(repr.etag).toMatch(/^W\/"/);

            // Repeated reads during field assembly reuse the same parsed entry & derived map.
            for (let i = 0; i < 10; i += 1) {
                expect(cache.readSingletonJsonFileEntry(fp)).toBe(first);
            }
            expect(parseSpy).toHaveBeenCalledTimes(1);

            // Advancing past idle TTL drops the oversized entry so RAM is reclaimed.
            jest.advanceTimersByTime(6_000);
            const afterIdle = cache.readSingletonJsonFileEntry(fp);
            expect(afterIdle).not.toBe(first);
            expect(parseSpy).toHaveBeenCalledTimes(2);

            // Explicit invalidation forces a fresh read immediately.
            cache.invalidateSingletonJsonFile(fp);
            const afterInvalidate = cache.readSingletonJsonFileEntry(fp);
            expect(afterInvalidate).not.toBe(afterIdle);
            expect(parseSpy).toHaveBeenCalledTimes(3);
        } finally {
            parseSpy.mockRestore();
        }
    });
});

describe('shallow character projection cache', () => {
    let previousDataRoot;
    let tempRoot;

    beforeAll(() => {
        previousDataRoot = globalThis.DATA_ROOT;
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-shallow-char-'));
        globalThis.DATA_ROOT = tempRoot;
    });

    afterAll(() => {
        diskCache.dispose();
        globalThis.DATA_ROOT = previousDataRoot;
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('serves warm shallow snapshots without re-reading diskCache while keeping chat metadata fresh and isolated', async () => {
        const userRoot = path.join(tempRoot, 'u1');
        const charactersDir = path.join(userRoot, 'characters');
        const chatsDir = path.join(userRoot, 'chats');
        fs.mkdirSync(charactersDir, { recursive: true });
        fs.mkdirSync(chatsDir, { recursive: true });

        const directories = { root: userRoot, characters: charactersDir, chats: chatsDir };
        await initStorage({ mode: 'fs', directoriesByHandle: () => directories });

        const cardBytes = writeCardChunk(fs.readFileSync(seedPath), JSON.stringify({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'Heroine',
                description: 'x'.repeat(20_000),
                tags: ['mage'],
                extensions: { fav: true, world: 'LoreA', luker: { dedicated_personas: [] } },
            },
        }));
        const cardPath = path.join(charactersDir, 'Heroine.png');
        fs.writeFileSync(cardPath, cardBytes);

        const owner = { handle: 'u1', directories };
        const cold = await getCharactersSnapshot(owner, { shallow: true });
        expect(cold).toHaveLength(1);
        expect(cold[0].name).toBe('Heroine');
        expect(cold[0].shallow).toBe(true);
        cold[0].data.tags.push('mutated-by-caller');

        // Evict full card memoryCache to simulate Android (where full memoryCache is skipped).
        const cacheKey = getCacheKey(cardPath);
        rememberShallowCharacter(cacheKey, (await getCharactersSnapshot(owner, { shallow: true }))[0]);
        expect(getCachedShallowCharacter(cacheKey)?.data.tags).toEqual(['mage']);

        await getChatRepo().save(
            'u1',
            'Heroine',
            'chat-1',
            { user_name: 'User', character_name: 'Heroine', chat_metadata: {} },
            [{ name: 'Heroine', is_user: false, mes: 'hi' }],
            null,
        );

        const diskSpy = jest.spyOn(diskCache, 'instance');
        try {
            const warm = await getCharactersSnapshot(owner, { shallow: true });
            expect(warm).toHaveLength(1);
            expect(warm[0].data.tags).toEqual(['mage']);
            expect(warm[0].date_last_chat).toBeGreaterThan(0);
            expect(diskSpy).not.toHaveBeenCalled();
        } finally {
            diskSpy.mockRestore();
        }

        // Invalidating card memory cache clears shallow cache as well.
        invalidateCharacterCardMemoryCache([cardPath]);
        expect(getCachedShallowCharacter(cacheKey)).toBeUndefined();

        rememberShallowCharacter(cacheKey, cold[0]);
        await primeCharacterCardCache(cardPath, JSON.stringify({ spec: 'chara_card_v2', data: { name: 'Heroine2' } }));
        expect(getCachedShallowCharacter(cacheKey)).toBeUndefined();
    });
});

describe('settings-save-coordinator queued incremental saves and deferred worker sync', () => {
    let origFetch;

    beforeEach(() => {
        origFetch = globalThis.fetch;
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        jest.restoreAllMocks();
    });

    test('preserves incremental section cache across overlapping saves without redundant worker postMessage or full JSON.parse', async () => {
        const workerMessages = [];
        const fakeWorker = { postMessage: (msg) => workerMessages.push(msg) };
        const store = createSettingsSnapshotStore();

        const live = {
            extension_settings: {
                huge_plugin: { blob: 'z'.repeat(40_000) },
                counter: 0,
            },
            power_user: { theme: 'dark' },
        };
        const baselineSerialized = JSON.stringify(live);
        store.remember(JSON.parse(baselineSerialized), {
            serialized: baselineSerialized,
            syncWorker: true,
            takeOwnership: true,
            worker: fakeWorker,
        });
        workerMessages.length = 0;

        let persisted = JSON.parse(baselineSerialized);
        const diffWorkerMock = jest.fn(async () => {
            throw new Error('worker diff should not be needed when incremental section cache hits');
        });

        const coord = createSettingsSaveCoordinator({
            buildSettingsPayload: () => live,
            getSettingsSnapshot: () => store.get(),
            rememberSettingsSnapshot: (next, meta = {}) => store.remember(next, { ...meta, worker: fakeWorker }),
            onSettingsPersisted: (next) => { persisted = next; },
            applyPersistedSettingsPatch: (ops) => {
                persisted = applyCommittedSnapshotOperations(persisted, ops);
            },
            diffSerializedSettingsWithWorker: diffWorkerMock,
            buildObjectPatchOperations: (prev, next) => compare(prev, next),
            applyCommittedSnapshotOperations,
            shouldUseSettingsPatch: (ops) => ops.length > 0,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        const gates = [];
        const requests = [];
        globalThis.fetch = jest.fn((url, init) => {
            requests.push({ url, body: JSON.parse(init.body) });
            const gate = Promise.withResolvers();
            gates.push(gate);
            return gate.promise;
        });

        // First save warms section cache and enters in-flight state.
        live.extension_settings.counter = 1;
        const p1 = coord.saveSettings(0, { asyncDiff: false });

        // Queue two more saves while p1 is still in-flight!
        const parseSpy = jest.spyOn(JSON, 'parse');
        live.extension_settings.counter = 2;
        const p2 = coord.saveSettings(0, { asyncDiff: true });
        live.extension_settings.counter = 3;
        const p3 = coord.saveSettings(0, { asyncDiff: true });

        // Neither p2 nor p3 parsed the unchanged 40 KB huge_plugin section!
        const hugeParses = parseSpy.mock.calls.filter(([arg]) => typeof arg === 'string' && arg.length > 10_000);
        expect(hugeParses).toHaveLength(0);
        parseSpy.mockRestore();

        for (let i = 0; i < 3; i += 1) {
            while (gates.length <= i) await Promise.resolve();
            gates[i].resolve({ ok: true, status: 200, statusText: 'OK' });
            await Promise.resolve();
        }

        const outcomes = await Promise.all([p1, p2, p3]);
        expect(outcomes.every(o => o.ok)).toBe(true);
        expect(requests.map(r => r.url)).toEqual(['/api/settings/patch', '/api/settings/patch', '/api/settings/patch']);
        expect(diffWorkerMock).not.toHaveBeenCalled();
        expect(persisted.extension_settings.counter).toBe(3);
        expect(store.get().extension_settings.counter).toBe(3);

        // Incremental saves deferred worker sync instead of posting 40 KB strings on every save,
        // while keeping the latest serialized payload ready if a worker diff is ever needed later.
        expect(workerMessages).toHaveLength(0);
        const lazySeed = store.getWorkerSeedPayload(store.get());
        expect(typeof lazySeed.previousSerialized).toBe('string');
        expect(JSON.parse(lazySeed.previousSerialized).extension_settings.counter).toBe(3);
    });
});

describe('frontend-log-manager fetch request body summary', () => {
    beforeEach(() => {
        if (!globalThis.window) {
            globalThis.window = {
                location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
                addEventListener: () => {},
            };
        }
        installFrontendLogCapture();
        clearFrontendLogs();
    });

    afterEach(() => {
        setFrontendConsoleDebugLoggingEnabled(false, { announce: false });
        jest.restoreAllMocks();
    });

    test('parses small JSON bodies once and skips JSON.parse on oversized payloads', async () => {
        const parseSpy = jest.spyOn(JSON, 'parse');
        const smallSummary = summarizeRequestBodyForLog(JSON.stringify({ model: 'gpt-4o', operations: [{ op: 'replace' }] }));
        expect(smallSummary).toMatchObject({
            kind: 'json',
            model: 'gpt-4o',
            operation_count: 1,
        });
        expect(parseSpy).toHaveBeenCalledTimes(1);

        parseSpy.mockClear();
        const hugeBody = `{"blob":"${'x'.repeat(MAX_PARSED_FETCH_LOG_BODY_CHARS + 1024)}"}`;
        const hugeSummary = summarizeRequestBodyForLog(hugeBody);
        expect(hugeSummary).toEqual({
            kind: 'json_oversized',
            chars: hugeBody.length,
        });
        expect(parseSpy).not.toHaveBeenCalled();
    });
});

describe('createCanonicalNameIndex parity with linear lookup helpers', () => {
    test('matches findCanonicalNameInList and findCanonicalIndexInList across exact, NFC, variation-selector, and case-folded inputs', () => {
        const list = ['  padded  ', 'default', 'Default', 'Cafe\u0301\uFE0F', 'World_Alpha', ''];
        const index = createCanonicalNameIndex(list);

        const queries = [
            ['padded', { caseInsensitive: false }],
            ['Default', { caseInsensitive: true }],
            ['DEFAULT', { caseInsensitive: true }],
            ['DEFAULT', { caseInsensitive: false }],
            ['Caf\u00E9', { caseInsensitive: false }],
            ['caf\u00E9', { caseInsensitive: true }],
            ['world_alpha', { caseInsensitive: true }],
            ['missing', { caseInsensitive: true }],
            ['', { caseInsensitive: true }],
        ];

        for (const [query, opts] of queries) {
            expect(index.findName(query, opts)).toBe(findCanonicalNameInList(list, query, opts));
            expect(index.findIndex(query, opts)).toBe(findCanonicalIndexInList(list, query, opts));
        }
    });
});
