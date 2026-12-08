import { describe, expect, test } from '@jest/globals';

import {
    applyCommittedSnapshotOperations,
    createObjectPatchWorkerState,
    handleObjectPatchWorkerMessage,
} from '../public/scripts/workers/object-patch-worker.js';
import {
    buildContainerPatchOperations,
    buildPlainObjectPatchOperations,
    diffNormalizedJsonValue,
    isPlainObject,
} from '../public/scripts/lib/object-patch-diff.js';
import { fingerprintJsonValue } from '../public/scripts/lib/json-fingerprint.js';
import { applyJsonPatch } from '../src/storage/repositories/json-patch.js';

describe('object-patch-worker stateful serialized snapshot protocol', () => {
    test('retains committed snapshot across saves without resending previousState and rolls back on discard', () => {
        const workerState = createObjectPatchWorkerState();
        const initial = {
            username: 'Alice',
            oai_settings: {
                temperature: 0.7,
                prompts: [{ identifier: 'main', content: 'Stay in character.' }],
            },
            extension_settings: {
                example: { enabled: true, items: ['a', 'b'] },
            },
        };

        const firstEdit = {
            ...initial,
            oai_settings: {
                ...initial.oai_settings,
                temperature: 0.9,
            },
        };

        // First diff seeds previousSerialized because worker is cold
        const firstReply = handleObjectPatchWorkerMessage(workerState, {
            id: 1,
            action: 'diffSerializedSnapshot',
            snapshotKey: 'settings',
            previousSerialized: JSON.stringify(initial),
            nextSerialized: JSON.stringify(firstEdit),
            maxOperations: 4000,
            attachTests: true,
        });

        expect(firstReply).toEqual({
            id: 1,
            ok: true,
            operations: [
                { op: 'test', path: '/oai_settings/temperature', value: 0.7 },
                { op: 'replace', path: '/oai_settings/temperature', value: 0.9 },
            ],
        });

        // Simulate failed HTTP save -> discard staged snapshot
        handleObjectPatchWorkerMessage(workerState, {
            action: 'discardSnapshot',
            stageId: 1,
        });

        // Retry after failed save without resending previousSerialized:
        // seeding from previousSerialized preserves the committed baseline while discarding firstEdit.
        const retryReply = handleObjectPatchWorkerMessage(workerState, {
            id: 2,
            action: 'diffSerializedSnapshot',
            snapshotKey: 'settings',
            nextSerialized: JSON.stringify(firstEdit),
            maxOperations: 4000,
            attachTests: true,
        });

        expect(retryReply).toEqual({
            id: 2,
            ok: true,
            operations: [
                { op: 'test', path: '/oai_settings/temperature', value: 0.7 },
                { op: 'replace', path: '/oai_settings/temperature', value: 0.9 },
            ],
        });

        // Commit the retried attempt after HTTP patch succeeds
        handleObjectPatchWorkerMessage(workerState, {
            action: 'commitSnapshot',
            stageId: 2,
        });

        // Update main-thread snapshot incrementally without re-parsing the full JSON payload
        const updatedMainSnapshot = applyCommittedSnapshotOperations(
            structuredClone(initial),
            retryReply.operations,
        );
        expect(updatedMainSnapshot).toEqual(firstEdit);

        // Second edit sends ONLY nextSerialized (zero previousState transfer!)
        const secondEdit = {
            ...firstEdit,
            extension_settings: {
                example: { enabled: false, items: ['a', 'b', 'c'] },
            },
        };

        const secondReply = handleObjectPatchWorkerMessage(workerState, {
            id: 3,
            action: 'diffSerializedSnapshot',
            snapshotKey: 'settings',
            nextSerialized: JSON.stringify(secondEdit),
            maxOperations: 4000,
            attachTests: true,
        });

        expect(secondReply.ok).toBe(true);
        expect(secondReply.operations).toHaveLength(3);
        expect(secondReply.operations).toEqual(expect.arrayContaining([
            { op: 'test', path: '/extension_settings/example/enabled', value: true },
            { op: 'replace', path: '/extension_settings/example/enabled', value: false },
            { op: 'add', path: '/extension_settings/example/items/2', value: 'c' },
        ]));
        const finalMainSnapshot = applyCommittedSnapshotOperations(
            updatedMainSnapshot,
            secondReply.operations,
        );
        expect(finalMainSnapshot).toEqual(secondEdit);
    });

    test('preserves legacy stateless message handling for existing callers', () => {
        const workerState = createObjectPatchWorkerState();
        const reply = handleObjectPatchWorkerMessage(workerState, {
            id: 42,
            previousState: { a: 1 },
            nextState: { a: 2 },
            maxOperations: 2000,
            attachTests: true,
        });

        expect(reply).toEqual({
            id: 42,
            ok: true,
            operations: [
                { op: 'test', path: '/a', value: 1 },
                { op: 'replace', path: '/a', value: 2 },
            ],
        });
    });

    test('emits compact hashed test ops for large replaced strings and removed objects instead of duplicating old payloads', () => {
        const workerState = createObjectPatchWorkerState();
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

        const reply = handleObjectPatchWorkerMessage(workerState, {
            id: 1,
            action: 'diffSerializedSnapshot',
            snapshotKey: 'settings',
            previousSerialized: JSON.stringify(initial),
            nextSerialized: JSON.stringify(next),
            maxOperations: 4000,
            attachTests: true,
        });

        expect(reply.ok).toBe(true);
        const testOps = reply.operations.filter(op => op.op === 'test');
        expect(testOps).toEqual([
            { op: 'test', path: '/extension_settings/scripts/0/content', hash: fingerprintJsonValue(hugeOld) },
            { op: 'test', path: '/extension_settings/scripts/1', hash: fingerprintJsonValue(removedEntry) },
        ]);
        // Wire payload carries the new script once, not twice.
        expect(JSON.stringify(reply.operations).length).toBeLessThan(hugeNew.length + 1000);
        // Server-side applyJsonPatch verifies and applies the worker's operations end-to-end.
        expect(applyJsonPatch(initial, reply.operations)).toEqual(next);
    });

    test('unconditionally reseeds over an already-populated worker snapshot when previousSerialized is supplied (deferWorkerSync revert)', () => {
        const workerState = createObjectPatchWorkerState();
        const s0 = { power_user: { theme: 'dark' }, swipes: true };
        const s1 = { power_user: { theme: 'light' }, swipes: true };
        const s2 = { power_user: { theme: 'solarized' }, swipes: false };

        // Step 1: Worker diffs S0 -> S1 and commits S1.
        const r1 = handleObjectPatchWorkerMessage(workerState, {
            id: 1,
            action: 'diffSerializedSnapshot',
            snapshotKey: 'settings',
            previousSerialized: JSON.stringify(s0),
            nextSerialized: JSON.stringify(s1),
            maxOperations: 4000,
            attachTests: true,
        });
        expect(r1.ok).toBe(true);
        handleObjectPatchWorkerMessage(workerState, { action: 'commitSnapshot', stageId: 1 });
        expect(workerState.snapshots.get('settings')).toEqual(s1);

        // Leave a dangling staged entry for 'settings' and an unrelated key 'other' to verify scoped cleanup.
        workerState.staged.set(99, { snapshotKey: 'settings', state: { stale: true } });
        workerState.staged.set(100, { snapshotKey: 'other', state: { keep: true } });

        // Step 2: Main thread performed an incremental save S1 -> S2 with deferWorkerSync:true.
        // Step 3: Next save reverts S2 -> S1 via worker, passing previousSerialized: JSON.stringify(s2).
        const r3 = handleObjectPatchWorkerMessage(workerState, {
            id: 2,
            action: 'diffSerializedSnapshot',
            snapshotKey: 'settings',
            previousSerialized: JSON.stringify(s2),
            nextSerialized: JSON.stringify(s1),
            maxOperations: 4000,
            attachTests: true,
        });

        expect(r3.ok).toBe(true);
        expect(workerState.staged.has(99)).toBe(false);
        expect(workerState.staged.has(100)).toBe(true);
        // Must NOT return 0 operations by diffing stale S1 against S1!
        expect(r3.operations.length).toBeGreaterThan(0);
        expect(applyJsonPatch(s2, r3.operations)).toEqual(s1);

        handleObjectPatchWorkerMessage(workerState, { action: 'commitSnapshot', stageId: 2 });
        expect(workerState.snapshots.get('settings')).toEqual(s1);
    });
});

