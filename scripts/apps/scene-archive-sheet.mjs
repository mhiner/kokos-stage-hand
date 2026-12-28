/**
 * @file Read-only DocumentSheetV2 viewer (`SceneArchiveSheet`) for immutable `sceneArchive` pages.
 * Displays archive metadata, attendance tables, and a single-scroll 2-column Chat Log | Timeline
 * view hydrated asynchronously via ephemeral Foundry v13+ `ChatMessage#renderHTML()` instances
 * with non-GM whisper/secret protection and HTML/Markdown export controls.
 */

import { MODULE_ID, SUBTYPES, TEMPLATES } from "../constants.mjs";
import { exportArchiveHtml, exportArchiveMarkdown, formatTimestamp,
  htmlToPlainText, stripSecretSections } from "../services/exporter.mjs";
import { buildChronologicalRows, filterTimelineForVisibility, formatTimelineEvent
} from "../services/timeline.mjs";
import { bindRoleButtonKeydown, canUserViewDocument, isRawMessageVisibleToUser, openJournalPageInSheet,
  relocatePageHeaderEditControl, resolveSceneNodeFromArchive } from "../services/utils.mjs";

const SAFE_UUID_RE = /^[A-Za-z0-9._-]+$/;

const { JournalEntryPageHandlebarsSheet } = foundry.applications.sheets.journal;

/**
 * Escape a node name for safe interpolation inside a `@UUID[...]{...}` enricher link.
 * @param {string} name
 * @returns {string}
 */
function escapeUuidLinkLabel(name) {
  return foundry.utils.escapeHTML(String(name ?? "")).replaceAll("}", "&#125;");
}

/**
 * Read-only DocumentSheetV2 (JournalEntryPageHandlebarsSheet) for viewing and exporting
 * immutable `kokos-stage-hand.sceneArchive` pages.
 */
export class SceneArchiveSheet extends JournalEntryPageHandlebarsSheet {
  /** @type {boolean} */
  #includeWhispersInExport = false;

  /** @type {number} */
  #renderToken = 0;

  /** @override */
  static DEFAULT_OPTIONS = {
    classes: [MODULE_ID, "scene-archive-sheet"],
    viewClasses: [MODULE_ID, "kt-page-view"],
    window: {
      resizable: true
    },
    position: {
      width: 680,
      height: 720
    },
    actions: {
      exportHtml: SceneArchiveSheet.#onExportHtml,
      exportMarkdown: SceneArchiveSheet.#onExportMarkdown,
      openLinkedArchive: SceneArchiveSheet.#onOpenLinkedArchive
    }
  };

  /** @override */
  static VIEW_PARTS = {
    ...(JournalEntryPageHandlebarsSheet.VIEW_PARTS?.header
      ? { header: JournalEntryPageHandlebarsSheet.VIEW_PARTS.header }
      : {}),
    archiveHeader: {
      template: TEMPLATES.ARCHIVE_HEADER
    },
    archiveLog: {
      template: TEMPLATES.ARCHIVE_LOG
    }
  };

