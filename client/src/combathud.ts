import * as THREE from 'three';

import { ABILITIES, EVENT, SQUADS, WEAPONS, type ClassId, type CombatFx, type MyCombat, type Roster, type SquadId, type WorldState } from '@neon/shared';

/**
 * The combat and event HUD (DOM): health and armour, weapon and ammo, the class ability, the event panel with the
 * match clock and squad scores, off-screen markers for the vault, the core and the extraction zones, the kill
 * feed, hit markers, the damage direction, the eliminated screen and the results.
 */
const $ = (id: string) => document.getElementById(id)!;
const fmt = (t: number) => `${Math.floor(Math.max(0, t) / 60)}:${String(Math.floor(Math.max(0, t) % 60)).padStart(2, '0')}`;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const SQUAD_CSS: Record<SquadId, string> = { alpha: '#19e6ff', bravo: '#ff2bd6', charlie: '#ffd23f', delta: '#39ff88' };

export class CombatHud {
  private readonly hp = $('hp-bar');
  private readonly armor = $('armor-bar');
  private readonly hpText = $('hp-text');
  private readonly weapon = $('weapon-name');
  private readonly ammo = $('ammo');
  private readonly reserve = $('reserve');
  private readonly slots = $('weapon-slots');
  private readonly abilityRing = $('ability-ring') as unknown as SVGCircleElement;
  private readonly abilityName = $('ability-name');
  private readonly eventLine = $('event-line');
  private readonly eventBar = $('event-bar');
  private readonly eventFill = $('event-fill');
  private readonly clock = $('match-clock');
  private readonly scores = $('scores');
  private readonly feed = $('killfeed');
  private readonly news = $('news');
  private readonly hit = $('hitmarker');
  private readonly damage = $('damage-dir');
  private readonly dead = $('dead');
  private readonly results = $('results');
  private readonly glitch = $('glitch');
  private readonly markers = $('markers');
  private lastNews = '';
  private hitTimer = 0;
  private damageTimer = 0;
  private damageAngle = 0;
  private killer = '';
  private names = new Map<number, { name: string; squad: SquadId }>();
  private resultsShown = false;

  constructor(private readonly classId: ClassId, private readonly squad: SquadId) {
    this.abilityName.textContent = { enforcer: 'AEGIS SHIELD', netrunner: 'BREACH PULSE', ghost: 'CLOAK' }[classId];
  }

  roster(r: Roster) {
    this.names = new Map(r.slots.filter((s) => s.charId !== null).map((s) => [s.charId!, { name: s.name, squad: s.squad }]));
  }

  /** This tick's effects: hit markers for our hits, the damage arrow for hits on us, the kill feed. */
  fx(list: CombatFx[], meId: number, me: { x: number; z: number; yaw: number }) {
    for (const f of list) {
      if (f.k === 'hurt' && f.by === meId && f.victim !== meId) { this.hitTimer = 0.18; this.hit.classList.remove('kill'); this.hit.classList.add('on'); }
      if (f.k === 'hurt' && f.victim === meId) {
        // Direction of the attacker relative to where we look: 0 = ahead.
        const bearing = Math.atan2(-(f.from.x - me.x), -(f.from.z - me.z));
        this.damageAngle = -(bearing - me.yaw);
        this.damageTimer = 0.9;
      }
      if (f.k === 'kill') {
        if (f.by === meId && f.victim !== meId) { this.hitTimer = 0.4; this.hit.classList.add('on', 'kill'); }
        if (f.victim === meId) this.killer = f.by !== null ? this.label(f.by) : f.w === 'grid' ? 'the containment grid' : 'corporate security';
        const by = f.by !== null ? this.label(f.by) : f.w === 'grid' ? 'GRID' : 'SECURITY';
        const row = document.createElement('div');
        row.innerHTML = `${by} <i>${f.w === 'grid' || f.w === 'pve' ? '' : (WEAPONS[f.w as keyof typeof WEAPONS]?.name ?? f.w).toUpperCase()}${f.head ? ' ✕' : ''}</i> ${this.label(f.victim)}`;
        if (f.by === meId || f.victim === meId) row.classList.add('me');
        this.feed.prepend(row);
        while (this.feed.children.length > 5) this.feed.lastChild!.remove();
        setTimeout(() => row.remove(), 6000);
      }
    }
  }

  /** A one-line notice in the news strip. */
  toast(text: string) {
    this.news.textContent = text.toUpperCase();
    this.news.classList.remove('hidden');
    this.news.style.animation = 'none';
    void this.news.offsetWidth;
    this.news.style.animation = '';
  }

