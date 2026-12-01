// Menus: offline sortie setup, online lobby, results, pause and settings.
import type { Difficulty } from '../../shared/ai';
import { AIRCRAFT, DEFAULT_AIRCRAFT } from '../../shared/aircraft';
import { sanitizeRules, type Loadout, type RoomInfo, type Rules } from '../../shared/protocol';
import { isMapId, MAP_IDS, MAP_INFO, type MapId } from '../../shared/terrain';
import { loadManifest, type Manifest } from '../aircraft/model';
import { BANNERS, DECALS, hexColor, PAINTS, TITLES, TRAILS } from '../../shared/cosmetics';
import { ACHIEVEMENTS, seasonLabel, START_RATING } from '../../shared/progression';
import type { Notice } from '../profile';
import type { Game, Sortie } from '../game';
import { AccountClient, AccountProblem, type Account } from '../net/account';
import { Connection, serverStatus, serverUrl, type ConnectionHandlers } from '../net/connection';
import { OnlineSession } from '../net/onlineSession';
import { ACTIONS, DEFAULTS, saveSettings, type Action, type Settings } from '../settings';
import { escapeHtml } from './combatHud';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const PANELS = ['login', 'recovery', 'menu', 'free', 'online', 'hangar', 'pilot', 'leaders', 'pause', 'lobby', 'results', 'matchmenu', 'settings'] as const;
type Panel = (typeof PANELS)[number];
/** Panels that sit over a live flight or match. */
const OVER_MATCH: Panel[] = ['pause', 'results', 'matchmenu'];

const keyName = (code: string) =>
  code.replace(/^Key/, '').replace(/^Digit/, '').replace('ShiftLeft', 'Shift').replace('Arrow', '↕ ').replace('↕ Up', '↑').replace('↕ Down', '↓').replace('↕ Left', '←').replace('↕ Right', '→');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type AuthMode = 'login' | 'register' | 'recover';

export async function initMenu(game: Game): Promise<void> {
  const manifest = await loadManifest();
  const menus = new Menus(game, manifest);
  await menus.start();
}

class Menus {
  private status = $('load-status');
  private panel: Panel | null = null;
  private settingsReturn: Panel = 'menu';
  private loading = false;
  private hangarPick = '';

  // online
  private connection: Connection | null = null;
  private session: OnlineSession | null = null;
  private info: RoomInfo | null = null;
  private building = 0; // match number whose aircraft are loading
  private joining = false;
  private reachable = false;
  private watchTimer = 0;
  private cheered = 0; // match whose result has been announced
  private generation = 0; // only the newest connection may drive the screens

  // accounts
  private account = new AccountClient();
  private authMode: AuthMode = 'login';
  private signedIn: (() => void) | null = null;
  private authBusy = false;

  constructor(private game: Game, private manifest: Manifest) {}

  private show(panel: Panel | null): void {
    const previous = this.panel;
    this.panel = panel;
    for (const p of PANELS) $(p).hidden = p !== panel;
    const game = this.game;
    const inGame = panel === null;
    // settings opened from a flight stays over that flight
    const overMatch = inGame || OVER_MATCH.includes(panel!) || (panel === 'settings' && OVER_MATCH.includes(this.settingsReturn));
    if (!overMatch) {
      const stage = panel === 'hangar' ? 'hangar' : 'showcase';
      if (game.stage !== stage) this.flash();
      game.setStage(stage);
    }
    game.input.active = inGame;
    // Offline, a menu freezes the world. Online it carries on behind the menu.
    game.running = overMatch && (inGame || this.session !== null);
    game.hud.show(inGame || (this.session !== null && panel === 'matchmenu'));
    if (!inGame) game.input.release();

    const wide = innerWidth > 760;
    game.covered =
      panel === null ? { left: 0, right: 0 }
        : panel === 'hangar' ? { left: wide ? 250 : 0, right: wide ? 300 : 0 }
          : { left: $(panel).offsetWidth, right: 0 };

    if (panel && panel !== previous) {
      $(panel).querySelector<HTMLElement>('.primary, .menu-list button, [aria-selected="true"]')?.focus({ preventScroll: true });
    }
  }

  private flash(): void {
    const el = $('fade');
    el.classList.remove('flash');
    void el.offsetWidth; // restart the animation
    el.classList.add('flash');
  }

  private enterCockpit(): void {
    this.show(null);
    (document.activeElement as HTMLElement | null)?.blur();
    if (!this.session?.spectating) this.game.input.lockPointer();
  }

  private progress(fraction: number | null, text = ''): void {
    const el = $('loading');
    if (fraction === null) {
      el.classList.add('done');
      setTimeout(() => {
        if (el.classList.contains('done')) el.hidden = true;
      }, 500);
      return;
    }
    el.hidden = false;
    el.classList.remove('done');
    $('loading-bar').style.transform = `scaleX(${fraction})`;
    $('loading-text').textContent = text;
  }

