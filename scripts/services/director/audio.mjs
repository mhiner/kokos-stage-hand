/**
 * @file Bound `Playlist` and `PlaylistSound` playback control and one-shot completion tracking.
 * Applies `PLAYBACK_MODES.ONCE` vs. `PLAYBACK_MODES.LOOP`, monitors sequential/shuffle one-shot
 * playlists via idempotent GM hooks so they stop after one full pass, and manages seamless
 * soundtrack start, handoff, and stop transitions across Stages.
 */

import { MODULE_ID, PLAYBACK_MODES } from "../../constants.mjs";

/**
 * Active one-shot sequential/shuffle playlists being monitored so they stop after one full pass.
 * @type {Map<string, { playedSoundIds: Set<string>, totalSounds: number }>}
 */
const oneShotPlaylists = new Map();

/** @type {boolean} */
let oneShotHooksInstalled = false;

/**
 * Install idempotent GM-only hooks to stop sequential/shuffle playlists after one full pass
 * when started with `PLAYBACK_MODES.ONCE`.
 */
function ensureOneShotPlaylistHooks() {
  if (oneShotHooksInstalled || typeof Hooks === "undefined" || typeof Hooks.on !== "function") return;
  oneShotHooksInstalled = true;

  Hooks.on("updatePlaylistSound", (sound, changed) => {
    if (!game.user?.isGM) return;
    const playlist = sound?.parent;
    if (!playlist?.id || !oneShotPlaylists.has(playlist.id)) return;
    if (changed?.playing !== true) return;

    const tracker = oneShotPlaylists.get(playlist.id);
    if (!tracker) return;
    if (tracker.playedSoundIds.has(sound.id) || tracker.playedSoundIds.size >= tracker.totalSounds) {
      oneShotPlaylists.delete(playlist.id);
      if (typeof playlist.stopAll === "function") {
        Promise.resolve(playlist.stopAll()).catch((err) => {
          console.warn(`${MODULE_ID} | Failed to stop one-shot playlist "${playlist.name}":`, err);
        });
      }
      return;
    }
    tracker.playedSoundIds.add(sound.id);
  });

  Hooks.on("updatePlaylist", (playlist, changed) => {
    if (changed?.playing === false && playlist?.id) {
      oneShotPlaylists.delete(playlist.id);
    }
  });

  Hooks.on("deletePlaylist", (playlist) => {
    if (playlist?.id) {
      oneShotPlaylists.delete(playlist.id);
    }
  });
}

/**
 * Apply `PLAYBACK_MODES.ONCE` or `PLAYBACK_MODES.LOOP` to a `PlaylistSound` or `Playlist` document.
 * @param {Playlist | PlaylistSound} doc
 * @param {string} [playbackMode="loop"]
 */
export async function applyAudioPlaybackMode(doc, playbackMode = PLAYBACK_MODES.LOOP) {
  if (!doc) return;
  const shouldLoop = playbackMode !== PLAYBACK_MODES.ONCE;

  if (doc.documentName === "PlaylistSound") {
    if (doc.parent?.id) oneShotPlaylists.delete(doc.parent.id);
    if (Boolean(doc.repeat) !== shouldLoop && typeof doc.update === "function") {
      await doc.update({ repeat: shouldLoop });
    }
    return;
  }

  if (doc.documentName === "Playlist") {
    const modes = globalThis.CONST?.PLAYLIST_MODES ?? {};
    const sequentialMode = modes.SEQUENTIAL ?? 0;
    const shuffleMode = modes.SHUFFLE ?? 1;
    const simultaneousMode = modes.SIMULTANEOUS ?? 2;
    const isSimultaneous = doc.mode === simultaneousMode;
    const isOrdered = doc.mode === sequentialMode || doc.mode === shuffleMode || doc.mode === undefined;
    const sounds = Array.from(doc.sounds ?? []);
    const desiredSoundRepeat = isOrdered ? false : shouldLoop;

    const updates = sounds
      .filter((s) => Boolean(s.repeat) !== desiredSoundRepeat && s.id)
      .map((s) => ({ _id: s.id, repeat: desiredSoundRepeat }));

    if (updates.length > 0 && typeof doc.updateEmbeddedDocuments === "function") {
      await doc.updateEmbeddedDocuments("PlaylistSound", updates);
    }

    if (isOrdered && !isSimultaneous && !shouldLoop && sounds.length > 0) {
      ensureOneShotPlaylistHooks();
      const existingTracker = doc.playing ? oneShotPlaylists.get(doc.id) : null;
      if (existingTracker) {
        existingTracker.totalSounds = sounds.length;
      } else {
        const alreadyPlayingIds = doc.playing
          ? sounds.filter((s) => s.playing && s.id).map((s) => s.id)
          : [];
        oneShotPlaylists.set(doc.id, {
          playedSoundIds: new Set(alreadyPlayingIds),
          totalSounds: sounds.length
        });
      }
    } else {
      oneShotPlaylists.delete(doc.id);
    }
  }
}