  private label(id: number) {
    const n = this.names.get(id);
    return n ? `<b style="color:${SQUAD_CSS[n.squad]}">${esc(n.name)}</b>` : '<b>?</b>';
  }

  update(dt: number, c: MyCombat | null | undefined, w: WorldState | null | undefined, camera: THREE.Camera) {
    // Vitals and weapon.
    if (c) {
      const max = { hp: c.maxHp, armor: Math.max(1, c.maxArmor) };
      this.hp.style.width = `${(100 * Math.max(0, c.hp)) / max.hp}%`;
      this.armor.style.width = `${(100 * Math.max(0, c.armor)) / max.armor}%`;
      this.hp.classList.toggle('low', c.hp / max.hp < 0.35);
      this.hpText.textContent = `${Math.ceil(Math.max(0, c.hp))} · ${Math.ceil(Math.max(0, c.armor))}`;
      const wid = c.weapons[c.slot];
      const def = WEAPONS[wid];
      this.weapon.textContent = c.reload > 0 ? `RELOADING ${def.name.toUpperCase()}` : c.charge > 0 ? 'CHARGING' : def.name.toUpperCase();
      this.ammo.textContent = String(c.ammo[c.slot]);
      this.ammo.classList.toggle('low', c.ammo[c.slot] <= Math.ceil(def.mag * 0.2));
      this.reserve.textContent = `/ ${c.reserve[c.slot]}`;
      this.slots.innerHTML = c.weapons.map((x, i) => `<span class="${i === c.slot ? 'on' : ''}"><kbd>${i + 1}</kbd>${WEAPONS[x].name.split(' ')[0]!.toUpperCase()}</span>`).join('');
      const a = ABILITIES[this.classId];
      const k = c.ability > 0 ? 0 : Math.min(1, c.cooldown / a.cooldown);
      this.abilityRing.style.strokeDashoffset = String(94.25 * k);
      this.abilityRing.style.stroke = c.ability > 0 ? '#ff2bd6' : k > 0 ? '#5a6b78' : '#39ff88';
      this.glitch.classList.toggle('on', c.glitched);
      // Eliminated.
      this.dead.classList.toggle('hidden', c.alive);
      if (!c.alive) $('dead-text').innerHTML = `ELIMINATED${this.killer ? ` BY ${this.killer}` : ''}<small>REDEPLOYING IN ${Math.ceil(c.redeploy)}</small>`;
      else this.killer = '';
    }

    // Event panel.
    if (w) {
      this.clock.textContent = fmt(w.left);
      this.clock.classList.toggle('low', w.left < 60);
      let line = '';
      let bar = -1;
      const sq = (s: SquadId | null) => (s ? `<b style="color:${SQUAD_CSS[s]}">${s.toUpperCase()}</b>` : '');
      switch (w.stage) {
        case 'incoming': line = `DATA VAULT INBOUND ${fmt(EVENT.crashAt - w.time)}`; break;
        case 'locked':
          line = w.contested ? 'VAULT CONTESTED' : w.decrypt > 0 ? `DECRYPTING ${sq(w.decryptSquad)}` : `VAULT LOCKED · ${w.landmark.toUpperCase()}`;
          bar = w.decrypt;
          break;
        case 'surge': line = `OVERCLOCK SURGE ${sq(w.openSquad)} ${fmt(w.surge)}`; bar = 1 - w.surge / EVENT.overclockSeconds; break;
        case 'open': line = 'DATA CORE READY'; break;
        case 'carried': {
          const carrier = w.carrier !== null ? this.names.get(w.carrier) : undefined;
          line = carrier ? `CORE CARRIER ${sq(carrier.squad)}` : 'CORE CARRIED';
          if (w.zonesOpen && w.extract < EVENT.extractSeconds) { line = `EXTRACTING ${carrier ? sq(carrier.squad) : ''} ${Math.ceil(w.extract)}`; bar = 1 - w.extract / EVENT.extractSeconds; }
          break;
        }
        case 'dropped': line = 'DATA CORE DROPPED'; break;
        case 'extracted': line = `${sq(w.winner)} EXTRACTED`; break;
        case 'timeout': line = 'NO EXTRACTION'; break;
      }
      if (!w.zonesOpen && w.stage !== 'incoming' && w.time < EVENT.extractOpensAt && w.time > EVENT.extractOpensAt - 60) line += ` · ZONES IN ${fmt(EVENT.extractOpensAt - w.time)}`;
      if (w.grid < EVENT.gridFrom && w.time < EVENT.gridEnd) line += ' · GRID CLOSING';
      this.eventLine.innerHTML = line;
      this.eventBar.classList.toggle('hidden', bar < 0);
      if (bar >= 0) this.eventFill.style.width = `${Math.min(100, bar * 100)}%`;
      this.scores.innerHTML = SQUADS.map((s) => `<span class="${s === this.squad ? 'me' : ''}" style="color:${SQUAD_CSS[s]}">${s[0]!.toUpperCase()} ${w.scores[s]}</span>`).join('');
      const latest = w.news[w.news.length - 1];
      const key = latest ? `${latest.t}:${latest.text}` : '';
      if (key && key !== this.lastNews) {
        this.lastNews = key;
        this.toast(latest!.text);
      }
      this.markersFor(w, camera);
      this.resultsFor(w);
    }

    this.hitTimer -= dt;
    if (this.hitTimer <= 0) this.hit.classList.remove('on', 'kill');
    this.damageTimer -= dt;
    this.damage.style.opacity = String(Math.max(0, Math.min(1, this.damageTimer * 1.5)));
    this.damage.style.transform = `translate(-50%, -50%) rotate(${this.damageAngle}rad)`;
  }

