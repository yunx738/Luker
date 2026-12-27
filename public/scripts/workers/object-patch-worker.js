import { applyCommittedSnapshotOperations } from '../util/fast-json-patch.js';
import { buildContainerPatchOperations, isDiffableContainer } from '../lib/object-patch-diff.js';

export { applyCommittedSnapshotOperations };

export function createObjectPatchWorkerState() {
    return {
        snapshots: new Map(),
        staged: new Map(),
        epochs: new Map(),
    };
}

function nextWorkerSnapshotEpoch(workerState, snapshotKey) {
    const epochs = workerState.epochs instanceof Map ? workerState.epochs : null;
    if (!epochs) {
        return 0;
    }
    const next = (epochs.get(snapshotKey) || 0) + 1;
    epochs.set(snapshotKey, next);
    return next;
}

function getWorkerSnapshotEpoch(workerState, snapshotKey) {
    return workerState.epochs instanceof Map ? (workerState.epochs.get(snapshotKey) || 0) : 0;
}

function clearStagedSnapshotsForKey(workerState, snapshotKey) {
    for (const [stageId, entry] of workerState.staged.entries()) {
        if (entry.snapshotKey === snapshotKey) {
            workerState.staged.delete(stageId);
        }
    }
}

export function handleObjectPatchWorkerMessage(workerState, data) {
    const action = typeof data?.action === 'string' ? data.action : '';

    if (action === 'setSnapshot') {
        const snapshotKey = String(data?.snapshotKey || '');
        if (!snapshotKey) {
            return null;
        }
        nextWorkerSnapshotEpoch(workerState, snapshotKey);
        clearStagedSnapshotsForKey(workerState, snapshotKey);
        if (typeof data?.serialized === 'string') {
            const parsed = JSON.parse(data.serialized);
            if (isDiffableContainer(parsed)) {
                workerState.snapshots.set(snapshotKey, parsed);
            } else {
                workerState.snapshots.delete(snapshotKey);
            }
        } else if (isDiffableContainer(data?.state)) {
            workerState.snapshots.set(snapshotKey, data.state);
        } else {
            workerState.snapshots.delete(snapshotKey);
        }
        return null;
    }

    if (action === 'commitSnapshot') {
        const stageId = Number(data?.stageId);
        const staged = workerState.staged.get(stageId);
        if (staged) {
            workerState.staged.delete(stageId);
            if (staged.baseEpoch === undefined || getWorkerSnapshotEpoch(workerState, staged.snapshotKey) === staged.baseEpoch) {
                nextWorkerSnapshotEpoch(workerState, staged.snapshotKey);
                workerState.snapshots.set(staged.snapshotKey, staged.state);
            }
        }
        return null;
    }

    if (action === 'discardSnapshot') {
        const stageId = Number(data?.stageId);
        workerState.staged.delete(stageId);
        return null;
    }

    const id = Number(data?.id);
    if (!Number.isInteger(id)) {
        return null;
    }

    const maxOperations = Number(data?.maxOperations);
    const normalizedMaxOperations = Number.isInteger(maxOperations) && maxOperations > 0 ? maxOperations : 2000;
    const attachTests = data?.attachTests !== false;

    if (action === 'diffSerializedSnapshot') {
        try {
            const snapshotKey = String(data?.snapshotKey || '');
            if (!snapshotKey) {
                return { id, ok: false, error: 'Missing snapshotKey' };
            }
            if (typeof data?.previousSerialized === 'string') {
                clearStagedSnapshotsForKey(workerState, snapshotKey);
                const seeded = JSON.parse(data.previousSerialized);
                if (isDiffableContainer(seeded)) {
                    nextWorkerSnapshotEpoch(workerState, snapshotKey);
                    workerState.snapshots.set(snapshotKey, seeded);
                } else {
                    workerState.snapshots.delete(snapshotKey);
                }
            }
            if (!workerState.snapshots.has(snapshotKey)) {
                return { id, ok: false, code: 'missing_snapshot', error: `Missing worker snapshot for ${snapshotKey}` };
            }
            const baseEpoch = getWorkerSnapshotEpoch(workerState, snapshotKey);
            const nextState = JSON.parse(String(data?.nextSerialized ?? 'null'));
            const operations = buildContainerPatchOperations(workerState.snapshots.get(snapshotKey), nextState, {
                maxOperations: normalizedMaxOperations,
                attachTests,
                alreadyNormalized: true,
            });
            workerState.staged.set(id, { snapshotKey, state: nextState, baseEpoch });
            return { id, ok: true, operations };
        } catch (error) {
            return { id, ok: false, error: String(error?.message || error) };
        }
    }

    try {
        const operations = buildContainerPatchOperations(data?.previousState, data?.nextState, {
            maxOperations: normalizedMaxOperations,
            attachTests,
            alreadyNormalized: data?.alreadyNormalized === true,
        });
        return { id, ok: true, operations };
    } catch (error) {
        return { id, ok: false, error: String(error?.message || error) };
    }
}

const defaultWorkerState = createObjectPatchWorkerState();

if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
    self.addEventListener('message', (event) => {
        const reply = handleObjectPatchWorkerMessage(defaultWorkerState, event?.data);
        if (reply) {
            self.postMessage(reply);
        }
    });
}
