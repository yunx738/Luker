// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure serialized settings persistence coordinator and first-run completion
 * rollback helper extracted from `public/script.js`.
 */

import { createPatchTestOperation, fingerprintJsonValue, JSON_FINGERPRINT_UNDEFINED } from './json-fingerprint.js';
import { diffNormalizedJsonValue } from './object-patch-diff.js';

import { applyCommittedSnapshotOperations as defaultApplyCommittedSnapshotOperations } from '../util/fast-json-patch.js';

const UNSAFE_PATCH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_PATCH_OPS = new Set(['add', 'replace', 'remove', 'test']);

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null || Object.getPrototypeOf(prototype) === null;
}

function isObjectLike(value) {
    return value !== null && typeof value === 'object';
}

function assertSafeValueTree(value, seen = new Set()) {
    if (!isObjectLike(value)) {
        return;
    }
    if (seen.has(value)) {
        return;
    }
    seen.add(value);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            assertSafeValueTree(value[i], seen);
        }
        return;
    }
    for (const key of Object.keys(value)) {
        if (key === '__proto__') {
            throw new Error(`Unsafe JSON Patch value key: ${key}`);
        }
        assertSafeValueTree(value[key], seen);
    }
}

function isEmptyPlainObject(value) {
    return isPlainObject(value) && Object.keys(value).length === 0;
}

function shallowCloneContainer(value) {
    if (Array.isArray(value)) {
        return [...value];
    }
    if (isPlainObject(value)) {
        return Object.getPrototypeOf(value) === null
            ? Object.assign(Object.create(null), value)
            : { ...value };
    }
    return cloneDeltaValue(value);
}

function cloneDeltaValue(value) {
    assertSafeValueTree(value);
    if (!isObjectLike(value)) {
        return value;
    }
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(value);
        } catch {
            // Fall through to JSON normalization for non-cloneable shapes.
        }
    }
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : JSON.parse(serialized);
}

function parseSafeJsonPointer(pointer) {
    if (pointer === '') {
        return [];
    }
    if (typeof pointer !== 'string' || !pointer.startsWith('/')) {
        throw new Error(`Invalid JSON Patch path: ${String(pointer)}`);
    }
    return pointer.slice(1).split('/').map((rawSegment) => {
        if (/~(?![01])/.test(rawSegment)) {
            throw new Error(`Invalid JSON Pointer escape in path: ${pointer}`);
        }
        const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
        if (UNSAFE_PATCH_SEGMENTS.has(segment)) {
            throw new Error(`Unsafe JSON Patch path segment: ${segment}`);
        }
        return segment;
    });
}

function normalizeArrayIndex(indexToken, length, { allowEnd = false } = {}) {
    if (indexToken === '-' && allowEnd) {
        return length;
    }
    if (!/^(0|[1-9]\d*)$/.test(String(indexToken))) {
        throw new Error(`Invalid array index in JSON Patch path: ${String(indexToken)}`);
    }
    const index = Number(indexToken);
    if (!Number.isInteger(index)) {
        throw new Error(`Invalid array index in JSON Patch path: ${String(indexToken)}`);
    }
    if (allowEnd) {
        if (index < 0 || index > length) {
            throw new Error(`Array index out of bounds: ${index}`);
        }
    } else if (index < 0 || index >= length) {
        throw new Error(`Array index out of bounds: ${index}`);
    }
    return index;
}

function validateSettingsDeltaOperations(operations) {
    if (!Array.isArray(operations)) {
        throw new TypeError('Settings delta operations must be an array.');
    }

    return operations.map((rawOperation) => {
        if (!rawOperation || typeof rawOperation !== 'object' || Array.isArray(rawOperation)) {
            throw new Error('JSON Patch operation must be an object.');
        }
        const op = String(rawOperation.op || '').trim().toLowerCase();
        if (!VALID_PATCH_OPS.has(op)) {
            throw new Error(`Unsupported JSON Patch operation: ${op}`);
        }
        const segments = parseSafeJsonPointer(rawOperation.path);
        if (op === 'add' || op === 'replace') {
            if (!Object.hasOwn(rawOperation, 'value') || rawOperation.value === undefined) {
                throw new Error(`JSON Patch ${op} operation requires value.`);
            }
            assertSafeValueTree(rawOperation.value);
        }
        return { op, segments, operation: rawOperation };
    });
}

