/**
 * @file Public archive export entry seam for Koko's Stage Hand.
 * Triggers browser downloads for standalone HTML and Markdown archive exports via Foundry's
 * `saveDataToFile`, and re-exports the pure sanitization, HTML, and Markdown builders from
 * internal modules under `scripts/services/exporter/`.
 */

import { buildArchiveHtml } from "./exporter/html.mjs";
import { buildArchiveMarkdown } from "./exporter/markdown.mjs";
import {
  extractRollSummaries,
  filterMessagesForExport,
  formatTimestamp,
  htmlToPlainText,
  isWhisperOrBlind,
  resolveSpeakerName,
  sanitizeExportHtml,
  sanitizeFilename,
  stripSecretSections
} from "./exporter/sanitize.mjs";

export {
  buildArchiveHtml,
  buildArchiveMarkdown,
  extractRollSummaries,
  filterMessagesForExport,
  formatTimestamp,
  htmlToPlainText,
  isWhisperOrBlind,
  resolveSpeakerName,
  sanitizeExportHtml,
  sanitizeFilename,
  stripSecretSections
};

/**
 * Trigger a browser download of the standalone HTML archive export.
 * @param {object} archivePage
 * @param {object} [options]
 * @param {boolean} [options.includeWhispers=false]
 */
export function exportArchiveHtml(archivePage, options = {}) {
  const html = buildArchiveHtml(archivePage, options);
  const filename = `${sanitizeFilename(archivePage?.name)}.html`;
  foundry.utils.saveDataToFile(html, "text/html", filename);
}

/**
 * Trigger a browser download of the Markdown archive export.
 * @param {object} archivePage
 * @param {object} [options]
 * @param {boolean} [options.includeWhispers=false]
 */
export function exportArchiveMarkdown(archivePage, options = {}) {
  const md = buildArchiveMarkdown(archivePage, options);
  const filename = `${sanitizeFilename(archivePage?.name)}.md`;
  foundry.utils.saveDataToFile(md, "text/markdown", filename);
}
