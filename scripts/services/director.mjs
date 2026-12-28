/**
 * @file Core Stage transition coordinator and public interface for Koko's Stage Hand director.
 * Orchestrates atomic Stage launches and confirmed End Stage teardowns (scene activation, combat,
 * handout presentation, pure-slice Stage Compendium archiving, and chained Activate Next handoff),
 * delegating pure outline/inheritance, token geometry, audio control, and archive storage to
 * internal modules under `scripts/services/director/` while preserving the full public interface.
 */

import {
  HOOKS,
  MODULE_ID,
  NODE_TYPES,
  SUBTYPES
} from "../constants.mjs";
import {
  collectRunMessages,
  getArchiveCompendiumName,
  getOrCreateArchiveCompendium,
  getOrCreateArchiveJournal,
  isArchivingEnabled,
  resolveArchivePage
} from "./director/archives.mjs";
import {
  applyAudioPlaybackMode,
  playAudioDocument,
  startNodeAudio,
  stopNodeAudio
} from "./director/audio.mjs";
import {
  buildOutlineTree,
  findFirstPlayableChildScene,
  findParentAct,
  getNextNavigationTarget,
  resolveEffectiveNodeConfig,
  resolveInheritedActDefaults
} from "./director/outline.mjs";
import {
  computeSpawnPoints,
  placeMissingPlayerTokens
} from "./director/tokens.mjs";
import {
  buildInitialAttendees,
  closeOpenIntervals,
  sliceAttendeesToWindow
} from "./presence.mjs";
import {
  buildCombatEndedEvent,
  buildCombatStartedEvent,
  buildNodeActivatedEvent,
  buildNodeEndedEvent,
  buildSceneActivatedEvent,
  buildTurnStartEvent,
  getNextTimelineSeq,
  withSuppressedTimelineHooks
} from "./timeline.mjs";
import {
  enqueueNodeWrite,
  findActiveRunNode,
  openJournalPageInSheet,
  registerJournalShowListener,
  resolveLiveNodePage,
  withUnlockedPack
} from "./utils.mjs";

export {
  applyAudioPlaybackMode,
  buildOutlineTree,
  collectRunMessages,
  computeSpawnPoints,
  findFirstPlayableChildScene,
  findParentAct,
  getArchiveCompendiumName,
  getNextNavigationTarget,
  getOrCreateArchiveCompendium,
  getOrCreateArchiveJournal,
  isArchivingEnabled,
  placeMissingPlayerTokens,
  playAudioDocument,
  resolveArchivePage,
  resolveEffectiveNodeConfig,
  resolveInheritedActDefaults,
  startNodeAudio,
  stopNodeAudio
};

/**
 * Module-level mutex preventing concurrent overlapping `launchNode` / `endScene` transitions
 * (e.g., rapid double-clicks or recovery colliding with manual End Stage).
 * Nested internal transitions (`launchNode -> endScene` or `endScene -> launchNode`) pass `_nested: true`.
 * @type {boolean}
 */
let transitionInFlight = false;

/**
 * Pluggable primary Session recorder callbacks wired by `main.mjs` to `session.mjs` (keeps 0 circular ESM deps).
 * @type {{
 *   ensureSessionForStage: ((info: { startedAt: number, startMessageId: string | null }) => Promise<object | null> | void) | null,
 *   recordStageEvents: ((events: Array<object>, options?: { immediate?: boolean, interactive?: boolean }) => Promise<boolean> | void) | null,
 *   flushAndSnapshotSession: (() => Promise<{ attendees: Record<string, object>, timeline: Array<object> } | null>) | null,
 *   onStageEnded: ((payload: object) => Promise<void> | void) | null,
 *   shouldCreatePerStageArchive: (() => boolean) | null
 * }}
 */
const sessionHooks = {
  ensureSessionForStage: null,
  recordStageEvents: null,
  flushAndSnapshotSession: null,
  onStageEnded: null,
  shouldCreatePerStageArchive: null
};

