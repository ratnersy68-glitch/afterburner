# Deploying AFTERBURNER

**Live now:** game https://ratnersy68-glitch.github.io/afterburner/ · match server
`wss://afterburner-g51o.onrender.com` (Render, free plan). The allowed game address is set in both
`Dockerfile` and `render.yaml`; change both if the game moves. Setting `ALLOWED_ORIGINS` in Render's
dashboard did not reach the running server during the first deployment, which is why the address
is built into the image. A dashboard value still overrides it once the server is redeployed.

There are two pieces, plus the Google Sites page:

| Piece | What it is | Where it goes (free) |
|---|---|---|
| **Game** | static files built into `dist/` | GitHub Pages |
| **Match server** | a Node program with WebSockets, for online play and rankings | Render |
| **Google Sites page** | embeds the game and links to it | your site |

Free Flight works with the game alone. Online play, ranked play and leaderboards need the match server.

You need a **GitHub** account and a **Render** account (sign in to Render with GitHub). Free plans
and their limits change; check each provider's pricing page before relying on them.

The steps below use `YOU` for your GitHub user name and `SERVER` for the address Render gives the
match server (for example `afterburner-server-ab12.onrender.com`).

---

## 1. Put the project on GitHub

In a terminal, in the `afterburner` folder:

```bash
git init
```

```bash
git add .
```

```bash
git commit -m "AFTERBURNER"
```

On github.com, create a new **empty** repository called `afterburner` (no README, no licence), then:

```bash
git remote add origin https://github.com/YOU/afterburner.git
```

```bash
git branch -M main
```

```bash
git push -u origin main
```

The repository includes the original model files in `assets-src/` (36 MB). The missile models are
licensed CC-BY-NC-SA 4.0: sharing them is allowed for non-commercial use, with credit, under the same
licence. A school site is fine; selling the game is not, unless the missiles are replaced.

## 2. Account database on Neon

