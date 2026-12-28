/**
 * @file Chronological timeline event builders, Foundry event listeners, and row interleaving.
 * Builds structured timeline records (session/stage lifecycle, scene activation, combat turns/rounds,
 * handouts shown, and external add-on entries), routes all live events into the primary Session
 * timeline sink on the authoritative GM, and merges chat logs with timeline events into
 * chronologically aligned rows for archive viewing and export.
 */

import { HOOKS, MODULE_ID, NODE_TYPES } from "../constants.mjs";
import { formatDuration } from "../models/scene-archive.mjs";
import { isAuthoritativeGM, registerJournalShowListener } from "./utils.mjs";

/**
 * Canonical timeline event type identifiers.
 */
export const TIMELINE_TYPES = Object.freeze({
  NODE_ACTIVATED: "nodeActivated",
  SCENE_ACTIVATED: "sceneActivated",
  COMBAT_STARTED: "combatStarted",
  TURN_START: "turnStart",
  ROUND_ENDED: "roundEnded",
  COMBAT_ENDED: "combatEnded",
  HANDOUT_SHOWN: "handoutShown",
  NODE_ENDED: "nodeEnded",
  SESSION_STARTED: "sessionStarted",
  SESSION_ENDED: "sessionEnded",
  CUSTOM: "custom"
});

/**
 * Icon + display metadata per timeline event type.
 */
const EVENT_META = Object.freeze({
  [TIMELINE_TYPES.NODE_ACTIVATED]: { icon: "fa-solid fa-masks-theater", title: "Node Activated" },
  [TIMELINE_TYPES.SCENE_ACTIVATED]: { icon: "fa-solid fa-map", title: "Scene Activated" },
  [TIMELINE_TYPES.COMBAT_STARTED]: { icon: "fa-solid fa-swords", title: "Combat Started" },
  [TIMELINE_TYPES.TURN_START]: { icon: "fa-solid fa-user-clock", title: "Turn" },
  [TIMELINE_TYPES.ROUND_ENDED]: { icon: "fa-solid fa-rotate", title: "End of Round" },
  [TIMELINE_TYPES.COMBAT_ENDED]: { icon: "fa-solid fa-flag-checkered", title: "Combat Ended" },
  [TIMELINE_TYPES.HANDOUT_SHOWN]: { icon: "fa-solid fa-book-open", title: "Handout Shown" },
  [TIMELINE_TYPES.NODE_ENDED]: { icon: "fa-solid fa-stop", title: "Node Ended" },
  [TIMELINE_TYPES.SESSION_STARTED]: { icon: "fa-solid fa-play", title: "Session Started" },
  [TIMELINE_TYPES.SESSION_ENDED]: { icon: "fa-solid fa-flag-checkered", title: "Session Ended" },
  [TIMELINE_TYPES.CUSTOM]: { icon: "fa-solid fa-puzzle-piece", title: "Module Event" }
});

const DEFAULT_CUSTOM_ICON = "fa-solid fa-puzzle-piece";
const MAX_LABEL_LENGTH = 200;
const MAX_DETAIL_LENGTH = 1000;
const MAX_SOURCE_LENGTH = 60;
const FA_TOKEN_RE = /^(?:fa[srlbd]?|fa-[a-z0-9]+(?:-[a-z0-9]+)*)$/;

/** Monotonic sequence counter guaranteeing deterministic ordering within the same millisecond. */
let nextSeq = 1;

/** Reference-counted suppression depth to prevent duplicate hook writes during launchNode/endScene. */
let hookSuppressionDepth = 0;

/** @type {boolean} */
let hooksRegistered = false;

/** @type {(() => void) | null} */
let unsubscribeJournalShow = null;

/**
 * Primary timeline sink callback wired by `main.mjs` to `session.mjs` (keeps 0 circular deps).
 * @type {((events: Array<object>, options?: { immediate?: boolean }) => Promise<boolean> | boolean) | null}
 */
let sessionTimelineSink = null;

/**
 * Register the primary Session timeline sink callback (wired by `main.mjs`).
 * @param {((events: Array<object>, options?: { immediate?: boolean }) => Promise<boolean> | boolean) | null} fn
 */
export function registerSessionTimelineSink(fn) {
  sessionTimelineSink = typeof fn === "function" ? fn : null;
}

/**
 * Return the next monotonic timeline sequence number (used by `launchNode` to mark Stage boundaries).
 * @returns {number}
 */