describe('shared object-patch-diff container & normalized JSON value helpers', () => {
    test('buildContainerPatchOperations diffs top-level Arrays with attachTests:false for main-thread chat fallback', () => {
        const prevMessages = [
            { name: 'User', is_user: true, mes: 'Hello' },
            { name: 'Bot', is_user: false, mes: 'Old reply' },
        ];
        const nextMessages = [
            { name: 'User', is_user: true, mes: 'Hello' },
            { name: 'Bot', is_user: false, mes: 'Edited reply' },
            { name: 'User', is_user: true, mes: 'Follow-up' },
        ];

        const untestedOps = buildContainerPatchOperations(prevMessages, nextMessages, {
            maxOperations: 500,
            attachTests: false,
        });
        expect(untestedOps).toEqual([
            { op: 'replace', path: '/1/mes', value: 'Edited reply' },
            { op: 'add', path: '/2', value: { name: 'User', is_user: true, mes: 'Follow-up' } },
        ]);

        const testedOps = buildContainerPatchOperations(prevMessages, nextMessages, {
            maxOperations: 500,
            attachTests: true,
        });
        expect(testedOps).toEqual([
            { op: 'test', path: '/1/mes', value: 'Old reply' },
            { op: 'replace', path: '/1/mes', value: 'Edited reply' },
            { op: 'add', path: '/2', value: { name: 'User', is_user: true, mes: 'Follow-up' } },
        ]);

        // Plain-object-only wrapper continues to reject root Arrays for sidecar state callers.
        expect(buildPlainObjectPatchOperations(prevMessages, nextMessages)).toEqual([]);
    });

    test('isPlainObject and diffNormalizedJsonValue enforce strict container & overflow semantics', () => {
        class CustomBox {
            constructor() {
                this.a = 1;
            }
        }
        expect(isPlainObject({})).toBe(true);
        expect(isPlainObject(Object.create(null))).toBe(true);
        expect(isPlainObject([])).toBe(false);
        expect(isPlainObject(null)).toBe(false);
        expect(isPlainObject(new Date())).toBe(false);
        expect(isPlainObject(new CustomBox())).toBe(false);

        const overflow = diffNormalizedJsonValue({ a: 1, b: 2, c: 3 }, { a: 10, b: 20, c: 30 }, { maxOperations: 2 });
        expect(overflow).toEqual({ operations: [], overflowed: true });

        const arrayToObj = diffNormalizedJsonValue([10, 20], { 0: 99, a: 1 });
        expect(arrayToObj.overflowed).toBe(false);
        expect(arrayToObj.operations).toEqual([
            { op: 'test', path: '', hash: fingerprintJsonValue([10, 20]) },
            { op: 'replace', path: '', value: { 0: 99, a: 1 } },
        ]);
    });
});
