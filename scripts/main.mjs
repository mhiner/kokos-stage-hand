/**
 * @file Module entrypoint and Foundry VTT v13+ lifecycle registration for Koko's Stage Hand.
 * Registers custom JournalEntryPage data models, DocumentSheetV2 sheets, templates, settings,
 * GM keybindings, Scene Controls and Journal header entry points, live presence/heartbeat hooks,
 * stale-run crash recovery, and the public `game.modules.get("kokos-stage-hand").api` namespace.
 */

import { OutlineRunnerApp } from "./apps/outline-runner.mjs";
import { SceneArchiveSheet } from "./apps/scene-archive-sheet.mjs";
import { SceneNodeSheet } from "./apps/scene-node-sheet.mjs";
import {
  DEFAULT_ARCHIVE_COMPENDIUM_NAME,
  HEARTBEAT_INTERVAL_MS,
  HOOKS,
  KEYBINDINGS,
  MODULE_ID,
  NODE_TYPES,
  PLAYBACK_MODES,
  SETTINGS,
  SUBTYPES,
  TEMPLATES
} from "./constants.mjs";
import { SceneArchiveData } from "./models/scene-archive.mjs";
import { SceneNodeData } from "./models/scene-node.mjs";
import * as director from "./services/director.mjs";
import * as exporter from "./services/exporter.mjs";
import * as presence from "./services/presence.mjs";
import * as session from "./services/session.mjs";
import * as timeline from "./services/timeline.mjs";
import { relocatePageHeaderEditControl } from "./services/utils.mjs";

