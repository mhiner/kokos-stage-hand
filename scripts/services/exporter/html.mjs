/**
 * @file Standalone offline HTML5 archive exporter builder and embedded stylesheet.
 * Renders a self-contained semantic HTML5 document with a strict Content-Security-Policy,
 * light/dark media styling, attendance table, linked Stage archive list, and chronologically
 * aligned 2-column Chat Log | Timeline grid.
 */

import {
  buildChronologicalRows,
  filterTimelineForVisibility,
  formatTimelineEvent
} from "../timeline.mjs";
import {
  escapeHtml,
  extractRollSummaries,
  filterMessagesForExport,
  formatTimestamp,
  getArchiveMetadata,
  isWhisperOrBlind,
  resolveIncludeWhispers,
  resolveSpeakerName,
  sanitizeExportHtml,
  stripSecretSections
} from "./sanitize.mjs";

/**
 * Render a single chat message snapshot to standalone HTML `<li>`.
 * @param {object} msg
 * @param {{ includeWhispers?: boolean }} [options]
 * @returns {string}
 */
function renderExportMessageHtml(msg, { includeWhispers = false } = {}) {
  const speaker = escapeHtml(resolveSpeakerName(msg));
  const time = escapeHtml(formatTimestamp(msg.timestamp));
  const badges = [];
  if (msg.blind) badges.push('<span class="badge badge-blind">Blind Roll</span>');
  else if (Array.isArray(msg.whisper) && msg.whisper.length > 0) {
    badges.push('<span class="badge badge-whisper">Whisper</span>');
  }
  const rawFlavor = msg.flavor
    ? (includeWhispers ? String(msg.flavor) : stripSecretSections(String(msg.flavor)))
    : "";
  const safeFlavor = rawFlavor ? sanitizeExportHtml(rawFlavor) : "";
  const flavorHtml = safeFlavor
    ? `<div class="message-flavor">${safeFlavor}</div>`
    : "";

  const rawContent = msg.content
    ? (includeWhispers ? String(msg.content) : stripSecretSections(String(msg.content)))
    : "";
  const safeContent = rawContent ? sanitizeExportHtml(rawContent) : "";
  const contentHtml = safeContent
    ? `<div class="message-content">${safeContent}</div>`
    : "";
  const rolls = extractRollSummaries(msg);
  const rollsHtml = rolls.length > 0 && !String(msg.content ?? "").includes("dice-roll")
    ? `<div class="message-rolls">${rolls
      .map((r) => `<div class="roll-summary"><code>${escapeHtml(r.formula)}</code> = <strong>${escapeHtml(r.total)}</strong></div>`)
      .join("")}</div>`
    : "";

  return `
      <li class="chat-message${isWhisperOrBlind(msg) ? " is-whisper" : ""}">
        <header class="message-header">
          <span class="message-sender">${speaker}</span>
          <span class="message-meta">${badges.join(" ")}<time>${time}</time></span>
        </header>
        ${flavorHtml}
        ${contentHtml}
        ${rollsHtml}
      </li>`;
}

/**
 * Render a group of timeline events to standalone HTML for the right-hand Timeline column.
 * @param {Array<object>} events
 * @returns {string}
 */
function renderExportTimelineGroupHtml(events) {
  const items = events
    .map((raw) => {
      const ev = formatTimelineEvent(raw);
      const sourceBadge = ev.source ? `<span class="badge badge-source">${escapeHtml(ev.source)}</span>` : "";
      const hiddenBadge = ev.isHidden ? '<span class="badge badge-hidden">Hidden</span>' : "";
      const detailHtml = ev.detail ? `<div class="timeline-detail">${escapeHtml(ev.detail)}</div>` : "";
      return `
        <li class="timeline-event is-${escapeHtml(ev.cssType)}${ev.isHidden ? " is-hidden" : ""}">
          <div class="timeline-head">
            <strong class="timeline-label">${escapeHtml(ev.label)}</strong>
            ${sourceBadge}
            ${hiddenBadge}
            <time title="${escapeHtml(ev.fullTimestampLabel)}">${escapeHtml(ev.timeLabel)}</time>
          </div>
          ${detailHtml}
        </li>`;
    })
    .join("");
  return `<ol class="timeline-group">${items}</ol>`;
}