/**
 * Register primary Session recorder callbacks (wired by `main.mjs`).
 * @param {object} [handlers]
 */
export function registerSessionHooks(handlers = {}) {
  sessionHooks.ensureSessionForStage = typeof handlers.ensureSessionForStage === "function"
    ? handlers.ensureSessionForStage
    : null;
  sessionHooks.recordStageEvents = typeof handlers.recordStageEvents === "function"
    ? handlers.recordStageEvents
    : null;
  sessionHooks.flushAndSnapshotSession = typeof handlers.flushAndSnapshotSession === "function"
    ? handlers.flushAndSnapshotSession
    : null;
  sessionHooks.onStageEnded = typeof handlers.onStageEnded === "function"
    ? handlers.onStageEnded
    : null;
  sessionHooks.shouldCreatePerStageArchive = typeof handlers.shouldCreatePerStageArchive === "function"
    ? handlers.shouldCreatePerStageArchive
    : null;
}

/**
 * Create/activate a `Combat` for `scene`, add all non-hidden tokens on that scene (leaving initiative unrolled),
 * and start Combat.
 * @param {Scene | null | undefined} scene
 * @returns {Promise<Combat | null>}
 */
export async function startSceneCombat(scene) {
  const targetScene = scene ?? game.scenes?.active ?? null;
  let combat = (game.combats ?? []).find((c) => targetScene && c.scene?.id === targetScene.id) ?? null;

  if (!combat) {
    combat = await Combat.create({
      scene: targetScene?.id ?? null,
      active: true
    });
  } else if (!combat.active && typeof combat.activate === "function") {
    await combat.activate();
  }

  if (targetScene) {
    const existingTokenIds = new Set(
      Array.from(combat.combatants ?? [])
        .map((c) => c.tokenId)
        .filter(Boolean)
    );

    const combatantsToAdd = Array.from(targetScene.tokens ?? [])
      .filter((t) => !t.hidden && !existingTokenIds.has(t.id))
      .map((t) => ({
        tokenId: t.id,
        sceneId: targetScene.id,
        actorId: t.actorId ?? null,
        hidden: false
      }));

    if (combatantsToAdd.length > 0) {
      await combat.createEmbeddedDocuments("Combatant", combatantsToAdd);
    }
  }

  if (!combat.started && typeof combat.startCombat === "function") {
    await combat.startCombat();
  }
  return combat;
}

/**
 * Open a handout document locally in read mode for the GM.
 * @param {Document} doc
 */
async function openHandoutLocallyInReadMode(doc) {
  if (!doc) return;
  if (doc.documentName === "JournalEntryPage") {
    await openJournalPageInSheet(doc);
    return;
  }

  if (doc.documentName === "JournalEntry") {
    await doc.sheet?.render({ force: true });
    if (typeof doc.sheet?.bringToFront === "function") {
      doc.sheet.bringToFront();
    }
    return;
  }

  await doc.sheet?.render({ force: true, mode: "view" });
}

/**
 * Open Foundry's native "Show Players" dialog (`Journal.showDialog`) for a handout document
 * (`JournalEntryPage` or `JournalEntry`). If confirmed and shown to players (not dismissed),
 * also opens the same handout in read mode for the GM.
 * @param {Document} doc
 * @returns {Promise<Document | null>}
 */
