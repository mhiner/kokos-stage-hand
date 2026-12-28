/**
 * @file DocumentSheetV2 authoring and view sheet (`SceneNodeSheet`) for `sceneNode` pages.
 * Renders inherited Act defaults and provenance badges, cycle-safe parent selection, Scene/Playlist/
 * Region pickers, dynamic Act/Stage guidance, handout management (preserving unsaved form fields),
 * GM-only notes, child stage creation, and linked Compendium archive navigation.
 */

import { MODULE_ID, NODE_TYPES, PLAYBACK_MODES, SUBTYPES, TEMPLATES } from "../constants.mjs";
import { resolveArchivePage, resolveEffectiveNodeConfig, resolveInheritedActDefaults } from "../services/director.mjs";
import { bindRoleButtonKeydown, canUserViewDocument, formatHandoutLabel, isRawMessageVisibleToUser,
  openJournalPageInSheet, relocatePageHeaderEditControl, resolveUuidFast } from "../services/utils.mjs";

const { JournalEntryPageHandlebarsSheet } = foundry.applications.sheets.journal;

/**
 * Compute all descendant sceneNode IDs of `pageId` within a JournalEntry to prevent circular parent links.
 * @param {JournalEntry | null | undefined} journal
 * @param {string} pageId
 * @returns {Set<string>}
 */
export function collectDescendantNodeIds(journal, pageId) {
  const forbidden = new Set();
  if (!pageId) return forbidden;
  forbidden.add(pageId);

  const pages = journal?.pages ? Array.from(journal.pages) : [];
  const childrenByParent = new Map();
  for (const page of pages) {
    if (page.type !== SUBTYPES.SCENE_NODE) continue;
    const pid = page.system?.parentNodeId;
    if (!pid) continue;
    if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
    childrenByParent.get(pid).push(page.id);
  }

  const queue = [pageId];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const childId of childrenByParent.get(current) ?? []) {
      if (!forbidden.has(childId)) {
        forbidden.add(childId);
        queue.push(childId);
      }
    }
  }
  return forbidden;
}

/**
 * DocumentSheetV2 (JournalEntryPageHandlebarsSheet) for authoring and viewing `kokos-stage-hand.sceneNode` pages.
 */
export class SceneNodeSheet extends JournalEntryPageHandlebarsSheet {
  /** @override */
  static DEFAULT_OPTIONS = {
    classes: [MODULE_ID, "scene-node-sheet"],
    viewClasses: [MODULE_ID, "kt-page-view"],
    window: {
      resizable: true
    },
    position: {
      width: 640,
      height: 680
    },
    actions: {
      addChildScene: SceneNodeSheet.#onAddChildScene,
      addHandout: SceneNodeSheet.#onAddHandout,
      removeHandout: SceneNodeSheet.#onRemoveHandout,
      openArchive: SceneNodeSheet.#onOpenArchive,
      openLinkedDocument: SceneNodeSheet.#onOpenLinkedDocument
    }
  };

  /** @override */
  static VIEW_PARTS = {
    ...(JournalEntryPageHandlebarsSheet.VIEW_PARTS?.header
      ? { header: JournalEntryPageHandlebarsSheet.VIEW_PARTS.header }
      : {}),
    content: {
      template: TEMPLATES.SCENE_NODE_SHEET
    }
  };

  /** @override */
  static EDIT_PARTS = {
    ...(JournalEntryPageHandlebarsSheet.EDIT_PARTS?.header
      ? { header: JournalEntryPageHandlebarsSheet.EDIT_PARTS.header }
      : {}),
    content: {
      template: TEMPLATES.SCENE_NODE_SHEET,
      scrollable: [""]
    },
    ...(JournalEntryPageHandlebarsSheet.EDIT_PARTS?.footer
      ? { footer: JournalEntryPageHandlebarsSheet.EDIT_PARTS.footer }
      : {})
  };

  /** @override */
  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const page = this.document;
    const system = page.system;
    const journal = page.parent;
    const isEdit = !this.isView;
    const isGM = Boolean(game.user?.isGM);

