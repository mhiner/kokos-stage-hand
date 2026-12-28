/**
 * @file Primary Session recorder for Koko's Stage Hand.
 * Owns the single authoritative-GM 60-second durability heartbeat, `userConnected` presence
 * tracking, coalesced timeline persistence (with retry backoff), `pagehide` unload flush,
 * unified reconnect recovery, and the `"Session <start> (In Progress)"` -> `"Session <start> - <end>"`
 * Compendium archive lifecycle. Optional separate Stage archives are sliced directly from this state.
 */

import {
  HEARTBEAT_INTERVAL_MS,
  HOOKS,
  MODULE_ID,
  SETTINGS,
  SUBTYPES
} from "../constants.mjs";
import {
  collectRunMessages,
  endScene,
  getArchiveCompendiumName,
  getOrCreateArchiveCompendium,
  isArchivingEnabled
} from "./director.mjs";
import {
  applyHeartbeatTick,
  applyUserConnectionChange,
  buildInitialAttendees,
  closeOpenIntervals,
  reopenConnectedAttendees
} from "./presence.mjs";
import {
  buildSessionEndedEvent,
  buildSessionStartedEvent,
  syncTimelineSeq,
  TIMELINE_TYPES
} from "./timeline.mjs";
import {
  enqueueNodeWrite,
  findAllActiveRunNodes,
  isAuthoritativeGM,
  resolveLiveNodePage,
  withUnlockedPack
} from "./utils.mjs";

const SESSION_TIMELINE_COALESCE_MS = 250;
const MAX_FLUSH_RETRIES = 3;

/** Serialized write queue for `SETTINGS.ACTIVE_SESSION`. */
let sessionWriteChain = Promise.resolve();

/** @type {ReturnType<typeof setInterval> | null} */
let sessionHeartbeatTimer = null;

/** @type {string | null} */
let pausedRecoverySessionId = null;

/**
 * Return whether background Session tracking is currently paused awaiting recovery for a stale Session.
 * @returns {boolean}
 */
function isRecoveryPaused() {
  return pausedRecoverySessionId !== null;
}

/** @type {boolean} */
let sessionTransitionInFlight = false;

/** @type {Promise<object | null> | null} */
let activeStartPromise = null;

/** @type {boolean} */
let unloadListenerRegistered = false;

/** Buffered timeline events waiting for the 250ms coalesce window. */
let pendingSessionEvents = [];

/** @type {string | null} */
let pendingSessionId = null;

/** @type {number} */
let pendingSessionRetries = 0;

/** @type {ReturnType<typeof setTimeout> | null} */
let pendingSessionTimer = null;

/**
 * Serialize async mutations against `SETTINGS.ACTIVE_SESSION` so concurrent heartbeats,
 * presence updates, timeline batches, and Stage completions never overwrite each other.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function enqueueSessionWrite(fn) {
  const next = sessionWriteChain.then(fn, fn);
  sessionWriteChain = next.catch(() => {});
  return next;
}

/**
 * Format a session timestamp for Compendium Journal titles.
 * @param {number} epochMs
 * @returns {string}
 */
export function formatSessionTimestamp(epochMs) {
  const num = Number(epochMs);
  if (!Number.isFinite(num) || num <= 0) return "Unknown";
  return new Date(num).toLocaleString();
}

/**
 * Build the in-progress Session JournalEntry title.
 * @param {number} startedAt
 * @returns {string}
 */
export function formatInProgressSessionTitle(startedAt) {
  return `Session ${formatSessionTimestamp(startedAt)} (In Progress)`;
}

/**
 * Build the finalized Session JournalEntry & archive page title.
 * @param {number} startedAt
 * @param {number} endedAt
 * @returns {string}
 */
export function formatFinalSessionTitle(startedAt, endedAt) {
  return `Session ${formatSessionTimestamp(startedAt)} - ${formatSessionTimestamp(endedAt)}`;
}

/**
 * Read whether separate per-Stage archives should also be created in addition to the Session archive.
 * @returns {boolean}
 */
export function isSeparateStageArchivesEnabled() {
  try {
    return Boolean(game.settings?.get?.(MODULE_ID, SETTINGS.CREATE_SEPARATE_STAGE_ARCHIVES));
  } catch {
    return false;
  }
}

/**
 * Read whether Sessions auto-start once GM + at least one non-GM player are connected.
 * @returns {boolean}
 */
export function isAutoStartSessionEnabled() {
  try {
    return Boolean(game.settings?.get?.(MODULE_ID, SETTINGS.AUTO_START_SESSION_ON_PLAYER));
  } catch {
    return false;
  }
}

/**
 * Return the current active session state from the hidden world setting (or `null` if idle).
 * @returns {object | null}
 */
export function getActiveSession() {
  try {
    const raw = game.settings?.get?.(MODULE_ID, SETTINGS.ACTIVE_SESSION);
    if (!raw || typeof raw !== "object" || !raw.sessionId) return null;
    return raw;
  } catch {
    return null;
  }
}

