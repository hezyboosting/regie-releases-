const test = require('node:test');
const assert = require('node:assert');
const lic = require('../src/main/license');
const { Roles } = require('../src/main/roles');
const { Engine } = require('../src/main/engine');
const { Stats } = require('../src/main/stats');
const { Tts } = require('../src/main/tts');
const { Viewers } = require('../src/main/viewers');
const { filterText, renderTemplate } = require('../src/main/text');
const { defaultState } = require('../src/shared/defaults');
const { overlayDefaults } = require('../src/shared/overlay-schema');
const os = require('os');

const pair = lic.generateKeyPair();
const fakeConn = (send) => ({ canSend: () => true, send: async (t) => send(t), removeAllListeners() {}, stop() {} });

function rig(role = 'free') {
  const file = { data: defaultState(), save() {} };
  const statsFile = { data: { days: {}, supporters: {} }, save() {} };
  const vault = { d: {}, get(k) { return this.d[k]; }, set(k, v) { this.d[k] = v; } };
  const license = new Roles({ file, vault, publicKey: pair.publicKey });
  if (role === 'pro' || role === 'ultimate') file.data.license.key = lic.createLicense(pair.privateKey, { tier: role }).key;
  if (role === 'admin') license.setAdminKey(pair.privateKey);
  const sent = [];
  const server = { broadcast: (m, t) => sent.push({ m, t }), hasClient: () => false, connectedCount: () => 0, sendTo() {} };
  const pushed = [];
  const spotify = { connected: true, state: { track: { title: 'Titre', artist: 'Artiste' } }, request: async (q, who) => ({ title: q, artist: who }) };
  const tts = new Tts({
    getConfig: () => file.data.tts, getFeatures: () => license.features(), getElevenKey: () => '', mediaDir: os.tmpdir(),
    overlay() {}, engineSend: (c, p) => pushed.push({ c, p }), push() {}, log() {},
  });
  const stats = new Stats(statsFile);
  const viewers = new Viewers({ data: { list: {} }, save() {} });
  const keys = [];
  const sounds = [];
  const engine = new Engine({ file, vault, server, spotify, tts, stats, viewers, input: { tap: (k) => { keys.push(k); return true; } }, audio: (c, p) => sounds.push(p), obs: { setScene: async () => {}, saveReplay: async () => {} }, license, push: (c, p) => pushed.push({ c, p }), log() {} });
  clearInterval(engine.ticker);
  const ev = (type, extra = {}) => ({ id: 'e', ts: Date.now(), platform: 'twitch', accountId: 'a', channel: 'Ch', user: { id: 'u1', name: 'lena', display: 'Lena' }, type, ...extra });
  return { file, engine, sent, pushed, ev, stats, tts, license, viewers, keys, sounds };
}
const alerts = (sent) => sent.filter((x) => x.m.t === 'alert').map((x) => x.m.alert);

test('un follow produit une alerte avec le bon texte', () => {
  const { engine, sent, ev } = rig();
  engine.handle(ev('follow'));
  assert.equal(alerts(sent)[0].title, 'Lena suit la chaîne');
  engine.stop();
});

test('les alertes passent une par une dans une file', () => {
  const { engine, sent, ev } = rig();
  engine.handle(ev('follow'));
  engine.handle(ev('sub'));
  assert.equal(alerts(sent).length, 1);
  assert.equal(engine.alertQueue.length, 1);
  engine.skipAlert();
  assert.equal(alerts(sent).length, 2);
  engine.stop();
});

test('une alerte désactivée ou en pause ne se déclenche pas', () => {
  const { engine, sent, ev, file } = rig();
  file.data.alerts.rules.find((r) => r.type === 'follow').enabled = false;
  engine.handle(ev('follow'));
  file.data.alerts.paused = true;
  engine.handle(ev('sub'));
  assert.equal(alerts(sent).length, 0);
  engine.stop();
});

test('les paliers ULTIMATE choisissent l\'alerte la plus précise, et sont ignorés en FREE', () => {
  const build = (role) => {
    const r = rig(role);
    r.file.data.alerts.rules.push({ id: 'big', type: 'bits', enabled: true, base: false, platforms: ['twitch'], minAmount: 1000, message: 'ÉNORME', sound: 'horn', duration: 5 });
    r.engine.handle(r.ev('bits', { amount: 2000 }));
    return alerts(r.sent)[0].title;
  };
  assert.equal(build('ultimate'), 'ÉNORME');
  assert.match(build('free'), /^Lena envoie 2\s000 bits$/);
});

test('les likes déclenchent une alerte seulement au passage d\'un palier', () => {
  const { engine, sent, ev, file } = rig();
  Object.assign(file.data.alerts.rules.find((r) => r.type === 'like'), { enabled: true, every: 1000 });
  const like = (total) => { engine.handle(ev('like', { platform: 'tiktok', amount: 10, total })); engine.skipAlert(); };
  like(900); like(1100); like(1500); like(2100);
  assert.equal(alerts(sent).length, 2);
  engine.stop();
});

test('les goals avancent selon le type et la plateforme', () => {
  const { engine, ev, file, pushed } = rig('ultimate');
  file.data.goals.push({ id: 'g', title: 'Subs', metric: 'sub', platforms: ['twitch'], current: 0, target: 10, autoStep: 0 });
  file.data.goals.push({ id: 'h', title: 'Coins', metric: 'coins', platforms: [], current: 0, target: 100, autoStep: 50 });
  engine.handle(ev('sub'));
  engine.handle(ev('giftsub', { amount: 5 }));
  engine.handle(ev('sub', { platform: 'youtube' }));
  engine.handle(ev('gift', { platform: 'tiktok', amount: 2, value: 120, gift: { id: '1', name: 'X' } }));
  assert.equal(file.data.goals[0].current, 6);
  assert.equal(file.data.goals[1].current, 120);
  assert.equal(file.data.goals[1].target, 150, 'relance automatique');
  assert.ok(pushed.some((p) => p.c === 'event' && p.p.type === 'goal'), 'atteindre un goal émet un événement');
  engine.stop();
});

test('en FREE, seuls les trois premiers goals avancent', () => {
  const { engine, ev, file } = rig();
  for (const id of ['a', 'b', 'c', 'd']) file.data.goals.push({ id, title: id, metric: 'follow', platforms: [], current: 0, target: 10, autoStep: 0 });
  engine.handle(ev('follow'));
  assert.deepEqual(file.data.goals.map((g) => g.current), [1, 1, 1, 0]);
  engine.stop();
});

test('battle : vote au chat, équipes et plateformes', () => {
  const r = rig('ultimate');
  const b = r.file.data.battle;
  r.engine.startBattle({ mode: 'chat', duration: 0 });
  r.engine.handle(r.ev('chat', { text: '!rouge allez' }));
  r.engine.handle(r.ev('chat', { text: 'rien à voir' }));
  r.engine.handle(r.ev('chat', { text: '!BLEU' }));
  assert.deepEqual(b.teams.map((t) => t.score), [1, 1]);

  r.engine.startBattle({ mode: 'teams', duration: 0 });
  r.engine.handle(r.ev('chat', { text: '!bleu' }));
  r.engine.handle(r.ev('bits', { amount: 300 }));
  assert.deepEqual(b.teams.map((t) => t.score), [0, 301]);
  assert.equal(b.teams[1].top[0].name, 'Lena');

  b.teams[0].platforms = ['tiktok']; b.teams[1].platforms = ['twitch', 'youtube'];
  r.engine.startBattle({ mode: 'platforms', duration: 0 });
  r.engine.handle(r.ev('follow', { platform: 'tiktok' }));
  r.engine.handle(r.ev('sub', { platform: 'youtube' }));
  assert.deepEqual(b.teams.map((t) => t.score), [10, 500]);
  r.engine.endBattle();
  assert.equal(b.winner, 'b');
  r.engine.stop();
});

test('si l\'admin réserve les modes de battle, le FREE revient au vote au chat', () => {
  const r = rig();
  r.file.data.remote.config = { features: { battleAllModes: { free: false } } };
  r.engine.startBattle({ mode: 'platforms', duration: 0 });
  assert.equal(r.file.data.battle.mode, 'chat');
  r.engine.stop();
});

test('battle TikTok : les scores suivent ceux envoyés par TikTok', () => {
  const r = rig('ultimate');
  r.file.data.battle.mode = 'tiktok';
  const a = { id: 'a', platform: 'tiktok', label: 'x' };
  r.engine.ingest(a, { type: 'battle', phase: 'start', raw: { anchors: ['Moi', 'Rival'] } });
  r.engine.ingest(a, { type: 'battle', phase: 'score', raw: { scores: [{ hostId: '1', points: 40 }, { hostId: '2', points: 90 }] } });
  assert.deepEqual(r.file.data.battle.teams.map((t) => [t.name, t.score]), [['Moi', 40], ['Rival', 90]]);
  r.engine.stop();
});

test('commande : variables, cooldown, droits et plateforme', async () => {
  const r = rig('ultimate');
  const replies = [];
  r.engine.connectors.set('a', fakeConn((t) => replies.push(t)));
  r.file.data.commands.push({ id: 'k', trigger: '!salut', aliases: ['!yo'], enabled: true, perm: 'all', cooldown: 30, userCooldown: 0, platforms: ['twitch'], replyTo: 'origin', response: 'Salut {user}, {args} sur {platform}', perPlatform: {}, actions: [], uses: 0 });
  r.file.data.commands.push({ id: 'm', trigger: '!mod', enabled: true, perm: 'mod', cooldown: 0, userCooldown: 0, platforms: ['twitch'], replyTo: 'origin', response: 'ok mod', perPlatform: {}, actions: [], uses: 0 });
  r.engine.handle(r.ev('chat', { text: '!SALUT tout le monde' }));
  r.engine.handle(r.ev('chat', { text: '!salut encore' }));
  r.engine.handle(r.ev('chat', { text: '!yo', platform: 'tiktok' }));
  r.engine.handle(r.ev('chat', { text: '!mod' }));
  r.engine.handle(r.ev('chat', { text: '!mod', user: { id: 'x', display: 'Mod', mod: true } }));
  await new Promise((d) => setTimeout(d, 20));
  assert.deepEqual(replies, ['Salut Lena, tout le monde sur Twitch', 'ok mod']);
  r.engine.stop();
});