export async function presentHandout(doc) {
  if (!doc) return null;
  if (!game.user?.isGM) {
    ui.notifications?.warn(game.i18n.localize("KOKOS_STAGE_HAND.Notifications.GMOnly"));
    return null;
  }

  if (doc.documentName === "JournalEntry" || doc.documentName === "JournalEntryPage") {
    const JournalCollection = foundry.documents?.collections?.Journal ?? game.journal?.constructor;
    if (typeof JournalCollection?.showDialog === "function") {
      let wasShown = false;
      const unsubscribe = registerJournalShowListener((targetDoc) => {
        if (targetDoc?.uuid === doc.uuid) wasShown = true;
      });

      let dialogResult = null;
      try {
        dialogResult = await JournalCollection.showDialog(doc);
      } catch {
        // Dialog dismissed/cancelled
        return null;
      } finally {
        unsubscribe();
      }

      if (wasShown || Boolean(dialogResult)) {
        await openHandoutLocallyInReadMode(doc);
        return doc;
      }
      return null;
    }
  }

  await openHandoutLocallyInReadMode(doc);
  return doc;
}

/**
 * Trigger the "Show Players" dialog for handouts linked on `nodePage`.
 * @param {JournalEntryPage} nodePage
 */
export async function openHandouts(nodePage) {
  if (!game.user?.isGM) {
    ui.notifications?.warn(game.i18n.localize("KOKOS_STAGE_HAND.Notifications.GMOnly"));
    return [];
  }
  const uuids = Array.isArray(nodePage?.system?.handoutUuids) ? nodePage.system.handoutUuids : [];
  if (uuids.length === 0) return [];

  const shown = [];
  for (const uuid of uuids) {
    const doc = await fromUuid(uuid).catch(() => null);
    if (!doc) {
      ui.notifications?.warn(`Handout not found: ${uuid}`);
      continue;
    }
    const presented = await presentHandout(doc);
    if (presented) shown.push(presented);
  }
  return shown;
}

/**
 * Launch a `sceneNode` atomically (SPEC §4.1). GM-only.
 * Acts are never directly activatable: launching an Act delegates to its first playable child Stage
 * (or warns and returns `null` if the Act has no child Stages).
 * Enforces one active run at a time, resolving inherited Act defaults for Scene, Spawn Region,
 * and Audio, optionally starting Combat, and storing a lightweight `activeRun` marker.
 * @param {JournalEntryPage} nodePage
 * @param {{ keepSharedAudio?: boolean, _nested?: boolean }} [options]
 * @returns {Promise<object | null>}
 */
