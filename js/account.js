// account.js — optionale E-Mail+Username+Passwort-Accounts mit Cloud-Sync (RTDB).
//
// Lazy wie coop.js: Firebase wird nur bei tatsächlicher Account-Nutzung geladen.
// "Anonymous-first": OHNE Login bleibt die App rein lokal/anonym — diese Datei
// wird dann nie importiert/aktiv. Bei Login werden die lokalen cns_*-Daten nach
// /users/{uid} gespiegelt und umgekehrt (Erstbesitz/Union beim Inventar).
//
// WICHTIG (bewusste Vereinfachung, siehe Plan/Decision-Log):
//  • Nach Sign-in/Sign-up/Sign-out wird die Seite neu geladen (location.reload),
//    damit der EINE Firebase-/Auth-Singleton (den auch coop.js nutzt) garantiert
//    mit der korrekten uid neu initialisiert — sonst könnte coop mit einer
//    veralteten uid schreiben und an den RTDB-Rules (author===auth.uid) scheitern.
//  • Sync-Semantik: erste Anmeldung lädt lokal -> Cloud hoch; danach ist die Cloud
//    bei Settings/Stats führend, Inventar wird vereinigt (kein Unlock geht verloren),
//    Wallet nimmt das höhere Guthaben. Reicht für ein Hobby-Spiel; später verfeinerbar.

import { mergeMissions } from './missions.js';
import { ensureFirebase } from './firebase.js';
import { log } from './debuglog.js';
import { todayDateStr, sanitizeLastCompleted } from './streak.js';
import { mergeMixStats } from './mix.js';
import { mergeStory, storyBoardBetter, sortStoryBoard } from './story.js';
import {
  collectExportData, importFromFile, mergeInventory, loadInventory,
  loadWallet, loadProfile, saveProfile, noteWalletTransaction,
  dataRev, setDataRev, syncedRev, setSyncedRev, hasLocalData, loadLastSync, saveLastSync,
  deviceId, saveConflictBackup, pickActiveGame, pickEndlessSlot, mergeSaves, mergeSavesGone, HISTORY_MAX,
  loadWalletLog, mergeWalletLogs, unexplainedWalletDelta,
  gameId, splitSnapshot, splitAdminUpdates, joinSnapshot, ACCOUNT_FIELDS, GAME_FIELDS,
  grantCurrency, withGameScope, BEST_RESETS,
} from './storage.js';

