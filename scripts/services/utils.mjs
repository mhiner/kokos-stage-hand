/**
 * @file Dependency-free shared utility primitives for Koko's Stage Hand services and sheets.
 * Provides authoritative-GM detection, per-node and per-compendium sequential write queues,
 * active-run and archive-node lookups, an idempotent `Journal.show` observer registry,
 * visibility/notes/handout helpers, and journal page sheet UI helpers.
 */

import { MODULE_ID, SUBTYPES } from "../constants.mjs";

/**
 * Per-node sequential write queue to serialize overlapping `activeRun` mutations
 * across presence events, timeline flushes, heartbeats, and scene transitions.
 * @type {Map<string, Promise<unknown>>}
 */
const writeQueues = new Map();

/**
 * Per-compendium-pack sequential write queue to serialize lock/write/relock cycles.
 * @type {Map<string, Promise<unknown>>}
 */
const packWriteQueues = new Map();

/** @type {Set<(doc: Document, options?: object) => void>} */
const journalShowListeners = new Set();

/** @type {boolean} */
let journalShowWrapped = false;

/** @type {object | null} */
let wrappedJournalCollection = null;

/**
 * Determine whether the current client is the authoritative GM responsible for background writes.
 * Uses `game.users.activeGM` when available to prevent duplicate writes if multiple GMs are online.
 * @returns {boolean}
 */
export function isAuthoritativeGM() {
  if (!game.user?.isGM) return false;
  const activeGM = game.users?.activeGM;
  return !activeGM || activeGM.id === game.user.id;
}

/**
 * Serialize async mutations per sceneNode ID so rapid connect/disconnect, timeline, heartbeat,
 * and launch/end writes never race.
 * @param {string} nodeId
 * @param {() => Promise<unknown>} task
 * @returns {Promise<unknown>}
 */
export function enqueueNodeWrite(nodeId, task) {
  const prev = writeQueues.get(nodeId) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(task)
    .finally(() => {
      if (writeQueues.get(nodeId) === next) {
        writeQueues.delete(nodeId);
      }
    });
  writeQueues.set(nodeId, next);
  return next;
}

/**
 * Serialize async operations against a Compendium pack (preventing concurrent unlock/relock races).
 * @template T
 * @param {string} packId
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function enqueuePackWrite(packId, task) {
  const key = String(packId || "__default__");
  const prev = packWriteQueues.get(key) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(task)
    .finally(() => {
      if (packWriteQueues.get(key) === next) {
        packWriteQueues.delete(key);
      }
    });
  packWriteQueues.set(key, next);
  return next;
}

/**
 * Execute `task` inside the per-pack sequential write queue while temporarily unlocking `pack`
 * (if locked) and restoring its locked state in a `finally` block.
 * @template T
 * @param {CompendiumCollection} pack
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
export async function withUnlockedPack(pack, task) {
  return await enqueuePackWrite(pack.collection, async () => {
    const wasLocked = Boolean(pack.locked);
    if (wasLocked && typeof pack.configure === "function") {
      await pack.configure({ locked: false });
    }
    try {
      return await task();
    } finally {
      if (wasLocked && typeof pack.configure === "function") {
        try {
          await pack.configure({ locked: true });
        } catch (relockErr) {
          console.warn(`${MODULE_ID} | Failed to relock archive compendium "${pack.collection}":`, relockErr);
        }
      }
    }
  });
}

/**
 * Install a single idempotent pass-through observer on Foundry's `Journal.show` and register `listener`.
 * Returns an unsubscribe function so concurrent callers (e.g. `presentHandout` and `timeline.mjs`)
 * never overwrite or corrupt each other's wrappers.
 * @param {(doc: Document, options?: object) => void} listener
 * @returns {() => void}
 */
export function registerJournalShowListener(listener) {
  if (typeof listener !== "function") return () => {};

  const JournalCollection = foundry?.documents?.collections?.Journal ?? game?.journal?.constructor;
  if (JournalCollection && typeof JournalCollection.show === "function") {
    if (!journalShowWrapped || wrappedJournalCollection !== JournalCollection) {
      journalShowWrapped = true;
      wrappedJournalCollection = JournalCollection;
      const originalShow = JournalCollection.show;
      JournalCollection.show = async function (doc, options, ...rest) {
        const result = await originalShow.call(this, doc, options, ...rest);
        for (const cb of Array.from(journalShowListeners)) {
          try {
            cb(doc, options);
          } catch (err) {
            console.warn(`${MODULE_ID} | Journal.show listener failed:`, err);
          }
        }
        return result;
      };
    }
  }

  journalShowListeners.add(listener);
  return () => {
    journalShowListeners.delete(listener);
  };
}

