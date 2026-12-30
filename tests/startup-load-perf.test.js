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
import { buildDiffablePatchOperations, buildObjectPatchOperations } from '../public/scripts/lib/object-patch-worker.js';
import { fingerprintJsonValue } from '../public/scripts/lib/json-fingerprint.js';
import { applyCommittedSnapshotOperations } from '../public/scripts/util/fast-json-patch.js';
import { shouldUseSettingsPatch } from '../public/scripts/util/settings-patch-threshold.js';
import { applyJsonPatch } from '../src/storage/repositories/json-patch.js';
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

describe('settings-save-coordinator queued incremental saves and snapshot isolation', () => {
    let origFetch;

    beforeEach(() => {
        origFetch = globalThis.fetch;
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        jest.restoreAllMocks();
    });

    test('coalesces overlapping saves without parsing or copying unchanged plugin branches', async () => {
        const store = createSettingsSnapshotStore();
        const live = {
            extension_settings: {
                huge_plugin: { blob: 'z'.repeat(40_000) },
                counter: 0,
            },
            power_user: { theme: 'dark' },
        };
        store.remember(live);
        const initial = store.get();
        let persisted = structuredClone(live);
        const coord = createSettingsSaveCoordinator({
            buildSettingsPayload: () => live,
            getSettingsSnapshot: store.get,
            rememberSettingsSnapshot: store.remember,
            buildObjectPatchOperations,
            shouldUseSettingsPatch,
        });
        const requests = [];
        const gate = Promise.withResolvers();
        globalThis.fetch = jest.fn(async (url, init) => {
            requests.push(url);
            if (requests.length === 1) await gate.promise;
            persisted = applyJsonPatch(persisted, JSON.parse(init.body).operations);
            return { ok: true, status: 200 };
        });

        const parseSpy = jest.spyOn(JSON, 'parse');
        const saves = [1, 2, 3].map(value => {
            live.extension_settings.counter = value;
            return coord.saveSettings();
        });
        expect(requests).toHaveLength(1);
        gate.resolve();
        const results = await Promise.all(saves);
        expect(results.map(r => r.payload.extension_settings.counter)).toEqual([1, 3, 3]);
        expect(requests).toEqual(['/api/settings/patch', '/api/settings/patch']);
        expect(persisted).toEqual(live);
        expect(store.get()).toEqual(persisted);
        expect(store.get().extension_settings.huge_plugin).toBe(initial.extension_settings.huge_plugin);
        expect(initial.extension_settings.counter).toBe(0);
        expect(parseSpy.mock.calls.some(([arg]) => typeof arg === 'string' && arg.length > 10_000)).toBe(false);
    });

    test('persists primitives, arrays, depths 0-5, all 16 JSON type transitions, and / ~ escaped keys with real plain-object-only buildObjectPatchOperations', async () => {
        const store = createSettingsSnapshotStore();
        const live = {
            swipes: true,
            amount_gen: 200,
            username: 'UserA',
            tags: ['fantasy', 'rpg'],
            power_user: {
                theme: 'Dark',
                fast_ui_mode: false,
            },
            extension_settings: {
                __userscripts: {
                    shujuku__userscript_settings_v1: {
                        __acuSettingsWrittenAt: 1000,
                        config_blob: JSON.stringify({ enabled: true, preset: 'alpha', note: 'x'.repeat(80) }),
                    },
                },
                'third-party/shujuku~1': {
                    'nested/flag~0': 'v1',
                    deep1: {
                        deep2: {
                            deep3: {
                                deep4_leaf: 'd5-initial',
                                deep4_arr: [1, 2],
                            },
                        },
                    },
                },
                removable_large: {
                    payload: 'r'.repeat(5_000),
                },
                morph: 'prim-start',
            },
        };

        let serverDoc = JSON.parse(JSON.stringify(live));
        store.remember(live);

        const requests = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            const parsedBody = JSON.parse(init.body);
            requests.push({ url, body: parsedBody });
            if (url === '/api/settings/patch') {
                serverDoc = applyJsonPatch(serverDoc, parsedBody.operations);
            } else if (url === '/api/settings/save') {
                serverDoc = parsedBody;
            }
            return { ok: true, status: 200, statusText: 'OK' };
        });

        const coord = createSettingsSaveCoordinator({
            buildSettingsPayload: () => live,
            getSettingsSnapshot: () => store.get(),
            rememberSettingsSnapshot: (next, meta = {}) => store.remember(next, meta),
            buildObjectPatchOperations,
            applyCommittedSnapshotOperations,
            shouldUseSettingsPatch,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        // 1. First edit (shujuku depth-4 primitive + long JSON string).
        live.extension_settings.__userscripts.shujuku__userscript_settings_v1.__acuSettingsWrittenAt = 2000;
        live.extension_settings.__userscripts.shujuku__userscript_settings_v1.config_blob = JSON.stringify({
            enabled: false,
            preset: 'beta',
            note: 'y'.repeat(80),
        });
        expect((await coord.saveSettings(0, { asyncDiff: false })).ok).toBe(true);
        expect(serverDoc).toEqual(JSON.parse(JSON.stringify(live)));

        // 2. Follow-up edits across depths 1..5, arrays, booleans, numbers, strings, and `/` + `~` keys!
        live.swipes = false;
        live.amount_gen = 512;
        live.username = 'UserB';
        live.tags = ['fantasy', 'sci-fi', 'mystery'];
        live.power_user.theme = 'Light';
        live.power_user.fast_ui_mode = true;
        live.extension_settings.__userscripts.shujuku__userscript_settings_v1.__acuSettingsWrittenAt = 3000;
        live.extension_settings['third-party/shujuku~1']['nested/flag~0'] = 'v2';
        live.extension_settings['third-party/shujuku~1'].deep1.deep2.deep3.deep4_leaf = 'd5-updated';
        live.extension_settings['third-party/shujuku~1'].deep1.deep2.deep3.deep4_arr = [1, 99, 3];
        delete live.extension_settings.removable_large;

        const warmSave = await coord.saveSettings(0, { asyncDiff: false });
        expect(warmSave.ok).toBe(true);
        expect(requests.at(-1).url).toBe('/api/settings/patch');
        // Deleted large section uses compact hashed test op rather than inlining 5 KB payload.
        expect(requests.at(-1).body.operations).toContainEqual({
            op: 'test',
            path: '/extension_settings/removable_large',
            hash: fingerprintJsonValue({ payload: 'r'.repeat(5_000) }),
        });
        expect(serverDoc).toEqual(JSON.parse(JSON.stringify(live)));

        // 3. Exhaustive 16-transition cycle across { primitive, null, array, plainObject } (including empty {} and []).
        const states = [
            { kind: 'primitive', val: 'alpha' },
            { kind: 'primitive2', val: 42 },
            { kind: 'null', val: null },
            { kind: 'emptyObj', val: {} },
            { kind: 'null2', val: null },
            { kind: 'emptyArr', val: [] },
            { kind: 'nonEmptyObj', val: { 0: 99, a: 1 } },
            { kind: 'nonEmptyArr', val: [10, 20] },
            { kind: 'nonEmptyObj2', val: { 0: 99, a: 1, b: true } },
            { kind: 'primitive3', val: false },
            { kind: 'nonEmptyObj3', val: { nested: 'ok' } },
            { kind: 'null3', val: null },
            { kind: 'primitive4', val: 'back-to-str' },
            { kind: 'nonEmptyArr2', val: ['x', 'y'] },
            { kind: 'primitive5', val: 0 },
            { kind: 'emptyObj2', val: {} },
            { kind: 'emptyArr2', val: [] },
            { kind: 'nonEmptyArr3', val: ['only'] },
            { kind: 'null4', val: null },
        ];

        for (const step of states) {
            live.extension_settings.morph = structuredClone(step.val);
            const res = await coord.saveSettings(0, { asyncDiff: false });
            expect(res.ok).toBe(true);
            expect(serverDoc.extension_settings.morph).toEqual(step.val);
        }
    });

    test('persists a revert S0 -> S1 -> S2 -> S1 against the last committed snapshot', async () => {
        const store = createSettingsSnapshotStore();
        const live = { power_user: { theme: 'dark' }, extension_settings: { flag: 'v0' } };
        let serverDoc = structuredClone(live);
        store.remember(live);
        globalThis.fetch = jest.fn(async (url, init) => {
            const body = JSON.parse(init.body);
            serverDoc = url === '/api/settings/patch' ? applyJsonPatch(serverDoc, body.operations) : body;
            return { ok: true, status: 200 };
        });

        const coord = createSettingsSaveCoordinator({
            buildSettingsPayload: () => live,
            getSettingsSnapshot: store.get,
            rememberSettingsSnapshot: store.remember,
            buildObjectPatchOperations,
            shouldUseSettingsPatch,
        });
        for (const [theme, flag] of [['light', 'v1'], ['solarized', 'v2'], ['light', 'v1']]) {
            live.power_user.theme = theme;
            live.extension_settings.flag = flag;
            expect((await coord.saveSettings()).ok).toBe(true);
            expect(serverDoc).toEqual(live);
            expect(store.get()).toEqual(live);
        }
        expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    });

    test('emits compact hashed test ops for large replaced strings and removed objects instead of duplicating old payloads', () => {
        const hugeOld = 'const data = "' + 'a'.repeat(100_000) + '";';
        const hugeNew = hugeOld + '//1';
        const removedEntry = { id: 'entry-1', body: 'b'.repeat(50_000) };
        const initial = {
            extension_settings: {
                scripts: [{ id: 's1', content: hugeOld }, removedEntry],
            },
        };
        const next = {
            extension_settings: {
                scripts: [{ id: 's1', content: hugeNew }],
            },
        };

        const operations = buildObjectPatchOperations(initial, next);
        const testOps = operations.filter(op => op.op === 'test');
        expect(testOps).toEqual([
            { op: 'test', path: '/extension_settings/scripts/0/content', hash: fingerprintJsonValue(hugeOld) },
            { op: 'test', path: '/extension_settings/scripts/1', hash: fingerprintJsonValue(removedEntry) },
        ]);
        // Wire payload carries the new script once, not twice.
        expect(JSON.stringify(operations).length).toBeLessThan(hugeNew.length + 1000);
        // Server-side applyJsonPatch verifies and applies the guarded operations end-to-end.
        expect(applyJsonPatch(initial, operations)).toEqual(next);
    });

    test('buildDiffablePatchOperations diffs top-level Arrays with attachTests:false for chat saves', () => {
        const prevMessages = [
            { name: 'User', is_user: true, mes: 'Hello' },
            { name: 'Bot', is_user: false, mes: 'Old reply' },
        ];
        const nextMessages = [
            { name: 'User', is_user: true, mes: 'Hello' },
            { name: 'Bot', is_user: false, mes: 'Edited reply' },
            { name: 'User', is_user: true, mes: 'Follow-up' },
        ];

        const untestedOps = buildDiffablePatchOperations(prevMessages, nextMessages, {
            maxOperations: 500,
            attachTests: false,
        });
        expect(untestedOps).toEqual([
            { op: 'replace', path: '/1/mes', value: 'Edited reply' },
            { op: 'add', path: '/2', value: { name: 'User', is_user: true, mes: 'Follow-up' } },
        ]);

        const testedOps = buildDiffablePatchOperations(prevMessages, nextMessages, {
            maxOperations: 500,
            attachTests: true,
        });
        expect(testedOps).toEqual([
            { op: 'test', path: '/1/mes', value: 'Old reply' },
            { op: 'replace', path: '/1/mes', value: 'Edited reply' },
            { op: 'add', path: '/2', value: { name: 'User', is_user: true, mes: 'Follow-up' } },
        ]);

        // Plain-object-only wrapper continues to reject root Arrays for sidecar state callers.
        expect(buildObjectPatchOperations(prevMessages, nextMessages)).toEqual([]);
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
