// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared pure JSON Patch diffing helpers for settings leaves, main-thread
 * container patching, and `object-patch-worker.js`.
 *
 * Centralizing container and arbitrary-JSON-value diffing here ensures the main
 * thread, incremental settings save coordinator, and Web Worker never diverge
 * on arrays, primitives, container-kind transitions, or `attachTests` semantics.
 */

import { compare as compareJsonPatch } from '../util/fast-json-patch.js';
import { createPatchTestOperation } from './json-fingerprint.js';

export function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    if (Object.prototype.toString.call(value) !== '[object Object]') {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null || Object.getPrototypeOf(prototype) === null;
}

export function isDiffableContainer(value) {
    return isPlainObject(value) || Array.isArray(value);
}

export function cloneAsJsonWire(value) {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : JSON.parse(serialized);
}

function decodeJsonPointerSegment(segment) {
    return String(segment || '').replace(/~1/g, '/').replace(/~0/g, '~');
}

function getJsonPointerValue(root, path) {
    if (path === '') {
        return { found: true, value: root };
    }
    if (typeof path !== 'string' || !path.startsWith('/')) {
        return { found: false, value: undefined };
    }

    const segments = path.slice(1).split('/').map(decodeJsonPointerSegment);
    let cursor = root;

    for (const segment of segments) {
        if (Array.isArray(cursor)) {
            if (segment === '-') {
                return { found: false, value: undefined };
            }
            const index = Number(segment);
            if (!Number.isInteger(index) || index < 0 || index >= cursor.length) {
                return { found: false, value: undefined };
            }
            cursor = cursor[index];
            continue;
        }

        if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, segment)) {
            return { found: false, value: undefined };
        }
        cursor = cursor[segment];
    }

    return { found: true, value: cursor };
}

export function attachDiffPatchTests(previousState, operations) {
    const sourceOperations = Array.isArray(operations)
        ? operations.filter(op => op && typeof op === 'object')
        : [];
    if (sourceOperations.length === 0) {
        return sourceOperations;
    }

    let lastTestedPath = null;
    const guardedOperations = [];

    for (const operation of sourceOperations) {
        const opName = String(operation.op || '').trim().toLowerCase();
        const path = typeof operation.path === 'string' ? operation.path : null;

        if (opName === 'test') {
            guardedOperations.push(operation);
            if (typeof path === 'string') {
                lastTestedPath = path;
            }
            continue;
        }

        const shouldAddTest = (opName === 'replace' || opName === 'remove')
            && typeof path === 'string'
            && path !== lastTestedPath;

        if (shouldAddTest) {
            const resolved = getJsonPointerValue(previousState, path);
            if (resolved.found) {
                guardedOperations.push(createPatchTestOperation(path, resolved.value));
                lastTestedPath = path;
            }
        }

        guardedOperations.push(operation);

        if (opName === 'add' || opName === 'remove') {
            lastTestedPath = null;
        }
    }

    return guardedOperations;
}

/**
 * Diff two JSON-normalized values (`null`, `boolean`, `number`, `string`,
 * `Array`, or `PlainObject`) where a previous value existed (`hasPrev === true`).
 *
 * - Matching container kinds (`PlainObject <-> PlainObject` or `Array <-> Array`)
 *   produce granular RFC 6902 operations with `test` guards, or `{ operations: [], overflowed: true }`
 *   when operation count exceeds `maxOperations`.
 * - Primitives, `null`, and any container-kind mismatch (`null <-> {}`, `[] <-> {}`,
 *   `primitive <-> {}`, `primitive <-> []`) emit `[test '', replace '']`.
 *
 * @param {unknown} prev
 * @param {unknown} next
 * @param {{ maxOperations?: number }} [options]
 * @returns {{ operations: Array<object>, overflowed: boolean }}
 */
export function diffNormalizedJsonValue(prev, next, { maxOperations = 4000 } = {}) {
    const limit = Number.isInteger(maxOperations) && maxOperations > 0 ? maxOperations : 4000;
    const bothPlainObjects = isPlainObject(prev) && isPlainObject(next);
    const bothArrays = Array.isArray(prev) && Array.isArray(next);

    if (bothPlainObjects || bothArrays) {
        const operations = compareJsonPatch(prev, next, { alreadyNormalized: true });
        if (operations.length === 0) {
            return { operations: [], overflowed: false };
        }
        if (operations.length > limit) {
            return { operations: [], overflowed: true };
        }
        return {
            operations: attachDiffPatchTests(prev, operations),
            overflowed: false,
        };
    }

    if (Object.is(prev, next)) {
        return { operations: [], overflowed: false };
    }

    return {
        operations: [
            createPatchTestOperation('', prev),
            { op: 'replace', path: '', value: structuredClone(next) },
        ],
        overflowed: false,
    };
}

/**
 * Shared container diff implementation (`PlainObject` or `Array`) used by both
 * `object-patch-worker.js` and main-thread `buildObjectPatchOperationsWithWorker`
 * fallback.
 *
 * @param {unknown} previousState
 * @param {unknown} nextState
 * @param {{ maxOperations?: number, attachTests?: boolean, alreadyNormalized?: boolean }} [options]
 * @returns {Array<object>}
 */
export function buildContainerPatchOperations(previousState, nextState, options = {}) {
    const maxOperations = Number.isInteger(options?.maxOperations) && options.maxOperations > 0
        ? options.maxOperations
        : 2000;
    const attachTests = options?.attachTests !== false;
    const alreadyNormalized = options?.alreadyNormalized === true;

    if (!isDiffableContainer(nextState)) {
        return [];
    }

    const previous = isDiffableContainer(previousState)
        ? previousState
        : (Array.isArray(nextState) ? [] : {});
    const operations = compareJsonPatch(previous, nextState, { alreadyNormalized });
    if (operations.length > maxOperations) {
        return [{ op: 'replace', path: '', value: alreadyNormalized ? nextState : cloneAsJsonWire(nextState) }];
    }

    return attachTests ? attachDiffPatchTests(previous, operations) : operations;
}

/**
 * Plain-object-only root document diff helper matching `public/script.js`'s
 * `buildObjectPatchOperations` contract while honoring `attachTests`.
 *
 * @param {unknown} previousState
 * @param {unknown} nextState
 * @param {{ maxOperations?: number, attachTests?: boolean, alreadyNormalized?: boolean }} [options]
 * @returns {Array<object>}
 */
export function buildPlainObjectPatchOperations(previousState, nextState, options = {}) {
    if (!isPlainObject(nextState)) {
        return [];
    }
    const previous = isPlainObject(previousState) ? previousState : {};
    return buildContainerPatchOperations(previous, nextState, options);
}