test('commande : réponse sur toutes les chaînes réservée à ULTIMATE', async () => {
  const check = async (role) => {
    const r = rig(role);
    const out = [];
    r.engine.connectors.set('a', fakeConn(() => out.push('a')));
    r.engine.connectors.set('b', fakeConn(() => out.push('b')));
    r.file.data.commands = [{ id: 'k', trigger: '!x', enabled: true, perm: 'all', cooldown: 0, userCooldown: 0, platforms: ['twitch'], replyTo: 'all', response: 'hop', perPlatform: {}, actions: [], uses: 0 }];
    r.engine.handle(r.ev('chat', { text: '!x' }));
    await new Promise((d) => setTimeout(d, 20));
    r.engine.stop();
    return out.length;
  };
  assert.equal(await check('ultimate'), 2);
  assert.equal(await check('free'), 1);
});

test('manette redessinée : seules les anciennes finitions transparentes changent', () => {
  const r = rig('ultimate');
  const pads = [
    { id: 'a', type: 'gamepad', name: 'A', settings: { finish: { shell: { alpha: 22 } }, colorway: 'bleu' } },
    { id: 'b', type: 'gamepad', name: 'B', settings: { finish: { shell: { alpha: 100, c1: '#123456' } }, colorway: 'rouge' } },
  ];
  r.file.data.overlays.push(...pads);
  r.file.data.settings.designRev = 3;
  r.engine.migrateDesign();
  r.engine.stop();
  assert.equal(pads[0].settings.finish.shell.alpha, 100);
  assert.equal(pads[0].settings.colorway, 'fume');
  assert.equal(pads[1].settings.finish.shell.c1, '#123456', 'un réglage personnel reste');
  assert.equal(r.file.data.settings.designRev, 4);
});

test('sans compte Spotify, les demandes attendent dans une liste', async () => {
  const r = rig('ultimate');
  const replies = [];
  r.engine.spotify.connected = false;
  r.engine.connectors.set('a', fakeConn((t) => replies.push(t)));
  Object.assign(r.file.data.spotify.requests, { enabled: true, cooldown: 0, maxPerUser: 1, blocked: ['interdit'] });
  r.engine.handle(r.ev('chat', { text: '!sr' }));
  r.engine.handle(r.ev('chat', { text: '!sr un titre interdit' }));
  r.engine.handle(r.ev('chat', { text: '!sr daft punk' }));
  r.engine.handle(r.ev('chat', { text: '!sr encore une' }));
  await new Promise((d) => setTimeout(d, 20));
  r.engine.stop();
  const list = r.file.data.spotify.wishlist;
  assert.equal(list.length, 1);
  assert.equal(list[0].query, 'daft punk');
  assert.equal(list[0].user, 'Lena');
  assert.match(replies.join('|'), /suivi du titre/);
  assert.match(replies.join('|'), /pas autorisé/);
  assert.match(replies.join('|'), /daft punk noté/);
  assert.match(replies.join('|'), /déjà des demandes/);
});

test('demande de musique : ULTIMATE seulement', async () => {
  const run = async (role) => {
    const r = rig(role);
    const replies = [];
    r.engine.connectors.set('a', fakeConn((t) => replies.push(t)));
    r.file.data.spotify.requests.enabled = true;
    r.engine.handle(r.ev('chat', { text: '!sr daft punk' }));
    await new Promise((d) => setTimeout(d, 20));
    r.engine.stop();
    return replies;
  };
  assert.match((await run('ultimate'))[0], /daft punk de Lena ajouté/);
  assert.deepEqual(await run('free'), []);
});

test('déclencheur : un cadeau précis lance ses actions', () => {
  const r = rig('ultimate');
  const c = r.file.data.tools.counters[0];
  r.file.data.triggers.push({ id: 't', enabled: true, cooldown: 0, on: { type: 'gift', platforms: ['tiktok'], minAmount: 0, giftId: 'rose' }, actions: [{ type: 'counter', counterId: c.id, step: 2 }] });
  r.engine.handle(r.ev('gift', { platform: 'tiktok', amount: 1, value: 1, gift: { id: 'rose', name: 'Rose' } }));
  r.engine.handle(r.ev('gift', { platform: 'tiktok', amount: 1, value: 1, gift: { id: 'lion', name: 'Lion' } }));
  assert.equal(c.value, 2);
  r.engine.stop();
});

test('minuteur subathon : chaque soutien ajoute du temps', () => {
  const r = rig('ultimate');
  const t = r.file.data.tools.timers[0];
  t.subathon.enabled = true;
  r.engine.controlTimer(t.id, 'start');
  const before = t.endsAt;
  r.engine.handle(r.ev('sub'));
  r.engine.handle(r.ev('follow'));
  assert.equal(t.endsAt - before, 330000);
  r.engine.stop();
});

test('sondage multi-plateformes : une voix par personne', () => {
  const r = rig('ultimate');
  r.engine.startPoll({ question: 'Q', options: ['Oui', 'Non'], duration: 0 });
  r.engine.handle(r.ev('chat', { text: '1' }));
  r.engine.handle(r.ev('chat', { text: '2' }));
  r.engine.handle(r.ev('chat', { text: 'oui', platform: 'tiktok' }));
  r.engine.handle(r.ev('chat', { text: 'Non', platform: 'youtube', user: { id: 'y', display: 'Y' } }));
  assert.deepEqual(r.engine.pollView().counts, [1, 2]);
  r.engine.stop();
});

test('giveaway : inscription unique, tirage parmi les inscrits, droits', () => {
  const r = rig('ultimate');
  r.engine.giveawayControl('open', { keyword: '!go' });
  r.engine.handle(r.ev('chat', { text: '!go' }));
  r.engine.handle(r.ev('chat', { text: '!go' }));
  r.engine.handle(r.ev('chat', { text: '!go', user: { id: 'b', display: 'B' }, platform: 'tiktok' }));
  const g = r.file.data.tools.giveaway;
  assert.equal(g.entrants.length, 2);
  r.engine.giveawayControl('draw');
  assert.ok(['Lena', 'B'].includes(g.winner.name));
  const first = g.winner.key;
  r.engine.giveawayControl('draw');
  assert.notEqual(g.winner.key, first, 'un second tirage donne quelqu\'un d\'autre');
  r.engine.stop();
  const free = rig();
  assert.throws(() => free.engine.giveawayControl('open'), /PRO/);
  free.engine.stop();
});

test('les essais n\'entrent jamais dans les stats', () => {
  const r = rig();
  r.engine.simulate('gift', 'tiktok');
  r.engine.handle(r.ev('follow'));
  const day = Object.values(r.stats.file.data.days)[0];
  assert.deepEqual(Object.keys(day), ['twitch']);
  assert.equal(day.twitch.follow, 1);
  r.engine.stop();
});

test('stats : historique limité en FREE, complet en ULTIMATE', () => {
  const r = rig();
  const d = r.stats.file.data.days;
  d['2020-01-01'] = { twitch: { follow: 9 } };
  r.engine.handle(r.ev('follow'));
  assert.equal(r.stats.report(7).series.length, 1);
  assert.equal(r.stats.report(7).hidden, 1);
  assert.equal(r.stats.report(-1).series.length, 2);
  assert.match(r.stats.csv(-1), /2020-01-01;twitch/);
  r.engine.stop();
});

test('un lien d\'overlay gratuit ne sert jamais un thème ULTIMATE ni du CSS', () => {
  const run = (role) => {
    const r = rig(role);
    const o = { id: 'o', type: 'spotify', name: 'S', settings: { ...overlayDefaults('spotify'), theme: 'cassette', reactive: true, customCss: 'body{}' } };
    const out = r.engine.effectiveSettings(o);
    const init = r.engine.overlayInit(o);
    r.engine.stop();
    return [out.theme, out.reactive, out.customCss, init.watermark];
  };
  assert.deepEqual(run('free'), ['capsule', false, '', true]);
  assert.deepEqual(run('ultimate'), ['cassette', true, 'body{}', false]);
});

test('une licence expirée laisse les chaînes en plus à l\'arrêt, sans les supprimer', () => {
  const r = rig();
  r.file.data.accounts = [{ id: '1', platform: 'tiktok', username: 'a' }, { id: '2', platform: 'tiktok', username: 'b' }, { id: '3', platform: 'twitch' }];
  assert.deepEqual(r.engine.usableAccounts().map((a) => a.id), ['1', '3']);
  r.engine.startAccount(r.file.data.accounts[1]);
  assert.equal(r.engine.status['2'].state, 'locked');
  assert.equal(r.file.data.accounts.length, 3);
  r.engine.stop();
});

test('TTS : filtres, longueur, mots bloqués et attente par viewer', () => {
  assert.equal(filterText('regarde https://site.fr vite', {}), 'regarde lien vite');
  assert.equal(filterText('wooooooooow', {}), 'wooow');
  assert.equal(filterText('salut 😀', {}), 'salut');
  assert.equal(filterText('un gros mot ici', { blocked: ['gros mot'] }), '');
  assert.equal(filterText('abcdef', { maxLength: 3 }), 'abc');
  assert.equal(renderTemplate('{user} : {inconnu}', { user: 'A' }), 'A : {inconnu}');
  const r = rig();
  Object.assign(r.file.data.tts, { enabled: true, cooldown: 10 });
  assert.equal(r.tts.say({ text: 'un', user: { id: '1', display: 'A' }, ev: { platform: 'twitch' } }), true);
  assert.equal(r.tts.say({ text: 'deux', user: { id: '1', display: 'A' }, ev: { platform: 'twitch' } }), false);
  assert.equal(r.tts.say({ text: 'trois', user: { id: '2', display: 'B' }, ev: { platform: 'twitch' } }), true);
  r.tts.done(r.tts.current.id);
  clearTimeout(r.tts.guard);
  r.tts.done(r.tts.current?.id);
  clearTimeout(r.tts.guard);
  r.engine.stop();
});