/**
 * Persist the active session state into the hidden world setting (GM only).
 * @param {object | null} state
 */
async function persistActiveSession(state) {
  if (!game.user?.isGM) return;
  await game.settings.set(MODULE_ID, SETTINGS.ACTIVE_SESSION, state);
}

/**
 * Merge two timeline arrays deduplicating by event `id` and preserving chronological order.
 * Pass `cloneBase: false` when `baseEvents` is already an isolated clone to avoid redundant cloning.
 * @param {Array<object>} baseEvents
 * @param {Array<object>} incomingEvents
 * @param {{ cloneBase?: boolean }} [options]
 * @returns {Array<object>}
 */
function mergeTimelineEvents(baseEvents, incomingEvents, { cloneBase = true } = {}) {
  const seenIds = new Set();
  const combined = [];
  for (const ev of baseEvents ?? []) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.id && seenIds.has(ev.id)) continue;
    if (ev.id) seenIds.add(ev.id);
    combined.push(cloneBase ? foundry.utils.deepClone(ev) : ev);
  }
  for (const ev of incomingEvents ?? []) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.id && seenIds.has(ev.id)) continue;
    if (ev.id) seenIds.add(ev.id);
    combined.push(foundry.utils.deepClone(ev));
  }
  combined.sort((a, b) => {
    const tsDiff = (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0);
    if (tsDiff !== 0) return tsDiff;
    return (Number(a.seq) || 0) - (Number(b.seq) || 0);
  });
  return combined;
}

/**
 * Flush any buffered session timeline events into `SETTINGS.ACTIVE_SESSION` with retry backoff
 * on transient persistence errors. Also advances `lastHeartbeatAt` so recovery never truncates
 * already-persisted timeline events.
 */
export async function flushSessionTimelineWrites() {
  if (pendingSessionTimer !== null) {
    clearTimeout(pendingSessionTimer);
    pendingSessionTimer = null;
  }
  const batch = pendingSessionEvents.splice(0);
  const expectedSessionId = pendingSessionId;
  const retries = pendingSessionRetries;
  pendingSessionId = null;
  pendingSessionRetries = 0;

  if (batch.length > 0) {
    await enqueueSessionWrite(async () => {
      if (!game.user?.isGM || isRecoveryPaused()) return;
      const current = getActiveSession();
      if (!current || (expectedSessionId && current.sessionId !== expectedSessionId)) return;
      syncTimelineSeq(current.timeline);
      const next = foundry.utils.deepClone(current);
      next.timeline = mergeTimelineEvents(next.timeline, batch, { cloneBase: false });
      let maxBatchTs = Number(next.lastHeartbeatAt) || 0;
      for (const ev of batch) {
        const ts = Number(ev?.timestamp) || 0;
        if (ts > maxBatchTs) maxBatchTs = ts;
      }
      if (maxBatchTs > (Number(next.lastHeartbeatAt) || 0)) {
        next.lastHeartbeatAt = maxBatchTs;
      }
      try {
        await persistActiveSession(next);
      } catch (err) {
        console.warn(`${MODULE_ID} | Failed to persist session timeline batch:`, err);
        const nextRetries = retries + 1;
        if (retries < MAX_FLUSH_RETRIES && getActiveSession()?.sessionId === current.sessionId) {
          if (pendingSessionId && pendingSessionId !== current.sessionId) {
            pendingSessionEvents = [];
          }
          pendingSessionId = current.sessionId;
          pendingSessionEvents.unshift(...batch);
          pendingSessionRetries = Math.max(pendingSessionRetries, nextRetries);
          if (pendingSessionTimer === null) {
            pendingSessionTimer = setTimeout(() => {
              flushSessionTimelineWrites().catch((retryErr) => {
                console.warn(`${MODULE_ID} | Retry session timeline flush failed:`, retryErr);
              });
            }, SESSION_TIMELINE_COALESCE_MS * (nextRetries + 1));
          }
        }
      }
    });
  }

  await sessionWriteChain.catch(() => {});
}

/**
 * Primary timeline sink wired from `timeline.mjs` and `director.mjs`: records timeline events
 * into the active Session with a 250ms coalesce window (or immediate flush when requested).
 * Broadcast hooks require `isAuthoritativeGM()`; user-initiated interactive GM actions pass
 * `{ interactive: true }` so any GM in a multi-GM world can operate Stage/Handout controls.
 * @param {Array<object> | object} events
 * @param {{ immediate?: boolean, interactive?: boolean }} [options]
 * @returns {Promise<boolean>} Whether the events were accepted by an active session.
 */