  /** @override */
  static EDIT_PARTS = {
    ...(JournalEntryPageHandlebarsSheet.EDIT_PARTS?.header
      ? { header: JournalEntryPageHandlebarsSheet.EDIT_PARTS.header }
      : {}),
    archiveHeader: {
      template: TEMPLATES.ARCHIVE_HEADER
    },
    archiveLog: {
      template: TEMPLATES.ARCHIVE_LOG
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
    const TextEditorImpl = foundry.applications.ux.TextEditor.implementation;

    const isGM = Boolean(game.user?.isGM);
    const sourceNode = await resolveSceneNodeFromArchive(page, system.sourceNodeId);
    const parentNode = await resolveSceneNodeFromArchive(page, system.parentNodeId);

    const sourceLinkHtml = sourceNode
      ? await TextEditorImpl.enrichHTML(`@UUID[${sourceNode.uuid}]{${escapeUuidLinkLabel(sourceNode.name)}}`, { relativeTo: page })
      : (isGM ? foundry.utils.escapeHTML(system.sourceNodeId || "—") : "—");

    const parentLinkHtml = parentNode
      ? await TextEditorImpl.enrichHTML(`@UUID[${parentNode.uuid}]{${escapeUuidLinkLabel(parentNode.name)}}`, { relativeTo: page })
      : (isGM ? foundry.utils.escapeHTML(system.parentNodeId || "—") : "—");

    const isSessionArchive = Boolean(system.isSessionArchive || system.archiveKind === "session");
    const visibleTimeline = filterTimelineForVisibility(system.timeline, { includeHidden: isGM });
    const rawMessages = Array.isArray(system.messages) ? system.messages : [];
    const visibleMessageCount = isGM
      ? system.messageCount
      : rawMessages.filter((m) => isRawMessageVisibleToUser(m, game.user)).length;

    const rawLinked = Array.isArray(system.linkedArchives) ? system.linkedArchives : [];
    const linkedArchives = (await Promise.all(
      rawLinked
        .filter((entry) => entry && typeof entry === "object" && typeof entry.uuid === "string" && SAFE_UUID_RE.test(entry.uuid.trim()))
        .map(async (entry) => {
          const uuid = entry.uuid.trim();
          if (!isGM && typeof fromUuid === "function") {
            const doc = await fromUuid(uuid).catch(() => null);
            if (!canUserViewDocument(doc)) return null;
          }
          return {
            uuid,
            label: String(entry.name || entry.stageName || uuid),
            startedAtLabel: formatTimestamp(entry.startedAt),
            endedAtLabel: formatTimestamp(entry.endedAt)
          };
        })
    )).filter(Boolean);

    return {
      ...context,
      page,
      isEdit: !this.isView,
      isGM,
      isSessionArchive,
      showTitle: page.title?.show !== false,
      startedAtLabel: formatTimestamp(system.startedAt),
      endedAtLabel: formatTimestamp(system.endedAt),
      durationLabel: system.formattedDuration,
      messageCount: visibleMessageCount,
      hasMessages: visibleMessageCount > 0,
      hasTimeline: visibleTimeline.length > 0,
      sourceLinkHtml,
      parentLinkHtml,
      linkedArchives,
      attendees: system.attendeeList,
      includeWhispersInExport: this.#includeWhispersInExport
    };
  }

  /** @override */
  _onRender(context, options) {
    super._onRender(context, options);
    bindRoleButtonKeydown(this.element);

    if (this.isView) {
      relocatePageHeaderEditControl(this.element?.closest?.(".journal-entry-page"));
    }

    const whisperToggle = this.element?.querySelector("[data-export-whispers]");
    if (whisperToggle) {
      whisperToggle.checked = this.#includeWhispersInExport;
      if (!whisperToggle.dataset.ktBound) {
        whisperToggle.dataset.ktBound = "true";
        whisperToggle.addEventListener("change", () => {
          this.#includeWhispersInExport = Boolean(whisperToggle.checked);
        });
      }
    }

    // Hydrate the chat log asynchronously only when archiveLog is part of this render
    const renderedParts = Array.isArray(options?.parts) && options.parts.length > 0 ? options.parts : null;
    if (!renderedParts || renderedParts.includes("archiveLog")) {
      void this.#hydrateChatLog();
    }
  }

  /** @override */
  _onClose(options) {
    // Cancel any in-flight async chat log hydration loop against the detached DOM
    this.#renderToken++;
    super._onClose(options);
  }

  /**
   * Render archived ChatMessage snapshots (and aligned Timeline column when present)
   * using ephemeral v13 `ChatMessage#renderHTML()` instances.
   */
  async #hydrateChatLog() {
    const token = ++this.#renderToken;
    const isGM = Boolean(game.user?.isGM);
    const rawMessages = Array.isArray(this.document.system.messages)
      ? this.document.system.messages
      : [];
    const visibleTimeline = filterTimelineForVisibility(this.document.system.timeline, {
      includeHidden: isGM
    });

    const gridEl = this.element?.querySelector("[data-archive-grid]");
    if (gridEl && visibleTimeline.length > 0) {
      await this.#hydrateSplitGrid(gridEl, rawMessages, visibleTimeline, isGM, token);
      return;
    }

    const listEl = this.element?.querySelector(".kokos-stage-hand-archive-log");
    if (!listEl || rawMessages.length === 0) return;

    const fragment = document.createDocumentFragment();
    for (const rawData of rawMessages) {
      if (token !== this.#renderToken) return;
      const rendered = await this.#renderSingleMessage(rawData, isGM, token);
      if (token !== this.#renderToken) return;
      if (rendered) fragment.append(rendered);
    }

    if (token !== this.#renderToken) return;
    if (fragment.childNodes.length === 0) {
      const emptyLi = document.createElement("li");
      emptyLi.className = "kt-empty";
      emptyLi.textContent = game.i18n.localize("KOKOS_STAGE_HAND.SceneArchive.EmptyLog");
      fragment.append(emptyLi);
    }
    listEl.replaceChildren(fragment);
  }

  /**
   * Render a single ephemeral ChatMessage snapshot into a native `HTMLElement` (or `null` if hidden).
   * @param {object} rawData
   * @param {boolean} isGM
   * @param {number} token
   * @returns {Promise<HTMLElement | null>}
   */
  async #renderSingleMessage(rawData, isGM, token) {
    if (!isGM && !isRawMessageVisibleToUser(rawData, game.user)) return null;
    try {
      const cloned = foundry.utils.deepClone(rawData);
      const ephemeral = new ChatMessage.implementation(cloned, { temporary: true });
      if (!isGM && !ephemeral.visible) return null;
      const messageEl = await ephemeral.renderHTML({
        canDelete: false,
        canClose: false
      });
      if (token !== this.#renderToken) return null;
      return messageEl instanceof HTMLElement ? messageEl : null;
    } catch (err) {
      console.warn(`${MODULE_ID} | Failed to render archived chat message snapshot:`, err);
      const fallback = document.createElement("li");
      fallback.className = "chat-message kokos-stage-hand-archive-fallback";
      const rawContent = rawData?.content ? String(rawData.content) : "";
      const visibleContent = isGM ? rawContent : stripSecretSections(rawContent);
      const plainText = htmlToPlainText(visibleContent);
      fallback.textContent = plainText || "[Unrenderable archived message]";
      return fallback;
    }
  }

  /**
   * Build a DOM card list for a group of timeline events in the right column.
   * @param {Array<object>} events
   * @param {Set<string>} [viewableArchiveUuids]
   * @returns {HTMLOListElement}
   */
  #buildTimelineGroupElement(events, viewableArchiveUuids = new Set()) {
    const ol = document.createElement("ol");
    ol.className = "kt-timeline-group";

    for (const rawEvent of events) {
      const ev = formatTimelineEvent(rawEvent);
      const li = document.createElement("li");
      li.className = `kt-timeline-event is-${ev.cssType}${ev.isHidden ? " is-hidden-event" : ""}`;

      const dot = document.createElement("span");
      dot.className = "kt-timeline-dot";
      dot.setAttribute("aria-hidden", "true");

      const card = document.createElement("div");
      card.className = "kt-timeline-card";

      const head = document.createElement("div");
      head.className = "kt-timeline-card-head";

      const icon = document.createElement("i");
      icon.className = ev.icon;
      icon.setAttribute("aria-hidden", "true");

      const label = document.createElement("strong");
      label.className = "kt-timeline-label";
      label.textContent = ev.label;

      head.append(icon, label);

      if (ev.source) {
        const sourceBadge = document.createElement("span");
        sourceBadge.className = "kt-badge kt-badge-source";
        sourceBadge.textContent = ev.source;
        head.append(sourceBadge);
      }

      if (ev.isHidden) {
        const badge = document.createElement("span");
        badge.className = "kt-badge kt-badge-hidden";
        badge.textContent = "Hidden";
        head.append(badge);
      }

      const time = document.createElement("time");
      time.className = "kt-timeline-time";
      time.title = ev.fullTimestampLabel;
      time.textContent = ev.timeLabel;
      head.append(time);

      card.append(head);

      if (ev.detail) {
        const detail = document.createElement("div");
        detail.className = "kt-timeline-detail";
        const archiveUuid = typeof ev.meta?.archiveUuid === "string" ? ev.meta.archiveUuid.trim() : "";
        if (archiveUuid && viewableArchiveUuids.has(archiveUuid)) {
          const link = document.createElement("a");
          link.dataset.action = "openLinkedArchive";
          link.dataset.uuid = archiveUuid;
          link.setAttribute("role", "button");
          link.tabIndex = 0;
          link.textContent = ev.detail;
          detail.append(link);
        } else {
          detail.textContent = ev.detail;
        }
        card.append(detail);
      }

      li.append(dot, card);
      ol.append(li);
    }

    return ol;
  }

  /**
   * Hydrate the 2-column chronological Chat Log | Timeline CSS Grid.
   * @param {HTMLElement} gridEl
   * @param {Array<object>} rawMessages
   * @param {Array<object>} visibleTimeline
   * @param {boolean} isGM
   * @param {number} token
   */
  async #hydrateSplitGrid(gridEl, rawMessages, visibleTimeline, isGM, token) {
    // Pre-render visible messages while preserving their timestamps for chronological alignment
    const renderedMessages = [];
    for (const rawData of rawMessages) {
      if (token !== this.#renderToken) return;
      const el = await this.#renderSingleMessage(rawData, isGM, token);
      if (token !== this.#renderToken) return;
      if (el) {
        renderedMessages.push({
          timestamp: Number(rawData?.timestamp) || 0,
          element: el
        });
      }
    }

    if (token !== this.#renderToken) return;

    // Validate & (for non-GMs) permission-check unique archive UUIDs referenced by timeline events
    const candidateUuids = new Set();
    for (const ev of visibleTimeline) {
      const uuid = typeof ev?.meta?.archiveUuid === "string" ? ev.meta.archiveUuid.trim() : "";
      if (uuid && SAFE_UUID_RE.test(uuid)) candidateUuids.add(uuid);
    }
    const viewableArchiveUuids = new Set();
    if (isGM) {
      for (const uuid of candidateUuids) viewableArchiveUuids.add(uuid);
    } else if (candidateUuids.size > 0) {
      const uuidList = Array.from(candidateUuids);
      const docs = await Promise.all(
        uuidList.map((uuid) => fromUuid(uuid).catch(() => null))
      );
      if (token !== this.#renderToken) return;
      for (let i = 0; i < uuidList.length; i++) {
        const doc = docs[i];
        if (
          doc?.documentName === "JournalEntryPage"
          && (!doc.type || doc.type === SUBTYPES.SCENE_ARCHIVE)
          && canUserViewDocument(doc)
        ) {
          viewableArchiveUuids.add(uuidList[i]);
        }
      }
    }

    const rows = buildChronologicalRows(renderedMessages, visibleTimeline);
    const fragment = document.createDocumentFragment();
    let placedEmptyChatNotice = renderedMessages.length > 0;

    for (const row of rows) {
      const chatCell = document.createElement("div");
      const timelineCell = document.createElement("div");

      if (row.kind === "message") {
        chatCell.className = "kt-grid-chat-cell";
        const ol = document.createElement("ol");
        ol.className = "chat-log kokos-stage-hand-archive-log";
        ol.append(row.message.element);
        chatCell.append(ol);

        timelineCell.className = "kt-grid-timeline-cell is-spine-only";
      } else {
        chatCell.className = "kt-grid-chat-cell is-empty";
        if (!placedEmptyChatNotice) {
          placedEmptyChatNotice = true;
          const emptyNotice = document.createElement("p");
          emptyNotice.className = "kt-empty kt-grid-empty-chat";
          emptyNotice.textContent = game.i18n.localize("KOKOS_STAGE_HAND.SceneArchive.EmptyLog");
          chatCell.append(emptyNotice);
        }

        timelineCell.className = "kt-grid-timeline-cell";
        timelineCell.append(this.#buildTimelineGroupElement(row.events, viewableArchiveUuids));
      }

      fragment.append(chatCell, timelineCell);
    }

    if (token !== this.#renderToken) return;
    gridEl.replaceChildren(fragment);
  }

  /** @this {SceneArchiveSheet} */
  static #onExportHtml() {
    exportArchiveHtml(this.document, {
      includeWhispers: Boolean(game.user?.isGM) && this.#includeWhispersInExport
    });
  }

  /** @this {SceneArchiveSheet} */
  static #onExportMarkdown() {
    exportArchiveMarkdown(this.document, {
      includeWhispers: Boolean(game.user?.isGM) && this.#includeWhispersInExport
    });
  }

  /** @this {SceneArchiveSheet} */
  static async #onOpenLinkedArchive(_event, target) {
    const uuid = target?.dataset?.uuid?.trim();
    if (!uuid || !SAFE_UUID_RE.test(uuid)) return;
    const doc = await fromUuid(uuid).catch(() => null);
    if (!doc || doc.documentName !== "JournalEntryPage") return;
    if (doc.type && doc.type !== SUBTYPES.SCENE_ARCHIVE) return;
    if (!canUserViewDocument(doc)) return;
    await openJournalPageInSheet(doc);
  }
}
