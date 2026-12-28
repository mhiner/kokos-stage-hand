/**
 * @file Pure Act/Stage outline hierarchy, top-down Act inheritance, and forward navigation helpers.
 * Computes cycle-safe ancestor Act defaults, effective Stage runtime configuration, O(N) sorted
 * outline trees for the Stage Runner, first playable child Stage delegation, and forward pre-order
 * navigation targets with zero Foundry I/O or mutable state.
 */

import { NODE_TYPES, PLAYBACK_MODES, SUBTYPES } from "../../constants.mjs";

/**
 * Compare two JournalEntryPage nodes by Foundry `sort` order, breaking ties by name.
 * @param {JournalEntryPage} a
 * @param {JournalEntryPage} b
 * @returns {number}
 */
function compareNodes(a, b) {
  const sortDiff = (a.sort ?? 0) - (b.sort ?? 0);
  if (sortDiff !== 0) return sortDiff;
  return String(a.name ?? "").localeCompare(String(b.name ?? ""));
}

/**
 * Walk `parentNodeId` links (cycle-safe) to find all ancestor Acts (`nodeType === "act"`)
 * in nearest-first order.
 * @param {JournalEntryPage | null | undefined} nodePage
 * @returns {Array<JournalEntryPage>}
 */
function collectAncestorActs(nodePage) {
  const journal = nodePage?.parent;
  if (!nodePage || !journal?.pages) return [];

  const acts = [];
  const visited = new Set([nodePage.id]);
  let parentId = nodePage.system?.parentNodeId ?? null;

  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = journal.pages.get?.(parentId) ?? null;
    if (!parent || parent.type !== SUBTYPES.SCENE_NODE) break;
    if (parent.system?.nodeType === NODE_TYPES.ACT) {
      acts.push(parent);
    }
    parentId = parent.system?.parentNodeId ?? null;
  }

  return acts;
}

/**
 * Find the nearest ancestor Act (`nodeType === "act"`) of `nodePage`, or `null` if none.
 * @param {JournalEntryPage | null | undefined} nodePage
 * @returns {JournalEntryPage | null}
 */
export function findParentAct(nodePage) {
  return collectAncestorActs(nodePage)[0] ?? null;
}

/**
 * Resolve inherited defaults provided strictly by ancestor Acts for `nodePage` (ignoring `nodePage`'s own overrides).
 * Walks `collectAncestorActs` once and reuses the chain for O(depth) resolution.
 * @param {JournalEntryPage | null | undefined} nodePage
 * @returns {{
 *   parentAct: JournalEntryPage | null,
 *   sceneUuid: string | null,
 *   sceneFrom: string | null,
 *   sceneFromAct: JournalEntryPage | null,
 *   playlistUuid: string | null,
 *   playlistPlaybackMode: string,
 *   playlistAutoStart: boolean,
 *   playlistFrom: string | null,
 *   playlistFromAct: JournalEntryPage | null,
 *   spawnRegionUuid: string | null,
 *   spawnFrom: string | null,
 *   spawnFromAct: JournalEntryPage | null
 * }}
 */
export function resolveInheritedActDefaults(nodePage) {
  const ancestorActs = collectAncestorActs(nodePage);
  const parentAct = ancestorActs[0] ?? null;

  let sceneUuid = null;
  let sceneFrom = null;
  let sceneFromAct = null;
  let playlistUuid = null;
  let playlistPlaybackMode = PLAYBACK_MODES.LOOP;
  let playlistAutoStart = true;
  let playlistFrom = null;
  let playlistFromAct = null;

  for (const act of ancestorActs) {
    if (!sceneUuid && act.system?.sceneUuid) {
      sceneUuid = act.system.sceneUuid;
      sceneFrom = act.name;
      sceneFromAct = act;
    }
    if (!playlistUuid && act.system?.playlistUuid) {
      playlistUuid = act.system.playlistUuid;
      playlistPlaybackMode = act.system.playlistPlaybackMode === PLAYBACK_MODES.ONCE
        ? PLAYBACK_MODES.ONCE
        : PLAYBACK_MODES.LOOP;
      playlistAutoStart = act.system.playlistAutoStart !== false;
      playlistFrom = act.name;
      playlistFromAct = act;
    }
    if (sceneUuid && playlistUuid) break;
  }

  const effectiveScene = nodePage?.system?.sceneUuid ?? sceneUuid ?? null;
  let spawnRegionUuid = null;
  let spawnFrom = null;
  let spawnFromAct = null;

  for (let i = 0; i < ancestorActs.length; i++) {
    const act = ancestorActs[i];
    if (!act.system?.spawnRegionUuid) continue;

    // Effective scene of `act` is its own sceneUuid or the nearest ancestor Act's sceneUuid
    let actEffectiveScene = null;
    for (let j = i; j < ancestorActs.length; j++) {
      if (ancestorActs[j].system?.sceneUuid) {
        actEffectiveScene = ancestorActs[j].system.sceneUuid;
        break;
      }
    }

    if (actEffectiveScene === effectiveScene) {
      spawnRegionUuid = act.system.spawnRegionUuid;
      spawnFrom = act.name;
      spawnFromAct = act;
    }
    break;
  }

  return {
    parentAct,
    sceneUuid,
    sceneFrom,
    sceneFromAct,
    playlistUuid,
    playlistPlaybackMode,
    playlistAutoStart,
    playlistFrom,
    playlistFromAct,
    spawnRegionUuid,
    spawnFrom,
    spawnFromAct
  };
}