  async start(): Promise<void> {
    const params = new URLSearchParams(location.search);
    const wanted = params.get('aircraft');
    if (wanted && AIRCRAFT[wanted]) this.game.settings.aircraft = wanted;
    if (!AIRCRAFT[this.game.settings.aircraft]) this.game.settings.aircraft = DEFAULT_AIRCRAFT;
    if (!PAINTS[this.game.settings.paint]) this.game.settings.paint = 'ghost';

    const select = $<HTMLSelectElement>('lobby-aircraft');
    for (const a of this.manifest.aircraft) select.add(new Option(`${a.name} — ${AIRCRAFT[a.id].difficulty}`, a.id));
    for (const [key, p] of Object.entries(PAINTS)) {
      if (this.game.profile.unlocked('paint', key).ok) $<HTMLSelectElement>('lobby-paint').add(new Option(p.label, key));
    }
    for (const id of ['sel-free-map', 'sel-map']) {
      const sel = $<HTMLSelectElement>(id);
      for (const m of MAP_IDS) sel.add(new Option(MAP_INFO[m].name, m));
    }
    const freeMap = $<HTMLSelectElement>('sel-free-map');
    const wantedMap = params.get('map');
    if (isMapId(wantedMap)) freeMap.value = wantedMap;
    const describe = () => ($('free-map-note').textContent = MAP_INFO[freeMap.value as MapId].blurb);
    freeMap.addEventListener('change', describe);
    describe();
    const bandits = params.get('bandits');
    if (bandits && /^[0-3]$/.test(bandits)) $<HTMLSelectElement>('sel-bandits').value = bandits;
    $('credits').innerHTML = Object.values(this.manifest.credits)
      .map((c) => `<li><a href="${c.source}" target="_blank" rel="noopener">${c.title}</a> by ${c.author} — ${c.license}</li>`)
      .join('');

    this.bindSound();
    this.bindNavigation();
    this.bindHangar();
    this.bindOffline();
    this.bindOnline();
    this.bindSettings();
    this.bindAccount();

    this.progress(0.5, 'Loading aircraft');
    try {
      await this.game.setPreview(this.game.settings.aircraft, this.game.settings.paint);
    } catch (err) {
      this.status.textContent = `Could not load the aircraft: ${(err as Error).message}`;
    }

    // Everyone logs in (builds without a match server keep a local guest profile).
    if (serverUrl()) {
      this.progress(null);
      await this.signIn();
    } else {
      this.game.profile.adoptGuest();
    }
    this.drawCard();

    // A reload during a match: try to take the held seat back.
    if (serverUrl()) {
      this.progress(0.8, 'Checking for a match in progress');
      this.show('menu'); // the room's first message replaces this if there is one
      const resumed = await Connection.resume(this.handlers()).catch(() => null);
      if (resumed) {
        this.connection = resumed;
        this.progress(null);
        return;
      }
    }
    this.progress(1, 'Ready');
    this.show('menu');
    this.progress(null);
  }

  // ---- sound and navigation ---------------------------------------------

  private bindSound(): void {
    const unlock = () => this.game.sfx.unlock();
    addEventListener('pointerdown', unlock, { capture: true });
    addEventListener('keydown', unlock, { capture: true });
    let hovered: Element | null = null;
    addEventListener('pointerover', (e) => {
      const button = (e.target as Element).closest?.('button:not(:disabled)') ?? null;
      if (button && button !== hovered) this.game.sfx.hover();
      hovered = button;
    });
    addEventListener('click', (e) => {
      if ((e.target as Element).closest?.('button')) this.game.sfx.click();
    });
  }

  private bindNavigation(): void {
    for (const b of document.querySelectorAll<HTMLElement>('[data-go]')) {
      b.addEventListener('click', () => {
        const to = b.dataset.go!;
        if (to === 'quick' || to === 'private') this.openOnline(to);
        else if (to === 'hangar') this.openHangar();
        else if (to === 'settings') this.openSettings('menu');
        else if (to === 'pilot') this.openPilot();
        else if (to === 'leaders') void this.openLeaders();
        else this.show(to as Panel);
      });
    }
    for (const b of document.querySelectorAll('[data-back]')) b.addEventListener('click', () => this.back());
    addEventListener('keydown', (e) => {
      if (e.code !== 'Escape') return;
      if (this.panel === 'free' || this.panel === 'online' || this.panel === 'hangar' || this.panel === 'pilot' || this.panel === 'leaders') this.back();
      else if (this.panel === 'settings') this.show(this.settingsReturn);
    });
    const fullscreen = $('btn-fullscreen');
    fullscreen.addEventListener('click', () => {
      if (document.fullscreenElement) void document.exitFullscreen();
      else void document.documentElement.requestFullscreen().catch(() => {
        this.status.textContent = 'Fullscreen is blocked here. Open the game in its own tab for fullscreen.';
      });
    });
    fullscreen.hidden = !document.fullscreenEnabled;

    // Embedded (Google Sites and the like): offer the game in its own tab.
    let framed = true;
    try {
      framed = window.self !== window.top;
    } catch {
      /* a cross-origin parent: framed */
    }
    if (framed) {
      $('embed-note').hidden = false;
      $<HTMLAnchorElement>('embed-link').href = location.href.split('#')[0];
    }
    const input = this.game.input;
    // cursor steering is in use whenever the pointer is not captured after a refusal
    const freeAim = () => input.lockRefused && !input.locked;
    input.onLockRefused = () => document.body.classList.toggle('free-aim', freeAim());
    document.addEventListener('pointerlockchange', () => document.body.classList.toggle('free-aim', freeAim()));
    // a click outside the frame takes the keyboard with it
    addEventListener('blur', () => {
      if (this.panel !== null) return;
      if (!this.session) input.onPauseRequest(); // offline: hold the world still
    });
    const focus = $('hud-focus');
    setInterval(() => {
      focus.hidden = this.panel !== null || document.hasFocus();
      $('hud-steer').hidden = !freeAim();
    }, 300);
  }

  private back(): void {
    clearInterval(this.watchTimer);
    // leaving the hangar without selecting restores the chosen aircraft
    if (this.panel === 'hangar') void this.game.setPreview(this.game.settings.aircraft, this.game.settings.paint);
    if (this.panel === 'pilot') this.drawCard();
    this.show('menu');
  }

  private openSettings(from: Panel): void {
    this.settingsReturn = from;
    this.show('settings');
  }

  private drawCard(): void {
    const { aircraft, paint } = this.game.settings;
    const model = this.manifest.aircraft.find((a) => a.id === aircraft)!;
    const livery = model.source === 'collection' ? PAINTS[paint].label : 'Factory paint';
    $('menu-aircraft').innerHTML = `<b>${model.name}</b><span>${livery}</span>`;
    const p = this.game.profile;
    const lv = p.level;
    const title = TITLES[p.cosmetics.title];
    const rank = p.ranked?.rank ?? 'Unranked';
    const banner = BANNERS[p.cosmetics.banner];
    const card = $('menu-pilot');
    card.style.background = `linear-gradient(100deg, ${hexColor(banner.from)}, ${hexColor(banner.to)})`;
    card.innerHTML =
      `<b>${escapeHtml(this.callsign())}</b><span>${p.cosmetics.title !== 'none' ? `${title.label} · ` : ''}Level ${lv.level} · ${rank}</span>` +
      `<div class="xpbar"><i style="transform:scaleX(${lv.need ? lv.into / lv.need : 1})"></i></div>`;
  }

  private callsign(): string {
    return this.game.profile.username ?? 'Pilot';
  }

  // ---- hangar -------------------------------------------------------------