function mutatePlainObjectInPlace(target, nextValue) {
    if (!isObjectLike(nextValue) || Array.isArray(nextValue)) {
        throw new Error('Expected plain object when updating settings mirror root.');
    }
    for (const existingKey of Object.keys(target)) {
        if (!Object.hasOwn(nextValue, existingKey)) {
            delete target[existingKey];
        }
    }
    for (const key of Object.keys(nextValue)) {
        if (key === '__proto__') {
            throw new Error(`Unsafe JSON Patch value key: ${key}`);
        }
        target[key] = cloneDeltaValue(nextValue[key]);
    }
}

function clearPlainObjectInPlace(target) {
    for (const existingKey of Object.keys(target)) {
        delete target[existingKey];
    }
}

function mutateArrayInPlace(target, nextValue) {
    if (!Array.isArray(nextValue)) {
        throw new Error('Expected array when updating array settings mirror root.');
    }
    target.splice(0, target.length, ...nextValue.map((item) => cloneDeltaValue(item)));
}

function getTargetContainerAndKey(root, relativeSegments, clonedContainers) {
    let cursor = root;
    for (let i = 0; i < relativeSegments.length - 1; i++) {
        const segment = relativeSegments[i];
        if (Array.isArray(cursor)) {
            const index = normalizeArrayIndex(segment, cursor.length);
            const nextChild = cursor[index];
            if ((Array.isArray(nextChild) || isPlainObject(nextChild)) && !clonedContainers.has(nextChild)) {
                const clonedChild = shallowCloneContainer(nextChild);
                clonedContainers.add(clonedChild);
                cursor[index] = clonedChild;
            }
            cursor = cursor[index];
            continue;
        }
        if (!isObjectLike(cursor)) {
            throw new Error('Invalid JSON Patch path: encountered non-container object.');
        }
        const nextChild = cursor[segment];
        if ((Array.isArray(nextChild) || isPlainObject(nextChild)) && !clonedContainers.has(nextChild)) {
            const clonedChild = shallowCloneContainer(nextChild);
            clonedContainers.add(clonedChild);
            cursor[segment] = clonedChild;
        }
        cursor = cursor[segment];
    }
    return {
        container: cursor,
        key: relativeSegments[relativeSegments.length - 1],
    };
}

function applyMirrorMutation(mirrorRoot, relativeSegments, op, value, clonedContainers) {
    if (relativeSegments.length === 0) {
        if (Array.isArray(mirrorRoot)) {
            if (op === 'remove') {
                mirrorRoot.splice(0, mirrorRoot.length);
                return;
            }
            mutateArrayInPlace(mirrorRoot, value);
            return;
        }
        if (!isObjectLike(mirrorRoot)) {
            throw new Error('Settings mirror root must be an object or array.');
        }
        if (op === 'remove') {
            clearPlainObjectInPlace(mirrorRoot);
            return;
        }
        if (op === 'add' && isEmptyPlainObject(value) && isPlainObject(mirrorRoot)) {
            return;
        }
        mutatePlainObjectInPlace(mirrorRoot, value);
        return;
    }

    const { container, key } = getTargetContainerAndKey(mirrorRoot, relativeSegments, clonedContainers);
    if (Array.isArray(container)) {
        if (op === 'add') {
            const index = normalizeArrayIndex(key, container.length, { allowEnd: true });
            container.splice(index, 0, cloneDeltaValue(value));
            return;
        }
        if (op === 'replace') {
            const index = normalizeArrayIndex(key, container.length);
            container[index] = cloneDeltaValue(value);
            return;
        }
        if (op === 'remove') {
            const index = normalizeArrayIndex(key, container.length);
            container.splice(index, 1);
            return;
        }
    }

    if (!isObjectLike(container)) {
        throw new Error(`Invalid JSON Patch ${op} path: parent is not a container.`);
    }
    if (op === 'remove') {
        delete container[key];
        return;
    }
    if (op === 'add' && isEmptyPlainObject(value) && isPlainObject(container[key])) {
        return;
    }
    const nextLeaf = cloneDeltaValue(value);
    if (Array.isArray(nextLeaf) || isPlainObject(nextLeaf)) {
        clonedContainers.add(nextLeaf);
    }
    container[key] = nextLeaf;
}

function syncValueInPlace(existing, nextValue) {
    if (existing === nextValue) {
        return existing;
    }
    if (Array.isArray(existing) && Array.isArray(nextValue)) {
        existing.splice(0, existing.length, ...nextValue);
        return existing;
    }
    if (isPlainObject(existing) && isPlainObject(nextValue)) {
        syncPlainObjectKeysInPlace(existing, nextValue);
        return existing;
    }
    return nextValue;
}

