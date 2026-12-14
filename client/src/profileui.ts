import { ATTACHMENTS, CYBERWARE, type AttachmentId, type CyberwareId } from '@neon/shared';

import { SKINS } from './operative';
import { exportCode, importCode, loadProfile, PRICES, saveProfile, type Profile } from './profile';

/**
 * The armoury: a glass panel opened from the start card. Shows credits and career stats, lets the player buy and
 * equip attachments, implants and finishes, and carries the save-code export and import. Changes to the loadout
 * take effect on the next deploy (the server receives the loadout when the player joins).
 */

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
type Kind = 'attachment' | 'cyberware' | 'skin';

export class Armoury {
  private readonly root: HTMLElement;
  private profile: Profile = loadProfile();
  private readonly joined: Profile['equipped'];
  /** Called when the equipped loadout differs from the one this match was joined with. */
  onDirty: (dirty: boolean) => void = () => undefined;

  constructor(host: HTMLElement) {
    this.joined = { ...this.profile.equipped };
    this.root = document.createElement('div');
    this.root.id = 'armoury';
    this.root.className = 'hidden';
    this.root.addEventListener('click', (e) => e.stopPropagation());
    host.appendChild(this.root);
    this.root.addEventListener('click', (e) => this.onClick(e));
  }

  open() { this.profile = loadProfile(); this.render(); this.root.classList.remove('hidden'); }
  onClose: () => void = () => undefined;
  close() { this.root.classList.add('hidden'); this.onClose(); }
  get credits() { return this.profile.credits; }

  private owned(kind: Kind, id: string) {
    const p = this.profile;
    return kind === 'attachment' ? p.unlockedAttachments.includes(id as AttachmentId) : kind === 'cyberware' ? p.unlockedCyberware.includes(id as CyberwareId) : p.operativeSkins.includes(id);
  }

  private onClick(e: Event) {
    const t = (e.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
    if (!t) return;
    const act = t.dataset.act!;
    const kind = t.dataset.kind as Kind;
    const id = t.dataset.id!;
    const p = this.profile;
    if (act === 'close') return this.close();
    if (act === 'pick') {
      if (!this.owned(kind, id)) {
        const price = PRICES[kind];
        if (p.credits < price) return this.flash(`Not enough credits: ${price} ¢ needed.`);
        p.credits -= price;
        if (kind === 'attachment') p.unlockedAttachments.push(id as AttachmentId);
        else if (kind === 'cyberware') p.unlockedCyberware.push(id as CyberwareId);
        else p.operativeSkins.push(id);
      }
      if (kind === 'attachment') p.equipped.attachment = id as AttachmentId;
      else if (kind === 'cyberware') p.equipped.cyberware = id as CyberwareId;
      else p.equipped.skin = id;
      saveProfile(p);
      this.render();
      const e2 = p.equipped, j = this.joined;
      this.onDirty(e2.attachment !== j.attachment || e2.cyberware !== j.cyberware || e2.skin !== j.skin);
    } else if (act === 'export') {
      const box = this.root.querySelector<HTMLTextAreaElement>('#save-code')!;
      box.value = exportCode(p);
      box.select();
      void navigator.clipboard?.writeText(box.value).then(() => this.flash('Save code copied to the clipboard.'), () => this.flash('Save code ready: copy it from the box.'));
    } else if (act === 'import') {
      const box = this.root.querySelector<HTMLTextAreaElement>('#save-code')!;
      try {
        const next = importCode(box.value);
        if (!confirm(`Replace this browser's profile (${p.credits} ¢, ${p.careerStats.matches} matches) with the imported one (${next.credits} ¢, ${next.careerStats.matches} matches)?`)) return;
        this.profile = next;
        saveProfile(next);
        this.render();
        this.flash('Profile imported.');
        this.onDirty(true);
      } catch (err) {
        this.flash((err as Error).message);
      }
    }
  }

  private flash(text: string) {
    const el = this.root.querySelector('.arm-msg');
    if (el) { el.textContent = text; el.classList.remove('hidden'); }
  }

  private row(kind: Kind, title: string, items: { id: string; name: string; up?: string; down?: string }[], equipped: string) {
    const price = PRICES[kind];
    const cards = items.map((it) => {
      const own = this.owned(kind, it.id);
      const on = equipped === it.id;
      const trade = it.up ? `<small class="up">${esc(it.up)}</small><small class="down">${esc(it.down ?? '')}</small>` : '<small>&nbsp;</small>';
      return `<button type="button" class="arm-item${on ? ' on' : ''}${own ? '' : ' locked'}" data-act="pick" data-kind="${kind}" data-id="${it.id}"><b>${esc(it.name)}</b>${trade}<i>${on ? 'EQUIPPED' : own ? 'EQUIP' : `${price} ¢`}</i></button>`;
    }).join('');
    return `<h3>${title}</h3><div class="arm-row">${cards}</div>`;
  }

  private render() {
    const p = this.profile;
    const c = p.careerStats;
    const acc = c.shotsFired ? Math.round((100 * c.shotsHit) / c.shotsFired) : 0;
    const att = (Object.keys(ATTACHMENTS) as AttachmentId[]).map((id) => ({ id, ...ATTACHMENTS[id] }));
    const cyb = (Object.keys(CYBERWARE) as CyberwareId[]).map((id) => ({ id, ...CYBERWARE[id] }));
    const skins = Object.entries(SKINS).map(([id, s]) => ({ id, name: s.label }));
    this.root.innerHTML = `
      <div class="arm-card">
        <div class="arm-head"><h2>ARMOURY</h2><span class="credits">${p.credits} ¢</span><button type="button" class="arm-x" data-act="close" aria-label="Close">✕</button></div>
        <p class="arm-note">Unlocks are side-grades: every gain has a cost. Loadout changes apply from your next deploy.</p>
        ${this.row('attachment', 'Primary barrel / magazine', att, p.equipped.attachment)}
        ${this.row('cyberware', 'Cyberware implant', cyb, p.equipped.cyberware)}
        ${this.row('skin', 'Operative finish', skins, p.equipped.skin)}
        <h3>Career</h3>
        <div class="arm-stats">
          <span><b>${c.matches}</b>matches</span><span><b>${c.wins}</b>wins</span><span><b>${c.extractions}</b>extractions</span>
          <span><b>${c.eliminations}</b>eliminations</span><span><b>${c.deaths}</b>deaths</span><span><b>${acc}%</b>accuracy</span>
        </div>
        <h3>Save code</h3>
        <textarea id="save-code" rows="3" spellcheck="false" placeholder="Paste a save code here to import it, or press Export."></textarea>
        <div class="arm-actions"><button type="button" data-act="export">Export</button><button type="button" data-act="import">Import</button></div>
        <p class="arm-msg hidden"></p>
      </div>`;
  }
}