  private bindHangar(): void {
    $('hangar-aircraft').replaceChildren(
      ...this.manifest.aircraft.map((a) => {
        const b = document.createElement('button');
        b.dataset.id = a.id;
        b.setAttribute('role', 'option');
        b.innerHTML = `<span>${a.name}</span><small>${AIRCRAFT[a.id].difficulty}</small>`;
        b.addEventListener('click', () => this.look(a.id, this.paintPick, this.decalPick));
        return b;
      }),
    );
    $('hangar-paints').replaceChildren(
      ...Object.entries(PAINTS).map(([key, p]) => {
        const b = document.createElement('button');
        b.dataset.paint = key;
        b.title = p.label;
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-label', p.label);
        b.style.background = `linear-gradient(135deg, ${hexColor(p.base)} 55%, ${hexColor(p.second)} 55%)`;
        b.addEventListener('click', () => this.look(this.hangarPick, key, this.decalPick));
        return b;
      }),
    );
    $('hangar-decals').replaceChildren(
      ...Object.entries(DECALS).map(([key, d]) => {
        const b = document.createElement('button');
        b.dataset.decal = key;
        b.setAttribute('role', 'radio');
        b.innerHTML = `<span>${d.label}</span><small></small>`;
        b.addEventListener('click', () => this.look(this.hangarPick, this.paintPick, key));
        return b;
      }),
    );
    $('btn-select').addEventListener('click', () => {
      this.game.settings.aircraft = this.hangarPick;
      this.game.settings.paint = this.paintPick;
      saveSettings(this.game.settings);
      this.game.profile.setCosmetic('decal', this.decalPick);
      this.drawCard();
      this.show('menu');
    });
  }

  private paintPick = 'ghost';
  private decalPick = 'none';

  private openHangar(): void {
    this.show('hangar');
    this.look(this.game.settings.aircraft, this.game.settings.paint, this.game.profile.cosmetics.decal);
  }

  private look(id: string, paint: string, decal: string): void {
    const profile = this.game.profile;
    // locked items can be looked at, but not selected
    this.hangarPick = id;
    this.paintPick = paint;
    this.decalPick = decal;
    const paintLock = profile.unlocked('paint', paint);
    const decalLock = profile.unlocked('decal', decal);
    const spec = AIRCRAFT[id];
    const model = this.manifest.aircraft.find((a) => a.id === id)!;
    const own = model.source !== 'collection';
    $('hangar-name').textContent = model.name;
    $('hangar-difficulty').textContent = `Handling: ${spec.difficulty}`;
    $('ratings').innerHTML = Object.entries(spec.ratings)
      .map(([k, v]) => `<div class="rating"><span>${k}</span><i><b style="width:${v * 10}%"></b></i><em>${v}</em></div>`)
      .join('');
    for (const b of document.querySelectorAll<HTMLElement>('#hangar-aircraft button')) {
      b.setAttribute('aria-selected', String(b.dataset.id === id));
      b.classList.toggle('chosen', b.dataset.id === this.game.settings.aircraft);
    }
    for (const b of document.querySelectorAll<HTMLButtonElement>('#hangar-paints button')) {
      b.setAttribute('aria-checked', String(!own && b.dataset.paint === paint));
      b.disabled = own;
      const lock = profile.unlocked('paint', b.dataset.paint!);
      b.classList.toggle('locked', !lock.ok);
      b.title = lock.ok ? PAINTS[b.dataset.paint!].label : `${PAINTS[b.dataset.paint!].label} — ${lock.need}`;
    }
    for (const b of document.querySelectorAll<HTMLButtonElement>('#hangar-decals button')) {
      const lock = profile.unlocked('decal', b.dataset.decal!);
      b.setAttribute('aria-checked', String(b.dataset.decal === decal));
      b.disabled = own;
      b.classList.toggle('locked', !lock.ok);
      b.querySelector('small')!.textContent = lock.ok ? '' : lock.need;
    }
    $('hangar-paint-note').textContent = own
      ? 'This model carries its own textures and markings.'
      : !paintLock.ok ? `${PAINTS[paint].label} unlocks at ${paintLock.need}.`
        : !decalLock.ok ? `${DECALS[decal].label} unlocks at ${decalLock.need}.`
          : PAINTS[paint].label;
    const status = $('hangar-status');
    const select = $<HTMLButtonElement>('btn-select');
    status.textContent = 'Loading…';
    select.disabled = true;
    const allowed = own || (paintLock.ok && decalLock.ok);
    this.game.setPreview(id, paint, decal).then(
      () => {
        if (this.hangarPick !== id) return;
        status.textContent = '';
        select.disabled = !allowed;
        select.textContent = allowed ? 'Select aircraft' : 'Locked';
      },
      (err) => (status.textContent = `Could not load: ${(err as Error).message}`),
    );
  }

  // ---- offline ----------------------------------------------------------

  private sortie(): Sortie {
    return {
      aircraft: this.game.settings.aircraft,
      paint: this.game.settings.paint,
      bandits: Number($<HTMLSelectElement>('sel-bandits').value),
      difficulty: $<HTMLSelectElement>('sel-difficulty').value as Difficulty,
      map: $<HTMLSelectElement>('sel-free-map').value as MapId,
      decal: this.game.profile.cosmetics.decal,
      trail: this.game.profile.cosmetics.trail,
    };
  }

  private async takeOff(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    // ask for the mouse now, while the click still counts as a user gesture
    this.game.input.lockPointer();
    this.progress(0.4, 'Preparing sortie');
    try {
      await this.game.prepare(this.sortie());
      this.enterCockpit();
    } catch (err) {
      this.show('menu');
      this.status.textContent = `Could not start the flight: ${(err as Error).message}`;
    }
    this.progress(null);
    this.loading = false;
  }

  private bindOffline(): void {
    const game = this.game;
    $('btn-fly').addEventListener('click', () => void this.takeOff());
    $('btn-continue').addEventListener('click', () => this.enterCockpit());
    $('btn-restart').addEventListener('click', () => {
      game.restart();
      this.enterCockpit();
    });
    $('btn-pause-settings').addEventListener('click', () => this.openSettings('pause'));
    $('btn-quit').addEventListener('click', () => this.show('menu'));
    $('btn-match-settings').addEventListener('click', () => this.openSettings('matchmenu'));
    $('btn-back').addEventListener('click', () => this.show(this.settingsReturn));
    game.input.onPauseRequest = () => this.show(this.session ? 'matchmenu' : 'pause');
  }

  // ---- online -------------------------------------------------------------

