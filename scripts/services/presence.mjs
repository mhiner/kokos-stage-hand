/**
 * @file Pure attendance tracking and time-window slicing helpers for Koko's Stage Hand.
 * Provides side-effect-free interval calculations (`buildInitialAttendees`, `closeOpenIntervals`,
 * `applyUserConnectionChange`, `applyHeartbeatTick`, `reopenConnectedAttendees`, and
 * `sliceAttendeesToWindow`) shared by the primary Session recorder and pure Stage archive slicing.
 */

/**
 * Return whether an attendance interval tuple `[startMs, endMs]` is currently open.
 * @param {unknown} pair
 * @returns {boolean}
 */
function isOpenInterval(pair) {
  return Array.isArray(pair) && pair.length >= 2 && (pair[1] === null || pair[1] === undefined);
}

/**
 * Snapshot all currently active users for a new run's `attendees` map.
 * @param {number} [now=Date.now()]
 * @returns {Record<string, object>}
 */
export function buildInitialAttendees(now = Date.now()) {
  const attendees = {};
  const timestamp = Number(now) || Date.now();
  for (const user of game.users ?? []) {
    if (!user.active) continue;
    attendees[user.id] = {
      userId: user.id,
      name: user.name ?? "Unknown",
      isGM: Boolean(user.isGM),
      characterName: user.character?.name ?? "",
      firstSeenAt: timestamp,
      lastSeenAt: timestamp,
      intervals: [[timestamp, null]]
    };
  }
  return attendees;
}

/**
 * Return a deep-cloned attendees map with every open `[startMs, null]` interval closed at `endMs`.
 * @param {Record<string, object>} attendees
 * @param {number} [endMs=Date.now()]
 * @returns {Record<string, object>}
 */
export function closeOpenIntervals(attendees, endMs = Date.now()) {
  const cloned = foundry.utils.deepClone(attendees ?? {});
  const safeEnd = Number(endMs) || Date.now();

  for (const entry of Object.values(cloned)) {
    if (!entry || typeof entry !== "object") continue;
    if (!Array.isArray(entry.intervals)) {
      entry.intervals = [];
      continue;
    }
    let closedAny = false;
    entry.intervals = entry.intervals.map((pair) => {
      if (isOpenInterval(pair)) {
        closedAny = true;
        const start = Number(pair[0]) || safeEnd;
        return [start, Math.max(start, safeEnd)];
      }
      return pair;
    });
    if (closedAny) {
      entry.lastSeenAt = Math.max(Number(entry.lastSeenAt) || 0, safeEnd);
    }
  }

  return cloned;
}

/**
 * Mutate a cloned attendees map in place for a single user connect/disconnect transition.
 * @param {Record<string, object>} attendeesMap
 * @param {{ id: string, name?: string, isGM?: boolean, character?: { name?: string } | null }} user
 * @param {boolean} connected
 * @param {number} timestamp
 */
function mutateUserConnection(attendeesMap, user, connected, timestamp) {
  if (!user?.id) return;
  const existing = attendeesMap[user.id];

  if (connected) {
    if (existing && typeof existing === "object") {
      existing.name = user.name ?? existing.name ?? "Unknown";
      existing.isGM = Boolean(user.isGM);
      existing.characterName = user.character?.name ?? existing.characterName ?? "";
      existing.lastSeenAt = Math.max(Number(existing.lastSeenAt) || 0, timestamp);
      if (!Array.isArray(existing.intervals)) existing.intervals = [];
      const hasOpen = existing.intervals.some(isOpenInterval);
      if (!hasOpen) {
        existing.intervals.push([timestamp, null]);
      }
    } else {
      attendeesMap[user.id] = {
        userId: user.id,
        name: user.name ?? "Unknown",
        isGM: Boolean(user.isGM),
        characterName: user.character?.name ?? "",
        firstSeenAt: timestamp,
        lastSeenAt: timestamp,
        intervals: [[timestamp, null]]
      };
    }
    return;
  }

  // Disconnected: close any open interval for this user
  if (existing && typeof existing === "object") {
    if (!Array.isArray(existing.intervals)) existing.intervals = [];
    let closedAny = false;
    existing.intervals = existing.intervals.map((pair) => {
      if (isOpenInterval(pair)) {
        closedAny = true;
        const start = Number(pair[0]) || timestamp;
        return [start, Math.max(start, timestamp)];
      }
      return pair;
    });
    if (closedAny) {
      existing.lastSeenAt = Math.max(Number(existing.lastSeenAt) || 0, timestamp);
    }
  }
}

