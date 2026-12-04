// Le coeur de l'appli : chaque événement de chaque chaîne passe ici, puis repart vers
// les alertes, goals, battles, commandes, TTS, outils et stats.
const crypto = require('crypto');
const { uid, EVENT_TYPES, defaultRules, makeOverlay } = require('../shared/defaults');
const { rankImage } = require('../shared/rank-files');
const { rankLook } = require('../shared/games');
const { OVERLAY_TYPES, overlayDefaults, fxLocked, passesFilter, hasFilter, cleanMenuRows, cleanPick, cleanDecor, decorNeedsVars, overlaySize, cleanLayout } = require('../shared/overlay-schema');
const { withinLimit } = require('../shared/features');
const { TikTokConnector } = require('./connectors/tiktok');
const { TwitchConnector } = require('./connectors/twitch');
const { YouTubeConnector } = require('./connectors/youtube');
const { renderTemplate } = require('./text');
const { Viewers } = require('./viewers');
const { streamerBotAction } = require('./streamerbot');
const { Play } = require('./play');
const { Plinko } = require('./plinko');
const { Discord } = require('./discord');
const { Games, BOSSES, gameById, rankLabel, nextRank, rankScore, STAT_LABEL } = require('./games');
const { MiniGames } = require('./minigames');
const { Interactive } = require('./interactive');
const { ChatTranslator } = require('./chat-translate');
const { makeTranslator } = require('../shared/translate');
const toEnglish = makeTranslator(require('../shared/i18n-en.json'));
const { KickConnector } = require('./connectors/kick');
const { TwitchIrc } = require('./connectors/twitch-irc');
const { rconCall } = require('./rcon');
const { THEMES } = require('../shared/themes');

const RANK = { all: 0, sub: 1, vip: 2, mod: 3, owner: 4 };
const userRank = (u = {}) => (u.owner ? 4 : u.mod ? 3 : u.vip ? 2 : u.sub ? 1 : 0);
const PLATFORM_LABEL = { tiktok: 'TikTok', twitch: 'Twitch', youtube: 'YouTube', demo: 'Test' };