  private loadout(fromLobby = false): Loadout & { token: string } {
    const c = this.game.profile.cosmetics;
    return {
      name: this.callsign(),
      aircraft: fromLobby ? $<HTMLSelectElement>('lobby-aircraft').value : this.game.settings.aircraft,
      paint: fromLobby ? $<HTMLSelectElement>('lobby-paint').value : this.game.settings.paint,
      decal: c.decal,
      trail: c.trail,
      title: c.title,
      banner: c.banner,
      token: this.account.token ?? '',
    };
  }

  private openOnline(kind: 'quick' | 'private'): void {
    $('online-title').textContent = kind === 'quick' ? 'Play Online' : 'Private Match';
    $('online-name').textContent = this.callsign();
    $('page-quick').hidden = kind !== 'quick';
    $('page-private').hidden = kind !== 'private';
    $('online-status').textContent = '';
    this.show('online');
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-net]')) b.disabled = true;
    void this.checkServer();
    clearInterval(this.watchTimer);
    this.watchTimer = window.setInterval(() => {
      if (this.panel === 'online') void this.checkServer();
    }, 5000);
  }

  private lobbyOptions(): void {
    const id = $<HTMLSelectElement>('lobby-aircraft').value;
    const own = this.manifest.aircraft.find((x) => x.id === id)!.source !== 'collection';
    $<HTMLSelectElement>('lobby-paint').disabled = own;
  }

  private checking = false;
  private failures = 0;

  private async checkServer(): Promise<void> {
    if (this.checking) return;
    const el = $('net-status');
    if (!this.reachable && serverUrl()) el.textContent = this.failures ? el.textContent : 'Contacting the match server…';
    this.checking = true;
    const state = await serverStatus();
    this.checking = false;
    this.reachable = state === 'up';
    this.failures = state === 'down' ? this.failures + 1 : 0;
    el.className = `net ${this.reachable ? 'up' : 'down'}`;
    el.textContent = {
      up: 'Match server online',
      none: 'Online play is not set up on this build. Free Flight works.',
      refused: 'This copy of the game is not allowed to use the match server (its address is not in ALLOWED_ORIGINS). Free Flight works.',
      outdated: 'The game and the match server are different versions. Reload the page; if that does not help, the server needs updating.',
      down: this.failures < 6
        ? 'Match server not answering yet. A server that was asleep can take up to a minute to wake; still trying.'
        : 'Match server unreachable. Free Flight works without it.',
    }[state];
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-net]')) b.disabled = !this.reachable || this.joining;
  }

  private bindOnline(): void {
    const code = $<HTMLInputElement>('in-code');
    code.addEventListener('input', () => (code.value = code.value.toUpperCase().replace(/[^A-Z0-9]/g, '')));

    $('btn-quick').addEventListener('click', () => void this.connect(() => Connection.quickMatch(this.loadout(), this.handlers())));
    $('btn-create').addEventListener('click', () => {
      const rules: Rules = sanitizeRules({
        mode: $<HTMLSelectElement>('sel-mode').value,
        kills: Number($<HTMLSelectElement>('sel-kills').value),
        minutes: Number($<HTMLSelectElement>('sel-minutes').value),
        map: $<HTMLSelectElement>('sel-map').value,
      });
      void this.connect(() => Connection.createPrivate(this.loadout(), rules, this.handlers()));
    });
    const join = (spectate: boolean) => {
      if (code.value.length !== 6) {
        $('online-status').textContent = 'Enter the six-character room code.';
        return;
      }
      void this.connect(() => Connection.joinCode(code.value, this.loadout(), spectate, this.handlers()));
    };
    $('btn-join').addEventListener('click', () => join(false));
    $('btn-watch').addEventListener('click', () => join(true));
    $<HTMLSelectElement>('sel-mode').addEventListener('change', (e) => {
      $<HTMLSelectElement>('sel-kills').disabled = (e.target as HTMLSelectElement).value === 'sudden';
    });

    $('btn-ready').addEventListener('click', () => {
      const mine = this.info?.players.find((p) => p.slot === this.info!.you.slot);
      if (mine) this.connection?.ready(!mine.ready);
    });
    for (const id of ['lobby-aircraft', 'lobby-paint']) {
      $(id).addEventListener('change', () => {
        this.lobbyOptions();
        const l = this.loadout(true);
        void this.game.setPreview(l.aircraft, l.paint);
        const { token: _, ...loadout } = l;
        this.connection?.loadout(loadout);
      });
    }
    $('btn-copy').addEventListener('click', () => {
      const value = $('lobby-code-value').textContent ?? '';
      // clipboard access can be blocked inside iframes
      void navigator.clipboard?.writeText(value).then(
        () => ($('lobby-status').textContent = 'Code copied.'),
        () => ($('lobby-status').textContent = 'Copying is blocked here: select the code instead.'),
      );
    });
    $('btn-rematch').addEventListener('click', () => this.connection?.rematch());
    const leave = () => this.endOnline('');
    for (const id of ['btn-leave-lobby', 'btn-leave-results', 'btn-leave-match']) $(id).addEventListener('click', leave);
    $('btn-results-hangar').addEventListener('click', () => {
      leave();
      this.openHangar();
    });
    $('btn-resume').addEventListener('click', () => this.enterCockpit());
  }

  private async connect(open: () => Promise<Connection>): Promise<void> {
    if (this.joining) return;
    this.joining = true;
    const status = $('online-status');
    status.textContent = 'Connecting…';
    this.disconnect();
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-net]')) b.disabled = true;
    try {
      $<HTMLSelectElement>('lobby-aircraft').value = this.game.settings.aircraft;
      $<HTMLSelectElement>('lobby-paint').value = this.game.settings.paint;
      this.lobbyOptions();
      this.connection = await open();
      status.textContent = '';
    } catch (err) {
      const message = (err as Error).message ?? '';
      if (/log in to play/i.test(message)) {
        this.joining = false;
        await this.signOut('Your login has expired. Log in again.', false);
        return;
      }
      status.textContent = /not found|invalid|locked|4212|522/i.test(message)
        ? 'No open room with that code.'
        : `Could not connect: ${message || 'server unreachable'}`;
    }
    this.joining = false;
    void this.checkServer();
  }

  /** Callbacks for one connection; they go quiet once it has been replaced. */
  private handlers(): ConnectionHandlers {
    const mine = ++this.generation;
    const current = () => mine === this.generation;
    return {
      room: (info) => current() && void this.onRoom(info),
      snapshot: (s) => current() && this.session?.receive(s),
      dropped: () => current() && this.notice('Connection lost — reconnecting…'),
      restored: () => current() && this.notice(''),
      closed: (reason) => current() && this.endOnline(reason),
    };
  }

  /** Leave whatever room we are in and ignore anything it still sends. */
  private disconnect(): void {
    this.generation++;
    this.connection?.leave();
    this.connection = null;
  }

  private notice(text: string): void {
    $('lobby-status').textContent = text;
    $('result-status').textContent = text;
    $('hud-message').textContent = text;
  }

  private async onRoom(info: RoomInfo): Promise<void> {
    this.info = info;
    this.game.latency = () => this.connection?.latency ?? 0;
    const live = info.phase === 'countdown' || info.phase === 'playing' || info.phase === 'paused';

    if (live && info.players.length === 2) {
      if (this.session?.match !== info.match && this.building !== info.match) await this.beginMatch(info);
      return;
    }
    if (info.phase === 'finished' && info.result) {
      this.drawResults(info);
      if (this.panel !== 'results' && this.panel !== 'settings') this.show('results');
      if (this.session && this.cheered !== info.match) {
        this.cheered = info.match;
        const { winner } = info.result;
        // draws and forfeits keep the camera on our own aircraft
        this.game.celebrate((winner ?? info.you.slot ?? 0) + 1);
        if (info.you.slot !== null && winner !== null && winner !== info.you.slot) this.game.sfx.defeat();
        else this.game.sfx.victory();
      }
      return;
    }
    if (info.phase === 'lobby') {
      if (this.session) {
        // the match ended without a result screen (opponent left)
        this.session = null;
        this.building = 0;
      }
      this.drawLobby(info);
      this.lobbyOptions();
      if (this.panel !== 'lobby' && this.panel !== 'settings') this.show('lobby');
    }
  }

  private async beginMatch(info: RoomInfo): Promise<void> {
    this.building = info.match;
    const players = [...info.players].sort((a, b) => a.slot - b.slot);
    const session = new OnlineSession(players, info.you.slot, info.match, info.rules.map, (i) => this.connection?.input(i));
    // receive snapshots while the aircraft load
    this.session = session;
    clearInterval(this.watchTimer);
    this.notice('');
    this.progress(0.6, 'Preparing match');
    try {
      await this.game.enterMatch(session, players);
    } catch (err) {
      this.progress(null);
      this.endOnline(`Could not load the aircraft: ${(err as Error).message}`);
      return;
    }
    this.progress(null);
    if (this.session !== session) return;
    if (this.info?.phase !== 'finished') this.enterCockpit();
  }

  private drawLobby(info: RoomInfo): void {
    $('lobby-title').textContent = info.code ? 'Private match' : 'Quick match';
    $('lobby-code').hidden = !info.code;
    $('lobby-code-value').textContent = info.code ?? '';
    const r = info.rules;
    $('lobby-rules').textContent =
      `${r.mode === 'sudden' ? 'Sudden death: one life each' : `Dogfight: first to ${r.kills}`} · ${r.minutes} minutes · ${MAP_INFO[r.map].name}` +
      (info.spectators ? ` · ${info.spectators} watching` : '');
    $('lobby-players').innerHTML = [0, 1]
      .map((slot) => {
        const p = info.players.find((x) => x.slot === slot);
        if (!p) return '<div class="player"><span>Waiting for an opponent…</span><small>&nbsp;</small></div>';
        const you = slot === info.you.slot ? ' (you)' : '';
        const state = !p.connected ? 'Reconnecting' : p.ready ? 'Ready' : 'Not ready';
        const aircraft = this.manifest.aircraft.find((a) => a.id === p.aircraft)?.name ?? p.aircraft;
        const banner = BANNERS[p.banner] ?? BANNERS.navy;
        const title = p.title !== 'none' && TITLES[p.title] ? `<span class="title">${TITLES[p.title].label}</span>` : '';
        const style = `border-left-color:${hexColor(banner.from)};background:linear-gradient(90deg, ${hexColor(banner.from)}55, transparent 70%)`;
        return `<div class="player" style="${style}"><span>${escapeHtml(p.name)}${you}${title}</span><em class="${p.ready ? 'on' : ''}">${state}</em><small>${aircraft} · ${p.ping} ms</small></div>`;
      })
      .join('');
    const mine = info.players.find((p) => p.slot === info.you.slot);
    const ready = $('btn-ready');
    ready.hidden = !mine;
    ready.textContent = mine?.ready ? 'Not ready' : 'Ready';
    for (const id of ['lobby-aircraft', 'lobby-paint']) $(id).closest('label')!.hidden = !mine;
    if (!mine) $('lobby-status').textContent = 'You are spectating. The match starts when both pilots are ready.';
  }

  private drawResults(info: RoomInfo): void {
    const result = info.result!;
    const you = info.you.slot;
    const title = $('result-title');
    const winner = info.players.find((p) => p.slot === result.winner);
    if (result.winner === null) {
      title.textContent = 'Draw';
      title.className = '';
    } else if (you === null) {
      title.textContent = `${winner?.name ?? 'Opponent'} wins`;
      title.className = '';
    } else {
      title.textContent = result.winner === you ? 'Victory' : 'Defeat';
      title.className = result.winner === you ? 'win' : 'loss';
    }
    const why = { score: 'Elimination target reached', time: 'Time limit', forfeit: 'Opponent left the match' }[result.reason];
    $('result-score').textContent = `${result.score[0]} — ${result.score[1]}   ·   ${why}`;
    const names = [0, 1].map((slot) => info.players.find((p) => p.slot === slot)?.name ?? 'Left');
    $('result-table').innerHTML =
      '<table><thead><tr><th>Pilot</th><th>Elims</th><th>Losses</th><th>Accuracy</th><th>Damage</th></tr></thead><tbody>' +
      result.stats
        .map((s, i) => `<tr><td>${escapeHtml(names[i])}</td><td>${s.kills}</td><td>${s.deaths}</td><td>${s.accuracy === null ? '—' : `${Math.round(s.accuracy * 100)}%`}</td><td>${s.damage}</td></tr>`)
        .join('') +
      '</tbody></table>';
    const mine = info.players.find((p) => p.slot === you);
    const other = info.players.find((p) => p.slot !== you);
    const rematch = $<HTMLButtonElement>('btn-rematch');
    rematch.hidden = !mine;
    rematch.disabled = !!mine?.rematch || info.players.length < 2;
    rematch.textContent = mine?.rematch ? 'Waiting for opponent' : 'Rematch';
    $('result-status').textContent =
      info.players.length < 2 ? 'Your opponent has left.' : other?.rematch && !mine?.rematch ? 'Your opponent wants a rematch.' : '';
    this.drawCareer(info);
  }

  /** XP and rating for this match: awarded once, shown on every redraw. */
  private career: { match: number; items: { label: string; xp: number }[]; notices: Notice[] } | null = null;

  private drawCareer(info: RoomInfo): void {
    const result = info.result!;
    const you = info.you.slot;
    const box = $('result-career');
    box.hidden = you === null;
    if (you === null) return;
    const profile = this.game.profile;
    if (this.career?.match !== info.match) {
      const mine = result.stats[you];
      const award = profile.finishedMatch(
        {
          won: result.winner === you,
          draw: result.winner === null,
          forfeit: result.reason === 'forfeit',
          kills: mine?.kills ?? 0,
          deaths: mine?.deaths ?? 0,
          damage: mine?.damage ?? 0,
        },
        info.rules.mode === 'sudden',
      );
      this.career = { match: info.match, ...award };
      const ranked = result.ranked?.[you];
      if (ranked) profile.setRanked({ rating: ranked.after, rank: ranked.rank, matches: ranked.matches });
      if (award.notices.some((n) => n.kind !== 'xp')) this.game.sfx.reward();
      this.drawCard();
    }
    const lv = profile.level;
    $('result-level').textContent = `Level ${lv.level}`;
    $('result-xpbar').style.transform = `scaleX(${lv.need ? lv.into / lv.need : 1})`;
    const ranked = result.ranked?.[you];
    const rank = $('result-rank');
    if (ranked) {
      const delta = ranked.after - ranked.before;
      rank.innerHTML = `${ranked.rank} · ${ranked.after} <span class="${delta >= 0 ? 'up' : 'down'}">${delta >= 0 ? '+' : ''}${delta}</span>`;
    } else {
      rank.textContent = info.code ? 'Private match · unranked' : 'Unranked';
    }
    const total = this.career.items.reduce((n, i) => n + i.xp, 0);
    $('result-xp').innerHTML =
      this.career.items.map((i) => `<li><span>${i.label}</span><b>+${i.xp}</b></li>`).join('') +
      `<li><span>Total</span><b>+${total} XP</b></li>` +
      this.career.notices.filter((n) => n.kind !== 'xp').map((n) => `<li class="note"><span>${escapeHtml(n.text)}</span></li>`).join('');
  }

  // ---- pilot profile ----------------------------------------------------------

  private openPilot(): void {
    this.show('pilot');
    this.drawPilot();
  }

  private drawPilot(): void {
    const p = this.game.profile;
    $('account-box').hidden = !p.username;
    $('pilot-username').textContent = p.username ?? '';
    $('delete-box').hidden = true;
    $('account-status').textContent = '';
    const lv = p.level;
    const c = p.cosmetics;
    const banner = BANNERS[c.banner];
    const card = $('pilot-card');
    card.style.background = `linear-gradient(100deg, ${hexColor(banner.from)}, ${hexColor(banner.to)})`;
    const rank = p.ranked;
    card.innerHTML =
      `<b>${escapeHtml(this.callsign())}</b><span>Level ${lv.level}</span>` +
      `<em>${c.title !== 'none' ? TITLES[c.title].label : '&nbsp;'}</em>` +
      `<small>${rank ? `${rank.rank} · ${rank.rating}` : 'Unranked'}</small>`;
    $('pilot-xpbar').style.transform = `scaleX(${lv.need ? lv.into / lv.need : 1})`;
    $('pilot-xp').textContent = lv.need ? `${lv.into} / ${lv.need} XP to level ${lv.level + 1} · ${p.xp} XP total` : `Maximum level · ${p.xp} XP`;
    const s = p.stats;
    const kd = s.deaths ? (s.kills / s.deaths).toFixed(2) : s.kills ? '∞' : '—';
    $('pilot-stats').innerHTML = (
      [['Eliminations', s.kills], ['Losses', s.deaths], ['K/D', kd], ['Best streak', s.bestStreak],
        ['Matches', s.matches], ['Wins', s.wins], ['Gun kills', s.gunKills], ['Flares beat', s.decoys]] as [string, unknown][]
    ).map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('');

    const chips = (id: string, table: 'trail' | 'title' | 'banner', entries: [string, { label: string }][], swatch: (key: string) => string) => {
      $(id).replaceChildren(
        ...entries.map(([key, item]) => {
          const lock = p.unlocked(table, key);
          const b = document.createElement('button');
          b.setAttribute('role', 'radio');
          b.setAttribute('aria-checked', String(c[table] === key));
          b.classList.toggle('locked', !lock.ok);
          b.disabled = !lock.ok;
          b.innerHTML = `${swatch(key)}<span>${item.label}</span>${lock.ok ? '' : `<small>${escapeHtml(lock.need)}</small>`}`;
          b.addEventListener('click', () => {
            p.setCosmetic(table, key);
            this.drawPilot();
          });
          return b;
        }),
      );
    };
    chips('pilot-trails', 'trail', Object.entries(TRAILS), (k) => `<i style="background:${hexColor(TRAILS[k].color)}"></i>`);
    chips('pilot-titles', 'title', Object.entries(TITLES), () => '');
    chips('pilot-banners', 'banner', Object.entries(BANNERS), (k) => `<i style="background:linear-gradient(135deg, ${hexColor(BANNERS[k].from)}, ${hexColor(BANNERS[k].to)})"></i>`);

    const done = p.achievements;
    const list = Object.entries(ACHIEVEMENTS);
    $('pilot-ach-count').textContent = `${list.filter(([id]) => done[id]).length} / ${list.length}`;
    $('pilot-achievements').innerHTML = list
      .map(([id, a]) => `<li class="${done[id] ? 'done' : ''}"><span><b>${a.name}</b>${a.text}</span><em>+${a.xp} XP</em></li>`)
      .join('');
  }

  // ---- leaderboards -------------------------------------------------------------

  private async openLeaders(): Promise<void> {
    this.show('leaders');
    const status = $('leaders-status');
    const table = $('leaders-table');
    const you = $('leaders-you');
    $('leaders-season').textContent = '';
    status.textContent = 'Loading…';
    table.innerHTML = you.innerHTML = '';
    const url = serverUrl();
    if (!url) {
      status.textContent = 'Online play is not set up on this build, so there are no rankings to show.';
      return;
    }
    type Row = { position: number | null; name: string; rating: number; rank: string; matches: number; wins: number; losses: number; kills: number };
    let data: { season: string; top: Row[]; you: Row | null };
    try {
      const r = await fetch(`${url.replace(/^ws/, 'http')}/api/leaderboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ token: this.account.token }),
        signal: AbortSignal.timeout(20000), // the server may be waking up
      });
      if (!r.ok) throw new Error(`server answered ${r.status}`);
      data = await r.json();
    } catch (err) {
      status.textContent = `Could not reach the match server (${(err as Error).message}). Rankings need it; Free Flight works without.`;
      return;
    }
    if (this.panel !== 'leaders') return;
    status.textContent = '';
    $('leaders-season').textContent = seasonLabel(data.season);
    if (data.you) this.game.profile.setRanked({ rating: data.you.rating, rank: data.you.rank, matches: data.you.matches });
    const row = (r: Row, me = false) =>
      `<tr class="${me ? 'me' : ''}"><td>${r.position ?? '—'}</td><td>${escapeHtml(r.name)} <span class="rank">${r.rank}</span></td><td>${r.rating}</td><td>${r.wins}–${r.losses}</td><td>${r.kills}</td></tr>`;
    const mine = data.you;
    you.innerHTML = mine
      ? `<table><tbody>${row(mine, true)}</tbody></table>`
      : `<p class="help">You have no ranked matches this season. Your rating starts at ${START_RATING}.</p>`;
    table.innerHTML = data.top.length
      ? '<table><thead><tr><th>#</th><th>Pilot</th><th>Rating</th><th>W–L</th><th>Elims</th></tr></thead><tbody>' +
        data.top.map((r) => row(r, !!mine && r.position === mine.position)).join('') +
        '</tbody></table>'
      : '<p class="help">No ranked matches have been played this season yet.</p>';
    this.drawCard();
  }

  private endOnline(reason: string): void {
    this.disconnect();
    this.session = null;
    this.info = null;
    this.building = 0;
    this.cheered = 0;
    this.joining = false;
    this.notice('');
    this.show('menu');
    void this.game.setPreview(this.game.settings.aircraft, this.game.settings.paint);
    this.status.textContent = reason;
  }

  // ---- accounts -------------------------------------------------------------

  /** Shows the login screen until someone is signed in. */
  private async signIn(): Promise<void> {
    const done = new Promise<void>((resolve) => (this.signedIn = resolve));
    this.setAuthMode('login');
    this.show('login');
    const status = $('auth-status');
    // a saved session signs straight in; a sleeping server is given a minute
    if (this.account.token) {
      this.authBusy = true;
      this.authForm(false);
      status.className = 'ok';
      status.textContent = 'Signing you in…';
      for (let attempt = 0; attempt < 8 && this.signedIn && this.account.token; attempt++) {
        try {
          const account = await this.account.current();
          if (account) this.adoptAccount(account);
          break;
        } catch (err) {
          status.className = '';
          status.textContent = `${(err as Error).message} Trying again…`;
          await sleep(5000);
        }
      }
      this.authBusy = false;
      this.authForm(true);
      if (this.signedIn) {
        status.className = '';
        if (status.textContent?.startsWith('Signing')) status.textContent = '';
      }
    }
    await done;
  }

  private adoptAccount(account: Account): void {
    const profile = this.game.profile;
    profile.adopt(account);
    profile.sink = (data, urgent) => this.account.save(data, urgent);
    void profile.sync(true); // sends a copy that never reached the server, if there is one
    $<HTMLInputElement>('auth-pass').value = $<HTMLInputElement>('auth-confirm').value = $<HTMLInputElement>('auth-code').value = '';
    $('auth-status').textContent = '';
    const resolve = this.signedIn;
    this.signedIn = null;
    resolve?.();
  }

  private authForm(enabled: boolean): void {
    for (const el of document.querySelectorAll<HTMLInputElement | HTMLButtonElement>('#form-auth input, #form-auth button, #btn-forgot, .tabs button')) {
      el.disabled = !enabled;
    }
  }

  private setAuthMode(mode: AuthMode): void {
    this.authMode = mode;
    $('tab-login').setAttribute('aria-selected', String(mode === 'login'));
    $('tab-register').setAttribute('aria-selected', String(mode === 'register'));
    $('auth-title').textContent = { login: 'Log in', register: 'Create an account', recover: 'Reset your password' }[mode];
    $('btn-auth').textContent = { login: 'Log in', register: 'Create account', recover: 'Set new password' }[mode];
    $('auth-pass-label').textContent = mode === 'recover' ? 'New password' : 'Password';
    $('auth-confirm-row').hidden = mode === 'login';
    $('auth-code-row').hidden = mode !== 'recover';
    $('btn-forgot').textContent = mode === 'recover' ? '‹ Back to log in' : 'Forgot your password?';
    $<HTMLInputElement>('auth-pass').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
    $('auth-help').textContent = {
      login: 'Log in to fly. Your level, unlocks and ranking are saved to your account.',
      register: 'Pick a username (3–16 letters or numbers; others will see it) and a password of at least 8 characters. No email needed.',
      recover: 'Enter the recovery code you saved when you created the account. You will get a new code afterwards.',
    }[mode];
    $('auth-status').textContent = '';
  }

  private bindAccount(): void {
    $('tab-login').addEventListener('click', () => this.setAuthMode('login'));
    $('tab-register').addEventListener('click', () => this.setAuthMode('register'));
    $('btn-forgot').addEventListener('click', () => this.setAuthMode(this.authMode === 'recover' ? 'login' : 'recover'));
    $('form-auth').addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submitAuth();
    });
    $<HTMLInputElement>('recovery-ok').addEventListener('change', (e) => {
      $<HTMLButtonElement>('btn-recovery-done').disabled = !(e.target as HTMLInputElement).checked;
    });

    $('btn-logout').addEventListener('click', () => void this.signOut(''));
    $('btn-delete-start').addEventListener('click', () => {
      $('delete-box').hidden = false;
      $<HTMLInputElement>('delete-pass').focus();
    });
    $('btn-delete-cancel').addEventListener('click', () => {
      $('delete-box').hidden = true;
      $<HTMLInputElement>('delete-pass').value = '';
    });
    $('btn-delete').addEventListener('click', async () => {
      const status = $('account-status');
      const pass = $<HTMLInputElement>('delete-pass');
      status.textContent = 'Deleting…';
      try {
        await this.account.remove(pass.value);
        pass.value = '';
        $('delete-box').hidden = true;
        this.game.profile.reset();
        status.textContent = '';
        await this.signOut('Your account was deleted.', false);
      } catch (err) {
        status.textContent = (err as Error).message;
      }
    });

    // leaving the page: send any progress that has not been saved yet
    addEventListener('pagehide', () => void this.game.profile.sync(true));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) void this.game.profile.sync(true);
    });
  }

  private async submitAuth(): Promise<void> {
    if (this.authBusy) return;
    const user = $<HTMLInputElement>('auth-user').value.trim();
    const pass = $<HTMLInputElement>('auth-pass').value;
    const status = $('auth-status');
    status.className = '';
    if (!user || !pass) {
      status.textContent = 'Enter a username and a password.';
      return;
    }
    if (this.authMode !== 'login' && pass !== $<HTMLInputElement>('auth-confirm').value) {
      status.textContent = 'The two passwords do not match.';
      return;
    }
    this.authBusy = true;
    this.authForm(false);
    status.className = 'ok';
    status.textContent = 'Connecting…';
    const slow = setTimeout(() => (status.textContent = 'Waking the server up: this can take up to a minute…'), 4000);
    try {
      if (this.authMode === 'login') {
        this.adoptAccount((await this.account.login(user, pass)).account);
      } else {
        const r = this.authMode === 'register'
          ? await this.account.register(user, pass, this.game.profile.guestProgress())
          : await this.account.recover(user, $<HTMLInputElement>('auth-code').value, pass);
        if (this.authMode === 'register') this.game.profile.forgetGuest();
        clearTimeout(slow);
        await this.showRecoveryCode(r.recoveryCode);
        this.adoptAccount(r.account);
      }
    } catch (err) {
      status.className = '';
      status.textContent = err instanceof AccountProblem ? err.message : `Something went wrong: ${(err as Error).message}`;
    } finally {
      clearTimeout(slow);
      this.authBusy = false;
      this.authForm(true);
    }
  }

  /** New accounts and password resets get a code; it is shown exactly once. */
  private showRecoveryCode(code: string): Promise<void> {
    $('recovery-code').textContent = code;
    $<HTMLInputElement>('recovery-ok').checked = false;
    $<HTMLButtonElement>('btn-recovery-done').disabled = true;
    this.show('recovery');
    return new Promise((resolve) => {
      $('btn-recovery-done').addEventListener('click', () => {
        $('recovery-code').textContent = '';
        resolve();
      }, { once: true });
    });
  }

  /** Log out (or after the account was deleted), then wait for the next login. */
  private async signOut(reason: string, tellServer = true): Promise<void> {
    this.endOnline('');
    if (tellServer) await this.game.profile.sync(true);
    await this.account.logout(); // forgets the session here even if the server is unreachable
    this.game.profile.reset();
    this.game.profile.sink = null;
    const waiting = this.signIn();
    $('auth-status').textContent = reason;
    await waiting;
    this.drawCard();
    this.show('menu');
  }

  // ---- settings -------------------------------------------------------------

  private bindSettings(): void {
    const game = this.game;
    const commit = () => {
      saveSettings(game.settings);
      game.applySettings();
    };
    const bind = <K extends keyof Settings>(id: string, key: K) => {
      const el = $<HTMLInputElement>(id);
      const write = () => {
        const v = game.settings[key];
        if (el.type === 'checkbox') el.checked = v as boolean;
        else el.value = String(v);
      };
      el.addEventListener('change', () => {
        game.settings[key] = (
          el.type === 'checkbox' ? el.checked : el.type === 'range' ? Number(el.value) : el.value
        ) as Settings[K];
        commit();
      });
      write();
      return write;
    };
    const writers = [
      bind('set-mode', 'controlMode'),
      bind('set-sens', 'sensitivity'),
      bind('set-invert', 'invertY'),
      bind('set-assist', 'assist'),
      bind('set-distance', 'cameraDistance'),
      bind('set-quality', 'quality'),
      bind('set-clouds', 'cloudDensity'),
      bind('set-dynres', 'dynamicResolution'),
      bind('set-fps', 'showFps'),
      bind('set-volume', 'effectsVolume'),
      bind('set-engine', 'engineVolume'),
      bind('set-music', 'musicVolume'),
    ];

    const list = $('keybinds');
    let waiting: Action | null = null;
    const render = () => {
      list.replaceChildren(
        ...(Object.keys(ACTIONS) as Action[]).map((a) => {
          const row = document.createElement('div');
          row.className = 'bind';
          const label = document.createElement('span');
          label.textContent = ACTIONS[a];
          const button = document.createElement('button');
          button.textContent = waiting === a ? 'Press a key…' : keyName(game.settings.keys[a]);
          button.addEventListener('click', () => {
            waiting = a;
            render();
          });
          row.append(label, button);
          return row;
        }),
      );
    };
    addEventListener('keydown', (e) => {
      if (!waiting) return;
      e.preventDefault();
      if (e.code !== 'Escape' && e.code !== 'KeyP') {
        // Swap rather than leave two actions on one key.
        const other = (Object.keys(ACTIONS) as Action[]).find((a) => game.settings.keys[a] === e.code);
        if (other) game.settings.keys[other] = game.settings.keys[waiting];
        game.settings.keys[waiting] = e.code;
        commit();
      }
      waiting = null;
      render();
    });
    render();

    $('btn-defaults').addEventListener('click', () => {
      // defaults for controls and presentation; the chosen aircraft stays
      const { aircraft, paint } = game.settings;
      game.settings = { ...DEFAULTS, aircraft, paint, keys: { ...DEFAULTS.keys } };
      commit();
      writers.forEach((w) => w());
      render();
    });
  }
}