export function getNextTimelineSeq() {
  return nextSeq;
}

/**
 * Synchronize the in-memory monotonic sequence counter from persisted timeline events so a
 * browser reload or multi-GM failover never resets `nextSeq` below previously persisted `seq` values.
 * @param {Array<object> | null | undefined} timeline
 */
export function syncTimelineSeq(timeline) {
  if (!Array.isArray(timeline) || timeline.length === 0) return;
  let maxSeq = 0;
  for (const ev of timeline) {
    const s = Number(ev?.seq);
    if (Number.isFinite(s) && s > maxSeq) maxSeq = s;
  }
  if (maxSeq >= nextSeq) {
    nextSeq = maxSeq + 1;
  }
}

/**
 * Sanitize a Font Awesome icon class string to safe FA class tokens only.
 * @param {unknown} icon
 * @param {string} [fallback=DEFAULT_CUSTOM_ICON]
 * @returns {string}
 */
export function sanitizeFontAwesomeIcon(icon, fallback = DEFAULT_CUSTOM_ICON) {
  if (typeof icon !== "string") return fallback;
  const tokens = icon.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 6) return fallback;
  if (!tokens.every((t) => FA_TOKEN_RE.test(t))) return fallback;
  return tokens.join(" ");
}

/**
 * Normalize a timeline event type into a safe CSS class suffix.
 * @param {unknown} type
 * @returns {string}
 */
function sanitizeCssType(type) {
  const cleaned = String(type || TIMELINE_TYPES.CUSTOM).replace(/[^a-zA-Z0-9_-]/g, "-");
  return cleaned || TIMELINE_TYPES.CUSTOM;
}

/**
 * Clone arbitrary caller-supplied metadata into a plain JSON-safe object so non-serializable
 * values (live Foundry Documents, functions, circular references) never break persistence.
 * @param {unknown} meta
 * @returns {object}
 */
