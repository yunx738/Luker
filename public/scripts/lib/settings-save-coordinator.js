// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure serialized settings persistence coordinator and first-run completion
 * rollback helper extracted from `public/script.js`.
 */

import { createPatchTestOperation, fingerprintJsonValue, JSON_FINGERPRINT_UNDEFINED } from './json-fingerprint.js';
import { diffNormalizedJsonValue, isPlainObject } from './object-patch-diff.js';

function parseNormalizedSettingsObject(serialized) {
    if (typeof serialized !== 'string' || !serialized) {
        return {};
    }
    const parsed = JSON.parse(serialized);
    return isPlainObject(parsed) ? parsed : {};
}

const ARRAY_MUTATING_METHODS = new Set([
    'copyWithin', 'fill', 'pop', 'push', 'reverse', 'shift', 'sort', 'splice', 'unshift',
]);

/**
 * Returns a lightweight copy-on-write Proxy over a plain JSON snapshot tree so
 * callers holding a persisted view (such as exported `settings`) can read it
 * with zero full-tree cloning while any write detaches only the mutated path
 * and leaves the underlying snapshot intact.
 *
 * @template T
 * @param {T} target
 * @param {((copy: any) => void) | null} [onDetach]
 * @returns {T}
 */
export function createCopyOnWriteView(target, onDetach = null) {
    if (target === null || typeof target !== 'object') {
        return target;
    }

    let detached = null;
    const childViews = new Map();
    const ownedKeys = new Set();

    function ensureDetached() {
        if (detached !== null) {
            return detached;
        }
        detached = Array.isArray(target) ? target.slice() : { ...target };
        if (typeof onDetach === 'function') {
            onDetach(detached);
        }
        return detached;
    }

    return new Proxy(target, {
        get(_t, prop) {
            const source = detached ?? target;
            if (Array.isArray(source) && typeof prop === 'string' && ARRAY_MUTATING_METHODS.has(prop)) {
                return (...args) => {
                    const copy = ensureDetached();
                    childViews.clear();
                    ownedKeys.clear();
                    return Array.prototype[prop].apply(copy, args);
                };
            }
            const value = Reflect.get(source, prop, source);
            if (ownedKeys.has(prop) || value === null || typeof value !== 'object') {
                return value;
            }
            if (!Object.hasOwn(source, prop)) {
                return value;
            }
            let childView = childViews.get(prop);
            if (!childView) {
                childView = createCopyOnWriteView(value, (childCopy) => {
                    if (childViews.get(prop) !== childView) {
                        return;
                    }
                    const parentCopy = ensureDetached();
                    parentCopy[prop] = childCopy;
                });
                childViews.set(prop, childView);
            }
            return childView;
        },
        set(_t, prop, value) {
            const copy = ensureDetached();
            ownedKeys.add(prop);
            childViews.delete(prop);
            return Reflect.set(copy, prop, value, copy);
        },
        deleteProperty(_t, prop) {
            const copy = ensureDetached();
            ownedKeys.delete(prop);
            childViews.delete(prop);
            return Reflect.deleteProperty(copy, prop);
        },
        defineProperty(_t, prop, descriptor) {
            const copy = ensureDetached();
            ownedKeys.add(prop);
            childViews.delete(prop);
            return Reflect.defineProperty(copy, prop, descriptor);
        },
        has(_t, prop) {
            return Reflect.has(detached ?? target, prop);
        },
        ownKeys() {
            return Reflect.ownKeys(detached ?? target);
        },
        getOwnPropertyDescriptor(_t, prop) {
            return Reflect.getOwnPropertyDescriptor(detached ?? target, prop);
        },
    });
}

// Incremental settings diff & structural-sharing builder. Walks up to 4 levels
// deep, tracks compact 128-bit leaf fingerprints instead of full leaf JSON
// strings, reuses unchanged subtrees directly from the previous snapshot, and
// avoids building full-tree JSON strings unless a full /api/settings/save is
// actually needed.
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

function normalizeJsonLeaf(value) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
        return value;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null;
    }
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : JSON.parse(serialized);
}

function isIdenticalJsonPrimitive(value, prev) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
        return value === prev;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value === prev;
    }
    return false;
}