test('Gift Tracker : total, top gift, top streak et classements', () => {
  const r = rig();
  const gift = (user, id, name, count, cost) => r.engine.handle(r.ev('gift', { platform: 'tiktok', user: { id: user, name: user, display: user }, amount: count, value: count * cost, gift: { id, name, cost, image: '' } }));
  gift('a', '1', 'Rose', 50, 1);
  gift('b', '2', 'Lion', 1, 29999);
  gift('a', '1', 'Rose', 10, 1);
  r.engine.handle(r.ev('like', { platform: 'tiktok', amount: 300, total: 300, user: { id: 'c', name: 'c', display: 'c' } }));
  const v = r.viewers.giftView();
  assert.equal(v.coins, 30059);
  assert.equal(v.count, 61);
  assert.equal(v.byGift[0].name, 'Lion');
  assert.equal(v.byGift[1].count, 60);
  assert.equal(v.topGift.user, 'b');
  assert.deepEqual([v.topStreak.user, v.topStreak.count], ['a', 50]);
  assert.equal(r.viewers.board('coins')[0].name, 'b');
  assert.equal(r.viewers.board('likes')[0].name, 'c');
  r.engine.stop();
});

test('les essais restent hors du cumul des spectateurs', () => {
  const r = rig();
  r.engine.simulate('gift', 'tiktok');
  assert.equal(Object.keys(r.viewers.file.data.list).length, 0);
  assert.equal(r.viewers.board('coins').length, 1);
  r.engine.stop();
});

test('Follow = Rank : un rang à la première fois, et pas à chaque follow', () => {
  const r = rig();
  r.engine.handle(r.ev('follow'));
  r.engine.handle(r.ev('follow'));
  const cards = r.sent.filter((x) => x.m.t === 'rank');
  assert.equal(cards.length, 1);
  // Le rang tiré vient des rangs du jeu choisi (pas forcément de la liste « Autre jeu »).
  assert.ok(r.engine.games.rankById(cards[0].m.card.rank.id));
  assert.equal(r.viewers.file.data.list['twitch:u1'].rank, cards[0].m.card.rank.id);
  r.engine.stop();
});

test('rangs par points : le rang suit le total', () => {
  const r = rig();
  r.file.data.ranks.mode = 'points';
  r.file.data.ranks.game = 'custom';
  assert.equal(r.engine.games.rankForPoints(0).id, 'bronze');
  assert.equal(r.engine.games.rankForPoints(700).id, 'or');
  assert.equal(r.engine.games.rankForPoints(99999).id, 'legende');
  // Avec un vrai jeu, ce sont ses rangs qui montent avec les points (seuils 0, 100, 200, 400…).
  r.file.data.ranks.game = 'valorant';
  const pool = r.engine.games.rankPool(true);
  assert.equal(r.engine.games.rankForPoints(0).id, pool[0].id);
  assert.equal(r.engine.games.rankForPoints(150).id, pool[1].id);
  assert.equal(r.engine.games.rankForPoints(450).id, pool[3].id);
  r.engine.stop();
});

test('points et récompenses : gagner, consulter, dépenser', async () => {
  const r = rig();
  const replies = [];
  r.engine.connectors.set('a', fakeConn((t) => replies.push(t)));
  r.file.data.rewards.list.push({ id: 'w', name: 'Hydrate', command: '!eau', cost: 100, enabled: true, actions: [{ type: 'sound', sound: 'pop' }] });
  r.engine.handle(r.ev('chat', { text: '!eau' }));
  r.engine.handle(r.ev('bits', { amount: 300 }));
  assert.equal(r.viewers.points(r.ev('chat')), 301);
  r.engine.handle(r.ev('chat', { text: '!points' }));
  r.engine.handle(r.ev('chat', { text: '!eau' }));
  await new Promise((d) => setTimeout(d, 20));
  assert.match(replies[0], /il te faut 100 points/);
  assert.match(replies[1], /30\d points/);
  assert.match(replies[2], /Lena achète Hydrate/);
  assert.equal(r.sounds.length, 1);
  assert.ok(r.viewers.points(r.ev('chat')) < 210);
  r.engine.stop();
});

test('Chat Battle : inscription, combat jusqu\'au dernier survivant, gain de points', async () => {
  const r = rig();
  const a = r.file.data.arena;
  a.speed = 1;
  a.lobby = 60;
  r.engine.games.arenaOpen();
  r.engine.handle(r.ev('chat', { text: '!fight', user: { id: 'x', display: 'Xavier', name: 'x' } }));
  r.engine.handle(r.ev('chat', { text: '!fight', user: { id: 'x', display: 'Xavier', name: 'x' } }));
  r.engine.handle(r.ev('chat', { text: '!fight', user: { id: 'y', display: 'Yvan', name: 'y' } }));
  assert.equal(a.fighters.length, 2);
  r.engine.games.arenaBots(2);
  r.engine.games.arenaStart();
  assert.equal(a.status, 'fight');
  for (let i = 0; i < 400 && a.status === 'fight'; i += 1) await new Promise((d) => setTimeout(d, 3));
  assert.equal(a.status, 'ended');
  assert.equal(a.fighters.filter((f) => f.alive).length, 1);
  assert.ok(a.winner.name);
  r.engine.stop();
});

test('Chat Battle : trop peu de combattants annule le combat', () => {
  const r = rig();
  r.engine.games.arenaOpen();
  r.engine.games.arenaStart();
  assert.equal(r.file.data.arena.status, 'idle');
  r.engine.stop();
});

test('Boss Battle : dégâts par type, classement, victoire et boss suivant', () => {
  const r = rig();
  const b = r.file.data.boss;
  b.baseHp = 1000;
  b.autoNext = false;
  r.engine.games.bossStart();
  r.engine.handle(r.ev('chat', { text: '!hit' }));
  r.engine.handle(r.ev('chat', { text: 'salut' }));
  r.engine.handle(r.ev('bits', { amount: 100 }));
  assert.equal(b.hp, 1000 - 5 - 1 - 1 - 100);
  assert.equal(b.players[0].name, 'Lena');
  r.engine.handle(r.ev('superchat', { value: 100, money: '100 €', platform: 'youtube' }));
  assert.equal(b.status, 'won');
  assert.equal(b.hp, 0);
  r.engine.stop();
});

test('Boss Battle : le temps écoulé donne la défaite', () => {
  const r = rig();
  r.engine.games.bossStart({ duration: 100 });
  r.file.data.boss.endsAt = Date.now() - 1;
  r.engine.games.bossTick();
  assert.equal(r.file.data.boss.status, 'lost');
  r.engine.stop();
});

test('rang en jeu : un modérateur le met à jour depuis le chat, pas un viewer', async () => {
  const r = rig();
  r.engine.handle(r.ev('chat', { text: '!rank 2v2 diamant 2 1050' }));
  const p = r.engine.profile('rocketleague').modes['2v2'];
  assert.equal(p.tier, 'bronze');
  r.engine.handle(r.ev('chat', { text: '!rank 2v2 diamant 2 1050', user: { id: 'm', display: 'Mod', mod: true } }));
  assert.deepEqual([p.tier, p.division, p.mmr], ['diamant', 2, 1050]);
  r.engine.handle(r.ev('chat', { text: '!rank 2v2 grand champion 3 1600', user: { id: 'm', display: 'Mod', mod: true } }));
  assert.deepEqual([p.tier, p.division, p.mmr], ['grand-champion', 3, 1600]);
  r.engine.stop();
});

test('touches simulées : coupées par défaut, puis limitées à dix par seconde', () => {
  const r = rig();
  r.engine.runAction({ type: 'key', key: 'F5' }, r.ev('gift'));
  assert.equal(r.keys.length, 0);
  r.file.data.keys.enabled = true;
  for (let i = 0; i < 15; i += 1) r.engine.runAction({ type: 'key', key: 'F5' }, r.ev('gift'));
  assert.equal(r.keys.length, 10);
  r.engine.stop();
});

test('webhook sortant : ULTIMATE, et les textes du chat sont échappés', async () => {
  const real = global.fetch;
  const calls = [];
  global.fetch = async (u, o) => { calls.push([u, o]); return { ok: true }; };
  const r = rig('ultimate');
  const ev = r.ev('chat', { text: 'a"b' });
  await r.engine.callWebhook({ url: 'https://x.test/?m={text}', body: '{"msg":"{text}"}' }, ev, r.engine.commandVars(ev, '', null));
  assert.equal(calls[0][0], 'https://x.test/?m=a%22b');
  assert.equal(JSON.parse(calls[0][1].body).msg, 'a"b');
  r.engine.stop();
  const f = rig();
  await f.engine.callWebhook({ url: 'https://x.test/' }, f.ev('chat'), {});
  assert.equal(calls.length, 1);
  f.engine.stop();
  global.fetch = real;
});

test('webhook entrant : lance seulement un déclencheur de ce type', () => {
  const r = rig('ultimate');
  const c = r.file.data.tools.counters[0];
  r.file.data.triggers.push({ id: 'h', enabled: true, on: { type: 'webhook' }, actions: [{ type: 'counter', counterId: c.id, step: 1 }] });
  r.file.data.triggers.push({ id: 'n', enabled: true, on: { type: 'follow' }, actions: [{ type: 'counter', counterId: c.id, step: 1 }] });
  assert.equal(r.engine.fireHook('h'), true);
  assert.equal(r.engine.fireHook('n'), false);
  assert.equal(c.value, 1);
  r.engine.stop();
});

test('événement à intervalle : se lance au bon moment', () => {
  const r = rig();
  const c = r.file.data.tools.counters[0];
  const t = { id: 'i', enabled: true, on: { type: 'interval', minutes: 10 }, actions: [{ type: 'counter', counterId: c.id, step: 1 }] };
  r.file.data.triggers.push(t);
  r.engine.runIntervals();
  assert.equal(c.value, 0);
  t.lastRun = Date.now() - 11 * 60000;
  r.engine.runIntervals();
  assert.equal(c.value, 1);
  r.engine.stop();
});

test('TTS : liste noire, liste blanche et rôle minimum', () => {
  const r = rig();
  Object.assign(r.file.data.tts, { enabled: true, cooldown: 0, perm: 'sub', blockUsers: ['troll'], allowUsers: ['ami'] });
  const say = (user) => r.tts.say({ text: 'bonjour', user, ev: { platform: 'twitch' } });
  assert.equal(say({ id: '1', name: 'Troll', display: 'Troll', sub: true }), false);
  assert.equal(say({ id: '2', name: 'inconnu', display: 'Inconnu' }), false);
  assert.equal(say({ id: '3', name: 'ami', display: 'Ami' }), true);
  assert.equal(say({ id: '4', name: 'abo', display: 'Abo', sub: true }), true);
  clearTimeout(r.tts.guard);
  r.engine.stop();
});

