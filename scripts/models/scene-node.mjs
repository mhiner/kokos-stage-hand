/**
 * @file Data model (`SceneNodeData`) for the `kokos-stage-hand.sceneNode` JournalEntryPage subtype.
 * Defines the schema for Act containers and playable Stage nodes—including hierarchy links,
 * scene/audio/spawn bindings, handouts, GM notes, live `activeRun` state, and archive links—
 * and enforces GM-only boundaries, Act invariants, legacy `"scene"` migration, and cycle-free parentage.
 */

import { MODULE_ID, NODE_TYPES, PLAYBACK_MODES } from "../constants.mjs";

/**
 * TypeDataModel for the `kokos-stage-hand.sceneNode` JournalEntryPage subtype.
 * Represents either an Act (container) or a Stage (playable node) within a Director JournalEntry.
 */
export class SceneNodeData extends foundry.abstract.TypeDataModel {
  /** @override */
  static defineSchema() {
    const fields = foundry.data.fields;

    return {
      nodeType: new fields.StringField({
        required: true,
        blank: false,
        choices: [NODE_TYPES.ACT, NODE_TYPES.STAGE],
        initial: NODE_TYPES.STAGE
      }),
      parentNodeId: new fields.StringField({
        required: false,
        nullable: true,
        blank: false,
        initial: null
      }),
      sceneUuid: new fields.DocumentUUIDField({
        required: false,
        nullable: true,
        initial: null,
        type: "Scene"
      }),
      playlistUuid: new fields.DocumentUUIDField({
        required: false,
        nullable: true,
        initial: null
      }),
      playlistPlaybackMode: new fields.StringField({
        required: true,
        blank: false,
        choices: [PLAYBACK_MODES.ONCE, PLAYBACK_MODES.LOOP],
        initial: PLAYBACK_MODES.LOOP
      }),
      playlistAutoStart: new fields.BooleanField({
        required: true,
        initial: true
      }),
      handoutUuids: new fields.ArrayField(
        new fields.DocumentUUIDField({
          required: true,
          nullable: false,
          blank: false
        }),
        { initial: () => [] }
      ),
      notes: new fields.HTMLField({
        required: false,
        blank: true,
        initial: ""
      }),
      spawnRegionUuid: new fields.DocumentUUIDField({
        required: false,
        nullable: true,
        initial: null,
        type: "Region",
        embedded: true
      }),
      autoStartCombat: new fields.BooleanField({
        required: true,
        initial: false
      }),
      activeRun: new fields.SchemaField(
        {
          runId: new fields.StringField({ required: true, blank: false }),
          startedAt: new fields.NumberField({ required: true, nullable: false, integer: true }),
          lastHeartbeatAt: new fields.NumberField({ required: false, nullable: false, integer: true, initial: 0 }),
          startMessageId: new fields.StringField({ required: false, nullable: true, blank: false, initial: null }),
          startSeq: new fields.NumberField({ required: false, nullable: false, integer: true, initial: 0 }),
          startEventId: new fields.StringField({ required: false, nullable: true, blank: false, initial: null }),
          attendees: new fields.ObjectField({ required: false, initial: () => ({}) }),
          timeline: new fields.ArrayField(new fields.ObjectField(), { required: false, initial: () => [] })
        },
        {
          required: false,
          nullable: true,
          initial: null
        }
      ),
      archivePageIds: new fields.ArrayField(
        new fields.StringField({ required: true, blank: false }),
        { initial: () => [] }
      )
    };
  }

  /**
   * Transparently migrate legacy `nodeType: "scene"` data to `"stage"` on load and update.
   * @override
   */
  static migrateData(source) {
    if (source && source.nodeType === "scene") {
      source.nodeType = NODE_TYPES.STAGE;
    }
    return super.migrateData(source);
  }