// ─── Reine Validierung (unit-testbar, ohne Firebase) ──────────────────────────
export function normalizeUsername(name) { return String(name || '').trim().toLowerCase(); }
// 3–20 Zeichen, a–z, 0–9, Unterstrich, Punkt. Bewusst eng, damit der Username als
// stabiler /usernames-Index-Key (RTDB erlaubt . nicht als Key!) taugt → siehe
// usernameKey(): der Punkt wird für den Key zu '_' normalisiert.
export function isValidUsername(name) { return /^[a-z0-9_.]{3,20}$/.test(normalizeUsername(name)); }
export function isValidEmail(email) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim()); }
// Firebase verlangt ≥6 Zeichen; gib einen i18n-Schlüssel-Suffix zurück oder null.
export function passwordIssue(pw) { if (!pw || String(pw).length < 6) return 'tooShort'; return null; }
// RTDB-Keys dürfen . $ # [ ] / nicht enthalten — Username für den Index sicher machen.
export function usernameKey(name) { return normalizeUsername(name).replace(/[.$#\[\]/]/g, '_'); }

// ─── Reine Sync-Entscheidung (git-artig, ohne Firebase — voll unit-testbar) ────
// localRev  : Zeitstempel der letzten LOKALEN Datenänderung
// cloudRev  : rev des Cloud-Snapshots (Änderungszeit auf irgendeinem Gerät)
// syncedRev : localRev beim letzten erfolgreichen Sync dieses Geräts (Basislinie); null = noch nie
// hasLocalData: ob lokal überhaupt nennenswerte Daten liegen
// Ergebnis: 'uploadLocal' | 'takeCloud' | 'inSync' (kein 'conflict' mehr).
// Regel: Cloud gewinnt bei jeder Divergenz; nur ein reiner lokaler Vorlauf
// (Cloud unverändert) wird hochgeladen, leere Cloud bekommt den Erst-Upload.
// Bei ECHTER Divergenz gewinnt IMMER die Cloud (Nutzerwunsch: nie einen
// Auswahldialog zeigen). Nur wenn die Cloud leer ist oder ausschließlich lokal
// etwas geändert wurde, werden lokale Daten hochgeladen — die Cloud wird also
// nie grundlos überschrieben, aber eine lokale Abweichung gegen einen geänderten
// Cloud-Stand wird zugunsten der Cloud verworfen (kein 'conflict' mehr).
// ECHTE Divergenz: seit der letzten Basislinie (syncedRev) wurde SOWOHL lokal ALS
// AUCH in der Cloud (auf einem anderen Gerät) geändert. Genau dieser Fall braucht
// die Nutzer-Rückfrage (Versions-Mismatch-Dialog) statt „Cloud gewinnt". Erstkontakt
// (syncedRev == null) ist kein Konflikt. Reine Funktion (unit-testbar).
export function isDivergent({ localRev, cloudRev, syncedRev }) {
  if (syncedRev == null) return false;
  return localRev !== syncedRev && cloudRev !== syncedRev;
}

// ─── Verlustfreier Snapshot-Merge (rein, unit-testbar) ─────────────────────────
// Formale Divergenz (beide DATA_REVs seit der Basislinie gebumpt) heißt NICHT
// echte Daten-Differenz: schon das bloße Öffnen der App auf einem Zweitgerät
// schreibt Kleinkram (Streak-Tages-Rollover in cns_daily, Settings-Flags,
// Autosave-Zeitstempel) und bumpte die Revision — der Versions-Mismatch-Dialog
// erschien dadurch viel zu oft. Divergenz wird jetzt INHALTLICH aufgelöst:
// alles Mergebare wird verlustfrei zusammengeführt (Union/Maximum/Bestwert),
// Kleinigkeiten folgen der jüngeren Seite. NUR der Geld-Saldo ist nicht
// automatisch entscheidbar (er darf durch Käufe legitim sinken — „Maximum
// gewinnt" würde Käufe faktisch zurückerstatten): weichen die Salden ab, bleibt
// der Dialog, und die Wahl betrifft NUR noch das Guthaben — alle übrigen
// Fortschritte beider Seiten sind zu dem Zeitpunkt bereits gemergt.
const nz = (v) => Number(v) || 0;
// Unterscheiden sich die Geld-Salden zweier Snapshots? (Das einzige Dialog-Kriterium.)
export function walletBalanceDiffers(a, b) {
  return nz(a && a.wallet && a.wallet.balance) !== nz(b && b.wallet && b.wallet.balance);
}
// ── Welches GUTHABEN gilt beim Abgleich? (Nutzerwunsch: fragen NUR, wenn beide
// Seiten etwas haben, was der anderen fehlt — z.B. Cloud 3 Siege mehr, lokal
// 10 000 Gold mehr. Sonst gewinnt die Cloud, sie ist geräteübergreifend aktuell.)
// Vorher fragte JEDER abweichende Saldo — also auch nach jedem Sieg auf dem
// anderen Gerät, sobald dieses Gerät mit veraltetem Stand startete.
// Entscheidend ist der GELDVERLAUF (synct mit, Einträge haben eine id):
//  • hat dieses Gerät keine Buchung, die die Cloud nicht kennt → Cloud (sie
//    weiß alles, was hier passiert ist; der Unterschied stammt von woanders —
//    Siege ODER Käufe auf einem anderen Gerät)
//  • kennt die Cloud keine Buchung, die hier fehlt → lokal (hier wurde z.B.
//    offline weitergespielt; die Cloud zu nehmen, löschte dieses Geld)
//  • beide haben eigene Buchungen → nur fragen, wenn BEIDE einen Vorteil haben
//    (mehr Gold auf der einen, mehr Spiele/Inventar auf der anderen Seite).
// 'gift'/'adminRevoke' sind Nachbuchungen von CLOUD-Änderungen auf diesem Gerät
// und zählen nicht als eigene Aktivität. Rein, unit-getestet.
const LOG_ECHO = new Set(['gift', 'adminRevoke']);
const logKey = (e) => e.id || `${e.ts}|${e.amount}|${e.reason || ''}`;
function progressScore(s) {
  const st = (s && s.stats) || {};
  const inv = (s && s.inventory) || {};
  const done = (s && s.completedGames) || {};
  return nz(st.played) + nz(st.won) + Object.keys(inv).length + (Array.isArray(done) ? done.length : Object.keys(done).length);
}
export function walletChoice(local = {}, cloud = {}) {
  const lb = nz(local && local.wallet && local.wallet.balance), cb = nz(cloud && cloud.wallet && cloud.wallet.balance);
  if (lb === cb) return 'none';
  const lLog = (local && Array.isArray(local.walletLog)) ? local.walletLog : [];
  const cLog = (cloud && Array.isArray(cloud.walletLog)) ? cloud.walletLog : [];
  const cKeys = new Set(cLog.filter(Boolean).map(logKey)), lKeys = new Set(lLog.filter(Boolean).map(logKey));
  const localOnly = lLog.filter((e) => e && typeof e.amount === 'number' && !LOG_ECHO.has(e.reason) && !cKeys.has(logKey(e)));
  const cloudOnly = cLog.filter((e) => e && typeof e.amount === 'number' && !LOG_ECHO.has(e.reason) && !lKeys.has(logKey(e)));
  if (!localOnly.length) return 'cloud';
  if (!cloudOnly.length) return 'local';
  const lp = progressScore(local), cp = progressScore(cloud);
  const localAdv = lb > cb || lp > cp, cloudAdv = cb > lb || cp > lp;
  if (localAdv && cloudAdv) return 'ask';
  return localAdv ? 'local' : 'cloud';
}
// Liegen in DEMSELBEN Aktivspiel-Slot zwei WIRKLICH VERSCHIEDENE offene Partien
// (unterschiedliche gameId) auf beiden Seiten? Das ist der Fall, den der Nutzer
// selbst entscheiden muss: offline weitergespielt, nie synchronisiert — dann
// existieren zwei echte Spielstände und keine Automatik darf einen davon
// wegwerfen. Hat nur EINE Seite eine Partie, ist es kein Konflikt (verlustfrei
// mergebar); ohne gameId (Alt-Stände) entscheidet weiterhin die ts-Regel in
// pickActiveGame. Rein, unit-getestet.
export function activeGamesConflict(local = {}, cloud = {}) {
  return ['activeGame', 'activeGameCoop', 'activeGameEndless'].some((k) => {
    const l = local && local[k], c = cloud && cloud[k];
    if (!l || !c) return false;
    const lid = l.gameId || '', cid = c.gameId || '';
    if (!lid || !cid) return false;
    return lid !== cid;
  });
}
// Bestzeit: kleinster vorhandener Wert (null/fehlend = keine Zeit).
function bestOf(a, b) {
  const va = a != null ? Number(a) : null, vb = b != null ? Number(b) : null;
  if (va == null || Number.isNaN(va)) return vb;
  if (vb == null || Number.isNaN(vb)) return va;
  return Math.min(va, vb);
}
// Zahlen-Bäume (stats/race) rekursiv mergen: Zähler = Maximum (nie Fortschritt
// verlieren; bewusst KEINE Addition — die würde bei jedem normalen Sync doppeln),
// *estTimeMs-Felder = Bestwert (kleinste Zeit). Nicht-Zahlen folgen preferA.
function mergeNumericDeep(a, b) {
  if (a == null) return b;
  if (b == null) return a;
  if (typeof a === 'number' && typeof b === 'number') return Math.max(a, b);
  if (Array.isArray(a) || Array.isArray(b) || typeof a !== 'object' || typeof b !== 'object') return a;
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    out[k] = /esttimems$/i.test(k) ? bestOf(a[k], b[k]) : mergeNumericDeep(a[k], b[k]);
  }
  // Der Zeitstempel einer Bestzeit gehört zu GENAU dieser Zeit (nicht Maximum):
  // sonst bekäme eine alte, ungültige Bestzeit den Stempel einer neueren Seite
  // (s. cleanStaleBests in storage.js).
  for (const [tk, ak] of [['bestTimeMs', 'bestAt'], ['coopBestTimeMs', 'coopBestAt']]) {
    if (!(ak in a) && !(ak in b)) continue;
    const from = out[tk] == null ? null : (Number(a[tk]) === out[tk] && a[tk] != null ? a : b);
    const at = from && from[ak] != null ? from[ak] : null;
    // Gleich schnelle Zeit auf beiden Seiten: der gültigere (spätere) Stempel.
    out[ak] = a[tk] != null && b[tk] != null && Number(a[tk]) === Number(b[tk]) ? Math.max(a[ak] || 0, b[ak] || 0) || null : at;
  }
  return out;
}
// Wochen-Missionen: Merge-Regel liegt (rein) in missions.js — auch storage.js
// braucht sie für den Umzug der früher je Spiel getrennten Stände.
export { mergeMissions };
// Streak (cns_daily): Der Anker der Serie ist das JÜNGSTE echte Spieldatum —
// die Seite mit dem späteren (GÜLTIGEN, per sanitizeLastCompleted geheilten)
// Datum trägt die aktuellste Aktivität, also gilt IHR currentStreak; nur bei
// gleichem Datum entscheidet das Maximum. Früher galt pauschal max(currentStreak)
// + lexikografisches max(Datum) über UNGEPRÜFTE Strings: ein einmal via
// Admin-Editor vergiftetes Datum (deutsches Format „24.07.2026" gewinnt
// lexikografisch ewig gegen jedes echte „2026-…"!) stellte so bei jedem Merge
// den alten Zähler samt Gift-Datum wieder her — die Serie klemmte dauerhaft.
// bestStreak/totalCompleted bleiben Lebenszeit-Maxima; Anzeige-Flags
// (lossNoticeShown/justLost) folgen weiterhin der jüngeren Seite. Exportiert
// für Unit-Tests (today injizierbar).
export function mergeStreak(a = {}, b = {}, aNewer = true, today = todayDateStr()) {
  const out = aNewer ? { ...b, ...a } : { ...a, ...b };
  const da = sanitizeLastCompleted(a.lastCompletedDate, today) || '';
  const db = sanitizeLastCompleted(b.lastCompletedDate, today) || '';
  if (da === db) out.currentStreak = Math.max(nz(a.currentStreak), nz(b.currentStreak));
  else out.currentStreak = da > db ? nz(a.currentStreak) : nz(b.currentStreak);
  out.bestStreak = Math.max(nz(a.bestStreak), nz(b.bestStreak));
  out.totalCompleted = Math.max(nz(a.totalCompleted), nz(b.totalCompleted));
  out.lastCompletedDate = (da > db ? da : db) || null;
  return out;
}
// Verlauf: Union nach Zeitstempel, jüngste zuerst, auf HISTORY_MAX gekappt.
function mergeHistory(a = [], b = [], cap = HISTORY_MAX) {
  const seen = new Set();
  const all = [...(a || []), ...(b || [])].filter((e) => {
    const k = e && `${e.ts}|${e.difficulty || ''}|${e.outcome || ''}`;
    if (!k || seen.has(k)) return false;
    seen.add(k); return true;
  });
  return all.sort((x, y) => nz(y.ts) - nz(x.ts)).slice(0, cap);
}
// Einstellungen/Präferenzen sind ACCOUNT-Eigenschaften, nicht Geräte-Eigenschaften:
// beim Laden/Abgleich gilt IMMER der CLOUD-Stand. Ein neu angemeldetes Gerät darf
// seine (oft nur per Default entstandenen) lokalen Einstellungen NIE nach oben
// drücken — genau das passierte vorher und überschrieb Theme/Farben/Kosmetik des
// Accounts. Lokale Felder füllen ausschließlich Lücken, die die Cloud gar nicht
// kennt (z.B. eine Einstellung, die erst eine neuere App-Version eingeführt hat).
// Nutzer-Änderungen wandern weiterhin nach oben (Settings-Watch → scheduleSyncUp,
// spätestens beim Sync auf Pause/App-Verstecken/pagehide) und werden damit selbst
// zum neuen Cloud-Stand des Accounts.
export function mergeSettingsCloudWins(local = {}, cloud = {}) {
  return { ...(local || {}), ...(cloud || {}) };
}
// Verlustfreier Merge zweier Nutzdaten-Snapshots (Form von collectExportData).
// local gilt bei Kleinigkeiten als bevorzugte Seite, wenn es den jüngeren ts hat.
// wallet wird bewusst UNGEMERGT von der jüngeren Seite übernommen — bei
// abweichendem Saldo entscheidet der Dialog (walletBalanceDiffers), nicht diese
// Funktion; bei gleichem Saldo ist die Wahl egal (updatedAt der jüngeren Seite
// hält die watchGifts-Gate konsistent).
export function mergeSnapshots(local = {}, cloud = {}) {
  // „Neuer" = Seite mit der JÜNGEREN ECHTEN Datenänderung (rev = DATA_REV der
  // letzten Nutzdaten-Änderung). Der frühere Vergleich über snapshot.ts war
  // kaputt: die lokale Seite wird beim Reconcile FRISCH gesammelt (ts = jetzt)
  // und zählte damit IMMER als neuer — veraltete lokale Settings/Wallet/Profile
  // eines lange unbenutzten Geräts überschrieben so den aktuelleren Cloud-Stand
  // (Symptom: falsches Abzeichen-Equip/Coop-Name nach Desktop-Login).
  const localNewer = nz(local.rev) ? nz(local.rev) >= nz(cloud.rev) : nz(local.ts) >= nz(cloud.ts);
  const newer = localNewer ? local : cloud;
  return {
    ts: Math.max(nz(local.ts), nz(cloud.ts)),
    v: 1, label: 'merge',
    rev: Math.max(nz(local.rev), nz(cloud.rev)),
    // Einstellungen: CLOUD gewinnt immer (s. mergeSettingsCloudWins).
    settings: mergeSettingsCloudWins(local.settings, cloud.settings),
    activeGame: pickActiveGame(local.activeGame, cloud.activeGame),
    activeGameCoop: pickActiveGame(local.activeGameCoop, cloud.activeGameCoop),
    activeGameEndless: pickEndlessSlot(local.activeGameEndless, cloud.activeGameEndless),
    // Grabsteine zuerst: eine auf EINEM Geraet geloeschte/beendete Partie bleibt
    // weg, sonst holt die Union sie von der anderen Seite zurueck.
    savesGone: mergeSavesGone(local.savesGone, cloud.savesGone),
    saves: mergeSaves(local.saves, cloud.saves, mergeSavesGone(local.savesGone, cloud.savesGone)),
    stats: mergeNumericDeep(local.stats || {}, cloud.stats || {}),
    daily: mergeStreak(local.daily || {}, cloud.daily || {}, localNewer),
    history: mergeHistory(local.history, cloud.history),
    achievements: { ...(cloud.achievements || {}), ...(local.achievements || {}) },   // Union
    missions: mergeMissions(local.missions, cloud.missions),
    race: mergeNumericDeep(local.race || {}, cloud.race || {}),
    inventory: { ...(cloud.inventory || {}), ...(local.inventory || {}) },            // Union
    wallet: newer.wallet || (localNewer ? cloud.wallet : local.wallet) || {},
    walletLog: mergeWalletLogs(local.walletLog, cloud.walletLog),   // Herkunfts-Verlauf beider Seiten vereinigen
    completedGames: [...new Set([...(local.completedGames || []), ...(cloud.completedGames || [])])],
    profile: newer.profile || (localNewer ? cloud.profile : local.profile) || {},
    mixStats: mergeMixStats(local.mixStats, cloud.mixStats),   // Mix-Bestwerte: Maximum je Zähler
    story: mergeStory(local.story, cloud.story),               // Story: je Level die besseren Sterne/Zeit
  };
}
export function decideSync({ cloudExists, localRev, cloudRev, syncedRev, hasLocalData }) {
  if (!cloudExists) return 'uploadLocal';            // Cloud leer → lokale Daten hoch (Erst-Upload)
  if (syncedRev == null) {                           // Erstkontakt dieses Geräts mit diesem Account
    if (localRev === cloudRev) return 'inSync';      // identische Revision → nichts zu tun
    return 'takeCloud';                              // sonst IMMER Cloud übernehmen
  }
  const localChanged = localRev !== syncedRev;
  const cloudChanged = cloudRev !== syncedRev;
  if (cloudChanged) return 'takeCloud';              // Cloud geändert (evtl. auch lokal) → Cloud gewinnt
  if (localChanged) return 'uploadLocal';            // nur lokal geändert → hochladen
  return 'inSync';
}

// ─── Freunde: reine Sortier-/Statuslogik (ohne Firebase — unit-testbar) ────────
// Ein online:true-Knoten kann hängen bleiben (verwaister Browser hält die
// RTDB-Verbindung offen bzw. das onDisconnect ging verloren) — so ein „Geist"
// stünde sonst für immer als online in der Freundesliste. Deshalb zählt online
// nur mit FRISCHEM lastActive; app.js hält das eigene lastActive per Heartbeat
// aktuell (siehe pushPresence-Intervall dort).
export const PRESENCE_STALE_MS = 5 * 60 * 1000;
// Effektiver Online-Status einer Präsenz (rein): online-Flag UND Lebenszeichen
// jünger als PRESENCE_STALE_MS. Ohne Zeitstempel nie online („ewig online" ist
// genau der Fehlerfall). now-lastActive darf negativ sein (Serveruhr voraus).
export function presenceOnline(presence, now = Date.now()) {
  if (!presence || !presence.online) return false;
  const at = Number(presence.lastActive);
  if (!Number.isFinite(at) || at <= 0) return false;
  return now - at < PRESENCE_STALE_MS;
}
// Präsenz eines Freundes → grober Aktivitätsrang für die Sortierung (im Spiel > online > offline).
export function friendActivityRank(presence, now = Date.now()) {
  if (!presenceOnline(presence, now)) return 0; // offline/abgelaufen (auch mit veralteter game-Info)
  if (presence.game) return 2;                  // online und gerade in einer Partie
  return 1;                                     // online, aber nicht im Spiel
}
// Freundesliste nach Aktivität (absteigend) und dann alphabetisch nach Username sortieren.
// friends: [{ uid, username }], presenceByUid: { uid: {online,game,lastActive,...} }
export function sortFriends(friends, presenceByUid = {}, now = Date.now()) {
  return [...(friends || [])].sort((a, b) => {
    const ra = friendActivityRank(presenceByUid[a.uid], now);
    const rb = friendActivityRank(presenceByUid[b.uid], now);
    if (ra !== rb) return rb - ra;
    return String(a.username || '').localeCompare(String(b.username || ''));
  });
}

// Bestenliste nach Zeit AUFSTEIGEND (schnellste zuerst); ungültige/fehlende
// Zeiten ans Ende. Reine Funktion (unit-testbar, ohne Firebase).
export function sortLeaderboard(entries) {
  return [...(entries || [])].sort((a, b) => {
    const ta = Number(a && a.timeMs), tb = Number(b && b.timeMs);
    const va = Number.isFinite(ta) && ta > 0, vb = Number.isFinite(tb) && tb > 0;
    if (va && vb) return ta - tb || String(a.username || '').localeCompare(String(b.username || ''));
    if (va) return -1;
    if (vb) return 1;
    return 0;
  });
}

// ─── Hilfen ───────────────────────────────────────────────────────────────────
function currentUser(fb) { return fb.auth && fb.auth.currentUser; }
function userRef(fb, uid, sub) { return fb.ref(fb.db, `users/${uid}${sub ? '/' + sub : ''}`); }
// Kontoweite Haelfte (ein Knoten je NUTZER) und spieleigene Haelfte (ein Knoten je
// NUTZER UND SPIEL). Beide Spiele am selben Firebase-Projekt schrieben vorher
// denselben `data`-Knoten und vermischten damit Statistiken, Bestzeiten und
// Prestige (s. splitSnapshot in storage.js).
// Kopf-Felder (ts/v/label/rev) aus einer Snapshot-Haelfte entfernen — beim
// partiellen Admin-Update sollen NUR die wirklich gesetzten Felder reisen.
function stripHead(half) {
  const { ts, v, label, rev, ...rest } = half || {};
  return rest;
}
function accountRef(fb, uid, sub) { return userRef(fb, uid, `account${sub ? '/' + sub : ''}`); }
function gameRef(fb, uid, sub, game = gameId()) { return userRef(fb, uid, `games/${game}${sub ? '/' + sub : ''}`); }
// Beide Haelften lesen und zu EINEM Snapshot fuegen, wie ihn der Rest der App
// erwartet. UMZUG: existiert die spieleigene Haelfte noch nicht, wird EINMALIG der
// Alt-Knoten `users/{uid}/data` als Quelle genommen — so geht beim Wechsel nichts
// verloren. Der Alt-Knoten wird bewusst NICHT geloescht (Sicherheitsnetz).
async function readCloudSnapshot(fb, uid, g = gameId()) {
  const [acc, game] = await Promise.all([
    fb.get(accountRef(fb, uid)).then((x) => x.val()),
    fb.get(gameRef(fb, uid, '', g)).then((x) => x.val()),
  ]);
  if (acc || game) return { snap: joinSnapshot(acc || {}, game || {}), legacy: false, hadAccount: !!acc, hadGame: !!game };
  const legacy = (await fb.get(userRef(fb, uid, 'data'))).val();
  if (!legacy) return { snap: null, legacy: false, hadAccount: false, hadGame: false };
  log('account', 'Alt-Knoten uebernommen (einmaliger Umzug auf getrennte Spiel-Daten)', { rev: legacy.rev || 0 });
  return { snap: legacy, legacy: true, hadAccount: false, hadGame: false };
}
// Firebase RTDB lehnt Infinity/-Infinity/NaN ab und verwirft dann den GANZEN
// Schreibvorgang. Ein Solo-Spielstand hält hintsLeft = Infinity (unbegrenzte
// Hinweise, HINTS in config.js) — landete das ungefiltert im Session-Payload,
// schlug JEDES writeSession fehl (Multi-Device-Solo-Session synct nie, Log voll
// „Infinity in property 'hintsLeft'"). Nicht-endliche Zahlen daher zu null
// bereinigen (Empfänger setzt fehlende Felder auf ihre Defaults).
function sanitizeForFirebase(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  // undefined in einem Array waere ebenso ein harter Fehler; null laesst die
  // RTDB an dieser Stelle einfach aus (Raster heilt normalizeGrid beim Laden).
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : sanitizeForFirebase(x)));
  // Firebase-eigene Platzhalter — serverTimestamp() = {".sv":"timestamp"},
  // increment(n) = {".sv":{increment:n}} — tragen ABSICHTLICH einen Punkt im
  // Schluessel und muessen unveraendert durch. safeKey machte daraus sonst
  // {"_sv":…}, und statt der Serverzeit laege ein totes Objekt in der Datenbank
  // (z.B. updatedAt in Schreibvorgängen, die einen Zeitstempel tragen).
  if (isFirebaseSentinel(v)) return v;
  if (v && typeof v === 'object') {
    const out = {};
    for (const k in v) {
      const val = v[k];
      // undefined ist fuer die RTDB ein harter Fehler (nicht etwa „weglassen") —
      // ein einziges solches Feld liesse den GESAMTEN Schreibvorgang scheitern.
      if (val === undefined) continue;
      out[safeKey(k)] = sanitizeForFirebase(val);
    }
    return out;
  }
  return v;
}
// Die RTDB verbietet in Schluesseln: . # $ / [ ] und Steuerzeichen — ein
// einziger solcher Schluessel laesst den GESAMTEN Schreibvorgang scheitern
// (kein Teil-Write). In Coop Math Cross trug ein Raetsel den Schluessel "2.5":
// jeder Upload mit einem Raetsel im Snapshot warf, und das Coop-INIT wurde nie
// geschrieben. Die Raetsel HIER tragen keine solchen Schluessel (geprueft ueber
// alle Schwierigkeiten); das ist das Netz fuer alles Kuenftige.
function safeKey(k) {
  const s = String(k);
  // eslint-disable-next-line no-control-regex
  return /[.#$/[\]\u0000-\u001f\u007f]/.test(s) ? s.replace(/[.#$/[\]\u0000-\u001f\u007f]/g, '_') : s;
}
function isFirebaseSentinel(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, '.sv');
}
function usernameIndexRef(fb, name) { return fb.ref(fb.db, `usernames/${usernameKey(name)}`); }