function syncPlainObjectKeysInPlace(target, source) {
    for (const existingKey of Object.keys(target)) {
        if (!Object.hasOwn(source, existingKey)) {
            delete target[existingKey];
        }
    }
    for (const key of Object.keys(source)) {
        if (key === '__proto__') {
            throw new Error(`Unsafe JSON Patch value key: ${key}`);
        }
        if (Object.hasOwn(target, key)) {
            if (target[key] === source[key]) {
                continue;
            }
            const nextValue = syncValueInPlace(target[key], source[key]);
            if (target[key] !== nextValue) {
                target[key] = nextValue;
            }
        } else {
            target[key] = source[key];
        }
    }
}

function isWorldInfoGlobalSelectSegment(segments) {
    if (segments[0] === 'world_info') {
        return segments.length === 1 || segments[1] === 'globalSelect';
    }
    if (segments[0] === 'world_info_settings') {
        return segments.length === 1
            || (segments[1] === 'world_info' && (segments.length === 2 || segments[2] === 'globalSelect'));
    }
    return false;
}

/**
 * Stages RFC 6902 server settings delta operations against shadow copies of
 * live frontend mirrors and scalar setter queues before committing any mutation,
 * ensuring a mid-batch validation/path failure leaves live state untouched.
 *
 * @param {Array<object> | null | undefined} operations
 * @param {{
 *   mirrors?: Record<string, object | Array<any>>,
 *   prefixMirrors?: Array<[string | Array<string>, object | Array<any>]>,
 *   scalars?: Record<string, { set: (value: any) => void }>,
 *   onMutation?: (info: { op: string, segments: Array<string>, path: string }) => void,
 * }} [targets]
 * @returns {{ hasMutations: boolean, commit: () => boolean }}
 */