function sanitizeMeta(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return {};
  try {
    const parsed = JSON.parse(JSON.stringify(meta));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Create a structured timeline event record.
 * @param {string} type
 * @param {object} [options]
 * @param {string} [options.label]
 * @param {string} [options.detail]
 * @param {string} [options.icon]
 * @param {string} [options.source]
 * @param {object} [options.meta]
 * @param {boolean} [options.isHidden=false]
 * @param {number} [options.timestamp=Date.now()]
 * @returns {object}
 */
export function createTimelineEvent(
  type,
  { label = "", detail = "", icon = "", source = "", meta = {}, isHidden = false, timestamp = Date.now() } = {}
) {
  const parsedTs = typeof timestamp === "string" && timestamp.trim() === "" ? NaN : Number(timestamp);
  const safeTs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : Date.now();
  const fallbackTitle = EVENT_META[type]?.title ?? "Event";
  const record = {
    id: typeof foundry !== "undefined" && foundry?.utils?.randomID
      ? foundry.utils.randomID()
      : `ev-${safeTs}-${nextSeq}`,
    type,
    timestamp: safeTs,
    seq: nextSeq++,
    label: label || fallbackTitle,
    detail: String(detail ?? ""),
    isHidden: Boolean(isHidden),
    meta: meta && typeof meta === "object" ? { ...meta } : {}
  };
  if (typeof icon === "string" && icon.trim()) {
    record.icon = sanitizeFontAwesomeIcon(icon);
  }
  if (typeof source === "string" && source.trim()) {
    record.source = source.trim().slice(0, MAX_SOURCE_LENGTH);
  }
  return record;
}

/**
 * Validate and build a custom timeline event submitted by an external module or macro.
 * Returns `null` if `entry` is missing a non-empty `label`.
 * @param {object} entry
 * @returns {object | null}
 */
export function buildExternalTimelineEvent(entry) {
  if (!entry || typeof entry !== "object") return null;
  const label = typeof entry.label === "string" ? entry.label.trim().slice(0, MAX_LABEL_LENGTH) : "";
  if (!label) return null;

  const detail = typeof entry.detail === "string"
    ? entry.detail.trim().slice(0, MAX_DETAIL_LENGTH)
    : (entry.detail !== undefined && entry.detail !== null ? String(entry.detail).trim().slice(0, MAX_DETAIL_LENGTH) : "");
  const source = typeof entry.source === "string" ? entry.source.trim().slice(0, MAX_SOURCE_LENGTH) : "";
  const icon = sanitizeFontAwesomeIcon(entry.icon, DEFAULT_CUSTOM_ICON);
  const meta = sanitizeMeta(entry.meta);
  if (typeof entry.type === "string" && entry.type.trim()) {
    meta.customType = entry.type.trim().slice(0, MAX_SOURCE_LENGTH);
  }

  return createTimelineEvent(TIMELINE_TYPES.CUSTOM, {
    label,
    detail,
    icon,
    source,
    isHidden: Boolean(entry.isHidden),
    meta,
    timestamp: entry.timestamp ?? Date.now()
  });
}

/**
 * System-agnostic check for whether a Combatant belongs to a Player (vs. NPC).
 * Uses Foundry core's `actor.hasPlayerOwner` / `combatant.players` rather than system actor types.
 * @param {Combatant | null | undefined} combatant
 * @returns {boolean}
 */
export function isPlayerCombatant(combatant) {
  if (!combatant) return false;
  if (typeof combatant.actor?.hasPlayerOwner === "boolean") {
    return combatant.actor.hasPlayerOwner;
  }
  if (Array.isArray(combatant.players) && combatant.players.length > 0) {
    return true;
  }
  return false;
}

/**
 * Build a `nodeActivated` timeline event.
 * @param {JournalEntryPage} nodePage
 * @param {number} [timestamp=Date.now()]
 */
export function buildNodeActivatedEvent(nodePage, timestamp = Date.now()) {
  const nodeKind = nodePage?.system?.nodeType === NODE_TYPES.ACT ? "Act" : "Stage";
  return createTimelineEvent(TIMELINE_TYPES.NODE_ACTIVATED, {
    label: "Node Activated",
    detail: `${nodePage?.name ?? "Unknown"} (${nodeKind})`,
    meta: { nodeId: nodePage?.id ?? null, nodeName: nodePage?.name ?? "", nodeType: nodePage?.system?.nodeType ?? NODE_TYPES.STAGE },
    timestamp
  });
}

/**
 * Build a `sceneActivated` timeline event for a Foundry Scene.
 * @param {Scene} scene
 * @param {number} [timestamp=Date.now()]
 */
export function buildSceneActivatedEvent(scene, timestamp = Date.now()) {
  const name = scene?.name ?? "Unknown Scene";
  return createTimelineEvent(TIMELINE_TYPES.SCENE_ACTIVATED, {
    label: "Scene Activated",
    detail: name,
    meta: { sceneId: scene?.id ?? null, sceneUuid: scene?.uuid ?? null, sceneName: name },
    timestamp
  });
}

/**
 * Build a `combatStarted` timeline event.
 * @param {Combat} combat
 * @param {number} [timestamp=Date.now()]
 */
export function buildCombatStartedEvent(combat, timestamp = Date.now()) {
  const sceneName = combat?.scene?.name ?? game.scenes?.active?.name ?? "";
  const combatants = Array.from(combat?.combatants ?? []);
  const visibleCount = combatants.filter((c) => !c.hidden && !c.token?.hidden).length;
  const countLabel = `${visibleCount} combatant${visibleCount === 1 ? "" : "s"}`;
  const detail = sceneName ? `${sceneName} (${countLabel})` : countLabel;
  return createTimelineEvent(TIMELINE_TYPES.COMBAT_STARTED, {
    label: "Combat Started",
    detail,
    meta: { combatId: combat?.id ?? null, sceneName, combatantCount: combatants.length, visibleCount },
    timestamp
  });
}

/**
 * Build a `turnStart` timeline event for a combatant.
 * @param {Combatant} combatant
 * @param {number} round
 * @param {number} [timestamp=Date.now()]
 */
export function buildTurnStartEvent(combatant, round, timestamp = Date.now()) {
  const actorName = combatant?.name ?? combatant?.actor?.name ?? "Unknown";
  const isPlayer = isPlayerCombatant(combatant);
  const roleLabel = isPlayer ? "Player" : "NPC";
  const roundNum = Number(round) || 1;
  const isHidden = Boolean(combatant?.hidden || combatant?.token?.hidden);
  return createTimelineEvent(TIMELINE_TYPES.TURN_START, {
    label: `Round ${roundNum} — Turn`,
    detail: `${actorName} (${roleLabel})`,
    isHidden,
    meta: {
      round: roundNum,
      combatantId: combatant?.id ?? null,
      actorId: combatant?.actorId ?? combatant?.actor?.id ?? null,
      actorName,
      isPlayer
    },
    timestamp
  });
}

/**
 * Build a `roundEnded` timeline event when combat advances to a new round.
 * @param {number} completedRound
 * @param {number} [timestamp=Date.now()]
 */
export function buildRoundEndedEvent(completedRound, timestamp = Date.now()) {
  const roundNum = Number(completedRound) || 1;
  return createTimelineEvent(TIMELINE_TYPES.ROUND_ENDED, {
    label: `End of Round ${roundNum}`,
    detail: `Advancing to Round ${roundNum + 1}`,
    meta: { round: roundNum },
    timestamp
  });
}

/**
 * Build a `combatEnded` timeline event.
 * @param {Combat} combat
 * @param {number} [timestamp=Date.now()]
 */
export function buildCombatEndedEvent(combat, timestamp = Date.now()) {
  const roundNum = Number(combat?.round) || 0;
  const sceneName = combat?.scene?.name ?? "";
  const parts = [];
  if (roundNum > 0) parts.push(`Round ${roundNum}`);
  if (sceneName) parts.push(sceneName);
  return createTimelineEvent(TIMELINE_TYPES.COMBAT_ENDED, {
    label: "Combat Ended",
    detail: parts.join(" — "),
    meta: { combatId: combat?.id ?? null, round: roundNum, sceneName },
    timestamp
  });
}

/**
 * Build a `handoutShown` timeline event.
 * @param {JournalEntry | JournalEntryPage} doc
 * @param {{ users?: string[], force?: boolean }} [options]
 * @param {number} [timestamp=Date.now()]
 */
export function buildHandoutShownEvent(doc, options = {}, timestamp = Date.now()) {
  const name = doc?.documentName === "JournalEntryPage" && doc?.parent?.name
    ? `${doc.parent.name} — ${doc.name}`
    : doc?.name ?? "Handout";
  const users = Array.isArray(options?.users) && options.users.length > 0 ? options.users : null;
  const audience = users ? `${users.length} player${users.length === 1 ? "" : "s"}` : "All Players";
  return createTimelineEvent(TIMELINE_TYPES.HANDOUT_SHOWN, {
    label: "Handout Shown",
    detail: `${name} (${audience})`,
    isHidden: Boolean(users),
    meta: { documentUuid: doc?.uuid ?? null, handoutName: name, audience },
    timestamp
  });
}

/**
 * Build a `nodeEnded` timeline event bookending a Stage run.
 * @param {JournalEntryPage} nodePage
 * @param {{ startedAt?: number, endedAt?: number, recovered?: boolean }} [info]
 */
export function buildNodeEndedEvent(nodePage, { startedAt = 0, endedAt = Date.now(), recovered = false } = {}) {
  const durationMs = Math.max(0, (Number(endedAt) || 0) - (Number(startedAt) || 0));
  const durationLabel = formatDuration(durationMs);
  const suffix = recovered ? ` — ${durationLabel}, recovered` : ` — ${durationLabel}`;
  return createTimelineEvent(TIMELINE_TYPES.NODE_ENDED, {
    label: "Node Ended",
    detail: `${nodePage?.name ?? "Unknown"}${suffix}`,
    meta: {
      nodeId: nodePage?.id ?? null,
      nodeName: nodePage?.name ?? "",
      durationMs,
      recovered: Boolean(recovered)
    },
    timestamp: endedAt
  });
}

/**
 * Build a `sessionStarted` timeline event opening a Session Archive.
 * @param {number} [timestamp=Date.now()]
 */
export function buildSessionStartedEvent(timestamp = Date.now()) {
  return createTimelineEvent(TIMELINE_TYPES.SESSION_STARTED, {
    label: "Session Started",
    detail: new Date(timestamp).toLocaleString(),
    timestamp
  });
}

/**
 * Build a `sessionEnded` timeline event closing a Session Archive.
 * @param {{ startedAt?: number, endedAt?: number, recovered?: boolean }} [info]
 */
export function buildSessionEndedEvent({ startedAt = 0, endedAt = Date.now(), recovered = false } = {}) {
  const durationMs = Math.max(0, (Number(endedAt) || 0) - (Number(startedAt) || 0));
  const durationLabel = formatDuration(durationMs);
  const detail = recovered ? `${durationLabel} (recovered)` : durationLabel;
  return createTimelineEvent(TIMELINE_TYPES.SESSION_ENDED, {
    label: "Session Ended",
    detail,
    meta: { durationMs, recovered: Boolean(recovered) },
    timestamp: endedAt
  });
}

/**
 * Format a compact time-of-day string (HH:MM:SS) for timeline entries.
 * @param {number} epochMs
 * @returns {string}
 */
export function formatTimelineClock(epochMs) {
  const num = Number(epochMs);
  if (!Number.isFinite(num) || num <= 0) return "—";
  return new Date(num).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

/**
 * Decorate a stored timeline event with icon and formatted timestamps for UI/export rendering.
 * @param {object} event
 * @returns {object}
 */
export function formatTimelineEvent(event) {
  const meta = EVENT_META[event?.type] ?? { icon: "fa-solid fa-circle-dot", title: "Event" };
  let icon = meta.icon;
  if (event?.type === TIMELINE_TYPES.TURN_START) {
    icon = event?.meta?.isPlayer ? "fa-solid fa-user" : "fa-solid fa-skull";
  } else if (typeof event?.icon === "string" && event.icon.trim()) {
    icon = sanitizeFontAwesomeIcon(event.icon, meta.icon);
  }
  const source = typeof event?.source === "string" ? event.source.trim() : "";
  const ts = Number(event?.timestamp) || 0;
  return {
    ...event,
    icon,
    source,
    cssType: sanitizeCssType(event?.type),
    label: event?.label || meta.title,
    detail: event?.detail ?? "",
    timeLabel: formatTimelineClock(ts),
    fullTimestampLabel: ts > 0 ? new Date(ts).toLocaleString() : "—",
    isHidden: Boolean(event?.isHidden)
  };
}

/**
 * Filter timeline entries for visibility (excludes hidden NPC turns & targeted handouts unless `includeHidden` is true).
 * @param {Array<object>} timeline
 * @param {{ includeHidden?: boolean }} [options]
 * @returns {Array<object>}
 */
export function filterTimelineForVisibility(timeline, { includeHidden = false } = {}) {
  if (!Array.isArray(timeline)) return [];
  if (includeHidden) return timeline.slice();
  return timeline.filter((ev) => !ev?.isHidden);
}

/**
 * Merge chat messages and timeline events into an ordered list of interleaved chronological rows.
 * Consecutive timeline events occurring between two chat messages are grouped cleanly into a single
 * `{ kind: "timeline", events }` row so the 2-column grid stays compact, aligned, and overlap-free.
 * @param {Array<object>} messages
 * @param {Array<object>} timeline
 * @returns {Array<{ kind: "message", message: object, timestamp: number } | { kind: "timeline", events: Array<object>, timestamp: number }>}
 */
export function buildChronologicalRows(messages, timeline) {
  const combined = [];

  if (Array.isArray(messages)) {
    messages.forEach((message, index) => {
      combined.push({
        kind: "message",
        timestamp: Number(message?.timestamp) || 0,
        orderKind: 1,
        seq: index,
        message
      });
    });
  }

  if (Array.isArray(timeline)) {
    timeline.forEach((event, index) => {
      combined.push({
        kind: "timeline",
        timestamp: Number(event?.timestamp) || 0,
        orderKind: 0,
        seq: Number.isFinite(Number(event?.seq)) ? Number(event.seq) : index,
        event
      });
    });
  }

  combined.sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    if (a.orderKind !== b.orderKind) return a.orderKind - b.orderKind;
    return a.seq - b.seq;
  });

  const rows = [];
  for (const item of combined) {
    if (item.kind === "timeline") {
      const prev = rows[rows.length - 1];
      if (prev && prev.kind === "timeline") {
        prev.events.push(item.event);
      } else {
        rows.push({
          kind: "timeline",
          timestamp: item.timestamp,
          events: [item.event]
        });
      }
    } else {
      rows.push({
        kind: "message",
        timestamp: item.timestamp,
        message: item.message
      });
    }
  }

  return rows;
}

/**
 * Execute an async function while suppressing automatic global timeline hook captures
 * (used by `launchNode` and `endScene` so atomic transitions never double-record events).
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withSuppressedTimelineHooks(fn) {
  hookSuppressionDepth++;
  try {
    return await fn();
  } finally {
    hookSuppressionDepth = Math.max(0, hookSuppressionDepth - 1);
  }
}

/**
 * Forward automatic Foundry hook timeline events into the primary Session timeline sink.
 * @param {object | Array<object>} events
 */
function emitTimelineEvents(events) {
  if (hookSuppressionDepth > 0) return;
  if (!isAuthoritativeGM()) return;
  if (!sessionTimelineSink) return;
  const list = Array.isArray(events) ? events.filter(Boolean) : [events].filter(Boolean);
  if (list.length > 0) {
    void sessionTimelineSink(list);
  }
}

/**
 * Append a custom timeline entry from an external module or macro to the active Session timeline.
 * Authoritative GM only—calls on player or secondary-GM clients silently return `null` so
 * third-party modules running on all clients never create duplicate entries.
 * Buffers synchronously before awaiting so entries added inside `preEndNode` listeners are
 * guaranteed to be flushed before archiving.
 *
 * @param {object} entry
 * @param {string} entry.label
 * @param {string} [entry.detail]
 * @param {string} [entry.source]
 * @param {string} [entry.icon]
 * @param {boolean} [entry.isHidden=false]
 * @param {number} [entry.timestamp]
 * @param {string} [entry.type]
 * @param {object} [entry.meta]
 * @param {object} [options]
 * @param {boolean} [options.immediate=false]
 * @returns {Promise<object | null>}
 */
export async function addTimelineEntry(entry, options = {}) {
  if (!isAuthoritativeGM()) return null;

  const event = buildExternalTimelineEvent(entry);
  if (!event) {
    console.warn(`${MODULE_ID} | Ignored invalid timeline entry: expected an object with a non-empty "label" string.`);
    return null;
  }

  if (!sessionTimelineSink) return null;
  const immediate = Boolean(options && typeof options === "object" && options.immediate);
  const accepted = await sessionTimelineSink([event], { immediate });
  return accepted ? event : null;
}

/**
 * Install Foundry v13/v14 timeline event hooks and the GM-only `Journal.show` pass-through.
 * Idempotent; safe to call once on `ready`.
 */
export function registerTimelineHooks() {
  if (!game.user?.isGM) return;

  if (!hooksRegistered) {
    hooksRegistered = true;

    // 1. Foundry Scene activated
    Hooks.on("updateScene", (scene, changed) => {
      if (changed?.active !== true) return;
      emitTimelineEvents(buildSceneActivatedEvent(scene));
    });

    // 2. Combat start & turn/round transitions (all handled authoritatively via combatTurnChange)
    Hooks.on("combatTurnChange", (combat, prior, current) => {
      if (!combat?.started) return;
      const now = Date.now();
      const priorRound = Number(prior?.round) || 0;
      const currentRound = Number(current?.round) || 0;
      const events = [];

      if (priorRound === 0 && currentRound > 0) {
        events.push(buildCombatStartedEvent(combat, now));
      } else if (priorRound > 0 && currentRound > priorRound) {
        events.push(buildRoundEndedEvent(priorRound, now));
      }

      const combatant = current?.combatantId
        ? combat.combatants?.get?.(current.combatantId) ?? combat.combatant
        : combat.combatant;

      if (combatant && currentRound > 0) {
        events.push(buildTurnStartEvent(combatant, currentRound, now));
      }

      if (events.length > 0) {
        emitTimelineEvents(events);
      }
    });

    // 3. Combat ended
    Hooks.on("deleteCombat", (combat) => {
      if (!combat?.started && !(Number(combat?.round) > 0)) return;
      emitTimelineEvents(buildCombatEndedEvent(combat));
    });

    // 4. External add-on push hook for custom timeline entries
    Hooks.on(HOOKS.ADD_TIMELINE_ENTRY, (entry, options) => {
      addTimelineEntry(entry, options).catch((err) => {
        console.warn(`${MODULE_ID} | External addTimelineEntry hook failed:`, err);
      });
    });
  }

  // 5. Shared GM-only pass-through observer on Journal.show (captures both Stage Runner & native Show Players)
  //    Journal.show executes only on the GM client that initiated it, so mark interactive: true for co-GM support.
  if (!unsubscribeJournalShow) {
    unsubscribeJournalShow = registerJournalShowListener((doc, options) => {
      if (!game.user?.isGM) return;
      if (hookSuppressionDepth > 0 || !sessionTimelineSink) return;
      if (doc && (doc.documentName === "JournalEntry" || doc.documentName === "JournalEntryPage")) {
        void Promise.resolve(sessionTimelineSink([buildHandoutShownEvent(doc, options)], { interactive: true })).catch((err) => {
          console.warn(`${MODULE_ID} | Failed to record handoutShown event:`, err);
        });
      }
    });
  }
}