// Aktueller Auth-Status für die UI (ohne Firebase zu laden, wenn nie verbunden).
export async function authState() {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (u && !u.isAnonymous) {
      const prof = (await fb.get(userRef(fb, u.uid, 'profile'))).val() || {};
      // E-Mail-Backfill: profile.email fehlt bei Alt-Accounts (aus der Zeit vor dem
      // Email-Feld) oder per Console angelegten Nutzern. Beim Start nachtragen bzw.
      // aktualisieren, damit der Admin die E-Mail IMMER sieht. Nur der Owner darf
      // sein eigenes profile/email schreiben (Rules) — fire-and-forget.
      if (u.email && prof.email !== u.email) {
        fb.set(userRef(fb, u.uid, 'profile/email'), u.email)
          .then(() => log('account', 'profile.email nachgetragen', { uid: u.uid }))
          .catch(() => {});
      }
      return { signedIn: true, uid: u.uid, email: u.email, username: prof.username || u.displayName || '', role: prof.role || 'user' };
    }
    return { signedIn: false, uid: u ? u.uid : null, anonymous: true };
  } catch (e) {
    log('account', 'authState fehlgeschlagen', e);
    return { signedIn: false, error: errKey(e) };
  }
}

// Live-Listener auf die EIGENE Rolle (/users/{uid}/profile/role). Feuert sofort,
// wenn der Admin-Status (z.B. per Console/anderem Admin) gesetzt/entfernt wird —
// so ist der angezeigte Admin-Status immer aktuell, ohne App-Neustart/Navigation.
// cb(role). Rückgabe: Abmelde-Funktion.
export async function watchRole(cb) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return () => {};
    const off = fb.onValue(userRef(fb, u.uid, 'profile/role'), (snap) => cb(snap.val() || 'user'));
    return () => { try { off(); } catch (_) {} };
  } catch (e) { log('account', 'watchRole fehlgeschlagen', e); return () => {}; }
}

// Firebase-Fehlercodes auf knappe i18n-Suffixe abbilden (UI zeigt t('account.err.'+suffix)).
export function errKey(e) {
  const c = ((e && e.code) || '') + ' ' + ((e && e.message) || '');
  // RTDB lehnt Schreibvorgänge ohne passende/veröffentlichte Rules mit
  // PERMISSION_DENIED ab — das ist der häufigste „Sync klappt nicht"-Fall.
  if (/permission[_-]?denied|permission/i.test(c)) return 'permissionDenied';
  if (c.includes('email-already-in-use')) return 'emailInUse';
  if (c.includes('invalid-email')) return 'invalidEmail';
  if (c.includes('weak-password')) return 'weakPassword';
  if (c.includes('wrong-password') || c.includes('invalid-credential')) return 'wrongPassword';
  if (c.includes('user-not-found')) return 'userNotFound';
  if (c.includes('too-many-requests')) return 'tooMany';
  if (c.includes('network')) return 'network';
  if (c.includes('operation-not-allowed')) return 'notEnabled'; // E-Mail/PW in der Console nicht aktiviert
  if (c.includes('requires-recent-login')) return 'reauth';
  return 'generic';
}

// ─── Registrierung ────────────────────────────────────────────────────────────
// Username muss eindeutig sein; ist der aktuelle Nutzer anonym, wird der Account
// per Linking auf DIESELBE uid gehoben (lokaler Fortschritt bleibt, coop-Identität
// stabil). Sonst frischer Account. Lädt anschließend die lokalen Daten hoch.
export async function signUp({ email, username, password }) {
  if (!isValidEmail(email)) return { ok: false, err: 'invalidEmail' };
  if (!isValidUsername(username)) return { ok: false, err: 'invalidUsername' };
  const pwIssue = passwordIssue(password);
  if (pwIssue) return { ok: false, err: pwIssue === 'tooShort' ? 'weakPassword' : pwIssue };
  try {
    const fb = await ensureFirebase();
    const a = fb.authMod;
    // Username-Eindeutigkeit prüfen
    const taken = (await fb.get(usernameIndexRef(fb, username))).val();
    if (taken) return { ok: false, err: 'usernameTaken' };
    const u = currentUser(fb);
    let cred;
    if (u && u.isAnonymous) {
      cred = await a.linkWithCredential(u, a.EmailAuthProvider.credential(email, password));
    } else {
      cred = await a.createUserWithEmailAndPassword(fb.auth, email, password);
    }
    const uid = cred.user.uid;
    try { await a.updateProfile(cred.user, { displayName: username }); } catch (_) {}
    await fb.set(usernameIndexRef(fb, username), uid);
    saveProfile({ displayName: username, accountId: uid, createdAt: Date.now() });
    await fb.set(userRef(fb, uid, 'profile'), {
      username, usernameKey: usernameKey(username), role: 'user', createdAt: fb.serverTimestamp(),
      email,  // nur Owner/Admin lesbar (Rules) — erlaubt Admin, eine Passwort-Reset-Mail auszulösen
    });
    await uploadLocal(fb, uid);
    log('account', 'Registrierung erfolgreich', { uid });
    return { ok: true, reload: true };
  } catch (e) {
    log('account', 'Registrierung fehlgeschlagen', e);
    return { ok: false, err: errKey(e) };
  }
}

// ─── Anmeldung (bestehender Account, evtl. anderes Gerät) ──────────────────────
export async function signIn({ email, password }) {
  if (!isValidEmail(email)) return { ok: false, err: 'invalidEmail' };
  try {
    const fb = await ensureFirebase();
    const cred = await fb.authMod.signInWithEmailAndPassword(fb.auth, email, password);
    const uid = cred.user.uid;
    // KEIN automatisches Überschreiben hier! Die Zusammenführung lokal↔Cloud
    // (inkl. Konflikt-Rückfrage) passiert beim nächsten Start über reconcile().
    // WICHTIG: accountId lokal festhalten, sonst zeigt die App nach dem Reload wieder
    // den Login (refreshAccountFromLocal liest loadProfile().accountId).
    saveProfile({ accountId: uid });
    log('account', 'Anmeldung erfolgreich', { uid });
    return { ok: true, reload: true };
  } catch (e) {
    log('account', 'Anmeldung fehlgeschlagen', e);
    return { ok: false, err: errKey(e) };
  }
}

