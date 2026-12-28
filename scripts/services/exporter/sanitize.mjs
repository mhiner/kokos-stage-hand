/**
 * @file Pure archive export filtering, HTML sanitization, secret stripping, and metadata helpers.
 * Filters whispers and blind rolls for player-safe exports, strips GM-only `.secret` blocks,
 * sanitizes chat HTML with DOM/regex defense-in-depth, converts HTML to plain text, extracts
 * roll summaries and speaker names, and normalizes archive metadata for HTML/Markdown builders.
 */

import { computeAttendeeDurationMs, formatDuration } from "../../models/scene-archive.mjs";
import { resolveSceneNodeFromArchiveSync } from "../utils.mjs";

/**
 * Determine whether a raw ChatMessage snapshot is a whisper or blind roll.
 * @param {object} msg
 * @returns {boolean}
 */
export function isWhisperOrBlind(msg) {
  if (!msg || typeof msg !== "object") return false;
  if (Boolean(msg.blind)) return true;
  if (Array.isArray(msg.whisper) && msg.whisper.length > 0) return true;
  return false;
}

/**
 * Filter archived chat message snapshots for export.
 * Excludes whispers and blind rolls by default for player-safe exports.
 * @param {Array<object>} messages
 * @param {object} [options]
 * @param {boolean} [options.includeWhispers=false]
 * @returns {Array<object>}
 */
export function filterMessagesForExport(messages, { includeWhispers = false } = {}) {
  if (!Array.isArray(messages)) return [];
  if (includeWhispers) return messages.slice();
  return messages.filter((msg) => !isWhisperOrBlind(msg));
}

/**
 * Format an epoch millisecond timestamp for display.
 * @param {number} epochMs
 * @returns {string}
 */
export function formatTimestamp(epochMs) {
  const num = Number(epochMs);
  if (!Number.isFinite(num) || num <= 0) return "—";
  return new Date(num).toLocaleString();
}

/**
 * Resolve the display name of a ChatMessage snapshot's speaker.
 * @param {object} msg
 * @returns {string}
 */
export function resolveSpeakerName(msg) {
  const alias = msg?.speaker?.alias;
  if (typeof alias === "string" && alias.trim().length > 0) return alias.trim();

  const authorId = msg?.author ?? msg?.user;
  if (authorId && typeof game !== "undefined" && game?.users?.get) {
    const user = game.users.get(authorId);
    if (user?.name) return user.name;
  }

  return "Unknown";
}

/**
 * Extract readable roll summaries from a raw ChatMessage snapshot's serialized rolls array.
 * @param {object} msg
 * @returns {Array<{ formula: string, total: string }>}
 */
export function extractRollSummaries(msg) {
  if (!Array.isArray(msg?.rolls) || msg.rolls.length === 0) return [];
  const summaries = [];
  for (const raw of msg.rolls) {
    let parsed = raw;
    if (typeof raw === "string") {
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
    }
    if (parsed && typeof parsed === "object" && (parsed.formula !== undefined || parsed.total !== undefined)) {
      summaries.push({
        formula: String(parsed.formula ?? ""),
        total: parsed.total !== undefined && parsed.total !== null ? String(parsed.total) : ""
      });
    }
  }
  return summaries;
}

/**
 * Convert HTML content from a chat message into clean plain text suitable for Markdown export.
 * @param {string} html
 * @returns {string}
 */
export function htmlToPlainText(html) {
  if (!html || typeof html !== "string") return "";
  const withoutHiddenBlocks = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\s*(script|style)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, "");

  const withBreaks = withoutHiddenBlocks
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*(p|div|li|tr|h[1-6]|blockquote)\s*>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "");

  const unescaped = typeof foundry !== "undefined" && foundry?.utils?.unescapeHTML
    ? foundry.utils.unescapeHTML(withBreaks)
    : withBreaks;

  return unescaped
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Escape HTML special characters using Foundry's v13+ utility.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  const str = String(value ?? "");
  if (typeof foundry !== "undefined" && foundry?.utils?.escapeHTML) {
    return foundry.utils.escapeHTML(str);
  }
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Sanitize a string for use as a downloaded filename stem.
 * @param {string} name
 * @returns {string}
 */
export function sanitizeFilename(name) {
  const cleaned = String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "scene-archive";
}

/**
 * Resolve display metadata for an archive page (title, source/parent node names, attendees).
 * @param {object} archivePage
 * @returns {object}
 */
export function getArchiveMetadata(archivePage) {
  const system = archivePage?.system ?? {};
  const sourceNode = resolveSceneNodeFromArchiveSync(archivePage, system.sourceNodeId);
  const parentNode = resolveSceneNodeFromArchiveSync(archivePage, system.parentNodeId);
  const durationMs = Math.max(0, (system.endedAt || 0) - (system.startedAt || 0));

  const attendees = Array.isArray(system.attendeeList)
    ? system.attendeeList
    : Object.values(system.attendees ?? {})
      .filter((entry) => entry && typeof entry === "object")
      .map((entry) => ({
        ...entry,
        formattedActiveTime:
          entry.formattedActiveTime
          ?? formatDuration(computeAttendeeDurationMs(entry.intervals, system.endedAt || entry.lastSeenAt || system.startedAt))
      }));

  return {
    title: archivePage?.name || "Scene Archive",
    journalName: archivePage?.parent?.name || "",
    isSessionArchive: Boolean(system.isSessionArchive || system.archiveKind === "session"),
    sourceNodeName: sourceNode?.name || system.sourceNodeId || "—",
    parentNodeName: parentNode?.name || system.parentNodeId || "—",
    runId: system.runId || "—",
    startedAt: formatTimestamp(system.startedAt),
    endedAt: formatTimestamp(system.endedAt),
    duration: system.formattedDuration ?? formatDuration(durationMs),
    attendees,
    linkedArchives: Array.isArray(system.linkedArchives)
      ? system.linkedArchives.filter((item) => item && typeof item === "object")
      : [],
    allMessages: Array.isArray(system.messages) ? system.messages : [],
    allTimeline: Array.isArray(system.timeline) ? system.timeline : []
  };
}