Hooks.once("init", () => {
  console.log(`${MODULE_ID} | Initializing Koko's Stage Hand`);

  // Register custom JournalEntryPage TypeDataModels
  Object.assign(CONFIG.JournalEntryPage.dataModels, {
    [SUBTYPES.SCENE_NODE]: SceneNodeData,
    [SUBTYPES.SCENE_ARCHIVE]: SceneArchiveData
  });

  // Register DocumentSheetV2 page sheets
  const { DocumentSheetConfig } = foundry.applications.apps;
  DocumentSheetConfig.registerSheet(JournalEntryPage, MODULE_ID, SceneNodeSheet, {
    types: [SUBTYPES.SCENE_NODE],
    makeDefault: true,
    label: "KOKOS_STAGE_HAND.SceneNode.Label"
  });
  DocumentSheetConfig.registerSheet(JournalEntryPage, MODULE_ID, SceneArchiveSheet, {
    types: [SUBTYPES.SCENE_ARCHIVE],
    makeDefault: true,
    label: "KOKOS_STAGE_HAND.SceneArchive.Label"
  });

  // Preload Handlebars templates
  foundry.applications.handlebars.loadTemplates([
    TEMPLATES.OUTLINE_RUNNER,
    TEMPLATES.OUTLINE_RUNNER_NOTES,
    TEMPLATES.SCENE_NODE_SHEET,
    TEMPLATES.ARCHIVE_HEADER,
    TEMPLATES.ARCHIVE_LOG
  ]).catch((err) => {
    console.warn(`${MODULE_ID} | Failed to preload Handlebars templates:`, err);
  });

  // Client setting remembering the last JournalEntry opened in OutlineRunnerApp
  game.settings.register(MODULE_ID, SETTINGS.ACTIVE_JOURNAL_ID, {
    name: "KOKOS_STAGE_HAND.Settings.ActiveJournalId.Name",
    hint: "KOKOS_STAGE_HAND.Settings.ActiveJournalId.Hint",
    scope: "client",
    config: false,
    type: String,
    default: ""
  });

  // World settings for Scene Archive creation and target Compendium name
  game.settings.register(MODULE_ID, SETTINGS.ENABLE_ARCHIVING, {
    name: "KOKOS_STAGE_HAND.Settings.EnableArchiving.Name",
    hint: "KOKOS_STAGE_HAND.Settings.EnableArchiving.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  game.settings.register(MODULE_ID, SETTINGS.ARCHIVE_COMPENDIUM_NAME, {
    name: "KOKOS_STAGE_HAND.Settings.ArchiveCompendiumName.Name",
    hint: "KOKOS_STAGE_HAND.Settings.ArchiveCompendiumName.Hint",
    scope: "world",
    config: true,
    type: String,
    default: DEFAULT_ARCHIVE_COMPENDIUM_NAME
  });

  game.settings.register(MODULE_ID, SETTINGS.CREATE_SEPARATE_STAGE_ARCHIVES, {
    name: "KOKOS_STAGE_HAND.Settings.CreateSeparateStageArchives.Name",
    hint: "KOKOS_STAGE_HAND.Settings.CreateSeparateStageArchives.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  });

  game.settings.register(MODULE_ID, SETTINGS.AUTO_START_SESSION_ON_PLAYER, {
    name: "KOKOS_STAGE_HAND.Settings.AutoStartSessionOnPlayer.Name",
    hint: "KOKOS_STAGE_HAND.Settings.AutoStartSessionOnPlayer.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  });

  // Hidden world setting storing lightweight active session metadata (no raw chat messages)
  game.settings.register(MODULE_ID, SETTINGS.ACTIVE_SESSION, {
    scope: "world",
    config: false,
    type: Object,
    default: null
  });

  // GM-only keybinding to launch/focus the Stage Runner (default: Alt/Option + Shift + T)
  const { MODIFIER_KEYS } = foundry.helpers.interaction.KeyboardManager;
  game.keybindings.register(MODULE_ID, KEYBINDINGS.OPEN_RUNNER, {
    name: "KOKOS_STAGE_HAND.Keybindings.OpenRunner.Name",
    hint: "KOKOS_STAGE_HAND.Keybindings.OpenRunner.Hint",
    editable: [
      {
        key: "KeyT",
        modifiers: [MODIFIER_KEYS.ALT, MODIFIER_KEYS.SHIFT]
      }
    ],
    restricted: true,
    precedence: CONST.KEYBINDING_PRECEDENCE.NORMAL,
    onDown: () => {
      void OutlineRunnerApp.open();
      return true;
    }
  });

  // Register primary Session recorder callbacks (keeps 0 circular deps)
  director.registerSessionHooks({
    ensureSessionForStage: session.ensureSessionForStage,
    recordStageEvents: session.recordSessionTimelineEvents,
    flushAndSnapshotSession: session.flushAndSnapshotSession,
    onStageEnded: session.onStageEnded,
    shouldCreatePerStageArchive: session.isSeparateStageArchivesEnabled
  });
  timeline.registerSessionTimelineSink(session.recordSessionTimelineEvents);

  // Expose public module API namespace
  const module = game.modules.get(MODULE_ID);
  if (module) {
    module.api = {
      MODULE_ID,
      SUBTYPES,
      NODE_TYPES,
      PLAYBACK_MODES,
      HOOKS,
      SETTINGS,
      HEARTBEAT_INTERVAL_MS,
      TEMPLATES,
      models: {
        SceneNodeData,
        SceneArchiveData
      },
      sheets: {
        SceneNodeSheet,
        SceneArchiveSheet
      },
      apps: {
        OutlineRunnerApp
      },
      director,
      presence,
      session,
      timeline,
      exporter,
      addTimelineEntry: timeline.addTimelineEntry,
      openRunner: (options) => OutlineRunnerApp.open(options)
    };
  }
});

// GM-only live presence tracking, auto-start & multi-GM session heartbeat reconciliation
Hooks.on("userConnected", (user, connected) => {
  if (!game.user?.isGM) return;
  session.handleSessionUserConnected(user, connected).catch((err) => {
    console.warn(`${MODULE_ID} | userConnected handler failed:`, err);
  });
});

// Synchronize authoritative GM heartbeat when another GM starts or ends a Session interactively
Hooks.on("updateSetting", (setting) => {
  if (!game.user?.isGM) return;
  if (setting?.key === `${MODULE_ID}.${SETTINGS.ACTIVE_SESSION}`) {
    session.reconcileSessionHeartbeat();
  }
});

Hooks.once("ready", () => {
  if (!game.user?.isGM) return;
  session.registerSessionUnloadFlush();
  timeline.registerTimelineHooks();
  (async () => {
    let recoveryAction = "none";
    let recoveryFailed = false;
    try {
      const recovery = await session.recoverActiveSession();
      recoveryAction = recovery?.action ?? "none";
    } catch (err) {
      recoveryFailed = true;
      console.warn(`${MODULE_ID} | Session recovery failed:`, err);
    }
    session.reconcileSessionHeartbeat();
    // Only auto-start when there was no prior unclosed session to recover (respects "End Previous")
    if (!recoveryFailed && recoveryAction === "none") {
      try {
        await session.maybeAutoStartSession();
      } catch (err) {
        console.warn(`${MODULE_ID} | Auto-start session check failed:`, err);
      }
    }
  })();
});

// Entry Point 1: Scene Controls button under Notes tool group (Foundry v13+ keyed Record format)
Hooks.on("getSceneControlButtons", (controls) => {
  if (!game.user?.isGM) return;
  const notesControl = controls?.notes;
  if (!notesControl?.tools || typeof notesControl.tools !== "object") return;

  const existingOrders = Object.values(notesControl.tools)
    .map((t) => Number(t?.order) || 0);
  const nextOrder = existingOrders.length > 0 ? Math.max(...existingOrders) + 1 : 10;

  notesControl.tools[MODULE_ID] = {
    name: MODULE_ID,
    order: nextOrder,
    title: "KOKOS_STAGE_HAND.Runner.OpenTool",
    icon: "fa-solid fa-masks-theater",
    visible: true,
    button: true,
    onChange: () => {
      void OutlineRunnerApp.open();
    }
  };
});

// Entry Point 2: Header control button on world JournalEntrySheet (Foundry v13+ AppV2 hook)
Hooks.on("getHeaderControlsJournalEntrySheet", (app, controls) => {
  if (!game.user?.isGM) return;
  if (app.document?.pack) return;
  const action = "kokosStageHandOpenRunner";
  if (controls.some((c) => c.action === action)) return;

  controls.push({
    icon: "fa-solid fa-masks-theater",
    label: "KOKOS_STAGE_HAND.Runner.OpenTool",
    action,
    onClick: () => {
      void OutlineRunnerApp.open({ journalId: app.document?.id });
    }
  });
});

// Relocate Foundry's page hover Edit control into the page title header for Koko's Stage Hand pages
Hooks.on("renderJournalEntrySheet", (_app, element) => {
  if (!(element instanceof HTMLElement)) return;
  const ktPages = element.querySelectorAll(`.journal-entry-page.${MODULE_ID}`);
  for (const pageEl of ktPages) {
    relocatePageHeaderEditControl(pageEl);
  }
});
