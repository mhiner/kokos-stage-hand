/**
 * @file Dockable/floating ApplicationV2 Session Director tree runner (`OutlineRunnerApp`).
 * Displays a JournalEntry's Act/Scene hierarchy with live status indicators, quick Scene/Audio/
 * Handout/Archive controls, Launch/End actions, and a side-by-side GM Notes split pane supporting
 * stacked Act + Scene notes, persistent Act collapse, and guarded inline ProseMirror editing.
 */

import { HOOKS, MODULE_ID, NODE_TYPES, SETTINGS, SUBTYPES, TEMPLATES } from "../constants.mjs";
import { buildOutlineTree, endScene, findParentAct, isArchivingEnabled, launchNode,
  openHandouts, playAudioDocument, presentHandout, resolveArchivePage, resolveEffectiveNodeConfig
} from "../services/director.mjs";
import { endSession, formatSessionTimestamp, getActiveSession, startSession
} from "../services/session.mjs";
import { bindRoleButtonKeydown, findActiveRunNode, formatHandoutLabel, hasNonEmptyNotes,
  openJournalPageInSheet, resolveUuidFast } from "../services/utils.mjs";

const { ApplicationV2, DialogV2, HandlebarsApplicationMixin } = foundry.applications.api;

/**
 * Dockable/floating ApplicationV2 tree runner for Koko's Stage Hand.
 */
export class OutlineRunnerApp extends HandlebarsApplicationMixin(ApplicationV2) {
  /** @type {OutlineRunnerApp | null} */
  static #instance = null;

  /** @type {string} */
  #journalId = "";

  /** @type {string | null} */
  #focusedNodeId = null;

  /** @type {Set<string>} */
  #collapsedIds = new Set();

  /** @type {Set<string>} */
  #expandedHandoutIds = new Set();

  /** @type {boolean} */
  #showNotesPane = false;

  /** @type {boolean} */
  #hideActNotes = false;

  /** @type {string | null} */
  #editingNotesNodeId = null;

  /** @type {string} */
  #initialNotesHtml = "";

  /** @type {boolean} */
  #savingInlineNotes = false;

  /** @type {number} */
  #compactWidth = 460;

  /** @type {number} */
  #expandedWidth = 840;

  /** @type {Array<[string, number]>} */
  #hookIds = [];

  /** @type {string} */
  #lastSessionSignature = "";

  /** @override */
  static DEFAULT_OPTIONS = {
    id: `${MODULE_ID}-outline-runner`,
    classes: [MODULE_ID, "outline-runner"],
    tag: "section",
    window: {
      title: "KOKOS_STAGE_HAND.Runner.Title",
      icon: "fa-solid fa-masks-theater",
      resizable: true
    },
    position: {
      width: 460,
      height: 600
    },
    actions: {
      startSession: OutlineRunnerApp.#onStartSession,
      endSession: OutlineRunnerApp.#onEndSession,
      launchNode: OutlineRunnerApp.#onLaunchNode,
      endScene: OutlineRunnerApp.#onEndScene,
      endGlobalActive: OutlineRunnerApp.#onEndGlobalActive,
      openPage: OutlineRunnerApp.#onOpenPage,
      openHandouts: OutlineRunnerApp.#onOpenHandouts,
      openHandout: OutlineRunnerApp.#onOpenHandout,
      viewBoundScene: OutlineRunnerApp.#onViewBoundScene,
      toggleBoundAudio: OutlineRunnerApp.#onToggleBoundAudio,
      openFirstArchive: OutlineRunnerApp.#onOpenFirstArchive,
      toggleNotesPane: OutlineRunnerApp.#onToggleNotesPane,
      toggleActNotesCollapse: OutlineRunnerApp.#onToggleActNotesCollapse,
      showNodeNotes: OutlineRunnerApp.#onShowNodeNotes,
      editFocusedNotes: OutlineRunnerApp.#onEditFocusedNotes,
      saveInlineNotes: OutlineRunnerApp.#onSaveInlineNotes,
      cancelInlineNotes: OutlineRunnerApp.#onCancelInlineNotes,
      toggleCollapse: OutlineRunnerApp.#onToggleCollapse,
      focusNode: OutlineRunnerApp.#onFocusNode
    }
  };

  /** @override */
  static PARTS = {
    tree: {
      template: TEMPLATES.OUTLINE_RUNNER,
      scrollable: [".kt-runner-tree"]
    },
    notes: {
      template: TEMPLATES.OUTLINE_RUNNER_NOTES,
      scrollable: [
        ".kt-act-notes .kt-notes-pane-body",
        ".kt-scene-notes .kt-notes-pane-body",
        ".kt-single-notes .kt-notes-pane-body"
      ]
    }
  };

