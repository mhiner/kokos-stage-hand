# Koko's Stage Hand

In theater, a **stage hand** works quietly behind the curtain—setting up, operating, and tearing down scenery, lighting, sound, and props so every performance runs smoothly without breaking the audience's immersion.

**Koko's Stage Hand** acts as the stage hand crew for your gaming sessions. Instead of juggling scenes, playlists, token placement, handouts, and prep notes in the middle of the gaming session, Koko's Stage Hand prepares and operates the live Foundry scene and soundtrack for you while keeping your GM notes and player handouts one click away. When the beat ends, it strikes the stage, cleanly—closing combat, stopping or handing off audio, and archiving the session's chat log, attendance, and timeline—so you can stay focused on running the game.

---

## Features

### Acts & Stages (Built on Standard Journals)
- **Acts** organize segments of your plot that share a purpose. An Act cannot be launched directly; instead, it supplies default values (**Bound Scene**, **Bound Playlist / Sound** + playback settings, and **Spawn Region**) inherited by any child Stage that leaves those fields blank. Launching an Act automatically starts its first child Stage.
- **Stages** are the playable locations or encounters where events unfold—either nested under an Act or placed directly at the root level. (Originally named *Scenes*, renamed to *Stages* to avoid confusion with Foundry's `Scene`.)
- **Journal Based:** Every Act and Stage is a standard templated `JournalEntryPage`  inside a regular `JournalEntry`, making entire sessions or campaigns portable through standard Foundry Compendiums.

### The Stage Runner

<img src="./images/stage_runner.png" alt="Stage Runner" width="300">

- A compact, dockable GM control panel accessible from:
  - The **Notes** layer in Foundry's left-hand Scene Controls (`fa-masks-theater`)
  - The **Open Koko's Stage Hand** header button on any world `JournalEntry`
  - The configurable keybinding (**`Alt/Option + Shift + T`** by default)
- **Start / End Session Bar:** When archiving is enabled, the Stage Runner header displays a **Start Session** / **End Session** control. Starting a session creates a `Session <start> (In Progress)` journal in your archive compendium and begins recording chat, attendance, and timeline events (including between-stage activity); ending the session ends any active Stage and finalizes the journal to `Session <start> - <end>`. Launching a Stage without an active session automatically starts one, and an optional setting can auto-start a session as soon as the GM and at least one player are present. Since the logging occurs on the GM session, the GM must be present for a session to be recorded.
- **One-Click Stage Transitions:** Launch or end Stages directly from the outline tree, preview bound Foundry scenes, toggle the bound audio, and view past archives.
- **Player Handouts:** Present a linked handout through Foundry's native **Show Players** dialog; once shared with players, the handout automatically opens in read mode for the GM as well.
- **Inline GM Notes Split Pane:** GM notes give the GM private notes they can refer to for a whole act or specific stage.  If a stage has a parent act, both sets of notes are visible in the GM Notes Pane.

### Live Scene Setup, Audio & Teardown

<img src="./images/session_active.png" alt="Session Active" width="300">

- **Launch a Stage:**
  - Activates the configured Foundry `Scene`.
  - Places tokens for connected non-GM players who don't yet have a token on the scene inside a configured Foundry `Region` without stacking tokens on the same grid space (existing tokens remain untouched).
  - Starts the bound `Playlist` or `Track` when **Start at load** is checked and applies the configured **Playback Style** (`Play Once` or `Continual Loop`)
  - Optionally creates and starts a `Combat` encounter when **Auto-Start Combat** is enabled.
- **End Stage:**
  - Prompts the GM, showing active combat status, message count to archive, and the next Stage.
  - The GM can hit **`Activate <Next Stage>`** to transition straight into the next stage or simply end the current stage.

### Read-Only Scene Archives, Timeline & Exports

<img src="./images/session_log.png" alt="Session Log" width="300">

- **Session Archives:** When archiving is enabled, each session is saved as a read-only (`kokos-stage-hand.sceneArchive`) page inside a `Session <start> - <end>` journal in the configured world Compendium (`Scene Archives` by default). The session archive records all session chat, attendance, and timeline events—both between Stages and during Stages—with start and end milestones marking each Stage.
- **Optional Separate Stage Archives:** Enable **Create Separate Stage Archives** in module settings to *also* save an individual archive page for each completed Stage inside `<DirectorJournal>-archive`. Separate Stage archives are automatically linked from both the Session Archive header (**Linked Stage Archives**) and each Stage's **Node Ended** timeline entry.
- **Attendance & Active Duration:** Automatically tracks GM and player presence and active time across the entire session (and slices attendance per Stage when separate Stage archives are enabled).
- **Time-Aligned Chat Log & Timeline:** Renders archived chat using Foundry's native `ChatMessage#renderHTML()` alongside a chronological **Timeline** column recording session start/end, Stage activations and completions, Foundry scene switches, combat start/turns/rounds/end, shown handouts, and custom entries submitted by other modules.
- **Player-Safe Offline Exports:** Export any archive to a self-contained **HTML** file or **Markdown** document. Whispers, blind rolls, `<section class="secret">` blocks, and hidden turns/targeted handouts are excluded by default, with a GM-only checkbox to include them when needed.

### Durability & Crash Recovery
- All state mutations execute strictly on GM clients to prevent multi-client race conditions.
- A single 60-second durability heartbeat persists active session metadata (attendance intervals and timeline events) in a hidden world setting (`kokos-stage-hand.activeSession`) until the session ends, when it is cleared and archived to the GM-owned Compendium.
- If a GM disconnects or reloads mid-session, Koko's Stage Hand detects the unclosed session on reconnect, caps open attendance intervals at the last heartbeat, and prompts to **Continue Session**, **End Previous & Start New**, or **End Previous** (automatically finalizing any unfinished Stage alongside it).
- **Privacy Note:** Because Foundry broadcasts `scope: "world"` settings to connected clients while a session is active, technically inclined players inspecting browser DevTools mid-session could view in-flight session metadata (including hidden NPC turn names) prior to session archiving. Once archived, player visibility is enforced normally by Compendium permissions and export filters.  I will look into moving the session metadata to flags on a GM-Only journal in the future but for the moment consider the amount of information being leaked to be minimal.

---

## Requirements & Compatibility

- **Foundry VTT:** Minimum **v13**, Verified **v14**
- **Game Systems:** System-agnostic (does not depend on any specific system's actor, item, or roll schema)
- **Dependencies:** None

---

## Installation

### Manual / Local Installation
1. Copy or symlink this repository into your Foundry VTT `Data/modules/` directory using the exact module ID as the folder name:
   ```text
   <Foundry User Data>/Data/modules/kokos-stage-hand
   ```
2. Restart Foundry VTT (or return to Setup) so Foundry discovers the module manifest.
3. Launch your world, open **Settings → Manage Modules**, enable **Koko's Stage Hand**, and save.

---

## Quick Start

1. **Create a Director Journal:** In Foundry's Journal sidebar, create a new `JournalEntry` (e.g., *Session 01 — The Hollow Inn*).
2. **Add Acts and Stages:** Add new pages of type **Scene Node**:
   - Create an **Act** page to hold shared defaults (Foundry Scene, Playlist/Sound, Spawn Region, and Act-level GM Notes).
   - Add child **Stage** pages via the **Add Child Stage** button on the page view (or by setting **Parent Node** in Edit mode), overriding only the bindings unique to that beat.
3. **Open the Stage Runner:** Press **`Alt/Option + Shift + T`**, click the **Open Koko's Stage Hand** button in the Journal window header, or click the theater-masks tool under **Notes** in Scene Controls.
4. **Run Your Session:**
   - Click the **Play** button on a Stage (or on an Act to start its first Stage) to activate the scene, place missing player tokens, cue audio, and begin tracking attendance and timeline events.
   - Use the row buttons to open handouts, toggle music, preview the map, or view/edit GM notes inline.
   - Click **End Stage** when finished to wrap combat, archive the run, and optionally jump straight into the next Stage.

---

## Settings & Keybindings

| Setting / Keybinding | Scope | Default | Description |
|---|---|---|---|
| **Create Scene Archives** (`enableArchiving`) | World | `true` | Master toggle for creating immutable Session Archives (and optional Stage Archives) in the configured compendium. |
| **Archive Compendium Name** (`archiveCompendiumName`) | World | `Scene Archives` | Name of the world `JournalEntry` Compendium pack where archives are stored (created automatically if absent). |
| **Create Separate Stage Archives** (`createSeparateStageArchives`) | World | `false` | In addition to recording all session events (with Stage start/end milestones) into the Session archive, also saves an individual Scene Archive page per completed Stage. |
| **Auto-Start Session When Players Join** (`autoStartSessionOnPlayer`) | World | `false` | Automatically starts a Session once the GM and at least one player are connected (otherwise use **Start Session / End Session** in the Stage Runner). |
| **Open Stage Runner** (`openOutlineRunner`) | GM Keybinding | `Alt/Option + Shift + T` | Opens or focuses the Stage Runner window. |

---

## Developer API & Hooks

### Public API
Access module utilities and constants via:
```js
const api = game.modules.get("kokos-stage-hand")?.api;
```
Exposes `MODULE_ID`, `SUBTYPES`, `NODE_TYPES`, `PLAYBACK_MODES`, `HOOKS`, `SETTINGS`, `HEARTBEAT_INTERVAL_MS`, `TEMPLATES`, `models`, `sheets`, `apps`, `director`, `presence`, `session`, `timeline`, `exporter`, `addTimelineEntry(entry, options)`, and `openRunner(options)`.

### Lifecycle Hooks
| Hook | Arguments | Cancelable | Fired When |
|---|---|---|---|
| `kokos-stage-hand.preLaunchNode` | `(nodePage)` | Yes (return `false`) | Immediately before launching a Stage. |
| `kokos-stage-hand.launchNode` | `(nodePage, run)` | No | After a Stage has launched and `activeRun` is live. |
| `kokos-stage-hand.preEndNode` | `(nodePage, run)` | Yes (return `false`) | After GM confirmation and right before timeline flush & teardown (entries pushed here are included in the archive). |
| `kokos-stage-hand.archiveScene` | `(nodePage, archivePage)` | No | After an immutable `sceneArchive` page has been created (only when archiving is enabled). |
| `kokos-stage-hand.endNode` | `(nodePage, { archivePage, nextNode, activatingNext })` | No | After Stage teardown completes (always fires, even if archiving is disabled, and strictly before any chained `Activate <Next>` launches). |
| `kokos-stage-hand.addTimelineEntry` | `(entry, options)` | No | Push hook listened to by Koko's Stage Hand so external add-ons can record custom timeline entries with zero hard dependency. |
| `kokos-stage-hand.sessionStarted` | `(sessionState)` | No | Fired when a Session begins. |
| `kokos-stage-hand.sessionEnded` | `({ session, sessionJournal, archivePage })` | No | Fired after a Session is finalized and archived. |

### Adding Custom Timeline Entries from Another Module
Other modules or macros can append entries to the active Session's archive timeline (automatically sliced into any separate Stage archive if a Stage is active) in two ways:

1. **Zero-dependency push hook** (safe to call even if Koko's Stage Hand is not installed):
   ```js
   Hooks.callAll("kokos-stage-hand.addTimelineEntry", {
     label: "Weather Changed",
     detail: "Heavy thunderstorm rolled across the valley",
     source: "Simple Calendar",
     icon: "fa-solid fa-cloud-bolt",
     isHidden: false
   });
   ```
2. **Direct API call** (returns a `Promise<object | null>` resolving to the created event, or `null` if skipped/no active Session):
   ```js
   const event = await game.modules.get("kokos-stage-hand")?.api?.addTimelineEntry(
     {
       label: "Trap Armed",
       detail: "Poison dart pressure plate armed in corridor",
       source: "Monk's Active Tiles",
       icon: "fa-solid fa-burst",
       isHidden: true
     },
     { immediate: true }
   );
   ```

| Entry Field | Type | Required | Description |
|---|---|---|---|
| `label` | `string` | Yes | Short headline shown on the timeline card (max 200 chars). |
| `detail` | `string` | No | Additional context shown beneath the label (max 1000 chars). |
| `source` | `string` | No | Originating module/macro name displayed as a subtle badge (max 60 chars). |
| `icon` | `string` | No | Font Awesome class string (sanitized; defaults to `fa-solid fa-puzzle-piece`). |
| `isHidden` | `boolean` | No | Marks the entry GM-only; excluded from player views and default exports (`false` by default). |
| `timestamp` | `number` | No | Epoch milliseconds for chronological alignment (defaults to `Date.now()`). |
| `type` | `string` | No | Optional custom subtype preserved under `meta.customType`. |
| `meta` | `object` | No | Plain JSON-serializable metadata stored on the event. |

Optional second argument `options`: `{ immediate? }` to flush immediately instead of waiting for the 250 ms coalesce window. Only the authoritative GM persists entries—calls on player or secondary-GM clients are silently ignored to prevent duplicates.

#### Running Actions on Stage Start & End
```js
Hooks.on("kokos-stage-hand.launchNode", (stagePage, run) => {
  if (!game.user.isGM) return;
  // Run your add-on's start logic, and optionally log a timeline entry:
  Hooks.callAll("kokos-stage-hand.addTimelineEntry", {
    label: "Ambiance Presets Applied",
    detail: stagePage.name,
    source: "My Module"
  });
});

Hooks.on("kokos-stage-hand.endNode", (stagePage, { archivePage, nextNode, activatingNext }) => {
  if (!game.user.isGM) return;
  // Clean up or trigger your add-on's teardown action
});
```

---

## Project Structure

```text
/
├── module.json                  # Foundry v13+ module manifest & custom page subtypes
├── README.md
├── SPEC.md                      # Technical specification
├── AGENTS.md                    # Architecture & engineering constraints
├── lang/
│   └── en.json                  # English localization
├── styles/
│   └── kokos-stage-hand.css     # Scoped module styles
├── templates/
│   ├── outline-runner.hbs       # Stage Runner tree & active banner
│   ├── outline-runner-notes.hbs # Isolated inline GM Notes split pane
│   ├── scene-node-sheet.hbs     # Act/Stage authoring & view sheet
│   ├── archive-header.hbs       # Archive metadata, attendance & export toolbar
│   └── archive-log.hbs          # Archive chat log & timeline container
└── scripts/
    ├── main.mjs                 # Lifecycle hooks, settings, keybinding & public API
    ├── constants.mjs            # Module ID, subtypes, node types, hooks & templates
    ├── models/
    │   ├── scene-node.mjs       # TypeDataModel for Act/Stage nodes & legacy migration
    │   └── scene-archive.mjs    # Immutable TypeDataModel for archived runs
    ├── apps/
    │   ├── outline-runner.mjs   # AppV2 Stage Runner & inline GM Notes editor
    │   ├── scene-node-sheet.mjs # DocumentSheetV2 for authoring/viewing nodes
    │   └── scene-archive-sheet.mjs # DocumentSheetV2 for viewing/exporting archives
    └── services/
        ├── director.mjs         # Stage transition coordinator & public director interface
        ├── director/
        │   ├── outline.mjs      # Pure Act/Stage hierarchy, inheritance & navigation
        │   ├── tokens.mjs       # Grid-snapped Region spawn math & player token placement
        │   ├── audio.mjs        # Playback mode, one-shot hooks & audio transitions
        │   └── archives.mjs     # Archive Compendium/Journal storage & run message slicing
        ├── presence.mjs         # Pure attendance interval & time-window slicing helpers
        ├── session.mjs          # Primary Session recorder, 60s heartbeat, timeline queue & recovery
        ├── timeline.mjs         # Event builders, Foundry listeners & chronological row alignment
        ├── exporter.mjs         # Archive export download triggers & public exporter interface
        ├── exporter/
        │   ├── sanitize.mjs     # Whisper/secret filtering, HTML sanitization & metadata prep
        │   ├── html.mjs         # Standalone offline HTML5 archive builder & stylesheet
        │   └── markdown.mjs     # Chronological Markdown transcript builder
        └── utils.mjs            # Shared dependency-free queues & helpers
```