test('TTS : une voix par langue en FREE, toutes en ULTIMATE', () => {
  const voices = [{ id: 'a', lang: 'fr-FR' }, { id: 'b', lang: 'fr-FR' }, { id: 'c', lang: 'en-US' }];
  const build = (role) => { const r = rig(role); r.tts.getVoices = () => voices; r.engine.stop(); return r; };
  const free = build('free');
  assert.deepEqual(free.tts.allowedVoices().map((v) => v.id), ['a', 'c']);
  assert.equal(free.tts.voiceFor('b'), '');
  assert.equal(free.tts.voiceFor('a'), 'a');
  const pro = build('ultimate');
  assert.equal(pro.tts.allowedVoices().length, 3);
  assert.equal(pro.tts.voiceFor('b'), 'b');
});

test('overlays personnalisés : deux emplacements en FREE, sans limite en PRO', () => {
  const r = rig();
  const mk = (id) => ({ id, type: 'custom', name: id, settings: { elements: [{ kind: 'text' }] } });
  r.file.data.overlays.push(mk('o1'), mk('o2'), mk('o3'));
  assert.equal(r.engine.effectiveSettings(r.file.data.overlays.at(-2)).elements.length, 1);
  assert.equal(r.engine.effectiveSettings(r.file.data.overlays.at(-1)).elements.length, 0);
  assert.equal(r.license.features().customOverlays, 2);
  r.engine.stop();
  const p = rig('pro');
  assert.equal(p.license.features().customOverlays, -1);
  p.engine.stop();
});

test('thème de jeu : les couleurs passent sur tous les overlays', () => {
  const r = rig();
  r.engine.applyTheme('ambre');
  const alerts = r.file.data.overlays.find((o) => o.type === 'alerts');
  assert.equal(alerts.settings.accent, '#F3D38A');
  assert.equal(alerts.settings.font, 'onest');
  assert.throws(() => r.engine.applyTheme('rien'));
  r.engine.stop();
});

test('les messages du chat ne lancent jamais une commande système', () => {
  const r = rig();
  const out = renderTemplate('{user}', { user: '$(rm -rf /) {text}' });
  assert.equal(out, '$(rm -rf /) {text}');
  r.engine.stop();
});

test('file d\'attente : !join, doublon refusé, !quitter, appeler le suivant', () => {
  const { engine, sent, ev } = rig();
  engine.handle(ev('chat', { text: '!join' }));
  engine.handle(ev('chat', { text: '!join' }));
  engine.handle(ev('chat', { text: '!join', user: { id: 'u2', name: 'nolan', display: 'Nolan' } }));
  let q = engine.queueView();
  assert.deepEqual(q.list.map((x) => x.name), ['Lena', 'Nolan']);
  engine.handle(ev('chat', { text: '!quitter' }));
  assert.deepEqual(engine.queueView().list.map((x) => x.name), ['Nolan']);
  engine.queueControl('next');
  q = engine.queueView();
  assert.equal(q.current.name, 'Nolan');
  assert.equal(q.list.length, 0);
  assert.ok(sent.some((x) => x.m.t === 'queue' && x.t === 'queue'));
  engine.stop();
});

test('un thème peut ne s\'appliquer qu\'à un overlay, effets compris', () => {
  const { engine, file } = rig();
  const chat = file.data.overlays.find((o) => o.type === 'chat');
  const goal = file.data.overlays.find((o) => o.type === 'goal');
  const before = goal.settings.accent;
  engine.applyTheme('neon', chat.id);
  assert.equal(chat.settings.fxGlow, 14);
  assert.equal(chat.settings.look, 'neon');
  assert.equal(goal.settings.accent, before);
  engine.stop();
});

test('les cadeaux partent aussi vers le pot, les émojis et le feu d\'artifice', () => {
  const { engine, sent, ev } = rig();
  engine.handle(ev('gift', { gift: { name: 'Rose', image: 'http://r' }, amount: 3, value: 3 }));
  const to = sent.find((x) => x.m.t === 'ev').t;
  for (const t of ['coinjar', 'emojify', 'firework']) assert.ok(to.includes(t));
  engine.stop();
});

test('Un module en erreur ne fait jamais perdre un message du chat', () => {
  const { engine, sent, ev, viewers, stats } = rig();
  viewers.record = () => { throw new Error('pseudo bizarre'); };
  stats.record = () => { throw new Error('stats cassées'); };
  engine.welcome = () => { throw new Error('bienvenue cassée'); };
  engine.handle(ev('chat', { id: 'x1', text: 'tu me vois ?', user: { id: 'u9', name: 'nouveau', display: '' } }));
  const out = sent.filter((s) => s.m.t === 'ev' && s.m.ev.id === 'x1');
  assert.equal(out.length, 1);
  assert.ok(out[0].t.includes('dock') && out[0].t.includes('chat'));
  assert.equal(engine.mainFeed.at(-1).text, 'tu me vois ?');
});

test('Chaque overlay d\'alertes ne montre que ses événements et ses plateformes, avec sa propre file', () => {
  const { engine, file, ev } = rig();
  const sent = [];
  engine.server.broadcast = (m, t, filter) => sent.push({ m, t, filter });
  const main = file.data.overlays.find((o) => o.type === 'alerts');
  const gifts = { id: 'oGifts', type: 'alerts', enabled: true, settings: { ...overlayDefaults('alerts'), onlyEvents: ['gift'], onlyPlatforms: ['tiktok'] } };
  file.data.overlays.push(gifts);
  Object.assign(file.data.alerts.rules.find((r) => r.type === 'gift'), { enabled: true });
  engine.handle(ev('follow', { platform: 'twitch' }));
  engine.handle(ev('gift', { platform: 'tiktok', amount: 1, value: 1, gift: { id: '1', name: 'Rose' } }));
  const who = (m) => sent.filter((x) => x.m.t === 'alert' && x.m.alert.type === m).map((x) => [main.id, gifts.id].filter((id) => x.filter({ overlayId: id })));
  // Le suivi Twitch va seulement à l'overlay sans filtre ; le cadeau part tout de suite sur l'overlay « cadeaux ».
  assert.deepEqual(who('follow'), [[main.id]]);
  assert.deepEqual(who('gift'), [[gifts.id]]);
  assert.equal(engine.alertQueue.length, 1, 'le cadeau attend son tour sur l\'overlay sans filtre');
  engine.skipAlert();
  assert.deepEqual(who('gift'), [[gifts.id], [main.id]]);
  engine.stop();
});

test('Menu des pièces : lignes nettoyées, image du cadeau du même prix ou du cadeau choisi', () => {
  const { engine, file } = rig();
  const { cleanMenuRows } = require('../src/shared/overlay-schema');
  const rows = cleanMenuRows([{ id: 'a', coins: '30', text: 'Son au choix', emoji: '🎵' }, { coins: -5, text: 'x'.repeat(200), color: 'rouge' }, null]);
  assert.deepEqual(rows.map((r) => [r.coins, r.text.length, r.color]), [[30, 12, ''], [0, 90, ''], [0, 0, '']]);
  engine.gifts = [{ id: 1, name: 'Rose', cost: 1, image: 'https://x/rose.png' }, { id: 2, name: 'Donut', cost: 30, image: 'https://x/donut.png' }, { id: 3, name: 'Galaxie', cost: 1000, image: 'https://x/galaxy.png' }];
  const o = engine.addOverlay('coinmenu');
  o.settings.rows = [{ id: 'r1', coins: 1, text: 'Pseudo', emoji: '👋', gift: '' }, { id: 'r2', coins: 500, text: 'Défi', emoji: '🔥', gift: '3' }, { id: 'r3', coins: 7, text: 'Rien', emoji: '', gift: '' }];
  o.settings.onlyPlatforms = ['tiktok', 'inconnue'];
  const st = engine.effectiveSettings(o);
  assert.deepEqual(st.onlyPlatforms, ['tiktok']);
  const data = engine.overlayData(o);
  assert.equal(data.gifts.r1.name, 'Rose');
  assert.equal(data.gifts.r2.name, 'Galaxie', 'le cadeau choisi passe avant le prix');
  assert.equal(data.gifts.r3, undefined);
  // Deux menus n'ont jamais les mêmes lignes en mémoire.
  const other = engine.addOverlay('coinmenu');
  assert.notEqual(other.settings.rows, file.data.overlays.find((x) => x.type === 'coinmenu' && x !== other).settings.rows);
  engine.stop();
});

test('Les filtres d\'overlay : un événement passe selon sa plateforme et son type', () => {
  const { passesFilter, OVERLAY_TYPES } = require('../src/shared/overlay-schema');
  assert.equal(passesFilter({}, 'twitch', 'follow'), true);
  assert.equal(passesFilter({ onlyPlatforms: ['tiktok'] }, 'twitch', 'follow'), false);
  assert.equal(passesFilter({ onlyEvents: ['gift'] }, 'tiktok', 'giftstreak'), true, 'un combo en cours compte comme un cadeau');
  assert.equal(passesFilter({ onlyEvents: ['gift'] }, 'tiktok', 'custom'), true, 'les alertes d\'automatisation passent toujours');
  assert.equal(passesFilter({ onlyEvents: ['follow', 'share'] }, 'tiktok', 'like'), false);
  // Tous les overlays qui montrent des événements en direct proposent les filtres.
  for (const t of ['alerts', 'chat', 'ticker', 'giftfeed', 'webcam', 'coinjar', 'emojify', 'firework', 'avatars', 'giftcannon', 'likefountain', 'welcome', 'coinmenu']) {
    assert.ok(OVERLAY_TYPES[t].fields.some((f) => f.key === 'onlyPlatforms'), t);
  }
  assert.ok(OVERLAY_TYPES.alerts.fields.find((f) => f.key === 'onlyEvents').options.some((o) => o.value === 'share'));
});

