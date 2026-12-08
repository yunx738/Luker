// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure serialized settings persistence coordinator and first-run completion
 * rollback helper extracted from `public/script.js`.
 */

import { createPatchTestOperation, fingerprintJsonValue } from './json-fingerprint.js';
import { diffNormalizedJsonValue, isPlainObject } from './object-patch-diff.js';

function parseNormalizedSettingsObject(serialized) {
    if (typeof serialized !== 'string' || !serialized) {
        return {};
    }
    const parsed = JSON.parse(serialized);
    return isPlainObject(parsed) ? parsed : {};
}

// Incremental settings serialization & diff (restored from 12a6f1e and adapted
// for the coordinator architecture). Serializes per section up to 4 levels deep,
// reuses previously parsed leaf objects when the serialized leaf string is
// unchanged, and diffs only changed leaves without full-tree cloning or worker
// round-trips on small edits.
const SETTINGS_DIFF_DEPTH = 4;
const SETTINGS_MAX_PATCH_OPERATIONS = 4000;
const SETTINGS_KEEPALIVE_MAX_BYTES = 48 * 1024;
const SMALL_BASELINE_VERIFY_MAX_CHARS = 65536;
const defaultBuildObjectPatchOperations = () => [];
const utf8Encoder = new TextEncoder();

function canUseKeepaliveForBody(body) {
    if (typeof body === 'string') {
        if (body.length > SETTINGS_KEEPALIVE_MAX_BYTES) {
            return false;
        }
        if (body.length * 3 <= SETTINGS_KEEPALIVE_MAX_BYTES) {
            return true;
        }
        return utf8Encoder.encode(body).byteLength <= SETTINGS_KEEPALIVE_MAX_BYTES;
    }
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
        return body.byteLength <= SETTINGS_KEEPALIVE_MAX_BYTES;
    }
    return false;
}

function escapeSettingsPointerSegment(segment) {
    return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

function prefixPatchOperations(operations, prefix) {
    if (!prefix) {
        return operations;
    }
    return operations.map(operation => {
        const next = { ...operation, path: prefix + operation.path };
        if (typeof operation.from === 'string') {
            next.from = prefix + operation.from;
        }
        return next;
    });
}

function buildSettingsNode(value, prev, prevEntry, hasPrev, depth, diffLeaf) {
    if (depth > 0 && isPlainObject(value) && typeof value.toJSON !== 'function') {
        const canReuse = hasPrev && prevEntry instanceof Map && isPlainObject(prev);
        const entry = new Map();
        const out = {};
        const parts = [];
        const removes = [];
        const ops = [];
        let hasChanges = false;
        let overflowed = false;

        for (const key of Object.keys(value)) {
            const childHasPrev = canReuse && Object.hasOwn(prev, key) && prevEntry.has(key);
            const child = buildSettingsNode(
                value[key],
                childHasPrev ? prev[key] : undefined,
                childHasPrev ? prevEntry.get(key) : undefined,
                childHasPrev,
                depth - 1,
                diffLeaf,
            );
            if (child.json === undefined) {
                continue;
            }
            entry.set(key, child.entry);
            out[key] = child.value;
            parts.push(`${JSON.stringify(key)}:${child.json}`);
            if (!canReuse) {
                continue;
            }
            const path = '/' + escapeSettingsPointerSegment(key);
            if (!childHasPrev) {
                hasChanges = true;
                if (!overflowed) {
                    ops.push({ op: 'add', path, value: structuredClone(child.value) });
                    if (ops.length > SETTINGS_MAX_PATCH_OPERATIONS) {
                        overflowed = true;
                    }
                }
            } else {
                if (child.hasChanges) {
                    hasChanges = true;
                }
                if (child.overflowed) {
                    overflowed = true;
                } else if (!overflowed && child.ops.length > 0) {
                    ops.push(...prefixPatchOperations(child.ops, path));
                    if (ops.length > SETTINGS_MAX_PATCH_OPERATIONS) {
                        overflowed = true;
                    }
                }
            }
        }

        const json = `{${parts.join(',')}}`;
        if (canReuse) {
            for (const key of Object.keys(prev)) {
                if (!Object.hasOwn(out, key)) {
                    hasChanges = true;
                    if (!overflowed) {
                        const path = '/' + escapeSettingsPointerSegment(key);
                        removes.push(createPatchTestOperation(path, prev[key]), { op: 'remove', path });
                        if (removes.length + ops.length > SETTINGS_MAX_PATCH_OPERATIONS) {
                            overflowed = true;
                        }
                    }
                }
            }
            return {
                value: out,
                entry,
                ops: overflowed ? [] : removes.concat(ops),
                json,
                hasChanges,
                overflowed,
            };
        }

        if (hasPrev) {
            const leafDiff = diffLeaf(prev, out);
            const changed = leafDiff.overflowed
                || leafDiff.operations.length > 0
                || fingerprintJsonValue(prev) !== fingerprintJsonValue(out);
            return {
                value: out,
                entry,
                ops: leafDiff.overflowed ? [] : leafDiff.operations,
                json,
                hasChanges: changed,
                overflowed: leafDiff.overflowed,
            };
        }

        return {
            value: out,
            entry,
            ops: [],
            json,
            hasChanges: false,
            overflowed: false,
        };
    }

    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
        return { value: undefined, entry: undefined, ops: [], json: undefined, hasChanges: false, overflowed: false };
    }
    if (hasPrev && prevEntry === serialized) {
        return { value: prev, entry: serialized, ops: [], json: serialized, hasChanges: false, overflowed: false };
    }
    const next = JSON.parse(serialized);
    if (!hasPrev) {
        return { value: next, entry: serialized, ops: [], json: serialized, hasChanges: false, overflowed: false };
    }
    const leafDiff = diffLeaf(prev, next);
    const changed = leafDiff.overflowed
        || leafDiff.operations.length > 0
        || fingerprintJsonValue(prev) !== fingerprintJsonValue(next);
    return {
        value: next,
        entry: serialized,
        ops: leafDiff.overflowed ? [] : leafDiff.operations,
        json: serialized,
        hasChanges: changed,
        overflowed: leafDiff.overflowed,
    };
}

