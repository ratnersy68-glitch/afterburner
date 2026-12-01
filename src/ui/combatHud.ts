// Combat overlay: health, weapons, target markers, lock, lead pipper, radar,
// warnings, kill feed and scoreboard.
import * as THREE from 'three';
import { CANNON, FLARE, leadDirection, MISSILE, type CombatWorld, type Fighter } from '../../shared/combat';
import { GUN_RANGE } from '../../shared/ai';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const RADAR_RANGE = 5000;

interface Marker {
  el: HTMLElement;
  name: HTMLElement;
  dist: HTMLElement;
  health: HTMLElement;
}

export class CombatHud {
  private health = $('hud-health');
  private healthText = $('hud-health-text');
  private heat = $('hud-heat');
  private gun = $('hud-gun');
  private missiles = $('hud-missiles');
  private flares = $('hud-flares');
  private warning = $('hud-threat');
  private lock = $('hud-lock');
  private lead = $('hud-lead');
  private hit = $('hud-hit');
  private damage = $('hud-damage');
  private feed = $('hud-feed');
  private score = $('hud-score');
  private board = $('hud-board');
  private radar = $<HTMLCanvasElement>('hud-radar');
  private targets = $('hud-targets');
  private markers = new Map<number, Marker>();
  private v = new THREE.Vector3();
  private hitFor = 0;
  private hurtFor = 0;
  private cache = new Map<HTMLElement, string>();

  private html(el: HTMLElement, value: string): void {
    if (this.cache.get(el) !== value) {
      this.cache.set(el, value);
      el.innerHTML = value;
    }
  }

  private bar = $('hud-match');
  private countdown = $('hud-count');
  private ping = $('hud-net');

  /** Online matches: names, score, timer, countdown and latency. */
  matchBar(
    m: { names: [string, string]; score: [number, number]; clock: number; phase: string; count: number; ping: number; spectating: string | null } | null,
  ): void {
    this.bar.hidden = this.ping.hidden = !m;
    this.countdown.hidden = true;
    if (!m) return;
    this.score.hidden = true;
    const time = `${Math.floor(Math.ceil(m.clock) / 60)}:${String(Math.ceil(m.clock) % 60).padStart(2, '0')}`;
    this.text(this.bar.querySelector<HTMLElement>('[data-a]')!, m.names[0]);
    this.text(this.bar.querySelector<HTMLElement>('[data-b]')!, m.names[1]);
    this.html(this.bar.querySelector<HTMLElement>('[data-score]')!, `<b>${m.score[0]}</b><em>${time}</em><b>${m.score[1]}</b>`);
    this.text(this.ping, `${m.spectating ? `Spectating ${m.spectating} (Q/E to switch) · ` : ''}${Math.round(m.ping)} ms`);
    if (m.phase === 'countdown') {
      this.countdown.hidden = false;
      this.text(this.countdown, String(Math.max(1, Math.ceil(m.count))));
    } else if (m.phase === 'paused') {
      this.countdown.hidden = false;
      this.text(this.countdown, `Connection lost — waiting ${Math.ceil(m.count)} s`);
    }
  }

  /** Player names come from other people: always inserted as text. */
  private text(el: HTMLElement, value: string): void {
    if (el.textContent !== value) el.textContent = value;
  }

  reset(): void {
    this.targets.replaceChildren();
    this.markers.clear();
    this.feed.replaceChildren();
    this.hitFor = this.hurtFor = 0;
    this.board.hidden = true;
  }

  confirmHit(): void {
    this.hitFor = 0.18;
  }

  /** `angle` is the screen-space direction the damage came from (0 = above). */
  tookDamage(angle: number): void {
    this.hurtFor = 0.8;
    this.damage.style.setProperty('--from', `${angle}rad`);
  }

  announce(text: string, mine: boolean): void {
    const row = document.createElement('div');
    row.textContent = text;
    if (mine) row.className = 'mine';
    this.feed.prepend(row);
    while (this.feed.children.length > 4) this.feed.lastChild!.remove();
    setTimeout(() => row.remove(), 6000);
  }

  private marker(f: Fighter): Marker {
    let m = this.markers.get(f.id);
    if (!m) {
      const el = document.createElement('div');
      el.className = 'target';
      el.innerHTML = '<i></i><span class="name"></span><span class="dist"></span><b><u></u></b><s></s>';
      this.targets.append(el);
      m = {
        el,
        name: el.querySelector('.name')!,
        dist: el.querySelector('.dist')!,
        health: el.querySelector('u')!,
      };
      m.name.textContent = f.name;
      this.markers.set(f.id, m);
    }
    return m;
  }