export async function recordSessionTimelineEvents(events, { immediate = false, interactive = false } = {}) {
  const authorized = interactive ? Boolean(game.user?.isGM) : isAuthoritativeGM();
  if (!authorized || isRecoveryPaused()) return false;
  const current = getActiveSession();
  if (!current) return false;

  syncTimelineSeq(current.timeline);

  const list = Array.isArray(events) ? events.filter(Boolean) : [events].filter(Boolean);
  if (list.length === 0) return false;

  if (pendingSessionId && pendingSessionId !== current.sessionId) {
    if (pendingSessionTimer !== null) {
      clearTimeout(pendingSessionTimer);
      pendingSessionTimer = null;
    }
    pendingSessionEvents = [];
    pendingSessionRetries = 0;
  }
  pendingSessionId = current.sessionId;
  pendingSessionEvents.push(...list);

  if (immediate) {
    await flushSessionTimelineWrites();
    return true;
  }

  if (pendingSessionTimer === null) {
    pendingSessionTimer = setTimeout(() => {
      flushSessionTimelineWrites().catch((err) => {
        console.warn(`${MODULE_ID} | Scheduled session timeline flush failed:`, err);
      });
    }, SESSION_TIMELINE_COALESCE_MS);
  }
  return true;
}

/**
 * Flush pending session timeline writes and return a cloned snapshot of `{ attendees, timeline }`
 * so `director.endScene()` can slice separate Stage archives purely from the primary Session.
 * @returns {Promise<{ attendees: Record<string, object>, timeline: Array<object> } | null>}
 */
export async function flushAndSnapshotSession() {
  await flushSessionTimelineWrites();
  const current = getActiveSession();
  if (!current) return null;
  syncTimelineSeq(current.timeline);
  return {
    attendees: foundry.utils.deepClone(current.attendees ?? {}),
    timeline: foundry.utils.deepClone(current.timeline ?? [])
  };
}

/**
 * Start the single 60-second durability heartbeat for the active session.
 */
export function startSessionHeartbeat() {
  if (!isAuthoritativeGM() || isRecoveryPaused()) return;
  if (sessionHeartbeatTimer !== null) return;
  if (!getActiveSession()) return;

  sessionHeartbeatTimer = setInterval(() => {
    runSessionHeartbeatTick().catch((err) => {
      console.warn(`${MODULE_ID} | Session heartbeat tick failed:`, err);
    });
  }, HEARTBEAT_INTERVAL_MS);
}

/**
 * Stop the active session heartbeat timer.
 */
export function stopSessionHeartbeat() {
  if (sessionHeartbeatTimer !== null) {
    clearInterval(sessionHeartbeatTimer);
    sessionHeartbeatTimer = null;
  }
}

/**
 * Return whether the session heartbeat timer is currently running.
 * @returns {boolean}
 */
export function isSessionHeartbeatRunning() {
  return sessionHeartbeatTimer !== null;
}

/**
 * Reconcile authoritative-GM ownership of the single session heartbeat (multi-GM worlds)
 * and keep the local timeline sequence counter synchronized with persisted session events.
 */
export function reconcileSessionHeartbeat() {
  const current = getActiveSession();
  if (pausedRecoverySessionId !== null && current?.sessionId !== pausedRecoverySessionId) {
    pausedRecoverySessionId = null;
  }
  if (current) {
    syncTimelineSeq(current.timeline);
  }
  if (!isAuthoritativeGM() || isRecoveryPaused() || !current) {
    stopSessionHeartbeat();
    return;
  }
  startSessionHeartbeat();
}

/**
 * Execute a single 60-second session heartbeat tick updating `lastHeartbeatAt` and `attendees`.
 */
export async function runSessionHeartbeatTick() {
  if (!isAuthoritativeGM() || isRecoveryPaused()) {
    stopSessionHeartbeat();
    return;
  }

  await enqueueSessionWrite(async () => {
    if (!isAuthoritativeGM() || isRecoveryPaused()) return;
    const current = getActiveSession();
    if (!current) {
      stopSessionHeartbeat();
      return;
    }
    const activeUsers = Array.from(game.users ?? []).filter((u) => u.active);
    const ticked = applyHeartbeatTick(current, activeUsers, Date.now());
    await persistActiveSession(ticked);
  });
}

/**
 * Create the "(In Progress)" JournalEntry inside the archive Compendium for a newly started session.
 * @param {number} startedAt
 * @returns {Promise<{ packCollection: string, journalId: string } | null>}
 */
async function createInProgressSessionJournal(startedAt) {
  const pack = await getOrCreateArchiveCompendium();
  if (!pack) return null;

  const title = formatInProgressSessionTitle(startedAt);
  const created = await withUnlockedPack(pack, async () =>
    await JournalEntry.create(
      { name: title },
      { pack: pack.collection }
    )
  );

  if (!created) return null;
  return {
    packCollection: pack.collection,
    journalId: created.id
  };
}

/**
 * Start a new Session on a GM client (any GM may click Start Session interactively;
 * concurrent callers share the in-flight start promise so opening Stage events are never dropped).
 * @param {{ startedAt?: number, startMessageId?: string | null }} [options]
 * @returns {Promise<object | null>}
 */