test('Décor et forme des cartes : nettoyés, envoyés à l\'overlay avec les valeurs du live si besoin', () => {
  const { engine } = rig();
  const { cleanDecor, overlaySize, OVERLAY_TYPES } = require('../src/shared/overlay-schema');
  const d = cleanDecor([{ kind: 'shape', shape: 'etoile', x: '12', w: 99999, fill: 'url(javascript:x)', id: 'a"b' }, { kind: 'iframe' }, { kind: 'text', text: '{viewers} vues', layer: 'front' }]);
  assert.equal(d.length, 2);
  assert.deepEqual([d[0].shape, d[0].x, d[0].w, d[0].fill, d[0].id, d[1].layer], ['etoile', 12, 8000, '#171230', 'ab', 'front']);
  // Tous les overlays ont un décor, sauf ceux qu'on compose déjà à la main.
  assert.ok(OVERLAY_TYPES.alerts.fields.some((f) => f.type === 'decor'));
  assert.ok(!OVERLAY_TYPES.custom.fields.some((f) => f.type === 'decor'));
  assert.equal(OVERLAY_TYPES.chat.skin, '.msg');
  assert.deepEqual(overlaySize({ type: 'alerts', settings: { canvas: '1080x1920' } }), [1080, 1920]);
  assert.deepEqual(overlaySize({ type: 'alerts', settings: { canvas: 'perso', canvasW: 50, canvasH: 9000 } }), [120, 2160]);
  const o = engine.addOverlay('goal');
  o.settings.decor = [{ kind: 'text', text: '{viewers} vues', x: 0, y: 0, w: 200, h: 40 }];
  o.settings.skShape = 'hexa';
  const init = engine.overlayInit(o);
  assert.equal(init.overlay.skin, '.goal');
  assert.equal(init.overlay.settings.decor[0].text, '{viewers} vues');
  assert.ok(init.data.vars, 'le décor qui affiche {viewers} reçoit les valeurs du live');
  engine.stop();
});