function buildSavedOutcome(serialized) {
    let cachedPayload;
    let hasCachedPayload = false;
    return {
        ok: true,
        status: 'saved',
        get payload() {
            if (!hasCachedPayload) {
                cachedPayload = parseNormalizedSettingsObject(serialized);
                hasCachedPayload = true;
            }
            return cachedPayload;
        },
    };
}

/**
 * Persist completion of first-run onboarding while ensuring `firstRun` is
 * rolled back to `true` ONLY when persistence actually fails before the server
 * acknowledges the write — never when deferred (`status === 'deferred'`) or
 * when a post-save `SETTINGS_UPDATED` listener throws after `onSaved` ran.
 *
 * @param {{ setFirstRun: (value: boolean) => void, saveSettings: (loopCounter: number, options: object) => Promise<any> }} deps
 */
export async function persistFirstRunCompletion({ setFirstRun, saveSettings }) {
    setFirstRun(false);
    let persisted = false;
    try {
        const outcome = await saveSettings(0, {
            directSave: true,
            onSaved: () => {
                persisted = true;
            },
        });
        if (!outcome?.ok && outcome?.status !== 'deferred') {
            setFirstRun(true);
            console.error('Failed to persist firstRun completion', outcome);
        }
        return outcome;
    } catch (error) {
        if (!persisted) {
            setFirstRun(true);
        }
        console.error('Failed to persist firstRun completion', error);
        return null;
    }
}

/**
 * Create a serialized settings save coordinator managing patch-vs-full-save
 * transport, snapshot authority invalidation, `onSaved` acknowledgement order,
 * and post-save `SETTINGS_UPDATED` emission after releasing the in-flight lock.
 *
 * @param {object} deps
 */
