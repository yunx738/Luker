// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Option-preserving debounced settings save scheduler.
 *
 * Unlike a plain `debounce()`, coalesced invocations never overwrite earlier
 * deferred options (`directSave`, `loopCounter`, `cardPresetOwner`, or
 * `onSaved` acknowledgement callbacks) when a subsequent no-arg
 * `saveSettingsDebounced()` arrives, and pending saves can be flushed
 * synchronously with `{ asyncDiff: false, keepalive: true }` during page
 * refresh / unload before the document tears down.
 *
 * @param {object} deps
 * @param {(loopCounter: number, options?: object) => any} deps.saveSettings
 * @param {() => boolean} [deps.shouldDeferForStartup]
 * @param {number} [deps.timeoutMs]
 * @param {number} [deps.maxWaitMs]
 * @param {() => number} [deps.now]
 * @param {(fn: () => void, ms: number) => any} [deps.setTimer]
 * @param {(id: any) => void} [deps.clearTimer]
 */
export function createSettingsDebouncedScheduler({
    saveSettings,
    shouldDeferForStartup = () => false,
    timeoutMs = 1000,
    maxWaitMs = 4000,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
}) {
    let timer = null;
    let pending = false;
    let firstPendingAt = null;
    let pendingLoopCounter = 0;
    let pendingDirectSave = false;
    let pendingSyncDiff = false;
    let pendingCardPresetOwner = undefined;
    /** @type {Function[]} */
    let pendingOnSavedCallbacks = [];
    let settlement = null;
    let settle = null;

    function resetPendingState() {
        pending = false;
        firstPendingAt = null;
        pendingLoopCounter = 0;
        pendingDirectSave = false;
        pendingSyncDiff = false;
        pendingCardPresetOwner = undefined;
        pendingOnSavedCallbacks = [];
        settlement = null;
        settle = null;
    }

    function dispatchPending({ unload = false } = {}) {
        const loopCounter = pendingLoopCounter;
        const directSave = pendingDirectSave;
        const syncDiff = pendingSyncDiff;
        const cardPresetOwner = pendingCardPresetOwner;
        const callbacks = pendingOnSavedCallbacks.slice();
        const resolve = settle;
        resetPendingState();

        const mergedOnSaved = callbacks.length === 0
            ? undefined
            : (callbacks.length === 1
                ? callbacks[0]
                : () => {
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
                });

        const mergedOptions = {};
        if (directSave) {
            mergedOptions.directSave = true;
        }
        if (syncDiff || unload) {
            mergedOptions.asyncDiff = false;
        }
        if (unload) {
            mergedOptions.keepalive = true;
        }
        if (cardPresetOwner !== undefined) {
            mergedOptions.cardPresetOwner = cardPresetOwner;
        }
        if (mergedOnSaved) {
            mergedOptions.onSaved = mergedOnSaved;
        }

        const hasMergedOptions = Object.keys(mergedOptions).length > 0;
        try {
            const result = saveSettings(loopCounter, hasMergedOptions ? mergedOptions : undefined);
            if (resolve) {
                Promise.resolve(result).then(resolve, () => resolve(undefined));
            }
            return result;
        } catch (error) {
            resolve?.(undefined);
            throw error;
        }
    }

    function fireFromTimer() {
        timer = null;
        if (!pending) {
            return;
        }
        if (shouldDeferForStartup()) {
            timer = setTimer(fireFromTimer, timeoutMs);
            return;
        }
        dispatchPending({ unload: false });
    }

    function schedule(loopCounter = 0, options = undefined) {
        const currentTime = now();
        if (!pending) {
            firstPendingAt = currentTime;
        }
        const numericLoop = Number.isInteger(loopCounter) && loopCounter > 0 ? loopCounter : 0;
        pendingLoopCounter = pending ? Math.max(pendingLoopCounter, numericLoop) : numericLoop;
        pendingDirectSave = (pending ? pendingDirectSave : false) || options?.directSave === true;
        pendingSyncDiff = (pending ? pendingSyncDiff : false)
            || options?.asyncDiff === false
            || options?.diffMode === 'sync';
        if (options?.cardPresetOwner !== undefined) {
            pendingCardPresetOwner = options.cardPresetOwner;
        }
        if (typeof options?.onSaved === 'function' && !pendingOnSavedCallbacks.includes(options.onSaved)) {
            pendingOnSavedCallbacks.push(options.onSaved);
        }
        pending = true;

        let delay = timeoutMs;
        if (Number.isFinite(maxWaitMs) && maxWaitMs > 0 && firstPendingAt !== null) {
            const remaining = maxWaitMs - (currentTime - firstPendingAt);
            if (remaining < timeoutMs && !shouldDeferForStartup()) {
                delay = Math.max(0, remaining);
            }
        }

        if (timer !== null) {
            clearTimer(timer);
        }
        timer = setTimer(fireFromTimer, delay);
    }

    schedule.flush = function flush({ unload = false } = {}) {
        if (!pending) {
            return null;
        }
        if (timer !== null) {
            clearTimer(timer);
            timer = null;
        }
        return dispatchPending({ unload });
    };

    schedule.cancel = function cancel() {
        if (timer !== null) {
            clearTimer(timer);
            timer = null;
        }
        settle?.(undefined);
        resetPendingState();
    };

    schedule.whenSettled = function whenSettled() {
        if (!pending) {
            return Promise.resolve(undefined);
        }
        settlement ??= new Promise(resolve => {
            settle = resolve;
        });
        return settlement;
    };

    schedule.isPending = function isPending() {
        return pending;
    };

    schedule.pending = schedule.isPending;
    return schedule;
}