export async function startSession({ startedAt = null, startMessageId = undefined } = {}) {
  if (!game.user?.isGM) return null;
  if (!isArchivingEnabled()) return null;
  if (activeStartPromise) return await activeStartPromise;
  if (sessionTransitionInFlight) return getActiveSession();

  const existing = getActiveSession();
  if (existing) {
    syncTimelineSeq(existing.timeline);
    return existing;
  }

  sessionTransitionInFlight = true;
  const runStart = (async () => {
    try {
      const now = Number.isFinite(Number(startedAt)) && Number(startedAt) > 0 ? Number(startedAt) : Date.now();
      const preMessages = Array.from(game.messages?.contents ?? game.messages ?? []);
      const resolvedStartMsgId = startMessageId !== undefined
        ? startMessageId
        : (preMessages.length > 0 ? preMessages[preMessages.length - 1].id : null);

      const journalInfo = await createInProgressSessionJournal(now);

      const sessionState = {
        sessionId: typeof foundry !== "undefined" && foundry?.utils?.randomID
          ? foundry.utils.randomID()
          : `sess-${now}`,
        startedAt: now,
        lastHeartbeatAt: now,
        startMessageId: resolvedStartMsgId,
        journalId: journalInfo?.journalId ?? null,
        packCollection: journalInfo?.packCollection ?? null,
        attendees: buildInitialAttendees(now),
        timeline: [buildSessionStartedEvent(now)],
        participatingStages: [],
        linkedArchives: []
      };

      pausedRecoverySessionId = null;
      await enqueueSessionWrite(async () => {
        await persistActiveSession(sessionState);
      });

      reconcileSessionHeartbeat();
      Hooks.callAll(HOOKS.SESSION_STARTED, sessionState);
      return sessionState;
    } finally {
      activeStartPromise = null;
      sessionTransitionInFlight = false;
    }
  })();

  activeStartPromise = runStart;
  return await runStart;
}

/**
 * Auto-start a Session when `autoStartSessionOnPlayer` is enabled, archiving is enabled,
 * no session is active, and both the authoritative GM and at least one non-GM player are connected.
 * @returns {Promise<object | null>}
 */
export async function maybeAutoStartSession() {
  if (!isAuthoritativeGM() || isRecoveryPaused()) return null;
  if (!isAutoStartSessionEnabled() || !isArchivingEnabled()) return null;
  if (getActiveSession()) return null;

  const hasActivePlayer = Array.from(game.users ?? []).some((u) => u?.active && !u.isGM);
  if (!hasActivePlayer) return null;

  return await startSession();
}

/**
 * Director hook: called at the start of `launchNode()` when archiving is enabled.
 * Ensures an active Session exists before Stage opening timeline events are recorded.
 * @param {{ startedAt?: number, startMessageId?: string | null }} [info]
 */
export async function ensureSessionForStage({ startedAt = null, startMessageId = undefined } = {}) {
  if (!game.user?.isGM) return null;
  if (!isArchivingEnabled()) return null;
  // Explicit GM Stage launch resumes any deferred recovery pause so Stage events are never silently dropped
  if (isRecoveryPaused()) {
    pausedRecoverySessionId = null;
    reconcileSessionHeartbeat();
  }
  const existing = getActiveSession();
  if (existing) {
    syncTimelineSeq(existing.timeline);
    return existing;
  }
  return await startSession({ startedAt, startMessageId });
}

/**
 * Director hook: called after a Stage finishes teardown.
 * Records the Stage in `participatingStages` and, if a separate Stage archive was created,
 * attaches its `@UUID` link onto the Stage's `Node Ended` timeline entry and `linkedArchives`.
 * @param {{
 *   nodePage: JournalEntryPage,
 *   run: object,
 *   endedAt: number,
 *   archivePage: JournalEntryPage | null,
 *   actName?: string
 * }} payload
 */
export async function onStageEnded({
  nodePage,
  run,
  endedAt,
  archivePage = null,
  actName = ""
} = {}) {
  if (!game.user?.isGM) return;
  if (!nodePage || !run) return;

  await enqueueSessionWrite(async () => {
    const current = getActiveSession();
    if (!current) return;

    const next = foundry.utils.deepClone(current);
    next.participatingStages = Array.isArray(next.participatingStages) ? next.participatingStages : [];
    next.linkedArchives = Array.isArray(next.linkedArchives) ? next.linkedArchives : [];
    next.timeline = Array.isArray(next.timeline) ? next.timeline : [];

    next.participatingStages.push({
      stageId: nodePage.id,
      journalId: nodePage.parent?.id ?? null,
      hadSeparateArchive: Boolean(archivePage)
    });

    if (archivePage) {
      const archiveUuid = archivePage.uuid ?? archivePage.id;
      const archiveName = archivePage.name ?? nodePage.name ?? "Stage Archive";
      for (let i = next.timeline.length - 1; i >= 0; i--) {
        const ev = next.timeline[i];
        if (ev?.type === TIMELINE_TYPES.NODE_ENDED && ev?.meta?.nodeId === nodePage.id && !ev.meta.archiveUuid) {
          ev.meta = {
            ...(ev.meta ?? {}),
            archiveUuid,
            archiveName
          };
          break;
        }
      }
      next.linkedArchives.push({
        uuid: archiveUuid,
        name: archiveName,
        stageName: nodePage.name ?? "Stage",
        actName: actName || "",
        startedAt: Number(run.startedAt) || endedAt,
        endedAt: Number(endedAt) || Date.now()
      });
    }

    next.lastHeartbeatAt = Math.max(Number(next.lastHeartbeatAt) || 0, Number(endedAt) || Date.now());
    await persistActiveSession(next);
  });
}

