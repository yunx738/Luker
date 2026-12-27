// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { compare, applyPatch, applyCommittedSnapshotOperations } from '../../public/scripts/util/fast-json-patch.js';
import { buildPlainObjectPatchOperations } from '../../public/scripts/lib/object-patch-diff.js';
import { createSettingsSaveCoordinator, createSettingsSnapshotStore, createCopyOnWriteView } from '../../public/scripts/lib/settings-save-coordinator.js';
import { shouldUseSettingsPatch } from '../../public/scripts/util/settings-patch-threshold.js';
import { saveSettingsChecked } from '../../public/scripts/lens-shared/model/patch.js';

describe('settings-save-coordinator saveSettings onSaved ack chain', () => {
    let origFetch;
    let extensionSettings;
    let coordinator;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        extensionSettings = {};
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        coordinator = createSettingsSaveCoordinator({
            buildSettingsPayload: () => structuredClone({ extension_settings: extensionSettings }),
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        jest.restoreAllMocks();
    });

    test('invokes onSaved when /api/settings/save succeeds so saveSettingsChecked resolves', async () => {
        const calls = [];
        globalThis.fetch = jest.fn(async (url) => {
            calls.push(url);
            return { ok: true, status: 200, statusText: 'OK' };
        });

        await expect(saveSettingsChecked({
            saveSettings: (lc, opts) => coordinator.saveSettings(lc, { ...opts, directSave: true }),
        })).resolves.toBeUndefined();
        expect(calls).toEqual(['/api/settings/save']);
    });

    test('does not invoke onSaved when /api/settings/save returns 500 or throws, so saveSettingsChecked rejects', async () => {
        globalThis.fetch = jest.fn(async () => ({ ok: false, status: 500, statusText: 'Internal Server Error' }));
        await expect(saveSettingsChecked({
            saveSettings: (lc, opts) => coordinator.saveSettings(lc, { ...opts, directSave: true }),
        })).rejects.toMatchObject({ code: 'write-failed' });

        globalThis.fetch = jest.fn(async () => { throw new Error('network down'); });
        await expect(saveSettingsChecked({
            saveSettings: (lc, opts) => coordinator.saveSettings(lc, { ...opts, directSave: true }),
        })).rejects.toMatchObject({ code: 'write-failed' });
    });

    test('serializes overlapping saveSettings attempts and invokes each onSaved callback in completion order', async () => {
        const deferred = [];
        const started = Array.from({ length: 3 }, () => Promise.withResolvers());
        const fetchUrls = [];
        globalThis.fetch = jest.fn((url) => {
            fetchUrls.push(url);
            let resolve;
            const promise = new Promise((r) => { resolve = r; });
            deferred.push({ resolve });
            started[deferred.length - 1].resolve();
            return promise;
        });

        const order = [];
        const p1 = coordinator.saveSettings(0, { directSave: true, onSaved: () => order.push('ack1') });
        expect(fetchUrls).toHaveLength(1);

        extensionSettings.wb_queued = { step: 2 };
        const p2 = coordinator.saveSettings(0, { directSave: true, onSaved: () => order.push('ack2') });
        extensionSettings.wb_queued = { step: 3 };
        const p3 = coordinator.saveSettings(0, { directSave: true, onSaved: () => order.push('ack3') });

        expect(fetchUrls).toHaveLength(1);

        deferred[0].resolve({ ok: true, status: 200, statusText: 'OK' });
        await p1;
        await started[1].promise;
        expect(order).toEqual(['ack1']);
        expect(fetchUrls).toHaveLength(2);

        deferred[1].resolve({ ok: true, status: 200, statusText: 'OK' });
        await p2;
        await started[2].promise;
        expect(order).toEqual(['ack1', 'ack2']);
        expect(fetchUrls).toHaveLength(3);

        deferred[2].resolve({ ok: true, status: 200, statusText: 'OK' });
        await Promise.all([p1, p2, p3]);
        expect(order).toEqual(['ack1', 'ack2', 'ack3']);
    });

    test('queued save failure does not invoke failed attempt onSaved callbacks', async () => {
        const deferred = [];
        const started = Array.from({ length: 3 }, () => Promise.withResolvers());
        globalThis.fetch = jest.fn(() => {
            let resolve;
            const promise = new Promise((r) => { resolve = r; });
            deferred.push({ resolve });
            started[deferred.length - 1].resolve();
            return promise;
        });

        const order = [];
        const p1 = coordinator.saveSettings(0, { directSave: true, onSaved: () => order.push('ack1') });
        extensionSettings.wb_queued_fail = { step: 2 };
        const p2 = coordinator.saveSettings(0, { directSave: true, onSaved: () => order.push('ack2') });
        const p3 = coordinator.saveSettings(0, { directSave: true, onSaved: () => order.push('ack3') });

        deferred[0].resolve({ ok: true, status: 200, statusText: 'OK' });
        await p1;
        await started[1].promise;
        expect(order).toEqual(['ack1']);

        deferred[1].resolve({ ok: false, status: 500, statusText: 'Server Error' });
        await p2;
        await started[2].promise;
        expect(order).toEqual(['ack1']);

        deferred[2].resolve({ ok: false, status: 500, statusText: 'Server Error' });
        await Promise.all([p1, p2, p3]);
        expect(order).toEqual(['ack1']);
    });
});

