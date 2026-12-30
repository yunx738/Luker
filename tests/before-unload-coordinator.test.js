// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
    createBeforeUnloadCoordinator,
    createSettingsDebouncedScheduler,
} from '../public/scripts/lib/before-unload-coordinator.js';
import { buildObjectPatchOperations } from '../public/scripts/lib/object-patch-worker.js';
import {
    createSettingsSaveCoordinator,
    createSettingsSnapshotStore,
} from '../public/scripts/lib/settings-save-coordinator.js';
import { applyCommittedSnapshotOperations } from '../public/scripts/util/fast-json-patch.js';
import { readResourceText, resetResourceReads } from '../public/scripts/resource-read.js';

describe('createSettingsDebouncedScheduler option coalescing and startup deferral', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    test('whenSettled follows a coalesced save through startup without waiting for the next batch', async () => {
        const first = Promise.withResolvers();
        let starting = true;
        const saveSettings = jest.fn(() => first.promise);
        const schedule = createSettingsDebouncedScheduler({ saveSettings, shouldDeferForStartup: () => starting });
        await expect(schedule.whenSettled()).resolves.toBeUndefined();

        schedule();
        const waiter = schedule.whenSettled();
        schedule(1, { directSave: true });
        const coalesced = schedule.whenSettled();
        jest.advanceTimersByTime(1000);
        expect(saveSettings).not.toHaveBeenCalled();
        starting = false;
        jest.advanceTimersByTime(1000);
        expect(saveSettings).toHaveBeenCalledWith(1, { directSave: true });

        schedule();
        const cancelled = schedule.whenSettled();
        schedule.cancel();
        await expect(cancelled).resolves.toBeUndefined();
        const outcome = { ok: true, status: 'saved' };
        first.resolve(outcome);
        await expect(waiter).resolves.toBe(outcome);
        await expect(coalesced).resolves.toBe(outcome);
    });

    test('whenSettled resolves on unload flush and releases callers on thrown or rejected saves', async () => {
        const outcome = { ok: false, status: 'failed' };
        const saveSettings = jest.fn()
            .mockResolvedValueOnce(outcome)
            .mockRejectedValueOnce(new Error('rejected'))
            .mockImplementationOnce(() => { throw new Error('thrown'); });
        const schedule = createSettingsDebouncedScheduler({ saveSettings });
        schedule();
        const flushed = schedule.whenSettled();
        await expect(schedule.flush({ unload: true })).resolves.toBe(outcome);
        await expect(flushed).resolves.toBe(outcome);
        expect(saveSettings).toHaveBeenCalledWith(0, { keepalive: true, asyncDiff: false });

        schedule();
        const rejected = schedule.whenSettled();
        await expect(schedule.flush()).rejects.toThrow('rejected');
        await expect(rejected).resolves.toBeUndefined();
        schedule();
        const thrown = schedule.whenSettled();
        expect(() => schedule.flush()).toThrow('thrown');
        await expect(thrown).resolves.toBeUndefined();
    });

    test('preserves directSave, loopCounter, cardPresetOwner, and multiple onSaved callbacks when plain debounced calls coalesce', () => {
        const calls = [];
        const saveSettings = jest.fn((loopCounter, options) => {
            calls.push({ loopCounter, options });
            options?.onSaved?.();
            return { ok: true, status: 'saved' };
        });

        const debounced = createSettingsDebouncedScheduler({
            saveSettings,
            timeoutMs: 1000,
        });

        const ack1 = jest.fn();
        const ack2 = jest.fn();

        // Deferred save schedules with loopCounter=2, directSave=true, cardPresetOwner, and ack1.
        debounced(2, { directSave: true, cardPresetOwner: 'heroine.png', onSaved: ack1 });
        expect(debounced.isPending()).toBe(true);

        // 300ms later, an ordinary UI handler calls saveSettingsDebounced() with no args.
        jest.advanceTimersByTime(300);
        debounced();

        // 200ms later, another caller schedules with ack2 and asyncDiff: false.
        jest.advanceTimersByTime(200);
        debounced(1, { asyncDiff: false, onSaved: ack2 });
        // Duplicate callback reference should be deduplicated.
        debounced(0, { onSaved: ack1 });

        expect(saveSettings).not.toHaveBeenCalled();

        jest.advanceTimersByTime(1000);
        expect(debounced.isPending()).toBe(false);
        expect(saveSettings).toHaveBeenCalledTimes(1);
        expect(calls[0]).toMatchObject({
            loopCounter: 2,
            options: {
                directSave: true,
                asyncDiff: false,
                cardPresetOwner: 'heroine.png',
            },
        });
        expect(ack1).toHaveBeenCalledTimes(1);
        expect(ack2).toHaveBeenCalledTimes(1);
    });

    test('retains coalesced options across startup deferral windows and flushes immediately on unload despite startup deferral', () => {
        let deferForStartup = true;
        const calls = [];
        const saveSettings = jest.fn((loopCounter, options) => {
            calls.push({ loopCounter, options });
            return { ok: true, status: 'saved' };
        });

        const debounced = createSettingsDebouncedScheduler({
            saveSettings,
            shouldDeferForStartup: () => deferForStartup,
            timeoutMs: 1000,
        });

        const onSaved = jest.fn();
        debounced(1, { directSave: true, onSaved });
        jest.advanceTimersByTime(1000);

        // Still deferred because startup save is in flight.
        expect(saveSettings).not.toHaveBeenCalled();
        expect(debounced.isPending()).toBe(true);

        // Plain debounced call during re-deferral must not erase directSave or onSaved.
        debounced();

        // Unload flush bypasses startup deferral and forces sync diff + keepalive.
        debounced.flush({ unload: true });
        expect(debounced.isPending()).toBe(false);
        expect(saveSettings).toHaveBeenCalledTimes(1);
        expect(calls[0]).toMatchObject({
            loopCounter: 1,
            options: {
                directSave: true,
                asyncDiff: false,
                keepalive: true,
            },
        });

        calls[0].options.onSaved();
        expect(onSaved).toHaveBeenCalledTimes(1);

        // Timer was cleared by flush, so advancing timers after startup completes does not double-fire.
        deferForStartup = false;
        jest.advanceTimersByTime(2000);
        expect(saveSettings).toHaveBeenCalledTimes(1);
    });

    test('cancel() clears pending timer and resets coalesced options cleanly', () => {
        const saveSettings = jest.fn();
        const debounced = createSettingsDebouncedScheduler({ saveSettings, timeoutMs: 500 });

        debounced(2, { directSave: true });
        expect(debounced.isPending()).toBe(true);
        debounced.cancel();
        expect(debounced.isPending()).toBe(false);

        jest.advanceTimersByTime(1000);
        expect(saveSettings).not.toHaveBeenCalled();

        // Next schedule starts clean without stale directSave/loopCounter from cancelled batch.
        debounced();
        jest.advanceTimersByTime(500);
        expect(saveSettings).toHaveBeenCalledWith(0, undefined);
    });

    test('caps continuous debounce resets at maxWaitMs and resets firstPendingAt after dispatch, flush, and cancel', () => {
        const saveSettings = jest.fn();
        const debounced = createSettingsDebouncedScheduler({
            saveSettings,
            timeoutMs: 1000,
            maxWaitMs: 4000,
        });

        // Fire every 800ms: without maxWaitMs, this would starve indefinitely.
        debounced();
        for (let i = 0; i < 4; i++) {
            jest.advanceTimersByTime(800);
            debounced();
        }
        // Elapsed = 3200ms, remaining maxWait = 800ms -> should NOT have fired yet.
        expect(saveSettings).not.toHaveBeenCalled();

        // Advancing 799ms still leaves 1ms before maxWaitMs.
        jest.advanceTimersByTime(799);
        expect(saveSettings).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(saveSettings).toHaveBeenCalledTimes(1);
        expect(debounced.isPending()).toBe(false);

        // After dispatch, a new burst gets a fresh full 4000ms maxWait window.
        debounced();
        jest.advanceTimersByTime(800);
        debounced();
        jest.advanceTimersByTime(800);
        debounced();
        expect(saveSettings).toHaveBeenCalledTimes(1);

        // flush() clears firstPendingAt so the next burst starts clean too.
        debounced.flush();
        expect(saveSettings).toHaveBeenCalledTimes(2);
        debounced();
        jest.advanceTimersByTime(800);
        debounced();
        jest.advanceTimersByTime(800);
        debounced();
        expect(saveSettings).toHaveBeenCalledTimes(2);

        // cancel() clears firstPendingAt cleanly.
        debounced.cancel();
        debounced();
        jest.advanceTimersByTime(999);
        expect(saveSettings).toHaveBeenCalledTimes(2);
        jest.advanceTimersByTime(1);
        expect(saveSettings).toHaveBeenCalledTimes(3);
    });
});