/**
 * Finalize and archive the active Session into `"Session <start> - <end>"`.
 * Prompts for confirmation unless `skipConfirm` is true. If a Stage is still active,
 * ends that Stage first (creating its optional separate Stage archive slice) before archiving the Session.
 * @param {{ skipConfirm?: boolean, endTimestamp?: number | null, startNewAfter?: boolean, recovered?: boolean }} [options]
 * @returns {Promise<{ archivePage: JournalEntryPage | null, sessionJournal: JournalEntry | null } | null>}
 */
export async function endSession({
  skipConfirm = false,
  endTimestamp = null,
  startNewAfter = false,
  recovered = false
} = {}) {
  if (!game.user?.isGM) return null;
  if (sessionTransitionInFlight) return null;

  const initialSession = getActiveSession();
  if (!initialSession) return null;

  sessionTransitionInFlight = true;
  let shouldStartNew = false;

  try {
    const activeStages = findAllActiveRunNodes();
    const previewEnd = Number(endTimestamp) || Date.now();
    const previewMessages = skipConfirm ? [] : collectRunMessages(initialSession, { endTimestamp: previewEnd });

    if (!skipConfirm) {
      const activeStageLine = activeStages.length > 0
        ? `<li><strong>Active Stage:</strong> ${foundry.utils.escapeHTML(activeStages.map((n) => n.name).join(", "))} (will be ended first)</li>`
        : "";
      const stageCount = (initialSession.participatingStages?.length ?? 0) + activeStages.length;

      const confirmed = await foundry.applications.api.DialogV2.confirm({
        window: { title: game.i18n.localize("KOKOS_STAGE_HAND.Dialogs.EndSessionTitle") },
        content: `
          <p>Finalize and archive the current session (started <strong>${foundry.utils.escapeHTML(formatSessionTimestamp(initialSession.startedAt))}</strong>)?</p>
          <ul>
            <li><strong>Compendium:</strong> <em>${foundry.utils.escapeHTML(getArchiveCompendiumName())}</em></li>
            <li><strong>Stages Recorded:</strong> ${stageCount}</li>
            <li><strong>Messages to Archive:</strong> ${previewMessages.length}</li>
            ${activeStageLine}
          </ul>
        `,
        rejectClose: false,
        modal: true
      });
      if (confirmed !== true) return null;
    }

    // Re-validate live session after awaiting confirmation so a stale dialog cannot tear down a newer session's Stage
    const liveSession = getActiveSession();
    if (!liveSession || liveSession.sessionId !== initialSession.sessionId) return null;

    // Explicit GM endSession unpauses any deferred recovery pause before finalizing
    pausedRecoverySessionId = null;
    stopSessionHeartbeat();
    const endedAt = Number(endTimestamp) || Date.now();

    // End any still-active Stage(s) first; abort Session end if a preEndNode hook canceled Stage teardown
    for (const activeStage of findAllActiveRunNodes()) {
      const ended = await endScene(activeStage, {
        skipConfirm: true,
        endTimestamp: recovered ? endedAt : null
      });
      const stillLive = resolveLiveNodePage(activeStage.parent?.id, activeStage.id);
      if (!ended && stillLive?.system?.activeRun) {
        return null;
      }
    }

    await flushSessionTimelineWrites();

    const finalSession = getActiveSession();
    if (!finalSession || finalSession.sessionId !== initialSession.sessionId) return null;
    syncTimelineSeq(finalSession.timeline);

    const closedAttendees = closeOpenIntervals(finalSession.attendees, endedAt);
    const messages = collectRunMessages(finalSession, { endTimestamp: endedAt });
    const messageSnapshots = messages.map((m) =>
      typeof m.toObject === "function" ? m.toObject() : foundry.utils.deepClone(m)
    );

    let finalTimeline = Array.isArray(finalSession.timeline)
      ? foundry.utils.deepClone(finalSession.timeline)
      : [];
    if (recovered) {
      finalTimeline = finalTimeline.filter((ev) => (Number(ev?.timestamp) || 0) <= endedAt);
    }
    finalTimeline = mergeTimelineEvents(finalTimeline, [
      buildSessionEndedEvent({
        startedAt: finalSession.startedAt,
        endedAt,
        recovered
      })
    ], { cloneBase: false });

    const finalTitle = formatFinalSessionTitle(finalSession.startedAt, endedAt);
    const pack = (finalSession.packCollection
      ? game.packs?.get?.(finalSession.packCollection)
        ?? Array.from(game.packs ?? []).find((p) => p.collection === finalSession.packCollection)
      : null) ?? await getOrCreateArchiveCompendium();

    let sessionJournal = null;
    let archivePage = null;

    if (pack) {
      const packResult = await withUnlockedPack(pack, async () => {
        let targetJournal = null;
        if (finalSession.journalId && typeof pack.getDocument === "function") {
          targetJournal = await pack.getDocument(finalSession.journalId).catch(() => null);
        }

        if (targetJournal) {
          await targetJournal.update({ name: finalTitle });
        } else {
          targetJournal = await JournalEntry.create(
            { name: finalTitle },
            { pack: pack.collection }
          );
        }

        const archiveData = {
          name: finalTitle,
          type: SUBTYPES.SCENE_ARCHIVE,
          system: {
            sourceNodeId: "",
            parentNodeId: null,
            runId: finalSession.sessionId,
            startedAt: finalSession.startedAt,
            endedAt,
            attendees: closedAttendees,
            messages: messageSnapshots,
            timeline: finalTimeline,
            archiveKind: "session",
            linkedArchives: Array.isArray(finalSession.linkedArchives)
              ? foundry.utils.deepClone(finalSession.linkedArchives)
              : []
          }
        };

        const [createdPage] = await targetJournal.createEmbeddedDocuments("JournalEntryPage", [archiveData]);
        return { sessionJournal: targetJournal, archivePage: createdPage ?? null };
      });

      sessionJournal = packResult?.sessionJournal ?? null;
      archivePage = packResult?.archivePage ?? null;
    }

    // Link the Session archive page back onto any participating Stage that did not get its own separate archive
    // Wrapped in try/catch per Stage so a link error never blocks clearing activeSession or duplicates archives.
    if (archivePage) {
      const archiveRef = archivePage.uuid ?? archivePage.id;
      const linkedStages = new Set();
      for (const entry of finalSession.participatingStages ?? []) {
        if (!entry?.stageId || !entry?.journalId || entry.hadSeparateArchive) continue;
        const key = `${entry.journalId}:${entry.stageId}`;
        if (linkedStages.has(key)) continue;
        linkedStages.add(key);

        await enqueueNodeWrite(entry.stageId, async () => {
          try {
            const stagePage = resolveLiveNodePage(entry.journalId, entry.stageId);
            if (!stagePage) return;
            const existingRefs = Array.isArray(stagePage.system?.archivePageIds)
              ? [...stagePage.system.archivePageIds]
              : [];
            if (!existingRefs.includes(archiveRef)) {
              existingRefs.push(archiveRef);
              await stagePage.update({ "system.archivePageIds": existingRefs });
            }
          } catch (linkErr) {
            console.warn(`${MODULE_ID} | Failed to back-link Session archive onto stage "${entry.stageId}":`, linkErr);
          }
        });
      }
    }

    // Clear active session state
    pausedRecoverySessionId = null;
    await enqueueSessionWrite(async () => {
      await persistActiveSession(null);
    });

    Hooks.callAll(HOOKS.SESSION_ENDED, {
      session: finalSession,
      sessionJournal,
      archivePage
    });

    shouldStartNew = Boolean(startNewAfter);
    return { archivePage, sessionJournal };
  } finally {
    sessionTransitionInFlight = false;
    if (shouldStartNew) {
      startSession().catch((err) => {
        console.warn(`${MODULE_ID} | Failed to start follow-up session:`, err);
      });
    } else if (getActiveSession()) {
      reconcileSessionHeartbeat();
    }
  }
}