  /**
   * Enforce GM-only boundaries and Act invariants on `sceneNode` creation:
   * - Non-GM users cannot pre-populate `activeRun`, `archivePageIds`, or `notes`.
   * - Legacy `nodeType: "scene"` normalizes to `"stage"`.
   * - Acts always initialize with `autoStartCombat: false` and `activeRun: null`.
   * @override
   */
  async _preCreate(data, options, user) {
    const allowed = await super._preCreate(data, options, user);
    if (allowed === false) return false;

    const patch = {};
    if (!user?.isGM) {
      patch.activeRun = null;
      patch.archivePageIds = [];
      patch.notes = "";
    }

    const rawNodeType = this.nodeType ?? data?.system?.nodeType ?? NODE_TYPES.STAGE;
    const nodeType = rawNodeType === "scene" ? NODE_TYPES.STAGE : rawNodeType;
    if (rawNodeType === "scene") {
      patch.nodeType = NODE_TYPES.STAGE;
    }
    if (nodeType === NODE_TYPES.ACT) {
      patch.autoStartCombat = false;
      patch.activeRun = null;
    }

    if (Object.keys(patch).length > 0) {
      if (typeof this.updateSource === "function") {
        this.updateSource(patch);
      } else {
        Object.assign(this, patch);
      }
    }

    return allowed;
  }