function buildSettingsNode(value, prev, prevEntry, hasPrev, depth, diffLeaf) {
    if (depth > 0 && isPlainObject(value) && typeof value.toJSON !== 'function') {
        const canReuse = hasPrev && isPlainObject(prev);
        const prevMap = prevEntry instanceof Map ? prevEntry : null;
        const entry = new Map();
        const out = {};
        const removes = [];
        const ops = [];
        let hasChanges = false;
        let overflowed = false;

        for (const key of Object.keys(value)) {
            const childHasPrev = canReuse && Object.hasOwn(prev, key);
            const childPrevEntry = (childHasPrev && prevMap && prevMap.has(key))
                ? prevMap.get(key)
                : undefined;
            const child = buildSettingsNode(
                value[key],
                childHasPrev ? prev[key] : undefined,
                childPrevEntry,
                childHasPrev,
                depth - 1,
                diffLeaf,
            );
            if (child.omitted) {
                continue;
            }
            entry.set(key, child.entry);
            out[key] = child.value;
            if (!canReuse) {
                continue;
            }
            const path = '/' + escapeSettingsPointerSegment(key);
            if (!childHasPrev) {
                hasChanges = true;
                if (!overflowed) {
                    ops.push({ op: 'add', path, value: child.value });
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
            if (!hasChanges && !overflowed && ops.length === 0 && removes.length === 0) {
                return {
                    value: prev,
                    entry: prevMap ?? entry,
                    ops: [],
                    hasChanges: false,
                    overflowed: false,
                    omitted: false,
                };
            }
            return {
                value: out,
                entry,
                ops: overflowed ? [] : removes.concat(ops),
                hasChanges,
                overflowed,
                omitted: false,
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
                hasChanges: changed,
                overflowed: leafDiff.overflowed,
                omitted: false,
            };
        }

        return {
            value: out,
            entry,
            ops: [],
            hasChanges: false,
            overflowed: false,
            omitted: false,
        };
    }

    if (hasPrev && isIdenticalJsonPrimitive(value, prev)) {
        const fp = typeof prevEntry === 'string' ? prevEntry : fingerprintJsonValue(prev);
        return { value: prev, entry: fp, ops: [], hasChanges: false, overflowed: false, omitted: false };
    }

    const nextFp = fingerprintJsonValue(value);
    if (nextFp === JSON_FINGERPRINT_UNDEFINED) {
        return { value: undefined, entry: undefined, ops: [], hasChanges: false, overflowed: false, omitted: true };
    }

    if (hasPrev) {
        const prevFp = typeof prevEntry === 'string' ? prevEntry : fingerprintJsonValue(prev);
        if (prevFp === nextFp) {
            return { value: prev, entry: prevFp, ops: [], hasChanges: false, overflowed: false, omitted: false };
        }
    }

    const next = normalizeJsonLeaf(value);
    if (!hasPrev) {
        return { value: next, entry: nextFp, ops: [], hasChanges: false, overflowed: false, omitted: false };
    }
    const leafDiff = diffLeaf(prev, next);
    return {
        value: next,
        entry: nextFp,
        ops: leafDiff.overflowed ? [] : leafDiff.operations,
        hasChanges: true,
        overflowed: leafDiff.overflowed,
        omitted: false,
    };
}

function buildSavedOutcome(snapshotOrSerialized) {
    let cachedPayload;
    let hasCachedPayload = false;
    return {
        ok: true,
        status: 'saved',
        get payload() {
            if (!hasCachedPayload) {
                cachedPayload = typeof snapshotOrSerialized === 'string'
                    ? parseNormalizedSettingsObject(snapshotOrSerialized)
                    : (isPlainObject(snapshotOrSerialized) ? structuredClone(snapshotOrSerialized) : {});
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
    enableIncrementalDiff = true,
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
    let deferredDuringImport = null;
    const activeAttempts = new Set();

    function recordDeferredForImport(loopCounter, options) {
        const numericLoop = Number.isInteger(loopCounter) && loopCounter > 0 ? loopCounter : 0;
        const prev = deferredDuringImport;
        const callbacks = prev ? prev.onSavedCallbacks.slice() : [];
        if (typeof options?.onSaved === 'function' && !callbacks.includes(options.onSaved)) {
            callbacks.push(options.onSaved);
        }
        deferredDuringImport = {
            loopCounter: prev ? Math.max(prev.loopCounter, numericLoop) : numericLoop,
            directSave: Boolean(prev?.directSave) || options?.directSave === true,
            syncDiff: Boolean(prev?.syncDiff) || options?.asyncDiff === false || options?.diffMode === 'sync',
            cardPresetOwner: options?.cardPresetOwner !== undefined
                ? options.cardPresetOwner
                : prev?.cardPresetOwner,
            onSavedCallbacks: callbacks,
        };
    }

    function mergeOnSavedCallbacks(callbacks) {
        if (callbacks.length === 0) return undefined;
        if (callbacks.length === 1) return callbacks[0];
        return () => {
            let firstError;
            let hasError = false;
            for (const cb of callbacks) {
                try {
                    cb();
                } catch (error) {
                    if (!hasError) {
                        hasError = true;
                        firstError = error;
                    }
                }
            }
            if (hasError) {
                throw firstError;
            }
        };
    }

    function clearDeferredForImport() {
        deferredDuringImport = null;
    }

    function flushDeferredForImport() {
        if (!deferredDuringImport) {
            return false;
        }
        const pending = deferredDuringImport;
        deferredDuringImport = null;
        const mergedOptions = {};
        if (pending.directSave) mergedOptions.directSave = true;
        if (pending.syncDiff) mergedOptions.asyncDiff = false;
        if (pending.cardPresetOwner !== undefined) mergedOptions.cardPresetOwner = pending.cardPresetOwner;
        const onSaved = mergeOnSavedCallbacks(pending.onSavedCallbacks);
        if (onSaved) mergedOptions.onSaved = onSaved;
        const hasOptions = Object.keys(mergedOptions).length > 0;
        scheduleDebouncedSave(pending.loopCounter, hasOptions ? mergedOptions : undefined);
        return true;
    }
    const canIncrementalDiff = enableIncrementalDiff !== false
        && typeof buildObjectPatchOperations === 'function'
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
            let cachedSerialized = typeof payloadOrSerialized === 'string' ? payloadOrSerialized : null;
            let nextSnapshot = incremental?.payload ?? null;
            const getSerializedPayload = () => {
                if (cachedSerialized === null) {
                    const source = nextSnapshot ?? incremental?.payload ?? payloadOrSerialized;
                    cachedSerialized = JSON.stringify(source);
                }
                return cachedSerialized;
            };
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
                    if (!canIncrementalDiff && options.asyncDiff && typeof diffSerializedSettingsWithWorker === 'function') {
                        try {
                            workerDiff = await diffSerializedSettingsWithWorker(previousSnapshot, getSerializedPayload(), { maxOperations: SETTINGS_MAX_PATCH_OPERATIONS });
                        } catch (error) {
                            console.warn('Falling back to synchronous object patch diff', error);
                            workerDiff = null;
                        }
                    }

                    if (workerDiff) {
                        operations = workerDiff.operations;
                    } else {
                        nextSnapshot = nextSnapshot ?? parseNormalizedSettingsObject(getSerializedPayload());
                        operations = buildObjectPatchOperations(previousSnapshot, nextSnapshot, { maxOperations: SETTINGS_MAX_PATCH_OPERATIONS });
                    }
                }

                if (operations.length === 0) {
                    let payloadChanged = Boolean(incrementalMatchesBaseline && incremental?.hasChanges);
                    if (!payloadChanged && !incrementalMatchesBaseline) {
                        const serializedForCheck = cachedSerialized;
                        const stringMismatch = typeof baselineSerialized === 'string' && typeof serializedForCheck === 'string'
                            ? baselineSerialized !== serializedForCheck
                            : true;
                        if (stringMismatch) {
                            const candidateNext = nextSnapshot ?? incremental?.payload ?? parseNormalizedSettingsObject(getSerializedPayload());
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
                        return buildSavedOutcome(canIncrementalDiff ? (nextSnapshot ?? previousSnapshot) : getSerializedPayload());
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
                    let patchRequest = patchInit;
                    if (!usePatchKeepalive && typeof compressRequest === 'function') {
                        const maybeCompressed = compressRequest(patchInit);
                        patchRequest = maybeCompressed && typeof maybeCompressed.then === 'function'
                            ? await maybeCompressed
                            : maybeCompressed;
                    }
                    const patchResult = await fetch('/api/settings/patch', patchRequest);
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
                const fullBody = getSerializedPayload();
                const useSaveKeepalive = Boolean(options.keepalive) && canUseKeepaliveForBody(fullBody);
                attemptState.keepalive = useSaveKeepalive;
                const plainSaveRequest = {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: fullBody,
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
                nextSnapshot = nextSnapshot ?? parseNormalizedSettingsObject(fullBody);
            }

            if (committedPatchOperations && typeof applyPersistedSettingsPatch === 'function') {
                applyPersistedSettingsPatch(committedPatchOperations, cachedSerialized, nextSnapshot);
            } else {
                onSettingsPersisted(
                    canIncrementalDiff
                        ? createCopyOnWriteView(nextSnapshot)
                        : parseNormalizedSettingsObject(getSerializedPayload()),
                );
            }
            rememberSettingsSnapshot(nextSnapshot, {
                serialized: canIncrementalDiff ? null : cachedSerialized,
                syncWorker: !workerDiff && !canIncrementalDiff,
                deferWorkerSync: false,
                clearWorkerSnapshot: canIncrementalDiff,
                takeOwnership: true,
            });
            settingsSectionCache = (incremental?.entry instanceof Map && isPlainObject(nextSnapshot))
                ? { snapshot: nextSnapshot, entry: incremental.entry }
                : null;
            return buildSavedOutcome(canIncrementalDiff ? nextSnapshot : getSerializedPayload());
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
            recordDeferredForImport(loopCounter, options);
            return { ok: false, status: 'deferred', reason: 'data_import' };
        }
        clearDeferredForImport();
        const normalizedOptions = normalizeOptions(options);
        if (options?.keepalive === true && normalizedOptions && typeof normalizedOptions === 'object') {
            normalizedOptions.keepalive = true;
        }
        if (options?.cardPresetOwner !== undefined && normalizedOptions && typeof normalizedOptions === 'object') {
            normalizedOptions.cardPresetOwner = options.cardPresetOwner;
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

        let payloadOrSerialized;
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
                const baseSnapshot = baseCache
                    ? baseCache.snapshot
                    : (isPlainObject(previousSnapshot) ? previousSnapshot : null);
                const hasBase = baseSnapshot !== null;
                const built = buildSettingsNode(
                    rawPayload,
                    baseSnapshot,
                    baseCache?.entry,
                    hasBase,
                    SETTINGS_DIFF_DEPTH,
                    diffSettingsLeaf,
                );
                if (built.omitted) {
                    throw new TypeError('Settings payload is not JSON serializable');
                }
                payloadOrSerialized = built.value;
                incremental = {
                    payload: built.value,
                    entry: built.entry,
                    snapshotRef: baseSnapshot,
                    operations: hasBase ? built.ops : null,
                    hasChanges: hasBase ? built.hasChanges : false,
                    overflowed: hasBase ? built.overflowed : false,
                };
                pendingSectionCache = {
                    snapshot: built.value,
                    entry: built.entry,
                };
            } else {
                payloadOrSerialized = JSON.stringify(rawPayload);
                pendingSectionCache = null;
                if (typeof payloadOrSerialized !== 'string') {
                    throw new TypeError('Settings payload is not JSON serializable');
                }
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
                return await saveSettingsInternal(payloadOrSerialized, normalizedOptions, incremental, attemptState);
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
        flushDeferredForImport,
        clearDeferredForImport,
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
    let workerSeeded = false;

    function remember(nextSettings = null, { serialized = null, syncWorker = true, deferWorkerSync = false, clearWorkerSnapshot = false, takeOwnership = false, worker = null } = {}) {
        if (!isPlainObject(nextSettings)) {
            snapshot = null;
            lazySnapshotSerialized = null;
            pendingSerialized = null;
            workerSeeded = false;
            if ((syncWorker || clearWorkerSnapshot) && worker) {
                try {
                    worker.postMessage({ action: 'setSnapshot', snapshotKey: 'settings', state: null });
                } catch {
                    workerSeeded = false;
                }
            }
            return;
        }

        const serializedValue = typeof serialized === 'string' && serialized.length > 0 ? serialized : null;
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
        if (clearWorkerSnapshot) {
            pendingSerialized = null;
            if (workerSeeded && worker) {
                try {
                    worker.postMessage({ action: 'setSnapshot', snapshotKey: 'settings', state: null });
                } catch {
                    // Ignore postMessage failure on closing worker.
                }
            }
            workerSeeded = false;
            return;
        }
        if (deferWorkerSync) {
            workerSeeded = false;
            pendingSerialized = null;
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
        return lazySnapshotSerialized;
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