describe('settings-save-coordinator patch authority, deferrals, and refusal contracts', () => {
    let origFetch;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        jest.restoreAllMocks();
    });

    function createStatefulHarness(overrides = {}) {
        const live = { extension_settings: { ledger: { value: 'baseline' } }, oai_settings: { extensions: {} } };
        let snapshot = null;
        let snapshotSerialized = null;
        let persisted = null;
        let ready = true;
        let blocked = false;
        let tempOverridden = false;
        let readPublications = 0;
        const scheduled = [];
        const notifications = [];
        const events = [];
        let restoredTemp = 0;

        const coord = createSettingsSaveCoordinator({
            isBlockedForImport: () => blocked,
            isSettingsReady: () => ready,
            scheduleDebouncedSave: (lc, opts) => scheduled.push({ lc, opts }),
            isTempResponseLengthCustomized: () => tempOverridden,
            restoreTempResponseLength: () => {
                restoredTemp += 1;
                tempOverridden = false;
            },
            buildSettingsPayload: () => JSON.parse(JSON.stringify(live)),
            getSettingsSnapshot: () => snapshot,
            getSettingsSerialized: () => snapshotSerialized,
            rememberSettingsSnapshot: (next, meta = {}) => {
                snapshot = next ? JSON.parse(JSON.stringify(next)) : null;
                snapshotSerialized = next
                    ? (typeof meta?.serialized === 'string' ? meta.serialized : JSON.stringify(next))
                    : null;
            },
            onSettingsPersisted: (next) => {
                persisted = next;
            },
            buildObjectPatchOperations: buildPlainObjectPatchOperations,
            applyCommittedSnapshotOperations: (prev, ops) => applyCommittedSnapshotOperations(JSON.parse(JSON.stringify(prev)), ops),
            shouldUseSettingsPatch: (ops) => ops.length > 0,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            incrementReadPublication: () => { readPublications += 1; },
            emitSettingsUpdated: async (info) => {
                events.push(info);
                if (overrides.onEmitSettingsUpdated) {
                    await overrides.onEmitSettingsUpdated(info);
                }
            },
            notifySaveError: (err) => notifications.push(err),
            ...overrides,
        });

        return {
            live,
            coord,
            getSnapshot: () => snapshot,
            getPersisted: () => persisted,
            setReady: (v) => { ready = v; },
            setBlocked: (v) => { blocked = v; },
            setTempOverridden: (v) => { tempOverridden = v; },
            getRestoredTemp: () => restoredTemp,
            getReadPublications: () => readPublications,
            scheduled,
            notifications,
            events,
        };
    }

    test('defers with not_ready, data_import, and temporary_response_length without firing onSaved', async () => {
        const h = createStatefulHarness();
        const fetchMock = jest.fn(async () => ({ ok: true, status: 200, statusText: 'OK' }));
        globalThis.fetch = fetchMock;
        const onSaved = jest.fn();

        h.setBlocked(true);
        await expect(h.coord.saveSettings(0, { onSaved })).resolves.toEqual({ ok: false, status: 'deferred', reason: 'data_import' });
        h.setBlocked(false);

        h.setReady(false);
        await expect(h.coord.saveSettings(0, { onSaved })).resolves.toEqual({ ok: false, status: 'deferred', reason: 'not_ready' });
        expect(h.scheduled).toHaveLength(1);
        h.setReady(true);

        h.setTempOverridden(true);
        await expect(h.coord.saveSettings(0, { onSaved })).resolves.toEqual({ ok: false, status: 'deferred', reason: 'temporary_response_length' });
        expect(h.scheduled).toHaveLength(2);
        expect(h.scheduled[1].lc).toBe(1);
        expect(onSaved).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();

        // Reaching retry limit restores temporary override and persists normally.
        const finalOutcome = await h.coord.saveSettings(3, { onSaved });
        expect(h.getRestoredTemp()).toBe(1);
        expect(finalOutcome.ok).toBe(true);
        expect(onSaved).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('preserves cardPresetOwner across deferred retries and flushes deferred data_import saves cleanly', async () => {
        const h = createStatefulHarness();
        const onSaved = jest.fn();

        h.setBlocked(true);
        await expect(h.coord.saveSettings(1, { directSave: true, cardPresetOwner: 'heroine.png', onSaved }))
            .resolves.toEqual({ ok: false, status: 'deferred', reason: 'data_import' });
        expect(h.scheduled).toHaveLength(0);

        // Successful import clears deferred save without scheduling stale state.
        expect(h.coord.clearDeferredForImport()).toBeUndefined();
        expect(h.coord.flushDeferredForImport()).toBe(false);
        expect(h.scheduled).toHaveLength(0);

        // Failed import flushes coalesced deferred save once unblocked.
        h.setBlocked(true);
        await h.coord.saveSettings(2, { directSave: true, cardPresetOwner: 'alice.png', onSaved });
        await h.coord.saveSettings(0, { asyncDiff: false });
        h.setBlocked(false);
        expect(h.coord.flushDeferredForImport()).toBe(true);
        expect(h.scheduled).toHaveLength(1);
        expect(h.scheduled[0].lc).toBe(2);
        expect(h.scheduled[0].opts).toMatchObject({
            directSave: true,
            asyncDiff: false,
            cardPresetOwner: 'alice.png',
        });
        expect(h.scheduled[0].opts.onSaved).toBe(onSaved);

        // not_ready / temporary_response_length retain cardPresetOwner across reschedules.
        h.setReady(false);
        await h.coord.saveSettings(0, { cardPresetOwner: 'bob.png', onSaved });
        expect(h.scheduled[1].opts.cardPresetOwner).toBe('bob.png');
        h.setReady(true);

        h.setTempOverridden(true);
        await h.coord.saveSettings(1, { cardPresetOwner: 'carol.png', onSaved });
        expect(h.scheduled[2].lc).toBe(2);
        expect(h.scheduled[2].opts.cardPresetOwner).toBe('carol.png');
    });

    test('compresses non-keepalive /api/settings/patch requests and skips compression for keepalive patches', async () => {
        const live = { power_user: { theme: 'dark' } };
        let snapshot = JSON.parse(JSON.stringify(live));
        const requests = [];
        const compressCalls = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            requests.push({ url, init });
            return { ok: true, status: 200, statusText: 'OK' };
        });

        const coord = createSettingsSaveCoordinator({
            buildSettingsPayload: () => live,
            getSettingsSnapshot: () => snapshot,
            rememberSettingsSnapshot: (next) => { snapshot = next; },
            buildObjectPatchOperations: buildPlainObjectPatchOperations,
            applyCommittedSnapshotOperations,
            shouldUseSettingsPatch: (ops) => ops.length > 0 && ops.length <= 256,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            compressRequest: async (req) => {
                compressCalls.push(req);
                return { ...req, headers: { ...req.headers, 'Content-Encoding': 'gzip' } };
            },
        });

        live.power_user.theme = 'light';
        await expect(coord.saveSettings(0, { asyncDiff: false })).resolves.toMatchObject({ ok: true });
        expect(compressCalls).toHaveLength(1);
        expect(requests[0].url).toBe('/api/settings/patch');
        expect(requests[0].init.headers['Content-Encoding']).toBe('gzip');

        live.power_user.theme = 'sepia';
        await expect(coord.saveSettings(0, { asyncDiff: false, keepalive: true })).resolves.toMatchObject({ ok: true });
        expect(compressCalls).toHaveLength(1);
        expect(requests[1].url).toBe('/api/settings/patch');
        expect(requests[1].init.keepalive).toBe(true);
        expect(requests[1].init.headers['Content-Encoding']).toBeUndefined();
    });

    test('preserves repeated/shared object references and isolates returned payloads from stored snapshot', async () => {
        const h = createStatefulHarness();
        const requests = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            requests.push({ url, body: JSON.parse(init.body) });
            return { ok: true, status: 200, statusText: 'OK' };
        });

        const schema = { type: 'object', properties: { ledger: { type: 'string' } } };
        h.live.extension_settings.shared = { first: schema, second: schema };

        const baseline = await h.coord.saveSettings(0, { directSave: true });
        expect(baseline.ok).toBe(true);
        expect(baseline.payload.extension_settings.shared).toEqual({ first: schema, second: schema });
        expect(requests[0].url).toBe('/api/settings/save');

        // Mutating caller's returned outcome.payload or onSettingsPersisted copy must not corrupt coordinator baseline.
        baseline.payload.oai_settings.extensions.sibling = 'tampered';
        h.getPersisted().oai_settings.extensions.sibling = 'tampered-persisted';
        h.live.oai_settings.extensions.sibling = 'tampered';

        const next = await h.coord.saveSettings(0, { asyncDiff: false });
        expect(next.ok).toBe(true);
        expect(requests[1].url).toBe('/api/settings/patch');
        expect(requests[1].body.operations).toContainEqual({ op: 'add', path: '/oai_settings/extensions/sibling', value: 'tampered' });

        // Explicit directSave persists unchanged payload rather than treating it as a no-op.
        const forced = await h.coord.saveSettings(0, { directSave: true });
        expect(forced.ok).toBe(true);
        expect(requests[2].url).toBe('/api/settings/save');
    });

    test('lost response invalidates snapshot so next write sends full /api/settings/save even when reverting to baseline', async () => {
        const h = createStatefulHarness();
        const calls = [];
        let failNext = false;
        globalThis.fetch = jest.fn(async (url, init) => {
            calls.push({ url, body: JSON.parse(init.body) });
            if (failNext) {
                failNext = false;
                throw new Error('ConnectionReset');
            }
            return { ok: true, status: 200, statusText: 'OK' };
        });

        // Establish baseline snapshot.
        expect((await h.coord.saveSettings(0, { directSave: true })).ok).toBe(true);
        expect(calls[0].url).toBe('/api/settings/save');

        // Patch request fails after network drop -> snapshot authority cleared.
        h.live.extension_settings.ledger = { value: 'committed' };
        failNext = true;
        const failed = await h.coord.saveSettings(0, { asyncDiff: false });
        expect(failed).toMatchObject({ ok: false, status: 'failed' });
        expect(calls[1].url).toBe('/api/settings/patch');
        expect(h.getSnapshot()).toBeNull();

        // Reverting live state to baseline must send a full /api/settings/save rather than a no-op.
        h.live.extension_settings.ledger = { value: 'baseline' };
        const repaired = await h.coord.saveSettings(0, { asyncDiff: false });
        expect(repaired.ok).toBe(true);
        expect(calls[2].url).toBe('/api/settings/save');
        expect(calls[2].body.extension_settings.ledger).toEqual({ value: 'baseline' });
    });

    test('409 patch conflicts abort without full-save overwrite: world_deleted preserves snapshot while patch_test_failed invalidates dirty baseline', async () => {
        const h = createStatefulHarness();
        const urls = [];
        const queue = [
            async () => ({ ok: true, status: 200, statusText: 'OK' }),
            // Typed world_deleted 409 -> refuses immediately without full-save retry and preserves snapshot
            async () => ({ ok: false, status: 409, statusText: 'Conflict', json: async () => ({ code: 'world_deleted', details: { name: 'owned-book' } }) }),
            // Typed world_deletion_unknown 409 -> refuses immediately without full-save retry and preserves snapshot
            async () => ({ ok: false, status: 409, statusText: 'Conflict', json: async () => ({ code: 'world_deletion_unknown', details: { name: 'owned-book' } }) }),
            // 409 patch_test_failed -> refuses immediately without full-save overwrite and clears stale baseline
            async () => ({
                ok: false,
                status: 409,
                statusText: 'Conflict',
                json: async () => ({
                    code: 'patch_test_failed',
                    error: 'Settings patch test conflict.',
                    details: 'JSON Patch test failed at path /extension_settings/ledger/value',
                }),
            }),
        ];
        globalThis.fetch = jest.fn(async (url) => {
            urls.push(url);
            return queue.shift()();
        });

        expect((await h.coord.saveSettings(0, { directSave: true })).ok).toBe(true);
        const ackBeforeRefusal = structuredClone(h.getSnapshot());
        const pubsBeforeRefusal = h.getReadPublications();

        h.live.extension_settings.ledger = { value: 'dangling-1' };
        const deletedRes = await h.coord.saveSettings(0, { asyncDiff: false });
        expect(deletedRes).toMatchObject({ ok: false, status: 'failed' });
        expect(deletedRes.error).toContain('owned-book');
        expect(urls).toEqual(['/api/settings/save', '/api/settings/patch']);
        expect(h.getSnapshot()).toEqual(ackBeforeRefusal);
        expect(h.getReadPublications()).toBe(pubsBeforeRefusal + 1);

        h.live.extension_settings.ledger = { value: 'dangling-2' };
        const unknownRes = await h.coord.saveSettings(0, { asyncDiff: false });
        expect(unknownRes).toMatchObject({ ok: false, status: 'failed' });
        expect(unknownRes.error).toContain('owned-book');
        expect(urls).toEqual(['/api/settings/save', '/api/settings/patch', '/api/settings/patch']);
        expect(h.getSnapshot()).toEqual(ackBeforeRefusal);

        const onSaved = jest.fn();
        const notificationsBeforeConflict = h.notifications.length;
        const eventsBeforeConflict = h.events.length;
        h.live.extension_settings.ledger = { value: 'stale-conflict' };
        const conflictRes = await h.coord.saveSettings(0, { asyncDiff: false, onSaved });
        expect(conflictRes).toMatchObject({ ok: false, status: 'failed' });
        expect(conflictRes.error).toContain('patch_test_failed');
        expect(urls).toEqual(['/api/settings/save', '/api/settings/patch', '/api/settings/patch', '/api/settings/patch']);
        expect(h.getSnapshot()).toBeNull();
        expect(onSaved).not.toHaveBeenCalled();
        expect(h.events).toHaveLength(eventsBeforeConflict);
        expect(h.notifications).toHaveLength(notificationsBeforeConflict + 1);
    });

    test('mixed queued patch/direct and async/sync saves retain per-call options and allow recursive SETTINGS_UPDATED saves', async () => {
        const workerCalls = [];
        let triggeredNested = false;
        let nestedOutcome = null;
        const h = createStatefulHarness({
            enableIncrementalDiff: false,
            diffSerializedSettingsWithWorker: async (prev, serialized) => {
                workerCalls.push(JSON.parse(serialized).extension_settings.ledger.value);
                const next = JSON.parse(serialized);
                return {
                    operations: compare(prev, next),
                    commit: () => {},
                    discard: () => {},
                };
            },
            onEmitSettingsUpdated: async () => {
                if (triggeredNested) return;
                triggeredNested = true;
                h.live.extension_settings.ledger = { value: 'nested' };
                nestedOutcome = await h.coord.saveSettings(0, { asyncDiff: false });
            },
        });

        const urls = [];
        globalThis.fetch = jest.fn(async (url) => {
            urls.push(url);
            return { ok: true, status: 200, statusText: 'OK' };
        });

        // Prime baseline and trigger recursive save inside SETTINGS_UPDATED without deadlocking.
        const outer = await h.coord.saveSettings(0, { directSave: true });
        expect(outer.ok).toBe(true);
        expect(nestedOutcome.ok).toBe(true);
        expect(nestedOutcome.payload.extension_settings.ledger).toEqual({ value: 'nested' });

        // Queue mixed options while first write is in flight.
        urls.length = 0;
        const gates = [];
        globalThis.fetch = jest.fn((url) => {
            urls.push(url);
            const gate = Promise.withResolvers();
            gates.push(gate);
            return gate.promise;
        });

        h.live.extension_settings.ledger = { value: 'async-patch' };
        const p1 = h.coord.saveSettings(0, { directSave: false, asyncDiff: true });
        h.live.extension_settings.ledger = { value: 'sync-full' };
        const p2 = h.coord.saveSettings(0, { directSave: true, asyncDiff: false });
        h.live.extension_settings.ledger = { value: 'sync-patch' };
        const p3 = h.coord.saveSettings(0, { directSave: false, asyncDiff: false });
        h.live.extension_settings.ledger = { value: 'async-full' };
        const p4 = h.coord.saveSettings(0, { directSave: true, asyncDiff: true });

        for (let i = 0; i < 4; i++) {
            while (gates.length <= i) await Promise.resolve();
            gates[i].resolve({ ok: true, status: 200, statusText: 'OK' });
            await Promise.resolve();
        }
        const results = await Promise.all([p1, p2, p3, p4]);
        expect(urls).toEqual(['/api/settings/patch', '/api/settings/save', '/api/settings/patch', '/api/settings/save']);
        expect(results.map(r => r.payload.extension_settings.ledger.value)).toEqual(['async-patch', 'sync-full', 'sync-patch', 'async-full']);
        expect(workerCalls).toEqual(['async-patch']);
    });

    test('incremental patch saves transfer snapshot ownership, patch persisted view incrementally, and materialize outcome.payload lazily', async () => {
        const live = {
            extension_settings: {
                large: { content: 'x'.repeat(10_000) },
                counter: 0,
            },
            oai_settings: { extensions: {} },
        };
        let snapshot = null;
        let persisted = null;
        const rememberMeta = [];
        const patchUpdates = [];
        const fullUpdates = [];

        const coord = createSettingsSaveCoordinator({
            buildSettingsPayload: () => live,
            getSettingsSnapshot: () => snapshot,
            rememberSettingsSnapshot: (next, meta) => {
                rememberMeta.push(meta);
                snapshot = next ? (meta?.takeOwnership ? next : structuredClone(next)) : null;
            },
            onSettingsPersisted: (next) => {
                fullUpdates.push(next);
                persisted = next;
            },
            applyPersistedSettingsPatch: (ops) => {
                patchUpdates.push(ops);
                persisted = applyPatch(persisted, ops, false, true).newDocument;
            },
            diffSerializedSettingsWithWorker: async (prev, serialized) => {
                const next = JSON.parse(serialized);
                return {
                    operations: compare(prev, next, { alreadyNormalized: true }),
                    commit: () => {},
                    discard: () => {},
                };
            },
            applyCommittedSnapshotOperations: (prev, ops) => applyPatch(prev, ops, false, true).newDocument,
            shouldUseSettingsPatch: (ops) => ops.length > 0,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        globalThis.fetch = jest.fn(async () => ({ ok: true, status: 200, statusText: 'OK' }));

        // Initial full save establishes baseline and persisted view.
        const first = await coord.saveSettings(0, { directSave: true });
        expect(first.ok).toBe(true);
        expect(fullUpdates).toHaveLength(1);
        expect(rememberMeta[0]).toMatchObject({ takeOwnership: true, syncWorker: true });

        // Incremental patch save: mutating live after invoking saveSettings must not leak into frozen snapshot.
        const parseSpy = jest.spyOn(JSON, 'parse');
        live.extension_settings.counter = 1;
        const p2 = coord.saveSettings(0, { asyncDiff: true });
        live.extension_settings.counter = 999;
        const second = await p2;

        expect(second.ok).toBe(true);
        expect(patchUpdates).toHaveLength(1);
        expect(fullUpdates).toHaveLength(1);
        expect(rememberMeta[1]).toMatchObject({ takeOwnership: true, syncWorker: false });
        expect(persisted.extension_settings.counter).toBe(1);
        expect(snapshot.extension_settings.counter).toBe(1);
        expect(persisted).not.toBe(snapshot);

        // Only the worker stub parsed the full serialized payload; coordinator did not eagerly parse outcome.payload.
        const fullParses = () => parseSpy.mock.calls.filter(([arg]) => typeof arg === 'string' && arg.length > 5000).length;
        expect(fullParses()).toBe(1);

        // Reading outcome.payload lazily parses this attempt's frozen snapshot once and stays isolated from baseline.
        expect(second.payload.extension_settings.counter).toBe(1);
        expect(second.payload.extension_settings.counter).toBe(1);
        expect(fullParses()).toBe(2);
        second.payload.extension_settings.counter = -1;
        expect(snapshot.extension_settings.counter).toBe(1);
        expect(persisted.extension_settings.counter).toBe(1);
    });

    test('passes full /api/settings/save requests through compressRequest before calling fetch', async () => {
        const compressedBytes = new Uint8Array([31, 139, 8, 0]);
        const compressRequest = jest.fn(async (req) => ({
            ...req,
            headers: { ...(req.headers || {}), 'Content-Encoding': 'gzip' },
            body: compressedBytes,
        }));
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            fetchCalls.push({ url, init });
            return { ok: true, status: 200, statusText: 'OK' };
        });

        const h = createStatefulHarness({ compressRequest });
        const outcome = await h.coord.saveSettings(0, { directSave: true });

        expect(outcome.ok).toBe(true);
        expect(compressRequest).toHaveBeenCalledTimes(1);
        expect(compressRequest.mock.calls[0][0]).toMatchObject({
            method: 'POST',
            cache: 'no-cache',
        });
        expect(typeof compressRequest.mock.calls[0][0].body).toBe('string');
        expect(fetchCalls).toHaveLength(1);
        expect(fetchCalls[0].url).toBe('/api/settings/save');
        expect(fetchCalls[0].init.headers['Content-Encoding']).toBe('gzip');
        expect(fetchCalls[0].init.body).toBe(compressedBytes);
    });

    test('zero-op fail-safe invariant falls back to /api/settings/save when diff returns 0 ops on a changed payload, without poisoning section cache', async () => {
        const store = createSettingsSnapshotStore();
        let live = {
            power_user: { theme: 'dark' },
            extension_settings: {
                d2: {
                    d3: {
                        // Depth-4 leaf is a plain object (depth === 0 in buildSettingsNode), so diffSettingsLeaf invokes buildObjectPatchOperations.
                        broken_leaf: { a: 1 },
                    },
                },
            },
        };
        store.remember(structuredClone(live), {
            serialized: JSON.stringify(live),
            syncWorker: false,
            takeOwnership: true,
        });

        const requests = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            requests.push({ url, body: JSON.parse(init.body) });
            return { ok: true, status: 200, statusText: 'OK' };
        });

        let forceEmptyDiff = false;
        const coord = createSettingsSaveCoordinator({
            buildSettingsPayload: () => live,
            getSettingsSnapshot: () => store.get(),
            getSettingsSerialized: () => store.getSerialized(),
            rememberSettingsSnapshot: (next, meta = {}) => store.remember(next, meta),
            buildObjectPatchOperations: (prev, next, opts) => {
                if (forceEmptyDiff) {
                    return [];
                }
                return buildPlainObjectPatchOperations(prev, next, opts);
            },
            applyCommittedSnapshotOperations,
            shouldUseSettingsPatch,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        // Genuine no-op (even with re-ordered top-level keys from startup assembly) performs 0 network writes and warms section cache.
        live = {
            extension_settings: { d2: { d3: { broken_leaf: { a: 1 } } } },
            power_user: { theme: 'dark' },
        };
        const noopRes = await coord.saveSettings(0, { asyncDiff: false });
        expect(noopRes.ok).toBe(true);
        expect(requests).toHaveLength(0);

        // Simulated buggy differ returning [] on a changed depth-4 plain-object leaf MUST trigger fail-safe full save, never silent data loss!
        forceEmptyDiff = true;
        live.extension_settings.d2.d3.broken_leaf = { a: 2 };
        const recovered = await coord.saveSettings(0, { asyncDiff: false });
        expect(recovered.ok).toBe(true);
        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe('/api/settings/save');
        expect(requests[0].body.extension_settings.d2.d3.broken_leaf).toEqual({ a: 2 });
        expect(console.error).toHaveBeenCalled();

        // Subsequent normal save still diffs accurately against the committed { a: 2 } snapshot (cache not poisoned).
        forceEmptyDiff = false;
        live.extension_settings.d2.d3.broken_leaf = { a: 3 };
        const followUp = await coord.saveSettings(0, { asyncDiff: false });
        expect(followUp.ok).toBe(true);
        expect(requests).toHaveLength(2);
        expect(requests[1].url).toBe('/api/settings/patch');
        expect(requests[1].body.operations).toContainEqual({
            op: 'replace',
            path: '/extension_settings/d2/d3/broken_leaf/a',
            value: 3,
        });
    });

    test('fast-paths incremental overflow straight to /api/settings/save without redundant worker re-diff', async () => {
        const store = createSettingsSnapshotStore();
        const live = { extension_settings: { bulk: { seed: 0 } } };
        store.remember(structuredClone(live), {
            serialized: JSON.stringify(live),
            syncWorker: false,
            takeOwnership: true,
        });

        const workerSpy = jest.fn(async () => ({ operations: [], commit: () => {}, discard: () => {} }));
        const requests = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            requests.push({ url, body: JSON.parse(init.body) });
            return { ok: true, status: 200, statusText: 'OK' };
        });

        const coord = createSettingsSaveCoordinator({
            buildSettingsPayload: () => live,
            getSettingsSnapshot: () => store.get(),
            getSettingsSerialized: () => store.getSerialized(),
            rememberSettingsSnapshot: (next, meta = {}) => store.remember(next, meta),
            diffSerializedSettingsWithWorker: workerSpy,
            buildObjectPatchOperations: buildPlainObjectPatchOperations,
            applyCommittedSnapshotOperations,
            shouldUseSettingsPatch,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        // Warm incremental cache on first small edit.
        live.extension_settings.bulk.seed = 1;
        expect((await coord.saveSettings(0, { asyncDiff: false })).ok).toBe(true);
        expect(requests[0].url).toBe('/api/settings/patch');
        workerSpy.mockClear();

        // Mutate > 256 keys (exceeding shouldUseSettingsPatch threshold) -> skips workerSpy and posts directly to /save.
        for (let i = 0; i < 300; i += 1) {
            live.extension_settings.bulk[`k_${i}`] = i;
        }
        const bulkOutcome = await coord.saveSettings(0, { asyncDiff: true });
        expect(bulkOutcome.ok).toBe(true);
        expect(workerSpy).not.toHaveBeenCalled();
        expect(requests[1].url).toBe('/api/settings/save');
        expect(requests[1].body.extension_settings.bulk.k_299).toBe(299);
    });

    test('dispatches <= 48 KiB keepalive patch/save synchronously before first await and tracks isNonKeepaliveInFlight accurately', async () => {
        const store = createSettingsSnapshotStore();
        const live = { power_user: { theme: 'dark' }, extension_settings: {} };
        store.remember(structuredClone(live), {
            serialized: JSON.stringify(live),
            syncWorker: false,
            takeOwnership: true,
        });

        const fetchCalls = [];
        const gates = [];
        globalThis.fetch = jest.fn((url, init) => {
            fetchCalls.push({ url, init });
            const gate = Promise.withResolvers();
            gates.push(gate);
            return gate.promise;
        });

        const coord = createSettingsSaveCoordinator({
            buildSettingsPayload: () => live,
            getSettingsSnapshot: () => store.get(),
            getSettingsSerialized: () => store.getSerialized(),
            rememberSettingsSnapshot: (next, meta = {}) => store.remember(next, meta),
            buildObjectPatchOperations: buildPlainObjectPatchOperations,
            applyCommittedSnapshotOperations,
            shouldUseSettingsPatch,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        // 1. Small keepalive patch dispatches fetch synchronously before awaiting!
        live.power_user.theme = 'light';
        const pKeepalivePatch = coord.saveSettings(0, { asyncDiff: false, keepalive: true });
        expect(fetchCalls).toHaveLength(1);
        expect(fetchCalls[0].url).toBe('/api/settings/patch');
        expect(fetchCalls[0].init.keepalive).toBe(true);
        expect(coord.isNonKeepaliveInFlight()).toBe(false);
        gates[0].resolve({ ok: true, status: 200, statusText: 'OK' });
        await pKeepalivePatch;
        expect(coord.getInFlightPromise()).toBeNull();

        // 2. Small keepalive directSave dispatches /api/settings/save synchronously with keepalive:true.
        live.power_user.theme = 'ocean';
        const pKeepaliveSave = coord.saveSettings(0, { directSave: true, keepalive: true });
        expect(fetchCalls).toHaveLength(2);
        expect(fetchCalls[1].url).toBe('/api/settings/save');
        expect(fetchCalls[1].init.keepalive).toBe(true);
        expect(coord.isNonKeepaliveInFlight()).toBe(false);
        gates[1].resolve({ ok: true, status: 200, statusText: 'OK' });
        await pKeepaliveSave;

        // 3. Oversized (> 48 KiB) keepalive directSave omits keepalive flag and marks isNonKeepaliveInFlight() === true.
        live.extension_settings.huge = { blob: 'h'.repeat(55 * 1024) };
        const pOversized = coord.saveSettings(0, { directSave: true, keepalive: true });
        expect(fetchCalls).toHaveLength(3);
        expect(fetchCalls[2].url).toBe('/api/settings/save');
        expect(fetchCalls[2].init.keepalive).toBeUndefined();
        expect(coord.isNonKeepaliveInFlight()).toBe(true);
        gates[2].resolve({ ok: true, status: 200, statusText: 'OK' });
        await pOversized;
        expect(coord.isNonKeepaliveInFlight()).toBe(false);
    });
});