  /**
   * Enforce model-level data integrity & GM-only boundaries on `sceneNode` updates:
   * - Non-GM users cannot mutate `activeRun`, `archivePageIds`, or `notes` (or replace/delete `system`).
   * - An active Scene cannot be converted to an Act while `activeRun` is in progress.
   * - Acts always have `autoStartCombat: false`.
   * - A node cannot be parented to itself or any descendant (cycle-free hierarchy).
   * @override
   */
  async _preUpdate(changed, options, user) {
    const allowed = await super._preUpdate(changed, options, user);
    if (allowed === false) return false;

    const isGM = Boolean(user?.isGM);
    const protectedFields = new Set(["activeRun", "archivePageIds", "notes"]);
    let strippedProtected = false;

    if (!isGM) {
      for (const key of Object.keys(changed ?? {})) {
        const normalized = key.replace(/^(-=|==)/, "");
        if (key === "==system" || key === "-=system" || (key === "system" && changed[key] === null)) {
          console.warn(`${MODULE_ID} | Blocked non-GM attempt to replace/delete sceneNode system data.`);
          return false;
        }
        if (normalized.startsWith("system.")) {
          const field = normalized.slice("system.".length).split(".")[0].replace(/^(-=|==)/, "");
          if (protectedFields.has(field)) {
            delete changed[key];
            strippedProtected = true;
          }
        }
      }
      if (changed?.system && typeof changed.system === "object") {
        for (const subKey of Object.keys(changed.system)) {
          const base = subKey.replace(/^(-=|==)/, "").split(".")[0].replace(/^(-=|==)/, "");
          if (protectedFields.has(base)) {
            delete changed.system[subKey];
            strippedProtected = true;
          }
        }
        if (Object.keys(changed.system).length === 0) {
          delete changed.system;
        }
      }
      if (strippedProtected) {
        console.warn(`${MODULE_ID} | Blocked non-GM mutation of protected sceneNode fields.`);
        if (Object.keys(changed).every((k) => k === "_id")) return false;
      }
    }

    const getIncomingField = (field) => {
      if (changed?.system && typeof changed.system === "object") {
        if (field in changed.system) return { found: true, value: changed.system[field] };
        if (`==${field}` in changed.system) return { found: true, value: changed.system[`==${field}`] };
        if (`-=${field}` in changed.system) return { found: true, value: null };
      }
      if (changed?.["==system"] && typeof changed["==system"] === "object") {
        if (field in changed["==system"]) return { found: true, value: changed["==system"][field] };
        if (`==${field}` in changed["==system"]) return { found: true, value: changed["==system"][`==${field}`] };
        if (`-=${field}` in changed["==system"]) return { found: true, value: null };
      }
      if (`system.${field}` in (changed ?? {})) {
        return { found: true, value: changed[`system.${field}`] };
      }
      if (`system.==${field}` in (changed ?? {})) {
        return { found: true, value: changed[`system.==${field}`] };
      }
      if (`system.-=${field}` in (changed ?? {})) {
        return { found: true, value: null };
      }
      return { found: false, value: undefined };
    };

    const incomingNodeType = getIncomingField("nodeType");
    const nextNodeType = incomingNodeType.found ? incomingNodeType.value : this.nodeType;

    // Prevent converting an active Stage into an Act (unless activeRun is being cleared simultaneously)
    const incomingActiveRun = getIncomingField("activeRun");
    const nextActiveRun = incomingActiveRun.found ? incomingActiveRun.value : this.activeRun;
    if (nextNodeType === NODE_TYPES.ACT && nextActiveRun !== null && nextActiveRun !== undefined) {
      const msg = (typeof game !== "undefined" && game?.i18n?.localize?.("KOKOS_STAGE_HAND.Notifications.ActiveStageToAct"))
        || "End the active stage before converting this node to an Act.";
      console.warn(`${MODULE_ID} | ${msg}`);
      if (typeof ui !== "undefined") ui.notifications?.warn(msg);
      return false;
    }

    // Acts never support Auto-Start Combat
    if (nextNodeType === NODE_TYPES.ACT) {
      const incomingCombat = getIncomingField("autoStartCombat");
      if (incomingCombat.value === true || (incomingNodeType.found && this.autoStartCombat)) {
        delete changed["system.==autoStartCombat"];
        delete changed["system.-=autoStartCombat"];
        if (changed.system && typeof changed.system === "object") {
          delete changed.system["==autoStartCombat"];
          delete changed.system["-=autoStartCombat"];
        }
        if (changed["==system"] && typeof changed["==system"] === "object") {
          delete changed["==system"]["==autoStartCombat"];
          changed["==system"].autoStartCombat = false;
        } else if (
          "system.autoStartCombat" in changed
          || (!changed.system && Object.keys(changed).some((k) => k.startsWith("system.")))
        ) {
          changed["system.autoStartCombat"] = false;
        } else {
          if (!changed.system || typeof changed.system !== "object") changed.system = {};
          changed.system.autoStartCombat = false;
        }
      }
    }

    // Prevent self-parenting and multi-node cycles (A -> B -> ... -> A)
    const incomingParent = getIncomingField("parentNodeId");
    const selfId = this.parent?.id;
    if (incomingParent.found && incomingParent.value && selfId) {
      let createsCycle = incomingParent.value === selfId;
      if (!createsCycle) {
        const journalPages = this.parent?.parent?.pages;
        if (journalPages?.get) {
          const visited = new Set([selfId]);
          let cursorId = incomingParent.value;
          while (cursorId) {
            if (visited.has(cursorId)) {
              createsCycle = cursorId === selfId;
              break;
            }
            visited.add(cursorId);
            const ancestor = journalPages.get(cursorId);
            cursorId = ancestor?.system?.parentNodeId ?? null;
          }
        }
      }

      if (createsCycle) {
        console.warn(`${MODULE_ID} | Blocked circular parentNodeId on sceneNode "${selfId}".`);
        delete changed["system.parentNodeId"];
        delete changed["system.==parentNodeId"];
        if (changed.system && typeof changed.system === "object") {
          delete changed.system.parentNodeId;
          delete changed.system["==parentNodeId"];
          if (Object.keys(changed.system).length === 0) delete changed.system;
        }
        if (changed["==system"] && typeof changed["==system"] === "object") {
          delete changed["==system"]["==parentNodeId"];
          changed["==system"].parentNodeId = this.parentNodeId ?? null;
        }
        if (Object.keys(changed).every((k) => k === "_id")) return false;
      }
    }

    return allowed;
  }

  /**
   * Whether this node currently has an active run in progress.
   * @returns {boolean}
   */
  get isActive() {
    return this.activeRun !== null;
  }
}