  /**
   * Open (or focus) the singleton OutlineRunnerApp, optionally switching to `journalId`.
   * @param {object} [options]
   * @param {string} [options.journalId]
   * @returns {Promise<OutlineRunnerApp | null>}
   */
  static async open({ journalId } = {}) {
    if (!game.user?.isGM) {
      ui.notifications?.warn(game.i18n.localize("KOKOS_STAGE_HAND.Notifications.GMOnly"));
      return null;
    }

    if (!this.#instance) {
      this.#instance = new this();
    }

    if (journalId) {
      const switched = await this.#instance.setJournal(journalId);
      if (!switched) {
        if (this.#instance.rendered && typeof this.#instance.bringToFront === "function") {
          this.#instance.bringToFront();
        }
        return this.#instance;
      }
    } else if (!this.#instance.#journalId) {
      const saved = game.settings.get(MODULE_ID, SETTINGS.ACTIVE_JOURNAL_ID);
      if (saved && game.journal?.get(saved)) {
        this.#instance.#journalId = saved;
      }
    }

    if (this.#instance.rendered) {
      if (typeof this.#instance.bringToFront === "function") {
        this.#instance.bringToFront();
      }
      return this.#instance;
    }

    await this.#instance.render({ force: true });
    return this.#instance;
  }