export function prepareSettingsDeltaToLiveMirrors(operations, {
    mirrors = {},
    prefixMirrors = [],
    scalars = {},
    onMutation = null,
} = {}) {
    if (operations == null) {
        return { hasMutations: false, commit: () => false };
    }
    const parsedOps = validateSettingsDeltaOperations(operations);
    if (parsedOps.length === 0) {
        return { hasMutations: false, commit: () => false };
    }

    const normalizedPrefixes = prefixMirrors
        .map(([rawPrefix, target]) => ({
            prefixSegments: Array.isArray(rawPrefix) ? rawPrefix : parseSafeJsonPointer(rawPrefix),
            target,
        }))
        .sort((a, b) => b.prefixSegments.length - a.prefixSegments.length);

    /** @type {Map<object, object>} */
    const workingByTarget = new Map();
    const clonedContainers = new WeakSet();
    /** @type {Map<string, { set: (value: any) => void, value: any }>} */
    const pendingScalars = new Map();
    /** @type {Array<{ op: string, segments: Array<string>, path: string }>} */
    const mutationEvents = [];
    // When a batch touches a higher-precedence prefixMirror (e.g. /world_info_settings/world_info),
    // skip lower-precedence root mirror alias ops targeting the exact same live object
    // (e.g. dual-container /world_info/* emissions from legacy settings.json).
    /** @type {Set<object>} */
    const prefixMatchedTargets = new Set();
    for (const { op, segments, operation } of parsedOps) {
        if (op === 'test') {
            continue;
        }
        let matchedPrefix = false;
        for (const { prefixSegments, target } of normalizedPrefixes) {
            if (segments.length >= prefixSegments.length
                && prefixSegments.every((seg, idx) => segments[idx] === seg)) {
                prefixMatchedTargets.add(target);
                matchedPrefix = true;
                break;
            }
        }
        if (!matchedPrefix
            && segments.length === 1
            && segments[0] === 'world_info_settings'
            && mirrors.world_info
            && (op === 'remove' || (isPlainObject(operation.value) && Object.hasOwn(operation.value, 'world_info') && isPlainObject(operation.value.world_info)))) {
            prefixMatchedTargets.add(mirrors.world_info);
        }
    }

    function getWorkingTarget(targetRef) {
        if (workingByTarget.has(targetRef)) {
            return workingByTarget.get(targetRef);
        }
        if (!isObjectLike(targetRef)) {
            throw new Error('Settings mirror root must be an object or array.');
        }
        const shadow = shallowCloneContainer(targetRef);
        clonedContainers.add(shadow);
        workingByTarget.set(targetRef, shadow);
        return shadow;
    }

    function applySingleEntry(op, segments, value, rawPath) {
        if (segments.length === 0) {
            if (op === 'add' || op === 'replace') {
                if (!isPlainObject(value)) {
                    throw new Error('Root settings delta replace/add requires a plain object.');
                }
                for (const key of Object.keys(value)) {
                    if (key === '__proto__') {
                        throw new Error(`Unsafe JSON Patch value key: ${key}`);
                    }
                    applySingleEntry('replace', [key], value[key], `/${key}`);
                }
            }
            return;
        }

        for (const { prefixSegments, target } of normalizedPrefixes) {
            if (segments.length >= prefixSegments.length
                && prefixSegments.every((seg, idx) => segments[idx] === seg)) {
                const shadow = getWorkingTarget(target);
                applyMirrorMutation(shadow, segments.slice(prefixSegments.length), op, value, clonedContainers);
                mutationEvents.push({ op, segments, path: rawPath });
                return;
            }
        }

        const rootKey = segments[0];
        if (rootKey === 'world_info_settings' && segments.length === 1 && mirrors.world_info) {
            const shadow = getWorkingTarget(mirrors.world_info);
            if (op === 'remove') {
                clearPlainObjectInPlace(shadow);
                mutationEvents.push({ op, segments, path: rawPath });
            } else if (isPlainObject(value) && Object.hasOwn(value, 'world_info') && isPlainObject(value.world_info)) {
                if (!(op === 'add' && isEmptyPlainObject(value.world_info))) {
                    mutatePlainObjectInPlace(shadow, value.world_info);
                }
                mutationEvents.push({ op, segments, path: rawPath });
            }
            return;
        }

        if (Object.hasOwn(mirrors, rootKey) && mirrors[rootKey] != null) {
            const mirrorTarget = mirrors[rootKey];
            if (prefixMatchedTargets.has(mirrorTarget)) {
                return;
            }
            const shadow = getWorkingTarget(mirrorTarget);
            applyMirrorMutation(shadow, segments.slice(1), op, value, clonedContainers);
            mutationEvents.push({ op, segments, path: rawPath });
            return;
        }

        if (Object.hasOwn(scalars, rootKey) && scalars[rootKey] && typeof scalars[rootKey].set === 'function') {
            if (segments.length > 1) {
                throw new Error(`Cannot traverse scalar settings path: ${rawPath}`);
            }
            pendingScalars.set(rootKey, {
                set: scalars[rootKey].set,
                value: op === 'remove' ? undefined : cloneDeltaValue(value),
            });
            mutationEvents.push({ op, segments, path: rawPath });
        }
    }

    let hasMutations = false;
    for (const { op, segments, operation } of parsedOps) {
        if (op === 'test') {
            continue;
        }
        hasMutations = true;
        applySingleEntry(op, segments, operation.value, operation.path);
    }

    return {
        hasMutations,
        commit() {
            if (!hasMutations) {
                return false;
            }
            for (const [targetRef, shadow] of workingByTarget.entries()) {
                if (Array.isArray(targetRef)) {
                    targetRef.splice(0, targetRef.length, ...shadow);
                } else {
                    syncPlainObjectKeysInPlace(targetRef, shadow);
                }
            }
            for (const entry of pendingScalars.values()) {
                entry.set(entry.value);
            }
            if (typeof onMutation === 'function') {
                for (const event of mutationEvents) {
                    onMutation(event);
                }
            }
            return true;
        },
    };
}

/**
 * Applies RFC 6902 server settings delta operations to live frontend mirrors
 * atomically in-place so ESM imports (`extension_settings`, `power_user`,
 * `world_info`, `tag_map`, `oai_settings`, etc.) keep their object identities
 * while scalar bindings (such as `active_character`) update via setter callbacks.
 *
 * @param {Array<object> | null | undefined} operations
 * @param {{
 *   mirrors?: Record<string, object | Array<any>>,
 *   prefixMirrors?: Array<[string | Array<string>, object | Array<any>]>,
 *   scalars?: Record<string, { set: (value: any) => void }>,
 *   onMutation?: (info: { op: string, segments: Array<string>, path: string }) => void,
 * }} [targets]
 * @returns {boolean} True when at least one mutation operation ran
 */