/**
 * Scan all world JournalEntry documents for every `sceneNode` page with a non-null `activeRun`.
 * @returns {Array<JournalEntryPage>}
 */
export function findAllActiveRunNodes() {
  const active = [];
  for (const journal of game.journal ?? []) {
    for (const page of journal.pages ?? []) {
      if (page.type === SUBTYPES.SCENE_NODE && page.system?.activeRun !== null && page.system?.activeRun !== undefined) {
        active.push(page);
      }
    }
  }
  return active;
}

/**
 * Scan world JournalEntry documents and short-circuit on the first `sceneNode` page with an `activeRun`.
 * @returns {JournalEntryPage | null}
 */
export function findActiveRunNode() {
  for (const journal of game.journal ?? []) {
    for (const page of journal.pages ?? []) {
      if (page.type === SUBTYPES.SCENE_NODE && page.system?.activeRun !== null && page.system?.activeRun !== undefined) {
        return page;
      }
    }
  }
  return null;
}

/**
 * Resolve the latest live reference to a `sceneNode` page inside world journals.
 * @param {string} journalId
 * @param {string} pageId
 * @returns {JournalEntryPage | null}
 */
export function resolveLiveNodePage(journalId, pageId) {
  const journal = game.journal?.get?.(journalId)
    ?? Array.from(game.journal ?? []).find((j) => j.id === journalId);
  const page = journal?.pages?.get?.(pageId) ?? null;
  return page?.type === SUBTYPES.SCENE_NODE ? page : null;
}

/**
 * Resolve a Foundry document UUID using a safe `fromUuidSync` fast-path for world documents,
 * skipping `fromUuidSync` on `Compendium.` UUIDs (which can throw on embedded entries or return
 * lightweight index stubs) and falling back to async `fromUuid`.
 * @param {string | null | undefined} uuid
 * @returns {Promise<Document | null>}
 */
export async function resolveUuidFast(uuid) {
  if (!uuid || typeof uuid !== "string") return null;
  if (typeof fromUuidSync === "function" && !uuid.startsWith("Compendium.")) {
    try {
      const sync = fromUuidSync(uuid);
      if (sync && typeof sync.documentName === "string") return sync;
    } catch {
      // Malformed or unindexed UUID — fall back to async resolution
    }
  }
  return typeof fromUuid === "function" ? await fromUuid(uuid).catch(() => null) : null;
}

/**
 * Determine whether the current user is permitted to view `doc` (`OBSERVER` or higher for non-GMs).
 * @param {object | null | undefined} doc
 * @returns {boolean}
 */
export function canUserViewDocument(doc) {
  if (!doc) return false;
  if (typeof game === "undefined" || !game?.user) return true;
  if (game.user.isGM) return true;
  if (typeof doc.testUserPermission === "function") {
    return doc.testUserPermission(game.user, "OBSERVER");
  }
  return false;
}

/**
 * Synchronously resolve a `sourceNodeId` or `parentNodeId` from a `sceneArchive` page
 * back to its originating `sceneNode` page (local journal, sync UUID, or world journals).
 * Enforces `OBSERVER` permissions for non-GM clients and guards against malformed UUIDs or index stubs.
 * @param {object} archivePage
 * @param {string | null | undefined} nodeId
 * @returns {object | null}
 */
export function resolveSceneNodeFromArchiveSync(archivePage, nodeId) {
  if (!nodeId || typeof nodeId !== "string") return null;
  const local = archivePage?.parent?.pages?.get?.(nodeId);
  if (local && (!local.type || local.type === SUBTYPES.SCENE_NODE) && canUserViewDocument(local)) {
    return local;
  }
  if (typeof fromUuidSync === "function" && nodeId.includes(".")) {
    try {
      const byUuid = fromUuidSync(nodeId);
      if (byUuid?.documentName === "JournalEntryPage" && canUserViewDocument(byUuid)) {
        return byUuid;
      }
    } catch {
      // Malformed UUID or unregistered pack — fall through safely
    }
  }
  if (typeof game !== "undefined" && game?.journal) {
    for (const journal of game.journal) {
      const found = journal?.pages?.get?.(nodeId);
      if (found && (!found.type || found.type === SUBTYPES.SCENE_NODE) && canUserViewDocument(found)) {
        return found;
      }
    }
  }
  return null;
}

/**
 * Resolve a `sourceNodeId` or `parentNodeId` from a `sceneArchive` page back to its originating
 * `sceneNode` page (checking sync sources first, then async `fromUuid` for Compendium/external UUIDs).
 * Enforces `OBSERVER` permissions for non-GM clients.
 * @param {JournalEntryPage} archivePage
 * @param {string | null | undefined} nodeId
 * @returns {Promise<JournalEntryPage | null>}
 */