test('Disposition libre : chaque élément de la carte d\'alerte à sa place, et par type d\'alerte', async () => {
  const { engine } = rig();
  const { cleanLayout, PARTS } = require('../src/shared/overlay-schema');
  const path = require('path');
  const { pathToFileURL } = require('url');
  const { layoutCss, skinCss } = await import(pathToFileURL(path.join(__dirname, '../src/overlays/style-gen.js')).href);
  const raw = { mode: 'libre', all: { parts: { visuel: { show: false }, pseudo: { x: 30, y: 10, size: 48, color: 'red' } } }, kinds: { follow: { w: 400, parts: { visuel: { show: true, x: 5 } } }, nope: { w: 1 } } };
  const L = cleanLayout('alerts', raw);
  assert.equal(L.all.w, PARTS.alerts.size[0], 'la taille de départ complète ce qui manque');
  assert.equal(L.all.parts.pseudo.color, '', 'une couleur invalide est ignorée');
  assert.deepEqual(Object.keys(L.kinds), ['follow']);
  assert.equal(L.kinds.follow.parts.pseudo.x, 30, 'un type reprend la disposition commune puis la change');
  const o = engine.addOverlay('alerts');
  o.settings.layout = raw;
  const init = engine.overlayInit(o);
  assert.equal(init.overlay.parts.card, '.al');
  const css = layoutCss(init.overlay.parts, init.overlay.settings.layout);
  assert.match(css, /#root \.al \.al-vis \{ display: none !important; \}/);
  assert.match(css, /#root \.al\[data-kind="follow"\] \.al-vis \{[^}]*display: grid !important/, 'le suivi remontre l\'image cachée ailleurs');
  assert.match(css, /#root \.al \.al-name \{[^}]*left: 30px !important; top: 10px !important[^}]*font-size: 48px/);
  assert.equal(layoutCss(init.overlay.parts, { ...init.overlay.settings.layout, mode: 'auto' }), '');
  assert.match(skinCss('.msg', { skShape: 'pilule', skFill: 'uni', skColor1: '#112233', skAlpha: 50 }), /#root \.msg \{ border-radius: 999px !important; background: rgba\(17,34,51,0.5\) !important/);
  engine.stop();
});

test('Disposition libre sur tous les overlays : relevé, réglages par élément et ajouts dans la carte', async () => {
  const { engine } = rig();
  const { cleanLayout, PARTS, OVERLAY_TYPES, decorNeedsVars } = require('../src/shared/overlay-schema');
  const path = require('path');
  const { pathToFileURL } = require('url');
  const { layoutCss } = await import(pathToFileURL(path.join(__dirname, '../src/overlays/style-gen.js')).href);
  assert.ok(Object.keys(PARTS).length >= 35, 'la plupart des overlays ont leurs éléments');
  for (const [type, d] of Object.entries(PARTS)) {
    assert.ok(OVERLAY_TYPES[type], `${type} existe`);
    assert.ok(OVERLAY_TYPES[type].fields.some((f) => f.key === 'layout' && f.tab === 'layout'), `${type} a l'onglet Disposition`);
    assert.equal(new Set(d.items.map((it) => it.key)).size, d.items.length, `${type} : clés uniques`);
  }
  assert.ok(!OVERLAY_TYPES.firework.parts && !OVERLAY_TYPES.custom.parts, 'les effets et l\'éditeur libre n\'en ont pas');
  // Sans disposition relevée, le mode libre ne s'applique pas encore.
  assert.equal(cleanLayout('chat', { mode: 'libre' }).mode, 'auto');
  const raw = {
    mode: 'libre',
    all: {
      w: 380, h: 60,
      parts: { texte: { x: 60, y: 24, w: 300, size: 18, shadow: true, upper: false, lh: 0, nowrap: true, bg: '#112233', bgAlpha: 40, radius: 10, stroke: 2, strokeColor: '#ff0000' }, photo: { x: 8, y: 8, w: 40, h: 40, z: 3 } },
      extras: [{ id: 'a1', kind: 'shape', x: 0, y: 0, w: 380, h: 4, fill: '#FF3D71' }, { id: 'a2', kind: 'text', text: 'Merci {entete} !', x: 10, y: 40, w: 200, h: 20 }, { kind: 'virus' }],
    },
  };
  const L = cleanLayout('chat', raw);
  assert.equal(L.mode, 'libre');
  assert.deepEqual(Object.keys(L.all.parts).sort(), ['photo', 'texte'], 'seuls les éléments relevés sont gardés');
  const t = L.all.parts.texte;
  assert.equal(t.shadow, 'forte', 'l\'ancienne ombre devient « forte »');
  assert.equal(t.upper, false);
  assert.equal(L.all.parts.photo.upper, null, 'majuscules : comme le style par défaut');
  assert.equal(t.lh, 0, 'interligne automatique gardé');
  assert.equal(L.all.extras.length, 2, 'un ajout inconnu est retiré');
  const o = engine.addOverlay('chat');
  o.settings.layout = raw;
  const init = engine.overlayInit(o);
  assert.equal(init.overlay.parts.grow, true);
  const css = layoutCss(init.overlay.parts, init.overlay.settings.layout);
  assert.match(css, /#root \.msg \{[^}]*min-height: 60px !important; height: auto !important/, 'la bulle de chat grandit avec le message');
  assert.match(css, /#root \.msg \.txt \{[^}]*white-space: nowrap[^}]*text-transform: none[^}]*-webkit-text-stroke: 2px #ff0000[^}]*background: rgba\(17,34,51,0.4\)[^}]*border-radius: 10px/);
  assert.doesNotMatch(css, /\.txt \{[^}]*justify-content/, 'aligné à gauche : rien à pousser');
  assert.match(css, /#root \.msg \.cx-av \{[^}]*z-index: 3/);
  assert.ok(decorNeedsVars({ layout: L }), 'un texte ajouté avec {…} reçoit les valeurs du live');
  const cam = layoutCss({ ...PARTS.webcam, items: PARTS.webcam.items }, { mode: 'libre', all: { w: 100, h: 100, parts: { direct: { x: 1, y: 2, w: 50 } } } });
  assert.doesNotMatch(cam.split('\n')[0], /position: relative|width: 100px/, 'le cadre webcam garde sa place et sa taille');
  engine.stop();
});

test('modération : masquer, exclure, bannir, débloquer, et ce que fait la plateforme', async () => {
  const r = rig();
  const calls = [];
  const acc = { id: 'a', platform: 'twitch', label: 'Ch' };
  r.engine.connectors.set('a', { ...fakeConn(() => {}), modCaps: () => ({ delete: true, timeout: true, ban: true, unban: true }), modReason: () => '', moderate: async (act, w) => calls.push([act, w.userId, w.msgId, w.seconds]) });
  r.engine.connectors.set('t', { ...fakeConn(() => {}), modCaps: () => ({}), modReason: () => 'TikTok ne laisse pas les applis exclure.' });
  r.engine.ingest(acc, { type: 'chat', text: 'salut', msgId: 'm1', user: { id: 'u1', name: 'lena', display: 'Lena' } });
  r.engine.ingest(acc, { type: 'chat', text: 'spam', msgId: 'm2', user: { id: 'u2', name: 'troll', display: 'Troll' } });
  r.engine.ingest(acc, { type: 'chat', text: 'spam encore', msgId: 'm3', user: { id: 'u2', name: 'troll', display: 'Troll' } });
  const [m1, m2] = r.engine.mainFeed;
  // Masquer : le message disparaît de l'écran et du chat unifié, rien n'est envoyé à Twitch.
  let out = await r.engine.moderate({ action: 'hide', id: m1.id });
  assert.equal(out.native, 'none');
  assert.ok(r.sent.some((x) => x.m.t === 'evdel' && x.m.ids.includes(m1.id) && x.t.includes('chat') && x.t.includes('dock')));
  assert.ok(!r.engine.mainFeed.some((e) => e.id === m1.id));
  // Exclure 10 min : Twitch exclut, Régie bloque et retire ses deux messages.
  out = await r.engine.moderate({ action: 'timeout', id: m2.id, seconds: 600 });
  assert.equal(out.native, 'ok');
  assert.deepEqual(calls.at(-1), ['timeout', 'u2', 'm2', 600]);
  assert.equal(r.engine.mainFeed.filter((e) => e.user.id === 'u2').length, 0);
  assert.ok(r.file.data.moderation.blocked[0].until > Date.now());
  // Ses nouveaux messages ne passent plus, ses cadeaux si.
  const before = r.engine.mainFeed.length;
  r.engine.ingest(acc, { type: 'chat', text: 're', user: { id: 'u2', name: 'troll', display: 'Troll' } });
  assert.equal(r.engine.mainFeed.length, before);
  r.engine.ingest(acc, { type: 'bits', amount: 100, user: { id: 'u2', name: 'troll', display: 'Troll' } });
  assert.equal(r.engine.mainFeed.length, before + 1);
  // Débloquer : retiré de la liste et débanni sur Twitch.
  const un = await r.engine.unblock({ platform: 'twitch', id: 'u2' });
  assert.equal(un.native, 'ok');
  assert.equal(calls.at(-1)[0], 'unban');
  assert.equal(r.file.data.moderation.blocked.length, 0);
  // TikTok : bloqué dans Régie, la raison de la plateforme est rendue au chat unifié.
  r.engine.ingest({ id: 't', platform: 'tiktok', label: 'tt' }, { type: 'chat', text: 'insulte', user: { id: '77', name: 'mechant', display: 'Méchant' } });
  const tk = r.engine.mainFeed.at(-1);
  out = await r.engine.moderate({ action: 'ban', id: tk.id });
  assert.equal(out.native, 'unsupported');
  assert.match(out.error, /TikTok/);
  assert.equal(r.file.data.moderation.blocked[0].until, 0, 'bannir = pour toujours');
  assert.ok(r.engine.blockedEntry('tiktok', { name: 'MECHANT' }), 'le pseudo suffit, sans tenir compte des majuscules');
  // On ne se modère pas soi-même ; la liste est exposée avec ce que chaque chaîne sait faire.
  r.engine.ingest(acc, { type: 'chat', text: 'moi', user: { id: 'me', name: 'moi', display: 'Moi', owner: true } });
  await assert.rejects(r.engine.moderate({ action: 'ban', id: r.engine.mainFeed.at(-1).id }), /propre chaîne/);
  const st = r.engine.moderationState();
  assert.equal(st.caps.a.ban, true);
  assert.match(st.caps.t.reason, /TikTok/);
  r.engine.stop();
});

test('modération : connecteurs Twitch, YouTube et Kick', async () => {
  const { TwitchConnector, normalize, SCOPES } = require('../src/main/connectors/twitch');
  assert.match(SCOPES, /moderator:manage:banned_users/);
  assert.match(SCOPES, /moderator:manage:chat_messages/);
  assert.equal(normalize('channel.chat.message', { message_id: 'abc', chatter_user_id: '1', chatter_user_login: 'a', chatter_user_name: 'A', message: { text: 'x' } }).msgId, 'abc');
  const tw = Object.create(TwitchConnector.prototype);
  tw.userId = '99';
  const reqs = [];
  tw.helix = async (path, opts = {}) => { reqs.push([opts.method, path, opts.body && JSON.parse(opts.body)]); return {}; };
  await tw.moderate('timeout', { userId: '5', seconds: 600, reason: '' });
  await tw.moderate('delete', { msgId: 'm9' });
  await tw.moderate('unban', { userId: '5' });
  assert.deepEqual(reqs[0], ['POST', '/moderation/bans?broadcaster_id=99&moderator_id=99', { data: { user_id: '5', reason: '', duration: 600 } }]);
  assert.deepEqual(reqs[1].slice(0, 2), ['DELETE', '/moderation/chat?broadcaster_id=99&moderator_id=99&message_id=m9']);
  assert.deepEqual(reqs[2].slice(0, 2), ['DELETE', '/moderation/bans?broadcaster_id=99&moderator_id=99&user_id=5']);
  tw.helix = async () => { throw new Error('Missing scope: moderator:manage:banned_users'); };
  await assert.rejects(tw.moderate('ban', { userId: '5' }), /Reconnecte ta chaîne Twitch/);

  const { YouTubeConnector, normalizeApi } = require('../src/main/connectors/youtube');
  assert.equal(normalizeApi({ id: 'yt1', snippet: { type: 'textMessageEvent', textMessageDetails: { messageText: 'x' } }, authorDetails: { channelId: 'UC1' } }).msgId, 'yt1');
  const yt = Object.create(YouTubeConnector.prototype);
  yt.account = { mode: 'api' }; yt.chatId = 'chat1';
  const yreq = [];
  yt.call = async (path, cost, opts) => { yreq.push([opts.method, path, opts.body && JSON.parse(opts.body)]); return { id: 'ban1' }; };
  await yt.moderate('timeout', { userId: 'UC1', seconds: 300 });
  assert.deepEqual(yreq[0], ['POST', '/liveChat/bans?part=snippet', { snippet: { liveChatId: 'chat1', type: 'temporary', bannedUserDetails: { channelId: 'UC1' }, banDurationSeconds: 300 } }]);
  await yt.moderate('unban', { userId: 'UC1' });
  assert.deepEqual(yreq[1].slice(0, 2), ['DELETE', '/liveChat/bans?id=ban1']);
  yt.account = { mode: 'simple' };
  assert.deepEqual(yt.modCaps(), {});

  const { KickConnector, normalize: kn } = require('../src/main/connectors/kick');
  assert.equal(kn('App\\Events\\ChatMessageEvent', { id: 'k1', content: 'x', sender: { id: 3, username: 'Troll', slug: 'troll' } }).msgId, 'k1');
  const typed = [];
  const kick = new KickConnector({ username: 'moi' }, { webchat: { logged: { kick: true }, send: async (site, user, text) => typed.push(text) } });
  await kick.moderate('timeout', { display: 'Troll', seconds: 600 });
  await kick.moderate('ban', { display: 'Troll' });
  await kick.moderate('unban', { display: 'Troll' });
  assert.deepEqual(typed, ['/timeout Troll 10', '/ban Troll', '/unban Troll']);
  assert.equal(kick.modCaps().delete, undefined, 'Kick : pas de suppression de message');
});

test('fiche spectateur : statistiques, derniers messages, sanctions et note', async () => {
  const r = rig();
  const acc = { id: 'a', platform: 'twitch', label: 'Ch' };
  r.engine.connectors.set('a', { ...fakeConn(() => {}), modCaps: () => ({ timeout: true, ban: true, unban: true }), modReason: () => '', moderate: async () => {} });
  r.engine.ingest(acc, { type: 'chat', text: 'salut', user: { id: 'u7', name: 'kenza', display: 'Kenza', sub: true } });
  r.engine.ingest(acc, { type: 'chat', text: 'ça va ?', user: { id: 'u7', name: 'kenza', display: 'Kenza', sub: true } });
  r.engine.ingest(acc, { type: 'bits', amount: 100, user: { id: 'u7', name: 'kenza', display: 'Kenza' } });
  let c = r.engine.viewerCard({ platform: 'twitch', id: 'u7', name: 'kenza' });
  assert.equal(c.display, 'Kenza');
  assert.equal(c.session.messages, 2);
  assert.equal(c.life.coins, 100);
  assert.equal(c.days, 1);
  assert.deepEqual(c.recent.map((m) => m.text), ['salut', 'ça va ?']);
  assert.ok(c.lastEventId, 'de quoi exclure ou afficher depuis la fiche');
  assert.equal(c.roles.sub, true, 'les badges viennent du dernier message, pas des bits arrivés après');
  // Le pseudo seul suffit (ouverture depuis la liste des bloqués).
  assert.equal(r.engine.viewerCard({ platform: 'twitch', name: 'KENZA' }).session.messages, 2);
  // Note perso, gardée et retirée quand elle est vide.
  r.engine.setNote({ platform: 'twitch', id: 'u7', name: 'kenza', note: '  amie de la chaîne ' });
  assert.equal(r.engine.viewerCard({ platform: 'twitch', id: 'u7' }).note, 'amie de la chaîne');
  // Sanctions : l'exclusion et le déblocage restent dans l'historique, avec qui l'a fait.
  await r.engine.moderate({ action: 'timeout', id: c.lastEventId, seconds: 300, by: 'Marius' });
  c = r.engine.viewerCard({ platform: 'twitch', id: 'u7', name: 'kenza' });
  assert.ok(c.blocked.until > Date.now());
  assert.deepEqual([c.history[0].action, c.history[0].seconds, c.history[0].by], ['timeout', 300, 'Marius']);
  await r.engine.unblock({ platform: 'twitch', id: 'u7' });
  c = r.engine.viewerCard({ platform: 'twitch', id: 'u7', name: 'kenza' });
  assert.equal(c.blocked, null);
  assert.deepEqual(c.history.map((h) => h.action), ['unban', 'timeout']);
  r.engine.setNote({ platform: 'twitch', id: 'u7', note: '' });
  assert.equal(r.file.data.moderation.notes['twitch:u7'], undefined);
  r.engine.stop();
});

test('message à l\'écran : envoyé à l\'overlay, retiré, durée et message masqué', () => {
  const r = rig();
  const acc = { id: 'a', platform: 'twitch', label: 'Ch' };
  r.engine.ingest(acc, { type: 'chat', text: 'Question : quel jeu après ?', color: '#ff0', user: { id: 'u1', name: 'lena', display: 'Lena', mod: true } });
  const m = r.engine.mainFeed.at(-1);
  // Sans overlay : le message part quand même, et le dock dit quoi faire.
  let out = r.engine.spotlight({ id: m.id });
  assert.match(out.warn, /Message à l'écran/);
  const sent = r.sent.filter((x) => x.m.t === 'spotlight').at(-1);
  assert.equal(sent.t, 'highlight');
  assert.equal(sent.m.item.text, 'Question : quel jeu après ?');
  assert.equal(sent.m.item.user.mod, true);
  // Avec l'overlay : durée réglée, l'overlay rechargé retrouve le message tant qu'il est à l'écran.
  r.engine.addOverlay('highlight');
  const o = r.file.data.overlays.find((x) => x.type === 'highlight');
  o.settings.stay = 20;
  out = r.engine.spotlight({ id: m.id });
  assert.equal(out.warn, 'L\'overlay « Message à l\'écran » n\'est ouvert nulle part : mets son lien dans OBS.');
  assert.ok(Math.abs(out.spot.until - Date.now() - 20000) < 1000);
  assert.equal(r.engine.overlayData(o).spot.id, m.id);
  r.engine.spot.at -= 21000;
  assert.equal(r.engine.overlayData(o).spot, null, 'passé la durée, plus rien à remettre');
  // « Reste jusqu'à ce que tu le retires » : pas de fin, puis Retirer.
  o.settings.mode = 'fixe';
  r.engine.spotlight({ id: m.id });
  assert.equal(r.engine.spotView().until, 0);
  r.engine.spotlight({ clear: true });
  assert.equal(r.sent.at(-1).m.item, null);
  assert.equal(r.engine.spotView(), null);
  // Un message masqué depuis le dock quitte aussi l'écran.
  r.engine.spotlight({ id: m.id });
  r.engine.hideEvents([m.id]);
  assert.equal(r.engine.spot, null);
  assert.ok(r.sent.some((x) => x.m.t === 'evdel' && x.t.includes('highlight')));
  assert.throws(() => r.engine.spotlight({ id: 'nope' }), /trop ancien/);
  r.engine.stop();
});

test('réglages du chat : Twitch par l\'API, Kick par ses commandes', async () => {
  const { TwitchConnector, SCOPES } = require('../src/main/connectors/twitch');
  assert.match(SCOPES, /moderator:manage:chat_settings/);
  const tw = Object.create(TwitchConnector.prototype);
  tw.userId = '99';
  const reqs = [];
  tw.helix = async (path, opts = {}) => {
    reqs.push([opts.method || 'GET', path, opts.body && JSON.parse(opts.body)]);
    return { data: [{ slow_mode: true, slow_mode_wait_time: 10, follower_mode: true, follower_mode_duration: 0, subscriber_mode: false, emote_mode: true, unique_chat_mode: false }] };
  };
  assert.deepEqual(await tw.chatState(), { slow: 10, followers: 0, subs: false, emotes: true, unique: false });
  await tw.setChat({ slow: 30, followers: -1, subs: true });
  assert.deepEqual(reqs[1], ['PATCH', '/chat/settings?broadcaster_id=99&moderator_id=99', { slow_mode: true, slow_mode_wait_time: 30, follower_mode: false, subscriber_mode: true }]);
  await tw.setChat({ slow: 0 });
  assert.deepEqual(reqs[2][2], { slow_mode: false });
  await tw.clearChat();
  assert.deepEqual(reqs[3].slice(0, 2), ['DELETE', '/moderation/chat?broadcaster_id=99&moderator_id=99']);
  tw.helix = async () => { throw new Error('Missing scope: moderator:manage:chat_settings'); };
  await assert.rejects(tw.chatState(), /Reconnecte ta chaîne Twitch/);
  // Débannir par pseudo : Twitch veut l'identifiant, Régie le cherche.
  const calls = [];
  tw.helix = async (path, opts = {}) => { calls.push([opts.method || 'GET', path]); return { data: [{ id: '42' }] }; };
  await tw.moderate('unban', { name: 'Troll' });
  assert.deepEqual(calls, [['GET', '/users?login=troll'], ['DELETE', '/moderation/bans?broadcaster_id=99&moderator_id=99&user_id=42']]);

  const { KickConnector } = require('../src/main/connectors/kick');
  const typed = [];
  const kick = new KickConnector({ username: 'moi' }, { webchat: { logged: { kick: true }, send: async (site, user, text) => typed.push(text) } });
  assert.equal(kick.chatCaps().state, false);
  await kick.setChat({ slow: 10, followers: 60, subs: true, emotes: false });
  await kick.setChat({ slow: 0, followers: -1 });
  await kick.clearChat();
  assert.deepEqual(typed, ['/slow on 10', '/followonly on 60', '/subonly on', '/emoteonly off', '/slow off', '/followonly off', '/clear']);

  // Le moteur : seules les chaînes qui savent régler le chat, valeurs bornées.
  const r = rig();
  r.file.data.accounts.push({ id: 'tw', platform: 'twitch', label: 'moi', enabled: true }, { id: 'tt', platform: 'tiktok', label: 'moi', enabled: true });
  const set = [];
  r.engine.connectors.set('tw', { ...fakeConn(() => {}), chatCaps: () => ({ slow: true, followers: true, subs: true, emotes: true, unique: true, clear: true, state: true }), chatState: async () => ({ slow: 0, followers: -1, subs: false, emotes: false, unique: false }), setChat: async (p) => { set.push(p); return { slow: p.slow ?? 0 }; }, clearChat: async () => set.push('clear') });
  r.engine.connectors.set('tt', { ...fakeConn(() => {}) });
  const list = await r.engine.chatSettings();
  assert.deepEqual(list.map((c) => c.accountId), ['tw']);
  assert.deepEqual((await r.engine.setChatSettings({ accountId: 'tw', patch: { slow: 500, nope: 1 } })).state, { slow: 120 });
  await r.engine.setChatSettings({ accountId: 'tw', clear: true });
  assert.equal(set.at(-1), 'clear');
  await assert.rejects(r.engine.setChatSettings({ accountId: 'tt', patch: { slow: 5 } }), /ne permet pas/);
  r.engine.stop();
});

test('commandes de modo : !exclure, !ban et !debannir depuis le chat', async () => {
  const r = rig();
  const tw = { id: 'a', platform: 'twitch', label: 'Ch' };
  const tk = { id: 't', platform: 'tiktok', label: 'tt' };
  const replies = [];
  const calls = [];
  r.engine.connectors.set('a', { ...fakeConn((x) => replies.push(x)), modCaps: () => ({ timeout: true, ban: true, unban: true }), modReason: () => '', moderate: async (act, w) => calls.push([act, w.userId, w.seconds]) });
  r.engine.connectors.set('t', { ...fakeConn(() => {}), modCaps: () => ({}), modReason: () => 'TikTok ne laisse pas les applis exclure ou bannir.' });
  r.engine.ingest(tw, { type: 'chat', text: 'spam', user: { id: 'u2', name: 'troll', display: 'Troll' } });
  r.engine.ingest(tk, { type: 'chat', text: 'insulte', user: { id: '77', name: 'mechant', display: 'Méchant' } });
  r.engine.ingest(tw, { type: 'chat', text: 'je suis modo', user: { id: 'm1', name: 'marius', display: 'Marius', mod: true } });
  const wait = () => new Promise((res) => setTimeout(res, 5));
  // Un spectateur sans badge ne peut rien faire.
  r.engine.ingest(tw, { type: 'chat', text: '!ban troll', user: { id: 'u9', name: 'lambda', display: 'Lambda' } });
  await wait();
  assert.equal(r.file.data.moderation.blocked.length, 0);
  // Un modo exclut 5 min, avec ou sans @.
  r.engine.ingest(tw, { type: 'chat', text: '!exclure @Troll 5m', user: { id: 'm1', name: 'marius', display: 'Marius', mod: true } });
  await wait();
  assert.deepEqual(calls.at(-1), ['timeout', 'u2', 300]);
  assert.equal(r.file.data.moderation.history.at(-1).by, 'Marius');
  assert.equal(replies.at(-1), 'Troll est exclu 5 min (Twitch).');
  // Un modo Twitch bannit un troll TikTok : masqué dans Régie.
  r.engine.ingest(tw, { type: 'chat', text: '!ban mechant', user: { id: 'm1', name: 'marius', display: 'Marius', mod: true } });
  await wait();
  assert.ok(r.engine.blockedEntry('tiktok', { name: 'mechant' }));
  assert.equal(replies.at(-1), 'Méchant est banni (TikTok, dans Régie).');
  // On ne vise pas un modo, et un pseudo absent est signalé.
  r.engine.ingest(tw, { type: 'chat', text: '!ban marius', user: { id: 'own', name: 'moi', display: 'Moi', owner: true } });
  await wait();
  assert.equal(replies.at(-1), 'On ne peut pas exclure un modo ni la chaîne.');
  r.engine.ingest(tw, { type: 'chat', text: '!exclure fantome', user: { id: 'own', name: 'moi', display: 'Moi', owner: true } });
  await wait();
  assert.equal(replies.at(-1), 'fantome introuvable dans le chat récent.');
  // Sans durée : la durée par défaut (10 min).
  r.engine.ingest(tw, { type: 'chat', text: 'de retour', user: { id: 'u3', name: 'bob', display: 'Bob' } });
  r.engine.ingest(tw, { type: 'chat', text: '!exclure bob', user: { id: 'm1', name: 'marius', display: 'Marius', mod: true } });
  await wait();
  assert.deepEqual(calls.at(-1), ['timeout', 'u3', 600]);
  // !debannir : débloque partout où le pseudo est bloqué.
  r.engine.ingest(tw, { type: 'chat', text: '!debannir mechant', user: { id: 'm1', name: 'marius', display: 'Marius', mod: true } });
  await wait();
  assert.equal(r.engine.blockedEntry('tiktok', { name: 'mechant' }), null);
  assert.equal(replies.at(-1), 'Méchant est débloqué (TikTok).');
  // Commandes renommées ou coupées.
  r.file.data.moderation.commands = { ...r.file.data.moderation.commands, enabled: false };
  r.engine.ingest(tw, { type: 'chat', text: '!ban bob', user: { id: 'm1', name: 'marius', display: 'Marius', mod: true } });
  await wait();
  assert.notEqual(calls.at(-1)[0], 'ban');
  r.engine.stop();
});

test('repères du dock : premier message, habitué, gros soutien', () => {
  const r = rig();
  const acc = { id: 'a', platform: 'twitch', label: 'Ch' };
  const last = () => r.engine.mainFeed.at(-1);
  r.engine.ingest(acc, { type: 'chat', text: 'coucou', user: { id: 'n1', name: 'nouveau', display: 'Nouveau' } });
  assert.deepEqual(last().tags, ['new']);
  assert.ok(r.sent.some((x) => x.m.t === 'ev' && x.m.ev.tags?.includes('new')), 'le dock reçoit la marque avec le message');
  r.engine.ingest(acc, { type: 'chat', text: 'encore moi', user: { id: 'n1', name: 'nouveau', display: 'Nouveau' } });
  assert.equal(last().tags, undefined, 'seulement le premier message du live');
  // Habitué : présent au moins 5 jours sur les 2 derniers mois ; gros soutien : 1000 pièces.
  const days = r.viewers.file.data.days;
  for (let i = 1; i <= 5; i += 1) days[`2026-10-0${i}`] = { 'twitch:h1': { messages: 3 } };
  r.viewers.file.data.list['twitch:h1'] = { key: 'twitch:h1', name: 'Habi', platform: 'twitch', messages: 40, coins: 2500, points: 0, likes: 0, gifts: 0, first: 1 };
  r.engine.ingest(acc, { type: 'chat', text: 're', user: { id: 'h1', name: 'habi', display: 'Habi' } });
  assert.deepEqual(last().tags.sort(), ['fan', 'regular']);
  // Réglages : seuils, marques coupées, sur tous les messages.
  r.file.data.chatTags = { ...r.file.data.chatTags, fan: false, always: true };
  r.engine.ingest(acc, { type: 'chat', text: 're re', user: { id: 'h1', name: 'habi', display: 'Habi' } });
  assert.deepEqual(last().tags, ['regular']);
  r.file.data.chatTags.enabled = false;
  r.engine.ingest(acc, { type: 'chat', text: 'salut', user: { id: 'n2', name: 'autre', display: 'Autre' } });
  assert.equal(last().tags, undefined);
  r.engine.stop();
});

test('avertissements : compteur, annonce dans le chat, sanction au seuil, remise à zéro', async () => {
  const r = rig();
  const acc = { id: 'a', platform: 'twitch', label: 'Ch' };
  const said = [];
  const calls = [];
  r.engine.connectors.set('a', { ...fakeConn((x) => said.push(x)), modCaps: () => ({ timeout: true, ban: true, unban: true }), modReason: () => '', moderate: async (act, w) => calls.push([act, w.userId, w.seconds]) });
  r.engine.ingest(acc, { type: 'chat', text: 'spam', user: { id: 'u2', name: 'troll', display: 'Troll' } });
  const m = r.engine.mainFeed.at(-1);
  let out = await r.engine.moderate({ action: 'warn', id: m.id });
  assert.deepEqual([out.warns, out.max, out.escalated], [1, 3, '']);
  assert.equal(said.at(-1), '@Troll avertissement 1/3.');
  assert.equal(r.engine.viewerCard({ platform: 'twitch', id: 'u2' }).warns.n, 1);
  // Par la commande de modo, avec une raison.
  r.engine.ingest(acc, { type: 'chat', text: '!avertir troll pas de spam', user: { id: 'm1', name: 'marius', display: 'Marius', mod: true } });
  await new Promise((res) => setTimeout(res, 5));
  assert.equal(said.at(-1), '@Troll avertissement 2/3 : pas de spam.');
  // Troisième : exclusion automatique (10 min par défaut), compteur remis à zéro.
  out = await r.engine.moderate({ action: 'warn', id: m.id });
  assert.equal(out.escalated, 'timeout');
  assert.deepEqual(calls.at(-1), ['timeout', 'u2', 600]);
  assert.equal(said.at(-1), 'Troll est exclu 10 min (Twitch).');
  assert.ok(r.engine.blockedEntry('twitch', { id: 'u2' }));
  assert.equal(r.engine.viewerCard({ platform: 'twitch', id: 'u2' }).warns, null);
  assert.deepEqual(r.engine.viewerCard({ platform: 'twitch', id: 'u2' }).history.slice(0, 4).map((h) => h.action), ['timeout', 'warn', 'warn', 'warn']);
  // Seuil et sanction réglables ; les avertissements de plus de 24 h ne comptent plus.
  // L'exclusion a retiré ses messages : on repart d'un nouveau message après le déblocage.
  await r.engine.unblock({ platform: 'twitch', id: 'u2' });
  r.engine.ingest(acc, { type: 'chat', text: 'pardon', user: { id: 'u2', name: 'troll', display: 'Troll' } });
  const m2 = r.engine.mainFeed.at(-1);
  r.file.data.moderation.commands = { ...r.file.data.moderation.commands, warnLimit: 2, warnAction: 'ban' };
  await r.engine.moderate({ action: 'warn', id: m2.id });
  r.file.data.moderation.warns['twitch:u2'].at -= 25 * 3600000;
  out = await r.engine.moderate({ action: 'warn', id: m2.id });
  assert.equal(out.warns, 1, 'repart de zéro après 24 h');
  r.engine.resetWarns({ platform: 'twitch', id: 'u2' });
  assert.equal(r.engine.warnsOf('twitch', { id: 'u2' }), null);
  await r.engine.moderate({ action: 'warn', id: m2.id });
  out = await r.engine.moderate({ action: 'warn', id: m2.id });
  assert.equal(out.escalated, 'ban');
  assert.equal(said.at(-1), 'Troll est banni (Twitch).');
  r.engine.stop();
});

test('actions de modération : réglages du chat, vider, message à l\'écran', async () => {
  const r = rig();
  const set = [];
  let state = { slow: 0, followers: -1, subs: false, emotes: false, unique: false };
  r.engine.connectors.set('tw', { ...fakeConn(() => {}), chatCaps: () => ({ slow: true, followers: true, subs: true, emotes: true, unique: true, clear: true, state: true }), chatState: async () => state, setChat: async (p) => { set.push(p); state = { ...state, ...p }; return state; }, clearChat: async () => set.push('clear') });
  r.engine.connectors.set('tt', { ...fakeConn(() => {}) });
  const wait = () => new Promise((res) => setTimeout(res, 5));
  // Bascule : le mode lent s'active (10 s par défaut), puis se coupe.
  r.engine.runAction({ type: 'chatMode', mode: 'slow' }, { platform: '', user: {} });
  await wait();
  assert.deepEqual(set.at(-1), { slow: 10 });
  r.engine.runAction({ type: 'chatMode', mode: 'slow', value: 30 }, { platform: '', user: {} });
  await wait();
  assert.deepEqual(set.at(-1), { slow: 0 });
  r.engine.runAction({ type: 'chatMode', mode: 'followers', state: 'on', value: 10 }, { platform: '', user: {} });
  await wait();
  assert.deepEqual(set.at(-1), { followers: 10 });
  r.engine.runAction({ type: 'chatMode', mode: 'subs', state: 'off' }, { platform: '', user: {} });
  await wait();
  assert.deepEqual(set.at(-1), { subs: false });
  r.engine.runAction({ type: 'clearChat' }, { platform: '', user: {} });
  await wait();
  assert.equal(set.at(-1), 'clear');
  // Afficher : le message de la commande, sans la commande ; sinon le dernier message du chat.
  const acc = { id: 'a', platform: 'twitch', label: 'Ch' };
  r.engine.ingest(acc, { type: 'chat', text: 'premier message', user: { id: 'u1', name: 'lena', display: 'Lena' } });
  r.engine.runAction({ type: 'spotlight' }, { type: 'custom', platform: 'twitch', user: { display: 'Régie' } });
  assert.equal(r.engine.spot.text, 'premier message');
  r.engine.ingest(acc, { type: 'chat', text: '!question on joue à quoi ce soir ?', user: { id: 'u3', name: 'bob', display: 'Bob' } });
  r.engine.runAction({ type: 'spotlight' }, r.engine.mainFeed.at(-1));
  assert.equal(r.engine.spot.text, 'on joue à quoi ce soir ?');
  assert.equal(r.sent.filter((x) => x.m.t === 'spotlight').at(-1).m.item.text, 'on joue à quoi ce soir ?');
  r.engine.runAction({ type: 'spotlightClear' }, {});
  assert.equal(r.engine.spot, null);
  r.engine.stop();
});

test('records du live : top gift, top combo en pièces, top donateur, likes, et records de tous les temps', () => {
  const r = rig();
  const tk = { id: 't', platform: 'tiktok', label: 'tt' };
  r.engine.addOverlay('records');
  const rose = { id: '5655', name: 'Rose', cost: 1, image: 'rose.png' };
  const lion = { id: '6369', name: 'Lion', cost: 29999, image: 'lion.png' };
  // Une série de roses en cours (combo TikTok), puis sa fin, puis un lion.
  r.engine.ingest(tk, { type: 'giftstreak', user: { id: 'k1', name: 'kenza', display: 'Kenza' }, gift: rose, amount: 40 });
  assert.deepEqual([r.viewers.session.topStreak.count, r.viewers.session.topStreak.value], [40, 40]);
  r.engine.ingest(tk, { type: 'gift', user: { id: 'k1', name: 'kenza', display: 'Kenza' }, gift: { ...rose, count: 188 }, amount: 188, value: 188 });
  r.engine.ingest(tk, { type: 'gift', user: { id: 'l1', name: 'lena', display: 'Lena' }, gift: { ...lion, count: 1 }, amount: 1, value: 29999 });
  r.engine.ingest(tk, { type: 'like', amount: 900, user: { id: 's1', name: 'sam', display: 'Sam' } });
  r.engine.ingest(tk, { type: 'like', amount: 50, user: { id: 'k1', name: 'kenza', display: 'Kenza' } });
  r.engine.ingest(tk, { type: 'share', user: { id: 's1', name: 'sam', display: 'Sam' } });
  let rec = r.viewers.records('session');
  assert.deepEqual([rec.gift.user, rec.gift.name, rec.gift.value], ['Lena', 'Lion', 29999]);
  assert.deepEqual([rec.combo.user, rec.combo.count, rec.combo.value], ['Kenza', 188, 188]);
  assert.deepEqual([rec.gifter.user, rec.gifter.value], ['Lena', 29999]);
  assert.deepEqual([rec.liker.user, rec.liker.value], ['Sam', 900]);
  assert.deepEqual([rec.sharer.user, rec.sharer.value], ['Sam', 1]);
  assert.equal(rec.chatter, null);
  // Les records de tous les temps restent après la fin du live ; les essais n'y entrent pas.
  r.viewers.session = { ...r.viewers.session, viewers: {}, topGift: null, topStreak: null };
  r.engine.simulate('gift', 'tiktok');
  const all = r.viewers.records('all');
  assert.deepEqual([all.gift.user, all.gift.value, all.combo.count], ['Lena', 29999, 188]);
  assert.equal(all.liker.user, 'Sam');
  assert.equal(r.viewers.records('session').liker, null);
  // L'overlay reçoit les deux jeux de records.
  const o = r.file.data.overlays.find((x) => x.type === 'records');
  const d = r.engine.overlayData(o);
  assert.equal(d.records.all.gift.value, 29999);
  assert.ok('live' in d.records);
  r.engine.stop();
});