Accounts need a database that survives restarts (Render's free server loses its files).

1. On **https://neon.tech**, sign up (Sign in with GitHub works) and create a project, e.g.
   `afterburner`. Pick a region close to the Render server (Render's default is Oregon, US West).
2. On the project dashboard, click **Connect** and copy the connection string. It starts with
   `postgresql://` and contains a password: **treat it like one**. Don't paste it into chats or
   commit it.
3. On Render, open the match server → **Environment** → add `DATABASE_URL` with that string →
   **Save, rebuild and deploy**. The server creates its tables itself on first start.

Check it: `https://SERVER/api/status` shows `"storage":"postgres"`. The Docker image refuses to
start without `DATABASE_URL` (the deploy fails with "DATABASE_URL is not set" in Render's logs).

## 2b. Match server on Render

1. On render.com: **New → Blueprint**, pick the `afterburner` repository. Render reads `render.yaml`.
2. It asks for **ALLOWED_ORIGINS**. Enter the address the game will have, without a path:
   `https://YOU.github.io`
3. **Apply**. The first build takes a few minutes. Render shows the address, e.g.
   `https://afterburner-server-ab12.onrender.com`. That host name is `SERVER`.
4. Check it: open `https://SERVER/api/status` in a browser. It should show `{"ok":true,...}`.

What the free plan means for this game:

- **It sleeps** after about 15 minutes without visitors. The next player waits up to a minute; the
  game says "Match server not answering yet… still trying" and connects when it wakes.
- **No disk:** ranked records live in memory and a file that disappears on restart or redeploy, so
  **the leaderboard resets** then. For a lasting leaderboard, use a paid Render plan with a disk
  mounted at `/data`, or run the Docker image anywhere with a volume (section 7).

## 3. Game on GitHub Pages

1. Repository **Settings → Pages → Source: GitHub Actions**.
2. **Settings → Secrets and variables → Actions → Variables → New repository variable**:
   name `VITE_SERVER_URL`, value `wss://SERVER` (note `wss://`, not `https://`).
3. **Actions → Publish game → Run workflow** (it also runs on every push to `main`). It runs the
   tests, builds and publishes, in about three minutes.
4. The game is at `https://YOU.github.io/afterburner/`.

## 4. Check the deployment

From the `afterburner` folder:

```bash
npm run smoke -- https://YOU.github.io/afterburner/ wss://SERVER
```

It checks the page, the models, that the build points at your server, the server's health and
leaderboard, that other sites are refused and yours is allowed, and a real WebSocket join. It waits
up to 90 seconds for a sleeping server. Then play one match yourself between **two different
computers**.

## 5. Google Sites

1. Edit your site. **Insert → Embed → Embed code**, paste:

   ```html
   <iframe src="https://YOU.github.io/afterburner/" title="AFTERBURNER"
     style="width:100%;height:100%;border:0"
     allow="fullscreen; pointer-lock; autoplay; gamepad" allowfullscreen></iframe>
   ```

   (Or **Embed → By URL**, paste the game address and choose **Whole page**.)
2. Drag the embed's corners to make it large: full width and at least 600 pixels tall works well.
3. Add **Insert → Button**, label "Play full screen", link `https://YOU.github.io/afterburner/`.
   This is the fallback for anyone whose embed misbehaves.
4. **Publish**, then test in a private/incognito window, signed out, the way students will see it.

How the game behaves inside the embed:

- Google wraps embeds in its own frame and I could not confirm which permissions it passes on.
  If the mouse cannot be captured, the game switches to **cursor steering** by itself (cursor
  left/right turns, up/down climbs or dives, centre flies level) and says so on the HUD.
- The **Fullscreen** button only appears where fullscreen is allowed. The main menu also shows an
  "open AFTERBURNER in its own tab" link whenever the game is inside another page.
- Keys work after clicking into the game. Clicking elsewhere on the page pauses offline flights;
  online, the HUD shows "Click the game to take control".
- Progress (level, unlocks, callsign) is stored per browser. Some browsers keep embedded and
  direct-link storage apart, so a player may see two separate profiles.

## 6. School networks and Chromebooks

- Web filters sometimes block WebSockets or unfamiliar domains. Test from a school Chromebook **on the
  school network**. If online play cannot connect while Free Flight works, ask IT to allow
  `YOU.github.io` and `SERVER` (HTTPS and WebSockets).
- On first launch, machines with four cores or less or 4 GB or less start on **Low** graphics.
  Turn on **Settings → Show FPS counter** to see the frame rate and resolution scale.
- Many students behind one school address are fine: the per-address limits allow a whole class.

## 7. Running the match server yourself (Docker)

On any machine with Docker:

```bash
docker build -t afterburner-server .
```

```bash
docker run -d --restart unless-stopped -p 2567:2567 -e ALLOWED_ORIGINS=https://YOU.github.io -v afterburner-data:/data afterburner-server
```

Browsers need `wss://`, so put HTTPS in front, for example with Caddy:

```bash
caddy reverse-proxy --from game-server.your-school.org --to localhost:2567
```

Then build the game with `VITE_SERVER_URL=wss://game-server.your-school.org`. The volume keeps the
leaderboard across restarts.

## Updating

Push to `main`: GitHub Pages rebuilds the game and Render redeploys the server. If players load a
new game while the old server is still running (or the reverse), the game says the versions differ
and asks them to reload.

## Settings reference

| Where | Variable | Meaning |
|---|---|---|
| server | `ALLOWED_ORIGINS` | comma-separated game addresses allowed to play online, e.g. `https://YOU.github.io`. Unset = any site (fine for testing only) |
| server | `PORT`, `HOST` | listening address (Render sets `PORT`; the Docker image uses `0.0.0.0`) |
| server | `DATABASE_URL` | Postgres connection string for accounts and rankings (secret; set in the host's dashboard) |
| server | `REQUIRE_DATABASE` | set in the Docker image: refuse to start without `DATABASE_URL` |
| server | `DATA_FILE` | development only: accounts file when there is no database |
| server | `MAX_ROOMS` | rooms open at once, default 400 |
| game build | `VITE_SERVER_URL` | `wss://` address of the match server; unset = offline-only build |

## Known limits

- **Usernames are free text** (letters and numbers) and appear to other players and on the
  leaderboard. There is no word filter. To remove an account, delete its row from the `accounts`
  table in Neon's SQL editor (its sessions and ranking go with it).
- **Ranks can be gamed:** one person can play two browsers against each other.
- **Forgotten password and lost recovery code:** there is no email, so the account cannot be
  recovered by the player. You can delete it in Neon so they can sign up again.
- **Scale:** one server process with a JSON file. Fine for a class, a club or a school; not for
  thousands of players at once.