describe('createSettingsSnapshotStore', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('retains serialized baseline when worker is not created yet so first worker diff skips JSON.stringify', () => {
        const store = createSettingsSnapshotStore();
        const baseline = { power_user: { message_complete_notification: false }, large: 'x'.repeat(2000) };
        const rawSerialized = JSON.stringify(baseline);

        store.remember(baseline, { serialized: rawSerialized, syncWorker: true, worker: null });

        // Snapshot is isolated from caller mutations.
        baseline.power_user.message_complete_notification = true;
        expect(store.get().power_user.message_complete_notification).toBe(false);

        const stringifySpy = jest.spyOn(JSON, 'stringify');
        const firstSeed = store.getWorkerSeedPayload(store.get());
        expect(firstSeed).toEqual({ previousSerialized: rawSerialized });
        expect(stringifySpy).not.toHaveBeenCalled();

        // Once seeded into the worker, cached string is released and subsequent diffs omit previousSerialized.
        store.markWorkerSeeded();
        expect(store.getWorkerSeedPayload(store.get())).toEqual({});

        // After worker crash/reset, falls back to serializing current snapshot (not stale boot string).
        store.markWorkerReset();
        const reSeed = store.getWorkerSeedPayload({ power_user: { message_complete_notification: true } });
        expect(reSeed).toEqual({ previousSerialized: JSON.stringify({ power_user: { message_complete_notification: true } }) });
    });

    test('syncs immediately to existing worker, drops cached serialized on syncWorker=false, and clears on null', () => {
        const posted = [];
        const worker = { postMessage: (msg) => posted.push(msg) };
        const store = createSettingsSnapshotStore();

        const first = { a: 1 };
        store.remember(first, { serialized: JSON.stringify(first), syncWorker: true, takeOwnership: true, worker });
        expect(store.get()).toBe(first);
        expect(posted).toEqual([{ action: 'setSnapshot', snapshotKey: 'settings', serialized: '{"a":1}' }]);
        expect(store.getWorkerSeedPayload(first)).toEqual({});

        // Worker-committed incremental save clears any stale cached string and keeps worker seeded.
        const second = { a: 2 };
        store.remember(second, { serialized: '{"a":2}', syncWorker: false, takeOwnership: true, worker });
        expect(store.get()).toBe(second);
        expect(store.getWorkerSeedPayload(second)).toEqual({});

        // Invalidating snapshot clears worker state too.
        store.remember(null, { syncWorker: true, worker });
        expect(store.get()).toBeNull();
        expect(store.getSerialized()).toBeNull();
        expect(posted.at(-1)).toEqual({ action: 'setSnapshot', snapshotKey: 'settings', state: null });
    });

    test('releases lazy boot serialized string once snapshot is materialized and clears worker snapshot on clearWorkerSnapshot', () => {
        const posted = [];
        const worker = { postMessage: (msg) => posted.push(msg) };
        const store = createSettingsSnapshotStore();
        const baseline = { power_user: { theme: 'dark' }, extension_settings: { huge: 'x'.repeat(20_000) } };
        const rawSerialized = JSON.stringify(baseline);

        // Boot baseline with syncWorker:false holds serialized only until first get().
        store.remember(baseline, { serialized: rawSerialized, syncWorker: false, worker: null });
        expect(store.getSerialized()).toBe(rawSerialized);
        const materialized = store.get();
        expect(materialized.power_user.theme).toBe('dark');
        expect(store.getSerialized()).toBeNull();

        // Seed worker, then switch to incremental clearWorkerSnapshot -> frees worker's settings snapshot.
        store.remember(materialized, { serialized: rawSerialized, syncWorker: true, takeOwnership: true, worker });
        expect(posted).toEqual([{ action: 'setSnapshot', snapshotKey: 'settings', serialized: rawSerialized }]);
        posted.length = 0;

        const next = { ...materialized, power_user: { theme: 'light' } };
        store.remember(next, { serialized: null, syncWorker: false, clearWorkerSnapshot: true, takeOwnership: true, worker });
        expect(posted).toEqual([{ action: 'setSnapshot', snapshotKey: 'settings', state: null }]);
        expect(store.getSerialized()).toBeNull();
    });
});