/**
 * Compute effective runtime config for `nodePage` given already-resolved ancestor Act defaults.
 * @param {JournalEntryPage | null | undefined} nodePage
 * @param {ReturnType<typeof resolveInheritedActDefaults>} inherited
 */
function buildEffectiveConfigFromInherited(nodePage, inherited) {
  const sys = nodePage?.system ?? {};
  const isAct = sys.nodeType === NODE_TYPES.ACT;

  const sceneUuid = sys.sceneUuid ?? inherited.sceneUuid ?? null;
  const sceneSource = sys.sceneUuid ? null : inherited.sceneFrom;

  const hasOwnPlaylist = Boolean(sys.playlistUuid);
  const playlistUuid = hasOwnPlaylist ? sys.playlistUuid : (inherited.playlistUuid ?? null);
  const playlistSource = hasOwnPlaylist ? null : inherited.playlistFrom;
  const ownPlaybackMode = sys.playlistPlaybackMode === PLAYBACK_MODES.ONCE
    ? PLAYBACK_MODES.ONCE
    : PLAYBACK_MODES.LOOP;
  const ownAutoStart = sys.playlistAutoStart !== false;
  const playlistPlaybackMode = hasOwnPlaylist || !inherited.playlistUuid
    ? ownPlaybackMode
    : inherited.playlistPlaybackMode;
  const playlistAutoStart = hasOwnPlaylist || !inherited.playlistUuid
    ? ownAutoStart
    : inherited.playlistAutoStart;

  const hasOwnSpawn = Boolean(sys.spawnRegionUuid);
  const spawnRegionUuid = hasOwnSpawn ? sys.spawnRegionUuid : inherited.spawnRegionUuid;
  const spawnSource = hasOwnSpawn ? null : inherited.spawnFrom;

  return {
    sceneUuid,
    playlistUuid,
    playlistPlaybackMode,
    playlistAutoStart,
    spawnRegionUuid,
    handoutUuids: Array.isArray(sys.handoutUuids) ? [...sys.handoutUuids] : [],
    autoStartCombat: isAct ? false : Boolean(sys.autoStartCombat),
    parentAct: inherited.parentAct,
    inherited,
    sources: {
      scene: sceneSource,
      playlist: playlistSource,
      spawn: spawnSource
    }
  };
}

/**
 * Resolve the effective runtime configuration of a `sceneNode` page, inheriting unset
 * `sceneUuid`, `playlistUuid` (together with its playback style and auto-start flag),
 * and `spawnRegionUuid` from ancestor Acts.
 * - `handoutUuids` is NEVER inherited (remains strictly per-node).
 * - `autoStartCombat` is NEVER inherited and is always `false` for Acts.
 * - `spawnRegionUuid` only inherits when the effective `sceneUuid` matches
 *   the providing Act's effective `sceneUuid`.
 * @param {JournalEntryPage | null | undefined} nodePage
 */
export function resolveEffectiveNodeConfig(nodePage) {
  const inherited = resolveInheritedActDefaults(nodePage);
  return buildEffectiveConfigFromInherited(nodePage, inherited);
}

/**
 * Lightweight sorted pre-order hierarchy builder for `sceneNode` pages inside `journalEntry`.
 * Avoids computing archive counts or effective configs when callers only need traversal order.
 * @param {JournalEntry | null | undefined} journalEntry
 * @returns {{ roots: Array<{ page: JournalEntryPage, isAct: boolean, depth: number, children: Array<object> }>, flat: Array<{ page: JournalEntryPage, isAct: boolean, depth: number, children: Array<object> }> }}
 */