function duration(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`;
}

// 600 → « 10 min », 3600 → « 1 h », 90 → « 90 s ».
function humanDuration(sec) {
  if (sec % 86400 === 0) return `${sec / 86400} j`;
  if (sec % 3600 === 0) return `${sec / 3600} h`;
  if (sec % 60 === 0) return `${sec / 60} min`;
  return `${sec} s`;
}

// Ce qu'un spectateur bloqué ne peut plus faire apparaître chez toi.
const BLOCKABLE = new Set(['chat', 'join', 'like', 'share', 'follow']);

class Engine {
  constructor({ file, vault, server, spotify, tts, stats, obs, license, push, log, viewers, input, audio }) {
    Object.assign(this, { file, vault, server, spotify, tts, stats, obs, license, push, log, viewers, input, audio });
    this.games = new Games(this);
    this.minigames = new MiniGames(this);
    this.fun = new Interactive(this);
    this.play = new Play(this);
    this.plinko = new Plinko(this);
    this.discord = new Discord(this);
    this.translator = new ChatTranslator({ getKey: () => this.vault.get('key:deeplKey') || '', log: (m) => this.log(m) });
    this.keyStamps = [];
    this.recentTypes = {};
    this.gameLive = null;
    this.notify = null;
    this.migrate();
    this.connectors = new Map();
    this.status = {};
    this.liveCounts = {};
    this.liveSince = {};
    this.feed = [];
    // Messages et événements sans les likes ni les arrivées : sur un gros live TikTok, ceux-ci
    // arrivent par dizaines chaque seconde et pousseraient les messages hors du fil.
    this.mainFeed = [];
    this.chatCounts = {};
    // Files d'alertes : '' pour les overlays d'alertes sans filtre, puis une file par overlay filtré
    // (un overlay « cadeaux TikTok » n'attend pas la fin d'un suivi Twitch affiché ailleurs).
    this.lanes = new Map([['', { queue: [], busy: false, timer: null }]]);
    this.cool = new Map();
    this.likeMarks = {};
    this.gifts = [];
    this.battleUsers = new Map();
    this.supporters = new Map();
    this.battleTimer = null;
    this.ticker = setInterval(() => this.tick(), 1000);
  }

  get s() { return this.file.data; }

  save() { this.file.save(); }

  features() { return this.license.features(); }

  allowed(key) { return Boolean(this.features()[key]); }

  modOn(id) { return this.s.settings.modules?.[id] !== false; }

  // Anciennes données vers le nouveau format, et un overlay prêt pour chaque type (comme une galerie).
  migrate() {
    const s = this.s;
    for (const o of s.overlays) {
      if (o.type === 'rlrank') o.type = 'gamecard';
      if (o.enabled === undefined) o.enabled = true;
      o.settings = { ...overlayDefaults(o.type), ...o.settings };
    }
    for (const [type, def] of Object.entries(OVERLAY_TYPES)) {
      if (!def.hidden && !s.overlays.some((o) => o.type === type)) s.overlays.push(makeOverlay(type, def.name));
    }
    const rl = s.gaming?.rl;
    if (rl && !s.gaming.profiles.rocketleague) {
      const game = gameById('rocketleague');
      const map = { bronze: 'bronze', silver: 'argent', gold: 'or', platinum: 'platine', diamond: 'diamant', champion: 'champion', grand: 'grand-champion', legend: 'supersonic-legend' };
      const prof = this.profile(game.id);
      prof.pseudo = rl.pseudo || '';
      for (const m of rl.playlists || []) if (prof.modes[m.id]) Object.assign(prof.modes[m.id], { tier: map[m.tier] || m.tier, division: m.division, mmr: m.mmr });
    }
    delete s.gaming.rl;
    // Noms par défaut passés en français (2.8) : seulement ceux que le streamer n'a pas renommés.
    const RENAMED = { Goal: 'Objectif', Battle: 'Duel', Giveaway: 'Tirage au sort', 'Gift Feed': 'Fil des cadeaux', 'Gift Tracker': 'Suivi des cadeaux', 'Top Gift': 'Meilleur cadeau', 'Top Streak': 'Meilleure série', 'Follow = Rank': 'Suivi = Rang', 'Chat Battle': 'Bataille du chat', 'Boss Battle': 'Combat de boss', 'Bulle TTS': 'Bulle de synthèse vocale' };
    for (const o of s.overlays) if (RENAMED[o.name]) o.name = RENAMED[o.name];
    // 2.12 : la caisse façon CS2 devient la révélation par défaut du Suivi = Rang.
    if (s.ranks && !s.ranks.v212) { s.ranks.v212 = true; if (s.ranks.reveal === 'classic') s.ranks.reveal = 'roulette'; }
    if (s.arena && RENAMED[s.arena.title]) s.arena.title = RENAMED[s.arena.title];
    if (s.tools?.giveaway && RENAMED[s.tools.giveaway.title]) s.tools.giveaway.title = RENAMED[s.tools.giveaway.title];
    this.migrateDesign();
  }

  // Passages de style, une seule fois chacun.
  migrateDesign() {
    const s = this.s;
    const rev = s.settings.designRev || 0;
    if (rev < 3) {
      for (const o of s.overlays) {
        const def = overlayDefaults(o.type);
        // Le nouveau style repart de ses propres couleurs. Textes, positions et tailles ne bougent pas.
        for (const f of OVERLAY_TYPES[o.type]?.fields || []) if (f.type === 'color') o.settings[f.key] = def[f.key];
        if (['archivo', 'geist', 'syne'].includes(o.settings.font)) o.settings.font = 'onest';
        if (o.type === 'alerts' || o.type === 'chat') o.settings.theme = def.theme;
        if (o.type === 'gamepad') o.settings.pressed = def.pressed;
      }
      for (const r of s.alerts?.rules || []) if (!['', 'verre', 'carte', 'minimal'].includes(r.theme || '')) r.theme = '';
    }
    // Manette redessinée : les anciennes finitions transparentes passent au coloris par défaut.
    if (rev < 4) {
      for (const o of s.overlays) {
        if (o.type === 'gamepad' && (o.settings.finish?.shell?.alpha ?? 0) <= 30) { o.settings.finish = overlayDefaults('gamepad').finish; o.settings.colorway = 'fume'; }
      }
    }
    s.settings.designRev = 4;
  }

  // ---------- Chaînes ----------
  clientIds() {
    const d = this.license.apiDefaults();
    const pick = (k) => this.vault.get(`key:${k}`) || d[k] || '';
    return { twitch: pick('twitchClientId'), ytId: pick('youtubeClientId'), ytSecret: pick('youtubeClientSecret'), euler: pick('eulerKey'), eleven: pick('elevenKey'), spotify: pick('spotifyClientId') };
  }

  makeConnector(a) {
    const ids = this.clientIds();
    if (a.platform === 'tiktok') return new TikTokConnector(a, { vault: this.vault, signKey: ids.euler, webchat: this.webchat });
    if (a.platform === 'twitch' && a.mode === 'pseudo') return new TwitchIrc(a);
    if (a.platform === 'twitch') return new TwitchConnector(a, { vault: this.vault, clientId: ids.twitch });
    if (a.platform === 'youtube') return new YouTubeConnector(a, { vault: this.vault, clientId: ids.ytId, clientSecret: ids.ytSecret, quota: this.quota() });
    if (a.platform === 'kick') return new KickConnector(a, { webchat: this.webchat });
    throw new Error('Plateforme inconnue');
  }

  quota() {
    const today = new Date().toISOString().slice(0, 10);
    const box = () => {
      if (this.s.ytQuota?.day !== today) this.s.ytQuota = { day: today, used: 0 };
      return this.s.ytQuota;
    };
    return { used: () => box().used, add: (n) => { box().used += n; this.save(); } };
  }

  // Une licence expirée ne supprime rien : seules les N premières chaînes tournent.
  usableAccounts() {
    const limit = this.features().channelsPerPlatform;
    const seen = {};
    return this.s.accounts.filter((a) => {
      seen[a.platform] = (seen[a.platform] || 0) + 1;
      return limit === -1 || seen[a.platform] <= limit;
    });
  }

  startAccount(a) {
    this.stopAccount(a.id);
    const usable = this.usableAccounts().some((u) => u.id === a.id);
    if (!usable) { this.setStatus(a.id, { state: 'locked', detail: 'Passe en PRO pour utiliser cette chaîne' }); return; }
    const c = this.makeConnector(a);
    c.on('status', (st) => this.setStatus(a.id, st));
    c.on('event', (raw) => this.ingest(a, raw));
    c.on('profile', (p) => { Object.assign(a, p); if (p.display) a.label = p.display; this.save(); this.pushChannels(); });
    c.on('log', (m) => this.log(`[${a.platform}:${a.label}] ${m}`));
    c.on('changed', () => this.pushChannelsSoon());
    this.connectors.set(a.id, c);
    Promise.resolve(c.start()).catch((e) => this.setStatus(a.id, { state: 'error', detail: e.message }));
  }

  stopAccount(id) {
    const c = this.connectors.get(id);
    if (c) { c.removeAllListeners('status'); c.stop(); this.connectors.delete(id); }
    delete this.liveCounts[id];
    delete this.liveSince[id];
    this.setStatus(id, { state: 'stopped', detail: '' });
  }

  setStatus(id, st) {
    const before = this.status[id];
    if (before?.state !== st.state || before?.detail !== st.detail) {
      const a = this.s.accounts.find((x) => x.id === id);
      if (a && st.state !== 'stopped') this.log(`[${a.platform}:${a.label}] ${st.state}${st.detail ? ` : ${st.detail}` : ''}`);
    }
    this.status[id] = st;
    const was = Object.keys(this.liveSince).length > 0;
    if (st.state === 'live' && !this.liveSince[id]) { this.liveSince[id] = Date.now(); this.refreshGiftCatalog(id); }
    if (['offline', 'stopped', 'error'].includes(st.state)) delete this.liveSince[id];
    const is = Object.keys(this.liveSince).length > 0;
    if (!was && is) this.onLiveStart();
    if (was && !is) this.onLiveEnd();
    this.pushChannels();
  }

  // Début de live : session remise à zéro, pour que les essais d'avant ne comptent pas.
  onLiveStart() {
    this.viewers.reset();
    this.currentLive = { id: uid('l'), start: Date.now(), game: this.s.gaming.active, peak: 0, samples: [] };
    this.fun.counts = { spins: 0, raceWinners: [] };
    this.games.resetShop();
    this.welcomed = new Set();
    for (const g of this.s.goals) if (g.reset === 'live') { g.current = 0; g.reached = false; }
    this.pushGoals();
    this.pushLive();
    this.chatCounts = {};
    this.discord.onLiveStart();
  }

  onLiveEnd() {
    const l = this.currentLive;
    this.currentLive = null;
    if (!l || Date.now() - l.start < 120000) return;
    const c = this.viewers.session.counts;
    const g = this.viewers.session.gifts;
    const live = { ...l, end: Date.now(), follows: c.follow || 0, subs: (c.sub || 0) + (c.resub || 0) + (c.member || 0), likes: c.like || 0, shares: c.share || 0, messages: c.chat || 0, coins: g.coins, gifts: g.count, topGifter: this.viewers.session.topGift?.user || '' };
    live.recap = this.buildRecap(live);
    this.stats.addLive(live);
    this.push('liveRecap', live.recap);
    this.discord.onLiveEnd(live.recap);
    const r = this.s.recap || {};
    if (r.thanks && live.recap.top.length) {
      const names = live.recap.top.slice(0, 3).map((x) => x.name).join(', ');
      const sys = { type: 'custom', platform: 'twitch', accountId: 'system', channel: 'Régie', user: { display: 'Régie' } };
      this.reply(sys, this.expand(r.thanksText || 'Merci {top} pour ce live ❤️ À très vite !', { top: names }), 'all');
    }
  }

  // Récap d'un live : chiffres, meilleurs soutiens, plus gros cadeau, jeux du chat, et l'écart avec le live d'avant.
  buildRecap(live = null) {
    const ses = this.viewers.session;
    const c = ses.counts;
    const g = ses.gifts;
    const base = live || { start: this.currentLive?.start || ses.started, end: Date.now(), game: this.s.gaming.active, peak: this.currentLive?.peak || 0, follows: c.follow || 0, subs: (c.sub || 0) + (c.resub || 0) + (c.member || 0), likes: c.like || 0, shares: c.share || 0, messages: c.chat || 0, coins: g.coins, gifts: g.count };
    const rows = Object.values(ses.viewers || {});
    const prev = this.stats.lives(5).find((x) => x.id !== live?.id && x.start < base.start) || null;
    return {
      start: base.start, end: base.end, duration: Math.max(0, base.end - base.start), game: gameById(base.game || this.s.gaming.active).name,
      peak: base.peak || 0, follows: base.follows, subs: base.subs, likes: base.likes, shares: base.shares, messages: base.messages, coins: base.coins, gifts: base.gifts,
      viewers: rows.length,
      top: rows.filter((r) => r.points > 0).sort((a, b) => b.points - a.points).slice(0, 5).map((r) => ({ name: r.name, platform: r.platform, avatar: r.avatar, points: r.points, coins: r.coins })),
      chatty: rows.filter((r) => r.messages > 0).sort((a, b) => b.messages - a.messages).slice(0, 3).map((r) => ({ name: r.name, platform: r.platform, messages: r.messages })),
      biggestGift: ses.topGift ? { user: ses.topGift.user, gift: ses.topGift.gift || ses.topGift.name || '', value: ses.topGift.value || 0 } : null,
      newFollowers: rows.filter((r) => r.follows > 0).slice(-8).map((r) => r.name),
      spins: this.fun.counts?.spins || 0, raceWinners: (this.fun.counts?.raceWinners || []).slice(-5),
      prev: prev ? { peak: prev.peak || 0, follows: prev.follows || 0, coins: prev.coins || 0, messages: prev.messages || 0, likes: prev.likes || 0, subs: prev.subs || 0 } : null,
    };
  }

  gameName() { const id = this.s.gaming?.active; return id ? gameById(id).name : ''; }

  channels() {
    return this.s.accounts.map((a) => ({
      id: a.id, platform: a.platform, label: a.label, avatar: a.avatar || '', enabled: a.enabled !== false, mode: a.mode, username: a.username, channel: a.channel, fullChat: a.fullChat !== false, chatCount: this.chatCounts?.[a.id] || 0, reader: this.connectors.get(a.id)?.readerInfo?.() || null,
      status: this.status[a.id] || { state: 'stopped', detail: '' }, viewers: this.liveCounts[a.id] || 0, muted: Boolean(a.muted),
      activity: this.stats.activity(a.id), canSend: this.connectors.get(a.id)?.canSend?.() || false, sendHint: this.connectors.get(a.id)?.sendHint?.() || '', liveSince: this.liveSince[a.id] || 0,
    }));
  }

  pushChannels() { clearTimeout(this.channelsTimer); this.channelsTimer = null; this.push('channels', this.channels()); }

  pushChannelsSoon() { if (!this.channelsTimer) this.channelsTimer = setTimeout(() => this.pushChannels(), 800); }

  totalViewers() { return Object.values(this.liveCounts).reduce((n, v) => n + v, 0); }

  // ---------- Pipeline d'événements ----------
  ingest(account, raw) {
    if (!raw) return;
    if (raw.type === 'viewers') {
      this.liveCounts[account.id] = raw.amount;
      this.stats.viewers(account, raw.amount);
      this.onViewers();
      return;
    }
    if (raw.type === 'streamstate') {
      this.setStatus(account.id, { state: raw.live ? 'live' : 'offline', detail: '' });
      return;
    }
    if (raw.type === 'giftstreak') {
      const ev = { ...raw, platform: account.platform, accountId: account.id };
      this.server.broadcast({ t: 'giftstreak', ev }, ['alerts', 'giftfeed']);
      this.viewers.streak(raw.user?.display, raw.user?.avatar, account.platform, raw.gift?.name, raw.gift?.image, raw.amount || 1, (raw.gift?.cost || 0) * (raw.amount || 1));
      this.pushLive();
      return;
    }
    if (raw.type === 'battle') { this.onNativeBattle(account, raw); return; }
    if (account.muted) return;
    if (BLOCKABLE.has(raw.type) && this.blockedEntry(account.platform, raw.user)) return;
    this.handle({ id: uid('e'), ts: Date.now(), platform: account.platform, accountId: account.id, channel: account.label, user: {}, ...raw });
  }

  // ---------- Modération ----------
  // Bloqué dans Régie : ses messages (et arrivées, likes, partages) ne passent plus nulle part chez toi.
  // Ses cadeaux, abonnements et dons continuent d'être comptés.
  blockedEntry(platform, user = {}) {
    const list = this.s.moderation?.blocked || [];
    if (!list.length) return null;
    const now = Date.now();
    if (list.some((b) => b.until && b.until <= now)) { this.s.moderation.blocked = list.filter((b) => !b.until || b.until > now); this.save(); this.push('moderation', this.moderationState()); }
    const id = String(user.id || '');
    const name = String(user.name || user.display || '').toLowerCase();
    return this.s.moderation.blocked.find((b) => b.platform === platform && ((id && b.id === id) || (name && b.name === name))) || null;
  }

  moderationState() {
    const caps = {};
    for (const [id, c] of this.connectors) caps[id] = { ...(c.modCaps?.() || {}), reason: c.modReason?.() || '' };
    return { blocked: this.s.moderation?.blocked || [], caps };
  }

  // Retire des messages déjà affichés : chat à l'écran, chat unifié, journal.
  hideEvents(ids) {
    const set = new Set(ids.filter(Boolean));
    if (!set.size) return;
    this.mainFeed = this.mainFeed.filter((e) => !set.has(e.id));
    this.feed = this.feed.filter((e) => !set.has(e.id));
    this.server.broadcast({ t: 'evdel', ids: [...set] }, ['chat', 'dock', 'highlight']);
    this.push('eventDel', [...set]);
    if (this.spot && set.has(this.spot.id)) this.spot = null;
  }

  block(ev, seconds = 0, by = '') {
    const u = ev.user || {};
    const entry = { platform: ev.platform, accountId: ev.accountId, id: String(u.id || ''), name: String(u.name || u.display || '').toLowerCase(), display: u.display || u.name || '', until: seconds ? Date.now() + seconds * 1000 : 0, at: Date.now() };
    const list = (this.s.moderation.blocked || []).filter((b) => !(b.platform === entry.platform && ((entry.id && b.id === entry.id) || b.name === entry.name)));
    this.s.moderation.blocked = [...list, entry].slice(-500);
    this.logMod(entry, seconds ? 'timeout' : 'ban', seconds, by);
    this.save();
    // Ses messages déjà affichés disparaissent aussi, et la voix ne les lit pas.
    this.hideEvents(this.mainFeed.filter((e) => e.platform === ev.platform && ((entry.id && String(e.user?.id || '') === entry.id) || String(e.user?.name || '').toLowerCase() === entry.name)).map((e) => e.id));
    this.safely('voix', () => this.tts?.forgetUser?.(entry.display));
    this.push('moderation', this.moderationState());
    return entry;
  }

  // action : hide (masquer le message ici), delete (le supprimer aussi sur la plateforme),
  // timeout (exclure pour seconds), ban (bannir). Régie agit toujours chez toi ; la plateforme
  // suit quand elle le permet (native : ok, unsupported ou error, avec la raison).
  async moderate({ action, id, seconds = 600, reason = '', by = '' }) {
    const ev = this.mainFeed.find((e) => e.id === id) || this.feed.find((e) => e.id === id);
    if (!ev) throw new Error('Message introuvable : il est trop ancien.');
    if (ev.user?.owner) throw new Error('C\'est ta propre chaîne.');
    const c = this.connectors.get(ev.accountId);
    const caps = c?.modCaps?.() || {};
    const out = { action, platform: ev.platform, native: 'none', error: '' };
    const native = async (act, args) => {
      if (!caps[act]) { out.native = 'unsupported'; out.error = c?.modReason?.() || ''; return; }
      try { await c.moderate(act, args); out.native = 'ok'; } catch (e) { out.native = 'error'; out.error = e.message; }
    };
    const who = { userId: ev.user?.id, name: ev.user?.name, display: ev.user?.display, msgId: ev.msgId, seconds, reason };
    if (action === 'hide') this.hideEvents([id]);
    else if (action === 'delete') { this.hideEvents([id]); if (ev.msgId) await native('delete', who); else { out.native = 'unsupported'; out.error = c?.modReason?.() || ''; } }
    else if (action === 'timeout') { this.block(ev, Math.max(10, Number(seconds) || 600), by); await native('timeout', who); }
    else if (action === 'ban') { this.block(ev, 0, by); await native('ban', who); }
    else if (action === 'warn') Object.assign(out, await this.warn(ev, reason, by));
    else throw new Error('Action inconnue.');
    if (out.native === 'error') this.log(`Modération ${ev.platform} : ${out.error}`);
    return out;
  }

  // Débloque dans Régie, et débannit sur la plateforme si elle le permet.
  async unblock({ platform, id, name }, withPlatform = true, by = '') {
    const list = this.s.moderation.blocked || [];
    const entry = list.find((b) => b.platform === platform && ((id && b.id === id) || (name && b.name === String(name).toLowerCase())));
    if (!entry) return { native: 'none' };
    this.s.moderation.blocked = list.filter((b) => b !== entry);
    this.logMod(entry, 'unban', 0, by);
    this.save();
    this.push('moderation', this.moderationState());
    const c = this.connectors.get(entry.accountId);
    if (!withPlatform || !c?.modCaps?.().unban) return { native: c?.modCaps?.().unban ? 'none' : 'unsupported' };
    try { await c.moderate('unban', { userId: entry.id, name: entry.name, display: entry.display }); return { native: 'ok' }; } catch (e) { return { native: 'error', error: e.message }; }
  }

  // Historique des sanctions, pour la fiche spectateur.
  logMod(entry, action, seconds = 0, by = '') {
    const m = this.s.moderation;
    if (!Array.isArray(m.history)) m.history = [];
    m.history.push({ platform: entry.platform, id: entry.id, name: entry.name, display: entry.display, action, seconds, by: String(by || ''), at: Date.now() });
    if (m.history.length > 500) m.history.splice(0, m.history.length - 500);
  }

  // Le dernier message (ou événement) de cette personne encore en mémoire.
  lastOf(platform, id, name) {
    const lname = String(name || '').replace(/^@/, '').toLowerCase();
    const same = (u = {}) => (id && String(u.id || '') === String(id)) || (lname && (String(u.name || '').toLowerCase() === lname || String(u.display || '').toLowerCase() === lname));
    const pick = (list, chat) => { for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].platform === platform && (!chat || list[i].type === 'chat') && same(list[i].user)) return list[i]; return null; };
    // Le dernier message d'abord : il porte les badges (modo, abonné…), pas toujours les événements.
    return { ev: pick(this.mainFeed, true) || pick(this.mainFeed) || pick(this.feed), same };
  }

  // ---------- Fiche spectateur ----------
  viewerCard({ platform, id = '', name = '' }) {
    platform = String(platform || '');
    const { ev, same } = this.lastOf(platform, id, name);
    const u = ev?.user || {};
    const uid = String(u.id || id || '');
    const lname = String(u.name || name || '').replace(/^@/, '').toLowerCase();
    const found = this.viewers.find(platform, uid, lname, u.display);
    const life = found.life || {};
    const ses = found.session;
    const pts = Number(life.points ?? ses?.points ?? 0);
    const m = this.s.moderation || {};
    const mine = (b) => b.platform === platform && ((uid && b.id === uid) || (lname && b.name === lname));
    const blocked = this.blockedEntry(platform, { id: uid, name: lname });
    const pick = (r, keys) => (r ? Object.fromEntries(keys.map((k) => [k, Math.floor(r[k] || 0)])) : null);
    const KEYS = ['messages', 'coins', 'gifts', 'likes', 'follows', 'shares', 'subs'];
    return {
      platform, id: uid, name: lname, display: u.display || life.name || ses?.name || name, avatar: u.avatar || life.avatar || ses?.avatar || '', color: ev?.color || '',
      roles: { owner: Boolean(u.owner), mod: Boolean(u.mod), vip: Boolean(u.vip), sub: Boolean(u.sub) },
      life: pick(found.life, KEYS), session: pick(ses, KEYS), points: Math.floor(pts), level: Math.floor(Math.sqrt(Math.max(0, pts) / 50)) + 1,
      first: life.first || ses?.first || 0, days: found.days, lastDay: found.lastDay,
      recent: this.mainFeed.filter((e) => e.type === 'chat' && e.platform === platform && same(e.user)).slice(-8).map((e) => ({ id: e.id, ts: e.ts, text: String(e.text || '').slice(0, 300) })),
      lastEventId: ev?.type === 'chat' ? ev.id : (this.mainFeed.slice().reverse().find((e) => e.type === 'chat' && e.platform === platform && same(e.user))?.id || ''),
      blocked: blocked ? { until: blocked.until, at: blocked.at } : null,
      warns: (() => { const w = this.warnsOf(platform, { id: uid, name: lname }) || this.warnsOf(platform, { name: lname }); return w ? { n: w.n, at: w.at, max: Math.max(1, Math.min(10, Math.round(Number(m.commands?.warnLimit) || 3))) } : null; })(),
      history: (m.history || []).filter(mine).slice(-6).reverse(),
      note: (m.notes || {})[`${platform}:${uid || lname}`] || (m.notes || {})[`${platform}:${lname}`] || '',
    };
  }

  setNote({ platform, id = '', name = '', note = '' }) {
    const m = this.s.moderation;
    if (!m.notes || typeof m.notes !== 'object') m.notes = {};
    const key = `${String(platform || '')}:${String(id || '') || String(name || '').toLowerCase()}`;
    const text = String(note || '').trim().slice(0, 300);
    if (text) m.notes[key] = text; else delete m.notes[key];
    const keys = Object.keys(m.notes);
    if (keys.length > 2000) for (const k of keys.slice(0, keys.length - 2000)) delete m.notes[k];
    this.save();
    return { note: text };
  }

  // ---------- Message à l'écran ----------
  spotSettings() { return this.s.overlays.find((o) => o.type === 'highlight' && o.enabled !== false)?.settings || null; }

  spotView() {
    const sp = this.spot;
    if (!sp) return null;
    const st = this.spotSettings() || {};
    const until = st.mode === 'fixe' ? 0 : sp.at + Math.max(3, Number(st.stay) || 12) * 1000;
    if (until && until <= Date.now()) { this.spot = null; return null; }
    return { ...sp, until };
  }

  spotlight({ id = '', clear = false } = {}) {
    if (clear) {
      this.spot = null;
      this.server.broadcast({ t: 'spotlight', item: null }, 'highlight');
      return { spot: null };
    }
    const ev = this.mainFeed.find((e) => e.id === id) || this.feed.find((e) => e.id === id);
    if (!ev) throw new Error('Message introuvable : il est trop ancien.');
    const u = ev.user || {};
    this.spot = {
      id: ev.id, at: Date.now(), platform: ev.platform, text: String(ev.text || ''), emotes: ev.emotes || [], translation: ev.translation || null, color: ev.color || '',
      user: { display: u.display || u.name || '', name: u.name || '', avatar: u.avatar || '', owner: Boolean(u.owner), mod: Boolean(u.mod), vip: Boolean(u.vip), sub: Boolean(u.sub) },
    };
    this.server.broadcast({ t: 'spotlight', item: this.spot }, 'highlight');
    const has = this.s.overlays.some((o) => o.type === 'highlight' && o.enabled !== false);
    const open = this.server.hasClient?.('highlight');
    const warn = !has ? 'Ajoute l\'overlay « Message à l\'écran » (Overlays) et mets son lien dans OBS.'
      : open === false ? 'L\'overlay « Message à l\'écran » n\'est ouvert nulle part : mets son lien dans OBS.' : '';
    return { spot: this.spotView(), warn };
  }

  // ---------- Réglages du chat (mode lent, followers, abonnés, émotes) ----------
  async chatSettings() {
    const out = [];
    for (const ch of this.channels()) {
      const c = this.connectors.get(ch.id);
      const caps = c?.chatCaps?.();
      if (!ch.enabled || !caps) continue;
      let state = null;
      let error = '';
      if (caps.state) { try { state = await c.chatState(); } catch (e) { error = e.message; } } else state = { ...(c.chatModes || {}) };
      out.push({ accountId: ch.id, platform: ch.platform, label: ch.label, caps, state, error });
    }
    return out;
  }

  async setChatSettings({ accountId, patch = {}, clear = false }) {
    const c = this.connectors.get(String(accountId || ''));
    const caps = c?.chatCaps?.();
    if (!caps) throw new Error('Cette chaîne ne permet pas de régler le chat depuis Régie.');
    if (clear) {
      if (!caps.clear) throw new Error('Cette chaîne ne permet pas de vider le chat depuis Régie.');
      await c.clearChat();
      return { cleared: true };
    }
    const p = {};
    if ('slow' in patch && caps.slow) p.slow = Math.max(0, Math.min(120, Math.round(Number(patch.slow) || 0)));
    if ('followers' in patch && caps.followers) p.followers = Number(patch.followers) < 0 ? -1 : Math.max(0, Math.min(129600, Math.round(Number(patch.followers) || 0)));
    for (const k of ['subs', 'emotes', 'unique']) if (k in patch && caps[k]) p[k] = Boolean(patch[k]);
    if (!Object.keys(p).length) throw new Error('Rien à changer.');
    return { state: await c.setChat(p) };
  }

  // ---------- Repères dans le dock : premier message, habitué, gros soutien ----------
  tagChat(ev) {
    const cfg = this.s.chatTags || {};
    if (cfg.enabled === false || ev.user?.owner || ev.test) return;
    const key = Viewers.key(ev);
    const life = this.viewers.file.data.list[key];
    const ses = this.viewers.session.viewers[key];
    if (!life) return;
    // Par défaut, seulement sur son premier message du live : c'est le moment d'accueillir.
    if (!cfg.always && (ses?.messages || 0) > 1) return;
    const tags = [];
    if (cfg.newcomer !== false && life.messages === 1) tags.push('new');
    if (cfg.fan !== false && (life.coins || 0) >= Math.max(1, Number(cfg.fanCoins) || 1000)) tags.push('fan');
    if (cfg.regular !== false && !tags.includes('new')) {
      const days = Object.values(this.viewers.file.data.days).filter((d) => d[key]).length;
      if (days >= Math.max(2, Number(cfg.regularDays) || 5)) tags.push('regular');
    }
    if (tags.length) ev.tags = tags;
  }

  // ---------- Avertissements ----------
  // Chaque avertissement est annoncé dans le chat ; au seuil, la sanction tombe toute seule.
  // Le compteur repart de zéro 24 h après le dernier avertissement.
  warnKey(platform, u = {}) { return `${platform}:${u.id || String(u.name || u.display || '').toLowerCase()}`; }

  warnsOf(platform, u = {}) {
    const w = (this.s.moderation.warns || {})[this.warnKey(platform, u)];
    return w && Date.now() - w.at < 86400000 ? w : null;
  }

  async warn(target, reason = '', by = '') {
    const m = this.s.moderation;
    if (!m.warns || typeof m.warns !== 'object') m.warns = {};
    const mc = m.commands || {};
    const u = target.user || {};
    const max = Math.max(1, Math.min(10, Math.round(Number(mc.warnLimit) || 3)));
    const key = this.warnKey(target.platform, u);
    const w = this.warnsOf(target.platform, u) || { n: 0 };
    w.n += 1; w.at = Date.now(); w.display = u.display || u.name || '';
    m.warns[key] = w;
    this.logMod({ platform: target.platform, id: String(u.id || ''), name: String(u.name || u.display || '').toLowerCase(), display: w.display }, 'warn', 0, by);
    // La raison est écrite par le modo : elle part telle quelle, seule la phrase du bot suit la langue de l'appli.
    const why = String(reason || '').trim().slice(0, 120);
    const en = this.s.settings.uiLang === 'en';
    const base = en ? `@${w.display} warning ${w.n}/${max}` : `@${w.display} avertissement ${w.n}/${max}`;
    this.reply(target, why ? `${base}${en ? ':' : ' :'} ${why}.` : `${base}.`, 'origin', true);
    const out = { warns: w.n, max, escalated: '' };
    if (w.n >= max) {
      delete m.warns[key];
      out.escalated = mc.warnAction === 'ban' ? 'ban' : 'timeout';
      const seconds = Math.max(1, Math.min(10080, Number(mc.warnMinutes) || 10)) * 60;
      const r = await this.moderate({ action: out.escalated, id: target.id, seconds, by: by || 'avertissements' });
      out.native = r.native; out.error = r.error; out.seconds = seconds;
      const label = PLATFORM_LABEL[target.platform] || (target.platform === 'kick' ? 'Kick' : target.platform);
      const where = r.native === 'ok' ? label : `${label}, dans Régie`;
      this.reply(target, out.escalated === 'ban' ? `${w.display} est banni (${where}).` : `${w.display} est exclu ${humanDuration(seconds)} (${where}).`);
    } else out.native = 'none';
    this.save();
    this.push('moderation', this.moderationState());
    return out;
  }

  resetWarns({ platform, id = '', name = '' }) {
    const m = this.s.moderation;
    if (m.warns) { delete m.warns[this.warnKey(platform, { id, name })]; if (name) delete m.warns[this.warnKey(platform, { name })]; }
    this.save();
    return { warns: 0 };
  }

  // ---------- Actions de modération (commandes, automatisations, télécommande, touches) ----------
  async chatModeAction(a = {}) {
    const mode = ['slow', 'followers', 'subs', 'emotes', 'unique'].includes(a.mode) ? a.mode : 'slow';
    for (const [id, c] of this.connectors) {
      const caps = c.chatCaps?.();
      if (!caps?.[mode]) continue;
      let on = a.state !== 'off';
      if (!a.state || a.state === 'toggle') {
        const st = caps.state ? await c.chatState().catch(() => ({})) : (c.chatModes || {});
        const cur = mode === 'slow' ? (Number(st.slow) || 0) > 0 : mode === 'followers' ? Number(st.followers ?? -1) >= 0 : Boolean(st[mode]);
        on = !cur;
      }
      const patch = mode === 'slow' ? { slow: on ? Math.max(3, Math.min(120, Number(a.value) || 10)) : 0 }
        : mode === 'followers' ? { followers: on ? Math.max(0, Number(a.value) || 0) : -1 } : { [mode]: on };
      await this.setChatSettings({ accountId: id, patch }).catch((e) => this.log(`Réglage du chat : ${e.message}`));
    }
  }

  async clearAllChats() {
    for (const [id, c] of this.connectors) if (c.chatCaps?.()?.clear) await this.setChatSettings({ accountId: id, clear: true }).catch((e) => this.log(`Vider le chat : ${e.message}`));
  }

  // Le message qui a lancé l'action (sans la commande), sinon le dernier message du chat.
  spotlightFrom(ev) {
    const own = ev?.type === 'chat' && ev.id && this.mainFeed.find((e) => e.id === ev.id);
    const src = own || this.mainFeed.slice().reverse().find((e) => e.type === 'chat' && !e.user?.owner);
    if (!src) return null;
    const r = this.spotlight({ id: src.id });
    if (own && /^!\S+\s/.test(own.text || '') && this.spot) {
      this.spot.text = own.text.replace(/^!\S+\s+/, '');
      this.spot.emotes = [];
      this.server.broadcast({ t: 'spotlight', item: this.spot }, 'highlight');
    }
    return r;
  }

  // ---------- Commandes de modo dans le chat ----------
  // !exclure pseudo [10m|1h|30s], !ban pseudo, !debannir pseudo. Réservé aux modos et à la chaîne.
  // Le pseudo est cherché dans le chat récent de toutes les plateformes : un modo Twitch peut
  // exclure un troll TikTok (masqué dans Régie, TikTok n'ayant pas d'API).
  modCommand(ev, cmd, rest) {
    const mc = this.s.moderation?.commands || {};
    if (mc.enabled === false) return false;
    const words = { timeout: mc.timeout || '!exclure', ban: mc.ban || '!ban', unban: mc.unban || '!debannir', warn: mc.warn || '!avertir' };
    const action = Object.keys(words).find((a) => String(words[a]).trim().toLowerCase() === cmd);
    if (!action || userRank(ev.user) < RANK.mod) return false;
    const target = String(rest[0] || '').replace(/^@/, '').trim();
    const by = ev.user?.display || ev.user?.name || '';
    const say = (text) => { if (mc.confirm !== false) this.reply(ev, text); };
    if (!target) { say(`Écris le pseudo : ${words[action]} pseudo`); return true; }
    const arg = action === 'warn' ? rest.slice(1).join(' ') : rest[1];
    this.runModCommand(ev, action, target, arg, by, say).catch((e) => this.log(`Commande de modo : ${e.message}`));
    return true;
  }

  async runModCommand(ev, action, target, durArg, by, say) {
    const mc = this.s.moderation?.commands || {};
    const lname = target.toLowerCase();
    const label = (p) => PLATFORM_LABEL[p] || (p === 'kick' ? 'Kick' : p);
    if (action === 'unban') {
      const hits = (this.s.moderation.blocked || []).filter((b) => b.name === lname || String(b.display || '').toLowerCase() === lname);
      if (hits.length) {
        for (const b of hits) await this.unblock(b, true, by);
        say(`${hits[0].display || target} est débloqué (${[...new Set(hits.map((b) => label(b.platform)))].join(', ')}).`);
        return;
      }
      const c = this.connectors.get(ev.accountId);
      if (c?.modCaps?.().unban) {
        try { await c.moderate('unban', { name: lname, display: target }); say(`${target} est débanni sur ${label(ev.platform)}.`); } catch (e) { say(`${target} : ${e.message}`); }
        return;
      }
      say(`${target} n'est pas bloqué.`);
      return;
    }
    // La cible : son dernier message, sur la plateforme du modo d'abord, puis ailleurs.
    const same = (e) => e.type === 'chat' && (String(e.user?.name || '').toLowerCase() === lname || String(e.user?.display || '').toLowerCase() === lname);
    const pool = this.mainFeed.slice().reverse();
    const hit = pool.find((e) => same(e) && e.platform === ev.platform) || pool.find(same);
    if (!hit) { say(`${target} introuvable dans le chat récent.`); return; }
    if (hit.user?.owner || hit.user?.mod) { say('On ne peut pas exclure un modo ni la chaîne.'); return; }
    // L'avertissement s'annonce lui-même dans le chat (et la sanction au seuil).
    if (action === 'warn') { await this.moderate({ action: 'warn', id: hit.id, reason: durArg || '', by }); return; }
    let seconds = 0;
    if (action === 'timeout') {
      const m = /^(\d+)\s*(s|sec|m|min|h|j|d)?$/i.exec(String(durArg || '').trim());
      const n = m ? Number(m[1]) : Math.max(1, Number(mc.minutes) || 10);
      const unit = m ? (m[2] || 'm').toLowerCase() : 'm';
      seconds = n * ({ s: 1, sec: 1, m: 60, min: 60, h: 3600, j: 86400, d: 86400 }[unit] || 60);
      seconds = Math.max(10, Math.min(1209600, seconds));
    }
    const r = await this.moderate({ action, id: hit.id, seconds, by });
    const who = hit.user?.display || target;
    const where = r.native === 'ok' ? label(hit.platform) : `${label(hit.platform)}, dans Régie`;
    if (action === 'timeout') say(`${who} est exclu ${humanDuration(seconds)} (${where}).`);
    else say(`${who} est banni (${where}).`);
  }

  // Une erreur dans un module (statistiques, points, bienvenue…) ne doit jamais faire perdre le message.
  safely(what, fn) {
    try { return fn(); } catch (e) {
      this.faults = this.faults || {};
      this.faults[what] = (this.faults[what] || 0) + 1;
      if (this.faults[what] <= 3) this.log(`Erreur ${what} : ${e?.message || e}`);
      return undefined;
    }
  }

  handle(ev) {
    if (ev.gift) this.safely('image du cadeau', () => this.giftImage(ev.gift));
    if (!ev.test) this.safely('statistiques', () => this.stats.record(ev));
    const result = this.safely('spectateurs', () => this.viewers.record(ev, this.s.rewards)) || null;
    if (ev.type === 'chat') this.safely('repères', () => this.tagChat(ev));
    this.safely('derniers événements', () => this.trackLast(ev));
    if (ev.type === 'join' || ev.type === 'chat') this.safely('bienvenue', () => this.welcome(ev));
    (this.recentTypes[ev.type] = this.recentTypes[ev.type] || []).push(Date.now());
    if (this.recentTypes[ev.type].length > 200) this.recentTypes[ev.type].shift();
    this.feed.push(ev);
    if (this.feed.length > 500) this.feed.shift();
    if (ev.type !== 'like' && ev.type !== 'join') { this.mainFeed.push(ev); if (this.mainFeed.length > 400) this.mainFeed.shift(); }
    if (ev.type === 'chat' && ev.accountId && !ev.test) this.chatCounts[ev.accountId] = (this.chatCounts[ev.accountId] || 0) + 1;
    this.push('event', ev);
    if (ev.type === 'chat' && this.s.chatTranslate?.enabled) this.translateChat(ev).catch((e) => this.safely('traduction', () => { throw e; }));
    this.server.broadcast({ t: 'ev', ev }, ['chat', 'ticker', 'giftfeed', 'webcam', 'dock', 'coinjar', 'emojify', 'firework', 'avatars', 'giftcannon', 'likefountain', 'coinmenu']);
    if (ev.type !== 'chat') {
      this.safely('alertes', () => this.queueAlert(ev));
      this.safely('subathon', () => this.applySubathon(ev));
    }
    if (this.modOn('goals')) this.safely('objectifs', () => this.applyGoals(ev));
    if (this.modOn('battles')) this.safely('battles', () => this.applyBattle(ev));
    if (this.modOn('chatgames')) this.safely('jeux du chat', () => this.games.onEvent(ev, result));
    if (this.modOn('interactive')) this.safely('roue et course', () => this.fun.onEvent(ev));
    if (this.s.plinko?.enabled) this.safely('plinko', () => this.plinko.onEvent(ev));
    this.safely('tableau du live', () => this.pushLive());
    this.safely('automatisations', () => this.runTriggers(ev));
    if (this.modOn('tts')) this.safely('voix', () => this.tts.fromEvent(ev));
    if (ev.type === 'chat') this.safely('commandes', () => this.handleChat(ev));
  }

  // Traduction du chat : le message part tout de suite, sa traduction suit dès qu'elle arrive.
  async translateChat(ev) {
    if (!String(ev.text || '').trim()) return;
    const c = this.s.chatTranslate;
    const target = c.target === 'auto' || !c.target ? (this.s.settings.uiLang === 'en' ? 'en' : 'fr') : c.target;
    const res = await this.translator.translate(ev.text, target, c.engine === 'deepl' ? 'deepl' : 'google');
    if (!res) return;
    ev.translation = { text: res.text, from: res.from };
    const patch = { id: ev.id, translation: ev.translation, mode: c.mode || 'below', showLang: c.showLang !== false };
    this.server.broadcast({ t: 'evx', ...patch }, ['chat', 'dock']);
    this.push('eventPatch', patch);
    if (c.tts) this.tts.say({ text: res.text, user: ev.user, ev, force: true });
  }

  // Simulateur de live : une minute d'événements réalistes (chat, likes, cadeaux, suivis, partages)
  // pour essayer la roue, la course, les avatars et les alertes sans être en direct.
  simulateLive(on = true, seconds = 60) {
    clearInterval(this.simTimer);
    this.simTimer = null;
    if (!on) { this.push('simulating', false); return false; }
    const end = Date.now() + Math.min(600, Math.max(10, seconds)) * 1000;
    const crowd = ['Lena', 'Marius', 'Kenza', 'Yanis', 'Inès', 'Théo', 'Sofia', 'Nolan', 'Jade', 'Hugo', 'Lina', 'Adam'];
    const plats = ['tiktok', 'tiktok', 'tiktok', 'twitch', 'youtube', 'kick'];
    const lines = ['Salut tout le monde', 'Trop fort', 'GG', 'On y croit', '!saute', 'Quelle game', 'Allez !', '❤️❤️', '!roue', 'Bonne soirée'];
    const pick = (a) => a[crypto.randomInt(a.length)];
    this.simTimer = setInterval(() => {
      if (Date.now() > end) { clearInterval(this.simTimer); this.simTimer = null; this.push('simulating', false); return; }
      const r = crypto.randomInt(100);
      const user = pick(crowd);
      const platform = pick(plats);
      if (r < 40) this.simulate('chat', platform, { user, text: pick(lines) });
      else if (r < 75) this.simulate('like', 'tiktok', { user, fields: { amount: 5 + crypto.randomInt(60) } });
      else if (r < 87) this.simulate('gift', 'tiktok', { user });
      else if (r < 95) this.simulate('follow', platform, { user });
      else this.simulate('share', 'tiktok', { user });
    }, 700);
    this.push('simulating', true);
    return true;
  }

  simulate(type, platform = 'twitch', extra = {}) {
    const names = ['Lena', 'Marius', 'Kenza', 'Yanis', 'Inès', 'Théo', 'Sofia', 'Nolan'];
    const name = extra.user || names[crypto.randomInt(names.length)];
    const pick = (a) => a[crypto.randomInt(a.length)];
    const user = { id: `demo-${name}`, name, display: name, avatar: '', sub: false, mod: false, vip: false, owner: false, ...(extra.flags || {}) };
    const base = { id: uid('e'), ts: Date.now(), platform, accountId: 'demo', channel: `${PLATFORM_LABEL[platform]} test`, user, test: true };
    // Avec le catalogue chargé, les essais envoient de vrais cadeaux TikTok (nom, prix et image).
    const real = this.giftSample(24);
    const gift = real.length ? pick(real) : pick([{ id: 'demo1', name: 'Rose', cost: 1 }, { id: 'demo2', name: 'Fusée', cost: 500 }, { id: 'demo3', name: 'Lion', cost: 29999 }]);
    const samples = {
      chat: { text: extra.text || pick(['Salut tout le monde', 'Quelle game', '!son', 'gg', 'Bonne soirée !']) },
      follow: {}, sub: { months: 1, tier: '1000' }, resub: { months: 14, tier: '1000', text: 'Déjà 14 mois' }, giftsub: { amount: 5 },
      bits: { amount: 500, text: 'Bien joué' }, raid: { amount: 42 }, redeem: { reward: 'Hydrate-toi', amount: 500 }, hypetrain: { amount: 1 },
      superchat: { value: 10, currency: 'EUR', money: '10,00 €', text: 'Merci pour le live' }, supersticker: { value: 5, currency: 'EUR', money: '5,00 €' },
      member: { tier: 'Membre' }, milestone: { months: 6 },
      gift: { gift: { image: '', ...gift, count: 3 }, amount: 3, value: gift.cost * 3 },
      like: { amount: 50, total: (this.demoLikes = (this.demoLikes || 0) + 500) }, share: {}, join: {}, superfan: {},
      giftstreak: {},
    };
    if (type === 'giftstreak') {
      const g = { id: 'demo1', name: 'Rose', cost: 1, image: '' };
      const ev = { type, user, gift: g, amount: extra.amount || 5, platform, accountId: 'demo' };
      this.server.broadcast({ t: 'giftstreak', ev }, ['alerts', 'giftfeed']);
      this.viewers.streak(user.display, '', platform, g.name, '', ev.amount, g.cost * ev.amount, true);
      this.pushLive();
      return;
    }
    this.handle({ ...base, ...(samples[type] || {}), type, ...(extra.fields || {}) });
  }

  // ---------- Alertes ----------
  ruleFor(ev) {
    const rules = this.s.alerts.rules.filter((r) => r.enabled && r.type === ev.type && (r.platforms?.includes(ev.platform) ?? true));
    const custom = this.allowed('alertRulesCustom');
    const amount = ev.value || ev.amount || 0;
    const fits = rules.filter((r) => (r.base || custom) && amount >= (r.minAmount || 0) && (!r.giftId || r.giftId === ev.gift?.id) && this.comboHit(ev.type, r));
    fits.sort((a, b) => (b.comboCount || 0) - (a.comboCount || 0) || (b.giftId ? 1 : 0) - (a.giftId ? 1 : 0) || (b.minAmount || 0) - (a.minAmount || 0));
    return fits[0];
  }

  // Combo : l'alerte part seulement si l'événement arrive N fois dans la fenêtre.
  comboHit(type, r) {
    if (!(r.comboCount > 1)) return true;
    if (!this.allowed('alertVariants')) return false;
    const since = Date.now() - (r.comboSeconds || 30) * 1000;
    return (this.recentTypes[type] || []).filter((t) => t >= since).length >= r.comboCount;
  }

  // Alerte aléatoire : chaque variante a un poids, les plus rares sortent moins souvent.
  pickVariant(rule) {
    const list = this.allowed('alertVariants') ? (rule.variants || []) : [];
    if (!list.length) return rule;
    const all = [{ weight: rule.weight ?? 50 }, ...list];
    let r = crypto.randomInt(Math.max(1, all.reduce((n, v) => n + (v.weight || 1), 0)));
    for (const v of all) { r -= v.weight || 1; if (r < 0) return { ...rule, ...Object.fromEntries(Object.entries(v).filter(([, x]) => x !== '' && x !== undefined)) }; }
    return rule;
  }

  queueAlert(ev) {
    const found = this.ruleFor(ev);
    if (!found || this.s.alerts.paused) return;
    if (ev.type === 'like') {
      const every = found.every || 1000;
      const mark = Math.floor((ev.total || 0) / every);
      if (mark <= (this.likeMarks[ev.accountId] || 0)) return;
      this.likeMarks[ev.accountId] = mark;
    } else if (found.every > 1 && ((this.viewers.session.counts[ev.type] || 0) % found.every) !== 0) return;
    const rule = this.pickVariant(found);
    const vars = this.vars(ev);
    const alert = {
      id: uid('a'), ruleId: rule.id, type: ev.type, platform: ev.platform, channel: ev.channel, title: renderTemplate(rule.message, vars), text: ev.text || '',
      user: ev.user?.display || '', avatar: ev.user?.avatar || '', image: rule.image || '', sound: rule.sound, volume: rule.volume ?? 80, duration: rule.duration || 6, theme: rule.theme || '', position: rule.position || '',
      gift: ev.gift ? { name: ev.gift.name, image: ev.gift.image || '' } : null, amount: ev.amount || 0, value: ev.value || 0, months: ev.months || 0, money: ev.money || '',
    };
    if (rule.tts) this.tts.say({ text: alert.title, user: ev.user, force: true });
    this.dispatchAlert(alert);
  }

  get alertQueue() { return this.lane('').queue; }

  lane(key) {
    if (!this.lanes.has(key)) this.lanes.set(key, { queue: [], busy: false, timer: null });
    return this.lanes.get(key);
  }

  alertOverlays() { return this.s.overlays.filter((o) => o.type === 'alerts' && o.enabled !== false); }

  // Chaque overlay d'alertes ne reçoit que les alertes de ses filtres (événements, plateformes).
  dispatchAlert(alert) {
    const list = this.alertOverlays();
    const filtered = list.filter((o) => hasFilter(o.settings));
    const add = (key) => { const q = this.lane(key).queue; q.push(alert); if (q.length > 60) q.shift(); };
    if (!list.length || filtered.length < list.length) add('');
    for (const o of filtered) if (passesFilter(o.settings, alert.platform, alert.type)) add(o.id);
    this.push('alertQueue', this.queuedAlerts());
    this.pumpAlerts();
  }

  queuedAlerts() { let n = 0; for (const l of this.lanes.values()) n = Math.max(n, l.queue.length); return n; }

  pumpAlerts() { for (const key of [...this.lanes.keys()]) this.pumpLane(key); }

  pumpLane(key) {
    const lane = this.lane(key);
    if (lane.busy || this.s.alerts.paused) return;
    const next = lane.queue.shift();
    if (!next) return;
    lane.busy = next;
    const filteredIds = new Set(this.alertOverlays().filter((o) => hasFilter(o.settings)).map((o) => o.id));
    this.server.broadcast({ t: 'alert', alert: next }, 'alerts', key ? (c) => c.overlayId === key : (c) => !filteredIds.has(c.overlayId));
    this.push('alertQueue', this.queuedAlerts());
    lane.timer = setTimeout(() => {
      lane.busy = false;
      setTimeout(() => this.pumpLane(key), (this.s.alerts.gap ?? 1) * 1000);
    }, next.duration * 1000);
  }

  skipAlert() {
    for (const lane of this.lanes.values()) { clearTimeout(lane.timer); lane.busy = false; }
    this.server.broadcast({ t: 'alertSkip' }, 'alerts');
    this.pumpAlerts();
  }

  clearAlerts() { for (const lane of this.lanes.values()) lane.queue.length = 0; this.push('alertQueue', 0); }

  vars(ev) {
    return {
      user: ev.user?.display || 'Quelqu\'un', amount: (ev.amount ?? '').toLocaleString?.('fr-FR') ?? ev.amount, months: ev.months, money: ev.money, reward: ev.reward,
      gift: ev.gift?.name, total: (ev.total ?? '').toLocaleString?.('fr-FR'), channel: ev.channel, platform: PLATFORM_LABEL[ev.platform], text: ev.text || '', tier: ev.tier,
    };
  }

  // ---------- Goals ----------
  goalDelta(goal, ev) {
    if (goal.platforms?.length && !goal.platforms.includes(ev.platform)) return 0;
    switch (goal.metric) {
      case 'follow': return ev.type === 'follow' ? 1 : 0;
      case 'sub':
        if (['sub', 'resub', 'member'].includes(ev.type)) return 1;
        return ev.type === 'giftsub' ? ev.amount || 1 : 0;
      case 'likes': return ev.type === 'like' ? ev.amount || 0 : 0;
      case 'coins': return ev.type === 'gift' ? ev.value || 0 : 0;
      case 'gifts': return ev.type === 'gift' ? ev.amount || 1 : 0;
      case 'bits': return ev.type === 'bits' ? ev.amount || 0 : 0;
      case 'onegift': return ev.type === 'gift' && ev.gift?.id === goal.giftId ? ev.amount || 1 : 0;
      case 'money': return ['superchat', 'supersticker'].includes(ev.type) ? ev.value || 0 : 0;
      case 'chat': return ev.type === 'chat' ? 1 : 0;
      case 'shares': return ev.type === 'share' ? 1 : 0;
      default: return 0;
    }
  }

  activeGoals() {
    const limit = this.features().goals;
    return limit === -1 ? this.s.goals : this.s.goals.slice(0, limit);
  }

  applyGoals(ev) {
    let changed = false;
    for (const g of this.activeGoals()) {
      const d = this.goalDelta(g, ev);
      if (d) { this.bumpGoal(g, d); changed = true; }
    }
    if (changed) this.pushGoals();
  }

  bumpGoal(g, delta, absolute) {
    g.current = absolute !== undefined ? absolute : Math.max(0, (g.current || 0) + delta);
    if (g.current >= g.target && !g.reached) {
      g.reached = true;
      this.s.goalHistory.unshift({ title: g.title, target: g.target, at: Date.now() });
      this.s.goalHistory = this.s.goalHistory.slice(0, 100);
      const sys = { type: 'goalReached', platform: 'twitch', accountId: 'system', channel: 'Régie', user: { display: g.title } };
      this.runActions(g.actions || [], sys, { ...this.commandVars(sys, '', null), reward: g.title });
      this.fireType('goalReached', sys);
      this.handle({ id: uid('e'), ts: Date.now(), platform: 'twitch', accountId: 'system', channel: 'Régie', user: { display: g.title }, type: 'goal', reward: g.title, test: true });
      if (g.autoStep > 0) { g.target += g.autoStep; g.reached = false; }
    }
    if (g.current < g.target) g.reached = false;
  }

  pushGoals() {
    this.save();
    this.push('goals', this.s.goals);
    this.server.broadcast({ t: 'goals', goals: this.s.goals }, 'goal');
  }

  onViewers() {
    const total = this.totalViewers();
    let changed = false;
    for (const g of this.activeGoals()) {
      if (g.metric === 'viewers' && g.current !== total) { this.bumpGoal(g, 0, total); changed = true; }
    }
    if (changed) this.pushGoals();
    this.pushViewers();
  }

  pushViewers() {
    const perPlatform = {};
    for (const a of this.s.accounts) perPlatform[a.platform] = (perPlatform[a.platform] || 0) + (this.liveCounts[a.id] || 0);
    this.server.broadcast({ t: 'viewers', total: this.totalViewers(), perPlatform }, 'viewers');
    this.pushChannels();
  }

  // ---------- Battles ----------
  battleMode() {
    const b = this.s.battle;
    return !this.allowed('battleAllModes') && b.mode !== 'chat' ? 'chat' : b.mode;
  }

  startBattle(cfg = {}) {
    const b = this.s.battle;
    Object.assign(b, cfg);
    if (!this.allowed('battleAllModes')) { b.mode = 'chat'; b.teams = b.teams.slice(0, 2); }
    b.teams.forEach((t) => { t.score = 0; t.top = []; });
    b.status = 'running';
    b.winner = null;
    b.startedAt = Date.now();
    b.endsAt = b.duration > 0 ? Date.now() + b.duration * 1000 : 0;
    this.battleUsers.clear();
    this.supporters.clear();
    clearTimeout(this.battleTimer);
    if (b.endsAt) this.battleTimer = setTimeout(() => this.endBattle(), b.duration * 1000);
    this.pushBattle();
  }

  endBattle() {
    const b = this.s.battle;
    if (b.status !== 'running') return;
    clearTimeout(this.battleTimer);
    b.status = 'ended';
    const sorted = [...b.teams].sort((x, y) => y.score - x.score);
    b.winner = sorted[0].score === sorted[1]?.score ? 'tie' : sorted[0].id;
    this.pushBattle();
  }

  resetBattle() {
    const b = this.s.battle;
    clearTimeout(this.battleTimer);
    b.status = 'idle';
    b.winner = null;
    b.endsAt = 0;
    b.teams.forEach((t) => { t.score = 0; t.top = []; });
    this.pushBattle();
  }

  pushBattle() {
    this.save();
    this.push('battle', this.s.battle);
    this.server.broadcast({ t: 'battle', battle: this.s.battle }, 'battle');
  }

  battlePoints(ev) {
    const sc = this.s.battle.scoring;
    switch (ev.type) {
      case 'chat': return sc.chat;
      case 'like': return sc.like * (ev.amount || 0);
      case 'follow': return sc.follow;
      case 'share': return sc.share;
      case 'sub': case 'resub': case 'member': return sc.sub;
      case 'giftsub': return sc.sub * (ev.amount || 1);
      case 'gift': return sc.coin * (ev.value || 0);
      case 'bits': return sc.bit * (ev.amount || 0);
      case 'superchat': case 'supersticker': return sc.money * (ev.value || 0);
      default: return 0;
    }
  }

  applyBattle(ev) {
    const b = this.s.battle;
    if (b.status !== 'running') return;
    const mode = this.battleMode();
    const key = `${ev.platform}:${ev.user?.id || ev.user?.name}`;
    let team = null;
    const typed = (ev.text || '').trim().toLowerCase();
    if (mode === 'chat' || mode === 'teams') {
      if (ev.type === 'chat') {
        const t = b.teams.find((x) => x.keyword && typed.startsWith(x.keyword.toLowerCase()));
        if (t) { this.battleUsers.set(key, t.id); team = t; }
      }
      if (mode === 'teams' && !team) team = b.teams.find((x) => x.id === this.battleUsers.get(key));
    } else if (mode === 'platforms') {
      team = b.teams.find((x) => x.platforms?.includes(ev.platform));
    } else if (mode === 'gifts' && ev.type === 'gift') {
      team = b.teams.find((x) => x.giftIds?.includes(ev.gift?.id));
    }
    if (!team) return;
    const pts = mode === 'chat' ? b.scoring.chat : this.battlePoints(ev);
    if (!pts) return;
    team.score += pts;
    const sup = this.supporters.get(team.id) || new Map();
    const name = ev.user?.display || 'Anonyme';
    sup.set(name, (sup.get(name) || 0) + pts);
    this.supporters.set(team.id, sup);
    team.top = [...sup.entries()].sort((x, y) => y[1] - x[1]).slice(0, 3).map(([n, p]) => ({ name: n, points: p }));
    this.pushBattle();
  }

  // Battles natives TikTok : on affiche les scores envoyés par TikTok.
  onNativeBattle(account, raw) {
    const b = this.s.battle;
    if (b.mode !== 'tiktok' || !this.allowed('battleAllModes')) return;
    if (raw.phase === 'start') {
      this.startBattle({ duration: 0 });
      (raw.raw.anchors || []).slice(0, b.teams.length).forEach((name, i) => { b.teams[i].name = name; });
      b.nativeHosts = [];
      this.pushBattle();
    } else if (raw.phase === 'score' && b.status === 'running') {
      b.nativeHosts = b.nativeHosts || [];
      for (const s of raw.raw.scores || []) {
        if (!b.nativeHosts.includes(s.hostId)) b.nativeHosts.push(s.hostId);
        const team = b.teams[b.nativeHosts.indexOf(s.hostId)];
        if (team) team.score = s.points;
      }
      this.pushBattle();
    }
  }

  // ---------- Données en direct pour les overlays ----------
  liveVars() {
    const v = this.viewers.session;
    const t = this.spotify.state.track;
    const c = v.counts;
    const goal = this.s.goals[0];
    return {
      viewers: this.totalViewers(), lastFollower: v.last.follow?.name || '', lastSub: (v.last.sub || v.last.resub || v.last.member)?.name || '', lastGifter: v.last.gift?.name || '', lastGift: v.last.gift?.gift || '',
      lastBits: v.last.bits?.name || '', lastSuperchat: v.last.superchat?.name || '', topGifter: v.topGift?.user || '', topGift: v.topGift?.name || '', topGiftValue: v.topGift?.value || 0, topStreakUser: v.topStreak?.user || '', topStreak: v.topStreak?.count || 0,
      coins: v.gifts.coins, gifts: v.gifts.count, likes: c.like || 0, follows: c.follow || 0, subs: (c.sub || 0) + (c.resub || 0) + (c.member || 0), messages: c.chat || 0,
      song: t?.title || '', artist: t?.artist || '', goal: goal?.current || 0, goalTarget: goal?.target || 0, goalName: goal?.title || '', uptime: this.uptime(),
    };
  }

  // Limité à trois envois par seconde, même pendant un raid.
  pushLive() {
    if (this.liveTimer) return;
    this.liveTimer = setTimeout(() => {
      this.liveTimer = null;
      // Overlays dont le décor affiche des valeurs du live ({spectateurs}, barres) : ils les reçoivent aussi.
      const types = new Set(['custom', 'webcam']);
      for (const o of this.s.overlays) if (decorNeedsVars(o.settings)) types.add(o.type);
      this.server.broadcast({ t: 'vars', vars: this.liveVars() }, [...types]);
      this.server.broadcast({ t: 'boards', boards: this.viewers.boards(10) }, 'leaderboard');
      const gifts = this.viewers.giftView();
      this.server.broadcast({ t: 'gifts', gifts }, ['gifttracker', 'topgift', 'topstreak']);
      if (this.s.overlays.some((o) => o.type === 'records')) this.server.broadcast({ t: 'records', live: this.viewers.records('session'), all: this.viewers.records('all') }, 'records');
      this.push('session', gifts);
      this.push('activity', this.activityPoint());
    }, 330);
  }

  activityPoint() { return { ts: Date.now(), vars: this.liveVars() }; }

  // Sons : bibliothèque, ou sons intégrés.
  soundUrl(sound) {
    const builtin = ['chime', 'pop', 'coins', 'fanfare', 'horn', 'tally', 'drumroll', 'ding'].includes(sound);
    const port = this.server.port;
    if (builtin) return `http://127.0.0.1:${port}/assets/sounds/${sound}.wav`;
    return `http://127.0.0.1:${port}/media/${encodeURIComponent(sound)}?k=${this.server.token}`;
  }

  playSound(sound, volume = 80) {
    if (!sound || sound === 'none') return;
    if (this.s.sounds.output === 'overlay' && this.server.hasClient('alerts')) this.server.broadcast({ t: 'sound', sound, volume }, 'alerts');
    else this.audio?.('sound:play', { url: this.soundUrl(sound), volume });
  }

  // ---------- Commandes ----------
  activeCommands() {
    const limit = this.features().commands;
    return limit === -1 ? this.s.commands : this.s.commands.slice(0, limit);
  }

  cooled(key, seconds) {
    if (!seconds) return false;
    const until = this.cool.get(key) || 0;
    if (until > Date.now()) return true;
    this.cool.set(key, Date.now() + seconds * 1000);
    return false;
  }

  // Message du bot sur toutes les chaînes qui peuvent écrire (annonces des paris…).
  announce(text) {
    const first = [...this.connectors.values()].find((c) => c.canSend?.());
    if (!first) { this.push('botReply', { text, platform: '' }); return; }
    const acc = [...this.connectors.entries()].find(([, c]) => c === first)?.[0];
    this.reply({ accountId: acc, platform: '' }, text, 'all');
  }

  async reply(ev, text, where = 'origin', raw = false) {
    if (!text) return;
    // Les phrases du bot suivent la langue de l'appli (les textes écrits par le streamer restent tels quels).
    if (this.s.settings.uiLang === 'en' && !raw) text = toEnglish(text);
    const targets = where === 'all' && this.allowed('replyAllChannels') ? [...this.connectors.values()] : [this.connectors.get(ev.accountId)].filter(Boolean);
    for (const c of targets) {
      if (!c.canSend?.()) continue;
      try { await c.send(text); } catch (e) { this.log(`Réponse impossible : ${e.message}`); }
    }
    if (ev.test) this.push('botReply', { text, platform: ev.platform });
  }

  uptime() {
    const since = Math.min(...Object.values(this.liveSince), Infinity);
    return Number.isFinite(since) ? duration(Date.now() - since) : 'hors ligne';
  }

  // Réponse au hasard (une par ligne), {random:1-100}, {pick:a|b|c}, {counter:Nom}, puis les variables.
  expand(tpl, vars) {
    let t = String(tpl || '');
    const lines = t.split(/\n|\s\|\|\s/).map((l) => l.trim()).filter(Boolean);
    if (lines.length > 1) t = lines[crypto.randomInt(lines.length)];
    t = t.replace(/\{random(?::(\d+)-(\d+))?\}/g, (m, a, b) => { const lo = Number(a ?? 1); const hi = Number(b ?? 100); return lo + crypto.randomInt(Math.max(1, hi - lo + 1)); });
    t = t.replace(/\{pick:([^}]+)\}/g, (m, l) => { const o = l.split('|'); return o[crypto.randomInt(o.length)]; });
    t = t.replace(/\{counter:([^}]+)\}/g, (m, n) => this.s.tools.counters.find((c) => c.name.toLowerCase() === n.toLowerCase())?.value ?? m);
    return renderTemplate(t, vars);
  }

  commandVars(ev, args, cmd) {
    const t = this.spotify.state.track;
    return {
      ...this.vars(ev), args, count: cmd?.uses ?? 0, uptime: this.uptime(), viewers: this.totalViewers(), points: this.viewers.points(ev), level: this.viewers.level(ev), game: gameById(this.s.gaming.active).name, record: this.gameRecord(), pseudo: this.s.gaming.profiles?.[this.s.gaming.active]?.pseudo || '',
      song: t ? `${t.title} de ${t.artist}` : 'aucune musique',
    };
  }

  handleChat(ev) {
    const text = (ev.text || '').trim();
    if (!text) return;
    const [head, ...rest] = text.split(/\s+/);
    const cmd = head.toLowerCase();
    const args = rest.join(' ');

    if (this.modCommand(ev, cmd, rest)) return;
    this.voteOrEnter(ev, text, cmd);
    this.queueChat(ev, cmd);
    if (this.modOn('interactive') && this.fun.onChat(ev, cmd)) return;
    if (this.modOn('chatgames') && this.minigames.onChat(ev, text)) return;
    if (cmd === String(this.s.rewards.commandBet || '!parier').toLowerCase()) { this.play.onBet(ev, args); return; }
    if (this.s.plinko?.enabled && cmd === String(this.s.plinko.bet.command || '!plinko').toLowerCase() && this.plinko.onBet(ev, args)) return;
    if (this.play.onChat(ev)) return;
    if (this.games.onChat(ev, cmd, args)) return;
    if (cmd === this.s.clips.command?.toLowerCase()) { this.clipCommand(ev); return; }

    const sr = this.s.spotify.requests;
    if (sr.enabled && this.allowed('songRequests') && cmd === sr.command.toLowerCase()) { this.songRequest(ev, args, sr); return; }
    if (cmd === (this.s.tts.command || '').toLowerCase()) { this.tts.say({ text: args, user: ev.user, ev, viaCommand: true }); return; }
    if (cmd === '!commandes') {
      const list = this.activeCommands().filter((c) => c.enabled).map((c) => c.trigger).join(' ');
      this.reply(ev, list);
      return;
    }

    const c = this.activeCommands().find((x) => x.enabled && (x.trigger.toLowerCase() === cmd || x.aliases?.map((a) => a.toLowerCase()).includes(cmd)));
    if (!c) return;
    if (c.platforms && !c.platforms.includes(ev.platform)) return;
    if (userRank(ev.user) < (RANK[c.perm] ?? 0)) return;
    if (this.cooled(`cmd:${c.id}`, c.cooldown) || this.cooled(`cmd:${c.id}:${ev.platform}:${ev.user.id}`, c.userCooldown)) return;
    c.uses = (c.uses || 0) + 1;
    this.save();
    const vars = this.commandVars(ev, args, c);
    this.reply(ev, this.expand(c.perPlatform?.[ev.platform] || c.response, vars), c.replyTo);
    this.runActions(c.actions || [], ev, vars);
  }

  async songRequest(ev, query, sr) {
    if (userRank(ev.user) < (RANK[sr.perm] ?? 0)) return;
    if (this.cooled(`sr:${ev.platform}:${ev.user.id}`, sr.cooldown)) { this.reply(ev, `${ev.user.display}, attends un peu avant de redemander une musique.`); return; }
    if (!this.spotify.connected) { this.wish(ev, query, sr); return; }
    try {
      const t = await this.spotify.request(query, ev.user.display, sr);
      this.reply(ev, `${t.title} de ${t.artist} ajouté, merci ${ev.user.display}`);
    } catch (e) { this.reply(ev, `${ev.user.display} : ${e.message}`); }
  }

  // Sans compte Spotify relié, la demande attend dans une liste que le streamer lance d'un clic.
  wish(ev, query, sr) {
    const text = String(query).trim().slice(0, 120);
    if (!text) { this.reply(ev, `${ev.user.display}, écris ${sr.command} suivi du titre.`); return; }
    const low = text.toLowerCase();
    if ((sr.blocked || []).some((b) => b && low.includes(String(b).toLowerCase()))) { this.reply(ev, `${ev.user.display} : ce morceau n'est pas autorisé ici.`); return; }
    const list = this.s.spotify.wishlist || [];
    if (list.filter((w) => w.user === ev.user.display).length >= (sr.maxPerUser || 2)) { this.reply(ev, `${ev.user.display}, tu as déjà des demandes en attente.`); return; }
    this.s.spotify.wishlist = [...list, { id: uid('w'), query: text, user: ev.user.display, platform: ev.platform, at: Date.now() }].slice(-50);
    this.save();
    this.push('wishlist', this.s.spotify.wishlist);
    this.reply(ev, `${text} noté, merci ${ev.user.display}`);
  }

  // ---------- Déclencheurs et actions ----------
  activeTriggers() {
    const limit = this.features().triggers;
    return limit === -1 ? this.s.triggers : this.s.triggers.slice(0, limit);
  }

  checkCondition(c, ev) {
    const val = { amount: ev.value || ev.amount || 0, count: ev.amount || 0, months: ev.months || 0, user: ev.user?.display || '', platform: ev.platform || '', text: ev.text || '', gift: ev.gift?.name || '', role: ev.user?.owner ? 'owner' : ev.user?.mod ? 'mod' : ev.user?.vip ? 'vip' : ev.user?.sub ? 'sub' : 'all' }[c.field];
    const low = (x) => String(x ?? '').toLowerCase();
    switch (c.op) {
      case '>=': return Number(val) >= Number(c.value);
      case '<=': return Number(val) <= Number(c.value);
      case '!=': return low(val) !== low(c.value);
      case 'contains': return low(val).includes(low(c.value));
      default: return low(val) === low(c.value);
    }
  }

  triggerMatches(t, ev) {
    if (!t.enabled) return false;
    const on = t.on;
    if (on.platforms?.length && !on.platforms.includes(ev.platform)) return false;
    if ((ev.value || ev.amount || 0) < (on.minAmount || 0)) return false;
    if (on.giftId && (on.giftId !== ev.gift?.id || !this.allowed('giftTriggers'))) return false;
    if (on.giftName && (String(on.giftName).toLowerCase() !== String(ev.gift?.name || '').toLowerCase() || !this.allowed('giftTriggers'))) return false;
    if (on.word && (ev.text || '').trim().split(/\s+/)[0].toLowerCase() !== on.word.toLowerCase()) return false;
    const adv = this.allowed('automationAdvanced');
    const conds = adv ? (t.conditions || []) : (t.conditions || []).slice(0, 1);
    if (!conds.every((c) => this.checkCondition(c, ev))) return false;
    if (adv && on.count > 1) {
      const since = Date.now() - (on.seconds || 30) * 1000;
      if ((this.recentTypes[ev.type] || []).filter((x) => x >= since).length < on.count) return false;
    }
    return !this.cooled(`trg:${t.id}`, t.cooldown);
  }

  runTriggers(ev) {
    for (const t of this.activeTriggers()) {
      if (t.on.type !== ev.type || !this.triggerMatches(t, ev)) continue;
      // Actions par cadeau : « répéter » rejoue les actions pour chaque cadeau d'un combo (×5 → 5 fois, 20 au plus).
      const times = t.repeat && ev.type === 'gift' ? Math.max(1, Math.min(20, Number(ev.amount) || 1)) : 1;
      for (let i = 0; i < times; i += 1) {
        if (i === 0) this.runActions(t.actions || [], ev, this.commandVars(ev, '', null));
        else setTimeout(() => this.runActions(t.actions || [], ev, this.commandVars(ev, '', null)), i * 350);
      }
    }
  }

  // Déclencheurs qui ne viennent pas du chat : goal atteint, jeu, événement personnalisé.
  fireType(type, ev, match = () => true) {
    for (const t of this.activeTriggers()) {
      if (t.on.type === type && match(t) && this.triggerMatches(t, ev)) this.runActions(t.actions || [], ev, this.commandVars(ev, '', null));
    }
  }

  fireCustom(name) {
    const sys = { type: 'custom', platform: 'twitch', accountId: 'system', channel: 'Régie', user: { display: 'Régie' } };
    this.fireType('custom', sys, (t) => (t.on.name || '').toLowerCase() === String(name).toLowerCase());
  }

  // Une action peut attendre quelques secondes avant de partir.
  runActions(list, ev, vars) {
    const adv = this.allowed('automationAdvanced');
    for (const a of list) {
      if (adv && a.delay > 0) setTimeout(() => this.runAction(a, ev, vars), a.delay * 1000);
      else this.runAction(a, ev, vars);
    }
  }

  runAction(a, ev, vars = {}) {
    switch (a.type) {
      case 'sound': this.playSound(a.sound, a.volume ?? 80); break;
      case 'tts': this.tts.say({ text: this.expand(a.text, vars), user: ev.user, force: true }); break;
      case 'chat': this.reply(ev, this.expand(a.text, vars), a.where); break;
      case 'alert':
        this.dispatchAlert({
          id: uid('a'), type: 'custom', platform: ev.platform, channel: ev.channel, title: this.expand(a.text, vars), text: '', user: ev.user?.display || '', avatar: ev.user?.avatar || '', image: a.image || '', sound: a.sound || 'pop', volume: 80, duration: a.duration || 5, theme: a.theme || '', position: '',
        });
        break;
      case 'counter': { const c = this.s.tools.counters.find((x) => x.id === a.counterId); if (c) this.setCounter(c, c.value + (a.step ?? 1)); break; }
      case 'goal': { const g = this.s.goals.find((x) => x.id === a.goalId); if (g) { this.bumpGoal(g, a.amount ?? 1); this.pushGoals(); } break; }
      case 'timer': { const t = this.s.tools.timers.find((x) => x.id === a.timerId); if (t) this.addTime(t, a.seconds ?? 60); break; }
      case 'obsScene': if (this.allowed('obsActions')) this.switchScene(a.scene).catch((e) => this.log(e.message)); break;
      case 'obsSource': if (this.allowed('obsActions')) this.obs.toggleSource(a.scene, a.source).catch((e) => this.log(e.message)); break;
      case 'replay': this.obs.saveReplay().catch((e) => this.log(e.message)); break;
      case 'clip': this.createClip(ev.user?.display || 'Régie').catch((e) => this.log(e.message)); break;
      case 'key': this.pressKey(a.key, a.hold); break;
      case 'pad': this.pressPad(a.input, a.hold); break;
      case 'webhook': this.callWebhook(a, ev, vars); break;
      case 'coinjarEmpty': this.server.broadcast({ t: 'coinjar', action: 'empty' }, 'coinjar'); break;
      case 'streamerbot': streamerBotAction(a.host, this.expand(a.name || '', vars), { user: ev?.user?.display || '', platform: ev?.platform || '', gift: ev?.gift?.name || '', amount: ev?.amount || 0, coins: ev?.value || 0, message: ev?.text || '' }).catch((e) => this.log(`Streamer.bot : ${e.message}`)); break;
      case 'skipAlert': this.skipAlert(); break;
      case 'pauseAlerts': this.s.alerts.paused = !this.s.alerts.paused; this.save(); this.pumpAlerts(); this.push('alerts', this.s.alerts); break;
      case 'arena': this.games.arenaOpen(); break;
      case 'boss': this.games.bossStart(); break;
      case 'overlayFx': this.server.broadcast({ t: 'fx', fx: a.fx || 'confetti' }); break;
      case 'points': { const r = this.viewers.file.data.list[Viewers.key(ev)] || this.viewers.session.viewers[Viewers.key(ev)]; if (r) { r.points += Number(a.amount) || 0; this.viewers.file.save(); } break; }
      case 'show': this.server.broadcast({ t: 'show', item: { kind: a.file ? (/\.(mp4|webm)$/i.test(a.file) ? 'video' : 'image') : 'text', text: this.expand(a.text, vars), file: a.file || '', seconds: a.seconds || 5 } }, 'stage'); break;
      case 'notify': this.notify?.(this.expand(a.text, vars)); break;
      case 'rcon': {
        if (!this.allowed('rcon')) break;
        const srv = a.server ? (this.s.gaming.servers || []).find((x) => x.id === a.server) : { kind: 'source', ...this.s.gaming.rcon };
        rconCall(srv, this.expand(a.text, vars)).catch((e) => this.log(`Serveur de jeu : ${e.message}`));
        break;
      }
      case 'fire': this.fireCustom(a.name); break;
      case 'mic': this.obs.toggleMute(a.input).catch((e) => this.log(e.message)); break;
      case 'spotify': this.spotify.control(a.action || 'pause').catch((e) => this.log(e.message)); break;
      case 'automation': { const t = this.s.triggers.find((x) => x.id === a.triggerId); if (t) { t.enabled = !t.enabled; this.save(); this.push('triggers', this.s.triggers); } break; }
      case 'minigame': if (a.game === 'roulette') this.minigames.spin(ev); else if (a.game === 'quiz') this.minigames.startQuiz({}); else this.minigames.startGuess({}); break;
      case 'game': this.gameEvent(a.kind || 'win', {}); break;
      case 'wheel': this.fun.wheelRequest(ev, 'action'); break;
      case 'likeRace': if (a.action === 'stop') this.fun.raceStop(); else this.fun.raceStart(); break;
      case 'chatMode': this.chatModeAction(a).catch((e) => this.log(`Réglage du chat : ${e.message}`)); break;
      case 'clearChat': this.clearAllChats().catch((e) => this.log(`Vider le chat : ${e.message}`)); break;
      case 'spotlight': this.safely('message à l\'écran', () => this.spotlightFrom(ev)); break;
      case 'spotlightClear': this.spotlight({ clear: true }); break;
      default: break;
    }
  }

  // Touches simulées : désactivées par défaut, limitées à dix par seconde.
  // Manette virtuelle : mêmes garde-fous que les touches (réglage, PRO, dix appuis par seconde).
  pressPad(input, hold = 120) {
    if (!this.s.vpad?.enabled || !this.allowed('keystrokes') || !input || !this.vpad) return false;
    const now = Date.now();
    this.keyStamps = this.keyStamps.filter((t) => now - t < 1000);
    if (this.keyStamps.length >= 10) return false;
    this.keyStamps.push(now);
    try { return this.vpad.press(input, hold); } catch (e) { this.log(`Manette virtuelle : ${e.message}`); return false; }
  }

  pressKey(key, hold = 60) {
    if (!this.s.keys.enabled || !this.allowed('keystrokes') || !key) return false;
    const now = Date.now();
    this.keyStamps = this.keyStamps.filter((t) => now - t < 1000);
    if (this.keyStamps.length >= 10) return false;
    this.keyStamps.push(now);
    return this.input?.tap(key, Math.min(5000, Math.max(10, Number(hold) || 60)));
  }

  async callWebhook(a, ev, vars) {
    if (!this.allowed('webhooks') || !/^https?:\/\//.test(a.url || '')) return;
    // Les pseudos et messages viennent du chat : ils sont échappés avant d'entrer dans le JSON ou l'adresse.
    const esc = {};
    for (const [k, v] of Object.entries(vars)) esc[k] = v === undefined || v === null ? v : JSON.stringify(String(v)).slice(1, -1);
    const uri = {};
    for (const [k, v] of Object.entries(vars)) uri[k] = v === undefined || v === null ? v : encodeURIComponent(String(v));
    const body = a.body ? renderTemplate(a.body, esc) : JSON.stringify({ event: ev.type, platform: ev.platform, user: ev.user?.display, amount: ev.amount, text: ev.text, gift: ev.gift?.name, value: ev.value });
    try {
      const res = await fetch(renderTemplate(a.url, uri), { method: a.method || 'POST', headers: { 'Content-Type': 'application/json' }, body: (a.method || 'POST') === 'GET' ? undefined : body, signal: AbortSignal.timeout(6000) });
      if (!res.ok) this.log(`Webhook : réponse ${res.status}`);
    } catch (e) { this.log(`Webhook : ${e.message}`); }
  }

  // Webhook entrant : /hook/<id du déclencheur>?k=<jeton>
  fireHook(id) {
    const t = this.s.triggers.find((x) => x.id === id && x.on.type === 'webhook' && x.enabled);
    if (!t || !this.allowed('webhooks')) return false;
    this.fireTrigger(t);
    return true;
  }

  fireTrigger(t, ev) {
    const event = ev || { type: 'custom', platform: 'twitch', accountId: 'system', channel: 'Régie', user: { display: 'Régie' } };
    this.runActions(t.actions || [], event, this.commandVars(event, '', null));
  }

  deckPress(buttonId) {
    for (const page of this.s.deck.pages) {
      const b = page.buttons.find((x) => x.id === buttonId);
      if (b) { this.fireTrigger(b); return true; }
    }
    return false;
  }

  // ---------- Scènes et clips ----------
  async switchScene(scene, style) {
    const c = this.s.scenes;
    if (c.useTransition && this.allowed('customTransitions') && this.server.hasClient('transition')) {
      this.server.broadcast({ t: 'transition', style: style || c.transitionStyle, ms: c.transitionMs }, 'transition');
      await new Promise((r) => setTimeout(r, c.transitionMs / 2));
    }
    await this.obs.setScene(scene);
  }

  async createClip(by) {
    const c = [...this.connectors.values()].find((x) => x.createClip);
    if (!c) throw new Error('Connecte une chaîne Twitch pour créer un clip.');
    const clip = await c.createClip();
    this.s.clips.list.unshift({ id: clip.id, url: clip.url, editUrl: clip.editUrl, by, at: Date.now(), channel: c.account.label, source: 'twitch' });
    this.s.clips.list = this.s.clips.list.slice(0, 200);
    this.save();
    this.push('clips', this.s.clips);
    return clip;
  }

  clipCommand(ev) {
    const cfg = this.s.clips;
    if (userRank(ev.user) < (RANK[cfg.perm] ?? 0) || this.cooled('clip', cfg.cooldown)) return;
    this.createClip(ev.user.display).then((c) => this.reply(ev, `Clip créé : ${c.url}`)).catch((e) => this.log(e.message));
    this.obs.saveReplay().catch(() => {});
  }

  // ---------- Jeux ----------
  profile(id) {
    const game = gameById(id);
    const all = this.s.gaming.profiles;
    if (!all[id]) all[id] = { pseudo: '', level: 0, scene: '', deckPage: '', theme: '', modes: {}, session: {}, history: [] };
    for (const [mode] of game.modes) {
      if (!all[id].modes[mode]) all[id].modes[mode] = { tier: game.ranks[0]?.id || '', division: 1, mmr: 0, target: 0, best: null };
    }
    return all[id];
  }

  setRank(gameId, modeId, patch) {
    const game = gameById(gameId);
    const prof = this.profile(gameId);
    const m = prof.modes[modeId];
    Object.assign(m, patch);
    const score = rankScore(game, m.tier, m.division);
    if (!m.best || score > rankScore(game, m.best.tier, m.best.division)) m.best = { tier: m.tier, division: m.division, mmr: m.mmr };
    prof.history.unshift({ at: Date.now(), mode: modeId, label: rankLabel(game, m.tier, m.division), mmr: m.mmr });
    prof.history = prof.history.slice(0, 200);
    this.pushGame();
  }

  gameView(id = this.s.gaming.active) {
    const game = gameById(id);
    const prof = this.profile(id);
    return {
      id: game.id, name: game.name, pseudo: prof.pseudo, metric: game.metric, level: prof.level,
      modes: game.modes.map(([mode, name], i) => {
        const m = prof.modes[mode];
        const tier = game.ranks.find((t) => t.id === m.tier) || game.ranks[0];
        const next = nextRank(game, m.tier, m.division);
        return {
          ...rankLook(game, m.tier, m.division), id: mode, name, label: rankLabel(game, m.tier, m.division), color: tier?.color || '#FFFFFF', level: i + 1, mmr: m.mmr, target: m.target, nextLabel: next?.name || '',
          bestLabel: m.best ? rankLabel(game, m.best.tier, m.best.division) : '', progress: m.target > 0 ? Math.min(100, Math.round((m.mmr / m.target) * 100)) : 0, image: rankImage(this.s.gaming.rankImages?.[id], m.tier, m.division),
        };
      }),
      stats: game.stats.map((k) => ({ key: k, label: STAT_LABEL[k] || k, value: prof.session[k] || 0 })),
    };
  }

  gameRecord() {
    const prof = this.profile(this.s.gaming.active);
    return `${prof.session.wins || 0} V, ${prof.session.losses || 0} D`;
  }

  pushGame() {
    this.save();
    const view = this.gameView();
    this.push('gaming', this.s.gaming);
    this.server.broadcast({ t: 'game', game: view }, 'gamecard');
    for (const o of this.s.overlays) if (o.type === 'scene' || o.type === 'scenev') this.pushOverlayConfig(o);
  }

  setActiveGame(id, auto) {
    const prev = this.s.gaming.active;
    this.s.gaming.active = id;
    const prof = this.profile(id);
    if (prof.theme) { try { this.applyTheme(prof.theme); } catch { /* thème retiré */ } }
    if (prof.scene && this.obs.state === 'connected') this.switchScene(prof.scene).catch((e) => this.log(e.message));
    if (prof.deckPage) this.push('deckPage', prof.deckPage);
    this.pushGame();
    if (auto && prev !== id) this.push('gameSwitched', gameById(id).name);
  }

  // Événement de match, venu d'un jeu compatible ou saisi à la main.
  gameEvent(kind, meta = {}) {
    const stat = { win: 'wins', loss: 'losses', draw: 'draws', kill: 'kills', death: 'deaths', assist: 'assists', goal: 'goals', save: 'saves', demo: 'demos', mvp: 'mvps' }[kind];
    const prof = this.profile(this.s.gaming.active);
    if (stat) prof.session[stat] = (prof.session[stat] || 0) + (meta.amount || 1);
    if (stat) this.pushGame();
    const sys = { type: 'game', platform: 'twitch', accountId: 'system', channel: gameById(this.s.gaming.active).name, user: { display: prof.pseudo || 'Streamer' }, amount: meta.amount || 1, text: meta.detail || '' };
    this.fireType('game', sys, (t) => !t.on.kind || t.on.kind === kind);
  }

  onHubUpdate(o) {
    if (o.state !== undefined) {
      this.gameLive = o.state;
      this.server.broadcast({ t: 'gamelive', live: o.state }, 'gamelive');
    }
    if (o.kind && this.allowed('gameLive')) this.gameEvent(o.kind, o);
  }

  // Thème pour tous les overlays, ou pour un seul (overlayId).
  applyTheme(id, overlayId) {
    const theme = THEMES.find((t) => t.id === id);
    if (!theme) throw new Error('Thème inconnu');
    for (const o of this.s.overlays) {
      if (overlayId && o.id !== overlayId) continue;
      const fields = OVERLAY_TYPES[o.type]?.fields || [];
      for (const f of fields) {
        if (f.key === 'font') o.settings.font = theme.font;
        else if (f.key.startsWith('fx') && theme.fx?.[f.key] !== undefined) o.settings[f.key] = theme.fx[f.key];
        else if (f.type === 'color' && theme.colors[f.key] !== undefined) o.settings[f.key] = theme.colors[f.key];
      }
      o.settings.look = theme.id;
      this.pushOverlayConfig(o);
    }
    this.save();
  }

  // ---------- Outils ----------
  setCounter(c, value) {
    c.value = value;
    this.save();
    this.push('tools', this.s.tools);
    this.server.broadcast({ t: 'counter', counter: c }, 'counter');
  }

  timerView(t) {
    const remaining = t.running ? (t.mode === 'stopwatch' ? t.remaining + (Date.now() - t.startedAt) / 1000 : Math.max(0, (t.endsAt - Date.now()) / 1000)) : t.remaining;
    return { id: t.id, name: t.name, mode: t.mode, running: t.running, remaining: Math.round(remaining), subathon: t.subathon?.enabled };
  }

  controlTimer(id, action, seconds) {
    const t = this.s.tools.timers.find((x) => x.id === id);
    if (!t) return;
    const view = this.timerView(t);
    if (action === 'start' && !t.running) {
      t.running = true;
      t.startedAt = Date.now();
      t.endsAt = Date.now() + t.remaining * 1000;
    } else if (action === 'pause' && t.running) {
      t.remaining = view.remaining;
      t.running = false;
    } else if (action === 'reset') {
      t.running = false;
      t.remaining = t.mode === 'stopwatch' ? 0 : t.seconds;
    } else if (action === 'set') {
      t.seconds = seconds;
      t.remaining = seconds;
      t.endsAt = Date.now() + seconds * 1000;
    }
    this.pushTimers();
  }

  addTime(t, seconds) {
    if (t.running) t.endsAt += seconds * 1000;
    t.remaining += seconds;
    this.pushTimers();
  }

  pushTimers() {
    this.save();
    this.push('tools', this.s.tools);
    this.push('timers', this.s.tools.timers.map((t) => this.timerView(t)));
    this.server.broadcast({ t: 'timers', timers: this.s.tools.timers.map((t) => this.timerView(t)) }, 'timer');
  }

  applySubathon(ev) {
    if (!this.allowed('subathon')) return;
    for (const t of this.s.tools.timers) {
      const c = t.subathon;
      if (!c?.enabled || t.mode !== 'countdown') continue;
      let add = 0;
      if (ev.type === 'follow') add = c.follow;
      else if (['sub', 'resub', 'member'].includes(ev.type)) add = c.sub;
      else if (ev.type === 'giftsub') add = c.sub * (ev.amount || 1);
      else if (ev.type === 'gift') add = c.coins * (ev.value || 0);
      else if (ev.type === 'bits') add = c.bits * (ev.amount || 0);
      else if (ev.type === 'like') add = (c.like || 0) * (ev.amount || 0);
      else if (['superchat', 'supersticker'].includes(ev.type)) add = c.money * (ev.value || 0);
      if (add) this.addTime(t, add);
    }
  }

  startPoll({ question, options, duration: dur }) {
    if (!this.allowed('polls')) throw new Error('Les sondages sont réservés à PRO.');
    const clean = options.map((o) => o.trim()).filter(Boolean);
    if (clean.length < 2) throw new Error('Ajoute au moins deux réponses.');
    this.s.tools.poll = { status: 'running', question, options: clean, votes: {}, duration: dur, endsAt: dur ? Date.now() + dur * 1000 : 0 };
    clearTimeout(this.pollTimer);
    if (dur) this.pollTimer = setTimeout(() => this.endPoll(), dur * 1000);
    this.pushPoll();
  }

  endPoll() {
    clearTimeout(this.pollTimer);
    if (this.s.tools.poll.status === 'running') this.s.tools.poll.status = 'ended';
    this.pushPoll();
  }

  pollView() {
    const p = this.s.tools.poll;
    const counts = (p.options || []).map(() => 0);
    for (const v of Object.values(p.votes || {})) counts[v] = (counts[v] || 0) + 1;
    return { status: p.status, question: p.question, options: p.options, counts, total: counts.reduce((a, b) => a + b, 0), endsAt: p.endsAt };
  }

  pushPoll() {
    this.save();
    this.push('poll', this.pollView());
    this.server.broadcast({ t: 'poll', poll: this.pollView() }, 'poll');
  }

  voteOrEnter(ev, text, cmd) {
    const p = this.s.tools.poll;
    const key = `${ev.platform}:${ev.user.id || ev.user.name}`;
    if (p.status === 'running') {
      const n = Number(text);
      const idx = Number.isInteger(n) && n >= 1 && n <= p.options.length ? n - 1 : p.options.findIndex((o) => o.toLowerCase() === text.toLowerCase());
      if (idx >= 0) { p.votes[key] = idx; this.pushPoll(); }
    }
    const g = this.s.tools.giveaway;
    if (g.status === 'open' && cmd === g.keyword.toLowerCase()) {
      if (userRank(ev.user) < (RANK[g.perm] ?? 0)) return;
      if (g.platforms?.length && !g.platforms.includes(ev.platform)) return;
      if (g.entrants.some((x) => x.key === key)) return;
      g.entrants.push({ key, name: ev.user.display, platform: ev.platform, weight: ev.user.sub ? Math.max(1, g.subLuck || 1) : 1 });
      this.pushGiveaway();
    }
  }

  // File d'attente : les viewers tapent !join, le streamer appelle le suivant.
  queueState() {
    const q = this.s.tools.queue || (this.s.tools.queue = { open: true, join: '!join', leave: '!quitter', max: 50, subsFirst: false, list: [], current: null });
    return q;
  }

  queueChat(ev, cmd) {
    const q = this.queueState();
    const key = `${ev.platform}:${ev.user.id || ev.user.name}`;
    if (cmd === String(q.join || '!join').toLowerCase()) {
      if (!q.open || q.list.some((x) => x.key === key) || q.current?.key === key) return;
      if (q.list.length >= (q.max || 50)) return;
      const entry = { key, name: ev.user.display || ev.user.name, platform: ev.platform, avatar: ev.user.avatar || '', sub: Boolean(ev.user.sub), at: Date.now() };
      if (q.subsFirst && entry.sub) {
        const i = q.list.findIndex((x) => !x.sub);
        if (i < 0) q.list.push(entry); else q.list.splice(i, 0, entry);
      } else q.list.push(entry);
      this.pushQueue();
    } else if (cmd === String(q.leave || '!quitter').toLowerCase() || cmd === '!leave') {
      const before = q.list.length;
      q.list = q.list.filter((x) => x.key !== key);
      if (q.list.length !== before) this.pushQueue();
    }
  }

  queueControl(action, arg) {
    const q = this.queueState();
    if (action === 'open') q.open = true;
    if (action === 'close') q.open = false;
    if (action === 'next') q.current = q.list.shift() || null;
    if (action === 'done') q.current = null;
    if (action === 'remove') q.list = q.list.filter((x) => x.key !== arg);
    if (action === 'up') { const i = q.list.findIndex((x) => x.key === arg); if (i > 0) [q.list[i - 1], q.list[i]] = [q.list[i], q.list[i - 1]]; }
    if (action === 'clear') { q.list = []; q.current = null; }
    if (action === 'config' && arg && typeof arg === 'object') {
      for (const k of ['join', 'leave', 'max', 'subsFirst']) if (arg[k] !== undefined) q[k] = arg[k];
    }
    this.pushQueue();
    return q;
  }

  queueView() {
    const q = this.queueState();
    const pub = (x) => x && { name: x.name, platform: x.platform, avatar: x.avatar };
    return { open: q.open, join: q.join, list: q.list.map(pub), current: pub(q.current), total: q.list.length };
  }

  pushQueue() {
    this.save();
    this.push('queue', this.s.tools.queue);
    this.server.broadcast({ t: 'queue', queue: this.queueView() }, 'queue');
  }

  giveawayControl(action, cfg = {}) {
    if (!this.allowed('giveaway')) throw new Error('Les tirages au sort sont réservés à PRO.');
    const g = this.s.tools.giveaway;
    Object.assign(g, cfg);
    if (action === 'open') { g.status = 'open'; g.entrants = []; g.winner = null; }
    if (action === 'close') g.status = 'closed';
    if (action === 'reset') { g.status = 'idle'; g.entrants = []; g.winner = null; }
    if (action === 'draw') {
      const pool = g.entrants.filter((e) => e.key !== g.winner?.key);
      const total = pool.reduce((n, e) => n + e.weight, 0);
      if (!total) throw new Error('Personne ne participe pour le moment.');
      let r = crypto.randomInt(total);
      for (const e of pool) { r -= e.weight; if (r < 0) { g.winner = e; break; } }
      g.status = 'closed';
    }
    this.pushGiveaway();
  }

  pushGiveaway() {
    this.save();
    this.push('giveaway', this.s.tools.giveaway);
    const g = this.s.tools.giveaway;
    this.server.broadcast({ t: 'giveaway', giveaway: { ...g, entrants: g.entrants.map((e) => ({ name: e.name, platform: e.platform })) } }, 'giveaway');
  }

  minuteTick() {
    const l = this.currentLive;
    if (l) {
      const v = this.totalViewers();
      l.peak = Math.max(l.peak, v);
      l.samples.push({ t: Date.now() - l.start, v });
      if (l.samples.length > 720) l.samples.shift();
    }
    const today = new Date();
    const stamp = `${today.getFullYear()}-${today.getMonth()}-${today.getDate()}`;
    let changed = false;
    for (const g of this.s.goals) {
      if ((g.reset === 'day' && g.resetAt !== stamp) || (g.reset === 'week' && today.getDay() === 1 && g.resetAt !== stamp)) {
        if (g.resetAt) { g.current = 0; g.reached = false; changed = true; }
        g.resetAt = stamp;
      }
    }
    if (changed) this.pushGoals();
  }

  runIntervals() {
    const list = this.activeTriggers();
    const now = Date.now();
    for (const t of list) {
      if (!t.enabled || t.on.type !== 'interval') continue;
      const every = Math.max(1, t.on.minutes || 10) * 60000;
      if (!t.lastRun) { t.lastRun = now; continue; }
      if (now - t.lastRun >= every) { t.lastRun = now; this.fireTrigger(t); }
    }
  }

  tick() {
    this.ticks = (this.ticks || 0) + 1;
    if (this.ticks % 5 === 0) this.runIntervals();
    if (this.ticks % 60 === 0) this.minuteTick();
    if (this.ticks % 3 === 0 && this.connectors.size) this.pushChannels(); // vumètres des tranches
    for (const t of this.s.tools.timers) {
      if (t.running && t.mode === 'countdown' && t.endsAt <= Date.now()) {
        t.running = false;
        t.remaining = 0;
        this.pushTimers();
      }
    }
    if (this.s.tools.timers.some((t) => t.running)) {
      this.server.broadcast({ t: 'timers', timers: this.s.tools.timers.map((t) => this.timerView(t)) }, 'timer');
      this.push('timers', this.s.tools.timers.map((t) => this.timerView(t)));
    }
  }

  // ---------- Overlays ----------
  // Applique les droits côté serveur : le lien d'un compte gratuit ne peut pas servir un thème Premium.
  effectiveSettings(o) {
    const f = this.features();
    if (o.type === 'custom') {
      // Emplacements perdus après une licence expirée : l'overlay reste enregistré mais ne s'affiche plus.
      const rank = this.s.overlays.filter((x) => x.type === 'custom').findIndex((x) => x.id === o.id);
      return f.customOverlays === -1 || rank < f.customOverlays ? o.settings : { ...o.settings, elements: [] };
    }
    const out = { ...overlayDefaults(o.type), ...o.settings, ...fxLocked(o.type) };
    for (const field of OVERLAY_TYPES[o.type].fields) {
      if (!field.feature || f[field.feature]) continue;
      if (field.type === 'select') {
        const opt = field.options.find((x) => x.value === out[field.key]);
        if (opt?.premium) out[field.key] = field.default;
      } else out[field.key] = field.default;
    }
    for (const field of OVERLAY_TYPES[o.type].fields) if (field.type === 'platforms' || field.type === 'events') out[field.key] = cleanPick(out[field.key], field.options);
    if (o.type === 'coinmenu') out.rows = cleanMenuRows(out.rows);
    if ('decor' in out) out.decor = cleanDecor(out.decor);
    if (OVERLAY_TYPES[o.type].parts) out.layout = cleanLayout(o.type, out.layout);
    return out;
  }

  // Menu des pièces : image du cadeau choisi pour chaque ligne, ou d'un cadeau TikTok du même prix.
  menuGifts(rows) {
    const list = this.gifts || [];
    const url = (g) => (this.catalog ? this.catalog.localUrl(g) : g.image);
    const out = {};
    for (const r of rows) {
      const g = (r.gift && list.find((x) => String(x.id) === r.gift)) || list.find((x) => Number(x.cost) === r.coins && (x.image || x.file));
      if (g) out[r.id] = { id: String(g.id), name: g.name, image: url(g) || '', cost: g.cost };
    }
    return out;
  }

  overlayData(o) {
    const s = this.s;
    switch (o.type) {
      case 'goal': return { goals: s.goals };
      case 'battle': return { battle: s.battle };
      case 'spotify': return { spotify: this.spotify.state };
      case 'viewers': { const perPlatform = {}; for (const a of s.accounts) perPlatform[a.platform] = (perPlatform[a.platform] || 0) + (this.liveCounts[a.id] || 0); return { total: this.totalViewers(), perPlatform }; }
      case 'timer': return { timers: s.tools.timers.map((t) => this.timerView(t)) };
      case 'counter': return { counters: s.tools.counters };
      case 'poll': return { poll: this.pollView() };
      case 'giveaway': { const g = s.tools.giveaway; return { giveaway: { ...g, entrants: g.entrants.map((e) => ({ name: e.name, platform: e.platform })) } }; }
      case 'queue': return { queue: this.queueView() };
      case 'wheel': return { wheel: this.fun.wheelView() };
      case 'rankcard': return this.games.rankOverlayData();
      case 'chatplays': return { view: this.play.playsView() };
      case 'prediction': return { view: this.play.predictionView() };
      case 'plinko': return { view: this.plinko.view() };
      case 'lastx': return { last: this.s.lastEvents || {} };
      case 'highlight': return { spot: this.spotView() };
      case 'coinjar': case 'firework': case 'giftcannon': case 'alerts': return { catalog: this.giftSample(36) };
      case 'likerace': return { race: this.fun.raceView() };
      case 'pointshop': return { shop: this.games.shopView() };
      case 'coinmenu': return { gifts: this.menuGifts(this.effectiveSettings(o).rows) };
      case 'scene': case 'scenev': return { game: s.gaming.active, overlays: s.overlays.filter((x) => x.type !== 'scene' && x.type !== 'scenev').map((x) => ({ id: x.id, type: x.type, size: overlaySize(x) })) };
      case 'leaderboard': return { boards: this.viewers.boards(10) };
      case 'gamepad': return { pads: this.input?.pads?.() || [], pack: (this.s.padPacks || []).find((p) => p.id === o.settings.pack) || null };
      case 'gamecard': return { game: this.gameView() };
      case 'gamelive': return { live: this.gameLive, game: this.gameView() };
      case 'minigame': return { game: this.minigames.view() };
      case 'gifttracker': case 'topgift': case 'topstreak': return { gifts: this.viewers.giftView(), catalog: this.giftSample(12) };
      case 'records': return { records: { live: this.viewers.records('session'), all: this.viewers.records('all') }, catalog: this.giftSample(12) };
      case 'giftfeed': return { backlog: this.viewers.session.gifts.log.slice(0, 10).reverse(), catalog: this.giftSample(12) };
      case 'arena': return { arena: s.arena };
      case 'boss': return { boss: s.boss };
      case 'brb': return { brb: this.brb || { active: false, startedAt: 0, elapsed: 0 } };
      case 'custom': case 'webcam': return { vars: this.liveVars() };
      case 'chat': case 'ticker': return { backlog: this.feed.filter((e) => o.type === 'chat' ? ['chat'].includes(e.type) : e.type !== 'chat').slice(-30) };
      default: return {};
    }
  }

  // Échantillon du catalogue de cadeaux (du moins cher au plus cher) pour les aperçus des overlays.
  giftSample(n) {
    const url = (g) => (this.catalog ? this.catalog.localUrl(g) : g.image);
    const list = (this.gifts || []).filter((g) => g.image || g.file).sort((a, b) => (a.cost || 0) - (b.cost || 0));
    const pick = list.length <= n ? list : Array.from({ length: n }, (_, i) => list[Math.floor((i / n) * list.length)]);
    return pick.map((g) => ({ id: g.id, name: g.name, image: url(g), cost: g.cost }));
  }

  // Derniers événements (dernier suivi, cadeau, like, partage, abonnement), gardés d'un lancement à l'autre.
  trackLast(ev) {
    const kind = { follow: 'follow', gift: 'gift', like: 'like', share: 'share', sub: 'sub', resub: 'sub', member: 'sub', giftsub: 'sub', superfan: 'sub' }[ev.type];
    if (!kind || !(ev.user?.display || ev.user?.name)) return;
    const last = this.s.lastEvents || (this.s.lastEvents = {});
    const prev = last[kind];
    const same = prev && prev.name === (ev.user.display || ev.user.name) && Date.now() - prev.at < 60000;
    last[kind] = {
      name: ev.user.display || ev.user.name, avatar: ev.user.avatar || '', platform: ev.platform, at: Date.now(), type: ev.type,
      amount: kind === 'like' && same ? (prev.amount || 0) + (ev.amount || 1) : (ev.amount || 1), value: ev.value || 0, months: ev.months || 0,
      gift: ev.gift ? { name: ev.gift.name, image: ev.gift.image || '' } : null,
    };
    this.server.broadcast({ t: 'last', last, kind }, 'lastx');
    if (!ev.test) {
      clearTimeout(this.lastSaveT);
      this.lastSaveT = setTimeout(() => this.save(), 5000);
      this.lastSaveT.unref?.();
    }
  }

  // Bienvenue : à l'arrivée (TikTok) ou au premier message du live (toutes les plateformes),
  // une fois par live et par personne. L'overlay choisit qui il accueille d'après ces infos.
  welcome(ev) {
    if (!this.server.hasClient?.('welcome') && !ev.test) return;
    const key = Viewers.key(ev);
    this.welcomed = this.welcomed || new Set();
    if (this.welcomed.has(key)) return;
    const ses = this.viewers.session.viewers[key];
    if (ev.type === 'chat' && ses && ses.messages > 1) return;
    this.welcomed.add(key);
    const v = this.viewers.file.data.list[key] || {};
    if (!this.topCache || Date.now() - this.topCache.at > 60000) {
      const list = this.viewers.file.data.list;
      this.topCache = { at: Date.now(), keys: new Set(Object.keys(list).filter((k) => (list[k].coins || 0) > 0).sort((a, b) => list[b].coins - list[a].coins).slice(0, 10)) };
    }
    const who = {
      name: ev.user.display || ev.user.name, avatar: ev.user.avatar || v.avatar || '', platform: ev.platform,
      coins: v.coins || 0, gifts: v.gifts || 0, messages: v.messages || 0, follows: v.follows || 0,
      sub: Boolean(ev.user.sub || v.subs), mod: Boolean(ev.user.mod), top: this.topCache.keys.has(key),
    };
    this.server.broadcast({ t: 'welcome', who, kind: ev.type === 'join' ? 'join' : 'chat' }, 'welcome');
  }

  // Catalogue des cadeaux TikTok (noms, prix, vraies images) : rechargé tout seul au début d'un live
  // TikTok s'il est vide ou vieux de plus de trois jours. Il sert aux images et aux aperçus.
  refreshGiftCatalog(accountId, force = false) {
    if (!this.catalog || (!force && !this.catalog.stale())) return Promise.resolve(this.gifts);
    const sources = [];
    const c = accountId ? this.connectors.get(accountId) : [...this.connectors.values()].find((x) => x.fetchGifts);
    if (c?.fetchGifts) sources.push(() => c.fetchGifts());
    const account = this.s.accounts.find((a) => a.platform === 'tiktok');
    if (!c && account && this.makeConnector) sources.push(() => this.makeConnector(account).fetchGifts());
    return this.catalog.refresh({ sources, lang: this.s.settings.uiLang === 'en' ? 'en-US' : 'fr-FR' })
      .then((list) => { this.gifts = list; this.push('gifts', this.giftsForApp()); return list; })
      .catch((e) => { this.log(`Catalogue des cadeaux : ${e.message}`); if (force) throw e; return this.gifts; });
  }

  // Le catalogue pour l'appli : les images gardées sur le PC, en adresse complète.
  giftsForApp() {
    const base = `http://127.0.0.1:${this.server.port}`;
    return (this.gifts || []).map((g) => { const u = this.catalog ? this.catalog.localUrl(g) : g.image; return { id: g.id, name: g.name, cost: g.cost, image: u.startsWith('/') ? base + u : u }; });
  }

  // Un cadeau prend l'image officielle gardée sur le PC (même id, ou même nom) ; sinon celle de l'événement.
  giftImage(gift) {
    if (!gift) return;
    const hit = this.catalog ? this.catalog.find(gift) : (this.gifts || []).find((g) => (gift.id && String(g.id) === String(gift.id)) || String(g.name).toLowerCase() === String(gift.name || '').toLowerCase());
    if (!hit) return;
    const local = this.catalog ? this.catalog.localUrl(hit) : hit.image;
    if (local && (local.startsWith('/') || !gift.image)) gift.image = local;
    if (!gift.cost && hit.cost) gift.cost = hit.cost;
  }

  // Ce que la page de l'overlay doit savoir pour la disposition libre (sélecteurs des éléments).
  partsDef(type) {
    const d = OVERLAY_TYPES[type]?.parts;
    if (!d) return null;
    return {
      card: d.card, kinds: d.kinds || [], flatten: d.flatten || [], zoom: Boolean(d.zoom), keepPos: Boolean(d.keepPos), noSize: Boolean(d.noSize), grow: Boolean(d.grow),
      items: d.items.map(({ key, sel, kind, fill, fit }) => ({ key, sel, kind, fill: fill || '', fit: Boolean(fit) })),
    };
  }

  overlayInit(o) {
    const data = this.overlayData(o) || {};
    if (decorNeedsVars(o.settings) && !data.vars) data.vars = this.liveVars();
    return { t: 'init', lang: this.s.settings.uiLang === 'en' ? 'en' : 'fr', overlay: { id: o.id, type: o.type, name: o.name, enabled: o.enabled !== false, skin: OVERLAY_TYPES[o.type]?.skin || '', parts: this.partsDef(o.type), settings: this.effectiveSettings(o) }, watermark: !this.allowed('removeWatermark'), data };
  }

  pushOverlayConfig(o) {
    this.server.broadcast(this.overlayInit(o), null, (c) => c.overlayId === o.id);
  }

  refreshAllOverlays() { for (const o of this.s.overlays) this.pushOverlayConfig(o); }

  addOverlay(type, name) {
    if (!OVERLAY_TYPES[type]) throw new Error('Type d\'overlay inconnu');
    if (!withinLimit(this.features().overlaysTotal, this.s.overlays.length)) throw new Error('Limite d\'overlays atteinte. Passe en PRO pour en créer plus.');
    const o = makeOverlay(type, name || OVERLAY_TYPES[type].name);
    this.s.overlays.push(o);
    this.save();
    return o;
  }

  stop() {
    this.play?.stop(); this.plinko?.stop();
    clearInterval(this.ticker);
    clearTimeout(this.battleTimer);
    for (const lane of this.lanes.values()) clearTimeout(lane.timer);
    clearTimeout(this.pollTimer);
    clearTimeout(this.liveTimer);
    this.games.stop();
    this.minigames.stop();
    this.fun.stop();
    clearInterval(this.simTimer);
    if (this.currentLive) this.onLiveEnd();
    for (const id of [...this.connectors.keys()]) this.stopAccount(id);
  }
}

module.exports = { Engine, renderTemplate, userRank, duration, EVENT_TYPES, defaultRules, BOSSES };