/**
 * Single authoritative-GM handler for `Hooks.on("userConnected", ...)`.
 * Reconciles multi-GM session heartbeat ownership, updates `activeSession.attendees`,
 * and triggers auto-start when a non-GM player connects.
 * @param {User} user
 * @param {boolean} connected
 */
export async function handleSessionUserConnected(user, connected) {
  if (user?.isGM) {
    reconcileSessionHeartbeat();
  }
  if (!isAuthoritativeGM() || isRecoveryPaused()) return;

  if (user?.id && getActiveSession()) {
    const now = Date.now();
    await enqueueSessionWrite(async () => {
      if (!isAuthoritativeGM() || isRecoveryPaused()) return;
      const current = getActiveSession();
      if (!current) return;
      const next = {
        ...current,
        attendees: applyUserConnectionChange(current.attendees, user, Boolean(connected), now),
        lastHeartbeatAt: Math.max(Number(current.lastHeartbeatAt) || 0, now)
      };
      await persistActiveSession(next);
    });
  }

  if (connected && !user?.isGM) {
    await maybeAutoStartSession();
  }
}

/**
 * Register the single best-effort `pagehide` unload listener on the GM client.
 */
export function registerSessionUnloadFlush() {
  if (unloadListenerRegistered) return;
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;

  unloadListenerRegistered = true;
  window.addEventListener("pagehide", () => {
    handleSessionUnload();
  });
}