describe('before-unload-coordinator + settings-save-coordinator refresh/unload flush integration', () => {
    let origFetch;

    beforeEach(() => {
        jest.useFakeTimers();
        origFetch = globalThis.fetch;
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        resetResourceReads();
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    function createBaseUnloadDeps(overrides = {}) {
        return {
            hasUnloadGuard: () => false,
            isGenerationActive: () => false,
            hasActiveMessageEdit: () => false,
            getSendTextareaValue: () => '',
            isChatSaving: () => false,
            hasPendingChatSaveTimeout: () => false,
            cancelTtsPlay: jest.fn(),
            getStreamingProcessor: () => null,
            isStreamingRecoverable: () => false,
            flushTokenCacheSave: jest.fn(),
            flushItemizedPromptsSave: jest.fn(),
            saveChatConditional: jest.fn(),
            ...overrides,
        };
    }

    test('flushes pending 1s debounced primitive/userscript setting via synchronous keepalive patch on beforeunload without warning dialog', async () => {
        const store = createSettingsSnapshotStore();
        const live = {
            swipes: true,
            extension_settings: {
                __userscripts: {
                    shujuku: { dbUrl: 'sqlite://old', retries: 1 },
                },
            },
        };
        store.remember(live);

        const requests = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            requests.push({ url, init });
            return { ok: true, status: 200, statusText: 'OK' };
        });

        const saveCoordinator = createSettingsSaveCoordinator({
            buildSettingsPayload: () => live,
            getSettingsSnapshot: () => store.get(),
            rememberSettingsSnapshot: (next, meta = {}) => store.remember(next, meta),
            buildObjectPatchOperations,
            applyCommittedSnapshotOperations,
            shouldUseSettingsPatch: (ops) => ops.length > 0 && ops.length <= 256,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        });

        const saveSettingsDebounced = createSettingsDebouncedScheduler({
            saveSettings: (lc, opts) => saveCoordinator.saveSettings(lc, opts),
            timeoutMs: 1000,
        });

        const unloadCoordinator = createBeforeUnloadCoordinator(createBaseUnloadDeps({
            isSettingsSaving: () => Boolean(saveCoordinator.getInFlightPromise()),
            hasPendingSettingsSave: () => saveSettingsDebounced.isPending(),
            flushPendingSettingsSave: () => saveSettingsDebounced.flush({ unload: true }),
            isNonKeepaliveSettingsSaveInFlight: () => Boolean(
                typeof saveCoordinator.isNonKeepaliveInFlight === 'function'
                    ? saveCoordinator.isNonKeepaliveInFlight()
                    : false,
            ),
        }));

        // First save establishes the updated baseline.
        live.extension_settings.__userscripts.shujuku.retries = 2;
        await saveCoordinator.saveSettings(0, { asyncDiff: false });
        expect(requests).toHaveLength(1);
        requests.length = 0;

        // User edits a userscript setting and hits Refresh 150ms later (well before 1000ms debounce).
        live.extension_settings.__userscripts.shujuku.dbUrl = 'sqlite://new';
        live.swipes = false;
        saveSettingsDebounced();
        jest.advanceTimersByTime(150);
        expect(requests).toHaveLength(0);

        const event = { preventDefault: jest.fn(), returnValue: undefined };
        unloadCoordinator.handleBeforeUnload(event);

        // Fetch was dispatched SYNCHRONOUSLY inside handleBeforeUnload with keepalive: true!
        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe('/api/settings/patch');
        expect(requests[0].init.keepalive).toBe(true);
        expect(saveSettingsDebounced.isPending()).toBe(false);

        // Because the small patch is protected by keepalive, reload is NOT blocked by a popup.
        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(event.returnValue).toBeUndefined();
    });

    test('warns on beforeunload when an oversized non-keepalive settings save is in flight or queued behind an active save, and flushes on pagehide', () => {
        let settingsSaving = true;
        let pendingSettings = true;
        let nonKeepaliveInFlight = false;
        const flushSpy = jest.fn(() => {
            pendingSettings = false;
        });

        const unloadCoordinator = createBeforeUnloadCoordinator(createBaseUnloadDeps({
            isSettingsSaving: () => settingsSaving,
            hasPendingSettingsSave: () => pendingSettings,
            flushPendingSettingsSave: flushSpy,
            isNonKeepaliveSettingsSaveInFlight: () => nonKeepaliveInFlight,
        }));

        // Queued behind an already-in-flight save -> must warn because queued microtask won't survive unload.
        const queuedEvent = { preventDefault: jest.fn(), returnValue: undefined };
        unloadCoordinator.handleBeforeUnload(queuedEvent);
        expect(flushSpy).toHaveBeenCalledTimes(1);
        expect(queuedEvent.preventDefault).toHaveBeenCalledTimes(1);
        expect(queuedEvent.returnValue).toBe('');

        // Oversized (>48 KiB) non-keepalive full save in flight -> must warn.
        settingsSaving = true;
        pendingSettings = false;
        nonKeepaliveInFlight = true;
        const oversizedEvent = { preventDefault: jest.fn(), returnValue: undefined };
        unloadCoordinator.handleBeforeUnload(oversizedEvent);
        expect(oversizedEvent.preventDefault).toHaveBeenCalledTimes(1);
        expect(oversizedEvent.returnValue).toBe('');

        // Mobile WebView pagehide flushes pending debounced settings save cleanly.
        settingsSaving = false;
        nonKeepaliveInFlight = false;
        pendingSettings = true;
        unloadCoordinator.handlePageHide();
        expect(flushSpy).toHaveBeenCalledTimes(2);
        expect(pendingSettings).toBe(false);
    });

    test('invalidateSettingsResourceReads aborts stale in-flight /api/settings/* GETs without touching unrelated resources', async () => {
        if (typeof globalThis.localStorage?.getItem !== 'function') {
            Object.defineProperty(globalThis, 'localStorage', {
                value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
                configurable: true,
                writable: true,
            });
        }
        const { invalidateSettingsResourceReads } = await import('../public/scripts/settings-resource-read.js');
        const gates = new Map();
        globalThis.fetch = jest.fn((url, init) => new Promise((resolve, reject) => {
            gates.set(url, { resolve, reject, signal: init?.signal });
            init?.signal?.addEventListener('abort', () => {
                const err = new DOMException('The operation was aborted.', 'AbortError');
                reject(err);
            }, { once: true });
        }));

        const settingsRead = readResourceText('/api/settings/fields?account=u1', { retryOnInvalidation: false });
        const fieldRead = readResourceText('/api/settings/field?account=u1&path=%2Fswipes', { retryOnInvalidation: false });
        const themeRead = readResourceText('/api/themes/list?account=u1');

        invalidateSettingsResourceReads();

        await expect(settingsRead).rejects.toMatchObject({ name: 'AbortError' });
        await expect(fieldRead).rejects.toMatchObject({ name: 'AbortError' });

        gates.get('/api/themes/list?account=u1').resolve({
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () => '{"names":[]}',
            headers: { get: () => '' },
        });
        await expect(themeRead).resolves.toMatchObject({ text: '{"names":[]}' });
    });
});