  /**
   * Select a JournalEntry to display and persist the choice in client settings.
   * Prompts before discarding unsaved inline GM notes if currently editing.
   * @param {string} journalId
   * @returns {Promise<boolean>}
   */
  async setJournal(journalId) {
    const nextId = String(journalId ?? "");
    if (nextId === this.#journalId) return true;

    const canProceed = await this.#confirmDiscardUnsavedNotes();
    if (!canProceed) return false;

    this.#journalId = nextId;
    this.#focusedNodeId = null;
    this.#editingNotesNodeId = null;
    this.#initialNotesHtml = "";
    if (game.settings?.set) {
      await game.settings.set(MODULE_ID, SETTINGS.ACTIVE_JOURNAL_ID, this.#journalId);
    }
    if (this.rendered) {
      await this.render();
    }
    return true;
  }

  /**
   * Resolve the currently selected JournalEntry (auto-selecting a Director journal if none set).
   * @returns {JournalEntry | null}
   */
  get currentJournal() {
    if (this.#journalId) {
      const existing = game.journal?.get(this.#journalId);
      if (existing) return existing;
    }
    const all = Array.from(game.journal ?? []);
    const directorJournal = all.find((j) =>
      Array.from(j.pages ?? []).some((p) => p.type === SUBTYPES.SCENE_NODE)
    );
    return directorJournal ?? all[0] ?? null;
  }

  /** @override */
  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const requestedParts = Array.isArray(options?.parts) && options.parts.length > 0
      ? options.parts
      : null;
    const needTree = !requestedParts || requestedParts.includes("tree");
    const needNotes = !requestedParts || requestedParts.includes("notes");

    const selectedJournal = this.currentJournal;
    if (selectedJournal && selectedJournal.id !== this.#journalId) {
      this.#journalId = selectedJournal.id;
    }

    const globalActiveNode = findActiveRunNode();
    let allJournals = [];
    const visibleRows = [];

    if (needTree) {
      allJournals = Array.from(game.journal ?? [])
        .map((j) => {
          const nodeCount = Array.from(j.pages ?? []).filter((p) => p.type === SUBTYPES.SCENE_NODE).length;
          return {
            id: j.id,
            name: j.name,
            nodeCount,
            hasNodes: nodeCount > 0,
            selected: selectedJournal?.id === j.id
          };
        })
        .sort((a, b) => {
          if (a.hasNodes !== b.hasNodes) return a.hasNodes ? -1 : 1;
          return a.name.localeCompare(b.name);
        });

      const { roots } = buildOutlineTree(selectedJournal);

      const walk = async (nodes) => {
        for (const node of nodes) {
          const isCollapsed = this.#collapsedIds.has(node.id);
          const effective = node.effective;
          const playlistUuid = effective.playlistUuid;
          let audioDoc = null;
          if (playlistUuid && typeof fromUuidSync === "function" && !playlistUuid.startsWith("Compendium.")) {
            try {
              audioDoc = fromUuidSync(playlistUuid);
            } catch {
              audioDoc = null;
            }
          }

          const handoutUuids = effective.handoutUuids;
          const hasMultipleHandouts = handoutUuids.length > 1;
          const showHandoutsList = hasMultipleHandouts && this.#expandedHandoutIds.has(node.id);
          let handouts = [];
          if (showHandoutsList) {
            const docs = await Promise.all(
              handoutUuids.map((uuid) => resolveUuidFast(uuid))
            );
            handouts = handoutUuids.map((uuid, i) => {
              const doc = docs[i];
              return {
                uuid,
                name: formatHandoutLabel(doc, uuid),
                missing: !doc
              };
            });
          }

          const parentAct = !node.isAct ? node.parentAct : null;
          const hasNotes = hasNonEmptyNotes(node.page?.system?.notes)
            || Boolean(parentAct && hasNonEmptyNotes(parentAct.system?.notes));
          const isAudioPlaying = Boolean(audioDoc?.playing);

          const sceneTitle = node.sceneInherited
            ? `Open Bound Scene (from ${node.sceneInheritedFrom})`
            : "Open Bound Scene";
          const audioBaseTitle = isAudioPlaying ? "Pause Bound Audio" : "Play Bound Audio";
          const audioTitle = node.playlistInherited
            ? `${audioBaseTitle} (from ${node.playlistInheritedFrom})`
            : audioBaseTitle;
          const launchTitle = node.isAct && node.firstPlayableChildName
            ? `${game.i18n.localize("KOKOS_STAGE_HAND.Runner.LaunchFirstChild")} ${node.firstPlayableChildName}`
            : game.i18n.localize("KOKOS_STAGE_HAND.Runner.LaunchNode");

          visibleRows.push({
            ...node,
            isCollapsed,
            isFocused: this.#focusedNodeId === node.id,
            isAudioPlaying,
            sceneTitle,
            audioTitle,
            launchTitle,
            hasNotes,
            hasMultipleHandouts,
            showHandoutsList,
            handouts,
            indentPx: node.depth * 18
          });
          if (!isCollapsed && node.children.length > 0) {
            await walk(node.children);
          }
        }
      };
      await walk(roots);
    }

    const notesNode = this.#showNotesPane
      ? this.#resolveNotesNode(selectedJournal, globalActiveNode, needTree ? visibleRows : null)
      : null;

    if (needTree) {
      for (const row of visibleRows) {
        row.isShowingNotes = this.#showNotesPane && notesNode?.id === row.id;
      }
    }

    let notesPane = null;
    if (needNotes && this.#showNotesPane && notesNode) {
      const TextEditorImpl = foundry.applications?.ux?.TextEditor?.implementation;
      const buildNotesSection = async (targetPage, layout = {}) => {
        const rawNotes = typeof targetPage?.system?.notes === "string" ? targetPage.system.notes : "";
        const hasNotesContent = hasNonEmptyNotes(rawNotes);
        const isEditing = Boolean(targetPage && this.#editingNotesNodeId === targetPage.id);
        const isAct = targetPage.system?.nodeType === NODE_TYPES.ACT;
        const enrichedHtml = !isEditing && hasNotesContent && TextEditorImpl?.enrichHTML
          ? await TextEditorImpl.enrichHTML(rawNotes, { secrets: true, relativeTo: targetPage })
          : rawNotes;

        return {
          id: targetPage.id,
          name: targetPage.name,
          icon: isAct ? "fa-masks-theater" : "fa-clapperboard",
          isActive: targetPage.system?.activeRun !== null && targetPage.system?.activeRun !== undefined,
          isEditing,
          hasNotes: hasNotesContent,
          rawNotes,
          enrichedHtml,
          sectionClass: layout.sectionClass ?? "",
          isCollapsed: Boolean(layout.isCollapsed) && !isEditing,
          showActCollapseToggle: Boolean(layout.showActCollapseToggle),
          showCloseButton: Boolean(layout.showCloseButton)
        };
      };

      const parentAct = notesNode.system?.nodeType !== NODE_TYPES.ACT
        ? findParentAct(notesNode)
        : null;

      if (parentAct) {
        const [actSection, sceneSection] = await Promise.all([
          buildNotesSection(parentAct, {
            sectionClass: "kt-act-notes",
            isCollapsed: this.#hideActNotes,
            showActCollapseToggle: true,
            showCloseButton: true
          }),
          buildNotesSection(notesNode, {
            sectionClass: "kt-scene-notes"
          })
        ]);
        notesPane = {
          isStacked: true,
          sections: [actSection, sceneSection]
        };
      } else {
        const single = await buildNotesSection(notesNode, {
          sectionClass: "kt-single-notes",
          showCloseButton: true
        });
        notesPane = {
          isStacked: false,
          sections: [single]
        };
      }
    }

    const rawSession = needTree ? getActiveSession() : null;
    if (needTree) {
      this.#lastSessionSignature = this.#computeSessionSignature(rawSession);
    }
    const showSessionBar = needTree ? (isArchivingEnabled() || Boolean(rawSession)) : false;

    return {
      ...context,
      journals: allJournals,
      hasJournal: Boolean(selectedJournal),
      selectedJournalName: selectedJournal?.name ?? "",
      rows: visibleRows,
      hasRows: visibleRows.length > 0,
      showSessionBar,
      activeSession: rawSession
        ? {
            startedAtLabel: formatSessionTimestamp(rawSession.startedAt)
          }
        : null,
      showNotesPane: this.#showNotesPane,
      notesPane,
      globalActive: globalActiveNode
        ? {
            name: globalActiveNode.name,
            journalName: globalActiveNode.parent?.name ?? "",
            sameJournal: globalActiveNode.parent?.id === selectedJournal?.id
          }
        : null
    };
  }

  /** @override */
  _onRender(context, options) {
    super._onRender(context, options);
    this.#registerLiveHooks();
    bindRoleButtonKeydown(this.element);

    const selectEl = this.element?.querySelector("[data-journal-select]");
    if (selectEl && !selectEl.dataset.ktBound) {
      selectEl.dataset.ktBound = "true";
      selectEl.addEventListener("change", async () => {
        const previousId = this.#journalId;
        const switched = await this.setJournal(selectEl.value);
        if (!switched) {
          selectEl.value = previousId;
        }
      });
    }

    // Bind inline ProseMirror save event and auto-focus when editing notes
    if (this.#editingNotesNodeId) {
      const pm = this.element?.querySelector('prose-mirror[name="inlineNotes"]');
      if (pm && !pm.dataset.ktBound) {
        pm.dataset.ktBound = "true";
        pm.addEventListener("save", (event) => {
          event.preventDefault();
          void this.#saveInlineNotes();
        });
        void this.#focusInlineProseMirror(pm);
      }
    }
  }

  /** @override */
  async close(options = {}) {
    if (!options?.forceDiscard) {
      const canClose = await this.#confirmDiscardUnsavedNotes();
      if (!canClose) return this;
    }
    this.#editingNotesNodeId = null;
    this.#initialNotesHtml = "";
    return await super.close(options);
  }

  /** @override */
  _onClose(options) {
    this.#unregisterLiveHooks();
    this.#editingNotesNodeId = null;
    this.#initialNotesHtml = "";
    super._onClose(options);
  }

  /**
   * Subscribe to Journal/Page/Playlist lifecycle hooks while open.
   * While inline notes editing is active, only re-render the `tree` part so unsaved ProseMirror edits are never clobbered.
   */
  #registerLiveHooks() {
    if (this.#hookIds.length > 0) return;

    const refreshTreeOnly = () => {
      if (!this.rendered) return;
      void this.render({ parts: ["tree"] });
    };

    const refresh = () => {
      if (!this.rendered) return;
      if (this.#editingNotesNodeId || !this.#showNotesPane) {
        void this.render({ parts: ["tree"] });
      } else {
        void this.render();
      }
    };

    const isRelevantPage = (page) =>
      page?.type === SUBTYPES.SCENE_NODE || page?.type === SUBTYPES.SCENE_ARCHIVE;

    const onCreatePage = (page) => {
      if (!isRelevantPage(page)) return;
      refresh();
    };

    const onUpdatePage = (page) => {
      if (this.#savingInlineNotes) return;
      if (!isRelevantPage(page)) return;
      refresh();
    };

    const onDeletePage = (page) => {
      if (!isRelevantPage(page)) return;
      if (page?.id && page.id === this.#editingNotesNodeId) {
        this.#editingNotesNodeId = null;
        this.#initialNotesHtml = "";
      }
      if (page?.id && page.id === this.#focusedNodeId) {
        this.#focusedNodeId = null;
      }
      refresh();
    };

    const onDeleteJournal = (journal) => {
      if (journal?.id && journal.id === this.#journalId) {
        this.#editingNotesNodeId = null;
        this.#initialNotesHtml = "";
        this.#focusedNodeId = null;
      }
      refresh();
    };

    const refreshOnSessionChange = () => {
      const nextSig = this.#computeSessionSignature(getActiveSession());
      if (nextSig !== this.#lastSessionSignature) {
        this.#lastSessionSignature = nextSig;
        refreshTreeOnly();
      }
    };

    const onUpdateSetting = (setting) => {
      const key = setting?.key ?? "";
      if (key === `${MODULE_ID}.${SETTINGS.ENABLE_ARCHIVING}`) {
        refreshTreeOnly();
      } else if (key === `${MODULE_ID}.${SETTINGS.ACTIVE_SESSION}`) {
        refreshOnSessionChange();
      }
    };

    const bindings = [
      ["createJournalEntryPage", onCreatePage],
      ["updateJournalEntryPage", onUpdatePage],
      ["deleteJournalEntryPage", onDeletePage],
      ["createJournalEntry", refreshTreeOnly],
      ["updateJournalEntry", refreshTreeOnly],
      ["deleteJournalEntry", onDeleteJournal],
      ["updatePlaylist", refreshTreeOnly],
      ["updatePlaylistSound", refreshTreeOnly],
      ["updateSetting", onUpdateSetting],
      [HOOKS.SESSION_STARTED, refreshOnSessionChange],
      [HOOKS.SESSION_ENDED, refreshOnSessionChange]
    ];
    for (const [name, fn] of bindings) {
      const id = Hooks.on(name, fn);
      this.#hookIds.push([name, id]);
    }
  }

  /**
   * Remove all live hooks when the runner closes.
   */
  #unregisterLiveHooks() {
    for (const [name, id] of this.#hookIds) {
      Hooks.off(name, id);
    }
    this.#hookIds = [];
  }

  /**
   * Resolve a sceneNode page by ID from the currently selected JournalEntry.
   * @param {string | undefined} nodeId
   * @returns {JournalEntryPage | null}
   */
  #getNodePage(nodeId) {
    if (!nodeId) return null;
    const page = this.currentJournal?.pages?.get(nodeId) ?? null;
    return page?.type === SUBTYPES.SCENE_NODE ? page : null;
  }

  /**
   * Compute a stable signature for the active Session's UI-visible state (`sessionId:startedAt`).
   * @param {object | null | undefined} rawSession
   * @returns {string}
   */
  #computeSessionSignature(rawSession) {
    if (!rawSession || typeof rawSession !== "object") return "";
    return `${rawSession.sessionId ?? ""}:${rawSession.startedAt ?? 0}`;
  }

  /** @this {OutlineRunnerApp} */
  static async #onStartSession() {
    const started = await startSession();
    if (!started) return;
    const nextSig = this.#computeSessionSignature(getActiveSession());
    if (nextSig !== this.#lastSessionSignature) {
      this.#lastSessionSignature = nextSig;
      await this.render({ parts: ["tree"] });
    }
  }