export async function launchNode(nodePage, { keepSharedAudio = false, _nested = false } = {}) {
  if (!game.user?.isGM) {
    ui.notifications?.warn(game.i18n.localize("KOKOS_STAGE_HAND.Notifications.GMOnly"));
    return null;
  }
  if (!nodePage || nodePage.type !== SUBTYPES.SCENE_NODE) return null;

  if (!_nested) {
    if (transitionInFlight) return null;
    transitionInFlight = true;
  }

  try {
    // Acts are containers/default providers only: delegate launch to their first playable child Stage
    if (nodePage.system?.nodeType === NODE_TYPES.ACT) {
      const firstChild = findFirstPlayableChildScene(nodePage.parent, nodePage);
      if (!firstChild) {
        ui.notifications?.warn(game.i18n.localize("KOKOS_STAGE_HAND.Notifications.ActHasNoStages"));
        return null;
      }
      return await launchNode(firstChild, { keepSharedAudio, _nested: true });
    }

    // Enforce one active run at a time
    const activeNode = findActiveRunNode();
    if (activeNode) {
      const confirmed = await foundry.applications.api.DialogV2.confirm({
        window: { title: game.i18n.localize("KOKOS_STAGE_HAND.Dialogs.SwitchActiveTitle") },
        content: `<p><strong>${foundry.utils.escapeHTML(activeNode.name)}</strong> is currently active. End and archive it before launching <strong>${foundry.utils.escapeHTML(nodePage.name)}</strong>?</p>`,
        rejectClose: false,
        modal: true
      });
      if (!confirmed) return null;

      const ended = await endScene(activeNode, { skipConfirm: true, _nested: true });
      if (!ended) return null;
    }

    // 1. Cancelable preLaunchNode hook
    if (Hooks.call(HOOKS.PRE_LAUNCH_NODE, nodePage) === false) {
      return null;
    }

    const effective = resolveEffectiveNodeConfig(nodePage);
    const launchStart = Date.now();
    // Capture startMessageId BEFORE async transitions so launch-time chat cards are included in the archive
    const preLaunchMessages = Array.from(game.messages?.contents ?? game.messages ?? []);
    const lastMessageId = preLaunchMessages.length > 0
      ? preLaunchMessages[preLaunchMessages.length - 1].id
      : null;

    // Ensure the primary Session recorder is active before emitting Stage launch timeline events
    if (isArchivingEnabled()) {
      await sessionHooks.ensureSessionForStage?.({
        startedAt: launchStart,
        startMessageId: lastMessageId
      });
    }

    const startSeq = getNextTimelineSeq();
    const openEvent = buildNodeActivatedEvent(nodePage, launchStart);
    const startEventId = openEvent.id ?? null;
    const initialTimeline = [openEvent];
    let targetScene = null;

    await withSuppressedTimelineHooks(async () => {
      // 2. Activate bound (or inherited) Scene
      if (effective.sceneUuid) {
        const resolvedScene = await fromUuid(effective.sceneUuid).catch(() => null);
        if (resolvedScene && resolvedScene.documentName === "Scene") {
          targetScene = resolvedScene;
          if (!targetScene.active && typeof targetScene.activate === "function") {
            await targetScene.activate();
          }
          initialTimeline.push(buildSceneActivatedEvent(targetScene, Date.now()));
        } else {
          ui.notifications?.warn(game.i18n.localize("KOKOS_STAGE_HAND.Notifications.SceneMissing"));
        }
      }

      // 3. Place missing player character tokens (leaving existing ones in place)
      if (targetScene) {
        await placeMissingPlayerTokens(targetScene, {
          spawnRegionUuid: effective.spawnRegionUuid
        });
      }

      // 4. Start bound (or inherited) Playlist / PlaylistSound only if Start at load is enabled
      if (effective.playlistUuid && effective.playlistAutoStart) {
        await startNodeAudio(effective.playlistUuid, {
          keepIfPlaying: keepSharedAudio,
          playbackMode: effective.playlistPlaybackMode
        });
      }

      // 5. Start Combat if autoStartCombat is enabled
      if (effective.autoStartCombat) {
        const combat = await startSceneCombat(targetScene);
        if (combat) {
          const combatNow = Date.now();
          initialTimeline.push(buildCombatStartedEvent(combat, combatNow));
          const firstCombatant = combat.combatant ?? combat.turns?.[combat.turn ?? 0] ?? null;
          if (firstCombatant) {
            initialTimeline.push(buildTurnStartEvent(firstCombatant, combat.round || 1, combatNow));
          }
        }
      }
    });

    // Record Stage opening events directly into the primary Session timeline
    if (isArchivingEnabled()) {
      await sessionHooks.recordStageEvents?.(initialTimeline, { immediate: true, interactive: true });
    }

    // 6. Store lightweight activeRun marker on the Stage (no background heartbeat/timeline writes to page)
    const run = {
      runId: foundry.utils.randomID(),
      startedAt: launchStart,
      lastHeartbeatAt: launchStart,
      startMessageId: lastMessageId,
      startSeq,
      startEventId,
      attendees: {},
      timeline: []
    };

    await enqueueNodeWrite(nodePage.id, async () => {
      await nodePage.update({ "system.activeRun": run });
    });

    // 7. Notify launchNode listeners
    Hooks.callAll(HOOKS.LAUNCH_NODE, nodePage, run);

    return run;
  } finally {
    if (!_nested) transitionInFlight = false;
  }
}

