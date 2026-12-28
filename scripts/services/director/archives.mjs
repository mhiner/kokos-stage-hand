/**
 * @file Archive Compendium storage adapters and chat message run-window collection.
 * Reads world archive settings, resolves or creates the world `JournalEntry` Compendium pack
 * and `<DirectorJournal>-archive` entries, resolves Compendium/local archive page references,
 * and collects `ChatMessage` documents belonging to a Stage or Session run window.
 */

import { DEFAULT_ARCHIVE_COMPENDIUM_NAME, MODULE_ID, SETTINGS } from "../../constants.mjs";

/**
 * Collect `ChatMessage` documents posted during `run`.
 * Uses `run.startMessageId` when still present in `game.messages` for exact boundary isolation,
 * falling back to `timestamp >= run.startedAt` otherwise. Optionally caps at `endTimestamp`
 * (used during stale-run recovery so post-crash messages are not included).
 * @param {{ startedAt: number, startMessageId?: string | null }} run
 * @param {{ endTimestamp?: number | null }} [options]
 * @returns {Array<ChatMessage>}
 */
export function collectRunMessages(run, { endTimestamp = null } = {}) {
  const all = Array.from(game.messages?.contents ?? game.messages ?? []);
  if (!run) return [];

  let sliced;
  if (run.startMessageId) {
    const startIdx = all.findIndex((m) => m.id === run.startMessageId);
    if (startIdx >= 0) {
      sliced = all.slice(startIdx + 1);
    }
  }

  if (!sliced) {
    const startedAt = Number(run.startedAt) || 0;
    sliced = all.filter((m) => (Number(m.timestamp) || 0) >= startedAt);
  }

  if (endTimestamp !== null && endTimestamp !== undefined && Number.isFinite(Number(endTimestamp))) {
    const cap = Number(endTimestamp);
    sliced = sliced.filter((m) => (Number(m.timestamp) || 0) <= cap);
  }

  return sliced;
}

/**
 * Check whether Scene Archive creation is enabled in world module settings (default: true).
 * @returns {boolean}
 */
export function isArchivingEnabled() {
  try {
    const val = game.settings?.get?.(MODULE_ID, SETTINGS.ENABLE_ARCHIVING);
    return val === undefined ? true : Boolean(val);
  } catch {
    return true;
  }
}

/**
 * Get the configured archive Compendium pack label from world settings (default: "Scene Archives").
 * @returns {string}
 */
export function getArchiveCompendiumName() {
  try {
    const raw = game.settings?.get?.(MODULE_ID, SETTINGS.ARCHIVE_COMPENDIUM_NAME);
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    return trimmed || DEFAULT_ARCHIVE_COMPENDIUM_NAME;
  } catch {
    return DEFAULT_ARCHIVE_COMPENDIUM_NAME;
  }
}

/**
 * Find or create the world-level `JournalEntry` Compendium Pack used to store Scene Archives.
 * GM-only.
 * @returns {Promise<CompendiumCollection>}
 */
export async function getOrCreateArchiveCompendium() {
  const label = getArchiveCompendiumName();
  const packs = Array.from(game.packs ?? []);

  // Match only world-level JournalEntry compendiums so module/system packs are never unlocked or mutated
  let pack = packs.find(
    (p) => p.documentName === "JournalEntry" && p.metadata?.packageType === "world" && p.metadata?.label === label
  );

  if (!pack) {
    const CompendiumCls = foundry.documents?.collections?.CompendiumCollection ?? globalThis.CompendiumCollection;
    pack = await CompendiumCls.createCompendium({
      type: "JournalEntry",
      label
    });
  }

  return pack;
}

/**
 * Find or create the `<sourceJournal.name>-archive` JournalEntry inside `pack`.
 * GM-only.
 * @param {CompendiumCollection} pack
 * @param {JournalEntry} sourceJournal
 * @returns {Promise<JournalEntry>}
 */
export async function getOrCreateArchiveJournal(pack, sourceJournal) {
  const targetName = `${sourceJournal.name}-archive`;
  const index = typeof pack.getIndex === "function" ? await pack.getIndex() : pack.index;
  const existing = Array.from(index ?? []).find((entry) => entry?.name === targetName);

  if (existing) {
    const docId = existing._id ?? existing.id;
    const doc = await pack.getDocument(docId);
    if (doc) return doc;
  }

  return await JournalEntry.create(
    { name: targetName },
    { pack: pack.collection }
  );
}

/**
 * Resolve an archive reference stored in `sceneNode.system.archivePageIds`.
 * Supports both Compendium page UUIDs (`Compendium.world...`) and local page IDs.
 * @param {JournalEntryPage} nodePage
 * @param {string} archiveRef
 * @returns {Promise<JournalEntryPage | null>}
 */
export async function resolveArchivePage(nodePage, archiveRef) {
  if (!archiveRef || typeof archiveRef !== "string") return null;
  if (archiveRef.includes(".")) {
    return await fromUuid(archiveRef).catch(() => null);
  }
  return nodePage?.parent?.pages?.get?.(archiveRef) ?? null;
}