  /** @this {OutlineRunnerApp} */
  static async #onEndSession() {
    const ended = await endSession();
    if (!ended) return;
    const nextSig = this.#computeSessionSignature(getActiveSession());
    if (nextSig !== this.#lastSessionSignature) {
      this.#lastSessionSignature = nextSig;
      await this.render({ parts: ["tree"] });
    }
  }

  /** @this {OutlineRunnerApp} */
  static async #onLaunchNode(_event, target) {
    const nodePage = this.#getNodePage(target.dataset.nodeId);
    if (!nodePage) return;
    if (this.#editingNotesNodeId) {
      const canProceed = await this.#confirmDiscardUnsavedNotes();
      if (!canProceed) return;
      await this.render({ parts: ["notes"] });
    }
    const run = await launchNode(nodePage);
    if (run) {
      const launchedNode = findActiveRunNode();
      this.#focusedNodeId = launchedNode?.id ?? nodePage.id;
      await this.render();
    }
  }

  /** @this {OutlineRunnerApp} */
  static async #onEndScene(_event, target) {
    const nodePage = this.#getNodePage(target.dataset.nodeId);
    if (!nodePage) return;
    if (this.#editingNotesNodeId) {
      const canProceed = await this.#confirmDiscardUnsavedNotes();
      if (!canProceed) return;
      await this.render({ parts: ["notes"] });
    }
    const result = await endScene(nodePage);
    if (result) {
      this.#focusedNodeId = result.nextNode?.id ?? null;
      await this.render();
    }
  }

  /** @this {OutlineRunnerApp} */
  static async #onEndGlobalActive() {
    const activeNode = findActiveRunNode();
    if (!activeNode) return;
    if (this.#editingNotesNodeId) {
      const canProceed = await this.#confirmDiscardUnsavedNotes();
      if (!canProceed) return;
      await this.render({ parts: ["notes"] });
    }
    const result = await endScene(activeNode);
    if (result) {
      if (activeNode.parent?.id === this.currentJournal?.id) {
        this.#focusedNodeId = result.nextNode?.id ?? null;
      }
      await this.render();
    }
  }

  /** @this {OutlineRunnerApp} */
  static async #onOpenPage(_event, target) {
    const nodePage = this.#getNodePage(target.dataset.nodeId);
    if (!nodePage) return;
    await openJournalPageInSheet(nodePage);
  }

  /** @this {OutlineRunnerApp} */
  static async #onOpenHandouts(_event, target) {
    const nodePage = this.#getNodePage(target.dataset.nodeId);
    if (!nodePage) return;

    const uuids = Array.isArray(nodePage.system?.handoutUuids) ? nodePage.system.handoutUuids : [];
    if (uuids.length > 1) {
      if (this.#expandedHandoutIds.has(nodePage.id)) {
        this.#expandedHandoutIds.delete(nodePage.id);
      } else {
        this.#expandedHandoutIds.add(nodePage.id);
      }
      await this.render({ parts: ["tree"] });
      return;
    }

    await openHandouts(nodePage);
  }

  /** @this {OutlineRunnerApp} */
  static async #onOpenHandout(_event, target) {
    const uuid = target.dataset.uuid;
    if (!uuid) return;
    const doc = await fromUuid(uuid).catch(() => null);
    if (!doc) {
      ui.notifications?.warn(`Handout not found: ${uuid}`);
      return;
    }
    await presentHandout(doc);
  }

  /** @this {OutlineRunnerApp} */
  static async #onViewBoundScene(_event, target) {
    const nodePage = this.#getNodePage(target.dataset.nodeId);
    const uuid = nodePage ? resolveEffectiveNodeConfig(nodePage).sceneUuid : null;
    if (!uuid) return;

    const scene = await fromUuid(uuid).catch(() => null);
    if (!scene || scene.documentName !== "Scene") {
      ui.notifications?.warn(game.i18n.localize("KOKOS_STAGE_HAND.Notifications.SceneMissing"));
      return;
    }
    await scene.view();
  }

  /** @this {OutlineRunnerApp} */
  static async #onToggleBoundAudio(_event, target) {
    if (!game.user?.isGM) return;
    const nodePage = this.#getNodePage(target.dataset.nodeId);
    const effective = nodePage ? resolveEffectiveNodeConfig(nodePage) : null;
    const uuid = effective?.playlistUuid ?? null;
    if (!uuid) return;

    const doc = await fromUuid(uuid).catch(() => null);
    if (!doc) {
      ui.notifications?.warn(game.i18n.localize("KOKOS_STAGE_HAND.Notifications.PlaylistMissing"));
      return;
    }

    if (doc.documentName === "PlaylistSound") {
      if (doc.playing) {
        const pausedTime = Number(doc.sound?.currentTime) || 0;
        await doc.update({ playing: false, pausedTime });
      } else {
        await playAudioDocument(doc, { playbackMode: effective.playlistPlaybackMode });
      }
      return;
    }

    if (doc.documentName === "Playlist") {
      if (doc.playing) {
        const playingSounds = Array.from(doc.sounds ?? []).filter((s) => s.playing);
        if (playingSounds.length > 0) {
          await doc.updateEmbeddedDocuments(
            "PlaylistSound",
            playingSounds.map((s) => ({
              _id: s.id,
              playing: false,
              pausedTime: Number(s.sound?.currentTime) || 0
            }))
          );
          if (doc.playing) {
            await doc.update({ playing: false });
          }
        } else {
          await doc.stopAll();
        }
      } else {
        await playAudioDocument(doc, {
          playbackMode: effective.playlistPlaybackMode,
          resumePaused: true
        });
      }
    }
  }

  /** @this {OutlineRunnerApp} */
  static async #onOpenFirstArchive(_event, target) {
    const nodePage = this.#getNodePage(target.dataset.nodeId);
    if (!nodePage) return;

    const archiveRefs = Array.isArray(nodePage.system?.archivePageIds)
      ? nodePage.system.archivePageIds
      : [];

    let firstArchive = null;
    for (const ref of archiveRefs) {
      firstArchive = await resolveArchivePage(nodePage, ref);
      if (firstArchive) break;
    }

    if (!firstArchive) return;
    await openJournalPageInSheet(firstArchive);
  }

  /**
   * Resolve which node's GM notes should currently populate the notes pane.
   * @param {JournalEntry | null} selectedJournal
   * @param {JournalEntryPage | null} globalActiveNode
   * @param {Array<object>} [visibleRows]
   * @returns {JournalEntryPage | null}
   */
  #resolveNotesNode(selectedJournal, globalActiveNode, visibleRows = null) {
    let notesNode = this.#getNodePage(this.#focusedNodeId);
    if (!notesNode && globalActiveNode?.parent?.id === selectedJournal?.id) {
      notesNode = globalActiveNode;
    }
    if (!notesNode) {
      const rows = visibleRows ?? buildOutlineTree(selectedJournal).flat;
      if (rows.length > 0) notesNode = rows[0].page;
    }
    return notesNode;
  }

  /**
   * Check whether the inline GM Notes editor has unsaved changes; if so, prompt before discarding.
   * @returns {Promise<boolean>} True if safe to proceed (no unsaved changes or user confirmed discard).
   */
  async #confirmDiscardUnsavedNotes() {
    if (!this.#editingNotesNodeId) return true;

    const pm = this.element?.querySelector('prose-mirror[name="inlineNotes"]');
    const currentValue = typeof pm?.value === "string" ? pm.value : this.#initialNotesHtml;
    if (currentValue === this.#initialNotesHtml) {
      this.#editingNotesNodeId = null;
      this.#initialNotesHtml = "";
      return true;
    }

    const discard = await DialogV2.confirm({
      window: { title: game.i18n.localize("KOKOS_STAGE_HAND.Dialogs.UnsavedNotesTitle") },
      content: `<p>${game.i18n.localize("KOKOS_STAGE_HAND.Dialogs.UnsavedNotesPrompt")}</p>`,
      rejectClose: false,
      modal: true
    });

    if (discard) {
      this.#editingNotesNodeId = null;
      this.#initialNotesHtml = "";
      return true;
    }
    return false;
  }

  /**
   * Focus the inline `<prose-mirror>` editor once its contenteditable view mounts.
   * @param {HTMLElement} pm
   */
  async #focusInlineProseMirror(pm) {
    if (!pm || !pm.isConnected || !this.#editingNotesNodeId) return;
    let editable = pm.querySelector('.ProseMirror[contenteditable="true"], .ProseMirror');
    const deadline = Date.now() + 600;
    while (!editable && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (!pm.isConnected || !this.#editingNotesNodeId) return;
      editable = pm.querySelector('.ProseMirror[contenteditable="true"], .ProseMirror');
    }
    if (!editable || !pm.isConnected || !this.#editingNotesNodeId) return;
    editable.focus();

    try {
      const selection = window.getSelection?.();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(editable);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } catch {
      // Best-effort caret placement
    }
  }

  /**
   * Persist the inline `<prose-mirror>` editor's HTML to `system.notes` and return the pane to view mode.
   * Returns `true` on success and `false` on error (preserving edit mode without throwing unhandled rejections).
   * @returns {Promise<boolean>}
   */
  async #saveInlineNotes() {
    if (!game.user?.isGM) return false;
    if (this.#savingInlineNotes) return false;
    const nodeId = this.#editingNotesNodeId;
    if (!nodeId) return false;

    const nodePage = this.#getNodePage(nodeId);
    const pm = this.element?.querySelector('prose-mirror[name="inlineNotes"]');
    const html = typeof pm?.value === "string" ? pm.value : this.#initialNotesHtml;

    if (nodePage) {
      this.#savingInlineNotes = true;
      try {
        await nodePage.update({ "system.notes": html });
      } catch (err) {
        console.warn(`${MODULE_ID} | Failed to save inline GM notes:`, err);
        ui.notifications?.error?.("Failed to save GM Notes.");
        return false;
      } finally {
        this.#savingInlineNotes = false;
      }
    }

    this.#editingNotesNodeId = null;
    this.#initialNotesHtml = "";
    await this.render();
    return true;
  }

  /**
   * Open the side-by-side GM Notes pane and widen the window.
   */
  async #openNotesPane() {
    const currentWidth = Number(this.position?.width);
    if (Number.isFinite(currentWidth) && currentWidth > 200) {
      this.#compactWidth = currentWidth;
    }
    this.#showNotesPane = true;
    await this.render();
    if (typeof this.setPosition === "function") {
      this.setPosition({ width: Math.max(this.#expandedWidth, this.#compactWidth + 320) });
    }
  }

  /**
   * Close the side-by-side GM Notes pane and restore the compact window width.
   */
  async #closeNotesPane() {
    const canProceed = await this.#confirmDiscardUnsavedNotes();
    if (!canProceed) return;

    const currentWidth = Number(this.position?.width);
    if (Number.isFinite(currentWidth) && currentWidth > 500) {
      this.#expandedWidth = currentWidth;
    }
    this.#showNotesPane = false;
    await this.render();
    if (typeof this.setPosition === "function") {
      this.setPosition({ width: this.#compactWidth });
    }
  }

  /** @this {OutlineRunnerApp} */
  static async #onToggleNotesPane() {
    if (this.#showNotesPane) {
      await this.#closeNotesPane();
    } else {
      await this.#openNotesPane();
    }
  }

  /** @this {OutlineRunnerApp} */
  static async #onToggleActNotesCollapse() {
    if (this.#editingNotesNodeId) {
      const canProceed = await this.#confirmDiscardUnsavedNotes();
      if (!canProceed) return;
    }
    this.#hideActNotes = !this.#hideActNotes;
    await this.render({ parts: ["notes"] });
  }

  /** @this {OutlineRunnerApp} */
  static async #onShowNodeNotes(_event, target) {
    const nodeId = target.dataset.nodeId;
    if (!nodeId) return;

    if (this.#showNotesPane) {
      const currentNotesNode = this.#resolveNotesNode(this.currentJournal, findActiveRunNode());
      if (currentNotesNode?.id === nodeId) {
        await this.#closeNotesPane();
        return;
      }
    }

    if (this.#editingNotesNodeId) {
      const canProceed = await this.#confirmDiscardUnsavedNotes();
      if (!canProceed) return;
    }

    this.#focusedNodeId = nodeId;
    if (!this.#showNotesPane) {
      await this.#openNotesPane();
      return;
    }
    await this.render();
  }

  /** @this {OutlineRunnerApp} */
  static async #onEditFocusedNotes(_event, target) {
    if (!game.user?.isGM) return;
    const nodePage = this.#getNodePage(target.dataset.nodeId);
    if (!nodePage) return;

    if (this.#editingNotesNodeId && this.#editingNotesNodeId !== nodePage.id) {
      const canProceed = await this.#confirmDiscardUnsavedNotes();
      if (!canProceed) return;
    }

    const currentNotesNode = this.#resolveNotesNode(this.currentJournal, findActiveRunNode());
    const currentParentAct = currentNotesNode && currentNotesNode.system?.nodeType !== NODE_TYPES.ACT
      ? findParentAct(currentNotesNode)
      : null;

    if (this.#showNotesPane && currentParentAct?.id === nodePage.id) {
      // Editing parent Act notes from a stacked Scene view: keep Scene focused below and expand Act notes
      this.#focusedNodeId = currentNotesNode.id;
      this.#hideActNotes = false;
    } else {
      this.#focusedNodeId = nodePage.id;
    }

    this.#editingNotesNodeId = nodePage.id;
    this.#initialNotesHtml = typeof nodePage.system?.notes === "string" ? nodePage.system.notes : "";
    if (!this.#showNotesPane) {
      await this.#openNotesPane();
      return;
    }
    await this.render({ parts: ["notes"] });
  }

  /** @this {OutlineRunnerApp} */
  static async #onSaveInlineNotes() {
    return await this.#saveInlineNotes();
  }

  /** @this {OutlineRunnerApp} */
  static async #onCancelInlineNotes() {
    const canProceed = await this.#confirmDiscardUnsavedNotes();
    if (!canProceed) return;
    await this.render({ parts: ["notes"] });
  }

  /** @this {OutlineRunnerApp} */
  static async #onToggleCollapse(_event, target) {
    const nodeId = target.dataset.nodeId;
    if (!nodeId) return;
    if (this.#collapsedIds.has(nodeId)) {
      this.#collapsedIds.delete(nodeId);
    } else {
      this.#collapsedIds.add(nodeId);
    }
    await this.render({ parts: ["tree"] });
  }

  /** @this {OutlineRunnerApp} */
  static async #onFocusNode(_event, target) {
    const nodeId = target.dataset.nodeId;
    if (!nodeId || nodeId === this.#focusedNodeId) return;
    if (this.#editingNotesNodeId) {
      const canProceed = await this.#confirmDiscardUnsavedNotes();
      if (!canProceed) return;
    }
    this.#focusedNodeId = nodeId;
    await this.render();
  }
}