/**
 * Strip Foundry GM-only `<section class="secret">...</section>` (or `.secret`) elements from HTML
 * when generating player-safe exports (`includeWhispers: false`).
 * @param {string} html
 * @returns {string}
 */
export function stripSecretSections(html) {
  if (!html || typeof html !== "string") return "";

  if (typeof DOMParser === "function") {
    try {
      const doc = new DOMParser().parseFromString(html, "text/html");
      for (const secretEl of doc.body.querySelectorAll("section.secret, .secret")) {
        secretEl.remove();
      }
      return doc.body.innerHTML;
    } catch {
      // Fall through to regex fallback
    }
  }

  let cleaned = html;
  const secretBlockPattern = /<\s*(section|div)\b[^>]*\bclass\s*=\s*(?:"[^"]*\bsecret\b[^"]*"|'[^']*\bsecret\b[^']*')[^>]*>[\s\S]*?<\/\s*\1\s*>/gi;
  let prev;
  do {
    prev = cleaned;
    cleaned = cleaned.replace(secretBlockPattern, "");
  } while (cleaned !== prev);
  return cleaned;
}

/**
 * Sanitize arbitrary archived chat HTML before embedding in a standalone exported `.html` document.
 * Runs Foundry v13+'s `foundry.utils.cleanHTML` when available, followed by a defense-in-depth
 * DOM/regex pass that strips `<form>`, `<base>`, `<style>`, `srcset`/`poster`, and unsafe URIs.
 * @param {string} html
 * @returns {string}
 */
export function sanitizeExportHtml(html) {
  if (!html || typeof html !== "string") return "";

  let working = typeof foundry !== "undefined" && typeof foundry?.utils?.cleanHTML === "function"
    ? String(foundry.utils.cleanHTML(html))
    : html;

  if (typeof DOMParser === "function") {
    try {
      const doc = new DOMParser().parseFromString(working, "text/html");
      for (const dangerous of doc.body.querySelectorAll("script, iframe, object, embed, style, link, meta, base, form")) {
        dangerous.remove();
      }
      for (const el of doc.body.querySelectorAll("*")) {
        for (const attr of Array.from(el.attributes)) {
          const name = attr.name.toLowerCase();
          // Strip embedded ASCII control chars and whitespace before scheme inspection
          const val = attr.value.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
          if (name.startsWith("on")) {
            el.removeAttribute(attr.name);
          } else if (name === "href" || name === "xlink:href" || name === "action" || name === "formaction") {
            if (/^(javascript|vbscript|data):/i.test(val)) {
              el.removeAttribute(attr.name);
            }
          } else if (name === "src" || name === "poster" || name === "srcset") {
            if (
              /^(javascript|vbscript):/i.test(val)
              || val.includes("javascript:")
              || val.includes("vbscript:")
              || val.includes("data:text/html")
              || val.includes("data:image/svg+xml")
              || val.includes("data:application/xhtml+xml")
            ) {
              el.removeAttribute(attr.name);
            }
          }
        }
      }
      return doc.body.innerHTML;
    } catch {
      // Fall through to regex fallback
    }
  }

  return working
    .replace(/<\s*(script|iframe|object|embed|style|form)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, "")
    .replace(/<\s*(script|iframe|object|embed|style|link|meta|base|form)\b[^>]*\/?>/gi, "")
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(
      /\s*\b(href|src|poster|srcset|xlink:href|action|formaction)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
      (match, attrName, dblVal, sglVal, unqVal) => {
        const raw = (dblVal ?? sglVal ?? unqVal ?? "").replace(/[\u0000-\u0020]+/g, "").toLowerCase();
        const lowerAttr = attrName.toLowerCase();
        const isNav = lowerAttr !== "src" && lowerAttr !== "poster" && lowerAttr !== "srcset";
        if (
          /^(javascript|vbscript):/i.test(raw)
          || raw.includes("javascript:")
          || raw.includes("vbscript:")
          || (isNav && raw.startsWith("data:"))
          || raw.includes("data:text/html")
          || raw.includes("data:image/svg+xml")
          || raw.includes("data:application/xhtml+xml")
        ) {
          return "";
        }
        return match;
      }
    );
}

/**
 * Resolve effective `includeWhispers` flag, clamping strictly to `false` for non-GM Foundry clients.
 * @param {boolean} requested
 * @returns {boolean}
 */
export function resolveIncludeWhispers(requested) {
  if (!requested) return false;
  if (typeof game !== "undefined" && game?.user && !game.user.isGM) return false;
  return true;
}