export async function signOutAccount() {
  try {
    const fb = await ensureFirebase();
    await fb.authMod.signOut(fb.auth);
    saveProfile({ accountId: null });
    setSyncedRev(null);  // Basislinie fällt weg → nächster Login ist wieder „Erstkontakt"
    return { ok: true, reload: true };
  } catch (e) { log('account', 'Abmelden fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}

// Passwort direkt in der App ändern (neues Passwort, ohne das alte). Firebase
// verlangt dafür eine „frische" Anmeldung — ist die Session zu alt, kommt
// requires-recent-login (errKey 'reauth': kurz ab- und wieder anmelden).
export async function changePassword(newPw) {
  if (passwordIssue(newPw)) return { ok: false, err: 'weakPassword' };
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return { ok: false, err: 'notSignedIn' };
    await fb.authMod.updatePassword(u, newPw);
    log('account', 'Passwort geändert');
    return { ok: true };
  } catch (e) { log('account', 'Passwort ändern fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}

export async function resetPassword(email) {
  if (!isValidEmail(email)) return { ok: false, err: 'invalidEmail' };
  try {
    const fb = await ensureFirebase();
    await fb.authMod.sendPasswordResetEmail(fb.auth, email);
    return { ok: true };
  } catch (e) { return { ok: false, err: errKey(e) }; }
}

// Eigenen (eindeutigen) Username ändern: neuen /usernames-Index belegen, alten
// freigeben, /users/{uid}/profile/username(+Key) aktualisieren. Kollision wird
// abgefangen. Der freie Anzeigename (settings.coopName) bleibt davon unberührt.
export async function changeUsername(newName) {
  const norm = normalizeUsername(newName);
  if (!isValidUsername(norm)) return { ok: false, err: 'invalidUsername' };
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return { ok: false, err: 'notSignedIn' };
    const prof = (await fb.get(userRef(fb, u.uid, 'profile'))).val() || {};
    const oldName = prof.username || '';
    if (normalizeUsername(oldName) === norm) return { ok: true, unchanged: true, username: oldName };
    // Eindeutigkeit: neuer Key darf frei oder bereits mir gehören.
    const taken = (await fb.get(usernameIndexRef(fb, norm))).val();
    if (taken && taken !== u.uid) return { ok: false, err: 'usernameTaken' };
    await fb.set(usernameIndexRef(fb, norm), u.uid);          // neuen Index belegen
    if (oldName && usernameKey(oldName) !== usernameKey(norm)) {
      try { await fb.remove(usernameIndexRef(fb, oldName)); } catch (_) {}   // alten freigeben
    }
    await fb.set(userRef(fb, u.uid, 'profile/username'), norm);
    await fb.set(userRef(fb, u.uid, 'profile/usernameKey'), usernameKey(norm));
    try { await fb.authMod.updateProfile(u, { displayName: norm }); } catch (_) {}
    saveProfile({ displayName: norm });                        // lokal spiegeln (state.account.username)
    log('account', 'Username geändert', { uid: u.uid });
    return { ok: true, username: norm };
  } catch (e) { log('account', 'Username ändern fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}

// Live-Verfügbarkeitsprüfung eines Usernames (für Eingabefeld während der Änderung).
// Liefert einen Status ohne etwas zu ändern:
//   'invalid'   – Formatregeln verletzt
//   'unchanged' – identisch zum aktuellen eigenen Namen
//   'available' – Key frei (oder gehört bereits mir)
//   'taken'     – Key gehört einem anderen Nutzer
//   'error'     – Netz-/Firebase-Fehler (Speichern nicht sperren, changeUsername prüft final)
export async function checkUsernameAvailable(newName, currentName = '') {
  const norm = normalizeUsername(newName);
  if (!isValidUsername(norm)) return { ok: false, state: 'invalid', name: norm };
  if (currentName && normalizeUsername(currentName) === norm) return { ok: true, state: 'unchanged', name: norm };
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return { ok: false, state: 'error', name: norm };
    if (!currentName) {
      const prof = (await fb.get(userRef(fb, u.uid, 'profile'))).val() || {};
      if (prof.username && normalizeUsername(prof.username) === norm) return { ok: true, state: 'unchanged', name: norm };
    }
    const taken = (await fb.get(usernameIndexRef(fb, norm))).val();
    if (taken && taken !== u.uid) return { ok: false, state: 'taken', name: norm };
    return { ok: true, state: 'available', name: norm };
  } catch (e) { log('account', 'Username-Verfügbarkeit prüfen fehlgeschlagen', e); return { ok: false, state: 'error', name: norm }; }
}

// ─── Freunde & Präsenz ─────────────────────────────────────────────────────────
// Datenmodell:
//   /users/{uid}/friends/{friendUid}         = { username, since }   (beidseitig)
//   /users/{uid}/friendRequests/{fromUid}    = { username, ts }      (eingehende Anfragen)
//   /status/{uid}                            = { online, lastActive, game:{mode,difficulty,size,startedAt,pct}|null }
// Die Rules (database.rules.json) erlauben gezielt: eine Anfrage IN den Posteingang eines
// anderen schreiben (auth.uid === $fromUid) und sich selbst in dessen friends-Liste eintragen
// (auth.uid === $friendUid) — so funktioniert der beidseitige Freundschafts-Handschlag ohne
// Cloud Functions. /status ist für alle Angemeldeten lesbar, nur der Eigentümer schreibt.

let presenceRef = null;  // eigener /status-Knoten (für Updates während des Spiels)

// Freundschaftsanfrage an einen Username schicken.
export async function sendFriendRequest(targetUsername) {
  const norm = normalizeUsername(targetUsername);
  if (!isValidUsername(norm)) return { ok: false, err: 'invalidUsername' };
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return { ok: false, err: 'notSignedIn' };
    const myProf = (await fb.get(userRef(fb, u.uid, 'profile'))).val() || {};
    if (normalizeUsername(myProf.username || '') === norm) return { ok: false, err: 'selfFriend' };
    const targetUid = (await fb.get(usernameIndexRef(fb, norm))).val();
    if (!targetUid) return { ok: false, err: 'userNotFound' };
    if ((await fb.get(userRef(fb, u.uid, `friends/${targetUid}`))).exists()) return { ok: false, err: 'alreadyFriends' };
    await fb.set(fb.ref(fb.db, `users/${targetUid}/friendRequests/${u.uid}`), { username: myProf.username || '', ts: fb.serverTimestamp() });
    log('account', 'Freundschaftsanfrage gesendet', { to: targetUid });
    return { ok: true, targetUid };
  } catch (e) { log('account', 'Freundschaftsanfrage fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}

// Eingehende Anfrage annehmen: beide Seiten in die jeweilige friends-Liste eintragen.
export async function acceptFriendRequest(fromUid, fromUsername) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return { ok: false, err: 'notSignedIn' };
    const myProf = (await fb.get(userRef(fb, u.uid, 'profile'))).val() || {};
    const since = fb.serverTimestamp();
    await fb.set(userRef(fb, u.uid, `friends/${fromUid}`), { username: fromUsername || '', since });
    await fb.set(fb.ref(fb.db, `users/${fromUid}/friends/${u.uid}`), { username: myProf.username || '', since });
    await fb.remove(userRef(fb, u.uid, `friendRequests/${fromUid}`));
    log('account', 'Freundschaftsanfrage angenommen', { from: fromUid });
    return { ok: true };
  } catch (e) { log('account', 'Anfrage annehmen fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}

// Anfrage ablehnen (nur aus dem eigenen Posteingang entfernen).
export async function declineFriendRequest(fromUid) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return { ok: false, err: 'notSignedIn' };
    await fb.remove(userRef(fb, u.uid, `friendRequests/${fromUid}`));
    return { ok: true };
  } catch (e) { log('account', 'Anfrage ablehnen fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}

// Freund entfernen (beidseitig).
/**
 * Repariert Freundes-Eintraege OHNE Namen (rein transportseitig; die Zuordnung
 * selbst ist `uidToName`, unit-getestet).
 *
 * Der Name wird beim Handschlag EINMAL in den Eintrag geschrieben. War er in dem
 * Moment noch nicht bekannt, blieb er fuer immer leer und die Liste zeigte die
 * nackte uid (in Coop Math Cross gemeldet: „ganz komischer, kryptischer Name").
 * Dort lag es an Konten aus der Schwester-App; hier wird genau das mit dem Umzug
 * der Math-Cross-Konten in diese App passieren. Das Profil eines Freundes darf
 * man nicht lesen (Rules: nur Besitzer/Admin), wohl aber den Namensindex
 * `usernames` (.read fuer alle Angemeldeten) — also rueckwaerts darin suchen.
 * Der gefundene Name wird im eigenen Eintrag nachgetragen, damit die Suche nur
 * einmal noetig ist. Kein Entfernen/Neu-Hinzufuegen noetig.
 */
export function uidToName(index) {
  const out = {};
  for (const [name, uid] of Object.entries(index || {})) if (typeof uid === 'string' && !(uid in out)) out[uid] = name;
  return out;
}
export async function resolveFriendNames(friends) {
  const offen = (friends || []).filter((f) => f && f.uid && !String(f.username || '').trim());
  if (!offen.length) return null;
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return null;
    const namen = uidToName((await fb.get(fb.ref(fb.db, 'usernames'))).val());
    const gefunden = {};
    for (const f of offen) if (namen[f.uid]) gefunden[f.uid] = namen[f.uid];
    if (!Object.keys(gefunden).length) return null;
    // Im eigenen Eintrag nachtragen (fire-and-forget) — beim naechsten Start ist
    // der Name direkt da, ohne erneute Suche.
    for (const [uid, name] of Object.entries(gefunden)) {
      fb.set(userRef(fb, u.uid, `friends/${uid}/username`), name).catch(() => {});
    }
    log('account', 'Fehlende Freundes-Namen aus dem Namensindex ergaenzt', { anzahl: Object.keys(gefunden).length });
    return gefunden;
  } catch (e) { log('account', 'Freundes-Namen konnten nicht ergaenzt werden', e); return null; }
}

export async function removeFriend(friendUid) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return { ok: false, err: 'notSignedIn' };
    await fb.remove(userRef(fb, u.uid, `friends/${friendUid}`));
    await fb.remove(fb.ref(fb.db, `users/${friendUid}/friends/${u.uid}`));
    return { ok: true };
  } catch (e) { log('account', 'Freund entfernen fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}

// Live-Listener auf eigene Freundesliste + eingehende Anfragen. cb bekommt {friends,requests}.
// Rückgabe: Abmeldefunktion. Fehler → cb wird nie gerufen (App bleibt nutzbar).
export async function watchFriends(cb) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return () => {};
    const toArr = (val) => Object.entries(val || {}).map(([uid, v]) => ({ uid, username: (v && v.username) || '', ...v }));
    const off1 = fb.onValue(userRef(fb, u.uid, 'friends'), (snap) => cb({ friends: toArr(snap.val()) }));
    const off2 = fb.onValue(userRef(fb, u.uid, 'friendRequests'), (snap) => cb({ requests: toArr(snap.val()) }));
    return () => { try { off1(); off2(); } catch (_) {} };
  } catch (e) { log('account', 'watchFriends fehlgeschlagen', e); return () => {}; }
}

// Präsenz-Listener auf die /status-Knoten mehrerer Freunde. cb(uid, status|null).
export async function watchPresence(uids, cb) {
  try {
    const fb = await ensureFirebase();
    const offs = (uids || []).map((uid) => fb.onValue(fb.ref(fb.db, `status/${uid}`), (snap) => cb(uid, snap.val())));
    return () => { offs.forEach((o) => { try { o(); } catch (_) {} }); };
  } catch (e) { log('account', 'watchPresence fehlgeschlagen', e); return () => {}; }
}

// Circuit-Breaker: Schlägt ein Präsenz-/Sozial-Schreibzugriff mit PERMISSION_DENIED
// fehl (typisch: RTDB-Rules aus database.rules.json wurden in der Firebase-Console
// noch nicht veröffentlicht), wird der Knoten dauerhaft (für diese Session) blockiert.
// Sonst würde jeder Navigations-/Intervall-Aufruf denselben abgelehnten Schreibzugriff
// erneut versuchen (im Diagnoseprotokoll als PERMISSION_DENIED-Sturm sichtbar) und die
// RTDB-Verbindung unnötig auf Trab halten — auf iOS ein Mitverursacher, dass das OS die
// (durch die Dauerverbindung ohnehin schwerere) PWA aggressiver aus dem Speicher wirft.
let presenceBlocked = false;
function isPermissionDenied(e) { return !!e && (e.code === 'PERMISSION_DENIED' || /permission_denied/i.test(e.message || '')); }

// Eigene Präsenz veröffentlichen. game=null ⇒ online im Menü; game={...} ⇒ in einer Partie.
// onDisconnect setzt den Knoten beim Verbindungsabbruch auf offline.
export async function publishPresence(game = null, badge = null) {
  if (presenceBlocked) return;
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return;
    presenceRef = fb.ref(fb.db, `status/${u.uid}`);
    fb.onDisconnect(presenceRef).set({ online: false, lastActive: fb.serverTimestamp(), game: null });
    await fb.set(presenceRef, { online: true, lastActive: fb.serverTimestamp(), game: game || null, badge: badge || null });
  } catch (e) {
    if (isPermissionDenied(e)) { presenceBlocked = true; log('account', 'Präsenz deaktiviert (PERMISSION_DENIED — RTDB-Rules nicht veröffentlicht?)'); }
    else log('account', 'publishPresence fehlgeschlagen', e);
  }
}

// Beim Verlassen (Logout/Home) offline melden.
export async function clearPresence() {
  try {
    if (!presenceRef) return;
    const fb = await ensureFirebase();
    await fb.set(presenceRef, { online: false, lastActive: fb.serverTimestamp(), game: null });
  } catch (_) {}
}

// ─── Bestenliste (clientseitig, erste Ausbaustufe — ohne Cloud Functions nicht
// voll cheat-sicher; Rules erlauben nur den eigenen Eintrag zu schreiben) ───────
// Eigene (perfekte) Bestzeit für eine Schwierigkeit veröffentlichen. Überschreibt
// den eigenen Eintrag nur, wenn die neue Zeit besser ist (oder noch keiner da war).
// `game` VOR dem ersten await festhalten: ein Aufruf aus withGameScope (Start-
// Abgleich aller Spiele) hätte nach dem await sonst schon das aktive Spiel.
export async function publishBestTime(difficulty, timeMs, username, badge = null, game = gameId()) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous || !difficulty || !(timeMs > 0)) return;
    const ref = fb.ref(fb.db, `leaderboard/${game}/${difficulty}/${u.uid}`);
    const prev = (await fb.get(ref)).val();
    if (prev && typeof prev.timeMs === 'number' && prev.timeMs <= timeMs) return;
    await fb.set(ref, { username: username || '', timeMs, ts: fb.serverTimestamp(), badge: badge || null });
    log('account', 'Bestzeit veröffentlicht', { difficulty, timeMs });
  } catch (e) { log('account', 'publishBestTime fehlgeschlagen', e); }
}

// Das Abzeichen in ALLEN eigenen Bestenlisten-Einträgen auf den aktuell
// ausgerüsteten Stand bringen — aufgerufen, wenn der Nutzer sein Abzeichen wechselt,
// damit andere in der Bestenliste stets das aktuelle Icon vor dem Namen sehen (ohne
// Cloud Functions gibt es sonst kein Live-Update fremder Einträge). Nur BESTEHENDE
// Einträge werden angefasst (partielles Update behält timeMs/username → .validate ok).
export async function updateLeaderboardBadge(diffIds, badge = null) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous || !Array.isArray(diffIds) || !diffIds.length) return;
    let n = 0;
    for (const diff of diffIds) {
      try {
        const ref = fb.ref(fb.db, `leaderboard/${gameId()}/${diff}/${u.uid}`);
        const cur = (await fb.get(ref)).val();
        if (!cur || typeof cur.timeMs !== 'number') continue;   // nur vorhandene Einträge
        if ((cur.badge || null) === (badge || null)) continue;  // schon aktuell
        await fb.update(ref, { badge: badge || null });
        n++;
      } catch (_) { /* einzelner Fehlschlag darf die übrigen nicht stoppen */ }
    }
    if (n) log('account', 'Bestenlisten-Abzeichen aktualisiert', { count: n });
  } catch (e) { log('account', 'updateLeaderboardBadge fehlgeschlagen', e); }
}

// Bestenliste einer Schwierigkeit live beobachten. cb(sortedEntries). Rückgabe:
// Abmelde-Funktion.
// Eigene Bestenlisten-Einträge von vor einem Schwierigkeits-Umbau löschen (dann
// schreibt publishBestTime die neue Bestzeit). Fremde Einträge darf nur ihr
// Besitzer löschen — sie blendet watchLeaderboard aus.
export async function purgeStaleLeaderboard(game, cfg) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous || !cfg) return 0;
    let n = 0;
    for (const diff of cfg.diffs) {
      const ref = fb.ref(fb.db, `leaderboard/${game}/${diff}/${u.uid}`);
      const v = (await fb.get(ref)).val();
      if (v && (v.ts || 0) < cfg.since) { await fb.remove(ref); n++; }
    }
    log('account', 'Alte Bestenlisten-Einträge geprüft', { game, removed: n });
    return n;
  } catch (e) { log('account', 'purgeStaleLeaderboard fehlgeschlagen', e); return 0; }
}
export async function watchLeaderboard(difficulty, cb) {
  try {
    const fb = await ensureFirebase();
    const game = gameId();
    const reset = BEST_RESETS[game] && BEST_RESETS[game].diffs.includes(difficulty) ? BEST_RESETS[game].since : 0;
    const off = fb.onValue(fb.ref(fb.db, `leaderboard/${game}/${difficulty}`), (snap) => {
      // Einträge von vor einem Schwierigkeits-Umbau zählen nicht mehr (s. BEST_RESETS).
      const arr = Object.entries(snap.val() || {}).map(([uid, v]) => ({ uid, ...(v || {}) })).filter((e) => !reset || (e.ts || 0) >= reset);
      cb(sortLeaderboard(arr));
    });
    return () => { try { off(); } catch (_) {} };
  } catch (e) { log('account', 'watchLeaderboard fehlgeschlagen', e); return () => {}; }
}