export function applySettingsDeltaToLiveMirrors(operations, targets = {}) {
    return prepareSettingsDeltaToLiveMirrors(operations, targets).commit();
}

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
    flushDebouncedSave = null,
    isDebouncedSavePending = null,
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
    applyCommittedSnapshotOperations = defaultApplyCommittedSnapshotOperations,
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

    const activeSaves = new Set();
    const activeEmitLifecycles = new Set();
    let syncEmitDepth = 0;
    let deferSequence = 0;
    let snapshotEpoch = 0;
    /** @type {Array<{ epoch: number, operations: Array<object> }>} */
    const inFlightReconcileLog = [];

    function pruneInFlightReconcileLogIfIdle() {
        if (!settingsSaveInFlight && activeSaves.size === 0 && inFlightReconcileLog.length > 0) {
            inFlightReconcileLog.length = 0;
        }
    }

    function collectReconcileOperationsSince(sinceEpoch, upToEpoch = snapshotEpoch) {
        if (upToEpoch <= sinceEpoch || inFlightReconcileLog.length === 0) {
            return [];
        }
        const merged = [];
        for (const entry of inFlightReconcileLog) {
            if (entry.epoch > sinceEpoch && entry.epoch <= upToEpoch) {
                merged.push(...entry.operations);
            }
        }
        return merged;
    }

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

    async function saveSettingsInternal(payloadOrSerialized, options = {}, incremental = null, attemptState = { keepalive: false }, capturedEpoch = snapshotEpoch) {
        const useIncrementalDiff = incremental !== null;
        async function parseConflictPayload(response) {
            if (typeof response?.json !== 'function') {
                return null;
            }
            try {
                const parsed = await response.json();
                return isPlainObject(parsed) ? parsed : null;
            } catch {
                return null;
            }
        }

        function throwIfDeletedWorldReference(refusal) {
            if (refusal?.code === 'world_deleted' || refusal?.code === 'world_deletion_unknown') {
                const reason = refusal.code === 'world_deleted' ? 'deleted' : 'whose deletion outcome is unconfirmed';
                throw Object.assign(new Error(`Settings reference a world book ${reason} during this write: ${refusal.details?.name ?? 'unknown'}. Reload the world book list before retrying.`), refusal);
            }
        }

        async function rejectDeletedWorldReference(response) {
            const refusal = await parseConflictPayload(response);
            throwIfDeletedWorldReference(refusal);
            return refusal;
        }

        async function rejectSettingsPatchConflict(response) {
            const refusal = await rejectDeletedWorldReference(response);
            const code = typeof refusal?.code === 'string' && refusal.code.trim()
                ? refusal.code.trim()
                : 'patch_conflict';
            const detailText = typeof refusal?.details === 'string' && refusal.details.trim()
                ? refusal.details.trim()
                : (typeof refusal?.error === 'string' && refusal.error.trim() ? refusal.error.trim() : '');
            const suffix = detailText ? `: ${detailText}` : '';
            throw Object.assign(
                new Error(`Settings save conflict (HTTP 409 ${code})${suffix}. Reload the page before retrying.`),
                refusal ?? {},
                { status: 409, code },
            );
        }

        let workerDiff = null;
        try {
            if (!options.directSave && snapshotEpoch > capturedEpoch) {
                const queuedOps = collectReconcileOperationsSince(capturedEpoch);
                if (queuedOps.length) {
                    const original = typeof payloadOrSerialized === 'string' ? parseNormalizedSettingsObject(payloadOrSerialized) : payloadOrSerialized;
                    payloadOrSerialized = applyCommittedSnapshotOperations(structuredClone(original), queuedOps);
                    incremental = null;
                }
            }
            const epochBeforeWrite = snapshotEpoch;
            let reconciledInFlight = false;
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
                    if (!useIncrementalDiff && options.asyncDiff && typeof diffSerializedSettingsWithWorker === 'function') {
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
                        return buildSavedOutcome(useIncrementalDiff ? (nextSnapshot ?? previousSnapshot) : getSerializedPayload());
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
                    if (patchResult.status === 409) await rejectSettingsPatchConflict(patchResult);
                    if (saved) {
                        committedPatchOperations = operations;
                        reconciledInFlight = snapshotEpoch !== epochBeforeWrite;
                        if (reconciledInFlight) {
                            workerDiff?.discard();
                            workerDiff = null;
                            const latest = getSettingsSnapshot();
                            nextSnapshot = applyCommittedSnapshotOperations(parseNormalizedSettingsObject(JSON.stringify(isPlainObject(latest) ? latest : previousSnapshot)), operations);
                            cachedSerialized = null;
                        } else {
                            if (workerDiff?.commit() === false) workerDiff = null;
                            nextSnapshot = nextSnapshot ?? applyCommittedSnapshotOperations(previousSnapshot, operations);
                        }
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
                reconciledInFlight = snapshotEpoch !== epochBeforeWrite;
                if (reconciledInFlight) {
                    workerDiff?.discard();
                    workerDiff = null;
                    nextSnapshot = applyCommittedSnapshotOperations(parseNormalizedSettingsObject(fullBody), collectReconcileOperationsSince(epochBeforeWrite));
                    cachedSerialized = null;
                } else {
                    if (workerDiff?.commit() === false) workerDiff = null;
                    nextSnapshot = nextSnapshot ?? parseNormalizedSettingsObject(fullBody);
                }
            }

            if (committedPatchOperations && typeof applyPersistedSettingsPatch === 'function') {
                applyPersistedSettingsPatch(committedPatchOperations, useIncrementalDiff ? cachedSerialized : getSerializedPayload(), nextSnapshot);
            } else {
                onSettingsPersisted(
                    useIncrementalDiff
                        ? createCopyOnWriteView(nextSnapshot)
                        : parseNormalizedSettingsObject(getSerializedPayload()),
                );
            }
            rememberSettingsSnapshot(nextSnapshot, {
                serialized: useIncrementalDiff ? null : cachedSerialized,
                syncWorker: !workerDiff && !useIncrementalDiff,
                deferWorkerSync: false,
                clearWorkerSnapshot: useIncrementalDiff,
                takeOwnership: true,
            });
            settingsSectionCache = (!reconciledInFlight && incremental?.entry instanceof Map && isPlainObject(nextSnapshot))
                ? { snapshot: nextSnapshot, entry: incremental.entry }
                : null;
            return buildSavedOutcome(useIncrementalDiff ? nextSnapshot : getSerializedPayload());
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
            deferSequence += 1;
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
            deferSequence += 1;
            scheduleDebouncedSave(loopCounter, normalizedOptions);
            return { ok: false, status: 'deferred', reason: 'not_ready' };
        }

        const MAX_RETRIES = 3; // cap-ok: existing temporary-generation override recovery policy, not a request retry limit.
        if (isTempResponseLengthCustomized()) {
            if (loopCounter < MAX_RETRIES) {
                console.warn('Response length is currently being overridden, scheduling another save');
                deferSequence += 1;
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

        const capturedEpoch = snapshotEpoch;
        const previous = settingsSaveInFlight;
        const attemptState = { keepalive: false };
        activeAttempts.add(attemptState);
        const attempt = (async () => {
            try {
                if (previous) await previous;
                return await saveSettingsInternal(payloadOrSerialized, normalizedOptions, incremental, attemptState, capturedEpoch);
            } finally {
                activeAttempts.delete(attemptState);
            }
        })();
        settingsSaveInFlight = attempt;
        const lifecycle = (async () => {
            const outcome = await attempt;
            if (settingsSaveInFlight === attempt) { settingsSaveInFlight = null; pendingSectionCache = settingsSectionCache; }
            if (outcome.ok) {
                normalizedOptions.onSaved?.();
                activeEmitLifecycles.add(lifecycle);
                let emitPromise;
                syncEmitDepth += 1;
                try {
                    emitPromise = Promise.resolve(emitSettingsUpdated({ cardPresetSave }));
                } finally {
                    syncEmitDepth -= 1;
                }
                try {
                    await emitPromise;
                } finally {
                    activeEmitLifecycles.delete(lifecycle);
                }
            }
            return outcome;
        })();

        activeSaves.add(lifecycle);
        try {
            return await lifecycle;
        } finally {
            activeSaves.delete(lifecycle);
            pruneInFlightReconcileLogIfIdle();
        }
    }

    function getTrackedSavesToAwait({ includeEmitLifecycles }) {
        if (includeEmitLifecycles) {
            return [...activeSaves];
        }
        return [...activeSaves].filter((promise) => !activeEmitLifecycles.has(promise));
    }

    function hasPendingOrActiveSaves({ includeEmitLifecycles }) {
        if (settingsSaveInFlight) {
            return true;
        }
        if (includeEmitLifecycles) {
            return activeSaves.size > 0;
        }
        for (const promise of activeSaves) {
            if (!activeEmitLifecycles.has(promise)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Flushes any pending debounced save and awaits every in-flight or chained
     * save attempt before resolving so subsequent atomic server mutations do not
     * race with stale browser writes. External callers wait for independent
     * `SETTINGS_UPDATED` listeners to settle while re-entrant calls from inside
     * a listener avoid self-deadlock.
     *
     * @returns {Promise<void>}
     */
    async function flushPendingSettingsSave() {
        const isReentrantFromEmit = syncEmitDepth > 0;
        const includeEmitLifecycles = !isReentrantFromEmit;
        while (true) {
            const beforeDeferSeq = deferSequence;
            const hadActiveBefore = hasPendingOrActiveSaves({ includeEmitLifecycles });
            const flushed = typeof flushDebouncedSave === 'function' ? flushDebouncedSave() : undefined;
            const flushedOutcome = flushed && typeof flushed.then === 'function' ? await flushed : flushed;
            const hadActiveAfterFlush = hasPendingOrActiveSaves({ includeEmitLifecycles });

            if (settingsSaveInFlight) {
                await settingsSaveInFlight;
            }
            const trackedSaves = getTrackedSavesToAwait({ includeEmitLifecycles });
            if (trackedSaves.length > 0) {
                await Promise.allSettled(trackedSaves);
            }

            if (flushedOutcome?.status === 'deferred' || deferSequence !== beforeDeferSeq) {
                break;
            }

            const hasPending = typeof isDebouncedSavePending === 'function'
                ? Boolean(isDebouncedSavePending())
                : (hadActiveBefore || hadActiveAfterFlush);

            if (!hasPending && !hasPendingOrActiveSaves({ includeEmitLifecycles })) {
                break;
            }
        }
    }

    /**
     * Validates server delta operations and stages the reconciled snapshot
     * update without mutating `previousSnapshot` or syncing the diff worker
     * until the returned commit callback is invoked.
     *
     * @param {Array<object> | null | undefined} operations
     * @returns {() => void}
     */
    function prepareServerSettingsDelta(operations) {
        if (operations == null) {
            return () => {};
        }
        const parsed = validateSettingsDeltaOperations(operations);
        if (parsed.length === 0) {
            return () => {};
        }
        const clonedOperations = cloneDeltaValue(operations);
        const previousSnapshot = getSettingsSnapshot();
        if (!isPlainObject(previousSnapshot)) {
            return () => {
                snapshotEpoch += 1;
                if (settingsSaveInFlight || activeSaves.size > 0) {
                    inFlightReconcileLog.push({ epoch: snapshotEpoch, operations: clonedOperations });
                }
            };
        }
        const nextSnapshot = applyCommittedSnapshotOperations(structuredClone(previousSnapshot), clonedOperations);
        return () => {
            snapshotEpoch += 1;
            if (settingsSaveInFlight || activeSaves.size > 0) {
                inFlightReconcileLog.push({ epoch: snapshotEpoch, operations: clonedOperations });
            }
            rememberSettingsSnapshot(nextSnapshot, { syncWorker: true, takeOwnership: true });
        };
    }

    /**
     * Applies server-returned RFC 6902 settings delta operations to the stored
     * baseline snapshot and re-seeds the diff worker without triggering a save.
     *
     * @param {Array<object> | null | undefined} operations
     * @returns {void}
     */
    function reconcileServerSettingsDelta(operations) {
        prepareServerSettingsDelta(operations)();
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
        getSnapshotEpoch: () => snapshotEpoch,
        flushPendingSettingsSave,
        prepareServerSettingsDelta,
        reconcileServerSettingsDelta,
        flushDeferredForImport,
        clearDeferredForImport,
    };
}

/**
 * Owns the detached persisted-settings snapshot and its lazy diff-worker seed
 * string so boot and first-full-save baselines hand off directly to the worker
 * without re-running `JSON.stringify` on the main thread.
 */
export function createFlushableDebouncedSave(fn, delayMs) {
    if (typeof fn !== 'function') {
        throw new TypeError('Debounced save target must be a function.');
    }
    let timer = null;
    let pendingArgs = null;

    return Object.assign(
        function debouncedSave(...args) {
            clearTimeout(timer);
            pendingArgs = args;
            timer = setTimeout(() => {
                const invokeArgs = pendingArgs || [];
                timer = null;
                pendingArgs = null;
                fn(...invokeArgs);
            }, delayMs);
        },
        {
            pending() {
                return timer !== null;
            },
            cancel() {
                if (timer !== null) {
                    clearTimeout(timer);
                    timer = null;
                }
                pendingArgs = null;
            },
            flush() {
                if (timer === null) {
                    return undefined;
                }
                const invokeArgs = pendingArgs || [];
                clearTimeout(timer);
                timer = null;
                pendingArgs = null;
                return fn(...invokeArgs);
            },
        },
    );
}

/**
 * Composes atomic server delta reconciliation across the coordinator snapshot,
 * diff worker, live in-memory mirrors, `selected_world_info`, and persisted
 * `settings` object so any mid-batch validation or path failure leaves all
 * stores unchanged.
 *
 * @param {{
 *   coordinator: ReturnType<typeof createSettingsSaveCoordinator>,
 *   getMirrors: () => Record<string, object | Array<any>>,
 *   getPrefixMirrors?: () => Array<[string | Array<string>, object | Array<any>]>,
 *   getScalars?: () => Record<string, { set: (value: any) => void }>,
 *   getSelectedWorldInfo?: () => Array<any> | null,
 *   getWorldInfo?: () => Record<string, any> | null,
 *   getPersistedSettings?: () => any,
 *   setPersistedSettings?: (next: any) => void,
 *   isPersistedSettingsSynced?: () => boolean,
 *   applyCommittedSnapshotOperations?: (baseState: any, operations: Array<object>) => any,
 * }} deps
 */
export function createLiveSettingsDeltaController({
    coordinator,
    getMirrors,
    getPrefixMirrors = () => [],
    getScalars = () => ({}),
    getSelectedWorldInfo = () => null,
    getWorldInfo = () => null,
    getPersistedSettings = () => null,
    setPersistedSettings = () => {},
    isPersistedSettingsSynced = () => false,
    applyCommittedSnapshotOperations = defaultApplyCommittedSnapshotOperations,
}) {
    function buildLiveTargetsAndSelectionSync() {
        let touchedWorldInfoGlobalSelect = false;
        return {
            mirrors: getMirrors(),
            prefixMirrors: getPrefixMirrors(),
            scalars: getScalars(),
            onMutation: ({ segments }) => {
                if (isWorldInfoGlobalSelectSegment(segments)) {
                    touchedWorldInfoGlobalSelect = true;
                }
            },
            syncSelection: () => {
                if (!touchedWorldInfoGlobalSelect) {
                    return;
                }
                const selectedWorldInfo = getSelectedWorldInfo();
                const worldInfo = getWorldInfo();
                if (Array.isArray(selectedWorldInfo) && worldInfo?.globalSelect !== selectedWorldInfo) {
                    const nextGlobalSelect = Array.isArray(worldInfo?.globalSelect) ? worldInfo.globalSelect : [];
                    selectedWorldInfo.splice(0, selectedWorldInfo.length, ...nextGlobalSelect);
                }
            },
        };
    }

    function applyToMemory(operations) {
        const { mirrors, prefixMirrors, scalars, onMutation, syncSelection } = buildLiveTargetsAndSelectionSync();
        const prepared = prepareSettingsDeltaToLiveMirrors(operations, {
            mirrors,
            prefixMirrors,
            scalars,
            onMutation,
        });
        const mutated = prepared.commit();
        if (mutated) {
            syncSelection();
        }
        return mutated;
    }

    function reconcile(operations) {
        if (operations == null) {
            return;
        }
        if (!Array.isArray(operations)) {
            throw new TypeError('Settings delta operations must be an array.');
        }
        if (operations.length === 0) {
            return;
        }

        const commitSnapshot = coordinator.prepareServerSettingsDelta(operations);
        const { mirrors, prefixMirrors, scalars, onMutation, syncSelection } = buildLiveTargetsAndSelectionSync();
        const preparedMirrors = prepareSettingsDeltaToLiveMirrors(operations, {
            mirrors,
            prefixMirrors,
            scalars,
            onMutation,
        });

        let shouldUpdatePersisted = false;
        let nextPersistedSettings;
        const currentPersisted = getPersistedSettings();
        if (isPersistedSettingsSynced() && isPlainObject(currentPersisted)) {
            nextPersistedSettings = applyCommittedSnapshotOperations(cloneDeltaValue(currentPersisted), operations);
            shouldUpdatePersisted = true;
        }

        commitSnapshot();
        const mutated = preparedMirrors.commit();
        if (mutated) {
            syncSelection();
        }
        if (shouldUpdatePersisted) {
            setPersistedSettings(nextPersistedSettings);
        }
    }

    return {
        applyToMemory,
        reconcile,
    };
}

export function createSettingsSnapshotStore() {
    let snapshot = null;
    let epoch = 0;
    let lazySnapshotSerialized = null;
    let pendingSerialized = null;
    let workerSeeded = false;

    function remember(nextSettings = null, { serialized = null, syncWorker = true, deferWorkerSync = false, clearWorkerSnapshot = false, takeOwnership = false, worker = null } = {}) {
        epoch += 1;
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
        getEpoch: () => epoch,
        getWorkerSeedPayload,
        markWorkerSeeded,
        markWorkerReset,
    };
}
