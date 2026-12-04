// Records du live : top gift, top combo, top donateur, top likes, top partages, top chat.
// Une carte par record : le cadeau (ou la photo) sur son socle, le pseudo, le détail, et le
// nombre en dessous. Quand un record tombe, sa carte explose (éclat, étincelles, « Nouveau record »).
import { el, tag, fmt, setVars, isPreview, avatar, countTo, replay, playSound, GIFT_ICON } from '../lib.js';

const ICONS = {
  gift: '<path d="M6.6 3.5h10.8l4.4 5.6L12 21.2 2.2 9.1z"/><path d="M2.2 9.1h19.6M8.2 3.6 6.9 9.1 12 21M15.8 3.6l1.3 5.5L12 21" fill="none" stroke="rgba(0,0,0,.32)" stroke-width="1.1" stroke-linejoin="round"/>',
  combo: '<path d="M12.6 2c.9 3.6-1.7 5.1-1.7 7.7 0 1.4 1 2.5 2.3 2.5 1.6 0 2.4-1.4 2.2-3.1 2.3 1.7 3.3 4.1 3.3 6.2 0 3.9-3 6.7-6.6 6.7S5.5 19.4 5.5 15.6C5.5 10.3 11.4 8 12.6 2z"/>',
  gifter: '<path d="M2.5 8l5 4.2L12 4.5l4.5 7.7 5-4.2-2.2 11.5H4.7z"/><path d="M4.7 21h14.6v1.6H4.7z"/>',
  liker: '<path d="M12 21.2s-7.6-4.7-9.6-9.3C1.1 8.6 3.3 5 6.9 5c2.1 0 3.6 1.2 5.1 3 1.5-1.8 3-3 5.1-3 3.6 0 5.8 3.6 4.5 6.9-2 4.6-9.6 9.3-9.6 9.3z"/>',
  sharer: '<path d="M13.5 3.5l8 7.5-8 7.5v-4.3c-5.3 0-8.9 1.6-11.5 5.4 1-5.6 4.4-10.4 11.5-11.4z"/>',
  chatter: '<path d="M4.5 3.5h15a2.5 2.5 0 0 1 2.5 2.5v9.5a2.5 2.5 0 0 1-2.5 2.5H10l-5 4v-4h-.5A2.5 2.5 0 0 1 2 15.5V6a2.5 2.5 0 0 1 2.5-2.5z"/>',
};
const svg = (paths, cls = '') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
// Une pièce d'or frappée, dessinée ici : pas d'image externe à charger.
const COIN = `<svg class="rd-coin" viewBox="0 0 24 24" aria-hidden="true"><defs><radialGradient id="rdCoinG" cx="34%" cy="28%" r="78%"><stop offset="0" stop-color="#FFF6C2"/><stop offset=".42" stop-color="#FFCB3D"/><stop offset="1" stop-color="#C47F12"/></radialGradient></defs><circle cx="12" cy="12" r="11" fill="url(#rdCoinG)"/><circle cx="12" cy="12" r="11" fill="none" stroke="#8A5508" stroke-opacity=".45" stroke-width=".8"/><circle cx="12" cy="12" r="7.4" fill="none" stroke="#9A620C" stroke-opacity=".5" stroke-width="1.2"/><path d="M12 7.3l1.35 2.85 3.1.38-2.27 2.14.58 3.07L12 14.27l-2.76 1.47.58-3.07-2.27-2.14 3.1-.38z" fill="#A9690D" fill-opacity=".75"/><ellipse cx="8.6" cy="6.8" rx="3" ry="1.4" fill="#fff" opacity=".45" transform="rotate(-28 8.6 6.8)"/></svg>`;

// Ordre des cartes, couleur propre à chaque record, unité du nombre.
const KINDS = [
  { k: 'gift', show: 'showGift', lbl: 'lblGift', def: 'Top gift', color: '#FFC53D', coins: true },
  { k: 'combo', show: 'showCombo', lbl: 'lblCombo', def: 'Top combo', color: '#FF7A2F', coins: true },
  { k: 'gifter', show: 'showGifter', lbl: 'lblGifter', def: 'Top donateur', color: '#A98BFF', coins: true },
  { k: 'liker', show: 'showLiker', lbl: 'lblLiker', def: 'Top likes', color: '#FF4D82', unit: ['like', 'likes'] },
  { k: 'sharer', show: 'showSharer', lbl: 'lblSharer', def: 'Top partages', color: '#2FD3E0', unit: ['partage', 'partages'] },
  { k: 'chatter', show: 'showChatter', lbl: 'lblChatter', def: 'Top chat', color: '#4ADE80', unit: ['message', 'messages'] },
];