// ─── Story-Bestenliste je Level ─────────────────────────────────────────────
// storyboard/{key}/{level}/{uid}. Geschrieben nur, wenn das neue Ergebnis besser
// ist (mehr Sterne, bei Gleichstand schneller) — s. storyBoardBetter in story.js.
export async function publishStoryResult(key, level, { stars, timeMs }, username, badge = null) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous || !key || !(level > 0)) return false;
    const next = { stars, timeMs: Math.round(timeMs) };
    const ref = fb.ref(fb.db, `storyboard/${key}/${level}/${u.uid}`);
    const prev = (await fb.get(ref)).val();
    if (!storyBoardBetter(next, prev)) return false;
    await fb.set(ref, { username: username || '', ...next, badge: badge || null, ts: fb.serverTimestamp() });
    log('account', 'Story-Bestwert veröffentlicht', { key, level, stars });
    return true;
  } catch (e) { log('account', 'publishStoryResult fehlgeschlagen', e); return false; }
}
// Einmal lesen (kein Live-Abo: die Liste steht in einem Ergebnis-/Detail-Fenster).
export async function fetchStoryBoard(key, level) {
  const t0 = Date.now();
  const fb = await ensureFirebase();
  const snap = await fb.get(fb.ref(fb.db, `storyboard/${key}/${level}`));
  const arr = Object.entries(snap.val() || {}).map(([uid, v]) => ({ uid, ...(v || {}) }));
  log('account', 'Story-Bestenliste geladen', { key, level, n: arr.length, tookMs: Date.now() - t0 });
  return sortStoryBoard(arr);
}

// ─── Lobby-Einladungen an Freunde (Coop/Wettkampf) ─────────────────────────────
// Modell: /users/{targetUid}/lobbyInvites/{myUid} = { code, mode, username, ts }.
// Ablehnung meldet der Eingeladene an /users/{inviterUid}/lobbyInviteResponses/{myUid}.
// Einen Freund in die eigene Lobby einladen (Raumcode + Modus).
export async function sendLobbyInvite(targetUid, { code, mode, username } = {}) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous || !targetUid || !code) return { ok: false, err: 'notSignedIn' };
    await fb.set(fb.ref(fb.db, `users/${targetUid}/lobbyInvites/${u.uid}`), {
      code, mode: mode || 'coop', username: username || '', ts: fb.serverTimestamp(),
    });
    log('account', 'Lobby-Einladung gesendet', { targetUid, mode });
    return { ok: true };
  } catch (e) { log('account', 'sendLobbyInvite fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}

// Eingehende Lobby-Einladungen live beobachten. cb(arr).
export async function watchLobbyInvites(cb) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return () => {};
    const off = fb.onValue(userRef(fb, u.uid, 'lobbyInvites'), (snap) => {
      cb(Object.entries(snap.val() || {}).map(([fromUid, v]) => ({ fromUid, ...(v || {}) })));
    });
    return () => { try { off(); } catch (_) {} };
  } catch (e) { log('account', 'watchLobbyInvites fehlgeschlagen', e); return () => {}; }
}

// Eigene (angenommene/abgelehnte) Einladung entfernen.
export async function removeLobbyInvite(fromUid) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous || !fromUid) return;
    await fb.set(userRef(fb, u.uid, `lobbyInvites/${fromUid}`), null);
  } catch (e) { log('account', 'removeLobbyInvite fehlgeschlagen', e); }
}

// Eigene, noch offene Einladung ZURÜCKZIEHEN (Gegenstück zu sendLobbyInvite):
// löscht users/{targetUid}/lobbyInvites/{eigene uid}. Die Rules erlauben das
// bereits ($fromUid darf schreiben) — beim Eingeladenen verschwindet das Banner
// live über seinen watchLobbyInvites-onValue.
export async function cancelLobbyInvite(targetUid) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous || !targetUid) return { ok: false, err: 'notSignedIn' };
    await fb.set(fb.ref(fb.db, `users/${targetUid}/lobbyInvites/${u.uid}`), null);
    log('account', 'Lobby-Einladung zurückgezogen', { targetUid });
    return { ok: true };
  } catch (e) { log('account', 'cancelLobbyInvite fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}

// Einladung ablehnen: dem Einladenden melden + eigene Einladung entfernen.
export async function declineLobbyInvite(fromUid, username) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous || !fromUid) return;
    await fb.set(fb.ref(fb.db, `users/${fromUid}/lobbyInviteResponses/${u.uid}`), {
      status: 'declined', username: username || '', ts: fb.serverTimestamp(),
    });
    await removeLobbyInvite(fromUid);
    log('account', 'Lobby-Einladung abgelehnt', { fromUid });
  } catch (e) { log('account', 'declineLobbyInvite fehlgeschlagen', e); }
}

// Einladung annehmen: dem Einladenden melden (damit sein „Eingeladen"-Button
// zurückspringt und er den Freund nach dem Verlassen erneut einladen kann) +
// eigene Einladung entfernen. Spiegelt declineLobbyInvite, nur mit status accepted.
export async function acceptLobbyInvite(fromUid, username) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous || !fromUid) return;
    await fb.set(fb.ref(fb.db, `users/${fromUid}/lobbyInviteResponses/${u.uid}`), {
      status: 'accepted', username: username || '', ts: fb.serverTimestamp(),
    });
    await removeLobbyInvite(fromUid);
    log('account', 'Lobby-Einladung angenommen', { fromUid });
  } catch (e) { log('account', 'acceptLobbyInvite fehlgeschlagen', e); }
}

// Antworten (Annahmen/Ablehnungen) auf eigene Einladungen beobachten. cb(arr).
export async function watchLobbyInviteResponses(cb) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return () => {};
    const off = fb.onValue(userRef(fb, u.uid, 'lobbyInviteResponses'), (snap) => {
      cb(Object.entries(snap.val() || {}).map(([targetUid, v]) => ({ targetUid, ...(v || {}) })));
    });
    return () => { try { off(); } catch (_) {} };
  } catch (e) { log('account', 'watchLobbyInviteResponses fehlgeschlagen', e); return () => {}; }
}

// Eine verarbeitete Antwort entfernen (nach Anzeige des Toasts).
export async function clearLobbyInviteResponse(targetUid) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous || !targetUid) return;
    await fb.set(userRef(fb, u.uid, `lobbyInviteResponses/${targetUid}`), null);
  } catch (e) { log('account', 'clearLobbyInviteResponse fehlgeschlagen', e); }
}