/**
 * Play a resolved `Playlist` or `PlaylistSound` document applying `playbackMode` (`"once"` | `"loop"`).
 * Shared by `startNodeAudio` (Launch) and `OutlineRunnerApp.#onToggleBoundAudio` (manual play).
 * @param {Playlist | PlaylistSound} doc
 * @param {{ playbackMode?: string, resumePaused?: boolean }} [options]
 */
export async function playAudioDocument(doc, { playbackMode = PLAYBACK_MODES.LOOP, resumePaused = false } = {}) {
  if (!doc) return;
  await applyAudioPlaybackMode(doc, playbackMode);

  if (doc.documentName === "PlaylistSound") {
    if (doc.parent && typeof doc.parent.playSound === "function") {
      await doc.parent.playSound(doc);
    }
    return;
  }

  if (doc.documentName === "Playlist") {
    if (resumePaused) {
      const pausedSound = Array.from(doc.sounds ?? []).find(
        (s) => s.pausedTime !== null && s.pausedTime !== undefined
      );
      if (pausedSound && typeof doc.playSound === "function") {
        await doc.playSound(pausedSound);
        return;
      }
    }
    if (typeof doc.playAll === "function") {
      await doc.playAll();
    }
  }
}

/**
 * Start a node's bound `Playlist` or `PlaylistSound`, stopping other playing playlists first.
 * Applies `playbackMode` (`"once"` vs. `"loop"`). When `keepIfPlaying` is true and the target
 * playlist/sound is already playing, playback continues uninterrupted without restarting from 0:00.
 * @param {string | null | undefined} playlistUuid
 * @param {{ keepIfPlaying?: boolean, playbackMode?: string }} [options]
 * @returns {Promise<Playlist | PlaylistSound | null>}
 */
export async function startNodeAudio(playlistUuid, { keepIfPlaying = false, playbackMode = PLAYBACK_MODES.LOOP } = {}) {
  if (!playlistUuid) return null;
  const doc = await fromUuid(playlistUuid).catch(() => null);
  if (!doc) {
    ui.notifications?.warn(game.i18n.localize("KOKOS_STAGE_HAND.Notifications.PlaylistMissing"));
    return null;
  }

  const isSound = doc.documentName === "PlaylistSound";
  const isPlaylist = doc.documentName === "Playlist";
  if (!isSound && !isPlaylist) {
    ui.notifications?.warn(game.i18n.localize("KOKOS_STAGE_HAND.Notifications.PlaylistMissing"));
    return null;
  }
  const targetPlaylist = isSound ? doc.parent : doc;

  // Stop other currently playing playlists for a clean scene audio transition
  for (const pl of game.playlists ?? []) {
    if (pl.playing && pl.id !== targetPlaylist?.id) {
      oneShotPlaylists.delete(pl.id);
      await pl.stopAll();
    }
  }

  if (isSound) {
    if (targetPlaylist) {
      for (const sound of targetPlaylist.sounds ?? []) {
        if (sound.playing && sound.id !== doc.id) {
          await targetPlaylist.stopSound(sound);
        }
      }
      if (keepIfPlaying && doc.playing) {
        await applyAudioPlaybackMode(doc, playbackMode);
        return doc;
      }
      await playAudioDocument(doc, { playbackMode });
    }
    return doc;
  }

  if (keepIfPlaying && doc.playing) {
    await applyAudioPlaybackMode(doc, playbackMode);
    return doc;
  }

  await playAudioDocument(doc, { playbackMode });
  return doc;
}

/**
 * Stop a node's bound `Playlist` or `PlaylistSound` on End Stage.
 * @param {string | null | undefined} playlistUuid
 */
export async function stopNodeAudio(playlistUuid) {
  if (!playlistUuid) return;
  const doc = await fromUuid(playlistUuid).catch(() => null);
  if (!doc) return;

  if (doc.documentName === "PlaylistSound") {
    if (doc.parent?.id) oneShotPlaylists.delete(doc.parent.id);
    if (doc.playing && doc.parent && typeof doc.parent.stopSound === "function") {
      await doc.parent.stopSound(doc);
    }
    return;
  }

  if (doc.id) oneShotPlaylists.delete(doc.id);
  if (doc.playing && typeof doc.stopAll === "function") {
    await doc.stopAll();
  }
}