/**
 * Pure coordinator for window beforeunload / pagehide protection.
 * Unifies activity-guard leases, active generations, unsaved message edits,
 * unsent textarea input, pending chat saves, and pending/in-flight settings saves.
 */
export function createBeforeUnloadCoordinator({
    hasUnloadGuard,
    isGenerationActive,
    hasActiveMessageEdit,
    getSendTextareaValue,
    isChatSaving,
    hasPendingChatSaveTimeout,
    isSettingsSaving = () => false,
    hasPendingSettingsSave = () => false,
    flushPendingSettingsSave = () => {},
    isNonKeepaliveSettingsSaveInFlight = () => false,
    cancelTtsPlay,
    getStreamingProcessor,
    isStreamingRecoverable,
    flushTokenCacheSave,
    flushItemizedPromptsSave,
    saveChatConditional,
}) {
    /**
     * Evaluates whether leaving or reloading the page would lose active work.
     * @param {boolean} [debouncePending=false] Whether a debounced chat save was pending prior to flush
     * @param {boolean} [settingsAtRisk=false] Whether an un-keepalive-able or queued settings save is at risk
     * @returns {boolean}
     */
    function shouldWarnBeforeUnload(debouncePending = false, settingsAtRisk = false) {
        if (hasUnloadGuard()) {
            return true;
        }
        if (isGenerationActive()) {
            return true;
        }
        if (hasActiveMessageEdit()) {
            return true;
        }
        if (String(getSendTextareaValue() ?? '').trim().length > 0) {
            return true;
        }
        if (isChatSaving() || debouncePending || hasPendingChatSaveTimeout()) {
            return true;
        }
        if (settingsAtRisk || hasPendingSettingsSave() || isNonKeepaliveSettingsSaveInFlight()) {
            return true;
        }
        return false;
    }

    function flushUnloadCaches() {
        // Fire-and-forget: flush queues an IDB transaction synchronously,
        // commit happens off-main-thread before the page tears down.
        try { flushTokenCacheSave(); } catch { /* best-effort */ }
        try { flushItemizedPromptsSave(); } catch { /* best-effort */ }

        // If a debounced chat save is pending, capture that before calling
        // saveChatConditional() (which synchronously cancels chatSaveTimeout) and
        // dispatch the fetch immediately with `keepalive: true`.
        const chatDebouncePending = hasPendingChatSaveTimeout();
        if (chatDebouncePending) {
            try { saveChatConditional(); } catch { /* best-effort */ }
        }

        // Synchronously flush any pending 1000ms debounced settings save with
        // `{ asyncDiff: false, keepalive: true }` so small incremental patches
        // dispatch immediately in the unload tick without needing a prompt.
        // If a prior save was already in flight (meaning the flushed save must
        // wait behind `await previous` in JS microtasks) or the dispatched save
        // exceeds keepalive byte limits, flag `settingsAtRisk` so unload warns.
        const settingsWasSaving = isSettingsSaving();
        const settingsDebouncePending = hasPendingSettingsSave();
        if (settingsDebouncePending) {
            try { flushPendingSettingsSave(); } catch { /* best-effort */ }
        }
        const settingsAtRisk = (settingsDebouncePending && settingsWasSaving)
            || isNonKeepaliveSettingsSaveInFlight();

        return { chatDebouncePending, settingsAtRisk };
    }

    /**
     * Handles window beforeunload: flushes synchronous state, preserves recoverable
     * streams, and prompts only when active work or unsaved input would be lost.
     * @param {BeforeUnloadEvent} e
     */
    function handleBeforeUnload(e) {
        cancelTtsPlay();
        const streamingProcessor = getStreamingProcessor();
        const isRecoverableGeneration = Boolean(streamingProcessor) && isStreamingRecoverable(streamingProcessor);
        if (streamingProcessor && !isRecoverableGeneration) {
            console.log('Page reloaded. Aborting streaming...');
            streamingProcessor.onStopStreaming();
        }

        const { chatDebouncePending, settingsAtRisk } = flushUnloadCaches();

        if (!shouldWarnBeforeUnload(chatDebouncePending, settingsAtRisk)) {
            return;
        }

        e?.preventDefault?.();
        if (e) {
            e.returnValue = '';
        }
    }

    /**
     * Handles window pagehide (crucial on mobile WebViews / Safari where
     * `beforeunload` may not fire on reload/navigation): flushes any remaining
     * debounced caches and keepalive saves without attempting dialog prompts.
     */
    function handlePageHide() {
        flushUnloadCaches();
    }

    return {
        shouldWarnBeforeUnload,
        handleBeforeUnload,
        handlePageHide,
    };
}
