import _ from 'lodash';

import { PatchTestFailedError, PatchMissingParentError, UnsupportedPatchOpError, UnsafePatchPathError } from '../errors.js';
import { fingerprintJsonValue, isJsonFingerprint } from '../../../public/scripts/lib/json-fingerprint.js';

const CANONICAL_ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

function isPlainObjectDoc(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseCanonicalArrayIndex(segment, length, { allowEnd = false } = {}) {
    if (allowEnd && segment === '-') {
        return length;
    }
    if (typeof segment !== 'string' || !CANONICAL_ARRAY_INDEX_RE.test(segment)) {
        return null;
    }
    const index = Number(segment);
    if (!Number.isSafeInteger(index) || index < 0) {
        return null;
    }
    const maxAllowed = allowEnd ? length : length - 1;
    return index <= maxAllowed ? index : null;
}

export function applyJsonPatch(doc, ops, { mutate = false } = {}) {
    let result = mutate ? doc : _.cloneDeep(doc);
    for (const op of ops) {
        if (typeof op?.path !== 'string' || (op.path !== '' && !op.path.startsWith('/'))) {
            throw new UnsafePatchPathError(op?.path);
        }
        const segs = op.path === '' ? [] : op.path.split('/').slice(1).map(decode);
        assertSafePath(result, segs, op.path);
        if (op.op === 'test') {
            const hasHash = Object.hasOwn(op, 'hash');
            const hasValue = Object.hasOwn(op, 'value');
            if (!hasHash && !hasValue) {
                throw new UnsupportedPatchOpError('test');
            }
            const current = resolveTestTarget(result, segs, op.path);
            if (hasHash) {
                if (!isJsonFingerprint(op.hash) || fingerprintJsonValue(current) !== op.hash) {
                    throw new PatchTestFailedError(op.path);
                }
            } else if (!_.isEqual(current, op.value)) {
                throw new PatchTestFailedError(op.path);
            }
            continue;
        }
        if (op.op === 'replace') {
            if (segs.length === 0) {
                if (!isPlainObjectDoc(op.value)) {
                    throw new UnsupportedPatchOpError(op.op);
                }
                result = _.cloneDeep(op.value);
            } else {
                setAt(result, segs, op.value, op.path);
            }
            continue;
        }
        if (op.op === 'add') {
            if (segs.length === 0) {
                if (!isPlainObjectDoc(op.value)) {
                    throw new UnsupportedPatchOpError(op.op);
                }
                result = _.cloneDeep(op.value);
            } else {
                addAt(result, segs, op.value, op.path);
            }
            continue;
        }
        if (op.op === 'remove') {
            if (segs.length === 0) {
                throw new UnsupportedPatchOpError(op.op);
            }
            removeAt(result, segs, op.path);
            continue;
        }
        throw new UnsupportedPatchOpError(op.op);
    }
    return result;
}

function decode(s) { return s.replace(/~1/g, '/').replace(/~0/g, '~'); }
function assertSafePath(doc, segs, path) {
    let current = doc;
    for (const segment of segs) {
        if (segment === '__proto__') {
            throw new UnsafePatchPathError(path);
        }
        if ((segment === 'constructor' || segment === 'prototype')
            && (current === null || typeof current !== 'object'
                || !Object.prototype.hasOwnProperty.call(current, segment))) {
            throw new UnsafePatchPathError(path);
        }
        if (current === null || typeof current !== 'object') {
            return;
        }
        current = current[segment];
    }
}

function resolveContainer(root, parentSegs) {
    let current = root;
    for (const seg of parentSegs) {
        if (current === null || typeof current !== 'object') {
            return null;
        }
        if (Array.isArray(current)) {
            const idx = parseCanonicalArrayIndex(seg, current.length, { allowEnd: false });
            if (idx === null) {
                return null;
            }
            current = current[idx];
            continue;
        }
        if (!Object.hasOwn(current, seg)) {
            return null;
        }
        current = current[seg];
    }
    if (current === null || typeof current !== 'object') {
        return null;
    }
    return current;
}

function resolveTestTarget(root, segs, path) {
    if (segs.length === 0) {
        return root;
    }
    const parent = resolveContainer(root, segs.slice(0, -1));
    if (parent === null) {
        throw new PatchTestFailedError(path);
    }
    const key = segs[segs.length - 1];
    if (Array.isArray(parent)) {
        const idx = parseCanonicalArrayIndex(key, parent.length, { allowEnd: false });
        if (idx === null) {
            throw new PatchTestFailedError(path);
        }
        return parent[idx];
    }
    if (!Object.hasOwn(parent, key)) {
        throw new PatchTestFailedError(path);
    }
    return parent[key];
}

function setAt(o, segs, v, path) {
    const p = resolveContainer(o, segs.slice(0, -1));
    if (p === null) throw new PatchMissingParentError('replace', path);
    const k = segs[segs.length - 1];
    if (Array.isArray(p)) {
        const idx = parseCanonicalArrayIndex(k, p.length, { allowEnd: false });
        if (idx === null) throw new PatchMissingParentError('replace', path);
        p[idx] = v;
    } else {
        p[k] = v;
    }
}

function addAt(o, segs, v, path) {
    const p = ensureParent(o, segs, path);
    const k = segs[segs.length - 1];
    if (Array.isArray(p)) {
        const idx = parseCanonicalArrayIndex(k, p.length, { allowEnd: true });
        if (idx === null) throw new PatchMissingParentError('add', path);
        p.splice(idx, 0, v);
    } else {
        p[k] = v;
    }
}

function ensureParent(o, segs, path) {
    if (o === null || typeof o !== 'object') {
        throw new PatchMissingParentError('add', path);
    }
    let c = o;
    for (let i = 0; i < segs.length - 1; i++) {
        const seg = segs[i];
        if (Array.isArray(c)) {
            const idx = parseCanonicalArrayIndex(seg, c.length, { allowEnd: false });
            if (idx === null) {
                throw new PatchMissingParentError('add', path);
            }
            if (c[idx] == null) {
                c[idx] = {};
            } else if (typeof c[idx] !== 'object') {
                throw new PatchMissingParentError('add', path);
            }
            c = c[idx];
            continue;
        }
        if (!Object.hasOwn(c, seg) || c[seg] == null) {
            c[seg] = {};
        } else if (typeof c[seg] !== 'object') {
            throw new PatchMissingParentError('add', path);
        }
        c = c[seg];
    }
    return c;
}

function removeAt(o, segs, path) {
    const p = resolveContainer(o, segs.slice(0, -1));
    if (p === null) throw new PatchMissingParentError('remove', path);
    const k = segs[segs.length - 1];
    if (Array.isArray(p)) {
        const idx = parseCanonicalArrayIndex(k, p.length, { allowEnd: false });
        if (idx === null) throw new PatchMissingParentError('remove', path);
        p.splice(idx, 1);
    } else if (Object.hasOwn(p, k)) {
        delete p[k];
    }
}
