/**
 * @file Grid-snapped Foundry `Region` spawn geometry and missing player token placement.
 * Computes non-stacking grid top-left coordinates inside a scene's `Region` (spiraling outward if
 * free interior cells are exhausted) and creates tokens for connected non-GM players who do not
 * yet have a token on the target `Scene`.
 */

import { MODULE_ID } from "../../constants.mjs";

/**
 * Snap a point to a Scene's grid top-left origin cleanly across v13/v14 grid types.
 * @param {Scene} scene
 * @param {{ x: number, y: number }} point
 * @returns {{ x: number, y: number }}
 */
function snapTopLeft(scene, point) {
  if (scene?.grid && typeof scene.grid.getTopLeftPoint === "function") {
    const snapped = scene.grid.getTopLeftPoint(point);
    return { x: Math.round(snapped.x), y: Math.round(snapped.y) };
  }
  const size = Math.max(1, Number(scene?.grid?.size) || 100);
  return {
    x: Math.floor(point.x / size) * size,
    y: Math.floor(point.y / size) * size
  };
}

/**
 * Get the center of the grid cell whose top-left is `topLeft`.
 * @param {Scene} scene
 * @param {{ x: number, y: number }} topLeft
 * @returns {{ x: number, y: number }}
 */
function cellCenter(scene, topLeft) {
  const size = Math.max(1, Number(scene?.grid?.size) || 100);
  if (scene?.grid && typeof scene.grid.getCenterPoint === "function") {
    const center = scene.grid.getCenterPoint({ x: topLeft.x + size / 2, y: topLeft.y + size / 2 });
    return { x: center.x, y: center.y };
  }
  return { x: topLeft.x + size / 2, y: topLeft.y + size / 2 };
}

/**
 * Compute `count` non-stacking grid-snapped top-left points inside a Foundry `Region`,
 * avoiding `occupiedKeys` and spiraling outward from the region center if the zone runs out of free cells.
 * @param {Scene} scene
 * @param {number} count
 * @param {object} options
 * @param {RegionDocument | null} [options.region]
 * @param {Set<string>} [options.occupiedKeys]
 * @returns {Array<{ x: number, y: number }>}
 */
export function computeSpawnPoints(scene, count, { region = null, occupiedKeys = new Set() } = {}) {
  if (count <= 0) return [];

  const rect = region?.bounds;
  if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.y)) return [];

  const width = Math.max(1, Number(rect.width) || 1);
  const height = Math.max(1, Number(rect.height) || 1);
  const gridSize = Math.max(1, Number(scene?.grid?.size) || 100);
  const used = new Set(occupiedKeys);
  const results = [];

  const startX = Math.floor(rect.x / gridSize) * gridSize;
  const startY = Math.floor(rect.y / gridSize) * gridSize;
  const endX = rect.x + width;
  const endY = rect.y + height;

  // Pass 1: Grid cells strictly inside the Region
  for (let y = startY; y < endY && results.length < count; y += gridSize) {
    for (let x = startX; x < endX && results.length < count; x += gridSize) {
      const topLeft = snapTopLeft(scene, { x: x + gridSize / 2, y: y + gridSize / 2 });
      const key = `${topLeft.x},${topLeft.y}`;
      if (used.has(key)) continue;

      const center = cellCenter(scene, topLeft);
      const bottomElev = region?.elevation?.bottom;
      const topElev = region?.elevation?.top;
      const regionElevation = Number.isFinite(bottomElev)
        ? bottomElev
        : (Number.isFinite(topElev) ? topElev : 0);
      const inside = region.testPoint({ x: center.x, y: center.y, elevation: regionElevation });

      if (inside) {
        used.add(key);
        results.push(topLeft);
      }
    }
  }

  // Pass 2: Spiral outward from zone center if more tokens are needed than free interior cells
  if (results.length < count) {
    const centerOrigin = snapTopLeft(scene, { x: rect.x + width / 2, y: rect.y + height / 2 });
    const maxRings = Math.max(8, count * 2);
    for (let ring = 0; ring <= maxRings && results.length < count; ring++) {
      for (let dy = -ring; dy <= ring && results.length < count; dy++) {
        for (let dx = -ring; dx <= ring && results.length < count; dx++) {
          if (ring > 0 && Math.abs(dx) !== ring && Math.abs(dy) !== ring) continue;
          const candidate = snapTopLeft(scene, {
            x: centerOrigin.x + dx * gridSize + gridSize / 2,
            y: centerOrigin.y + dy * gridSize + gridSize / 2
          });
          const key = `${candidate.x},${candidate.y}`;
          if (used.has(key)) continue;
          used.add(key);
          results.push(candidate);
        }
      }
    }
  }

  return results;
}

/**
 * Ensure active non-GM players' assigned `character` Actors have tokens on `scene`.
 * Leaves existing character tokens in place and creates missing tokens inside `spawnRegionUuid` without stacking.
 * @param {Scene} scene
 * @param {{ spawnRegionUuid?: string | null }} spawnConfig
 * @returns {Promise<Array<TokenDocument>>}
 */
export async function placeMissingPlayerTokens(scene, { spawnRegionUuid = null } = {}) {
  if (!scene || !spawnRegionUuid) return [];

  // Collect active non-GM users with unique assigned character actors
  const missingActors = [];
  const seenActorIds = new Set();
  const existingActorIds = new Set();
  const occupiedKeys = new Set();

  for (const token of scene.tokens ?? []) {
    if (token.actorId) existingActorIds.add(token.actorId);
    const tl = snapTopLeft(scene, { x: token.x, y: token.y });
    occupiedKeys.add(`${tl.x},${tl.y}`);
  }

  for (const user of game.users ?? []) {
    if (!user.active || user.isGM || !user.character) continue;
    const actor = user.character;
    if (seenActorIds.has(actor.id)) continue;
    seenActorIds.add(actor.id);
    if (existingActorIds.has(actor.id)) continue; // Leave existing tokens in place
    missingActors.push(actor);
  }

  if (missingActors.length === 0) return [];

  // Resolve preferred Region on this scene (requiring finite bounds)
  const resolved = await fromUuid(spawnRegionUuid).catch(() => null);
  const hasFiniteBounds = Boolean(
    resolved?.bounds && Number.isFinite(resolved.bounds.x) && Number.isFinite(resolved.bounds.y)
  );
  if (!resolved || resolved.documentName !== "Region" || resolved.parent?.id !== scene.id || !hasFiniteBounds) {
    ui.notifications?.warn(game.i18n.localize("KOKOS_STAGE_HAND.Notifications.RegionMissing"));
    return [];
  }

  const points = computeSpawnPoints(scene, missingActors.length, { region: resolved, occupiedKeys });
  if (points.length === 0) return [];

  const createData = [];
  for (let i = 0; i < missingActors.length && i < points.length; i++) {
    const actor = missingActors[i];
    const pt = points[i];
    try {
      const tokenDoc = await actor.getTokenDocument({ x: pt.x, y: pt.y });
      createData.push(typeof tokenDoc.toObject === "function" ? tokenDoc.toObject() : tokenDoc);
    } catch (err) {
      console.warn(`${MODULE_ID} | Failed to prepare token document for actor "${actor.name}":`, err);
    }
  }

  if (createData.length === 0) return [];
  return await scene.createEmbeddedDocuments("Token", createData);
}