export function mount(root) {
  let s = {};
  let data = { live: {}, all: {} };
  let catalog = [];
  let turn = 0;
  let timer = null;
  let first = true;
  const seen = {};
  const box = el('div', 'rd scaled');
  root.append(box);
  const cards = {};

  function demo() {
    const rich = catalog[catalog.length - 1];
    const cheap = catalog[0];
    return {
      gift: { user: 'Lena', platform: 'tiktok', name: rich?.name || 'Lion', image: rich?.image || '', count: 1, value: rich?.cost || 29999 },
      combo: { user: 'kenza.live', platform: 'tiktok', name: cheap?.name || 'Rose', image: cheap?.image || '', count: 188, value: 188 * (cheap?.cost || 1) },
      gifter: { user: 'Nolan', platform: 'tiktok', value: 41250, gifts: 214 },
      liker: { user: 'sam_92', platform: 'tiktok', value: 12480 },
      sharer: { user: 'Marius', platform: 'twitch', value: 37 },
      chatter: { user: 'Habi', platform: 'youtube', value: 214 },
    };
  }

  function card(kind) {
    const c = el('div', 'rd-card');
    c.dataset.k = kind.k;
    const p = { root: c };
    p.shine = el('i', 'rd-shine');
    p.ribbon = el('span', 'rd-new', 'Nouveau record !');
    p.label = el('div', 'rd-label');
    p.label.innerHTML = svg(ICONS[kind.k]);
    p.labelTxt = el('span');
    p.label.append(p.labelTxt);
    p.stage = el('div', 'rd-stage');
    p.stage.append(el('i', 'rd-glow'), el('i', 'rd-rays'), el('i', 'rd-ped'));
    p.vis = el('div', 'rd-vis');
    p.stage.append(p.vis);
    p.nameRow = el('div', 'rd-name');
    p.name = el('b');
    p.pf = el('span', 'rd-pf');
    p.nameRow.append(p.name, p.pf);
    p.detail = el('div', 'rd-detail');
    p.value = el('div', 'rd-value');
    p.icon = el('span', 'rd-ico');
    p.num = el('b', 'rd-num');
    p.unit = el('span', 'rd-unit');
    p.value.append(p.icon, p.num, p.unit);
    c.append(p.shine, p.ribbon, p.label, p.stage, p.nameRow, p.detail, p.value);
    return p;
  }

  function fill(kind, p, r) {
    p.labelTxt.textContent = s[kind.lbl] || kind.def;
    p.root.classList.toggle('empty', !r);
    // Le visuel n'est refait que s'il change : sinon ses animations (flottement, rayons) repartiraient à zéro.
    const visKey = r ? `${r.user}|${r.image || ''}|${r.avatar || ''}|${r.count || 0}` : 'empty';
    const redo = p.visKey !== visKey;
    p.visKey = visKey;
    if (redo) p.vis.textContent = '';
    p.pf.textContent = '';
    if (!r) {
      if (redo) p.vis.append(el('span', 'rd-wait', '?'));
      p.name.textContent = 'À battre';
      p.detail.textContent = 'Personne pour l\'instant';
      const ico = kind.coins ? 'coin' : kind.k;
      if (p.ico !== ico) { p.ico = ico; p.icon.innerHTML = kind.coins ? COIN : svg(ICONS[kind.k], 'rd-uico'); }
      p.num.dataset.v = '0';
      p.num.textContent = '0';
      p.unit.textContent = kind.coins ? (s.unit || 'pièces') : kind.unit[1];
      return;
    }
    const isGift = kind.k === 'gift' || kind.k === 'combo';
    if (!redo) { /* visuel déjà en place */ } else if (isGift) {
      const img = el('img', 'rd-gift');
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.src = r.image || GIFT_ICON;
      img.onerror = () => { img.onerror = null; img.src = GIFT_ICON; };
      p.vis.append(img, avatar(r.avatar, r.user, 'rd-av'));
      if (kind.k === 'combo') p.vis.append(el('span', 'rd-x', `×${fmt(r.count)}`));
    } else {
      p.vis.append(avatar(r.avatar, r.user, 'rd-big'));
      if (kind.k === 'gifter') { const crown = el('span', 'rd-crown'); crown.innerHTML = svg(ICONS.gifter); p.vis.append(crown); }
    }
    p.name.textContent = r.user || '';
    if (s.platform !== false && r.platform) p.pf.append(tag(r.platform));
    p.detail.textContent = kind.k === 'gift' ? `${r.count > 1 ? `${fmt(r.count)} × ` : ''}${r.name || ''}`
      : kind.k === 'combo' ? `${fmt(r.count)} × ${r.name || ''}`
        : kind.k === 'gifter' && r.gifts ? `${fmt(r.gifts)} ${r.gifts > 1 ? 'cadeaux' : 'cadeau'}` : '';
    // Le nombre en dessous : des pièces pour les cadeaux, sinon des likes, partages ou messages.
    const coins = kind.coins && !(kind.k === 'combo' && !r.value);
    const n = coins ? r.value : kind.k === 'combo' ? r.count : r.value;
    const ico = coins ? 'coin' : kind.k;
    if (p.ico !== ico) { p.ico = ico; p.icon.innerHTML = coins ? COIN : svg(ICONS[kind.k], 'rd-uico'); }
    countTo(p.num, n);
    p.unit.textContent = coins ? (s.unit || 'pièces') : kind.k === 'combo' ? (n > 1 ? 'cadeaux' : 'cadeau') : kind.unit[n > 1 ? 1 : 0];
    fit(p, n);
  }

  // Un très gros nombre sur une carte étroite : le chiffre rapetisse au lieu de déborder.
  function fit(p, n) {
    if (p.fitFor === `${n}|${p.root.clientWidth}`) return;
    p.fitFor = `${n}|${p.root.clientWidth}`;
    const shown = p.num.textContent;
    p.num.style.fontSize = '';
    p.num.textContent = fmt(n);
    const room = p.value.clientWidth - 20;
    const need = p.num.scrollWidth + p.icon.offsetWidth + 10;
    if (room > 0 && need > room) {
      const base = parseFloat(getComputedStyle(p.num).fontSize) || 40;
      p.num.style.fontSize = `${Math.max(20, Math.floor(base * ((room - p.icon.offsetWidth - 10) / p.num.scrollWidth)))}px`;
    }
    p.num.textContent = shown;
  }

  function celebrate(p) {
    if (s.celebrate === false) return;
    replay(p.root, 'rec');
    for (let i = 0; i < 12; i += 1) {
      const sp = el('i', 'rd-spark');
      sp.style.setProperty('--a', `${Math.round(i * 30 + Math.random() * 18)}deg`);
      sp.style.setProperty('--d', `${70 + Math.round(Math.random() * 60)}px`);
      sp.style.setProperty('--t', `${0.7 + Math.random() * 0.5}s`);
      p.stage.append(sp);
      setTimeout(() => sp.remove(), 1400);
    }
    if (s.sound && !isPreview) playSound('fanfare', s.volume ?? 60);
  }

  // live : mise à jour venue du live (pas d'un réglage changé) ; seule elle peut fêter un record.
  function render(live = false) {
    const recs = isPreview && !hasAny() ? demo() : (s.scope === 'all' ? data.all : data.live) || {};
    const list = KINDS.filter((k) => s[k.show] !== false && (k.show !== 'showSharer' || s.showSharer) && (k.show !== 'showChatter' || s.showChatter));
    const shown = list.filter((k) => recs[k.k] || !s.hideEmpty);
    // Nouveau record : quelqu'un d'autre ou plus haut qu'avant, ou le tout premier (pas au premier affichage).
    const party = new Set();
    for (const kind of list) {
      const r = recs[kind.k];
      const key = r ? `${r.user}|${r.value || 0}|${r.count || 0}` : '';
      if (live && !first && key && seen[kind.k] !== undefined && seen[kind.k] !== key) party.add(kind.k);
      seen[kind.k] = key;
    }
    // Les cartes ne sont remises en place que si la liste change (sinon leurs animations repartiraient).
    const order = shown.map((k) => k.k).join(',');
    const reorder = order !== box.dataset.order;
    box.dataset.order = order;
    if (reorder) box.textContent = '';
    shown.forEach((kind, i) => {
      const p = cards[kind.k] || (cards[kind.k] = card(kind));
      p.root.style.setProperty('--c', s.style === 'or' ? '#E9B949' : s.colors === 'accent' ? s.accent || '#FFC53D' : kind.color);
      p.root.style.setProperty('--i', String(i));
      fill(kind, p, recs[kind.k] || null);
      if (reorder) { p.root.classList.toggle('in', first && !isPreview); box.append(p.root); }
      if (party.has(kind.k)) { celebrate(p); if (s.layout === 'carrousel') turn = i; }
    });
    first = false;
    if (reorder || box.dataset.lay !== `${s.layout}|${s.rotate}`) { box.dataset.lay = `${s.layout}|${s.rotate}`; carousel(shown.length); } else if (s.layout === 'carrousel') showTurn();
  }

  function showTurn() { [...box.children].forEach((x, j) => x.classList.toggle('on', j === turn)); }

  function hasAny() { return Object.values(data.live || {}).some(Boolean) || Object.values(data.all || {}).some(Boolean); }

  function carousel(n) {
    clearInterval(timer);
    const nodes = [...box.children];
    if (s.layout !== 'carrousel' || n < 2) { nodes.forEach((x) => x.classList.add('on')); return; }
    turn %= n;
    showTurn();
    timer = setInterval(() => { turn = (turn + 1) % n; showTurn(); }, Math.max(3, s.rotate || 6) * 1000);
  }

  return {
    update(settings, d) {
      s = settings;
      box.dataset.style = s.style || 'vitrine';
      box.dataset.layout = s.layout || 'ligne';
      box.dataset.align = s.align || 'center';
      setVars(root, { accent: s.accent || '#FFC53D', text: s.text || '#F7F3EA' });
      if (d?.records) data = d.records;
      if (d?.catalog) catalog = d.catalog.filter((x) => x.image).sort((a, b) => (a.cost || 0) - (b.cost || 0));
      render();
    },
    on(msg) {
      if (msg.t !== 'records') return;
      data = { live: msg.live || {}, all: msg.all || {} };
      render(true);
    },
  };
}