/**
 * Build a standalone, offline-viewable semantic HTML5 document for a sceneArchive page.
 * @param {object} archivePage
 * @param {object} [options]
 * @param {boolean} [options.includeWhispers=false]
 * @returns {string}
 */
export function buildArchiveHtml(archivePage, { includeWhispers = false } = {}) {
  const effectiveIncludeWhispers = resolveIncludeWhispers(includeWhispers);
  const meta = getArchiveMetadata(archivePage);
  const messages = filterMessagesForExport(meta.allMessages, { includeWhispers: effectiveIncludeWhispers });
  const timeline = filterTimelineForVisibility(meta.allTimeline, { includeHidden: effectiveIncludeWhispers });
  const omittedCount = meta.allMessages.length - messages.length;
  const omittedHiddenTurns = meta.allTimeline.length - timeline.length;
  const hasTimeline = timeline.length > 0;

  const attendeeRows = meta.attendees.length > 0
    ? meta.attendees
      .map((att) => `
        <tr>
          <td>${escapeHtml(att.name || att.userId || "Unknown")}</td>
          <td>${att.isGM ? "GM" : "Player"}</td>
          <td>${escapeHtml(att.characterName || "—")}</td>
          <td>${escapeHtml(att.formattedActiveTime || "0s")}</td>
        </tr>`)
      .join("")
    : `<tr><td colspan="4" class="empty">No attendance records.</td></tr>`;

  let mainBodyHtml;
  if (hasTimeline) {
    const rows = buildChronologicalRows(messages, timeline);
    let placedEmptyChatNotice = messages.length > 0;
    const gridCells = rows
      .map((row) => {
        if (row.kind === "message") {
          return `
          <div class="grid-chat-cell"><ol class="chat-log">${renderExportMessageHtml(row.message, { includeWhispers: effectiveIncludeWhispers })}</ol></div>
          <div class="grid-timeline-cell is-spine-only"></div>`;
        }
        let emptyCellHtml = "";
        if (!placedEmptyChatNotice) {
          placedEmptyChatNotice = true;
          emptyCellHtml = `<p class="empty">No chat messages recorded${omittedCount > 0 ? " (whispers/blind rolls excluded)" : ""}.</p>`;
        }
        return `
        <div class="grid-chat-cell is-empty">${emptyCellHtml}</div>
        <div class="grid-timeline-cell">${renderExportTimelineGroupHtml(row.events)}</div>`;
      })
      .join("");

    mainBodyHtml = `
      <div class="archive-columns-header">
        <h2>Chat Log</h2>
        <h2>Timeline</h2>
      </div>
      <div class="archive-grid">${gridCells}
      </div>`;
  } else {
    const messageItems = messages.length > 0
      ? messages.map((m) => renderExportMessageHtml(m, { includeWhispers: effectiveIncludeWhispers })).join("")
      : `<li class="empty">No chat messages recorded${omittedCount > 0 ? " (whispers/blind rolls excluded)" : ""}.</li>`;
    mainBodyHtml = `
      <h2>Chat Log</h2>
      <ol class="chat-log">${messageItems}
      </ol>`;
  }

  const filterParts = [];
  if (effectiveIncludeWhispers) {
    filterParts.push("Includes whispers, blind rolls & hidden turns.");
  } else {
    if (omittedCount > 0) filterParts.push(`${omittedCount} whisper/blind message(s) omitted.`);
    if (omittedHiddenTurns > 0) filterParts.push(`${omittedHiddenTurns} hidden turn(s) omitted.`);
    if (filterParts.length === 0) filterParts.push("Public messages & visible timeline events only.");
  }
  const filterNote = filterParts.join(" ");

  const linkedArchivesHtml = meta.linkedArchives.length > 0
    ? `
      <h2>Linked Stage Archives</h2>
      <ul class="linked-archives">
        ${meta.linkedArchives.map((item) => `<li><strong>${escapeHtml(item.name || item.stageName || "Stage Archive")}</strong> <span class="muted">(${escapeHtml(formatTimestamp(item.startedAt))} – ${escapeHtml(formatTimestamp(item.endedAt))})</span></li>`).join("")}
      </ul>`
    : "";

  const metaSourceHtml = meta.isSessionArchive
    ? ""
    : `<div class="meta-item"><dt>Source Node</dt><dd>${escapeHtml(meta.sourceNodeName)}</dd></div>
        <div class="meta-item"><dt>Parent Node</dt><dd>${escapeHtml(meta.parentNodeName)}</dd></div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src https: http: data:;">
  <title>${escapeHtml(meta.title)} — Koko's Stage Hand Archive</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f7f6f2;
      --surface: #ffffff;
      --surface-subtle: #f1efe9;
      --border: #d8d3c8;
      --text: #1f1d1a;
      --muted: #645e55;
      --accent: #7a2e2e;
      --whisper-bg: #f3effa;
      --whisper-border: #8b74bd;
      --spine: #c8c0b2;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #17161a;
        --surface: #212026;
        --surface-subtle: #282730;
        --border: #383542;
        --text: #eceaf0;
        --muted: #a6a1b2;
        --accent: #d97c7c;
        --whisper-bg: #272235;
        --whisper-border: #7c67ad;
        --spine: #4b4658;
      }
    }
    body {
      margin: 0;
      padding: 2rem 1rem;
      background: var(--bg);
      color: var(--text);
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      line-height: 1.5;
    }
    .container {
      max-width: ${hasTimeline ? "1120px" : "860px"};
      margin: 0 auto;
    }
    header.archive-header {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 1.25rem 1.5rem;
      margin-bottom: 1.5rem;
    }
    header.archive-header h1 {
      margin: 0 0 0.25rem;
      color: var(--accent);
      font-size: 1.6rem;
    }
    .subtitle {
      margin: 0 0 1rem;
      color: var(--muted);
      font-size: 0.9rem;
    }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 0.75rem;
      margin-bottom: 1.25rem;
    }
    .meta-item dt {
      font-size: 0.75rem;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
    }
    .meta-item dd {
      margin: 0.15rem 0 0;
      font-weight: 600;
    }
    table.attendance {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.9rem;
    }
    table.attendance th,
    table.attendance td {
      text-align: left;
      padding: 0.45rem 0.6rem;
      border-bottom: 1px solid var(--border);
    }
    table.attendance th {
      color: var(--muted);
      font-size: 0.8rem;
      text-transform: uppercase;
    }
    .log-note {
      font-size: 0.85rem;
      color: var(--muted);
      margin: 0 0 0.75rem;
    }
    .archive-columns-header,
    .archive-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.85fr) minmax(240px, 1fr);
      column-gap: 1.25rem;
    }
    .archive-columns-header h2 {
      margin: 0 0 0.5rem;
      font-size: 1.15rem;
      border-bottom: 1px solid var(--border);
      padding-bottom: 0.3rem;
    }
    .grid-chat-cell {
      padding: 0.25rem 0;
    }
    .grid-timeline-cell {
      position: relative;
      padding: 0.25rem 0 0.25rem 1rem;
    }
    .grid-timeline-cell::before {
      content: "";
      position: absolute;
      left: 0.3rem;
      top: 0;
      bottom: 0;
      width: 2px;
      background: var(--spine);
    }
    ol.timeline-group {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    li.timeline-event {
      position: relative;
      background: var(--surface);
      border: 1px solid var(--border);
      border-left: 3px solid var(--accent);
      border-radius: 6px;
      padding: 0.45rem 0.65rem;
      font-size: 0.86rem;
    }
    li.timeline-event::before {
      content: "";
      position: absolute;
      left: -1.03rem;
      top: 0.75rem;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--accent);
    }
    li.timeline-event.is-custom {
      border-left-color: #0d9488;
    }
    li.timeline-event.is-custom::before {
      background: #0d9488;
    }
    li.timeline-event.is-hidden {
      background: var(--whisper-bg);
      border-left-color: var(--whisper-border);
    }
    .badge-source {
      background: #e6f4f1;
      color: #115e59;
      border: 1px solid #99d5cc;
    }
    .timeline-head {
      display: flex;
      align-items: baseline;
      gap: 0.4rem;
      flex-wrap: wrap;
    }
    .timeline-head time {
      margin-left: auto;
      color: var(--muted);
      font-size: 0.78rem;
      font-variant-numeric: tabular-nums;
    }
    .timeline-detail {
      color: var(--muted);
      margin-top: 0.15rem;
    }
    @media (max-width: 700px) {
      .archive-columns-header,
      .archive-grid {
        grid-template-columns: 1fr;
      }
      .grid-chat-cell.is-empty,
      .grid-timeline-cell.is-spine-only {
        display: none;
      }
    }
    ol.chat-log {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 0.75rem;
    }
    li.chat-message {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 0.75rem 1rem;
    }
    li.chat-message.is-whisper {
      background: var(--whisper-bg);
      border-left: 4px solid var(--whisper-border);
    }
    .message-header {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 0.75rem;
      border-bottom: 1px solid var(--border);
      padding-bottom: 0.35rem;
      margin-bottom: 0.5rem;
    }
    .message-sender {
      font-weight: 700;
    }
    .message-meta {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      color: var(--muted);
      font-size: 0.8rem;
    }
    .badge {
      padding: 0.1rem 0.45rem;
      border-radius: 999px;
      font-size: 0.72rem;
      font-weight: 600;
      background: var(--whisper-border);
      color: #fff;
    }
    .message-flavor {
      font-style: italic;
      color: var(--muted);
      margin-bottom: 0.35rem;
    }
    .message-rolls {
      margin-top: 0.4rem;
      font-size: 0.9rem;
    }
    .empty {
      color: var(--muted);
      font-style: italic;
      padding: 0.75rem;
      text-align: center;
    }
    .muted {
      color: var(--muted);
      font-size: 0.85rem;
    }
    ul.linked-archives {
      margin: 0.5rem 0 0;
      padding-left: 1.25rem;
    }
    ul.linked-archives li {
      margin-bottom: 0.25rem;
    }
    ol.chat-log button,
    ol.chat-log [data-action] {
      pointer-events: none;
    }
  </style>
</head>
<body>
  <div class="container">
    <header class="archive-header">
      <h1>${escapeHtml(meta.title)}</h1>
      <p class="subtitle">Exported from Koko's Stage Hand${meta.journalName ? ` — ${escapeHtml(meta.journalName)}` : ""}</p>
      <dl class="meta-grid">
        <div class="meta-item"><dt>Started</dt><dd>${escapeHtml(meta.startedAt)}</dd></div>
        <div class="meta-item"><dt>Ended</dt><dd>${escapeHtml(meta.endedAt)}</dd></div>
        <div class="meta-item"><dt>Duration</dt><dd>${escapeHtml(meta.duration)}</dd></div>
        ${metaSourceHtml}
        <div class="meta-item"><dt>Messages</dt><dd>${messages.length}</dd></div>
      </dl>
      <h2>Attendance</h2>
      <table class="attendance">
        <thead>
          <tr><th>User</th><th>Role</th><th>Character</th><th>Active Time</th></tr>
        </thead>
        <tbody>${attendeeRows}
        </tbody>
      </table>
      ${linkedArchivesHtml}
    </header>
    <main>
      <p class="log-note">${escapeHtml(filterNote)}</p>
      ${mainBodyHtml}
    </main>
  </div>
</body>
</html>
`;
}