export async function resolveSceneNodeFromArchive(archivePage, nodeId) {
  const sync = resolveSceneNodeFromArchiveSync(archivePage, nodeId);
  if (sync) return sync;
  if (typeof nodeId === "string" && nodeId.includes(".") && typeof fromUuid === "function") {
    const resolved = await fromUuid(nodeId).catch(() => null);
    if (resolved?.documentName === "JournalEntryPage" && canUserViewDocument(resolved)) {
      return resolved;
    }
  }
  return null;
}

/**
 * Open a `JournalEntryPage` inside its parent `JournalEntrySheet` (navigating to it and bringing
 * the sheet to front if already rendered), falling back to the page's standalone sheet.
 * @param {JournalEntryPage | null | undefined} page
 * @returns {Promise<void>}
 */
export async function openJournalPageInSheet(page) {
  if (!page) return;
  const parentSheet = page.parent?.sheet;
  if (parentSheet) {
    if (parentSheet.rendered && typeof parentSheet.goToPage === "function") {
      parentSheet.goToPage(page.id);
      if (typeof parentSheet.bringToFront === "function") {
        parentSheet.bringToFront();
      }
    } else {
      await parentSheet.render({ force: true, pageId: page.id });
    }
    return;
  }
  await page.sheet?.render({ force: true });
}

/**
 * Idempotently bind keyboard activation (`Enter` / `Space`) for anchor elements acting as AppV2
 * action buttons (`a[role="button"][data-action]`) within `element`.
 * @param {Element | null | undefined} element
 */
export function bindRoleButtonKeydown(element) {
  if (!element || typeof element.addEventListener !== "function") return;
  if (element.dataset?.ktKeyBound) return;
  if (element.dataset) element.dataset.ktKeyBound = "true";
  element.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const target = event.target?.closest?.('a[role="button"][data-action]');
    if (!target) return;
    event.preventDefault();
    target.click();
  });
}

/**
 * Relocate Foundry's hover page-edit control into `.journal-page-header` for Koko's Stage Hand pages
 * so it stays cleanly aligned with the title bar and never overlaps body buttons.
 * @param {Element | null | undefined} pageEl
 */
export function relocatePageHeaderEditControl(pageEl) {
  if (!pageEl) return;
  const headerEl = pageEl.querySelector(".journal-page-header");
  if (!headerEl) return;

  const editControl = pageEl.querySelector(
    ':scope > .edit-container, :scope > [data-action="editPage"], :scope > .editor-edit'
  );
  if (!editControl || headerEl.contains(editControl)) return;

  editControl.classList.add("kt-header-edit-control");
  headerEl.classList.add("kt-has-header-edit");
  headerEl.append(editControl);
}

/**
 * Determine whether raw GM notes HTML contains meaningful content (ignoring whitespace, empty
 * paragraphs, `<br>`, and `&nbsp;`, while preserving embedded media/structural tags).
 * @param {unknown} rawNotes
 * @returns {boolean}
 */
export function hasNonEmptyNotes(rawNotes) {
  if (typeof rawNotes !== "string") return false;
  const trimmed = rawNotes.trim();
  if (!trimmed) return false;
  if (/<(?:img|hr|svg|video|audio|iframe|table)\b/i.test(trimmed)) return true;
  const text = trimmed
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;|&#xa0;/gi, " ")
    .trim();
  return text.length > 0;
}

/**
 * Format a resolved handout document (`JournalEntry` or `JournalEntryPage`) for chip display.
 * @param {Document | null | undefined} doc
 * @param {string} fallbackUuid
 * @returns {string}
 */
export function formatHandoutLabel(doc, fallbackUuid) {
  if (!doc) return `${fallbackUuid} (Missing)`;
  if (doc.documentName === "JournalEntryPage" && doc.parent?.name) {
    return `${doc.parent.name} — ${doc.name}`;
  }
  return doc.name;
}

/**
 * Determine whether a raw archived ChatMessage snapshot is visible to `user`.
 * Protects against whisper/blind-roll leaks in message counts and fallback rendering.
 * @param {object} rawData
 * @param {{ id?: string, isGM?: boolean } | null | undefined} user
 * @returns {boolean}
 */
export function isRawMessageVisibleToUser(rawData, user) {
  if (user?.isGM) return true;
  if (!rawData || typeof rawData !== "object") return false;
  if (Boolean(rawData.blind)) return false;
  if (Array.isArray(rawData.whisper) && rawData.whisper.length > 0) {
    const uid = user?.id;
    if (!uid) return false;
    return rawData.whisper.includes(uid) || (rawData.author ?? rawData.user) === uid;
  }
  return true;
}