// Account + Cloud-Daten löschen (DSGVO: Recht auf Vergessenwerden, clientseitig).
export async function deleteAccount() {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return { ok: false, err: 'notSignedIn' };
    const prof = (await fb.get(userRef(fb, u.uid, 'profile'))).val() || {};
    if (prof.username) { try { await fb.remove(usernameIndexRef(fb, prof.username)); } catch (_) {} }
    await fb.remove(userRef(fb, u.uid));
    await fb.authMod.deleteUser(u);  // kann requires-recent-login werfen
    saveProfile({ accountId: null });
    return { ok: true, reload: true };
  } catch (e) { log('account', 'Account-Löschung fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}

// ─── Cloud-Sync ───────────────────────────────────────────────────────────────
// Das Inventar liegt BEWUSST in einem eigenen Knoten /users/{uid}/inventory und
// wird nur VEREINIGT (nie durch einen Client-Upload überschrieben) — so gehen
// Admin-Geschenke nicht verloren, selbst wenn ein anderes Gerät kurz darauf
// seinen Stand hochlädt. Der restliche Snapshot (Settings/Stats/…) liegt unter
// /users/{uid}/data.
async function mergeCloudInventory(fb, uid) {
  try { const cloud = (await fb.get(userRef(fb, uid, 'inventory'))).val(); if (cloud) mergeInventory(cloud); } catch (_) {}
}
// Öffentlich: das VOLLSTÄNDIGE Cloud-Union-Inventar (alle Geschenke) ins lokale
// Inventar vereinigen und zurückgeben. Nötig nach einer Admin-Selbstbearbeitung:
// der `data`-Snapshot enthält nur die zuletzt vom Nutzer HOCHGELADENE Inventar-
// Kopie — Items, die im Union-Knoten liegen (z.B. gerade freigeschaltet), aber
// noch nie synchronisiert wurden, fehlten sonst lokal bis zum nächsten Neustart.
export async function syncInventoryFromCloud(uid) {
  try { const fb = await ensureFirebase(); await mergeCloudInventory(fb, uid); } catch (_) {}
  return loadInventory();
}
// Lokal → Cloud. Danach ist die Basislinie (syncedRev) = aktuelle lokale Revision,
// d.h. lokal == Cloud == syncedRev (kein Konflikt beim nächsten Start).
async function uploadLocal(fb, uid, g = gameId()) {
  await mergeCloudInventory(fb, uid);                 // erst fremde/Geschenk-Items aufnehmen …
  // sanitizeForFirebase ist PFLICHT: die Aktivspiel-Slots tragen hintsLeft:
  // Infinity — unsaniert lehnte RTDB den GESAMTEN Snapshot-Write ab, sodass
  // während einer laufenden Partie NIE ein Upload durchkam (Symptom: kein
  // „Fortsetzen" auf dem Zweitgerät, veraltete Settings trotz Sync).
  const snap = withGameScope(g, () => collectExportData('sync'));
  // ZWEI Knoten statt einem: die kontoweite Haelfte teilen sich alle Spiele
  // desselben Kontos (ein Name, ein Guthaben, ein Shop, eine Tagesserie), die
  // spieleigene gehoert exklusiv DIESEM Spiel. Vorher lag beides in
  // `users/{uid}/data`, das beide Spiele voll ueberschrieben — so vermischten
  // sich Statistiken und Bestzeiten zwischen den Spielen.
  const halves = splitSnapshot(snap);
  await fb.set(accountRef(fb, uid), sanitizeForFirebase(halves.account));
  await fb.set(gameRef(fb, uid, '', g), sanitizeForFirebase(halves.game));
  await fb.set(userRef(fb, uid, 'inventory'), loadInventory());  // … dann die Union schreiben
  // Basislinie = GENAU die Revision, die jetzt in der Cloud liegt (snap.rev) —
  // NICHT das inzwischen weitergelaufene dataRev(). Das war ein harter Sync-
  // Killer: während einer Partie schreibt der Autosave alle 400 ms und bumpt
  // DATA_REV, also lag dataRev() nach den await-Roundtrips fast immer VOR
  // snap.rev. Damit galt dauerhaft syncedRev > cloudRev, und der
  // Fremd-Änderungs-Schutz in syncNow() ("cloudRev !== base") hielt JEDEN
  // weiteren Upload dieses Geräts für einen Fremd-Konflikt und übersprang ihn —
  // permanent. Ergebnis: das laufende Spiel (und alle Settings/Kosmetik) kamen
  // nie in der Cloud an, das Zweitgerät konnte nichts fortsetzen.
  withGameScope(g, () => setSyncedRev(nz(snap.rev)));
}
// Cloud → lokal (nur bei 'takeCloud' oder Nutzerwahl „Cloud behalten"). Überschreibt
// die lokalen Nutzdaten bewusst mit dem Cloud-Snapshot; Inventar bleibt vereinigt.
async function applyCloud(fb, uid, snap, g = gameId()) {
  // Guthaben-Diff VOR dem Überschreiben festhalten. NUR der durch den (mit-
  // importierten, Union-gemergten) Geldverlauf NICHT erklärte Rest wird als
  // Admin-Geschenk/-Entzug gebucht — erspieltes Geld anderer Geräte bringt
  // seine eigenen 'win'-Einträge mit und darf nie als Geschenk erscheinen
  // (so entstand der frühere „3 Admin-Geschenke à 4–8k"-Effekt beim Login).
  const prevBalance = loadWallet().balance || 0;
  const prevLog = loadWalletLog();
  if (snap) {
    const localInv = loadInventory();
    withGameScope(g, () => importFromFile(JSON.stringify(snap)));
    mergeInventory(localInv);                 // eigene Unlocks nicht verlieren
    const newBalance = loadWallet().balance || 0;
    // Residual-basiert ⇒ weiterhin doppelbuchungssicher (schon gebuchter Diff = 0).
    const residual = unexplainedWalletDelta(prevLog, loadWalletLog(), newBalance - prevBalance);
    if (residual !== 0) noteWalletTransaction(residual, residual > 0 ? 'gift' : 'adminRevoke');
  }
  await mergeCloudInventory(fb, uid);
  // WICHTIG: syncedRev muss GENAU dem entsprechen, was decideSync beim nächsten
  // Start als cloudRev berechnet (= snap.rev || 0). Früher wurde bei fehlendem
  // snap.rev auf dataRev() (durch den Import frisch hochgezählt, also != 0)
  // zurückgefallen → nächster reconcile sah cloudChanged (0 !== dataRev) → erneut
  // 'takeCloud' → safeReload → Endlos-Reload-Schleife (Splash→Menü). Jetzt bündig
  // mit dem, was der Vergleich sieht: fehlt der Cloud-rev, ist die Basislinie 0.
  const rev = (snap && snap.rev) || 0;
  setDataRev(rev); withGameScope(g, () => setSyncedRev(rev));   // lokal == Cloud (konsistent mit decideSync)
}

// Sync-Status (schnell, ohne Firebase zu laden) fürs UI/Trigger-Gating.
export function isSignedIn() { return !!loadProfile().accountId; }
export function lastSyncAt() { return loadLastSync(); }
function stampSynced() { const ts = Date.now(); saveLastSync(ts); return ts; }

// Zwei WIRKLICH verschiedene offene Partien im selben Slot: die Cloud-Partie
// gilt (sie ist geräteübergreifend die zuletzt gesyncte), die lokale wandert in
// die Bibliothek, damit sie über „Weitere Spielstände" fortsetzbar bleibt.
// Liefert, ob es einen solchen Konflikt gab.
function keepCloudGames(merged, local = {}, cloud = {}) {
  let hit = false;
  for (const [k, kind] of [['activeGame', 'solo'], ['activeGameEndless', 'endless'], ['activeGameCoop', null]]) {
    const l = local[k], c = cloud && cloud[k];
    if (!l || !c || !(l.gameId || '') || !(c.gameId || '') || l.gameId === c.gameId) continue;
    hit = true;
    merged[k] = c;
    if (kind && !l.pending) {
      const id = (kind === 'endless' && l.endless && l.endless.runId) || l.gameId;
      merged.saves = mergeSaves(merged.saves || [], [{ ...l, id, kind, ts: l.ts || Date.now() }], merged.savesGone || {});
    }
  }
  return hit;
}

// ── Abgleich beim Start: entscheidet git-artig lokal vs. Cloud. Bei echter
// Divergenz gewinnt IMMER die Cloud (decideSync liefert nie mehr 'conflict'),
// es gibt also keinen Auswahldialog mehr.
export async function reconcile(g = gameId()) {
  if (!isSignedIn()) return { decision: 'skip' };
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return { decision: 'skip' };
    const { snap } = await readCloudSnapshot(fb, u.uid, g);
    const scoped = (fn) => withGameScope(g, fn);
    const decision = scoped(() => decideSync({
      cloudExists: !!snap,
      localRev: dataRev(),
      cloudRev: snap ? (snap.rev || 0) : 0,
      syncedRev: syncedRev(),
      hasLocalData: hasLocalData(),
    }));
    // Die Cloud gewinnt formal — statt sie aber BLIND über lokale Daten zu
    // schreiben, wird INHALTLICH aufgelöst: alles Mergebare fließt verlustfrei
    // zusammen (mergeSnapshots; Einstellungen davon ausgenommen, dort gewinnt die
    // Cloud bewusst komplett). Gefragt wird nur bei Guthaben-/Spielstand-Konflikt.
    // Bedingung bewusst NUR noch „Cloud gewinnt formal UND es gibt lokale Daten":
    // die frühere Zusatzhürde isDivergent() ist per Definition false, solange
    // syncedRev==null (Erstkontakt dieses Geräts) — genau dann lief also ein
    // BLINDES applyCloud und überschrieb den lokalen Stand (z.B. anonym erspielter
    // Fortschritt oder lokal gesetzte Kosmetik beim ersten Login auf dem Desktop).
    // Jetzt wird immer inhaltlich gemergt, wenn lokal überhaupt etwas zu verlieren ist.
    if (decision === 'takeCloud' && scoped(hasLocalData)) {
      const localData = scoped(() => collectExportData('conflict'));
      // Gefragt wird NUR bei den zwei Dingen, die keine Automatik entscheiden darf:
      //  • Guthaben (Käufe lassen es legitim SINKEN — Raten würde Käufe erstatten)
      //  • zwei verschiedene offene Partien (offline weitergespielt, nie gesynct)
      // Alles andere (Einstellungen: Cloud gewinnt; Fortschritt/Inventar: Union/Max)
      // wird weiterhin still und verlustfrei zusammengeführt.
      // Gefragt wird nur noch, wenn BEIDE Seiten beim Guthaben-Vergleich einen
      // Vorteil haben (walletChoice). Zwei verschiedene offene Partien fragen
      // nicht mehr: die Cloud-Partie gilt, die lokale bleibt in der Bibliothek
      // („Weitere Spielstände") und als Sicherheitskopie erhalten.
      const pick = walletChoice(localData, snap);
      if (pick === 'ask') {
        log('account', 'reconcile', { decision: 'conflict', reason: 'wallet' });
        return { decision: 'conflict', reason: 'wallet', game: g, cloud: snap, localData, cloudTs: (snap && snap.ts) || 0, localTs: dataRev() };
      }
      // Sonst stiller verlustfreier Merge. Die verdrängte Seite wird vorher als
      // Backup gesichert (nie still verloren).
      const t0 = Date.now();
      scoped(() => saveConflictBackup(pick === 'local' ? { side: 'cloud', data: snap } : { side: 'local', data: localData }));
      const merged = mergeSnapshots(localData, snap);
      if (pick === 'cloud' && snap && snap.wallet) merged.wallet = snap.wallet;
      else if (pick === 'local' && localData.wallet) merged.wallet = localData.wallet;
      const gameDiff = keepCloudGames(merged, localData, snap);
      scoped(() => importFromFile(JSON.stringify(merged)));
      await uploadLocal(fb, u.uid, g); stampSynced();
      log('account', 'reconcile', { game: g, decision: 'merged', wallet: pick, gameConflict: gameDiff, tookMs: Date.now() - t0 });
      return { decision: 'merged' };
    }
    if (decision === 'uploadLocal') { await uploadLocal(fb, u.uid, g); stampSynced(); }
    else if (decision === 'takeCloud') { await applyCloud(fb, u.uid, snap, g); stampSynced(); }
    else if (decision === 'inSync') { await mergeCloudInventory(fb, u.uid); }
    log('account', 'reconcile', { game: g, decision });
    return { decision };
  } catch (e) { log('account', 'reconcile fehlgeschlagen', e); return { decision: 'error', err: errKey(e) }; }
}

// ── Abgleich ALLER Spiele in einem Durchgang (Nutzerwunsch: „eine App, die
// immer alles aktuell hat" — nicht erst beim Auswählen eines Spiels laden und
// dann ggf. erneut nachfragen). Das aktive Spiel zuerst, dann die übrigen.
// Konto-Daten (Guthaben, Einstellungen, Inventar) sind für alle Spiele dieselben:
// fragt der Guthaben-Vergleich, hält der Durchgang an (nach der Wahl lädt die App
// neu und gleicht den Rest ab — dann ohne Frage). Liefert die Entscheidung für
// das aktive Spiel und `changed`, wenn irgendwo Cloud-Daten übernommen wurden.
export async function reconcileAll(games = []) {
  const active = gameId();
  const order = [active, ...games.filter((x) => x && x !== active)];
  const t0 = Date.now();
  const res = { decision: 'inSync', changed: false, games: {} };
  for (const g of order) {
    const r = await reconcile(g);
    res.games[g] = r.decision;
    if (r.decision === 'conflict') return { ...r, games: res.games };
    if (r.decision === 'takeCloud' || r.decision === 'merged') res.changed = true;
    if (g === active) res.decision = r.decision;
    if (r.decision === 'skip') break;   // nicht angemeldet / anonym — gilt für alle
  }
  log('account', 'Abgleich aller Spiele', { ...res.games, changed: res.changed, tookMs: Date.now() - t0 });
  return res;
}

// Auflösung des Versions-Mismatch nach Nutzerwahl. Die Wahl betrifft NUR noch
// das GUTHABEN ('local' = Saldo dieses Geräts, 'cloud' = Cloud-Saldo) — alle
// übrigen Fortschritte beider Seiten werden verlustfrei gemergt (mergeSnapshots),
// niemand verliert mehr Siege/Käufe/Erfolge durch die Wahl. Die unterlegene
// Seite wird IMMER als Backup gesichert (nie still gelöscht). Danach lädt
// app.js sauber neu.
export async function resolveConflict(choice) {
  if (!isSignedIn()) return { ok: false, skipped: true };
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return { ok: false, skipped: true };
    const { snap } = await readCloudSnapshot(fb, u.uid);
    const localData = collectExportData('conflict-local');
    saveConflictBackup(choice === 'cloud' ? { side: 'local', data: localData } : { side: 'cloud', data: snap });
    const merged = mergeSnapshots(localData, snap || {});
    merged.wallet = (choice === 'cloud' ? (snap && snap.wallet) : localData.wallet) || {};
    // Nur die TATSÄCHLICH kollidierenden Aktivspiel-Slots folgen der Wahl — bei
    // allen anderen bleibt der verlustfreie Merge (sonst würde „Cloud behalten"
    // eine Partie löschen, die es nur lokal gibt und um die es gar nicht ging).
    for (const k of ['activeGame', 'activeGameCoop', 'activeGameEndless']) {
      const l = localData[k], c = (snap || {})[k];
      if (l && c && (l.gameId || '') && (c.gameId || '') && l.gameId !== c.gameId) {
        merged[k] = choice === 'cloud' ? c : l;
      }
    }
    importFromFile(JSON.stringify(merged));
    await uploadLocal(fb, u.uid); stampSynced();
    log('account', 'Versions-Mismatch aufgelöst', { choice, merged: true });
    return { ok: true };
  } catch (e) { log('account', 'resolveConflict fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}

// ─── Multi-Device: autoritative Aktivspiel-Session (/users/{uid}/session) ───────
// Getrennt vom periodischen Nutzdaten-Sync (data/): die Session ist der geräte-
// übergreifende Single Source of Truth für die LAUFENDE Partie. Nur für echte
// (nicht-anonyme) Accounts — anonym = ein Gerät, kein Cross-Device.
async function sessionCtx() {
  if (!isSignedIn()) return null;
  const fb = await ensureFirebase();
  const u = currentUser(fb);
  if (!u || u.isAnonymous) return null;
  return { fb, uid: u.uid };
}
// Cloud-Session lesen (roh). null wenn nicht angemeldet/keine.
export async function readSession() {
  try {
    const c = await sessionCtx();
    if (!c) return null;
    return (await c.fb.get(gameRef(c.fb, c.uid, 'session'))).val() || null;
  } catch (e) { log('account', 'readSession fehlgeschlagen', e); return null; }
}
// Session schreiben per Compare-and-Set (RTDB-Transaktion). baseRev = die für
// DIESE gameId zuletzt gesehene Cloud-rev. Ein veraltetes Gerät (das eine höhere
// Fremd-rev derselben Partie nicht kennt) bricht ab → { ok:false, stale:true },
// statt den neueren Stand zu überschreiben. Fremde/neue gameId (= bewusster Start/
// Übernahme) schreibt immer und beansprucht die Partie (Auto-Handoff, neuester
// gewinnt). rev wächst strikt monoton (cur.rev+1); updatedAt = serverTime.
export async function writeSession({ gameId, status, payload, appBuild, schema, baseRev = 0 }) {
  try {
    const c = await sessionCtx();
    if (!c) return { ok: false, skipped: true };
    const dev = deviceId();
    const ref = gameRef(c.fb, c.uid, 'session');
    const res = await c.fb.runTransaction(ref, (cur) => {
      if (cur && cur.gameId === gameId && (cur.rev || 0) > baseRev && cur.deviceId !== dev) {
        return undefined; // veraltet für dieselbe Partie → abbrechen
      }
      const rev = ((cur && cur.rev) || 0) + 1;
      return { gameId, rev, status, deviceId: dev, updatedAt: c.fb.serverTimestamp(), appBuild: appBuild || 0, schema: schema || 0, payload: payload ? sanitizeForFirebase(payload) : null };
    });
    if (!res.committed) { log('account', 'writeSession abgebrochen (veraltet)', { gameId, baseRev }); return { ok: false, stale: true }; }
    const val = res.snapshot.val();
    return { ok: true, rev: val ? val.rev : null, session: val };
  } catch (e) { log('account', 'writeSession fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}
// Live-Listener auf die eigene Session — feuert sofort, wenn ein anderes Gerät die
// Partie startet/pausiert/beendet (Live-Invalidierung). Gibt eine Unsubscribe-Fn zurück.
export async function watchSession(cb) {
  try {
    const c = await sessionCtx();
    if (!c) return () => {};
    const ref = gameRef(c.fb, c.uid, 'session');
    // onValue (modular API) liefert die Unsubscribe-Funktion direkt zurück.
    const unsub = c.fb.onValue(ref, (snap) => { try { cb(snap.val() || null); } catch (_) {} });
    return () => { try { unsub && unsub(); } catch (_) {} };
  } catch (e) { log('account', 'watchSession fehlgeschlagen', e); return () => {}; }
}

// SOFORTIGER Upload ALLER Daten in die Cloud. Liefert { ok, ts } bzw.
// { ok:false, skipped:true } wenn nicht eingeloggt (dann rein lokal, kein Fehler).
let _lastSyncUpAt = 0;
export async function syncNow() {
  if (!isSignedIn()) return { ok: false, skipped: true };
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return { ok: false, skipped: true };
    // Fremd-Änderungs-Schutz: Wurde die Cloud seit unserem letzten Sync von
    // JEMAND ANDEREM geändert (Admin-Editor, anderes Gerät), würde der blinde
    // Upload diese Änderung überschreiben — genau so verschwanden Admin-Edits
    // binnen Sekunden wieder. Dann Upload überspringen; der nächste App-Start
    // übernimmt die Cloud (reconcile: cloudChanged ⇒ takeCloud). Kostet nur
    // einen Mini-Read (data/rev), kein voller Snapshot.
    const base = syncedRev();
    if (base != null) {
      const cloudRev = (await fb.get(gameRef(fb, u.uid, 'rev'))).val() || 0;
      if (cloudRev !== base && cloudRev !== dataRev()) {
        log('account', 'Cloud extern geändert — Upload übersprungen (Übernahme beim nächsten Start)');
        return { ok: false, skipped: true, cloudNewer: true };
      }
    }
    await uploadLocal(fb, u.uid);
    _lastSyncUpAt = Date.now();
    const ts = stampSynced();
    log('account', 'Cloud-Sync hochgeladen', { uid: u.uid });
    return { ok: true, ts };
  } catch (e) { log('account', 'Cloud-Sync fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}

// Best-effort, entprellter Upload (mehrere schnelle Aufrufe → ein Upload). No-op ohne Login.
// MINDESTABSTAND (SYNC_MIN_GAP_MS): Selbst wenn während des Spiels häufig ausgelöst,
// wird höchstens alle 30 s hochgeladen. Vorher konnte der 4s-Entpreller effektiv alle
// paar Sekunden einen vollständigen Snapshot (inkl. Spielbrett) + 3 Firebase-Ops
// serialisieren → Dauer-Speicher-/Socket-Churn, der auf iOS harte Prozess-Kills mitten
// im Spiel begünstigt. Der lokale Autosave (alle 400 ms) schützt den Fortschritt weiter,
// unabhängig vom Cloud-Upload.
let _syncTimer = null;
const SYNC_MIN_GAP_MS = 30000;
export function scheduleSyncUp() {
  if (_syncTimer || !isSignedIn()) return;
  const wait = Math.max(4000, SYNC_MIN_GAP_MS - (Date.now() - _lastSyncUpAt));
  _syncTimer = setTimeout(() => { _syncTimer = null; syncNow(); }, wait);
}

// ─── Admin (nur wirksam, wenn die eigene Rolle 'admin' ist — RTDB-Rules erzwingen
// das serverseitig; die UI blendet die Funktionen nur entsprechend ein). ───────
// ─── Umzug des Math-Cross-Kontos ──────────────────────────────────────────────
// Die alte App „Coop Math Cross" hängt am SELBEN Firebase-Projekt, legt aber
// alles unter `mc/` ab (dieselbe uid, getrennte Daten). Mit dem Zusammenlegen
// gibt es EIN Konto: beim ersten Start mit Anmeldung wird `mc/users/{uid}`
// einmalig übernommen. Regeln (mit dem Nutzer abgestimmt): Guthaben ADDIEREN,
// Inventar und Freunde vereinigen, der Number-Sums-Name gewinnt (ein reines
// Math-Cross-Konto bringt seinen Namen und seine Einstellungen mit), die
// Math-Cross-Spieldaten landen in `users/{uid}/games/mathcross`. Die Daten unter
// `mc/` bleiben stehen (die alte App läuft weiter). Einmaligkeit über
// `users/{uid}/migratedFromMc` (Transaktion → nie doppelt gutgeschrieben, auch
// wenn zwei Geräte gleichzeitig starten).
export const MC_GAME_ID = 'mathcross';
const MC_STALE_CLAIM_MS = 10 * 60 * 1000;   // ein abgebrochener Lauf darf nach 10 min neu starten

/**
 * Was übernommen wird — rein (unit-getestet). `mc` = Inhalt von `mc/users/{uid}`,
 * `ns` = { profile, friends, game, settings, daily } dieses Kontos.
 */
export function planCloudMcMigration(mc, ns = {}) {
  if (!mc || typeof mc !== 'object') return null;
  const mcGame = mc.games && mc.games[MC_GAME_ID];
  // Neue Ablage (account + games/mathcross) oder der Alt-Knoten `data`.
  const snap = (mc.account || mcGame) ? joinSnapshot(mc.account || {}, mcGame || {}) : (mc.data || null);
  const hasAnything = !!(snap || (mc.inventory && Object.keys(mc.inventory).length) || mc.profile || mc.friends);
  if (!hasAnything) return null;
  const s = snap || {};
  const coins = Math.max(0, Math.floor(Number(s.wallet && s.wallet.balance) || 0));
  const inventory = { ...(s.inventory || {}), ...(mc.inventory || {}) };

  // Spieldaten: gibt es hier schon Math-Cross-Daten (in der neuen App gespielt),
  // wird verlustfrei gemergt, sonst übernommen.
  let game = null;
  const mcHalf = splitSnapshot(s).game;
  const hasGameData = GAME_FIELDS.some((k) => mcHalf[k] !== undefined);
  if (hasGameData) {
    const merged = ns.game ? splitSnapshot(mergeSnapshots(joinSnapshot({}, ns.game), joinSnapshot({}, mcHalf))).game : mcHalf;
    const { label, v, ...rest } = merged;
    game = rest;
  }

  const nsFriends = ns.friends || {};
  const friends = {};
  for (const [fUid, f] of Object.entries(mc.friends || {})) {
    if (!f || nsFriends[fUid]) continue;
    friends[fUid] = { username: f.username || '', since: f.since || Date.now() };
  }

  // Name: Number Sums gewinnt. Nur ein Konto, das hier noch KEINEN Namen hat
  // (reines Math-Cross-Konto), übernimmt Namen und Einstellungen.
  const nsHasName = !!(ns.profile && ns.profile.username);
  const mcName = mc.profile && mc.profile.username;
  const profile = !nsHasName && mcName
    ? { username: mcName, usernameKey: usernameKey(mcName), email: mc.profile.email || null }
    : null;
  const settings = !nsHasName && s.settings ? { ...(ns.settings || {}), ...s.settings } : null;
  // Tages-Serie: eine Serie je Konto — die zuletzt gepflegte gilt (mergeStreak).
  const daily = s.daily ? mergeStreak(ns.daily || {}, s.daily, true) : null;

  return { coins, inventory, game, friends, profile, settings, daily };
}

/**
 * Den Umzug ausführen (einmal je Konto). Liefert { done, coins, … } oder
 * { skipped } / { already }. app.js ruft das nach dem Start-Abgleich auf.
 */
export async function migrateFromMathCross() {
  if (!isSignedIn()) return { skipped: true };
  const t0 = Date.now();
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return { skipped: true };
    const uid = u.uid;
    const flagRef = userRef(fb, uid, 'migratedFromMc');
    const flag = (await fb.get(flagRef)).val();
    if (flag && (flag.state === 'done' || flag.state === 'empty')) return { already: true };

    const mc = (await fb.get(fb.ref(fb.db, `mc/users/${uid}`))).val();
    if (!mc) {
      await fb.set(flagRef, { state: 'empty', ts: fb.serverTimestamp() });
      log('account', 'Math-Cross-Umzug: kein Math-Cross-Konto vorhanden');
      return { empty: true };
    }
    // Anspruch per Transaktion: nur EIN Gerät führt den Umzug aus.
    const me = deviceId();
    const claim = await fb.runTransaction(flagRef, (cur) => {
      if (cur && cur.state !== 'running') return undefined;
      if (cur && cur.state === 'running' && Date.now() - (cur.claimedAt || 0) < MC_STALE_CLAIM_MS && cur.device !== me) return undefined;
      return { state: 'running', device: me, claimedAt: Date.now(), coinsDone: !!(cur && cur.coinsDone) };
    });
    if (!claim.committed) return { already: true };
    const coinsDone = !!(claim.snapshot.val() || {}).coinsDone;

    const [nsProfile, nsFriends] = await Promise.all([
      fb.get(userRef(fb, uid, 'profile')).then((x) => x.val()),
      fb.get(userRef(fb, uid, 'friends')).then((x) => x.val()),
    ]);
    const local = collectExportData('mc');
    const plan = planCloudMcMigration(mc, { profile: nsProfile, friends: nsFriends, settings: local.settings, daily: local.daily });
    if (!plan) {
      await fb.set(flagRef, { state: 'empty', ts: fb.serverTimestamp() });
      return { empty: true };
    }

    // 1) Kontoweites lokal buchen (Guthaben mit Geldverlauf-Eintrag, Inventar,
    //    ggf. Einstellungen/Serie) und hochladen — wie jede andere Änderung.
    if (plan.coins > 0 && !coinsDone) grantCurrency(plan.coins, 'migration', { from: MC_GAME_ID, cloud: true });
    mergeInventory(plan.inventory);
    const partial = {};
    if (plan.settings) partial.settings = plan.settings;
    if (plan.daily) partial.daily = plan.daily;
    if (Object.keys(partial).length) importFromFile(JSON.stringify(partial));
    await uploadLocal(fb, uid);
    await fb.update(flagRef, { coinsDone: true });

    // 2) Spieldaten nach users/{uid}/games/mathcross (frische rev, damit jedes
    //    Gerät sie beim nächsten Start übernimmt).
    //    Erst JETZT lesen: der Upload eben hat (falls hier gerade Math Cross
    //    läuft) die lokalen Math-Cross-Daten geschrieben, die nicht verloren gehen dürfen.
    let game = null;
    if (plan.game) {
      const nsGame = (await fb.get(userRef(fb, uid, `games/${MC_GAME_ID}`))).val();
      game = planCloudMcMigration(mc, { profile: nsProfile, friends: nsFriends, game: nsGame }).game;
      const now = Date.now();
      await fb.set(userRef(fb, uid, `games/${MC_GAME_ID}`), sanitizeForFirebase({ ...game, ts: now, rev: now }));
    }
    // 3) Freunde (die Gegenseite trägt uns bei IHREM Umzug selbst ein).
    for (const [fUid, f] of Object.entries(plan.friends)) {
      await fb.set(userRef(fb, uid, `friends/${fUid}`), f);
    }
    // 4) Name für ein reines Math-Cross-Konto — nur, wenn er im gemeinsamen
    //    Namensindex frei ist (oder schon uns gehört).
    let nameTaken = false;
    if (plan.profile) {
      const owner = (await fb.get(usernameIndexRef(fb, plan.profile.username))).val();
      if (!owner || owner === uid) {
        if (!owner) await fb.set(usernameIndexRef(fb, plan.profile.username), uid);
        await fb.update(userRef(fb, uid, 'profile'), {
          username: plan.profile.username, usernameKey: plan.profile.usernameKey,
          ...(nsProfile && nsProfile.role ? {} : { role: 'user', createdAt: fb.serverTimestamp() }),
          ...(plan.profile.email ? { email: plan.profile.email } : {}),
        });
        saveProfile({ displayName: plan.profile.username });
      } else nameTaken = true;
    }
    const result = { coins: coinsDone ? 0 : plan.coins, items: Object.keys(plan.inventory).length, game: !!game, settings: !!plan.settings, friends: Object.keys(plan.friends).length, name: !!plan.profile && !nameTaken, nameTaken };
    await fb.set(flagRef, { state: 'done', ts: fb.serverTimestamp(), ...result });
    log('account', 'Math-Cross-Konto uebernommen', { ...result, tookMs: Date.now() - t0 });
    return { done: true, ...result };
  } catch (e) {
    log('account', 'Math-Cross-Umzug fehlgeschlagen', e);
    return { error: errKey(e) };
  }
}

export async function adminFindUser(username) {
  if (!isValidUsername(username)) return { ok: false, err: 'invalidUsername' };
  try {
    const fb = await ensureFirebase();
    const uid = (await fb.get(usernameIndexRef(fb, username))).val();
    if (!uid) return { ok: false, err: 'userNotFound' };
    const profile = (await fb.get(userRef(fb, uid, 'profile'))).val() || {};
    const inventory = (await fb.get(userRef(fb, uid, 'inventory'))).val() || {};
    const acc = (await fb.get(accountRef(fb, uid))).val() || {};
    return { ok: true, uid, profile, inventory, wallet: acc.wallet || { balance: 0 } };
  } catch (e) { log('account', 'adminFindUser fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}
// ALLE User für den Admin-Browser laden. Primär via /users (ein Read — braucht
// eine Admin-.read-Regel auf /users). Fällt das mit PERMISSION_DENIED aus (Regel
// noch nicht veröffentlicht), Fallback über den /usernames-Index (für jeden
// auth-Nutzer lesbar) + Profil je uid — funktioniert mit den bestehenden Rules.
export async function adminListUsers() {
  try {
    const fb = await ensureFirebase();
    const shape = (uid, u) => ({
      uid,
      username: (u.profile && u.profile.username) || '',
      role: (u.profile && u.profile.role) || 'user',
      email: (u.profile && u.profile.email) || '',
      // Guthaben ist KONTOWEIT (users/{uid}/account); `data` bleibt Rueckfall fuer
      // Konten, die seit dem Umzug noch nicht gesynct haben.
      balance: (u.account && u.account.wallet && u.account.wallet.balance)
        || (u.data && u.data.wallet && u.data.wallet.balance) || 0,
      hasSkin: !!(u.inventory && u.inventory.dynamicColor),
      createdAt: (u.profile && u.profile.createdAt) || 0,
      itemCount: u.inventory ? Object.keys(u.inventory).length : 0,
      profile: u.profile || {},
      inventory: u.inventory || {},
    });
    let list;
    try {
      const all = (await fb.get(fb.ref(fb.db, 'users'))).val() || {};
      list = Object.entries(all).map(([uid, u]) => shape(uid, u));
    } catch (e) {
      // Fallback: Index + Einzelabrufe.
      const idx = (await fb.get(fb.ref(fb.db, 'usernames'))).val() || {};
      const uids = [...new Set(Object.values(idx))];
      list = await Promise.all(uids.map(async (uid) => {
        const profile = (await fb.get(userRef(fb, uid, 'profile'))).val() || {};
        const account = (await fb.get(accountRef(fb, uid))).val() || {};
        const inventory = (await fb.get(userRef(fb, uid, 'inventory'))).val() || {};
        return shape(uid, { profile, account, inventory });
      }));
    }
    // Eigene E-Mail auffüllen: profile.email kann fehlen (z.B. per Console
    // gebootstrappter Admin ohne den Signup-Schreibvorgang) — für den eingeloggten
    // Nutzer liefert Auth aber die echte E-Mail. Bei fremden Nutzern bleibt nur die
    // (Rules-geschützte) profile.email-Kopie.
    const self = currentUser(fb);
    if (self && self.email) { const me = list.find((u) => u.uid === self.uid); if (me && !me.email) me.email = self.email; }
    list.sort((a, b) => (a.username || a.uid).localeCompare(b.username || b.uid));
    log('account', 'Admin: User-Liste geladen', { count: list.length });
    return { ok: true, users: list };
  } catch (e) { log('account', 'adminListUsers fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}
export async function adminGrantItem(uid, itemId) {
  try {
    const fb = await ensureFirebase();
    await fb.set(fb.ref(fb.db, `users/${uid}/inventory/${itemId}`), { acquiredAt: fb.serverTimestamp(), source: 'gift' });
    log('account', 'Admin: Item vergeben', { uid, itemId });
    return { ok: true };
  } catch (e) { return { ok: false, err: errKey(e) }; }
}
// „Alles freischalten": alle übergebenen Items in EINEM update() schenken —
// atomar statt N Einzel-Requests; der Aufrufer filtert bereits Besessenes
// heraus (ein erneutes Schreiben würde nur acquiredAt überstempeln).
export async function adminGrantItems(uid, itemIds) {
  try {
    const ids = (itemIds || []).filter(Boolean);
    if (!ids.length) return { ok: true };
    const fb = await ensureFirebase();
    const upd = {};
    for (const id of ids) upd[id] = { acquiredAt: fb.serverTimestamp(), source: 'gift' };
    await fb.update(userRef(fb, uid, 'inventory'), upd);
    log('account', 'Admin: Items gesammelt vergeben', { uid, count: ids.length });
    return { ok: true };
  } catch (e) { return { ok: false, err: errKey(e) }; }
}
export async function adminRevokeItem(uid, itemId) {
  try {
    const fb = await ensureFirebase();
    await fb.remove(fb.ref(fb.db, `users/${uid}/inventory/${itemId}`));
    return { ok: true };
  } catch (e) { return { ok: false, err: errKey(e) }; }
}
export async function adminSetRole(uid, role) {
  if (role !== 'user' && role !== 'admin') return { ok: false, err: 'generic' };
  try {
    const fb = await ensureFirebase();
    await fb.set(fb.ref(fb.db, `users/${uid}/profile/role`), role);
    log('account', 'Admin: Rolle gesetzt', { uid, role });
    return { ok: true };
  } catch (e) { return { ok: false, err: errKey(e) }; }
}
// ── Admin-Daten-Editor: kompletten Snapshot lesen + beliebige Felder setzen ────
// Liest /users/{uid}/data FRISCH (nicht die evtl. veraltete Kopie aus adminListUsers).
export async function adminGetUserData(uid) {
  try {
    const fb = await ensureFirebase();
    const { snap } = await readCloudSnapshot(fb, uid);
    return { ok: true, data: snap || {} };
  } catch (e) { log('account', 'adminGetUserData fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}
// Mehrere Felder im Daten-Snapshot setzen. updates = { 'stats/currentStreak': 7, … }
// (RTDB-Multi-Path-Update; Wert null löscht das Feld). WICHTIG: bumpt data/rev —
// ohne den Bump sähe das Gerät des Nutzers beim nächsten reconcile keine Cloud-
// Änderung, würde seinen alten lokalen Stand hochladen und die Admin-Änderung
// stillschweigend verwerfen. Mit Bump gilt: Cloud geändert ⇒ takeCloud beim
// nächsten App-Start des Nutzers.
export async function adminSetUserData(uid, updates) {
  try {
    const fb = await ensureFirebase();
    // Jedes Feld in SEINE Haelfte: kontoweite Felder (Guthaben, Einstellungen,
    // Tagesserie) gelten fuer alle Spiele, spieleigene nur fuer dieses. Ein
    // Sammel-Update auf den Alt-Knoten hoebe die Trennung sofort wieder auf.
    const { account, game, unknown } = splitAdminUpdates(updates);
    const hasAcc = Object.keys(account).length > 0;
    const hasGame = Object.keys(game).length > 0;
    if (unknown.length) log('account', 'Admin: unbekannte Felder verworfen', { uid, unknown });
    // Nichts zuordenbar: NICHT „gespeichert" melden — genau das verdeckte den Fehler.
    if (!hasAcc && !hasGame) return { ok: false, err: 'generic' };
    const stamp = Date.now();
    // Die Pfade selbst sind die Mehrpfad-Schlüssel (mit „/") und dürfen NICHT durch
    // safeKey — bereinigt werden nur die Werte.
    const clean = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, sanitizeForFirebase(v)]));
    if (hasAcc) await fb.update(accountRef(fb, uid), { ...clean(account), rev: stamp });
    if (hasGame) await fb.update(gameRef(fb, uid), { ...clean(game), rev: stamp });
    log('account', 'Admin: Nutzerdaten gesetzt', { uid, fields: Object.keys(updates).length, konto: hasAcc, spiel: hasGame });
    return { ok: true };
  } catch (e) { log('account', 'adminSetUserData fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}
export async function adminGrantCurrency(uid, amount) {
  const n = Math.max(0, Math.floor(amount || 0));
  try {
    const fb = await ensureFirebase();
    const acc = (await fb.get(accountRef(fb, uid))).val() || {};
    const wallet = acc.wallet || { balance: 0 };
    wallet.balance = (wallet.balance || 0) + n; wallet.updatedAt = Date.now();
    // rev-Bump wie in adminSetUserData — sonst überschreibt der Client die Gutschrift.
    await fb.update(accountRef(fb, uid), { wallet, rev: Date.now() });
    return { ok: true, balance: wallet.balance };
  } catch (e) { return { ok: false, err: errKey(e) }; }
}
// Genauen Kontostand setzen (nicht addieren).
export async function adminSetCurrency(uid, amount) {
  const n = Math.max(0, Math.floor(amount || 0));
  try {
    const fb = await ensureFirebase();
    // rev-Bump wie in adminSetUserData — sonst überschreibt der Client den Wert wieder.
    await fb.update(accountRef(fb, uid), { wallet: { balance: n, updatedAt: Date.now() }, rev: Date.now() });
    log('account', 'Admin: Guthaben gesetzt', { uid, n });
    return { ok: true, balance: n };
  } catch (e) { return { ok: false, err: errKey(e) }; }
}
// Username eines fremden Nutzers ändern (inkl. /usernames-Index umhängen).
export async function adminSetUsername(uid, newName) {
  const norm = normalizeUsername(newName);
  if (!isValidUsername(norm)) return { ok: false, err: 'invalidUsername' };
  try {
    const fb = await ensureFirebase();
    const prof = (await fb.get(userRef(fb, uid, 'profile'))).val() || {};
    const oldName = prof.username || '';
    if (normalizeUsername(oldName) !== norm) {
      const taken = (await fb.get(usernameIndexRef(fb, norm))).val();
      if (taken && taken !== uid) return { ok: false, err: 'usernameTaken' };
      await fb.set(usernameIndexRef(fb, norm), uid);
      if (oldName && usernameKey(oldName) !== usernameKey(norm)) { try { await fb.remove(usernameIndexRef(fb, oldName)); } catch (_) {} }
    }
    await fb.set(userRef(fb, uid, 'profile/username'), norm);
    await fb.set(userRef(fb, uid, 'profile/usernameKey'), usernameKey(norm));
    log('account', 'Admin: Username gesetzt', { uid });
    return { ok: true, username: norm };
  } catch (e) { return { ok: false, err: errKey(e) }; }
}
// Beliebiges Profilfeld setzen ("jedes Informationsbit"). role/username/usernameKey
// laufen bewusst über die dedizierten Funktionen (Index/Validierung) und sind hier
// gesperrt. Zahlen werden als Zahl gespeichert, 'true'/'false' als Boolean.
export async function adminSetProfileField(uid, key, rawValue) {
  const k = String(key || '').trim();
  if (!k || /[.$#[\]/]/.test(k)) return { ok: false, err: 'generic' };
  if (['role', 'username', 'usernameKey'].includes(k)) return { ok: false, err: 'fieldProtected' };
  let value = rawValue;
  if (value === 'true') value = true; else if (value === 'false') value = false;
  else if (value !== '' && !isNaN(Number(value))) value = Number(value);
  try {
    const fb = await ensureFirebase();
    if (value === '' || value == null) await fb.remove(userRef(fb, uid, 'profile/' + k));
    else await fb.set(userRef(fb, uid, 'profile/' + k), value);
    log('account', 'Admin: Profilfeld gesetzt', { uid, key: k });
    return { ok: true };
  } catch (e) { return { ok: false, err: errKey(e) }; }
}
// ─── Admin-Benachrichtigungen an Nutzer ────────────────────────────────────────
// Persistente Nachricht unter /users/{uid}/notices/{pushId} — kommt auch an,
// wenn der Betroffene gerade offline ist (sein watchNotices liest sie beim
// nächsten App-Start). Die Rules erlauben Admin-Schreibzugriffe auf den ganzen
// /users/{uid}-Baum bereits; der Empfänger löscht die Notiz nach Anzeige selbst.
export async function sendAdminNotice(targetUid, notice) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous || !targetUid) return { ok: false, err: 'notSignedIn' };
    await fb.push(fb.ref(fb.db, `users/${targetUid}/notices`), { ...notice, ts: fb.serverTimestamp() });
    log('account', 'Admin: Nutzer-Benachrichtigung gesendet', { targetUid, kind: notice && notice.kind });
    return { ok: true };
  } catch (e) { log('account', 'sendAdminNotice fehlgeschlagen', e); return { ok: false, err: errKey(e) }; }
}
// Eigenes Inventar + Wallet live beobachten (Empfängerseite von Admin-Geschenken):
// Admin schreibt direkt in /users/{uid}/inventory bzw. data/wallet — dieser
// Watcher macht Geschenk/Entzug/Guthaben OHNE Neustart wirksam, auch wenn der
// Admin die Benachrichtigung abgewählt hat. cb({inventory}) bzw. cb({wallet}).
export async function watchGifts(cb) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return () => {};
    const offInv = fb.onValue(userRef(fb, u.uid, 'inventory'), (snap) => cb({ inventory: snap.val() || {} }));
    const offWal = fb.onValue(userRef(fb, u.uid, 'data/wallet'), async (snap) => {
      // Den Cloud-Geldverlauf MITLIEFERN: so erkennt applyCloudWallet, welcher
      // Teil der Saldo-Differenz durch normale Buchungen (Sync eines anderen
      // Geräts) erklärt ist — nur der Rest ist ein echtes Admin-Geschenk.
      let walletLog = null;
      try { walletLog = (await fb.get(userRef(fb, u.uid, 'data/walletLog'))).val(); } catch (_) {}
      cb({ wallet: snap.val() || null, walletLog });
    });
    return () => { try { offInv(); } catch (_) {} try { offWal(); } catch (_) {} };
  } catch (e) { log('account', 'watchGifts fehlgeschlagen', e); return () => {}; }
}
// Eigene Benachrichtigungen live beobachten. cb(arr mit {id, ...}).
export async function watchNotices(cb) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous) return () => {};
    const off = fb.onValue(userRef(fb, u.uid, 'notices'), (snap) => {
      cb(Object.entries(snap.val() || {}).map(([id, v]) => ({ id, ...(v || {}) })));
    });
    return () => { try { off(); } catch (_) {} };
  } catch (e) { log('account', 'watchNotices fehlgeschlagen', e); return () => {}; }
}
// Angezeigte Benachrichtigung entfernen (Bestätigung durch den Empfänger).
export async function clearNotice(id) {
  try {
    const fb = await ensureFirebase();
    const u = currentUser(fb);
    if (!u || u.isAnonymous || !id) return;
    await fb.set(userRef(fb, u.uid, `notices/${id}`), null);
  } catch (e) { log('account', 'clearNotice fehlgeschlagen', e); }
}

// Passwort-Reset-Mail an einen Nutzer schicken (Firebase-Mail; setzt kein Passwort
// direkt — das geht nur über die Mail bzw. eine Cloud Function).
export async function adminSendPasswordReset(email) {
  if (!isValidEmail(email)) return { ok: false, err: 'invalidEmail' };
  try {
    const fb = await ensureFirebase();
    await fb.authMod.sendPasswordResetEmail(fb.auth, email);
    log('account', 'Admin: Passwort-Reset-Mail gesendet');
    return { ok: true };
  } catch (e) { return { ok: false, err: errKey(e) }; }
}