/**
 * Best-effort `pagehide` handler stopping the session heartbeat and flushing `lastHeartbeatAt`
 * plus any matching buffered timeline events.
 */
export function handleSessionUnload() {
  stopSessionHeartbeat();
  if (pendingSessionTimer !== null) {
    clearTimeout(pendingSessionTimer);
    pendingSessionTimer = null;
  }
  const buffered = pendingSessionEvents.splice(0);
  const bufferedSessionId = pendingSessionId;
  pendingSessionId = null;
  pendingSessionRetries = 0;

  if (!isAuthoritativeGM() || isRecoveryPaused()) return;
  const current = getActiveSession();
  if (!current) return;

  try {
    const now = Date.now();
    const next = foundry.utils.deepClone(current);
    next.lastHeartbeatAt = Math.max(Number(next.lastHeartbeatAt) || 0, now);
    if (buffered.length > 0 && (!bufferedSessionId || bufferedSessionId === current.sessionId)) {
      next.timeline = mergeTimelineEvents(next.timeline, buffered, { cloneBase: false });
    }
    Promise.resolve(persistActiveSession(next)).catch(() => {});
  } catch {
    // Best-effort unload flush only
  }
}

/**
 * Compute the highest persisted activity timestamp for a stale Session so crash recovery
 * never truncates events, attendance updates, or Stage launches persisted after the last heartbeat.
 * @param {object} stale
 * @param {Array<JournalEntryPage>} activeStages
 * @returns {number}
 */
function computeRecoveryCapMs(stale, activeStages) {
  let cap = Math.max(Number(stale?.lastHeartbeatAt) || 0, Number(stale?.startedAt) || 0);
  for (const ev of stale?.timeline ?? []) {
    const ts = Number(ev?.timestamp) || 0;
    if (ts > cap) cap = ts;
  }
  for (const att of Object.values(stale?.attendees ?? {})) {
    const ls = Number(att?.lastSeenAt) || 0;
    if (ls > cap) cap = ls;
  }
  for (const stage of activeStages ?? []) {
    const st = Number(stage?.system?.activeRun?.startedAt) || 0;
    if (st > cap) cap = st;
  }
  return cap > 0 ? cap : Date.now();
}

/**
 * Unified reconnect recovery run on authoritative GM `ready`.
 * - If an active Session exists: caps open attendance at the latest persisted activity timestamp
 *   and prompts to Continue Session, End Previous & Start New, or End Previous.
 * - If no Session exists but an orphaned Stage `activeRun` remains (e.g., archiving was OFF):
 *   prompts once to Resume or End the unfinished Stage so it never gets stuck.
 * @returns {Promise<{ action: "none" | "resumed" | "finalized" | "finalizedAndStarted" | "deferred" }>}
 */