describe('settings-save-coordinator OOM fixes (cold incremental diff, lazy serialization, COW view)', () => {
    let origFetch;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        jest.restoreAllMocks();
    });

    test('cold first save diffs directly against previousSnapshot without worker call, full JSON.stringify, or detached JSON.parse', async () => {
        const store = createSettingsSnapshotStore();
        const live = {
            power_user: { theme: 'dark' },
            extension_settings: {
                huge_section: { payload: 'a'.repeat(50_000) },
                counter: 0,
            },
        };
        const bootSerialized = JSON.stringify(live);
        store.remember(live, { serialized: bootSerialized, syncWorker: false });

        let persistedView = null;
        const workerSpy = jest.fn(async () => {
            throw new Error('worker must not be called on cold incremental save');
        });
        const requests = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            requests.push({ url, body: JSON.parse(init.body) });
            return { ok: true, status: 200, statusText: 'OK' };
        });

        const coord = createSettingsSaveCoordinator({
            buildSettingsPayload: () => live,
            getSettingsSnapshot: () => store.get(),
            getSettingsSerialized: () => store.getSerialized(),
            rememberSettingsSnapshot: (next, meta = {}) => store.remember(next, meta),
            onSettingsPersisted: (next) => { persistedView = next; },
            diffSerializedSettingsWithWorker: workerSpy,
            buildObjectPatchOperations: buildPlainObjectPatchOperations,
            applyCommittedSnapshotOperations,
            shouldUseSettingsPatch,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        const stringifySpy = jest.spyOn(JSON, 'stringify');
        const parseSpy = jest.spyOn(JSON, 'parse');

        // Edit 1 small field on cold cache (save #1 after boot).
        live.power_user.theme = 'light';
        const outcome = await coord.saveSettings(0, { asyncDiff: true });

        expect(outcome.ok).toBe(true);
        expect(workerSpy).not.toHaveBeenCalled();
        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe('/api/settings/patch');
        expect(requests[0].body.operations).toEqual([
            { op: 'test', path: '/power_user/theme', value: 'dark' },
            { op: 'replace', path: '/power_user/theme', value: 'light' },
        ]);
        // Only the initial lazySnapshotSerialized materialization ran JSON.parse;
        // no second full JSON.parse and ZERO full JSON.stringify calls!
        const largeStringifies = stringifySpy.mock.results
            .filter(r => r.type === 'return' && typeof r.value === 'string' && r.value.length > 10_000);
        expect(largeStringifies).toHaveLength(0);
        const largeParses = parseSpy.mock.calls
            .filter(([arg]) => typeof arg === 'string' && arg.length > 10_000);
        expect(largeParses).toHaveLength(1);
        expect(store.getSerialized()).toBeNull();

        // Copy-on-write persisted view stays isolated from snapshot on mutation without cloning the 50 KB tree.
        expect(persistedView).not.toBe(store.get());
        expect(persistedView.power_user.theme).toBe('light');
        persistedView.power_user.theme = 'tampered-ext';
        expect(persistedView.power_user.theme).toBe('tampered-ext');
        expect(store.get().power_user.theme).toBe('light');
        expect(store.get().extension_settings.huge_section.payload.length).toBe(50_000);
    });

    test('createCopyOnWriteView isolates sibling, nested, delete, and array mutations from underlying snapshot', () => {
        const snapshot = {
            power_user: { theme: 'dark', nested: { flag: false } },
            tags: [{ name: 'a' }, { name: 'b' }],
            extra: { keep: 1 },
        };
        const view = createCopyOnWriteView(snapshot);

        // Mutating one branch must not expose sibling branches raw.
        view.power_user.theme = 'light';
        view.power_user.nested.flag = true;
        view.tags.push({ name: 'c' });
        view.tags[0].name = 'mutated-a';
        delete view.extra;

        expect(view.power_user).toEqual({ theme: 'light', nested: { flag: true } });
        expect(view.tags).toEqual([{ name: 'mutated-a' }, { name: 'b' }, { name: 'c' }]);
        expect('extra' in view).toBe(false);
        expect(JSON.parse(JSON.stringify(view))).toEqual({
            power_user: { theme: 'light', nested: { flag: true } },
            tags: [{ name: 'mutated-a' }, { name: 'b' }, { name: 'c' }],
        });

        // Underlying snapshot remains 100% untouched.
        expect(snapshot).toEqual({
            power_user: { theme: 'dark', nested: { flag: false } },
            tags: [{ name: 'a' }, { name: 'b' }],
            extra: { keep: 1 },
        });

        // Array reindexing (reverse/shift) must not leak ownedKeys or allow stale childView to clobber parent slot.
        const s2 = { arr: [{ a: 1 }, { a: 2 }], obj: { x: 10 } };
        const v2 = createCopyOnWriteView(s2);
        v2.arr[0] = { a: 99 };
        v2.arr.reverse();
        v2.arr[0].a = 777;
        expect(s2.arr).toEqual([{ a: 1 }, { a: 2 }]);
        expect(v2.arr).toEqual([{ a: 777 }, { a: 99 }]);

        const staleElem = v2.arr[0];
        v2.arr.shift();
        staleElem.a = 555;
        expect(v2.arr).toEqual([{ a: 99 }]);

        const staleObj = v2.obj;
        delete v2.obj;
        staleObj.x = 20;
        expect('obj' in v2).toBe(false);
        expect(s2.obj).toEqual({ x: 10 });
    });
});