function buildSortedOutlineStructure(journalEntry) {
  const pages = journalEntry?.pages
    ? Array.from(journalEntry.pages).filter((p) => p.type === SUBTYPES.SCENE_NODE)
    : [];

  if (pages.length === 0) return { roots: [], flat: [] };

  const byId = new Map(pages.map((p) => [p.id, p]));
  const childrenMap = new Map();
  const rootPages = [];

  for (const page of pages) {
    const pid = page.system?.parentNodeId;
    if (pid && pid !== page.id && byId.has(pid)) {
      if (!childrenMap.has(pid)) childrenMap.set(pid, []);
      childrenMap.get(pid).push(page);
    } else {
      rootPages.push(page);
    }
  }

  rootPages.sort(compareNodes);
  for (const list of childrenMap.values()) {
    list.sort(compareNodes);
  }

  const visited = new Set();
  const flat = [];

  function visit(page, depth) {
    visited.add(page.id);
    const childPages = (childrenMap.get(page.id) ?? []).filter((c) => !visited.has(c.id));
    const entry = {
      page,
      isAct: page.system?.nodeType === NODE_TYPES.ACT,
      depth,
      children: []
    };
    flat.push(entry);
    entry.children = childPages.map((child) => visit(child, depth + 1));
    return entry;
  }

  const roots = rootPages.map((p) => visit(p, 0));

  // Recover any nodes stuck in a pre-existing parent cycle
  const remaining = pages.filter((p) => !visited.has(p.id)).sort(compareNodes);
  for (const page of remaining) {
    if (!visited.has(page.id)) {
      roots.push(visit(page, 0));
    }
  }

  return { roots, flat };
}

const EMPTY_ACT_CONTEXT = Object.freeze({
  parentAct: null,
  sceneUuid: null,
  sceneFrom: null,
  playlistUuid: null,
  playlistPlaybackMode: PLAYBACK_MODES.LOOP,
  playlistAutoStart: true,
  playlistFrom: null,
  spawnRegionUuid: null,
  spawnFrom: null,
  spawnSceneUuid: null
});

/**
 * Build a sorted hierarchical tree and flattened depth-annotated list of all `sceneNode` pages
 * inside a `JournalEntry`, propagating inherited Act defaults top-down in a single O(N) pass.
 * @param {JournalEntry | null | undefined} journalEntry
 * @returns {{ roots: Array<object>, flat: Array<object> }}
 */