export async function recoverActiveSession() {
  if (!isAuthoritativeGM()) return { action: "none" };

  const stale = getActiveSession();
  if (!stale) {
    const orphanStages = findAllActiveRunNodes();
    if (orphanStages.length === 0) return { action: "none" };

    let finalizedAny = false;
    let resumedAny = false;
    for (const nodePage of orphanStages) {
      const run = nodePage.system?.activeRun;
      if (!run) continue;
      const startedLabel = formatSessionTimestamp(run.startedAt);
      const decision = await foundry.applications.api.DialogV2.confirm({
        window: { title: game.i18n.localize("KOKOS_STAGE_HAND.Dialogs.RecoveryTitle") },
        content: `
          <p><strong>${foundry.utils.escapeHTML(nodePage.name)}</strong> still has an active Stage from a previous connection (started ${foundry.utils.escapeHTML(startedLabel)}).</p>
          <p>Would you like to resume it or end it now?</p>
        `,
        yes: {
          label: game.i18n.localize("KOKOS_STAGE_HAND.Dialogs.Resume"),
          icon: "fa-solid fa-play"
        },
        no: {
          label: game.i18n.localize("KOKOS_STAGE_HAND.Dialogs.Finalize"),
          icon: "fa-solid fa-box-archive"
        },
        rejectClose: false,
        modal: true
      });
      if (decision === false) {
        const hasLaterHeartbeat = Number(run.lastHeartbeatAt) > Number(run.startedAt);
        const ended = await endScene(nodePage, {
          skipConfirm: true,
          endTimestamp: hasLaterHeartbeat ? Number(run.lastHeartbeatAt) : null
        });
        if (ended) finalizedAny = true;
      } else if (decision === true) {
        resumedAny = true;
      }
    }
    if (finalizedAny && !resumedAny) return { action: "finalized" };
    if (resumedAny) return { action: "resumed" };
    return { action: "deferred" };
  }

  syncTimelineSeq(stale.timeline);
  pausedRecoverySessionId = stale.sessionId;
  stopSessionHeartbeat();

  try {
    const activeStages = findAllActiveRunNodes();
    const capMs = computeRecoveryCapMs(stale, activeStages);
    const cappedAttendees = closeOpenIntervals(stale.attendees, capMs);

    await enqueueSessionWrite(async () => {
      const current = getActiveSession();
      if (!current || current.sessionId !== stale.sessionId) return;
      const next = foundry.utils.deepClone(current);
      next.attendees = cappedAttendees;
      next.lastHeartbeatAt = Math.max(Number(next.lastHeartbeatAt) || 0, capMs);
      await persistActiveSession(next);
    });

    const startedLabel = formatSessionTimestamp(stale.startedAt);
    const lastBeatLabel = formatSessionTimestamp(capMs);
    const stageCount = stale.participatingStages?.length ?? 0;
    const activeStageNames = activeStages.map((n) => n.name);
    const activeStageNote = activeStageNames.length > 0
      ? `<li><strong>Unfinished Stage:</strong> ${foundry.utils.escapeHTML(activeStageNames.join(", "))}</li>`
      : "";

    const decision = await foundry.applications.api.DialogV2.wait({
      window: { title: game.i18n.localize("KOKOS_STAGE_HAND.Dialogs.SessionRecoveryTitle") },
      content: `
        <p>An unclosed session from a previous connection is still active.</p>
        <ul>
          <li><strong>Started:</strong> ${foundry.utils.escapeHTML(startedLabel)}</li>
          <li><strong>Last Activity:</strong> ${foundry.utils.escapeHTML(lastBeatLabel)}</li>
          <li><strong>Completed Stages:</strong> ${stageCount}</li>
          ${activeStageNote}
        </ul>
        <p>Open attendance intervals have been capped at the last recorded activity. Would you like to continue this session or end it?</p>
      `,
      buttons: [
        {
          action: "continue",
          label: game.i18n.localize("KOKOS_STAGE_HAND.Dialogs.ContinueSession"),
          icon: "fa-solid fa-play",
          default: true,
          callback: () => "continue"
        },
        {
          action: "endAndStartNew",
          label: game.i18n.localize("KOKOS_STAGE_HAND.Dialogs.EndAndStartNewSession"),
          icon: "fa-solid fa-rotate-right",
          callback: () => "endAndStartNew"
        },
        {
          action: "endOnly",
          label: game.i18n.localize("KOKOS_STAGE_HAND.Dialogs.EndSessionOnly"),
          icon: "fa-solid fa-box-archive",
          callback: () => "endOnly"
        }
      ],
      rejectClose: false,
      modal: true
    });

    if (decision === "continue") {
      await enqueueSessionWrite(async () => {
        const current = getActiveSession();
        if (!current || current.sessionId !== stale.sessionId) return;
        const now = Date.now();
        const activeUsers = Array.from(game.users ?? []).filter((u) => u.active);
        const next = foundry.utils.deepClone(current);
        next.lastHeartbeatAt = now;
        next.attendees = reopenConnectedAttendees(next.attendees, activeUsers, now);
        await persistActiveSession(next);
      });
      pausedRecoverySessionId = null;
      reconcileSessionHeartbeat();
      return { action: "resumed" };
    }

    if (decision === "endAndStartNew" || decision === "endOnly") {
      const current = getActiveSession();
      if (!current || current.sessionId !== stale.sessionId) {
        pausedRecoverySessionId = null;
        reconcileSessionHeartbeat();
        if (current) return { action: "resumed" };
        if (decision === "endAndStartNew") {
          await startSession();
          return { action: "finalizedAndStarted" };
        }
        return { action: "finalized" };
      }
      pausedRecoverySessionId = null;
      const ended = await endSession({
        skipConfirm: true,
        endTimestamp: capMs,
        startNewAfter: false,
        recovered: true
      });
      if (!ended) {
        if (getActiveSession()?.sessionId === stale.sessionId) {
          pausedRecoverySessionId = stale.sessionId;
          stopSessionHeartbeat();
        } else {
          reconcileSessionHeartbeat();
        }
        return { action: "deferred" };
      }
      if (decision === "endAndStartNew") {
        await startSession();
        return { action: "finalizedAndStarted" };
      }
      return { action: "finalized" };
    }

    if (getActiveSession()?.sessionId !== stale.sessionId) {
      pausedRecoverySessionId = null;
      reconcileSessionHeartbeat();
    }
    console.info(`${MODULE_ID} | Deferred recovery decision for active session "${stale.sessionId}".`);
    return { action: "deferred" };
  } catch (err) {
    pausedRecoverySessionId = null;
    reconcileSessionHeartbeat();
    throw err;
  }
}