export function createSettingsSaveCoordinator({
    isBlockedForImport = () => false,
    isSettingsReady = () => true,
    scheduleDebouncedSave = () => {},
    isTempResponseLengthCustomized = () => false,
    restoreTempResponseLength = () => {},
    normalizeOptions = (options = null) => ({
        onSaved: options?.onSaved,
        asyncDiff: options?.asyncDiff !== false && options?.diffMode !== 'sync',
        directSave: options?.directSave === true,
        keepalive: options?.keepalive === true,
    }),
    buildSettingsPayload,
    captureCharacterBoundSettingsSave = () => null,
    getSettingsSnapshot = () => null,
    getSettingsSerialized = () => null,
    rememberSettingsSnapshot = () => {},
    onSettingsPersisted = () => {},
    applyPersistedSettingsPatch = null,
    diffSerializedSettingsWithWorker = null,
    buildObjectPatchOperations = defaultBuildObjectPatchOperations,
    applyCommittedSnapshotOperations = (previousSnapshot) => previousSnapshot,
    shouldUseSettingsPatch = () => false,
    getRequestHeaders = () => ({ 'Content-Type': 'application/json' }),
    compressRequest = null,
    incrementReadPublication = () => {},
    emitSettingsUpdated = async () => {},
    notifySaveError = () => {},
}) {
    let settingsSaveInFlight = null;
    let settingsSectionCache = null;
    let pendingSectionCache = null;
    const activeAttempts = new Set();
    const canIncrementalDiff = typeof buildObjectPatchOperations === 'function'
        && buildObjectPatchOperations !== defaultBuildObjectPatchOperations;

    function diffSettingsLeaf(prev, next) {
        if (!isPlainObject(prev) || !isPlainObject(next)) {
            return diffNormalizedJsonValue(prev, next, { maxOperations: SETTINGS_MAX_PATCH_OPERATIONS });
        }
        if (buildObjectPatchOperations === diffNormalizedJsonValue) {
            return diffNormalizedJsonValue(prev, next, { maxOperations: SETTINGS_MAX_PATCH_OPERATIONS });
        }
        const rawResult = buildObjectPatchOperations(prev, next, {
            maxOperations: SETTINGS_MAX_PATCH_OPERATIONS,
            alreadyNormalized: true,
        });
        if (rawResult && !Array.isArray(rawResult) && Array.isArray(rawResult.operations)) {
            return {
                operations: rawResult.operations,
                overflowed: Boolean(rawResult.overflowed),
            };
        }
        const operations = Array.isArray(rawResult) ? rawResult : [];
        if (operations.length === 1 && operations[0]?.op === 'replace' && operations[0]?.path === '') {
            return { operations: [], overflowed: true };
        }
        return { operations, overflowed: false };
    }

    async function saveSettingsInternal(payloadOrSerialized, options = {}, incremental = null, attemptState = { keepalive: false }) {
        async function rejectDeletedWorldReference(response) {
            let refusal;
            try {
                refusal = await response.json();
            } catch {
                return;
            }
            if (refusal?.code === 'world_deleted' || refusal?.code === 'world_deletion_unknown') {
                const reason = refusal.code === 'world_deleted' ? 'deleted' : 'whose deletion outcome is unconfirmed';
                throw Object.assign(new Error(`Settings reference a world book ${reason} during this write: ${refusal.details?.name ?? 'unknown'}. Reload the world book list before retrying.`), refusal);
            }
        }

        let workerDiff = null;
        try {
            const serializedPayload = typeof payloadOrSerialized === 'string'
                ? payloadOrSerialized
                : JSON.stringify(payloadOrSerialized);
            let nextSnapshot = incremental?.payload ?? null;
            let committedPatchOperations = null;
            let saved = false;
            const previousSnapshot = getSettingsSnapshot();
            const baselineSerialized = typeof getSettingsSerialized === 'function' ? getSettingsSerialized() : null;
            const incrementalMatchesBaseline = Boolean(
                incremental
                && incremental.snapshotRef === previousSnapshot,
            );
            const incrementalMustFullSave = Boolean(
                incrementalMatchesBaseline
                && (
                    incremental.overflowed
                    || (
                        Array.isArray(incremental.operations)
                        && incremental.operations.length > 0
                        && !shouldUseSettingsPatch(incremental.operations)
                    )
                ),
            );
            const useIncrementalOperations = Boolean(
                incrementalMatchesBaseline
                && !incremental.overflowed
                && Array.isArray(incremental.operations)
                && incremental.operations.length <= SETTINGS_MAX_PATCH_OPERATIONS,
            );

            if (!options.directSave && isPlainObject(previousSnapshot) && !incrementalMustFullSave) {
                let operations;
                if (useIncrementalOperations) {
                    operations = incremental.operations;
                } else {
                    if (options.asyncDiff && typeof diffSerializedSettingsWithWorker === 'function') {
                        try {
                            workerDiff = await diffSerializedSettingsWithWorker(previousSnapshot, serializedPayload, { maxOperations: SETTINGS_MAX_PATCH_OPERATIONS });
                        } catch (error) {
                            console.warn('Falling back to synchronous object patch diff', error);
                            workerDiff = null;
                        }
                    }

                    if (workerDiff) {
                        operations = workerDiff.operations;
                    } else {
                        nextSnapshot = nextSnapshot ?? parseNormalizedSettingsObject(serializedPayload);
                        operations = buildObjectPatchOperations(previousSnapshot, nextSnapshot, { maxOperations: SETTINGS_MAX_PATCH_OPERATIONS });
                    }
                }

                if (operations.length === 0) {
                    let payloadChanged = Boolean(incrementalMatchesBaseline && incremental?.hasChanges);
                    if (!payloadChanged) {
                        const stringMismatch = typeof baselineSerialized === 'string'
                            ? baselineSerialized !== serializedPayload
                            : !incrementalMatchesBaseline;
                        if (stringMismatch) {
                            const candidateNext = nextSnapshot ?? incremental?.payload ?? parseNormalizedSettingsObject(serializedPayload);
                            const candidateFp = fingerprintJsonValue(candidateNext);
                            payloadChanged = fingerprintJsonValue(previousSnapshot) !== candidateFp;
                            if (!payloadChanged
                                && typeof baselineSerialized === 'string'
                                && baselineSerialized.length <= SMALL_BASELINE_VERIFY_MAX_CHARS) {
                                try {
                                    payloadChanged = fingerprintJsonValue(parseNormalizedSettingsObject(baselineSerialized)) !== candidateFp;
                                } catch {
                                    payloadChanged = true;
                                }
                            }
                            if (payloadChanged) {
                                nextSnapshot = nextSnapshot ?? candidateNext;
                            }
                        }
                    }

                    workerDiff?.discard();
                    workerDiff = null;

                    if (payloadChanged) {
                        console.error('Settings diff produced 0 operations for a changed payload; falling back to full /api/settings/save.');
                    } else {
                        attemptState.keepalive = true;
                        if (settingsSectionCache === null && incremental?.entry instanceof Map && isPlainObject(previousSnapshot)) {
                            settingsSectionCache = { snapshot: previousSnapshot, entry: incremental.entry };
                        }
                        return buildSavedOutcome(serializedPayload);
                    }
                } else if (shouldUseSettingsPatch(operations)) {
                    incrementReadPublication();
                    const patchBody = JSON.stringify({ operations });
                    const usePatchKeepalive = Boolean(options.keepalive) && canUseKeepaliveForBody(patchBody);
                    attemptState.keepalive = usePatchKeepalive;
                    const patchInit = {
                        method: 'POST',
                        headers: getRequestHeaders(),
                        body: patchBody,
                        cache: 'no-cache',
                    };
                    if (usePatchKeepalive) {
                        patchInit.keepalive = true;
                    }
                    const patchResult = await fetch('/api/settings/patch', patchInit);
                    saved = patchResult.ok;
                    if (patchResult.status === 409) await rejectDeletedWorldReference(patchResult);
                    if (saved) {
                        workerDiff?.commit();
                        committedPatchOperations = operations;
                        nextSnapshot = nextSnapshot ?? applyCommittedSnapshotOperations(previousSnapshot, operations);
                    } else {
                        workerDiff?.discard();
                        workerDiff = null;
                    }
                }
            }

            if (!saved) {
                incrementReadPublication();
                const useSaveKeepalive = Boolean(options.keepalive) && canUseKeepaliveForBody(serializedPayload);
                attemptState.keepalive = useSaveKeepalive;
                const plainSaveRequest = {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: serializedPayload,
                    cache: 'no-cache',
                };
                if (useSaveKeepalive) {
                    plainSaveRequest.keepalive = true;
                }
                let saveRequest = plainSaveRequest;
                if (!useSaveKeepalive && typeof compressRequest === 'function') {
                    const maybeCompressed = compressRequest(plainSaveRequest);
                    saveRequest = maybeCompressed && typeof maybeCompressed.then === 'function'
                        ? await maybeCompressed
                        : maybeCompressed;
                }
                const result = await fetch('/api/settings/save', saveRequest);
                if (result.status === 409) await rejectDeletedWorldReference(result);
                if (!result.ok) throw new Error(`Failed to save settings: HTTP ${result.status} ${result.statusText}`);
                workerDiff?.commit();
                nextSnapshot = nextSnapshot ?? parseNormalizedSettingsObject(serializedPayload);
            }

            if (committedPatchOperations && typeof applyPersistedSettingsPatch === 'function') {
                applyPersistedSettingsPatch(committedPatchOperations, serializedPayload);
            } else {
                onSettingsPersisted(parseNormalizedSettingsObject(serializedPayload));
            }
            rememberSettingsSnapshot(nextSnapshot, {
                serialized: serializedPayload,
                syncWorker: !workerDiff && !canIncrementalDiff,
                deferWorkerSync: !workerDiff && canIncrementalDiff,
                takeOwnership: true,
            });
            settingsSectionCache = (incremental?.entry instanceof Map && isPlainObject(nextSnapshot))
                ? { snapshot: nextSnapshot, entry: incremental.entry }
                : null;
            return buildSavedOutcome(serializedPayload);
        } catch (error) {
            workerDiff?.discard();
            if (error?.code !== 'world_deleted' && error?.code !== 'world_deletion_unknown') {
                rememberSettingsSnapshot(null);
                settingsSectionCache = null;
                pendingSectionCache = null;
            } else {
                pendingSectionCache = settingsSectionCache;
            }
            console.error('Error saving settings:', error);
            notifySaveError(error);
            return { ok: false, status: 'failed', error: String(error?.message || error) };
        }
    }

    async function saveSettings(loopCounter = 0, options = null) {
        if (isBlockedForImport()) {
            return { ok: false, status: 'deferred', reason: 'data_import' };
        }
        const normalizedOptions = normalizeOptions(options);
        if (options?.keepalive === true && normalizedOptions && typeof normalizedOptions === 'object') {
            normalizedOptions.keepalive = true;
        }
        if (!isSettingsReady()) {
            console.warn('Settings not ready, scheduling another save');
            scheduleDebouncedSave(loopCounter, normalizedOptions);
            return { ok: false, status: 'deferred', reason: 'not_ready' };
        }

        const MAX_RETRIES = 3; // cap-ok: existing temporary-generation override recovery policy, not a request retry limit.
        if (isTempResponseLengthCustomized()) {
            if (loopCounter < MAX_RETRIES) {
                console.warn('Response length is currently being overridden, scheduling another save');
                scheduleDebouncedSave(++loopCounter, normalizedOptions);
                return { ok: false, status: 'deferred', reason: 'temporary_response_length' };
            }
            console.error('Response length is currently being overridden, but the save loop has reached the maximum number of retries');
            restoreTempResponseLength();
        }

        let serializedPayload;
        let cardPresetSave;
        let incremental = null;
        try {
            const rawPayload = buildSettingsPayload();
            cardPresetSave = captureCharacterBoundSettingsSave(rawPayload?.oai_settings, options?.cardPresetOwner);
            if (canIncrementalDiff && isPlainObject(rawPayload)) {
                const previousSnapshot = getSettingsSnapshot();
                const committedCache = settingsSectionCache && settingsSectionCache.snapshot === previousSnapshot
                    ? settingsSectionCache
                    : null;
                const baseCache = settingsSaveInFlight
                    ? (pendingSectionCache ?? committedCache)
                    : committedCache;
                const built = buildSettingsNode(
                    rawPayload,
                    baseCache?.snapshot,
                    baseCache?.entry,
                    Boolean(baseCache),
                    SETTINGS_DIFF_DEPTH,
                    diffSettingsLeaf,
                );
                serializedPayload = built.json;
                incremental = {
                    payload: built.value,
                    entry: built.entry,
                    snapshotRef: baseCache ? baseCache.snapshot : null,
                    operations: baseCache ? built.ops : null,
                    hasChanges: baseCache ? built.hasChanges : false,
                    overflowed: baseCache ? built.overflowed : false,
                };
                pendingSectionCache = {
                    snapshot: built.value,
                    entry: built.entry,
                };
            } else {
                serializedPayload = JSON.stringify(rawPayload);
                pendingSectionCache = null;
            }
            if (typeof serializedPayload !== 'string') {
                throw new TypeError('Settings payload is not JSON serializable');
            }
        } catch (error) {
            pendingSectionCache = settingsSectionCache;
            console.error('Error capturing settings:', error);
            notifySaveError(error);
            return { ok: false, status: 'failed', error: String(error?.message || error) };
        }

        const previous = settingsSaveInFlight;
        const attemptState = { keepalive: false };
        activeAttempts.add(attemptState);
        const attempt = (async () => {
            try {
                if (previous) await previous;
                return await saveSettingsInternal(serializedPayload, normalizedOptions, incremental, attemptState);
            } finally {
                activeAttempts.delete(attemptState);
            }
        })();
        settingsSaveInFlight = attempt;
        const outcome = await attempt;
        if (settingsSaveInFlight === attempt) {
            settingsSaveInFlight = null;
            pendingSectionCache = settingsSectionCache;
        }
        if (outcome.ok) {
            normalizedOptions.onSaved?.();
            await emitSettingsUpdated({ cardPresetSave });
        }
        return outcome;
    }

    function isNonKeepaliveInFlight() {
        if (!settingsSaveInFlight) {
            return false;
        }
        for (const state of activeAttempts) {
            if (!state.keepalive) {
                return true;
            }
        }
        return false;
    }

    return {
        saveSettings,
        saveSettingsInternal,
        getInFlightPromise: () => settingsSaveInFlight,
        isNonKeepaliveInFlight,
    };
}