  /** Diamonds over the objective (clamped to the screen edge when it's behind or off screen), with distances. */
  private markersFor(w: WorldState, camera: THREE.Camera) {
    const list: { p: THREE.Vector3; label: string; cls: string }[] = [];
    if (w.stage === 'locked' || w.stage === 'open' || w.stage === 'surge') list.push({ p: new THREE.Vector3(w.vault.x, w.vault.y + 2.5, w.vault.z), label: 'VAULT', cls: 'vault' });
    if (w.stage === 'dropped' || w.stage === 'carried') list.push({ p: new THREE.Vector3(w.core.x, w.core.y + 2.6, w.core.z), label: 'CORE', cls: 'core' });
    if (w.zonesOpen) w.zones.forEach((z) => list.push({ p: new THREE.Vector3(z.x, z.y + 1, z.z), label: 'EXTRACT', cls: 'zone' }));
    const els = this.markers.children;
    while (els.length < list.length) this.markers.appendChild(document.createElement('div'));
    for (let i = 0; i < els.length; i++) (els[i] as HTMLElement).style.display = i < list.length ? '' : 'none';
    const camPos = camera.getWorldPosition(new THREE.Vector3());
    list.forEach((m, i) => {
      const el = els[i] as HTMLElement;
      const d = camPos.distanceTo(m.p);
      const v = m.p.clone().project(camera);
      const behind = v.z > 1;
      let x = v.x, y = v.y;
      if (behind) { x = -x; y = -y; }
      const edge = behind || Math.abs(x) > 0.92 || Math.abs(y) > 0.88;
      if (edge) { const s = Math.max(Math.abs(x) / 0.92, Math.abs(y) / 0.88, 1e-6); x /= s; y /= s; if (behind) y = -0.88; }
      el.className = `marker ${m.cls}${edge ? ' edge' : ''}`;
      el.innerHTML = `<i></i><span>${m.label} ${Math.round(d)}m</span>`;
      el.style.left = `${((x + 1) / 2) * 100}%`;
      el.style.top = `${((1 - y) / 2) * 100}%`;
    });
  }

  private earnedLine = '';
  /** Credits paid out for the match that just ended, shown on the results screen. */
  earned(credits: number) { this.earnedLine = `<p class="earned">+${credits} ¢ CREDITS · SPEND THEM IN THE ARMOURY</p>`; }

  private resultsFor(w: WorldState) {
    const show = w.results > 0;
    this.results.classList.toggle('hidden', !show);
    if (!show) { this.resultsShown = false; this.earnedLine = ''; return; }
    const ranked = SQUADS.map((s) => ({ s, score: w.scores[s] })).sort((a, b) => b.score - a.score);
    const head = w.winner ? `<h2 style="color:${SQUAD_CSS[w.winner]}">${w.winner.toUpperCase()} EXTRACTED THE DATA CORE</h2>` : '<h2>NO EXTRACTION</h2>';
    const mine = w.winner === this.squad ? '<p class="win">MISSION SUCCESS</p>' : '<p class="lose">MISSION FAILED</p>';
    const rows = ranked.map((r, i) => `<div class="${r.s === this.squad ? 'me' : ''}"><span>${i + 1}</span><b style="color:${SQUAD_CSS[r.s]}">${r.s.toUpperCase()}</b><span>${r.score}</span></div>`).join('');
    const html = `${head}${mine}<div class="standings">${rows}</div>${this.earnedLine}<p class="next">NEXT MATCH IN ${Math.ceil(w.results)}</p>`;
    if (!this.resultsShown || this.results.dataset.html !== html) { this.results.innerHTML = html; this.results.dataset.html = html; }
    this.resultsShown = true;
  }
}