export function buildOutlineTree(journalEntry) {
  const { roots: structRoots } = buildSortedOutlineStructure(journalEntry);
  if (structRoots.length === 0) return { roots: [], flat: [] };

  const flat = [];

  /**
   * @param {{ page: JournalEntryPage, isAct: boolean, depth: number, children: Array<object> }} entry
   * @param {typeof EMPTY_ACT_CONTEXT} actCtx
   */
  function wrapEntry(entry, actCtx) {
    const { page, isAct, depth } = entry;
    const sys = page.system ?? {};

    // Compute inherited defaults from top-down ancestor Act context in O(1)
    const effectiveScene = sys.sceneUuid ?? actCtx.sceneUuid ?? null;
    const spawnMatchesScene = actCtx.spawnFrom !== null && actCtx.spawnSceneUuid === effectiveScene;
    const inherited = {
      parentAct: actCtx.parentAct,
      sceneUuid: actCtx.sceneUuid,
      sceneFrom: actCtx.sceneFrom,
      playlistUuid: actCtx.playlistUuid,
      playlistPlaybackMode: actCtx.playlistPlaybackMode,
      playlistAutoStart: actCtx.playlistAutoStart,
      playlistFrom: actCtx.playlistFrom,
      spawnRegionUuid: spawnMatchesScene ? actCtx.spawnRegionUuid : null,
      spawnFrom: spawnMatchesScene ? actCtx.spawnFrom : null
    };
    const effective = buildEffectiveConfigFromInherited(page, inherited);

    const node = {
      id: page.id,
      uuid: page.uuid,
      name: page.name,
      page,
      nodeType: sys.nodeType ?? NODE_TYPES.STAGE,
      isAct,
      isScene: !isAct,
      isActive: sys.activeRun !== null && sys.activeRun !== undefined,
      parentNodeId: sys.parentNodeId ?? null,
      parentActId: effective.parentAct?.id ?? null,
      parentAct: effective.parentAct,
      effective,
      depth,
      hasScene: Boolean(effective.sceneUuid),
      sceneInherited: Boolean(effective.sources.scene),
      sceneInheritedFrom: effective.sources.scene,
      hasPlaylist: Boolean(effective.playlistUuid),
      playlistInherited: Boolean(effective.sources.playlist),
      playlistInheritedFrom: effective.sources.playlist,
      hasHandouts: effective.handoutUuids.length > 0,
      autoStartCombat: effective.autoStartCombat,
      archiveCount: Array.isArray(sys.archivePageIds)
        ? sys.archivePageIds.filter((ref) =>
          typeof ref === "string" && (ref.includes(".") || Boolean(journalEntry?.pages?.get?.(ref)))
        ).length
        : 0,
      hasChildren: entry.children.length > 0,
      firstPlayableChildId: null,
      firstPlayableChildName: null,
      canLaunch: !isAct,
      children: []
    };
    flat.push(node);

    // Propagate updated Act defaults to descendants when this node is an Act
    let childActCtx = actCtx;
    if (isAct) {
      const actHasOwnPlaylist = Boolean(sys.playlistUuid);
      const actHasOwnSpawn = Boolean(sys.spawnRegionUuid);
      childActCtx = {
        parentAct: page,
        sceneUuid: sys.sceneUuid ?? actCtx.sceneUuid,
        sceneFrom: sys.sceneUuid ? page.name : actCtx.sceneFrom,
        playlistUuid: actHasOwnPlaylist ? sys.playlistUuid : actCtx.playlistUuid,
        playlistPlaybackMode: actHasOwnPlaylist
          ? (sys.playlistPlaybackMode === PLAYBACK_MODES.ONCE ? PLAYBACK_MODES.ONCE : PLAYBACK_MODES.LOOP)
          : actCtx.playlistPlaybackMode,
        playlistAutoStart: actHasOwnPlaylist
          ? sys.playlistAutoStart !== false
          : actCtx.playlistAutoStart,
        playlistFrom: actHasOwnPlaylist ? page.name : actCtx.playlistFrom,
        spawnRegionUuid: actHasOwnSpawn ? sys.spawnRegionUuid : actCtx.spawnRegionUuid,
        spawnFrom: actHasOwnSpawn ? page.name : actCtx.spawnFrom,
        spawnSceneUuid: actHasOwnSpawn ? effectiveScene : actCtx.spawnSceneUuid
      };
    }

    node.children = entry.children.map((child) => wrapEntry(child, childActCtx));

    if (isAct) {
      for (const child of node.children) {
        if (!child.isAct) {
          node.firstPlayableChildId = child.id;
          node.firstPlayableChildName = child.name;
          break;
        }
        if (child.firstPlayableChildId) {
          node.firstPlayableChildId = child.firstPlayableChildId;
          node.firstPlayableChildName = child.firstPlayableChildName;
          break;
        }
      }
      node.canLaunch = Boolean(node.firstPlayableChildId);
    }

    return node;
  }

  const roots = structRoots.map((entry) => wrapEntry(entry, EMPTY_ACT_CONTEXT));
  return { roots, flat };
}

/**
 * Find the first playable child Stage (`nodeType === "stage"`) nested under `actPage`
 * in sorted outline pre-order, or `null` if the Act has no child Stages.
 * @param {JournalEntry | null | undefined} journalEntry
 * @param {JournalEntryPage | null | undefined} actPage
 * @returns {JournalEntryPage | null}
 */
export function findFirstPlayableChildScene(journalEntry, actPage) {
  if (!journalEntry || !actPage) return null;
  const { flat } = buildSortedOutlineStructure(journalEntry);
  const startEntry = flat.find((e) => e.page.id === actPage.id);
  if (!startEntry) return null;

  const findInChildren = (children) => {
    for (const child of children) {
      if (!child.isAct) return child.page;
      const nested = findInChildren(child.children);
      if (nested) return nested;
    }
    return null;
  };
  return findInChildren(startEntry.children);
}

/**
 * Determine the next playable Stage navigation target after ending `nodePage` in forward pre-order:
 * skips Acts (including empty Acts) and selects the next playable Stage node.
 * @param {JournalEntry | null | undefined} journalEntry
 * @param {JournalEntryPage} nodePage
 * @returns {JournalEntryPage | null}
 */
export function getNextNavigationTarget(journalEntry, nodePage) {
  if (!journalEntry || !nodePage) return null;
  const { flat } = buildSortedOutlineStructure(journalEntry);
  const idx = flat.findIndex((e) => e.page.id === nodePage.id);
  if (idx < 0) return null;

  for (let i = idx + 1; i < flat.length; i++) {
    if (!flat[i].isAct) {
      return flat[i].page;
    }
  }
  return null;
}
