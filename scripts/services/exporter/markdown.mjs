/**
 * @file Chronological Markdown transcript builder for `sceneArchive` pages.
 * Formats archive metadata, attendance tables, linked Stage archives, and chronologically
 * interleaved chat messages and timeline event callouts into clean player-safe Markdown.
 */

import {
  buildChronologicalRows,
  filterTimelineForVisibility,
  formatTimelineEvent
} from "../timeline.mjs";
import {
  extractRollSummaries,
  filterMessagesForExport,
  formatTimestamp,
  getArchiveMetadata,
  htmlToPlainText,
  resolveIncludeWhispers,
  resolveSpeakerName,
  stripSecretSections
} from "./sanitize.mjs";

/**
 * Escape Markdown table cell pipes and newlines.
 * @param {unknown} value
 * @returns {string}
 */
function escapeMarkdownCell(value) {
  return String(value ?? "—").replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

/**
 * Build a clean Markdown transcript for a sceneArchive page, interleaving timeline callouts chronologically.
 * @param {object} archivePage
 * @param {object} [options]
 * @param {boolean} [options.includeWhispers=false]
 * @returns {string}
 */
export function buildArchiveMarkdown(archivePage, { includeWhispers = false } = {}) {
  const effectiveIncludeWhispers = resolveIncludeWhispers(includeWhispers);
  const meta = getArchiveMetadata(archivePage);
  const messages = filterMessagesForExport(meta.allMessages, { includeWhispers: effectiveIncludeWhispers });
  const timeline = filterTimelineForVisibility(meta.allTimeline, { includeHidden: effectiveIncludeWhispers });
  const omittedCount = meta.allMessages.length - messages.length;
  const omittedHidden = meta.allTimeline.length - timeline.length;

  const lines = [
    `# ${meta.title}`,
    "",
    `- **Started:** ${meta.startedAt}`,
    `- **Ended:** ${meta.endedAt}`,
    `- **Duration:** ${meta.duration}`,
    ...(meta.isSessionArchive
      ? []
      : [
          `- **Source Node:** ${meta.sourceNodeName}`,
          `- **Parent Node:** ${meta.parentNodeName}`
        ]),
    `- **Messages Exported:** ${messages.length}${omittedCount > 0 ? ` (${omittedCount} whisper/blind omitted)` : ""}`
  ];
  if (meta.allTimeline.length > 0) {
    lines.push(
      `- **Timeline Events Exported:** ${timeline.length}${omittedHidden > 0 ? ` (${omittedHidden} hidden omitted)` : ""}`
    );
  }

  lines.push(
    "",
    "## Attendance",
    "",
    "| User | Role | Character | Active Time |",
    "| --- | --- | --- | --- |"
  );

  if (meta.attendees.length > 0) {
    for (const att of meta.attendees) {
      lines.push(
        `| ${escapeMarkdownCell(att.name || att.userId || "Unknown")} | ${att.isGM ? "GM" : "Player"} | ${escapeMarkdownCell(att.characterName || "—")} | ${escapeMarkdownCell(att.formattedActiveTime || "0s")} |`
      );
    }
  } else {
    lines.push("| _None_ | — | — | — |");
  }

  if (meta.linkedArchives.length > 0) {
    lines.push("", "## Linked Stage Archives", "");
    for (const item of meta.linkedArchives) {
      const label = item.name || item.stageName || "Stage Archive";
      lines.push(`- **${label}** (${formatTimestamp(item.startedAt)} – ${formatTimestamp(item.endedAt)})`);
    }
  }

  lines.push("", timeline.length > 0 ? "## Chat Log & Timeline" : "## Chat Log", "");

  if (messages.length === 0 && timeline.length === 0) {
    lines.push("_No chat messages recorded._", "");
  } else {
    const rows = buildChronologicalRows(messages, timeline);
    for (const row of rows) {
      if (row.kind === "timeline") {
        for (const raw of row.events) {
          const ev = formatTimelineEvent(raw);
          const sourceTag = ev.source ? ` _(${ev.source})_` : "";
          const hiddenTag = ev.isHidden ? " _(Hidden)_" : "";
          const cleanDetail = ev.detail ? String(ev.detail).replace(/\r?\n+/g, " — ").trim() : "";
          const detail = cleanDetail ? ` — ${cleanDetail}` : "";
          lines.push(`> **[${ev.timeLabel}] ${ev.label}**${sourceTag}${hiddenTag}${detail}`);
        }
        lines.push("");
        continue;
      }

      const msg = row.message;
      const speaker = resolveSpeakerName(msg);
      const time = formatTimestamp(msg.timestamp);
      const tag = msg.blind
        ? " _(Blind Roll)_"
        : Array.isArray(msg.whisper) && msg.whisper.length > 0
          ? " _(Whisper)_"
          : "";
      lines.push(`### [${time}] ${speaker}${tag}`);

      const rawFlavor = effectiveIncludeWhispers ? msg.flavor : stripSecretSections(msg.flavor);
      const flavorText = htmlToPlainText(rawFlavor);
      if (flavorText) {
        const formattedFlavor = flavorText
          .split("\n")
          .map((line) => (line.trim() ? `*${line.trim()}*` : ""))
          .join("\n");
        lines.push(formattedFlavor, "");
      }

      const rawBody = effectiveIncludeWhispers ? msg.content : stripSecretSections(msg.content);
      const bodyText = htmlToPlainText(rawBody);
      if (bodyText) {
        lines.push(bodyText, "");
      }

      const rolls = extractRollSummaries(msg);
      if (rolls.length > 0) {
        for (const r of rolls) {
          lines.push(`> Roll: \`${r.formula}\` = **${r.total}**`);
        }
        lines.push("");
      }
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
