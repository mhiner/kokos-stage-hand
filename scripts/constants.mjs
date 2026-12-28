/**
 * @file Shared module constants for Koko's Stage Hand.
 * Centralizes immutable identifiers for custom JournalEntryPage subtypes, node types,
 * lifecycle hooks, client/world settings, keybindings, heartbeat timing, and Handlebars templates.
 */

export const MODULE_ID = "kokos-stage-hand";

export const SUBTYPES = Object.freeze({
  SCENE_NODE: `${MODULE_ID}.sceneNode`,
  SCENE_ARCHIVE: `${MODULE_ID}.sceneArchive`
});

export const NODE_TYPES = Object.freeze({
  ACT: "act",
  STAGE: "stage"
});

export const PLAYBACK_MODES = Object.freeze({
  ONCE: "once",
  LOOP: "loop"
});

export const HOOKS = Object.freeze({
  PRE_LAUNCH_NODE: `${MODULE_ID}.preLaunchNode`,
  LAUNCH_NODE: `${MODULE_ID}.launchNode`,
  PRE_END_NODE: `${MODULE_ID}.preEndNode`,
  END_NODE: `${MODULE_ID}.endNode`,
  ARCHIVE_SCENE: `${MODULE_ID}.archiveScene`,
  ADD_TIMELINE_ENTRY: `${MODULE_ID}.addTimelineEntry`,
  SESSION_STARTED: `${MODULE_ID}.sessionStarted`,
  SESSION_ENDED: `${MODULE_ID}.sessionEnded`
});

export const SETTINGS = Object.freeze({
  ACTIVE_JOURNAL_ID: "activeJournalId",
  ENABLE_ARCHIVING: "enableArchiving",
  ARCHIVE_COMPENDIUM_NAME: "archiveCompendiumName",
  CREATE_SEPARATE_STAGE_ARCHIVES: "createSeparateStageArchives",
  AUTO_START_SESSION_ON_PLAYER: "autoStartSessionOnPlayer",
  ACTIVE_SESSION: "activeSession"
});

export const DEFAULT_ARCHIVE_COMPENDIUM_NAME = "Scene Archives";

export const KEYBINDINGS = Object.freeze({
  OPEN_RUNNER: "openOutlineRunner"
});

export const HEARTBEAT_INTERVAL_MS = 60_000;

export const TEMPLATES = Object.freeze({
  OUTLINE_RUNNER: `modules/${MODULE_ID}/templates/outline-runner.hbs`,
  OUTLINE_RUNNER_NOTES: `modules/${MODULE_ID}/templates/outline-runner-notes.hbs`,
  SCENE_NODE_SHEET: `modules/${MODULE_ID}/templates/scene-node-sheet.hbs`,
  ARCHIVE_HEADER: `modules/${MODULE_ID}/templates/archive-header.hbs`,
  ARCHIVE_LOG: `modules/${MODULE_ID}/templates/archive-log.hbs`
});
