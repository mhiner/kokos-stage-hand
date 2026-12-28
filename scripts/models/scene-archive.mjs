/**
 * @file Data model (`SceneArchiveData`) and duration helpers for immutable `kokos-stage-hand.sceneArchive` pages.
 * Defines the frozen snapshot schema (timing, attendance intervals, raw ChatMessage snapshots, and
 * chronological timeline events), enforces GM-only creation and post-creation immutability on `system`,
 * and computes formatted durations and sorted attendance summaries.
 */

import { MODULE_ID } from "../constants.mjs";

/**
 * Format a duration in milliseconds as a human-readable string (e.g., "1h 12m 05s" or "4m 30s").
 * @param {number} ms
 * @returns {string}
 */
export function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, "0")}m ${String(seconds).padStart(2, "0")}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  return `${seconds}s`;
}

/**
 * Compute total active duration (in ms) from an attendee's interval tuples `[startMs, endMs | null]`.
 * @param {Array<[number, number | null]>} intervals
 * @param {number} [fallbackEndMs]
 * @returns {number}
 */
export function computeAttendeeDurationMs(intervals, fallbackEndMs = Date.now()) {
  if (!Array.isArray(intervals)) return 0;
  let total = 0;
  for (const pair of intervals) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    if (pair[0] === null || pair[0] === undefined || pair[0] === "") continue;
    const start = Number(pair[0]);
    const end = pair[1] === null || pair[1] === undefined || pair[1] === ""
      ? Number(fallbackEndMs)
      : Number(pair[1]);
    if (Number.isFinite(start) && start > 0 && Number.isFinite(end) && end > start) {
      total += end - start;
    }
  }
  return total;
}

/**
 * TypeDataModel for the `kokos-stage-hand.sceneArchive` JournalEntryPage subtype.
 * Immutable historical snapshot of a completed scene run.
 */
export class SceneArchiveData extends foundry.abstract.TypeDataModel {
  /** @override */
  static defineSchema() {
    const fields = foundry.data.fields;

    return {
      sourceNodeId: new fields.StringField({
        required: true,
        blank: true,
        initial: ""
      }),
      parentNodeId: new fields.StringField({
        required: false,
        nullable: true,
        blank: false,
        initial: null
      }),
      runId: new fields.StringField({
        required: true,
        blank: true,
        initial: ""
      }),
      startedAt: new fields.NumberField({
        required: true,
        nullable: false,
        integer: true,
        initial: 0
      }),
      endedAt: new fields.NumberField({
        required: true,
        nullable: false,
        integer: true,
        initial: 0
      }),
      attendees: new fields.ObjectField({
        required: true,
        initial: () => ({})
      }),
      messages: new fields.ArrayField(
        new fields.ObjectField(),
        {
          required: true,
          initial: () => []
        }
      ),
      timeline: new fields.ArrayField(
        new fields.ObjectField(),
        {
          required: true,
          initial: () => []
        }
      ),
      archiveKind: new fields.StringField({
        required: false,
        blank: false,
        choices: ["stage", "session"],
        initial: "stage"
      }),
      linkedArchives: new fields.ArrayField(
        new fields.ObjectField(),
        {
          required: false,
          initial: () => []
        }
      )
    };
  }

  /**
   * Enforce GM-only authority on `sceneArchive` creation (AGENTS.md Data Integrity Rule).
   * @override
   */
  async _preCreate(data, options, user) {
    const allowed = await super._preCreate(data, options, user);
    if (allowed === false) return false;

    if (!user?.isGM) {
      const msg = typeof game !== "undefined" && game?.i18n?.localize
        ? game.i18n.localize("KOKOS_STAGE_HAND.Notifications.GMOnly")
        : "Only a Gamemaster can create Scene Archives.";
      console.warn(`${MODULE_ID} | Blocked non-GM attempt to create a sceneArchive page.`);
      if (typeof ui !== "undefined") ui.notifications?.warn(msg);
      return false;
    }

    return allowed;
  }

  /**
   * Enforce archive immutability: block all mutations to `system` snapshot data after creation,
   * including Foundry operator keys (`-=`, `==`), flat dotted keys, and `system: null`.
   * Metadata fields on the parent JournalEntryPage (e.g., `name`, `title`, `ownership`) remain editable.
   * @override
   */
  async _preUpdate(changed, options, user) {
    const allowed = await super._preUpdate(changed, options, user);
    if (allowed === false) return false;

    let blocked = false;
    for (const key of Object.keys(changed ?? {})) {
      const normalized = key.replace(/^(-=|==)/, "");
      if (normalized === "system" || normalized.startsWith("system.")) {
        delete changed[key];
        blocked = true;
      }
    }

    if (blocked) {
      const warning = typeof game !== "undefined" && game?.i18n?.localize
        ? game.i18n.localize("KOKOS_STAGE_HAND.SceneArchive.ImmutableWarning")
        : "Scene Archive snapshots are immutable and cannot be modified after creation.";
      console.warn(`${MODULE_ID} | ${warning}`);
      if (typeof ui !== "undefined") ui.notifications?.warn(warning);
      if (Object.keys(changed).every((k) => k === "_id")) {
        return false;
      }
    }

    return allowed;
  }

  /**
   * Total elapsed duration of the archived run in milliseconds.
   * @returns {number}
   */
  get durationMs() {
    return Math.max(0, (this.endedAt || 0) - (this.startedAt || 0));
  }

  /**
   * Human-readable duration string.
   * @returns {string}
   */
  get formattedDuration() {
    return formatDuration(this.durationMs);
  }

  /**
   * Whether this archive represents a Session Archive (vs. an individual Stage Archive).
   * @returns {boolean}
   */
  get isSessionArchive() {
    return this.archiveKind === "session";
  }

  /**
   * Number of captured chat message snapshots.
   * @returns {number}
   */
  get messageCount() {
    return Array.isArray(this.messages) ? this.messages.length : 0;
  }

  /**
   * Sorted list of attendees with precomputed active duration fields.
   * @returns {Array<object>}
   */
  get attendeeList() {
    const map = this.attendees ?? {};
    return Object.values(map)
      .filter((entry) => entry && typeof entry === "object")
      .map((entry) => {
        const activeMs = computeAttendeeDurationMs(entry.intervals, this.endedAt || entry.lastSeenAt || this.startedAt);
        return {
          ...entry,
          activeMs,
          formattedActiveTime: formatDuration(activeMs)
        };
      })
      .sort((a, b) => {
        if (Boolean(a.isGM) !== Boolean(b.isGM)) return a.isGM ? -1 : 1;
        return String(a.name ?? "").localeCompare(String(b.name ?? ""));
      });
  }
}
