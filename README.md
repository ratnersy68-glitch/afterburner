# AFTERBURNER

*Two pilots. One sky. One winner.* Browser fighter-jet game (Three.js, TypeScript, Vite).

**Play:** https://ratnersy68-glitch.github.io/afterburner/

## Run

```bash
npm install
npm run dev
```

For online play, also start the match server in a second terminal:

```bash
npm run server
```

**Online 1v1:** choose **Play Online** for a quick match, or **Private Match** to create a room and
give the six-character code to the other pilot. Two tabs on one computer work for a try-out.

**Two computers on the same network:** start the server with `HOST=0.0.0.0 npm run server` and the
game with `npm run dev -- --host`; the other computer opens `http://<your-computer's-address>:5173`.
Both then accept connections from the whole network, so only do this on one you trust.

**Free Flight:** open http://localhost:5173, choose **Free Flight**, pick a map, opponents (0-3 AI
bandits) and difficulty, press **Take off**. Aircraft, paint and tail markings are chosen in the
**Hangar**; contrail colour, title and banner in **Pilot Profile**.
`?map=canyon` (or `storm`, `city`) preselects a Free Flight map.

Mouse steers, W/S throttle, A/D roll, Q/E yaw, Shift afterburner. Left mouse (or Space) cannon,
right mouse (or G) missile, F flares, Tab scoreboard, C camera, Esc pause.
Asset check page: http://localhost:5173/viewer.html?id=f22

**Putting it online and on Google Sites:** see [DEPLOY.md](DEPLOY.md) (GitHub Pages for the game,
Render or Docker for the match server, the Google Sites embed, and `npm run smoke` to check a
deployment).

Other commands: `npm test` (flight, combat, AI, maps, progression, server limits and two-client
online tests, about a minute), `npm run build` (static site in `dist/`; set
`VITE_SERVER_URL=wss://your-server` to enable online play), `npm run server:build` then
`npm run server:start` (match server; see DEPLOY.md for its settings), `npm run assets` (rebuild
models from `assets-src/`, needs Blender). `embed-test.html` (dev server only) frames the game in a
strict sandbox with no mouse capture or fullscreen.

## Status

| Phase | Scope | State |
|---|---|---|
| 1 | Asset preparation, manifest | Done |
| 2 | Free Flight: Cloud Nine, flight model, controls, cameras | Playable; frame rate not yet measured on target hardware |
| 3 | Combat, damage, effects, respawn, AI opponents | Done offline; not yet played hands-on |
| 4 | Colyseus server, 1v1, private rooms, rematch | Done locally; not yet tried between two computers or over the internet |
| 5 | Main menu, hangar, HUD, audio, transitions | Done; sound not yet judged by ear |
| 6 | Maps, ranked play, leaderboards, progression, customization | Done, except Squadron (2v2/4v4) and new aircraft (all supplied models are in use); new maps not yet measured for frame rate |
| 7 | Optimization, deployment, Google Sites | Deployed: game on GitHub Pages, match server on Render; smoke test and a live online match pass. Not yet tried inside a real Google Sites page, on a Chromebook, or between two separate computers |

## Presentation

- All sound and music is synthesized in `src/audio.ts`; separate sliders for effects, engine/wind
  and music. Browsers only start audio after the first click or key press.
- The online countdown opens on a cinematic pass and the results screen orbits the winner. Being
  shot down shows an orbit of the wreck; there is no recorded replay.

## Performance

- First launch picks **Low** graphics on machines reporting four cores or less, or 4 GB or less
  (typical school Chromebooks); others start on Medium. Dynamic resolution drops to 55 % when the
  frame rate falls under 45.
- Each map is built only when used; every shader is compiled behind the loading screen, so the
  fight does not stutter on its first explosions or trails.
- Scene size with four aircraft (Low / Medium): about 82k / 134k triangles and 70 draw calls on most
  maps, 148k / 222k in Midnight City (its 4,400 towers are one draw call).
- Measured only on the development Mac: under 1 ms of CPU per frame. No Chromebook has been
  measured yet; use **Settings → Show FPS counter** on one.
- Switching maps repeatedly does not leak GPU memory (checked over twelve switches).

## Maps

| Map | What it is |
|---|---|
| Cloud Nine | golden-hour cumulus over a coast |
| Deadman's Canyon | terraced desert mesas cut by winding canyons, ranges at the edge |
| Pacific Storm | overcast, rain, lightning with thunder, open sea and volcanic islands |
| Midnight City | night, about 4,400 lit towers (one instanced draw), lamp-lit streets, a river |

The ground for every map is a deterministic function in `shared/terrain.ts`, so the server collides
with the same mesas, islands and towers the player sees. City towers are solid. Bots plan against
the city skyline rather than the street. Quick (ranked) matches pick a map at random; private rooms
choose one. Only the map in use is built.

## Progression (all cosmetic)

- **XP and levels** (1-40): offline, each AI bandit shot down pays 20/35/55 XP by difficulty; online,
  XP is paid at the end of a match (completion, win, eliminations, damage, flawless bonus).
- **Unlocks by level:** four extra paints, four tail markings, six contrail colours, titles and
  profile banners. Some titles come from achievements instead.