    // Parent node options (Edit mode only; excludes self, descendants, and unpermitted pages)
    let parentCandidates = [];
    if (isEdit) {
      const forbiddenParentIds = collectDescendantNodeIds(journal, page.id);
      parentCandidates = (journal?.pages ? Array.from(journal.pages) : [])
        .filter((p) => p.type === SUBTYPES.SCENE_NODE && !forbiddenParentIds.has(p.id) && (isGM || canUserViewDocument(p)))
        .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0))
        .map((p) => ({
          id: p.id,
          name: p.name,
          nodeTypeLabel: p.system.nodeType === NODE_TYPES.ACT
            ? game.i18n.localize("KOKOS_STAGE_HAND.NodeType.Act")
            : game.i18n.localize("KOKOS_STAGE_HAND.NodeType.Stage"),
          selected: p.id === system.parentNodeId
        }));
    }

    const rawParentNodeDoc = system.parentNodeId ? journal?.pages?.get(system.parentNodeId) ?? null : null;
    const parentNodeDoc = rawParentNodeDoc && (isGM || canUserViewDocument(rawParentNodeDoc))
      ? rawParentNodeDoc
      : null;
    const isAct = system.nodeType === NODE_TYPES.ACT;
    const effective = resolveEffectiveNodeConfig(page);
    const inherited = effective.inherited;
    const canSeeSourceAct = (act) => isGM || (Boolean(act) && canUserViewDocument(act));
    const visibleSceneFrom = canSeeSourceAct(inherited.sceneFromAct) ? inherited.sceneFrom : null;
    const visiblePlaylistFrom = canSeeSourceAct(inherited.playlistFromAct) ? inherited.playlistFrom : null;
    const visibleSpawnFrom = canSeeSourceAct(inherited.spawnFromAct) ? inherited.spawnFrom : null;

    const formatPlaylistName = (doc) => {
      if (!doc) return "";
      return doc.parent?.name ? `${doc.parent.name} — ${doc.name}` : doc.name;
    };

    // Resolve bound and inherited Scene / Playlist / Region UUIDs in parallel
    // (skip shadowed inherited UUIDs in View mode since only effective values render there)
    const [
      ownBoundScene,
      inheritedSceneDoc,
      ownBoundPlaylist,
      inheritedPlaylistDoc,
      ownBoundRegion,
      inheritedRegionDoc
    ] = await Promise.all([
      resolveUuidFast(system.sceneUuid),
      (isEdit || !system.sceneUuid) && inherited.sceneUuid && inherited.sceneUuid !== system.sceneUuid
        ? resolveUuidFast(inherited.sceneUuid)
        : Promise.resolve(null),
      resolveUuidFast(system.playlistUuid),
      (isEdit || !system.playlistUuid) && inherited.playlistUuid && inherited.playlistUuid !== system.playlistUuid
        ? resolveUuidFast(inherited.playlistUuid)
        : Promise.resolve(null),
      resolveUuidFast(system.spawnRegionUuid),
      (isEdit || !system.spawnRegionUuid) && inherited.spawnRegionUuid && inherited.spawnRegionUuid !== system.spawnRegionUuid
        ? resolveUuidFast(inherited.spawnRegionUuid)
        : Promise.resolve(null)
    ]);

    const resolvedInheritedScene = inherited.sceneUuid === system.sceneUuid ? ownBoundScene : inheritedSceneDoc;
    const effectiveBoundScene = system.sceneUuid ? ownBoundScene : resolvedInheritedScene;

    const resolvedInheritedPlaylist = inherited.playlistUuid === system.playlistUuid ? ownBoundPlaylist : inheritedPlaylistDoc;
    const effectiveBoundPlaylist = system.playlistUuid ? ownBoundPlaylist : resolvedInheritedPlaylist;

    const resolvedInheritedRegion = inherited.spawnRegionUuid === system.spawnRegionUuid ? ownBoundRegion : inheritedRegionDoc;
    const effectiveBoundRegion = effective.spawnRegionUuid === system.spawnRegionUuid
      ? ownBoundRegion
      : resolvedInheritedRegion;

    // Build Edit-only dropdown collections only when rendering in Edit mode
    let sceneOptions = [];
    let playlistGroups = [];
    let customPlaylistOption = null;
    let regionOptions = [];
    let handoutGroups = [];
    let sceneNoneLabel = "— None —";
    let playlistNoneLabel = "— None —";
    let regionNoneLabel = "— None —";
    let rawInheritedRegionLabel = "";

    if (isEdit) {
      sceneOptions = Array.from(game.scenes ?? [])
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((scene) => ({
          uuid: scene.uuid,
          name: scene.name,
          selected: scene.uuid === system.sceneUuid
        }));
      if (system.sceneUuid && !sceneOptions.some((s) => s.uuid === system.sceneUuid)) {
        sceneOptions.unshift({
          uuid: system.sceneUuid,
          name: ownBoundScene?.name ? `${ownBoundScene.name} (External)` : `${system.sceneUuid} (Missing)`,
          selected: true
        });
      }
      if (visibleSceneFrom && resolvedInheritedScene?.name) {
        sceneNoneLabel = `— Inherit from ${visibleSceneFrom}: ${resolvedInheritedScene.name} —`;
      }

      playlistGroups = Array.from(game.playlists ?? [])
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((playlist) => ({
          uuid: playlist.uuid,
          name: playlist.name,
          selected: playlist.uuid === system.playlistUuid,
          sounds: Array.from(playlist.sounds ?? [])
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((sound) => ({
              uuid: sound.uuid,
              name: sound.name,
              selected: sound.uuid === system.playlistUuid
            }))
        }));
      const playlistKnown = playlistGroups.some(
        (pl) => pl.uuid === system.playlistUuid || pl.sounds.some((s) => s.uuid === system.playlistUuid)
      );
      customPlaylistOption = system.playlistUuid && !playlistKnown
        ? {
            uuid: system.playlistUuid,
            name: ownBoundPlaylist?.name ? `${ownBoundPlaylist.name} (External)` : `${system.playlistUuid} (Missing)`
          }
        : null;
      if (visiblePlaylistFrom && resolvedInheritedPlaylist) {
        playlistNoneLabel = `— Inherit from ${visiblePlaylistFrom}: ${formatPlaylistName(resolvedInheritedPlaylist)} —`;
      }

      regionOptions = effectiveBoundScene?.regions
        ? Array.from(effectiveBoundScene.regions)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((region) => ({
            uuid: region.uuid,
            name: region.name,
            selected: region.uuid === system.spawnRegionUuid
          }))
        : [];
      if (system.spawnRegionUuid && !regionOptions.some((r) => r.uuid === system.spawnRegionUuid)) {
        regionOptions.unshift({
          uuid: system.spawnRegionUuid,
          name: ownBoundRegion?.name ? `${ownBoundRegion.name} (Other Scene)` : `${system.spawnRegionUuid} (Missing)`,
          selected: true
        });
      }
      if (visibleSpawnFrom && resolvedInheritedRegion?.name) {
        regionNoneLabel = `— Inherit from ${visibleSpawnFrom}: ${resolvedInheritedRegion.name} —`;
        rawInheritedRegionLabel = regionNoneLabel;
      } else if (system.sceneUuid && system.parentNodeId) {
        // Compute parent Act's scene-matched spawn region label so clearing an overridden Scene reveals it live
        const rawInherited = resolveInheritedActDefaults({
          id: page.id,
          parent: journal,
          system: { parentNodeId: system.parentNodeId, sceneUuid: null }
        });
        if (rawInherited.spawnFrom && rawInherited.spawnRegionUuid && canSeeSourceAct(rawInherited.spawnFromAct)) {
          const rawRegionDoc = await resolveUuidFast(rawInherited.spawnRegionUuid);
          if (rawRegionDoc?.name) {
            rawInheritedRegionLabel = `— Inherit from ${rawInherited.spawnFrom}: ${rawRegionDoc.name} —`;
          }
        }
      }

      handoutGroups = isGM
        ? Array.from(game.journal ?? [])
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((entry) => ({
            uuid: entry.uuid,
            name: entry.name,
            pages: Array.from(entry.pages ?? [])
              .filter((p) => p.type !== SUBTYPES.SCENE_NODE && p.type !== SUBTYPES.SCENE_ARCHIVE)
              .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0))
              .map((p) => ({
                uuid: p.uuid,
                name: p.name
              }))
          }))
        : [];
    }

    // Resolve handouts and linked archives in parallel
    const handoutUuids = Array.isArray(system.handoutUuids) ? system.handoutUuids : [];
    const archiveRefs = Array.isArray(system.archivePageIds) ? system.archivePageIds : [];
    const [handoutDocs, archiveDocs] = await Promise.all([
      Promise.all(handoutUuids.map((uuid) => resolveUuidFast(uuid))),
      Promise.all(archiveRefs.map((ref) => resolveArchivePage(page, ref)))
    ]);

    const handouts = [];
    for (let index = 0; index < handoutUuids.length; index++) {
      const uuid = handoutUuids[index];
      const doc = handoutDocs[index];
      if (!isGM && (!doc || !canUserViewDocument(doc))) continue;
      handouts.push({
        index,
        uuid,
        name: formatHandoutLabel(doc, uuid),
        missing: !doc
      });
    }

    const archives = [];
    for (let i = 0; i < archiveRefs.length; i++) {
      const archivePage = archiveDocs[i];
      if (!archivePage) continue;
      if (!isGM && !canUserViewDocument(archivePage)) continue;
      const rawArchiveMessages = Array.isArray(archivePage.system?.messages) ? archivePage.system.messages : [];
      const visibleMessageCount = isGM
        ? (archivePage.system?.messageCount ?? rawArchiveMessages.length)
        : rawArchiveMessages.filter((m) => isRawMessageVisibleToUser(m, game.user)).length;
      archives.push({
        ref: archiveRefs[i],
        id: archivePage.id,
        name: archivePage.name,
        duration: archivePage.system?.formattedDuration ?? "0s",
        messageCount: visibleMessageCount,
        startedAtLabel: archivePage.system?.startedAt
          ? new Date(archivePage.system.startedAt).toLocaleString()
          : "—"
      });
    }

    // Enriched GM notes for view mode
    const TextEditorImpl = foundry.applications.ux.TextEditor.implementation;
    const enrichedNotes = isGM && system.notes
      ? await TextEditorImpl.enrichHTML(system.notes, {
          secrets: true,
          relativeTo: page
        })
      : "";

    const playlistSettingsInherited = Boolean(!system.playlistUuid && inherited.playlistUuid);
    const effectivePlaybackMode = effective.playlistPlaybackMode === PLAYBACK_MODES.ONCE
      ? PLAYBACK_MODES.ONCE
      : PLAYBACK_MODES.LOOP;
    const effectivePlaylistAutoStart = effective.playlistAutoStart !== false;
    const playbackModeLabel = effectivePlaybackMode === PLAYBACK_MODES.ONCE
      ? game.i18n.localize("KOKOS_STAGE_HAND.SceneNode.Audio.PlayOnce")
      : game.i18n.localize("KOKOS_STAGE_HAND.SceneNode.Audio.ContinualLoop");
    const autoStartLabel = effectivePlaylistAutoStart
      ? game.i18n.localize("KOKOS_STAGE_HAND.SceneNode.Audio.StartAtLoad")
      : game.i18n.localize("KOKOS_STAGE_HAND.SceneNode.Audio.ManualStart");

    return {
      ...context,
      page,
      system,
      isEdit,
      isView: this.isView,
      isGM,
      isAct,
      showTitle: page.title?.show !== false,
      nodeTypes: [
        {
          value: NODE_TYPES.ACT,
          label: game.i18n.localize("KOKOS_STAGE_HAND.NodeType.Act"),
          selected: isAct
        },
        {
          value: NODE_TYPES.STAGE,
          label: game.i18n.localize("KOKOS_STAGE_HAND.NodeType.Stage"),
          selected: !isAct
        }
      ],
      nodeTypeLabel: isAct
        ? game.i18n.localize("KOKOS_STAGE_HAND.NodeType.Act")
        : game.i18n.localize("KOKOS_STAGE_HAND.NodeType.Stage"),
      nodeTypeHint: isAct
        ? game.i18n.localize("KOKOS_STAGE_HAND.SceneNode.NodeTypeHint.Act")
        : game.i18n.localize("KOKOS_STAGE_HAND.SceneNode.NodeTypeHint.Stage"),
      parentCandidates,
      parentNode: parentNodeDoc ? { uuid: parentNodeDoc.uuid, name: parentNodeDoc.name } : null,
      sceneOptions,
      sceneNoneLabel,
      inheritedSceneUuid: inherited.sceneUuid ?? "",
      boundScene: effectiveBoundScene
        ? {
            uuid: effectiveBoundScene.uuid,
            name: effectiveBoundScene.name,
            inheritedFrom: visibleSceneFrom ? effective.sources.scene : null
          }
        : null,
      playlistGroups,
      playlistNoneLabel,
      customPlaylistOption,
      inheritedPlaylistUuid: inherited.playlistUuid ?? "",
      inheritedPlaybackMode: inherited.playlistPlaybackMode ?? PLAYBACK_MODES.LOOP,
      inheritedAutoStart: inherited.playlistAutoStart !== false ? "true" : "false",
      playlistSettingsInherited,
      playbackModeOptions: [
        {
          value: PLAYBACK_MODES.ONCE,
          label: game.i18n.localize("KOKOS_STAGE_HAND.SceneNode.Audio.PlayOnce"),
          selected: effectivePlaybackMode === PLAYBACK_MODES.ONCE
        },
        {
          value: PLAYBACK_MODES.LOOP,
          label: game.i18n.localize("KOKOS_STAGE_HAND.SceneNode.Audio.ContinualLoop"),
          selected: effectivePlaybackMode !== PLAYBACK_MODES.ONCE
        }
      ],
      effectivePlaylistAutoStart,
      boundPlaylist: effectiveBoundPlaylist
        ? {
            name: formatPlaylistName(effectiveBoundPlaylist),
            playbackModeLabel,
            autoStartLabel,
            inheritedFrom: visiblePlaylistFrom ? effective.sources.playlist : null
          }
        : null,
      regionOptions,
      regionNoneLabel,
      rawInheritedRegionLabel,
      boundRegion: effectiveBoundRegion
        ? {
            name: effectiveBoundRegion.name,
            inheritedFrom: visibleSpawnFrom ? effective.sources.spawn : null
          }
        : null,
      handouts,
      handoutGroups,
      archives,
      enrichedNotes
    };
  }

  /** @override */
  _onRender(context, options) {
    super._onRender(context, options);
    bindRoleButtonKeydown(this.element);
    if (this.isView) {
      relocatePageHeaderEditControl(this.element?.closest?.(".journal-entry-page"));
      return;
    }

    // Toggle Auto-Start Combat visibility and Node Type helper text live when Node Type switches
    const nodeTypeSelect = this.element.querySelector('[name="system.nodeType"]');
    const combatGroup = this.element.querySelector("[data-auto-start-combat-group]");
    const combatCheckbox = this.element.querySelector('[name="system.autoStartCombat"]');
    const nodeTypeHintEl = this.element.querySelector("[data-node-type-hint]");
    if (nodeTypeSelect && !nodeTypeSelect.dataset.ktBound) {
      nodeTypeSelect.dataset.ktBound = "true";
      nodeTypeSelect.addEventListener("change", () => {
        const isActSelected = nodeTypeSelect.value === NODE_TYPES.ACT;
        if (combatGroup) {
          combatGroup.hidden = isActSelected;
        }
        if (isActSelected && combatCheckbox) {
          combatCheckbox.checked = false;
        }
        if (nodeTypeHintEl) {
          nodeTypeHintEl.textContent = isActSelected
            ? game.i18n.localize("KOKOS_STAGE_HAND.SceneNode.NodeTypeHint.Act")
            : game.i18n.localize("KOKOS_STAGE_HAND.SceneNode.NodeTypeHint.Stage");
        }
      });
    }

    // Toggle playback style & start-at-load inherited state live when Bound Playlist / Sound changes
    const playlistSelect = this.element.querySelector('[name="system.playlistUuid"]');
    const playbackModeSelect = this.element.querySelector('[name="system.playlistPlaybackMode"]');
    const autoStartCheckbox = this.element.querySelector('[name="system.playlistAutoStart"]');
    const syncPlaylistInheritanceControls = () => {
      if (!playlistSelect || !playbackModeSelect || !autoStartCheckbox) return;
      const inheritingFromAct = !playlistSelect.value && Boolean(playlistSelect.dataset.inheritedPlaylistUuid);
      playbackModeSelect.disabled = inheritingFromAct;
      autoStartCheckbox.disabled = inheritingFromAct;
      if (inheritingFromAct) {
        playbackModeSelect.value = playlistSelect.dataset.inheritedPlaybackMode || PLAYBACK_MODES.LOOP;
        autoStartCheckbox.checked = playlistSelect.dataset.inheritedAutoStart !== "false";
      }
    };
    if (playlistSelect && playbackModeSelect && autoStartCheckbox && !playlistSelect.dataset.ktBound) {
      playlistSelect.dataset.ktBound = "true";
      playlistSelect.addEventListener("change", syncPlaylistInheritanceControls);
    }

    // Update spawnRegion options live when bound Scene changes (falling back to inherited Act scene when cleared)
    const sceneSelect = this.element.querySelector('[name="system.sceneUuid"]');
    const regionSelect = this.element.querySelector('[name="system.spawnRegionUuid"]');
    const refreshRegionOptionsForScene = async (ownUuid, inheritedUuid) => {
      if (!regionSelect) return;
      const effectiveUuid = ownUuid || inheritedUuid;
      const scene = effectiveUuid ? await resolveUuidFast(effectiveUuid) : null;
      // Guard against unmounted sheet or out-of-order async resolution
      if (!this.rendered || (sceneSelect && sceneSelect.value !== ownUuid)) return;
      if (sceneSelect && (sceneSelect.dataset.inheritedSceneUuid || "") !== inheritedUuid) return;

      const previousValue = regionSelect.value;
      regionSelect.replaceChildren();
      const emptyOpt = document.createElement("option");
      emptyOpt.value = "";
      const sameAsInherited = !ownUuid || (inheritedUuid && ownUuid === inheritedUuid);
      emptyOpt.textContent = sameAsInherited && regionSelect.dataset.inheritedRegionLabel
        ? regionSelect.dataset.inheritedRegionLabel
        : "— None —";
      regionSelect.append(emptyOpt);

      if (scene?.regions) {
        const sorted = Array.from(scene.regions).sort((a, b) => a.name.localeCompare(b.name));
        for (const region of sorted) {
          const opt = document.createElement("option");
          opt.value = region.uuid;
          opt.textContent = region.name;
          if (region.uuid === previousValue) opt.selected = true;
          regionSelect.append(opt);
        }
      }
    };
    if (sceneSelect && regionSelect && !sceneSelect.dataset.ktBound) {
      sceneSelect.dataset.ktBound = "true";
      sceneSelect.addEventListener("change", async () => {
        await refreshRegionOptionsForScene(sceneSelect.value, sceneSelect.dataset.inheritedSceneUuid || "");
      });
    }

    // Refresh inherited Scene, Playlist, and Spawn Region UI state live when Parent Node changes
    const parentSelect = this.element.querySelector('[name="system.parentNodeId"]');
    if (parentSelect && !parentSelect.dataset.ktBound) {
      parentSelect.dataset.ktBound = "true";
      parentSelect.addEventListener("change", async () => {
        const nextParentId = parentSelect.value;
        const nextInherited = resolveInheritedActDefaults({
          id: this.document.id,
          parent: this.document.parent,
          system: { parentNodeId: nextParentId || null, sceneUuid: null }
        });

        const [nextSceneDoc, nextPlaylistDoc, nextRegionDoc] = await Promise.all([
          resolveUuidFast(nextInherited.sceneUuid),
          resolveUuidFast(nextInherited.playlistUuid),
          resolveUuidFast(nextInherited.spawnRegionUuid)
        ]);
        if (!this.rendered || parentSelect.value !== nextParentId) return;

        const isGM = Boolean(game.user?.isGM);
        const canSeeSourceAct = (act) => isGM || (Boolean(act) && canUserViewDocument(act));
        const visibleSceneFrom = canSeeSourceAct(nextInherited.sceneFromAct) ? nextInherited.sceneFrom : null;
        const visiblePlaylistFrom = canSeeSourceAct(nextInherited.playlistFromAct) ? nextInherited.playlistFrom : null;
        const visibleSpawnFrom = canSeeSourceAct(nextInherited.spawnFromAct) ? nextInherited.spawnFrom : null;

        if (sceneSelect) {
          sceneSelect.dataset.inheritedSceneUuid = nextInherited.sceneUuid ?? "";
          const emptySceneOpt = sceneSelect.querySelector('option[value=""]');
          if (emptySceneOpt) {
            emptySceneOpt.textContent = visibleSceneFrom && nextSceneDoc?.name
              ? `— Inherit from ${visibleSceneFrom}: ${nextSceneDoc.name} —`
              : "— None —";
          }
        }

        if (playlistSelect) {
          playlistSelect.dataset.inheritedPlaylistUuid = nextInherited.playlistUuid ?? "";
          playlistSelect.dataset.inheritedPlaybackMode = nextInherited.playlistPlaybackMode ?? PLAYBACK_MODES.LOOP;
          playlistSelect.dataset.inheritedAutoStart = nextInherited.playlistAutoStart !== false ? "true" : "false";
          const emptyPlaylistOpt = playlistSelect.querySelector('option[value=""]');
          if (emptyPlaylistOpt) {
            const plName = nextPlaylistDoc
              ? (nextPlaylistDoc.parent?.name ? `${nextPlaylistDoc.parent.name} — ${nextPlaylistDoc.name}` : nextPlaylistDoc.name)
              : "";
            emptyPlaylistOpt.textContent = visiblePlaylistFrom && plName
              ? `— Inherit from ${visiblePlaylistFrom}: ${plName} —`
              : "— None —";
          }
          syncPlaylistInheritanceControls();
        }

        if (regionSelect) {
          regionSelect.dataset.inheritedRegionLabel = visibleSpawnFrom && nextRegionDoc?.name
            ? `— Inherit from ${visibleSpawnFrom}: ${nextRegionDoc.name} —`
            : "";
          await refreshRegionOptionsForScene(sceneSelect?.value ?? "", nextInherited.sceneUuid ?? "");
        }
      });
    }

    // Native drag-and-drop onto handouts list
    const dropzone = this.element.querySelector("[data-handouts-dropzone]");
    if (dropzone && !dropzone.dataset.ktBound) {
      dropzone.dataset.ktBound = "true";
      dropzone.addEventListener("dragover", (event) => {
        event.preventDefault();
        dropzone.classList.add("is-dragover");
      });
      dropzone.addEventListener("dragleave", () => {
        dropzone.classList.remove("is-dragover");
      });
      dropzone.addEventListener("drop", async (event) => {
        event.preventDefault();
        dropzone.classList.remove("is-dragover");
        if (!game.user?.isGM) return;
        const data = foundry.applications.ux.TextEditor.implementation.getDragEventData(event);
        if (!data?.uuid) return;
        if (data.type && data.type !== "JournalEntry" && data.type !== "JournalEntryPage") return;
        await this.#appendHandoutUuid(data.uuid);
      });
    }
  }

  /**
   * Idempotently normalize submitted form fields before Foundry schema validation runs.
   * @param {object} obj
   * @returns {object}
   */
  #normalizeSubmitObject(obj) {
    const sys = obj.system ?? (obj.system = {});

    // Normalize blank optional references to null
    for (const key of ["parentNodeId", "sceneUuid", "playlistUuid", "spawnRegionUuid"]) {
      if (sys[key] === "" || sys[key] === undefined) {
        if (key in sys) sys[key] = null;
      }
    }

    // Defense-in-depth circular parent check
    if (sys.parentNodeId) {
      const forbidden = collectDescendantNodeIds(this.document.parent, this.document.id);
      if (forbidden.has(sys.parentNodeId)) {
        ui.notifications?.warn("A Scene Node cannot be parented to itself or one of its descendants.");
        sys.parentNodeId = this.document.system.parentNodeId ?? null;
      }
    }

    // Acts never support Auto-Start Combat
    const effectiveNodeType = sys.nodeType ?? this.document.system.nodeType;
    if (effectiveNodeType === NODE_TYPES.ACT) {
      sys.autoStartCombat = false;
    }

    // Non-GM users cannot mutate GM Notes
    if (!game.user?.isGM) {
      delete sys.notes;
      delete sys["==notes"];
      delete sys["-=notes"];
    }

    // Do not overwrite handoutUuids if not part of form inputs
    delete obj.handoutPicker;

    return obj;
  }

  /** @override */
  _processFormData(event, form, formData) {
    const processed = super._processFormData(event, form, formData);
    return this.#normalizeSubmitObject(processed);
  }

  /** @override */
  _prepareSubmitData(event, form, formData, updateData) {
    const submitData = super._prepareSubmitData(event, form, formData, updateData);
    return this.#normalizeSubmitObject(submitData);
  }

  /**
   * Persist updated `handoutUuids` while preserving all other currently unsaved edit-form inputs
   * so adding, removing, or dropping a handout never discards pending form changes.
   * @param {Array<string>} nextHandoutUuids
   */
  async #persistHandoutUuids(nextHandoutUuids) {
    if (!game.user?.isGM) return;
    const form = this.form
      ?? (this.element?.tagName === "FORM" ? this.element : this.element?.querySelector?.("form"));
    const FormDataCls = foundry.applications?.ux?.FormDataExtended;

    if (!this.isView && form && typeof FormDataCls === "function") {
      const formData = new FormDataCls(form);
      const submitData = this._prepareSubmitData(null, form, formData, {
        system: { handoutUuids: nextHandoutUuids }
      });
      if (!submitData.system || typeof submitData.system !== "object") submitData.system = {};
      submitData.system.handoutUuids = nextHandoutUuids;
      await this.document.update(submitData);
      return;
    }

    await this.document.update({ "system.handoutUuids": nextHandoutUuids });
  }

  /**
   * Append a handout UUID to `system.handoutUuids` if not already present.
   * @param {string} uuid
   */
  async #appendHandoutUuid(uuid) {
    if (!game.user?.isGM) return;
    const trimmed = String(uuid ?? "").trim();
    if (!trimmed) return;
    const current = Array.isArray(this.document.system.handoutUuids)
      ? [...this.document.system.handoutUuids]
      : [];
    if (current.includes(trimmed)) return;
    current.push(trimmed);
    await this.#persistHandoutUuids(current);
  }

  /** @this {SceneNodeSheet} */
  static async #onAddChildScene() {
    if (!game.user?.isGM) return;
    const parentPage = this.document;
    const journal = parentPage?.parent;
    if (!journal) return;

    const stageLabel = game.i18n.localize("KOKOS_STAGE_HAND.NodeType.Stage");
    const parentName = foundry.utils.escapeHTML(parentPage.name ?? "");

    const name = await foundry.applications.api.DialogV2.prompt({
      window: { title: game.i18n.localize("KOKOS_STAGE_HAND.Runner.AddChildStage") },
      content: `
        <div class="form-group">
          <label>Parent Node</label>
          <input type="text" value="${parentName}" disabled>
        </div>
        <div class="form-group">
          <label>Name</label>
          <input type="text" name="nodeName" value="New ${stageLabel}" autofocus required>
        </div>
      `,
      ok: {
        label: `Create ${stageLabel}`,
        callback: (_event, button) => button.form?.elements?.nodeName?.value?.trim() || ""
      },
      rejectClose: false,
      modal: true
    });

    if (!name) return;

    const siblings = Array.from(journal.pages ?? []).filter(
      (p) => p.type === SUBTYPES.SCENE_NODE && p.system?.parentNodeId === parentPage.id
    );
    const maxSort = siblings.length > 0
      ? Math.max(...siblings.map((p) => Number(p.sort) || 0))
      : 0;

    const [created] = await journal.createEmbeddedDocuments("JournalEntryPage", [{
      name,
      type: SUBTYPES.SCENE_NODE,
      sort: maxSort + 100000,
      system: {
        nodeType: NODE_TYPES.STAGE,
        parentNodeId: parentPage.id
      }
    }]);

    if (created?.sheet) {
      await created.sheet.render({ force: true, mode: "edit" });
    }
  }

  /** @this {SceneNodeSheet} */
  static async #onAddHandout() {
    const picker = this.element.querySelector('[name="handoutPicker"]');
    const uuid = picker?.value?.trim();
    if (!uuid) return;
    await this.#appendHandoutUuid(uuid);
  }

  /** @this {SceneNodeSheet} */
  static async #onRemoveHandout(event, target) {
    if (!game.user?.isGM) return;
    const index = Number(target.dataset.index);
    if (!Number.isInteger(index)) return;
    const current = [...(this.document.system.handoutUuids ?? [])];
    if (index < 0 || index >= current.length) return;
    current.splice(index, 1);
    await this.#persistHandoutUuids(current);
  }

  /** @this {SceneNodeSheet} */
  static async #onOpenArchive(event, target) {
    const archiveRef = target.dataset.archiveRef ?? target.dataset.archiveId;
    if (!archiveRef) return;
    const archivePage = await resolveArchivePage(this.document, archiveRef);
    if (!archivePage || !canUserViewDocument(archivePage)) return;
    await openJournalPageInSheet(archivePage);
  }

  /** @this {SceneNodeSheet} */
  static async #onOpenLinkedDocument(event, target) {
    const uuid = target.dataset.uuid;
    if (!uuid) return;
    const doc = await resolveUuidFast(uuid);
    if (!doc || !canUserViewDocument(doc)) return;
    if (doc.documentName === "Scene" && !game.user?.isGM) return;
    if (doc.documentName === "JournalEntryPage") {
      await openJournalPageInSheet(doc);
      return;
    }
    doc.sheet?.render({ force: true });
  }
}