  /** Screen position of a world point; behind or off screen is clamped to an edge. */
  private project(world: THREE.Vector3, camera: THREE.Camera): { x: number; y: number; off: boolean; angle: number } {
    this.v.copy(world).applyMatrix4(camera.matrixWorldInverse);
    const behind = this.v.z > 0;
    const view = this.v.clone();
    this.v.copy(world).project(camera);
    if (!behind && Math.abs(this.v.x) < 0.94 && Math.abs(this.v.y) < 0.9) {
      return { x: (this.v.x * 0.5 + 0.5) * innerWidth, y: (-this.v.y * 0.5 + 0.5) * innerHeight, off: false, angle: 0 };
    }
    const angle = Math.atan2(view.x, view.y); // 0 = up, clockwise
    const rx = innerWidth * 0.42;
    const ry = innerHeight * 0.38;
    return { x: innerWidth / 2 + Math.sin(angle) * rx, y: innerHeight / 2 - Math.cos(angle) * ry, off: true, angle };
  }

  update(world: CombatWorld, me: Fighter, camera: THREE.Camera, positions: Map<number, THREE.Vector3>, dt: number, showBoard: boolean): void {
    const fraction = me.health / me.maxHealth;
    this.health.style.transform = `scaleX(${fraction})`;
    this.health.classList.toggle('low', fraction < 0.3);
    this.html(this.healthText, String(Math.ceil(me.health)));
    this.heat.style.transform = `scaleX(${me.heat})`;
    this.gun.classList.toggle('hot', me.overheated);
    this.html(this.gun.querySelector('label')!, me.overheated ? 'Cannon overheated' : 'Cannon');
    const pips = (have: number, max: number) => '<i class="on"></i>'.repeat(have) + '<i></i>'.repeat(max - have);
    this.html(this.missiles, pips(me.missiles, MISSILE.capacity));
    this.html(this.flares, pips(me.flares, FLARE.capacity));

    // ---- enemies -------------------------------------------------------------
    const seen = new Set<number>();
    for (const e of world.fighters) {
      if (e.team === me.team) continue;
      const m = this.marker(e);
      seen.add(e.id);
      m.el.hidden = !e.alive || !me.alive;
      if (m.el.hidden) continue;
      const pos = positions.get(e.id) ?? e.state.position;
      const s = this.project(pos, camera);
      const range = e.state.position.distanceTo(me.state.position);
      m.el.style.transform = `translate(${s.x}px, ${s.y}px)`;
      m.el.classList.toggle('off', s.off);
      m.el.classList.toggle('current', me.target === e.id);
      (m.el.lastElementChild as HTMLElement).style.transform = `rotate(${s.angle}rad) translateY(-20px)`;
      m.dist.textContent = range > 1000 ? `${(range / 1000).toFixed(1)} km` : `${Math.round(range / 10) * 10} m`;
      m.health.style.width = `${(e.health / e.maxHealth) * 100}%`;
    }
    for (const [id, m] of this.markers) {
      if (!seen.has(id)) {
        m.el.remove();
        this.markers.delete(id);
      }
    }

    // ---- lock ring and gun lead ------------------------------------------------
    const target = world.fighter(me.target);
    const showLock = me.alive && target?.alive && me.lock > 0.02;
    this.lock.hidden = !showLock;
    if (showLock) {
      const s = this.project(positions.get(target.id) ?? target.state.position, camera);
      this.lock.style.transform = `translate(${s.x}px, ${s.y}px)`;
      this.lock.style.setProperty('--size', `${34 + (1 - me.lock) * 56}px`);
      this.lock.classList.toggle('solid', me.lock >= 1);
    }

    let showLead = false;
    if (me.alive && target?.alive && target.state.position.distanceTo(me.state.position) < GUN_RANGE) {
      const lead = leadDirection(me.state, target.state, CANNON.speed);
      if (lead) {
        // where the nose should point, drawn at the target's range
        const range = target.state.position.distanceTo(me.state.position);
        const s = this.project(lead.dir.multiplyScalar(range).add(positions.get(me.id) ?? me.state.position), camera);
        if (!s.off) {
          showLead = true;
          this.lead.style.transform = `translate(${s.x}px, ${s.y}px)`;
        }
      }
    }
    this.lead.hidden = !showLead;

    // ---- warnings ------------------------------------------------------------
    let warning = '';
    if (me.alive) {
      const chasing = world.missilesChasing(me.id);
      if (chasing.length) {
        const nearest = Math.min(...chasing.map((m) => m.position.distanceTo(me.state.position)));
        warning = nearest < FLARE.decoyFar ? 'MISSILE — FLARE NOW' : `INCOMING MISSILE  ${(nearest / 1000).toFixed(1)} km`;
      } else if (world.fighters.some((e) => e.team !== me.team && e.alive && e.target === me.id && e.lock > 0.35)) {
        warning = 'ENEMY LOCKING';
      }
    }
    this.html(this.warning, warning);

    this.hitFor = Math.max(0, this.hitFor - dt);
    this.hit.style.opacity = this.hitFor > 0 ? '1' : '0';
    this.hurtFor = Math.max(0, this.hurtFor - dt);
    this.damage.style.opacity = String(Math.min(1, this.hurtFor * 1.8));

    // ---- score ---------------------------------------------------------------
    const enemies = world.fighters.filter((f) => f.team !== me.team);
    this.score.hidden = enemies.length === 0;
    this.html(this.score, `<span>YOU</span><b>${me.kills}</b><em>—</em><b>${enemies.reduce((a, f) => a + f.kills, 0)}</b><span>BANDITS</span>`);

    this.board.hidden = !showBoard;
    if (showBoard) this.drawBoard(world, me);
    this.drawRadar(world, me);
  }