/**
 * Pure helper: apply a user connect/disconnect transition to a cloned attendees map.
 * @param {Record<string, object>} attendees
 * @param {{ id: string, name?: string, isGM?: boolean, character?: { name?: string } | null }} user
 * @param {boolean} connected
 * @param {number} [now=Date.now()]
 * @returns {Record<string, object>}
 */
export function applyUserConnectionChange(attendees, user, connected, now = Date.now()) {
  const cloned = foundry.utils.deepClone(attendees ?? {});
  const timestamp = Number(now) || Date.now();
  mutateUserConnection(cloned, user, connected, timestamp);
  return cloned;
}

/**
 * Pure helper: apply a 60-second heartbeat tick to a cloned session/run object in O(U) time.
 * Updates `lastHeartbeatAt`, refreshes active users' `lastSeenAt` (re-opening if missing),
 * and self-heals any lingering open intervals for users no longer connected.
 * @param {object} run
 * @param {Iterable<object>} activeUsers
 * @param {number} [now=Date.now()]
 * @returns {object}
 */
export function applyHeartbeatTick(run, activeUsers, now = Date.now()) {
  const cloned = foundry.utils.deepClone(run);
  const timestamp = Number(now) || Date.now();
  cloned.lastHeartbeatAt = timestamp;
  cloned.attendees = cloned.attendees ?? {};

  const activeById = new Map();
  for (const user of activeUsers ?? []) {
    if (user?.id && user.active !== false) {
      activeById.set(user.id, user);
    }
  }

  // Ensure every currently connected user has updated lastSeenAt and an open interval
  for (const user of activeById.values()) {
    mutateUserConnection(cloned.attendees, user, true, timestamp);
  }

  // Close open intervals for any attendee no longer among active users (self-healing)
  for (const [userId, entry] of Object.entries(cloned.attendees)) {
    if (activeById.has(userId)) continue;
    if (!entry || !Array.isArray(entry.intervals)) continue;
    const hasOpen = entry.intervals.some(isOpenInterval);
    if (hasOpen) {
      mutateUserConnection(cloned.attendees, { id: userId }, false, timestamp);
    }
  }

  return cloned;
}

/**
 * Pure helper: reopen fresh `[now, null]` intervals for currently connected users when resuming a session.
 * @param {Record<string, object>} attendees
 * @param {Iterable<object>} activeUsers
 * @param {number} [now=Date.now()]
 * @returns {Record<string, object>}
 */
export function reopenConnectedAttendees(attendees, activeUsers, now = Date.now()) {
  const updated = foundry.utils.deepClone(attendees ?? {});
  const timestamp = Number(now) || Date.now();
  for (const user of activeUsers ?? []) {
    if (!user?.id || user.active === false) continue;
    mutateUserConnection(updated, user, true, timestamp);
  }
  return updated;
}

/**
 * Pure helper: slice a Session's attendees map down to `[startMs, endMs]` for a Stage archive.
 * Clips each attendee's `[start, end | null]` intervals to the Stage window and omits attendees
 * who were not connected during that Stage.
 * @param {Record<string, object>} attendees
 * @param {number} startMs
 * @param {number} endMs
 * @returns {Record<string, object>}
 */
export function sliceAttendeesToWindow(attendees, startMs, endMs) {
  const winStart = Number(startMs) || 0;
  const winEnd = Math.max(winStart, Number(endMs) || winStart);
  const sliced = {};

  for (const [userId, entry] of Object.entries(attendees ?? {})) {
    if (!entry || typeof entry !== "object") continue;
    const clipped = [];
    for (const pair of entry.intervals ?? []) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      if (pair[0] === null || pair[0] === undefined || pair[0] === "") continue;
      const rawStart = Number(pair[0]);
      const rawEnd = pair[1] === null || pair[1] === undefined || pair[1] === ""
        ? winEnd
        : Number(pair[1]);
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;

      const s = Math.max(rawStart, winStart);
      const e = Math.min(rawEnd, winEnd);
      if (e > s || (winStart === winEnd && rawStart <= winStart && rawEnd >= winEnd)) {
        clipped.push([s, e]);
      }
    }

    if (clipped.length === 0) continue;
    sliced[userId] = {
      userId: entry.userId ?? userId,
      name: entry.name ?? "Unknown",
      isGM: Boolean(entry.isGM),
      characterName: entry.characterName ?? "",
      firstSeenAt: clipped[0][0],
      lastSeenAt: clipped[clipped.length - 1][1],
      intervals: clipped
    };
  }

  return sliced;
}