- **14 achievements**, e.g. Ace Hunter, Untouchable, Canyon Runner (15 s within 150 m of the ground
  in Deadman's Canyon), Globetrotter (all four maps).
- Progress is saved to the pilot's **account** (below). Unlocks are checked in the browser only:
  since they are cosmetic, a modified client could show a locked paint but gain nothing.

## Accounts

- **Everyone logs in before playing:** username (3-16 letters, numbers, `-`, `_`; shown to other
  players) and a password of at least 8 characters. No email is collected.
- At sign-up, and after every password reset, the game shows a one-time **recovery code**. It is
  the only way to reset a forgotten password.
- Progress (level, XP, unlocks, achievements, stats) is saved to the account: right after each
  match, every ten seconds while it changes, and when the page closes. A copy stays in the browser,
  so a save that fails is sent again at the next login. Graphics and key settings stay per computer.
- A guest's existing progress in that browser carries into the account created there.
- Pilot Profile has **Log out** and **Delete account** (needs the password; removes progress and
  ranking).
- Server side (`server/accounts.ts`): passwords and recovery codes are stored as scrypt hashes,
  sessions as SHA-256 hashes of random 90-day tokens. Login and reset attempts are rate-limited
  per network and per username. Tokens travel in request bodies, never in URLs.
- Storage (`server/db.ts`): Postgres when `DATABASE_URL` is set (production: Neon), otherwise a
  JSON file for development (`data/accounts.json`). The Docker image refuses to start without a
  database so accounts can never silently vanish on a restart.
- Builds without a match server (no `VITE_SERVER_URL`) skip login and keep a local guest profile.

## How online play works

- The server simulates the match at 60 Hz and sends snapshots at 30 Hz. Clients send only inputs
  (one is applied per tick), so position, damage and score cannot be set by a client.
- Your own aircraft is predicted and then reconciled; the opponent is drawn about 100 ms in the past.
  Cannon hits are checked against where the shooter saw the target (rewind capped at 300 ms).
- A point is each aircraft the opponent loses, including crashes. Time-up ties go to damage dealt.
- A dropped pilot has 20 s to return (a page reload counts); the match waits. Leaving forfeits.
- Private rooms allow up to eight spectators.
- **Ranked:** Play Online (quick match) is rated with Elo, starting at 1000. Tiers: Cadet (first five
  placement matches), Bronze, Silver 1050, Gold 1150, Platinum 1250, Diamond 1350, Ace 1450, Sky
  Legend 1600. Seasons follow calendar quarters; a new season eases each rating halfway back to 1000.
  Leaving a match counts as a loss. Private matches are never rated.
- **Leaderboard:** `POST /api/leaderboard` on the match server (top 50 this season, plus your row).
  Ratings belong to accounts and are stored in the database.
- Nothing stops one person from rating two accounts against each other. Treat the leaderboard as
  friendly, not as anti-cheat-grade.

- **Internet limits** (`server/guard.ts`): only pages listed in `ALLOWED_ORIGINS` may matchmake or
  open a WebSocket; per-address limits on matchmaking (120/min), room creation (40/min) and open
  connections (80), generous enough for a classroom behind one address; at most 400 rooms. Browsers
  always send their origin; a non-browser client can omit or fake it, so this keeps other websites
  out rather than stopping a determined script. `GET /api/status` tells any page whether it is
  allowed, so a game on the wrong site explains why online play is unavailable.

Not built: Squadron 2v2/4v4, a word filter for usernames, email-based password reset.

## Layout

- `shared/` flight model, combat simulation, AI, protocol, map terrain, aircraft stats, cosmetics
  and progression rules (no DOM; used by both client and server)
- `server/` Colyseus match rooms, ranked store and leaderboard; `src/net/` client prediction and connection
- `src/world/` sky, ground, clouds and weather per map; `src/profile.ts` local pilot career
- `src/scenes/` hangar and menu backdrop
- `src/` rendering, input, camera, HUD, menus
- `tools/` Blender asset pipeline and `aircraft-meta.json` (names, attachment points, credits)
- `public/models/manifest.json` generated asset manifest

## Combat rules (all fictional arcade values, in `shared/combat.ts`)

- **Cannon** overheats after about 2.4 s of continuous fire. Rounds close to the lead marker are
  nudged onto it.
- **Missiles** (4, rearm 12 s) need 1.4 s of lock. Beat one with a break turn when it is roughly
  300-500 m away, or flares dropped inside 900 m.
- **Health** depends on durability. Death costs a 4 s respawn, far from the enemy, with 2.5 s of
  protection that ends when you fire.
- **Balance** was only checked bot against bot (veteran): win share per aircraft 38-63 %.

## Asset notes

- The six-jet collection ships **without textures**; paint schemes are generated in a shader.
- Landing gear: hidden in flight for the collection jets; the Su-30 clip (gear retraction) is
  held at its final frame. The `low-poly fighter jet` has no gear. Su-30 and that jet have no
  cockpit interior.
- No separate control-surface or swing-wing parts exist, so nothing else is animated.
- `lpMilitary.unitypackage` contains infantry characters and rifles only; unused.
- Missile models are **CC-BY-NC-SA 4.0**: non-commercial use only. Other models are CC-BY 4.0
  and must stay credited (the credits are listed in the menu).
- Aircraft are given fictional names and fictional, equal-budget handling ratings.