/**
 * Owns the detached persisted-settings snapshot and its lazy diff-worker seed
 * string so boot and first-full-save baselines hand off directly to the worker
 * without re-running `JSON.stringify` on the main thread.
 */
export function createSettingsSnapshotStore() {
    let snapshot = null;
    let lazySnapshotSerialized = null;
    let pendingSerialized = null;
    let lastPersistedSerialized = null;
    let workerSeeded = false;

    function remember(nextSettings = null, { serialized = null, syncWorker = true, deferWorkerSync = false, takeOwnership = false, worker = null } = {}) {
        if (!isPlainObject(nextSettings)) {
            snapshot = null;
            lazySnapshotSerialized = null;
            pendingSerialized = null;
            lastPersistedSerialized = null;
            workerSeeded = false;
            if (syncWorker && worker) {
                try {
                    worker.postMessage({ action: 'setSnapshot', snapshotKey: 'settings', state: null });
                } catch {
                    workerSeeded = false;
                }
            }
            return;
        }

        const serializedValue = typeof serialized === 'string' && serialized.length > 0 ? serialized : null;
        lastPersistedSerialized = serializedValue;
        if (takeOwnership) {
            snapshot = nextSettings;
            lazySnapshotSerialized = null;
        } else if (serializedValue !== null) {
            // Defer full structuredClone/JSON.parse off the startup critical path;
            // materialize lazily on first get() while keeping caller isolation.
            snapshot = null;
            lazySnapshotSerialized = serializedValue;
        } else {
            snapshot = structuredClone(nextSettings);
            lazySnapshotSerialized = null;
        }
        if (deferWorkerSync) {
            workerSeeded = false;
            pendingSerialized = serializedValue;
            return;
        }
        if (!syncWorker) {
            pendingSerialized = null;
            return;
        }

        if (worker) {
            try {
                worker.postMessage({
                    action: 'setSnapshot',
                    snapshotKey: 'settings',
                    serialized: serializedValue ?? JSON.stringify(snapshot),
                });
                workerSeeded = true;
                pendingSerialized = null;
            } catch {
                workerSeeded = false;
                pendingSerialized = serializedValue;
            }
        } else {
            workerSeeded = false;
            pendingSerialized = serializedValue;
        }
    }

    function get() {
        if (isPlainObject(snapshot)) {
            return snapshot;
        }
        if (typeof lazySnapshotSerialized === 'string') {
            snapshot = parseNormalizedSettingsObject(lazySnapshotSerialized);
            lazySnapshotSerialized = null;
            return snapshot;
        }
        return null;
    }

    function getSerialized() {
        return lastPersistedSerialized;
    }

    function getWorkerSeedPayload(previousSnapshot) {
        if (workerSeeded) {
            return {};
        }
        return {
            previousSerialized: pendingSerialized ?? lazySnapshotSerialized ?? JSON.stringify(previousSnapshot),
        };
    }

    function markWorkerSeeded() {
        workerSeeded = true;
        pendingSerialized = null;
    }

    function markWorkerReset() {
        workerSeeded = false;
    }

    return {
        remember,
        get,
        getSerialized,
        getWorkerSeedPayload,
        markWorkerSeeded,
        markWorkerReset,
    };
}