/**
 * End an active `sceneNode` run with forward-order teardown and optional Compendium archiving (SPEC §4.2). GM-only.
 * @param {JournalEntryPage} nodePage
 * @param {object} [options]
 * @param {boolean} [options.skipConfirm=false]
 * @param {number | null} [options.endTimestamp=null]
 * @param {boolean} [options._nested=false]
 * @returns {Promise<{ archivePage: JournalEntryPage | null, nextNode: JournalEntryPage | null, activatedNext: boolean } | null>}
 */
export async function endScene(nodePage, { skipConfirm = false, endTimestamp = null, _nested = false } = {}) {
  if (!game.user?.isGM) {
    ui.notifications?.warn(game.i18n.localize("KOKOS_STAGE_HAND.Notifications.GMOnly"));
    return null;
  }
  if (!nodePage || nodePage.type !== SUBTYPES.SCENE_NODE) return null;

  const run = nodePage.system?.activeRun;
  if (!run) return null;

  const journal = nodePage.parent;
  if (!journal) return null;

  if (!_nested) {
    if (transitionInFlight) return null;
    transitionInFlight = true;
  }

  try {
    const nextNode = getNextNavigationTarget(journal, nodePage);
    const activeCombat = game.combat ?? null;
    const shouldArchive = isArchivingEnabled();
    const shouldWriteStageArchive = shouldArchive
      && (sessionHooks.shouldCreatePerStageArchive ? sessionHooks.shouldCreatePerStageArchive() : true);

    // 1. Non-destructive confirmation dialog (AGENTS.md Data Integrity Rule)
    let activateNext = false;
    if (!skipConfirm) {
      const runMessages = collectRunMessages(run, { endTimestamp });
      const combatLine = activeCombat
        ? `<li><strong>Active Combat:</strong> Round ${activeCombat.round ?? 0} (will be ended)</li>`
        : `<li><strong>Active Combat:</strong> None</li>`;
      const archiveLine = shouldWriteStageArchive
        ? `<li><strong>Messages to Archive:</strong> ${runMessages.length} (to <em>${foundry.utils.escapeHTML(getArchiveCompendiumName())}</em> + active Session)</li>`
        : (shouldArchive
          ? `<li><strong>Session Archive:</strong> ${runMessages.length} message${runMessages.length === 1 ? "" : "s"} will be recorded into the active Session archive</li>`
          : `<li><strong>Scene Archive:</strong> Disabled in module settings</li>`);
      const nextLine = nextNode
        ? `<li><strong>Next Focus:</strong> ${foundry.utils.escapeHTML(nextNode.name)}</li>`
        : `<li><strong>Next Focus:</strong> End of outline</li>`;

      const buttons = [
        {
          action: "yes",
          label: game.i18n.localize("Yes"),
          icon: "fa-solid fa-check",
          default: true,
          callback: () => true
        },
        {
          action: "no",
          label: game.i18n.localize("No"),
          icon: "fa-solid fa-xmark",
          callback: () => false
        }
      ];

      if (nextNode) {
        buttons.push({
          action: "activateNext",
          label: `Activate ${nextNode.name}`,
          icon: "fa-solid fa-forward-step",
          class: "kt-dialog-activate-next",
          callback: () => "activateNext"
        });
      }

      const decision = await foundry.applications.api.DialogV2.wait({
        classes: [MODULE_ID, "kt-end-scene-dialog"],
        window: { title: `${game.i18n.localize("KOKOS_STAGE_HAND.Dialogs.EndStageTitle")}: ${nodePage.name}` },
        content: `
          <p>${shouldArchive ? "Finalize and archive" : "End"} <strong>${foundry.utils.escapeHTML(nodePage.name)}</strong>?</p>
          <ul>
            ${combatLine}
            ${archiveLine}
            ${nextLine}
          </ul>
        `,
        buttons,
        rejectClose: false,
        modal: true
      });
      if (decision === "activateNext") {
        activateNext = true;
      } else if (decision !== true) {
        return null;
      }
    }

    // Re-validate live activeRun and nextNode after awaiting dialog (guards against concurrent end/delete)
    const livePage = resolveLiveNodePage(journal.id, nodePage.id);
    if (!livePage?.system?.activeRun || livePage.system.activeRun.runId !== run.runId) {
      return null;
    }
    const liveNextNode = nextNode ? resolveLiveNodePage(journal.id, nextNode.id) : null;

    // 2. Cancelable preEndNode hook
    if (Hooks.call(HOOKS.PRE_END_NODE, livePage, livePage.system.activeRun) === false) {
      return null;
    }

    // Pre-resolve target archive Compendium before destructive teardown so setup errors never orphan activeRun
    const pack = shouldWriteStageArchive ? await getOrCreateArchiveCompendium() : null;

    // 3. Run teardown and optional pure-slice Stage archive generation from the primary Session
    const isRecovered = endTimestamp !== null && endTimestamp !== undefined;
    let archivePage = null;
    let keepSharedAudio = false;
    let endedAt = Number(endTimestamp) || Date.now();
    let stageRunSnapshot = null;
    let actName = "";

    const latestRun = livePage.system?.activeRun;
    if (!latestRun || latestRun.runId !== run.runId) {
      return null;
    }
    stageRunSnapshot = latestRun;
    endedAt = Number(endTimestamp) || Date.now();

    // Stop bound/inherited audio on End Stage unless seamlessly continuing the exact same auto-started soundtrack
    const effective = resolveEffectiveNodeConfig(livePage);
    actName = effective.parentAct?.name ?? "";
    const nextEffective = activateNext && liveNextNode ? resolveEffectiveNodeConfig(liveNextNode) : null;
    keepSharedAudio = Boolean(
      activateNext
      && liveNextNode
      && effective.playlistUuid
      && nextEffective?.playlistUuid === effective.playlistUuid
      && nextEffective.playlistAutoStart
      && nextEffective.playlistPlaybackMode === effective.playlistPlaybackMode
    );
    if (effective.playlistUuid && !keepSharedAudio) {
      await stopNodeAudio(effective.playlistUuid);
    }

    const closingEvents = [];

    // 4. End active Combat if one exists (delete avoids Foundry's redundant second confirmation dialog)
    if (game.combat) {
      const combatToEnd = game.combat;
      const wasStarted = Boolean(combatToEnd.started) || Number(combatToEnd.round) > 0;
      await withSuppressedTimelineHooks(async () => {
        await combatToEnd.delete();
      });
      if (wasStarted) {
        closingEvents.push(buildCombatEndedEvent(combatToEnd, endedAt));
      }
    }

    // Record final Node Ended event bookending the Stage in the primary Session timeline
    closingEvents.push(
      buildNodeEndedEvent(livePage, {
        startedAt: latestRun.startedAt,
        endedAt,
        recovered: isRecovered
      })
    );

    if (shouldArchive) {
      await sessionHooks.recordStageEvents?.(closingEvents, { immediate: true, interactive: true });
    }

    const archivePageIds = [...(livePage.system.archivePageIds ?? [])];

    if (shouldWriteStageArchive && pack) {
      // 5. Slice Stage messages, attendance, and timeline purely from the primary Session
      const sessionSnapshot = await sessionHooks.flushAndSnapshotSession?.() ?? null;
      const messageSnapshots = collectRunMessages(latestRun, { endTimestamp }).map((m) =>
        typeof m.toObject === "function" ? m.toObject() : foundry.utils.deepClone(m)
      );

      const stageAttendees = sessionSnapshot?.attendees
        ? sliceAttendeesToWindow(sessionSnapshot.attendees, latestRun.startedAt, endedAt)
        : closeOpenIntervals(
            Object.keys(latestRun.attendees ?? {}).length > 0
              ? latestRun.attendees
              : buildInitialAttendees(latestRun.startedAt),
            endedAt
          );

      const startSeq = Number(latestRun.startSeq) || 0;
      const startEventId = latestRun.startEventId ?? null;
      const sessionTimeline = Array.isArray(sessionSnapshot?.timeline) ? sessionSnapshot.timeline : [];
      let stageTimeline;
      if (sessionTimeline.length > 0) {
        const startIdx = startEventId
          ? sessionTimeline.findIndex((ev) => ev?.id === startEventId)
          : -1;
        if (startIdx >= 0) {
          stageTimeline = sessionTimeline
            .slice(startIdx)
            .filter((ev) => !(isRecovered && (Number(ev?.timestamp) || 0) > endedAt));
        } else {
          stageTimeline = sessionTimeline.filter((ev) => {
            const ts = Number(ev?.timestamp) || 0;
            if (isRecovered && ts > endedAt) return false;
            if (startSeq > 0 && ts >= (Number(latestRun.startedAt) || 0)) {
              return ts > (Number(latestRun.startedAt) || 0) || (Number(ev?.seq) || 0) >= startSeq;
            }
            return ts >= (Number(latestRun.startedAt) || 0) && ts <= endedAt;
          });
        }
      } else {
        stageTimeline = foundry.utils.deepClone(closingEvents);
      }

      // 6. Create immutable Stage sceneArchive page inside "<journal.name>-archive" in the configured Compendium
      archivePage = await withUnlockedPack(pack, async () => {
        const archiveJournal = await getOrCreateArchiveJournal(pack, journal);
        const dateStamp = new Date(endedAt).toLocaleString();
        const actPrefix = actName ? `${actName} - ` : "";
        const archiveData = {
          name: `${actPrefix}${livePage.name} — Archive (${dateStamp})`,
          type: SUBTYPES.SCENE_ARCHIVE,
          system: {
            sourceNodeId: livePage.id,
            parentNodeId: livePage.system.parentNodeId ?? null,
            runId: latestRun.runId,
            startedAt: latestRun.startedAt,
            endedAt,
            attendees: stageAttendees,
            messages: messageSnapshots,
            timeline: stageTimeline,
            archiveKind: "stage"
          }
        };

        const [created] = await archiveJournal.createEmbeddedDocuments("JournalEntryPage", [archiveData]);
        return created ?? null;
      });

      if (archivePage) {
        archivePageIds.push(archivePage.uuid ?? archivePage.id);
      }
    }

    // 7. Clear activeRun marker and record updated archivePageIds (serialized through per-node write queue)
    await enqueueNodeWrite(livePage.id, async () => {
      await livePage.update({
        "system.activeRun": null,
        "system.archivePageIds": archivePageIds
      });
    });

    // 7b. Notify primary Session tracker so participatingStages & separate Stage archive links are recorded
    if (stageRunSnapshot) {
      await sessionHooks.onStageEnded?.({
        nodePage: livePage,
        run: stageRunSnapshot,
        endedAt,
        archivePage,
        actName
      });
    }

    // 8. Notify archiveScene listeners when an archive was created, then fire symmetrical endNode
    //    strictly before any chained Activate Next launch so lifecycle order is always deterministic.
    if (archivePage) {
      Hooks.callAll(HOOKS.ARCHIVE_SCENE, livePage, archivePage);
    }

    const willActivateNext = Boolean(activateNext && liveNextNode);
    Hooks.callAll(HOOKS.END_NODE, livePage, {
      archivePage,
      nextNode: liveNextNode,
      activatingNext: willActivateNext
    });

    // 9. Optionally activate the next focus node if the GM clicked "Activate {next focus}"
    let activatedNext = false;
    if (willActivateNext) {
      const nextRun = await launchNode(liveNextNode, { keepSharedAudio, _nested: true });
      activatedNext = Boolean(nextRun);
    }

    // 10. Return archive and next navigation target for OutlineRunnerApp
    return { archivePage, nextNode: liveNextNode, activatedNext };
  } finally {
    if (!_nested) transitionInFlight = false;
  }
}