  private drawBoard(world: CombatWorld, me: Fighter): void {
    const rows = [...world.fighters]
      .sort((a, b) => b.kills - a.kills || a.deaths - b.deaths)
      .map((f) => {
        const accuracy = f.shots ? `${Math.round(Math.min(1, f.hits / f.shots) * 100)}%` : '—';
        return `<tr class="${f.id === me.id ? 'mine' : ''}"><td>${escapeHtml(f.name)}</td><td>${f.kills}</td><td>${f.deaths}</td><td>${accuracy}</td><td>${Math.round(f.damageDealt)}</td></tr>`;
      })
      .join('');
    this.html(this.board, `<table><thead><tr><th>Pilot</th><th>Kills</th><th>Losses</th><th>Accuracy</th><th>Damage</th></tr></thead><tbody>${rows}</tbody></table>`);
  }

  /** Heading-up radar. Contacts beyond range sit on the rim. */
  private drawRadar(world: CombatWorld, me: Fighter): void {
    const g = this.radar.getContext('2d')!;
    const size = this.radar.width;
    const r = size / 2 - 4;
    const c = size / 2;
    g.clearRect(0, 0, size, size);
    g.fillStyle = 'rgba(11, 20, 35, 0.55)';
    g.strokeStyle = 'rgba(170, 195, 225, 0.35)';
    g.lineWidth = 2;
    g.beginPath();
    g.arc(c, c, r, 0, Math.PI * 2);
    g.fill();
    g.stroke();
    g.beginPath();
    g.arc(c, c, r / 2, 0, Math.PI * 2);
    g.stroke();

    const nose = new THREE.Vector3(0, 0, -1).applyQuaternion(me.state.orientation);
    const heading = Math.atan2(nose.x, -nose.z);
    const plot = (p: THREE.Vector3) => {
      const dx = p.x - me.state.position.x;
      const dz = p.z - me.state.position.z;
      const d = Math.min(Math.hypot(dx, dz), RADAR_RANGE) / RADAR_RANGE;
      const a = Math.atan2(dx, -dz) - heading;
      return [c + Math.sin(a) * d * r, c - Math.cos(a) * d * r] as const;
    };
    for (const f of world.fighters) {
      if (f.id === me.id || !f.alive) continue;
      const [x, y] = plot(f.state.position);
      const dy = f.state.position.y - me.state.position.y;
      g.fillStyle = f.team === me.team ? '#3aa7ff' : '#ff8a3d';
      g.beginPath();
      // triangle up/down = above/below you
      if (Math.abs(dy) < 250) g.arc(x, y, 5, 0, Math.PI * 2);
      else {
        const k = dy > 0 ? -1 : 1;
        g.moveTo(x, y + k * 7);
        g.lineTo(x - 6, y - k * 5);
        g.lineTo(x + 6, y - k * 5);
      }
      g.fill();
    }
    g.fillStyle = '#ff4d4d';
    for (const m of world.missiles) {
      if (m.owner === me.id) continue;
      const [x, y] = plot(m.position);
      g.fillRect(x - 2.5, y - 2.5, 5, 5);
    }
    g.fillStyle = '#e8eef6';
    g.beginPath();
    g.moveTo(c, c - 8);
    g.lineTo(c - 5, c + 6);
    g.lineTo(c + 5, c + 6);
    g.fill();
  }
}
