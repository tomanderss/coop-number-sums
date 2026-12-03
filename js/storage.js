// storage.js — Persistenz via localStorage (Einstellungen, laufendes Spiel,
// Statistik, rollende Backups, Datei-Export/Import). Struktur analog werwolf-app.

import { DEFAULT_SETTINGS } from './config.js';
import { log, clearLog } from './debuglog.js';
import { todayDateStr, sanitizeLastCompleted } from './streak.js';
import { activeGameId, setActiveGameId, DEFAULT_GAME_ID, GAME_IDS } from './games/registry.js';
import { snapshotRules } from './games/snapshots.js';
import { mergeMissions } from './missions.js';
import { mergeStory } from './story.js';

const KEYS = {
  SETTINGS: 'cns_settings',
  ACTIVE_GAME: 'cns_active_game',
  ACTIVE_GAME_COOP: 'cns_active_game_coop',
  SAVES: 'cns_saves',  // Bibliothek gespeicherter Partien [{id,kind,ts,...snapshot}] — ein Eintrag JE Partie (gameId),
                       // damit ein neues Spiel nie einen alten Stand ueberschreibt. SYNCT (Union-Merge nach id).
  SAVES_GONE: 'cns_saves_gone',  // GRABSTEINE: ids beendeter/geloeschter Partien {id: ts}. SYNCT, gewinnt beim Merge
                                 // gegen jeden noch vorhandenen Eintrag (sonst kommt ein geloeschter Stand zurueck).
  ACTIVE_GAME_ENDLESS: 'cns_active_game_endless',  // fortsetzbarer Solo-Endlos-Lauf (SYNCT als Teil des Snapshots, Merge via pickEndlessSlot)
  COOP_SESSION: 'cns_coop_session',
  STATS: 'cns_stats',
  SEEN_VERSION: 'cns_seen_version',
  DAILY: 'cns_daily',
  HISTORY: 'cns_history',
  ACHIEVEMENTS: 'cns_achievements',
  MISSIONS: 'cns_missions', // { weekKey, progress:{id:n}, claimed:{id:true} } — Wochen-Missionen (js/missions.js)
  RACE: 'cns_race',
  // ── Account-/Ökonomie-Fundament (vorwärtskompatibel) ──
  // Lokal-zuerst: für anonyme Nutzer ist localStorage die Quelle der Wahrheit;
  // bei Login werden diese Strukturen 1:1 nach /users/{uid} gespiegelt (siehe
  // js/account.js). Bewusst dieselbe Form wie der spätere RTDB-Knoten.
  INVENTORY: 'cns_inventory',   // { itemId: { acquiredAt, source } } — Besitz von Cosmetics (z.B. Skin 'dynamicColor')
  WALLET: 'cns_wallet',         // { balance, updatedAt } — In-Game-Währung (nicht auszahlbar)
  WALLET_LOG: 'cns_wallet_log', // [{ id, ts, amount(±), reason, meta }] — Geldverlauf (FIFO, SYNCT als Teil des Snapshots, Union-Merge nach id)
  PROFILE: 'cns_profile',       // { displayName, username, role, accountId, createdAt } — lokales Profil (role für Admin)
  DATA_REV: 'cns_data_rev',     // Zeitstempel der letzten lokalen Nutzdaten-Änderung (für Cloud-Konfliktcheck)
  SYNCED_REV: 'cns_synced_rev', // DATA_REV beim letzten erfolgreichen Sync (Basislinie für decideSync)
  LAST_SYNC: 'cns_last_sync',   // Zeitpunkt der letzten erfolgreichen Cloud-Sicherung (nur UI; NICHT nutzdaten-getrackt)
  DEVICE_ID: 'cns_device_id',   // stabile Geräte-Kennung (Multi-Device-Handoff); PER GERÄT, wird NIE synct/als Nutzdaten gezählt
  COMPLETED_GAMES: 'cns_completed_games', // [gameId,…] bereits abgerechnete Partien (Belohnungs-Idempotenz über Geräte), FIFO
  ACTIVE_GAME_BACKUP: 'cns_active_game_backup', // letzter durch Divergenz verdrängter Solo-Stand (nie still gelöscht)
  PENDING_JOIN: 'cns_pending_join', // Beitritt, der nach einem Spielwechsel nachgeholt wird; PER GERAET, kurzlebig, NIE synct
  GAME: 'cns_game',             // zuletzt gespieltes Spiel (Kennung aus js/games/registry.js); PER GERAET, NIE synct
  // ── Zufallsmodus „Mix" (js/mix.js) ──
  MIX_STATS: 'cns_mix_stats',   // { best, runs, levels } — Mix-Bestwerte, KONTOWEIT (gehört keinem Spiel), SYNCT (Merge per Maximum)
  MIX_RUN: 'cns_mix_run',
  COOP_CHAT: 'cns_coop_chat',   // Chat des aktuellen Raums { room, messages, unread }; PER GERAET, NIE synct (lebt so lange wie der Raum)       // laufender Mix-Lauf zum Fortsetzen { mix, game, snap|pending }; PER GERAET, NIE synct
  MIX_ON: 'cns_mix_on',         // steht die Scheibe auf „Mix"? PER GERAET, NIE synct (wie cns_game); fehlt = ja (Standard)
  // ── Story-Modus (js/story.js) ──
  STORY: 'cns_story',           // { [spiel|mix]: { [level]: { s, t } } } — Sterne/Bestzeit je Level, KONTOWEIT, SYNCT (Merge per Bestwert)
  STORY_RUN: 'cns_story_run',   // angefangenes Story-Level zum Fortsetzen { key, level, game, snap }; PER GERAET, NIE synct
};
// Schlüssel, deren Änderung als „Nutzdaten geändert" zählt (⇒ DATA_REV hochzählen).
// Bewusst OHNE COOP_SESSION (kurzlebiges Reconnect-Token)/Backups (gerätelokale
// Sicherheitskopien)/DATA_REV/SYNCED_REV/LAST_SYNC/DEVICE_ID (Sync- bzw.
// Geräte-Buchhaltung, die per Definition NICHT reisen darf) und OHNE SEEN_VERSION:
// das ist die Frage „welchen Build hat DIESES Gerät schon gesehen?" und damit an
// den lokal installierten Build gekoppelt. Geräte laufen legitim auf
// verschiedenen Builds (der Service Worker liefert cache-first aus), also zappelte
// ein synchronisierter Wert hin und her: das langsamere Gerät übersprang die
// Neuigkeiten, ein noch altes Gerät schrieb seinen Stand zurück und löste sie
// erneut aus. ALLES andere, was der Nutzer ändern kann, gehört hier hinein UND in
// collectExportData — sonst bleibt es gerätelokal (Symptom: „Theme nicht übernommen").
const USER_DATA_KEYS = new Set([
  'cns_settings', 'cns_active_game', 'cns_active_game_coop', 'cns_active_game_endless',
  'cns_stats', 'cns_daily',
  'cns_history', 'cns_achievements', 'cns_missions', 'cns_race', 'cns_inventory', 'cns_wallet', 'cns_profile',
  'cns_completed_games', 'cns_wallet_log', 'cns_play_samples', 'cns_saves', 'cns_saves_gone',
  'cns_mix_stats', 'cns_story',
]);
// Wie lange „Coop fortsetzen" nach der letzten Sicherung angeboten wird. Der
// Raum lebt in der RTDB weiter, solange ihn niemand aktiv verlässt (Präsenz-
// Einträge verschwinden zwar per onDisconnect, meta/events bleiben) — beide
// Spieler können also auch deutlich später unabhängig zurückkehren. Die
// früheren 5 Minuten waren der Hauptgrund, warum der Fortsetzen-Button
// praktisch nie funktionierte (Klick lief in eine bereits verfallene Session).
const COOP_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const HISTORY_MAX = 20;
/** Die logischen Speicher-Schluessel (fuer Tests und Diagnose). */
export const STORAGE_KEYS = KEYS;

// ─── SPIELSPEZIFISCHE vs. KONTOWEITE Schluessel ──────────────────────────────
// Sobald mehr als EIN Spiel in der App steckt, duerfen sich ihre Statistiken,
// Spielstaende, Erfolge und Missionen nicht mehr denselben localStorage-Platz
// teilen — genau derselbe Fehler, der in der Cloud unter `users/{uid}/data`
// schon passiert war (s. splitSnapshot). Dieselbe Grenze gilt also lokal.
//
// Das STANDARDSPIEL behaelt seine Schluessel UNVERAENDERT ('cns_stats', …),
// jedes weitere bekommt den Zusatz '__<kennung>' ('cns_stats__mathcross').
// Dadurch braucht der Bestand keinerlei Migration: wer heute spielt, findet
// nach dem Update genau seine Daten vor.
const GAME_SCOPED_KEYS = new Set([
  'cns_active_game', 'cns_active_game_coop', 'cns_active_game_endless',
  'cns_saves', 'cns_saves_gone', 'cns_stats', 'cns_history', 'cns_achievements',
  'cns_race', 'cns_play_samples', 'cns_completed_games',
  // Buchhaltung, die zum SPIEL gehoert: die Sync-Basislinie haengt an der
  // Spiel-Haelfte des Snapshots, ein Coop-Raum und ein verdraengter Spielstand
  // gehoeren ebenfalls genau einem Spiel.
  'cns_synced_rev', 'cns_coop_session', 'cns_active_game_backup',
]);

/**
 * Der localStorage-Schluessel eines logischen Schluessels fuer ein bestimmtes
 * Spiel. Rein, damit ein Test festhalten kann, WELCHE Schluessel spielspezifisch
 * sind — genau das ist die Stelle, an der ein neues Datenfeld still im falschen
 * Topf landet.
 */
export function gameScopedKey(key, game) {
  if (!GAME_SCOPED_KEYS.has(key)) return key;
  return game === DEFAULT_GAME_ID ? key : `${key}__${game}`;
}
/**
 * Derselbe Schluessel fuer das LAUFENDE Spiel. Bewusst innerhalb von
 * load/save/remove, damit die ~200 Aufrufstellen unveraendert mit den logischen
 * Namen aus KEYS arbeiten.
 */
// Vorübergehender Spiel-Bereich für SYNCHRONE Abschnitte (withGameScope): beim
// Start gleicht account.js ALLE Spiele mit der Cloud ab, nicht nur das aktive —
// dafür liest/schreibt es kurz die Schlüssel eines anderen Spiels. Nur synchron
// gesetzt (try/finally), daher sieht kein anderer Code den Wechsel.
let scopeOverride = null;
const scopeGame = () => scopeOverride || activeGameId();
export function withGameScope(game, fn) {
  const prev = scopeOverride;
  scopeOverride = game || null;
  try { return fn(); } finally { scopeOverride = prev; }
}
function k(key) { return gameScopedKey(key, scopeGame()); }

function load(key, fallback) {
  try { const v = localStorage.getItem(k(key)); return v ? JSON.parse(v) : fallback; }
  catch (e) { log('storage', `Laden von "${key}" fehlgeschlagen`, e); return fallback; }
}
function save(key, value) {
  try {
    localStorage.setItem(k(key), JSON.stringify(value));
    // Jede Nutzdaten-Änderung stempelt die lokale Daten-Revision (für den
    // Cloud-Konfliktcheck). DATA_REV selbst ist kein Nutzdaten-Key → keine Rekursion.
    // Geprüft wird der LOGISCHE Name (k() haengt nur den Spiel-Zusatz an).
    if (USER_DATA_KEYS.has(key)) localStorage.setItem(KEYS.DATA_REV, JSON.stringify(Date.now()));
  }
  catch (e) { log('storage', `Speichern von "${key}" fehlgeschlagen`, e); }
}
// ─── Daten-Revision (für Cloud-Sync-Konfliktauflösung) ────────────────────────
export function dataRev() { return load(KEYS.DATA_REV, 0); }
export function setDataRev(v) { localStorage.setItem(KEYS.DATA_REV, JSON.stringify(v || 0)); }
export function syncedRev() { return load(KEYS.SYNCED_REV, null); }
export function setSyncedRev(v) { save(KEYS.SYNCED_REV, v); }
export function loadLastSync() { return load(KEYS.LAST_SYNC, 0); }
export function saveLastSync(ts) { save(KEYS.LAST_SYNC, ts); }
// Gibt es lokal überhaupt nennenswerte Nutzerdaten? (Steuert, ob bei Erst-Login
// mit vorhandenen Cloud-Daten gefragt werden muss statt still die Cloud zu nehmen.)
export function hasLocalData() {
  const s = load(KEYS.STATS, {});
  if ((s.played || 0) + (s.coopPlayed || 0) > 0) return true;
  if (Object.keys(load(KEYS.INVENTORY, {})).length) return true;
  if ((load(KEYS.WALLET, {}).balance || 0) > 0) return true;
  if ((load(KEYS.HISTORY, [])).length) return true;
  return false;
}
function remove(key) {
  try { localStorage.removeItem(k(key)); }
  catch (e) { log('storage', `Entfernen von "${key}" fehlgeschlagen`, e); }
}

// ─── Einstellungen ────────────────────────────────────────────────────────────
export function loadSettings() {
  const stored = load(KEYS.SETTINGS, {});
  const s = { ...DEFAULT_SETTINGS, ...stored };
  // Migration: der frühere boolesche Dunkelmodus wird als EXPLIZITE Wahl
  // beibehalten (wer hell/dunkel gespeichert hatte, behält es) — nur ohne
  // gespeicherte Wahl gilt 'auto' (folgt dem System-Theme).
  if (!stored.themeMode && typeof stored.darkMode === 'boolean') s.themeMode = stored.darkMode ? 'dark' : 'light';
  return s;
}
// updatedAt stempelt jede echte Einstellungs-Änderung dieses Geräts (nur noch
// informativ/fürs Admin-Panel). Für den Abgleich gilt: Einstellungen sind
// ACCOUNT-Eigenschaften, beim Laden gewinnt IMMER die Cloud
// (account.mergeSnapshots → mergeSettingsCloudWins); eine Änderung HIER wandert
// dafür sofort nach oben (Settings-Watch → Account.scheduleSyncUp, zusätzlich der
// Sync bei Pause/App-Verstecken/pagehide) und wird damit selbst zum neuen Cloud-Stand.
export function saveSettings(s) { save(KEYS.SETTINGS, { ...s, updatedAt: Date.now() }); }

// ─── Laufendes Spiel (Resume) ─────────────────────────────────────────────────
// Solo und Coop liegen in getrennten Slots, damit ein laufendes Coop-Spiel nie
// den Solo-Spielstand überschreibt (und umgekehrt) -- siehe persistGame() in
// app.js, das je nach state.coop.active in den passenden Slot schreibt.
export function loadActiveGame() { return healSnapshot(load(KEYS.ACTIVE_GAME, null)); }
export function saveActiveGame(g) { if (g) save(KEYS.ACTIVE_GAME, g); else remove(KEYS.ACTIVE_GAME); }
// Backup des durch echte Cross-Device-Divergenz verdrängten Solo-Stands. Rein
// lokal, NICHT synct (kein Nutzdaten-Key) — dient nur dem „nie still gelöscht"-Prinzip.
export function loadActiveGameBackup() { return load(KEYS.ACTIVE_GAME_BACKUP, null); }
export function saveActiveGameBackup(g) { if (g) localStorage.setItem(k(KEYS.ACTIVE_GAME_BACKUP), JSON.stringify(g)); else remove(KEYS.ACTIVE_GAME_BACKUP); }
// Backup der beim Versions-Mismatch UNTERLEGENEN Seite (lokal ODER Cloud) — nie
// still gelöscht. Rein lokal, NICHT synct (kein Nutzdaten-Key).
export function saveConflictBackup(data) { try { localStorage.setItem('cns_conflict_backup', JSON.stringify({ ts: Date.now(), data })); } catch (_) {} }
export function loadConflictBackup() { return load('cns_conflict_backup', null); }

// ─── Multi-Device: stabile Geräte-Kennung + Belohnungs-Idempotenz ─────────────
// Stabile, zufällige Geräte-ID (einmal erzeugt, dann persistent). PER GERÄT —
// bewusst KEIN Nutzdaten-Key und NICHT in der Cloud, sonst wären alle Geräte
// „dasselbe Gerät" und der Handoff-Besitz (deviceId) würde nie wechseln.
export function deviceId() {
  let id = load(KEYS.DEVICE_ID, null);
  if (!id) {
    id = 'd-' + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
    localStorage.setItem(KEYS.DEVICE_ID, JSON.stringify(id));
  }
  return id;
}
const COMPLETED_GAMES_MAX = 200;
export function loadCompletedGames() { const a = load(KEYS.COMPLETED_GAMES, []); return Array.isArray(a) ? a : []; }
export function isGameCompleted(gameId) { return !!gameId && loadCompletedGames().includes(gameId); }
// Markiert eine Partie als abgerechnet (Sieg/Verlust gebucht). Idempotent, FIFO-
// gekappt. Nutzdaten-Key ⇒ synct (Union beim Sync), damit alle Geräte wissen,
// dass gameId X schon gezählt wurde → keine Doppel-Coins bei Beenden auf 2 Geräten.
export function markGameCompleted(gameId) {
  if (!gameId) return;
  const a = loadCompletedGames();
  if (a.includes(gameId)) return;
  a.push(gameId);
  while (a.length > COMPLETED_GAMES_MAX) a.shift();
  save(KEYS.COMPLETED_GAMES, a);
}
// Union-Merge der abgerechneten gameIds aus der Cloud (wie mergeInventory: nie
// verlieren, nur ergänzen).
export function mergeCompletedGames(cloudList) {
  if (!Array.isArray(cloudList) || !cloudList.length) return loadCompletedGames();
  const set = new Set(loadCompletedGames());
  for (const id of cloudList) if (id) set.add(id);
  let a = [...set];
  if (a.length > COMPLETED_GAMES_MAX) a = a.slice(a.length - COMPLETED_GAMES_MAX);
  save(KEYS.COMPLETED_GAMES, a);
  return a;
}
export function loadActiveGameCoop() { return healSnapshot(load(KEYS.ACTIVE_GAME_COOP, null)); }
export function saveActiveGameCoop(g) { if (g) save(KEYS.ACTIVE_GAME_COOP, g); else remove(KEYS.ACTIVE_GAME_COOP); }
// Fortsetzbarer Solo-Endlos-Lauf (eigener Slot, damit ein Endlos-Lauf und ein
// klassisches Solo-Spiel parallel fortsetzbar bleiben). Gerätelokal, nie synct.
export function loadActiveGameEndless() { return healSnapshot(load(KEYS.ACTIVE_GAME_ENDLESS, null)); }
export function saveActiveGameEndless(g) { if (g) save(KEYS.ACTIVE_GAME_ENDLESS, g); else remove(KEYS.ACTIVE_GAME_ENDLESS); }

// ─── Kurzlebige Coop-Sitzungsdaten (Auto-Reconnect nach Hintergrund) ─────────
// Wird beim Verstecken der App (visibilitychange) geschrieben, solange eine
// Coop-Runde aktiv ist, und beim Zurückkehren gelesen, um den Raum innerhalb
// eines 5-Minuten-Fensters automatisch wieder zu betreten. Bewusst NICHT Teil
// von Backup/Export/deleteAllData-Snapshots -- es handelt sich um ein
// kurzlebiges, selbst-verfallendes Wiederverbindungs-Token, kein Nutzerdatum.
export function saveCoopSession(sess) { save(KEYS.COOP_SESSION, { ...sess, ts: Date.now() }); }
export function loadCoopSession() {
  const s = load(KEYS.COOP_SESSION, null);
  if (!s) return null;
  if (Date.now() - s.ts > COOP_SESSION_TTL_MS) { remove(KEYS.COOP_SESSION); return null; }
  return s;
}
export function clearCoopSession() { remove(KEYS.COOP_SESSION); }

// ─── Statistik ────────────────────────────────────────────────────────────────
const EMPTY_STATS = {
  played: 0, won: 0, lost: 0, currentStreak: 0, bestStreak: 0,
  totalTimeMs: 0, hintsUsed: 0,
  // Coop-Pendants der obigen Top-Level-Felder — komplett getrennt von den
  // Solo-Feldern gezählt, damit z.B. eine Coop-Serie nie die Solo-Serie
  // verfälscht (und umgekehrt).
  coopPlayed: 0, coopWon: 0, coopLost: 0,
  coopCurrentStreak: 0, coopBestStreak: 0, coopTotalTimeMs: 0, coopHintsUsed: 0,
  // Gesamtzähler perfekter Siege (0 Fehler, 0 Hinweise) — getrennt von der
  // Bestzeit-Logik unten, da hier jeder perfekte Sieg zählt, nicht nur der
  // schnellste je Schwierigkeit.
  perfectWins: 0, coopPerfectWins: 0,
  // „Endlos-Aufstieg"-Solo-Modus (js/endless.js): höchstes je erreichtes Level
  // (Score) + Anzahl Läufe. endlessBest merged geräteübergreifend als MAXIMUM
  // (mergeNumericDeep), endlessRuns als Maximum (kein exaktes Summieren nötig).
  // Coop-Endlos getrennt gezählt (anderes Spielgefühl: geteilte Leben, kein Refill).
  endlessBest: 0, endlessRuns: 0, endlessCoopBest: 0, endlessCoopRuns: 0,
  // id -> { played, won, lost, sumTimeMs, bestTimeMs,
  //         coopPlayed, coopWon, coopLost, coopSumTimeMs, coopBestTimeMs }
  // Die coop*-Felder zählen ausschließlich Coop-Partien getrennt von den
  // ursprünglichen (Solo-)Feldern, damit eine schnellere Coop-Zeit nie die
  // Solo-Bestzeit/den Solo-Schnitt verfälscht.
  byDifficulty: {},
};
export function loadStats() {
  const loaded = load(KEYS.STATS, {});
  // byDifficulty muss IMMER ein frisches Objekt sein -- sonst würde das geteilte
  // EMPTY_STATS.byDifficulty-Template selbst mutiert (Referenz statt Kopie),
  // sobald noch nichts in localStorage steht.
  const s = { ...EMPTY_STATS, ...loaded, byDifficulty: { ...(loaded.byDifficulty || {}) } };
  // Bestzeiten aus der Zeit VOR einem Schwierigkeits-Umbau verwerfen — bei JEDEM
  // Laden, damit ein Cloud-Abgleich (Bestwert = Minimum) sie nicht zurückbringt.
  const cfg = BEST_RESETS[gameId()];
  if (cfg) {
    const res = cleanStaleBests(s, load(KEYS.HISTORY, []), cfg);
    if (res.changed) {
      saveStats(s);
      log('storage', 'Alte Bestzeiten verworfen (Schwierigkeits-Umbau)', { game: gameId(), cleared: res.cleared });
    }
  }
  return s;
}
// Ein Schwierigkeits-Umbau macht ältere Bestzeiten unvergleichbar (Nutzerwunsch:
// „die Bestzeiten vor dem Umbau löschen“). Je Spiel: ab wann gilt eine Bestzeit
// (`since` = Zeitpunkt des Umbaus) und welche Stufen betrifft es.
export const BEST_RESETS = {
  // Pipes v3.38 (12.11.2026): ab „Mittel“ geklettert, ab „Extrem“ ohne Rand.
  pipes: { since: 1794522853000, diffs: ['mittel', 'schwer', 'extrem', 'mashallah', 'dikkawas', 'bismillah', 'rip'] },
};
// Rein: eine Bestzeit zählt nur mit Zeitstempel `bestAt`/`coopBestAt` ab `since`
// (ältere Einträge haben gar keinen). Verworfene werden aus dem Verlauf neu
// berechnet (perfekte Siege nach dem Umbau), sonst bleiben sie leer.
export function cleanStaleBests(stats, history, cfg) {
  let changed = false;
  const cleared = [];
  const hist = Array.isArray(history) ? history : [];
  for (const diff of cfg.diffs) {
    const d = stats.byDifficulty[diff];
    if (!d) continue;
    for (const coop of [false, true]) {
      const tk = coop ? 'coopBestTimeMs' : 'bestTimeMs', ak = coop ? 'coopBestAt' : 'bestAt';
      if (d[tk] == null || (d[ak] || 0) >= cfg.since) continue;
      let best = null, at = null;
      for (const e of hist) {
        if (!e || e.difficulty !== diff || e.outcome !== 'won' || !!e.coop !== coop || !(e.ts >= cfg.since) || !(e.timeMs > 0)) continue;
        if ((e.mistakes || 0) !== 0 || (e.hintsUsed || 0) !== 0) continue;
        if (best == null || e.timeMs < best) { best = e.timeMs; at = e.ts; }
      }
      stats.byDifficulty[diff] = { ...stats.byDifficulty[diff], [tk]: best, [ak]: at };
      cleared.push((coop ? 'coop:' : '') + diff);
      changed = true;
    }
  }
  return { changed, cleared };
}
function saveStats(s) { save(KEYS.STATS, s); }

// outcome: 'won' | 'lost' (alle Leben verloren)
// Highscore (bestTimeMs je Schwierigkeit) gilt NUR für perfekte Spiele: keine
// Fehler und keine Hinweise — sonst wäre die Bestzeit nicht vergleichbar.
// coop: true, wenn die Partie in einer aktiven Coop-Session gespielt wurde —
// fließt dann in die coop*-Felder statt die Solo-Felder ein.
export function recordResult({ difficulty, outcome, timeMs, hintsUsed, mistakes, coop = false }) {
  const s = loadStats();
  if (coop) { s.coopPlayed++; s.coopHintsUsed += hintsUsed || 0; }
  else { s.played++; s.hintsUsed += hintsUsed || 0; }
  // Bereits vorhandene Einträge (aus älteren Versionen ohne coop*-Felder) per
  // Merge ergänzen, statt sie zu überschreiben — keine Datenverluste.
  s.byDifficulty[difficulty] = {
    played: 0, won: 0, lost: 0, sumTimeMs: 0, bestTimeMs: null,
    coopPlayed: 0, coopWon: 0, coopLost: 0, coopSumTimeMs: 0, coopBestTimeMs: null,
    ...s.byDifficulty[difficulty],
  };
  const d = s.byDifficulty[difficulty];
  let newHighscore = false;
  if (coop) d.coopPlayed++; else d.played++;
  if (outcome === 'won') {
    const perfect = (mistakes || 0) === 0 && (hintsUsed || 0) === 0;
    if (coop) {
      s.coopWon++; s.coopCurrentStreak++; s.coopBestStreak = Math.max(s.coopBestStreak, s.coopCurrentStreak);
      s.coopTotalTimeMs += timeMs || 0;
      if (perfect) s.coopPerfectWins++;
      d.coopWon++; d.coopSumTimeMs += timeMs || 0;
      if (perfect && (d.coopBestTimeMs == null || timeMs < d.coopBestTimeMs)) { d.coopBestTimeMs = timeMs; d.coopBestAt = Date.now(); newHighscore = true; }
    } else {
      s.won++; s.currentStreak++; s.bestStreak = Math.max(s.bestStreak, s.currentStreak);
      s.totalTimeMs += timeMs || 0;
      if (perfect) s.perfectWins++;
      d.won++; d.sumTimeMs += timeMs || 0;
      if (perfect && (d.bestTimeMs == null || timeMs < d.bestTimeMs)) { d.bestTimeMs = timeMs; d.bestAt = Date.now(); newHighscore = true; }
    }
  } else {
    if (coop) s.coopCurrentStreak = 0; else s.currentStreak = 0;
    if (coop) { d.coopLost++; s.coopLost++; } else { d.lost++; s.lost++; }
  }
  saveStats(s);
  return { stats: s, newHighscore };
}

// Rückwirkende Endlos-Nachbuchung anwenden (einmalige Migration, s.
// reconstructEndlessRuns in endless.js): bucht die rekonstruierten Einzelspiele
// alter Läufe in die Zähler — Siege/Niederlagen/gespielt, global + je
// Schwierigkeit, Solo und Coop getrennt. FASST BEWUSST NICHTS AN, was nicht
// rekonstruierbar ist: keine Zeiten/Bestzeiten, keine perfectWins, keine
// Sieg-Streaks (currentStreak/bestStreak), kein Tages-Streak. Rückgabe: stats.
export function applyEndlessBackfill(recon) {
  const s = loadStats();
  const per = (recon && recon.perDiff) || {};
  for (const [id, d] of Object.entries(per)) {
    s.byDifficulty[id] = {
      played: 0, won: 0, lost: 0, sumTimeMs: 0, bestTimeMs: null,
      coopPlayed: 0, coopWon: 0, coopLost: 0, coopSumTimeMs: 0, coopBestTimeMs: null,
      ...s.byDifficulty[id],
    };
    const b = s.byDifficulty[id];
    b.won += d.won || 0; b.lost += d.lost || 0; b.played += (d.won || 0) + (d.lost || 0);
    b.coopWon += d.coopWon || 0; b.coopLost += d.coopLost || 0; b.coopPlayed += (d.coopWon || 0) + (d.coopLost || 0);
  }
  s.won += recon.wins || 0; s.lost += recon.losses || 0; s.played += (recon.wins || 0) + (recon.losses || 0);
  s.coopWon += recon.coopWins || 0; s.coopLost += recon.coopLosses || 0; s.coopPlayed += (recon.coopWins || 0) + (recon.coopLosses || 0);
  saveStats(s);
  return s;
}

// „Endlos-Aufstieg" abschließen: Score (erreichtes Level) verbuchen. Bestwert
// = Maximum, Laufzähler +1. Rückgabe: { stats, newBest }.
export function recordEndlessRun(score, { coop = false } = {}) {
  const s = loadStats();
  const bestKey = coop ? 'endlessCoopBest' : 'endlessBest';
  const runsKey = coop ? 'endlessCoopRuns' : 'endlessRuns';
  s[runsKey] = (s[runsKey] || 0) + 1;
  const prev = s[bestKey] || 0;
  const newBest = score > prev;
  if (newBest) s[bestKey] = score;
  saveStats(s);
  return { stats: s, newBest };
}

// ─── Wochen-Missionen (js/missions.js) ────────────────────────────────────────
export function loadMissions() { return load(KEYS.MISSIONS, { weekKey: null, progress: {}, claimed: {} }); }
export function saveMissions(s) { save(KEYS.MISSIONS, s); }
/**
 * Einmaliger Umzug: früher hatte jedes Spiel seine eigenen Missionen
 * (`cns_missions__<spiel>`). Jetzt gibt es EINEN kontoweiten Stand (`cns_missions`)
 * — die Alt-Stände werden verlustfrei hineingemischt und danach entfernt.
 */
export function migrateSharedMissions() {
  const old = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(KEYS.MISSIONS + '__')) old.push(k);
    }
  } catch (_) { return 0; }
  if (!old.length) return 0;
  let merged = loadMissions();
  for (const k of old) {
    try { merged = mergeMissions(merged, JSON.parse(localStorage.getItem(k) || 'null') || {}); } catch (_) { /* kaputter Alt-Stand */ }
  }
  save(KEYS.MISSIONS, merged);
  for (const k of old) localStorage.removeItem(k);
  log('storage', 'Missionen spielübergreifend zusammengeführt', { from: old.length });
  return old.length;
}

// ─── "Was ist neu"-Tracking ───────────────────────────────────────────────────
export function loadSeenVersion() { return load(KEYS.SEEN_VERSION, null); }
export function saveSeenVersion(v) { save(KEYS.SEEN_VERSION, v); }

// ─── Tägliche Spiel-Streak ─────────────────────────────────────────────────────
// KEYS.DAILY/"daily" (Name/Backup-Feld) bewusst unverändert gelassen, obwohl es
// inzwischen jede Partie (Solo/Coop/Race, kein Trainingsmodus) zählt statt nur
// das frühere Tagesrätsel — so bleiben bereits gespeicherte/exportierte Daten
// kompatibel.
const EMPTY_DAILY = { lastCompletedDate: null, currentStreak: 0, bestStreak: 0, totalCompleted: 0, lossNoticeShown: false };
// Beim Laden IMMER das „zuletzt gespielt"-Datum heilen (sanitizeLastCompleted in
// streak.js): ein via Admin-Editor/Fremddaten vergiftetes Datum (falsches Format
// oder Zukunft) ließ die Serie sonst bei jedem Start reißen und nie mehr zählen.
// Die Heilung wird sofort persistiert, damit auch Export/Cloud-Upload den
// reparierten Stand tragen (und der Log-Eintrag nur einmal erscheint).
function loadRawStreak() {
  const d = { ...EMPTY_DAILY, ...load(KEYS.DAILY, {}) };
  const healed = sanitizeLastCompleted(d.lastCompletedDate);
  if (healed !== d.lastCompletedDate) {
    log('storage', 'Streak-Datum geheilt (ungültig/zukünftig)', { von: d.lastCompletedDate, zu: healed });
    d.lastCompletedDate = healed;
    saveStreak(d);
  }
  return d;
}

// Ein Streak gilt nur als "noch lebendig", solange die letzte gespielte Partie
// heute oder gestern war — wurde mindestens ein ganzer Kalendertag ausgelassen,
// ist der Streak gerissen. justLost wird genau einmal pro Riss true (per
// lossNoticeShown persistiert), damit der Verlust-Hinweis beim App-Start nicht
// bei jedem Öffnen erneut erscheint.
// `commit:false` = nur ANSEHEN, nichts festschreiben: angemeldet steht beim Start
// noch der Stand DIESES Geräts im Speicher — wurde auf einem anderen Gerät
// gestern gespielt, sähe die Serie hier fälschlich gerissen aus (gemeldet: die
// Meldung kam beim Start und war nach dem Neuladen weg). Dann wird weder der
// Zähler genullt noch die Meldung als gezeigt vermerkt; die Schale prüft nach
// dem Cloud-Abgleich noch einmal mit commit (Standard).
export function loadStreak({ commit = true } = {}) {
  const d = loadRawStreak();
  const today = todayDateStr();
  let justLost = false;
  if (d.currentStreak > 0 && d.lastCompletedDate !== today && !isNextCalendarDay(d.lastCompletedDate, today)) {
    if (!commit) return { ...d, currentStreak: 0, justLost: false, lossPending: !d.lossNoticeShown };
    d.currentStreak = 0;
    if (!d.lossNoticeShown) {
      d.lossNoticeShown = true;
      justLost = true;
    }
    saveStreak(d);
  }
  return { ...d, justLost };
}
function saveStreak(d) { save(KEYS.DAILY, d); }

function isNextCalendarDay(prevDateStr, dateStr) {
  if (!prevDateStr) return false;
  const prev = new Date(`${prevDateStr}T00:00:00`);
  const cur = new Date(`${dateStr}T00:00:00`);
  return Math.round((cur - prev) / 86400000) === 1;
}

// Wird nach jeder abgeschlossenen Partie (Solo/Coop/Race, kein Trainingsmodus)
// aufgerufen. Idempotent: mehrere Partien am selben Tag zählen den Streak nur
// einmal. Nutzt bewusst den rohen, ungekürzten Stand statt loadStreak() — hier
// ist dateStr die maßgebliche "Quelle der Wahrheit" für den aktuellen Tag, nicht
// die echte Systemzeit.
// Rückgabe zusätzlich mit Hinweis-Flags fürs UI:
//  • justCounted  – dieser Aufruf hat den Streak für einen neuen Tag gezählt
//    (erstes abgeschlossenes Spiel des Tages) -> Anlass für den "Streak
//    verlängert"-Screen. Bei Mehrfach-Partien am selben Tag false (idempotent).
//  • continued    – der Streak lief nahtlos weiter (gestern gespielt) statt neu
//    bei 1 zu starten -> Unterscheidung "verlängert" vs. "gestartet".
//  • isNewRecord  – der aktuelle Streak hat die bisherige Bestmarke übertroffen.
export function recordStreakResult(dateStr = todayDateStr()) {
  const d = loadRawStreak();
  if (d.lastCompletedDate === dateStr) return { ...d, justCounted: false, continued: false, isNewRecord: false };
  const prevBest = d.bestStreak;
  const continued = isNextCalendarDay(d.lastCompletedDate, dateStr);
  d.currentStreak = continued ? d.currentStreak + 1 : 1;
  d.bestStreak = Math.max(d.bestStreak, d.currentStreak);
  d.lastCompletedDate = dateStr;
  d.totalCompleted++;
  d.lossNoticeShown = false;
  saveStreak(d);
  return { ...d, justCounted: true, continued, isNewRecord: d.currentStreak > prevBest };
}

// ─── Race-/Duell-Modus (1v1 und 2v2, einfache Zähler ohne Periodenbindung) ───
const EMPTY_RACE_MODE = { racesPlayed: 0, racesWon: 0, racesLost: 0, fastestWinMs: null };
// 'ai' = Duelle gegen den früheren KI-Gegner (Funktion entfernt, die Bilanz
// bleibt als Alt-Bestand stehen). Eigene Kategorie (die 1v1-Bilanz
// bleibt eine reine Menschen-Bilanz), zählt aber über duelWins() für
// Achievements und Prestige mit — s. js/prestige.js.
const EMPTY_RACE = { '1v1': { ...EMPTY_RACE_MODE }, '2v2': { ...EMPTY_RACE_MODE }, 'ffa': { ...EMPTY_RACE_MODE }, 'ai': { ...EMPTY_RACE_MODE } };

// Ältere Speicherstände hatten eine flache Form ({racesPlayed,...} ohne
// Modus-Aufteilung) — wird hier transparent als "1v1"-Daten übernommen, statt
// beim Umstieg auf die Modus-Aufteilung verloren zu gehen. Der 'ffa'-Bucket
// (jeder-gegen-jeden, 3–4 Spieler) kam später dazu und wird für alte Stände
// leer ergänzt.
function migrateRace(loaded) {
  if (loaded && typeof loaded.racesPlayed === 'number') {
    return { '1v1': { ...EMPTY_RACE_MODE, ...loaded }, '2v2': { ...EMPTY_RACE_MODE }, 'ffa': { ...EMPTY_RACE_MODE }, 'ai': { ...EMPTY_RACE_MODE } };
  }
  return {
    '1v1': { ...EMPTY_RACE_MODE, ...(loaded?.['1v1'] || {}) },
    '2v2': { ...EMPTY_RACE_MODE, ...(loaded?.['2v2'] || {}) },
    'ffa': { ...EMPTY_RACE_MODE, ...(loaded?.['ffa'] || {}) },
    'ai':  { ...EMPTY_RACE_MODE, ...(loaded?.['ai']  || {}) },
  };
}
export function loadRace() { return migrateRace(load(KEYS.RACE, {})); }
function saveRace(r) { save(KEYS.RACE, r); }

export function recordRaceWin(mode, timeMs) {
  const r = loadRace();
  const m = r[mode];
  m.racesPlayed++; m.racesWon++;
  if (m.fastestWinMs == null || timeMs < m.fastestWinMs) m.fastestWinMs = timeMs;
  saveRace(r);
  return r;
}

export function recordRaceLoss(mode) {
  const r = loadRace();
  r[mode].racesPlayed++; r[mode].racesLost++;
  saveRace(r);
  return r;
}

// ─── Verlauf gelöster Rätsel (Ringpuffer, neueste zuerst) ─────────────────────
// Speichert je Partie den Seed statt des vollen Puzzles — generatePuzzle({
// difficulty, seed, dim }) reproduziert das exakte Rätsel für "erneut spielen".
// marks ist der Endstand (für "Endboard ansehen"), keine Zugfolge (kein
// zugweises Playback in v1, siehe ROADMAP/Plan).
export function loadHistory() { return load(KEYS.HISTORY, []); }
export function recordHistory(entry) {
  const h = loadHistory();
  h.unshift({ ...entry, ts: Date.now() });
  if (h.length > HISTORY_MAX) h.length = HISTORY_MAX;
  save(KEYS.HISTORY, h);
  return h;
}

// ─── Achievements/Badges (id -> Freischalt-Zeitstempel) ───────────────────────
export function loadAchievements() { return load(KEYS.ACHIEVEMENTS, {}); }
export function unlockAchievements(ids) {
  const a = loadAchievements();
  const now = Date.now();
  for (const id of ids) if (!a[id]) a[id] = now;
  save(KEYS.ACHIEVEMENTS, a);
  return a;
}

// ─── Inventar (Besitz von Cosmetics/Items, id -> { acquiredAt, source }) ──────
// Idempotent wie unlockAchievements: ein bereits besessenes Item behält seinen
// ursprünglichen acquiredAt-Zeitstempel + source. 'source' dokumentiert die
// Herkunft (z.B. 'version' = 1.0-Sprung, 'code' = Redeem-Code, 'gift' = Admin).
export function loadInventory() { return load(KEYS.INVENTORY, {}); }
export function inventoryHas(id) { return !!loadInventory()[id]; }
export function grantInventory(id, source = 'unknown') {
  const inv = loadInventory();
  if (!inv[id]) { inv[id] = { acquiredAt: Date.now(), source }; save(KEYS.INVENTORY, inv); }
  return inv;
}
export function revokeInventory(id) {
  const inv = loadInventory();
  if (inv[id]) { delete inv[id]; save(KEYS.INVENTORY, inv); }
  return inv;
}
// Merge eines fremden Inventars (z.B. Cloud bei Login) in das lokale — behält je
// Item den FRÜHEREN acquiredAt (Erstbesitz gewinnt), nimmt fehlende Items auf.
export function mergeInventory(other) {
  if (!other || typeof other !== 'object') return loadInventory();
  const inv = loadInventory();
  for (const [id, meta] of Object.entries(other)) {
    if (!meta) continue;
    if (!inv[id]) inv[id] = { acquiredAt: meta.acquiredAt || Date.now(), source: meta.source || 'sync' };
    else if (meta.acquiredAt && meta.acquiredAt < inv[id].acquiredAt) inv[id].acquiredAt = meta.acquiredAt;
  }
  save(KEYS.INVENTORY, inv);
  return inv;
}

// Live-Abgleich mit dem Cloud-Inventar (/users/{uid}/inventory, s. watchGifts in
// account.js): Cloud-Einträge werden übernommen (Geschenke sofort nutzbar, ohne
// Neustart), lokale SELBST-Unlocks (Kauf/Code/Versions-Skin) bleiben erhalten,
// auch wenn sie noch nicht hochgesynct sind. Admin-vergebene Einträge (source
// 'gift') existieren nur, solange sie in der Cloud stehen — so wirkt auch ein
// Entzug sofort. Einschränkung: den Entzug eines KAUF-Items sieht ein gerade
// aktiver Client erst beim nächsten Start (Selbst-Unlocks sind clientautoritativ).
export function reconcileInventoryFromCloud(cloud) {
  if (!cloud || typeof cloud !== 'object') cloud = {};
  const local = loadInventory();
  const inv = {};
  for (const [id, meta] of Object.entries(cloud)) {
    if (meta) inv[id] = { acquiredAt: meta.acquiredAt || Date.now(), source: meta.source || 'sync' };
  }
  for (const [id, meta] of Object.entries(local)) {
    if (!meta) continue;
    if (inv[id]) { if (meta.acquiredAt && meta.acquiredAt < inv[id].acquiredAt) inv[id].acquiredAt = meta.acquiredAt; continue; }
    if (meta.source !== 'gift') inv[id] = meta;
  }
  save(KEYS.INVENTORY, inv);
  return inv;
}

// ─── Wallet (In-Game-Währung) ─────────────────────────────────────────────────
// Modular gehalten: ALLE Guthaben-Änderungen laufen über grant-/spendCurrency,
// damit später eine serverautoritative Quelle (Cloud Function für Käufe) ergänzt
// werden kann, ohne die Aufrufer zu ändern. Vorerst nur in-game verdienbar.
const EMPTY_WALLET = { balance: 0, updatedAt: 0 };
export function loadWallet() { return { ...EMPTY_WALLET, ...load(KEYS.WALLET, {}) }; }
function saveWallet(w) { save(KEYS.WALLET, w); }

// ─── Geldverlauf (Transaktionshistorie) ───────────────────────────────────────
// Rein lokal/UI (kein USER_DATA_KEY → wird nicht in den Cloud-Konfliktcheck
// gezogen; die maßgebliche Größe bleibt der Kontostand selbst). FIFO-begrenzt,
// damit localStorage nicht unbegrenzt wächst — analog zum Debug-Log.
const WALLET_LOG_MAX = 120;
export function loadWalletLog() { const l = load(KEYS.WALLET_LOG, []); return Array.isArray(l) ? l : []; }
// Stabiler Vergleichs-Key eines Eintrags: neue Einträge haben eine eindeutige id;
// Alt-Einträge (vor dem Sync des Verlaufs) werden über ihre Felder identifiziert.
function walletEntryKey(e) { return e.id || `${e.ts}|${e.amount}|${e.reason || ''}`; }
// Zwei Geldverläufe verlustfrei vereinigen (Union nach Key, jüngste zuerst,
// FIFO-gekappt). Rein & unit-getestet — Grundlage dafür, dass die HERKUNFT des
// Guthabens geräteübergreifend mitreist, statt dass ein fremdes Gerät die
// Saldo-Differenz fälschlich als „Admin-Geschenk" interpretiert.
export function mergeWalletLogs(a = [], b = []) {
  const seen = new Set();
  const out = [];
  for (const e of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    if (!e || typeof e.amount !== 'number') continue;
    const k = walletEntryKey(e);
    if (seen.has(k)) continue;
    seen.add(k); out.push(e);
  }
  out.sort((x, y) => (y.ts || 0) - (x.ts || 0));
  if (out.length > WALLET_LOG_MAX) out.length = WALLET_LOG_MAX;
  return out;
}
// Welcher Teil einer Saldo-Differenz ist durch NEU hinzugekommene (fremde)
// Verlaufs-Einträge NICHT erklärt? Nur dieser Rest ist eine echte externe
// Änderung (Admin-Geschenk/-Entzug) — erspieltes Geld eines anderen Geräts
// bringt seine 'win'-Einträge selbst mit und erklärt sich damit von allein.
export function unexplainedWalletDelta(prevLog, mergedLog, deltaBalance) {
  const known = new Set((prevLog || []).map(walletEntryKey));
  let foreign = 0;
  for (const e of (mergedLog || [])) if (!known.has(walletEntryKey(e))) foreign += (Number(e.amount) || 0);
  return Math.round((Number(deltaBalance) || 0) - foreign);
}
export function clearWalletLog() { save(KEYS.WALLET_LOG, []); }
// amount ist VORZEICHENBEHAFTET (+ = Einnahme, − = Ausgabe). Neueste Einträge
// stehen vorne. balance = Kontostand NACH der Buchung.
function pushWalletLog(amount, reason, balance, meta = null) {
  if (!amount) return; // 0-Buchungen (z.B. Cloud-Sync ohne Änderung) nicht protokollieren
  const l = loadWalletLog();
  // id macht den Eintrag geräteübergreifend eindeutig (Union-Merge beim Sync);
  // meta trägt die Herkunfts-Details (Schwierigkeit, Modus, Multiplikatoren, gameId).
  const entry = { id: generateId(), ts: Date.now(), amount, reason, balance };
  if (meta) entry.meta = meta;
  l.unshift(entry);
  if (l.length > WALLET_LOG_MAX) l.length = WALLET_LOG_MAX;
  save(KEYS.WALLET_LOG, l);
}
// Reine Protokoll-Buchung OHNE Saldo-Änderung: für Fälle, in denen der Kontostand
// bereits anderweitig gesetzt wurde (z.B. Admin-Selbstbearbeitung via Snapshot-
// Import) und die Änderung nur noch im Geldverlauf erscheinen soll. `amount` ist
// vorzeichenbehaftet; die Buchung nutzt den AKTUELLEN Kontostand.
export function noteWalletTransaction(amount, reason = 'admin', meta = null) {
  pushWalletLog(Math.round(amount || 0), reason, loadWallet().balance, meta);
}

export function grantCurrency(amount, reason = 'earn', meta = null) {
  const n = Math.max(0, Math.floor(amount || 0));
  const w = loadWallet();
  w.balance += n; w.updatedAt = Date.now();
  saveWallet(w);
  pushWalletLog(n, reason, w.balance, meta);
  log('storage', 'Währung gutgeschrieben', { amount: n, reason, balance: w.balance });
  return w;
}
// Gibt { ok, balance } zurück; lehnt ab (ok:false), wenn das Guthaben nicht reicht.
export function spendCurrency(amount, reason = 'spend', meta = null) {
  const n = Math.max(0, Math.floor(amount || 0));
  const w = loadWallet();
  if (w.balance < n) return { ok: false, balance: w.balance };
  w.balance -= n; w.updatedAt = Date.now();
  saveWallet(w);
  pushWalletLog(-n, reason, w.balance, meta);
  log('storage', 'Währung ausgegeben', { amount: n, reason, balance: w.balance });
  return { ok: true, balance: w.balance };
}
// Cloud-Wallet übernehmen (watchGifts): nur aufrufen, wenn die Cloud NEUER ist
// als der lokale Stand — lokale Käufe zwischen zwei Sync-ups gewinnen sonst.
export function applyCloudWallet(w, cloudLog = null) {
  if (w && typeof w.balance === 'number') {
    const prevLog = loadWalletLog();
    const prev = loadWallet().balance;
    const next = Math.max(0, Math.floor(w.balance));
    saveWallet({ balance: next, updatedAt: w.updatedAt || Date.now() });
    // Den Cloud-Verlauf ZUERST vereinigen: erspieltes/ausgegebenes Geld eines
    // anderen Geräts bringt seine Einträge selbst mit. Nur der davon NICHT
    // erklärte Rest der Saldo-Differenz ist eine echte externe Änderung
    // (Admin-Geschenk/-Entzug) und wird als solche gebucht — vorher wurde die
    // KOMPLETTE Differenz pauschal als „Admin-Geschenk" fehletikettiert.
    if (Array.isArray(cloudLog) && cloudLog.length) save(KEYS.WALLET_LOG, mergeWalletLogs(prevLog, cloudLog));
    const residual = unexplainedWalletDelta(prevLog, loadWalletLog(), next - prev);
    if (residual !== 0) pushWalletLog(residual, residual > 0 ? 'gift' : 'adminRevoke', next);
    log('storage', 'Cloud-Guthaben übernommen', { balance: next, delta: next - prev, residual });
  }
  return loadWallet();
}

// ─── Lokales Profil (displayName, role, accountId) ────────────────────────────
// role: 'user' (Default) | 'admin'. accountId = Firebase-uid sobald eingeloggt,
// sonst null (anonym/lokal). Wird bei Login mit dem Cloud-Profil abgeglichen.
const EMPTY_PROFILE = { displayName: '', role: 'user', accountId: null, createdAt: 0 };
export function loadProfile() { return { ...EMPTY_PROFILE, ...load(KEYS.PROFILE, {}) }; }
export function saveProfile(p) { save(KEYS.PROFILE, { ...loadProfile(), ...p }); return loadProfile(); }

// ─── Datei-Export / Import ────────────────────────────────────────────────────
function buildTimestamp() {
  const d = new Date(); const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}
// Reines Sammeln aller persistenten Nutzerdaten (testbar, ohne DOM). Wird vom
// Datei-Export UND (gleiche Felder) vom Cloud-Sync genutzt.
export function collectExportData(type = 'manual') {
  return {
    ts: Date.now(), v: 1, label: type,
    rev: load(KEYS.DATA_REV, 0),   // Änderungszeit der Daten (für Cloud-Konfliktcheck)
    settings: load(KEYS.SETTINGS, {}),
    activeGame: load(KEYS.ACTIVE_GAME, null),
    activeGameCoop: load(KEYS.ACTIVE_GAME_COOP, null),
    activeGameEndless: load(KEYS.ACTIVE_GAME_ENDLESS, null),
    saves: loadSaves(),   // Bibliothek gespeicherter Partien (Union-Merge nach id)
    savesGone: loadSavesGone(),   // Grabsteine: erledigte Partien bleiben erledigt (s. mergeSaves)
    stats: load(KEYS.STATS, {}),
    daily: load(KEYS.DAILY, {}),
    history: load(KEYS.HISTORY, []),
    achievements: load(KEYS.ACHIEVEMENTS, {}),
    missions: load(KEYS.MISSIONS, {}),
    race: load(KEYS.RACE, {}),
    inventory: load(KEYS.INVENTORY, {}),
    wallet: load(KEYS.WALLET, {}),
    walletLog: loadWalletLog(),   // Geldverlauf reist mit (Union-Merge beim Import — Herkunft bleibt geräteübergreifend erhalten)
    completedGames: load(KEYS.COMPLETED_GAMES, []),  // Belohnungs-Idempotenz (Union-Merge beim Import)
    mixStats: load(KEYS.MIX_STATS, {}),   // Mix-Bestwerte (kontoweit, Merge per Maximum)
    story: load(KEYS.STORY, {}),          // Story-Fortschritt (kontoweit, Merge per Bestwert je Level)
    // Rolle NICHT mitsynchronisieren — sie ist serverseitig autoritativ
    // (/users/{uid}/profile/role) und darf nie über den Datensnapshot reisen.
    profile: (() => { const { role, ...rest } = load(KEYS.PROFILE, {}); return rest; })(),
  };
}
// ─── Kontoweite vs. SPIELEIGENE Daten ────────────────────────────────────────
// Beide Spiele (Coop Number Sums + Coop Math Cross) haengen am SELBEN Firebase-
// Projekt und schrieben bis hierher denselben Knoten `users/{uid}/data` — mit
// `set`, also voller Ueberschreibung, und beim Reconcile zusaetzlich inhaltlich
// gemergt (Zaehler per Maximum, Bestzeiten per Bestwert). Ergebnis: die
// Statistiken, Bestzeiten und Prestige-Werte der beiden Spiele vermischten sich,
// und die Bestenliste `leaderboard/{schwierigkeit}/{uid}` hielt nur EINEN Eintrag
// je Nutzer fuer BEIDE Spiele. Die Schwierigkeits-IDs sind in beiden Spielen
// identisch, deshalb fiel es nicht auf.
//
// Der Schnitt: was dem MENSCHEN gehoert, bleibt gemeinsam (ein Konto, ein Name,
// ein Guthaben, ein Shop, eine Tagesserie — ausdruecklicher Nutzerwunsch); was
// dem SPIEL gehoert, bekommt einen eigenen Knoten je Spiel.
// Kennung des LAUFENDEN Spiels. Kommt aus der Spiel-Registry (js/games/
// registry.js), damit die Schale spielunabhaengig bleibt — `GAME_ID` war
// solange eine Konstante, wie es nur ein Spiel gab. Als FUNKTION, weil sich die
// Auswahl zur Laufzeit aendert (Spielauswahl im Hauptmenue): eine zur Ladezeit
// eingefrorene Konstante haette nach einem Spielwechsel auf den alten Knoten
// geschrieben.
export function gameId() { return scopeGame(); }
/**
 * Beim Start das zuletzt gespielte Spiel wiederherstellen. GERAETELOKAL und
 * bewusst NICHT synct: welches Spiel hier zuletzt offen war, ist Zustand dieses
 * Geraets — wie SEEN_VERSION. Sonst zwingt ein Spielwechsel auf dem Handy das
 * Tablet beim naechsten Start in dasselbe Spiel.
 */
export function restoreGameChoice() {
  return setActiveGameId(load(KEYS.GAME, DEFAULT_GAME_ID));
}
/** Spiel wechseln und die Wahl fuer den naechsten Start sichern. */
// ─── Zufallsmodus „Mix" ──────────────────────────────────────────────────────
// Mix ist KEIN Spiel der Registry (kein Brett, keine eigenen Spielstände): ein
// Lauf springt von Level zu Level zwischen den echten Spielen. Deshalb leben
// seine Daten ausserhalb der spielspezifischen Schluessel.
export function loadStoryProgress() { return load(KEYS.STORY, {}) || {}; }
export function saveStoryProgress(v) { save(KEYS.STORY, v || {}); }
export function loadStoryRun() { return load(KEYS.STORY_RUN, null); }
export function saveStoryRun(v) { if (v) save(KEYS.STORY_RUN, v); else remove(KEYS.STORY_RUN); }
export function loadMixStats() { return load(KEYS.MIX_STATS, {}) || {}; }
export function saveMixStats(v) { save(KEYS.MIX_STATS, v || {}); }
/** Einen beendeten Lauf werten. Liefert { stats, newBest }. */
export function recordMixRun(score) {
  const s = loadMixStats();
  const n = Math.max(0, Number(score) || 0);
  const newBest = n > (Number(s.best) || 0);
  const stats = { ...s, best: Math.max(Number(s.best) || 0, n), runs: (Number(s.runs) || 0) + 1, levels: (Number(s.levels) || 0) + n };
  saveMixStats(stats);
  return { stats, newBest };
}
export function loadCoopChat(room) {
  const v = load(KEYS.COOP_CHAT, null);
  return v && room && v.room === room && Array.isArray(v.messages) ? v : null;
}
export function saveCoopChat(v) { if (v && v.room) save(KEYS.COOP_CHAT, v); else remove(KEYS.COOP_CHAT); }
export function loadMixRun() { return load(KEYS.MIX_RUN, null); }
export function saveMixRun(v) { if (v) save(KEYS.MIX_RUN, v); else remove(KEYS.MIX_RUN); }
// Mix ist der STANDARD (Nutzerwunsch): ohne gespeicherte Wahl steht die Scheibe auf Mix.
// Deshalb wird auch „aus" ausdrücklich gespeichert.
export function loadMixOn() { return load(KEYS.MIX_ON, true) !== false; }
export function saveMixOn(v) { save(KEYS.MIX_ON, !!v); }

export function chooseGame(id) {
  const set = setActiveGameId(id);
  localStorage.setItem(KEYS.GAME, JSON.stringify(set));
  return set;
}
// Ein Beitritt in einen Raum mit einem ANDEREN Spiel lädt die App mit diesem
// Spiel neu und holt den Beitritt danach nach. Der Auftrag überlebt genau diesen
// einen Neustart: er verfällt nach PENDING_JOIN_TTL_MS und wird beim Lesen
// gelöscht (ein zweiter Start tritt nicht ungefragt erneut bei).
export const PENDING_JOIN_TTL_MS = 2 * 60 * 1000;
export function savePendingJoin(job) {
  if (!job) { localStorage.removeItem(KEYS.PENDING_JOIN); return; }
  localStorage.setItem(KEYS.PENDING_JOIN, JSON.stringify({ ...job, ts: Date.now() }));
}
export function takePendingJoin(now = Date.now()) {
  let job = null;
  try { job = JSON.parse(localStorage.getItem(KEYS.PENDING_JOIN) || 'null'); } catch (_) { job = null; }
  localStorage.removeItem(KEYS.PENDING_JOIN);
  if (!job || !job.code || !(now - (job.ts || 0) < PENDING_JOIN_TTL_MS)) return null;
  return job;
}
/** Statistik des LAUFENDEN Spiels zuruecksetzen (Einstellungen ▸ Daten). */
export function clearStats() { remove(KEYS.STATS); }
// Kontoweit: gilt fuer ALLE Spiele desselben Kontos.
// `missions` ist kontoweit: EIN Satz Wochen-Missionen für alle Spiele (Nutzerwunsch).
export const ACCOUNT_FIELDS = ['settings', 'wallet', 'walletLog', 'daily', 'inventory', 'profile', 'mixStats', 'missions', 'story'];
// Spieleigen: gehoert genau EINEM Spiel und darf sich nie mit einem anderen mischen.
export const GAME_FIELDS = [
  'activeGame', 'activeGameCoop', 'activeGameEndless', 'saves', 'savesGone', 'stats',
  'history', 'achievements', 'race', 'completedGames',
];
// Einen vollen Snapshot in seine zwei Haelften zerlegen. `ts`/`rev`/`v`/`label`
// reisen in BEIDEN mit, damit jede Haelfte fuer sich durch mergeSnapshots laufen
// kann (das entscheidet ueber `rev`, welche Seite die juengere ist).
export function splitSnapshot(snap = {}) {
  const head = { ts: snap.ts, v: snap.v, label: snap.label, rev: snap.rev };
  const pick = (keys) => {
    const out = { ...head };
    for (const k of keys) if (snap[k] !== undefined) out[k] = snap[k];
    return out;
  };
  return { account: pick(ACCOUNT_FIELDS), game: pick(GAME_FIELDS) };
}
// Admin-Daten-Editor: die Änderungen kommen als PFADE ('daily/currentStreak',
// 'wallet/balance', 'stats/byDifficulty/…'). splitSnapshot sortiert nach
// OBERSTEN Feldnamen und warf solche Pfade deshalb komplett weg — gespeichert
// wurde nichts, gemeldet aber „gespeichert" (gemeldet: Tages-Serie und letzter
// Spieltag ließen sich nicht ändern). Hier zählt der erste Pfad-Abschnitt.
// Ein Datum in deutscher Schreibweise („3.12." / „03.12.2026") wird in die
// gespeicherte Form JJJJ-MM-TT gebracht — sonst hielte die Serien-Prüfung es
// für ungültig und setzte es still auf gestern.
export function splitAdminUpdates(updates = {}, now = new Date()) {
  const account = {}, game = {}, unknown = [];
  for (const [path, raw] of Object.entries(updates)) {
    let v = raw;
    if (/Date$/.test(path) && typeof v === 'string') {
      const m = v.trim().match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})?$/);
      if (m) v = `${m[3] || now.getFullYear()}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    }
    const top = String(path).split('/')[0];
    if (ACCOUNT_FIELDS.includes(top)) account[path] = v;
    else if (GAME_FIELDS.includes(top)) game[path] = v;
    else unknown.push(path);
  }
  return { account, game, unknown };
}
// Die zwei Haelften wieder zu EINEM Snapshot zusammensetzen, wie ihn der Rest der
// App erwartet. Die spieleigene Haelfte bestimmt `rev` (an ihr haengt die
// Sync-Basislinie); fehlt eine Haelfte, bleiben ihre Felder schlicht weg.
export function joinSnapshot(account = {}, game = {}) {
  const out = { v: 1, label: 'join', ts: Math.max(Number(account.ts) || 0, Number(game.ts) || 0), rev: Number(game.rev) || 0 };
  for (const k of ACCOUNT_FIELDS) if (account[k] !== undefined) out[k] = account[k];
  for (const k of GAME_FIELDS) if (game[k] !== undefined) out[k] = game[k];
  // Alt-Bestand: Missionen lagen früher in der Spiel-Hälfte — verlustfrei einmischen.
  if (game.missions) out.missions = mergeMissions(account.missions, game.missions);
  return out;
}

// ─── VOLLSTÄNDIGE Sicherung: die ganze App, ALLE Spiele ─────────────────────
// Nutzerwunsch „eine App, unabhängig davon, welches Spiel vorne ist": die
// Sicherungsdatei enthält die kontoweiten Daten EINMAL und unter `games` die
// spieleigene Hälfte JEDES Spiels. Die oberste Ebene bleibt zusätzlich ein
// vollständiger Snapshot des gerade offenen Spiels (v1-Form) — eine ältere
// App-Version kann die Datei damit weiterhin einlesen.
export const FULL_EXPORT_VERSION = 2;
export function collectFullExport(type = 'manual') {
  const out = { ...collectExportData(type), v: FULL_EXPORT_VERSION, game: activeGameId(), games: {} };
  for (const g of GAME_IDS) {
    const snap = withGameScope(g, () => collectExportData(type));
    const half = {};
    for (const key of GAME_FIELDS) if (snap[key] !== undefined) half[key] = snap[key];
    out.games[g] = half;
  }
  return out;
}

export async function exportToFile(type = 'manual') {
  const filename = `${type}-coop-number-games-${buildTimestamp()}.json`;
  const t0 = Date.now();
  const data = collectFullExport(type);
  const payload = JSON.stringify(data, null, 2);
  log('storage', 'Vollständige Sicherung erstellt', { games: Object.keys(data.games).length, bytes: payload.length, tookMs: Date.now() - t0 });
  const blob = new Blob([payload], { type: 'application/json' });
  if (navigator.canShare) {
    try {
      const file = new File([blob], filename, { type: 'application/json' });
      if (navigator.canShare({ files: [file] })) {
        // NUR die Datei teilen — kein title/text: iOS würde sonst einen leeren
        // Text-Anhang als zweite .txt-Datei mit exportieren (siehe debuglog.js).
        await navigator.share({ files: [file] });
        return;
      }
    } catch (e) { if (e.name === 'AbortError') return; log('storage', 'Exportieren fehlgeschlagen', e); }
  }
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
// Aktivspiel-Slot konservativ mergen: Ein vorhandenes LOKALES laufendes Spiel
// darf ein Cloud-/Datei-Import NIE stillschweigend löschen oder durch einen
// älteren Stand ersetzen. Symptom vorher: „Nach einem Update ist mein Spiel
// weg" — der Kaltstart-Reconcile (applyCloud → importFromFile) übernahm den
// Snapshot des zuletzt hochladenden Geräts, und stand dort activeGame:null
// (z.B. Zweitgerät ohne offene Partie), wurde der lokale Spielstand mit null
// überschrieben. Regel: der jüngere Stand (ts) gewinnt; fehlt eine Seite,
// bleibt die vorhandene. Rein (unit-getestet), Seiteneffekte beim Aufrufer.
// Ein Spielstand, dessen Brett bereits VOLLSTÄNDIG korrekt gelöst ist, ist
// faktisch abgeschlossen und darf NICHT als „Fortsetzen" wiederauftauchen
// (Symptom: fertiges Spiel erscheint fortsetzbar, lädt ein 100%-Brett, das
// keine Interaktion mehr zulässt — die Win-Erkennung feuert nur auf einen Zug,
// nicht beim bloßen Laden). Kann entstehen, wenn ein „done"-Upload einmal
// scheiterte (z.B. der frühere Infinity-Bug) und ein alter „playing"-Cloud-Stand
// mit gelöstem Brett wieder übernommen wird. Rein, unit-getestet.
// Die Regel selbst ist je Spiel verschieden und steht in js/games/<id>/snapshot.js.
export function snapshotSolved(g, game = gameId()) { return snapshotRules(game).snapshotSolved(g); }
// Ein Stand aus Cloud/Coop kann ein löchriges Rätsel-Raster tragen (RTDB
// speichert keine null-Werte) — jeder Lesepfad heilt ihn über die Spielregel.
export function healSnapshot(g, game = gameId()) { return snapshotRules(game).healSnapshot(g); }
// ─── Bibliothek gespeicherter Partien ────────────────────────────────────────
// Bisher gab es GENAU EINEN Solo-Slot: ein neues Spiel überschrieb den alten
// Stand ersatzlos. Hier liegt stattdessen je Partie ein eigener Eintrag,
// geschlüsselt über die `gameId` — ein neues Spiel bekommt eine neue Identität
// und damit einen eigenen Eintrag, überschrieben wird nie etwas.
//
// Der laufende Stand wird zusätzlich weiterhin in ACTIVE_GAME/ACTIVE_GAME_ENDLESS
// geschrieben: daran hängen die geräteübergreifende Cloud-Session und das
// bestehende Fortsetzen. Die Bibliothek ist das ARCHIV, das nichts mehr verliert.
export const SAVES_MAX = 12;

// ── Grabsteine ───────────────────────────────────────────────────────────────
// Eine beendete oder geloeschte Partie muss WEG BLEIBEN. Die Bibliothek wird
// geraeteuebergreifend als UNION nach id gemergt — eine nur lokal entfernte
// Partie kam damit beim naechsten Sync aus der Cloud zurueck (dieselbe Ursache
// wie in Coop Math Cross, dort gemeldet als „geloeschte Spiele sind wieder da").
// Deshalb merkt sich die App die ids der erledigten Partien; sie synchronisieren
// mit und gewinnen beim Merge gegen jeden noch vorhandenen Eintrag.
const SAVES_GONE_MAX = 300;
export function loadSavesGone() {
  const g = load(KEYS.SAVES_GONE, {});
  return (g && typeof g === 'object' && !Array.isArray(g)) ? g : {};
}
// Neueste zuerst kappen: ein zu alter Grabstein faellt raus, sein Eintrag ist in
// der (auf SAVES_MAX gekappten) Bibliothek dann laengst nicht mehr vorhanden.
export function pruneSavesGone(gone) {
  const ids = Object.keys(gone || {});
  if (ids.length <= SAVES_GONE_MAX) return { ...(gone || {}) };
  ids.sort((a, b) => (Number(gone[b]) || 0) - (Number(gone[a]) || 0));
  const out = {};
  for (const id of ids.slice(0, SAVES_GONE_MAX)) out[id] = gone[id];
  return out;
}
export function saveSavesGone(gone) { save(KEYS.SAVES_GONE, pruneSavesGone(gone)); }
/** Ist dieser Stand als erledigt vermerkt? (Grabstein — s. removeSave/mergeSaves) */
export function isSaveGone(id) { return !!id && (id in loadSavesGone()); }
export function noteSaveGone(id) {
  if (!id) return loadSavesGone();
  const gone = pruneSavesGone({ ...loadSavesGone(), [id]: Date.now() });
  save(KEYS.SAVES_GONE, gone);
  return gone;
}
/** Union zweier Grabstein-Karten; der spaetere Zeitpunkt gewinnt. Rein. */
export function mergeSavesGone(a, b) {
  const out = { ...(a && typeof a === 'object' ? a : {}) };
  for (const [id, ts] of Object.entries(b && typeof b === 'object' ? b : {})) {
    if (!(id in out) || (Number(ts) || 0) > (Number(out[id]) || 0)) out[id] = ts;
  }
  return pruneSavesGone(out);
}

export function loadSaves() {
  const a = load(KEYS.SAVES, []);
  if (!Array.isArray(a)) return [];
  const gone = loadSavesGone();
  return a.filter((g) => g && g.id && !(g.id in gone)).map((g) => healSnapshot(g));
}
export function saveSaves(list) { save(KEYS.SAVES, pruneSaves(list)); }

// Neueste zuerst, gekappt. Ein bereits vollständig gelöstes Brett fliegt raus —
// es ist faktisch abgeschlossen und als „Fortsetzen" nutzlos (dieselbe Regel wie
// im Aktivspiel-Slot, s. snapshotSolved). Dasselbe gilt für ein VERLORENES Spiel:
// ohne Leben lässt es sich nicht fortsetzen. Das fängt zusätzlich Alt-Einträge
// ab, die vor den Grabsteinen (SAVES_GONE) entstanden sind und deshalb schon in
// der Cloud liegen — sie räumen sich beim nächsten Laden von selbst weg.
// `lives` fehlt in ganz alten Snapshots (undefined ⇒ NaN ⇒ Vergleich false), die
// bleiben also unangetastet.
export function pruneSaves(list) {
  const seen = new Set();
  const out = [];
  for (const g of (Array.isArray(list) ? list : [])) {
    if (!g || !g.id || seen.has(g.id)) continue;
    if (!g.pending && (!g.puzzle || snapshotSolved(g))) continue;
    if (!g.pending && Number(g.lives) <= 0) continue;
    seen.add(g.id);
    out.push(g);
  }
  out.sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
  return out.slice(0, SAVES_MAX);
}

// Einen Stand in die Bibliothek schreiben bzw. aktualisieren (gleiche id = gleiche
// Partie). Gibt die neue Liste zurück.
export function upsertSave(entry) {
  if (!entry || !entry.id) return loadSaves();
  const list = loadSaves().filter((g) => g.id !== entry.id);
  list.unshift(entry);
  const pruned = pruneSaves(list);
  save(KEYS.SAVES, pruned);
  return pruned;
}
export function removeSave(id) {
  noteSaveGone(id);            // ZUERST: sonst holt der naechste Cloud-Merge den Stand zurueck
  const list = loadSaves().filter((g) => g.id !== id);
  save(KEYS.SAVES, list);
  return list;
}

// Fortschritt eines Stands in Prozent — dieselbe Zahl, die das laufende Spiel
// zeigt. Was „Fortschritt" heißt, ist je Spiel verschieden (Number Sums:
// korrekt markierte Zellen, Math Cross: belegte offene Felder).
export function snapshotProgress(g, game = gameId()) { return snapshotRules(game).snapshotProgress(g); }

// Zwei Bibliotheken zusammenführen (Geräte-Merge): Union nach id, bei gleicher id
// gewinnt der JÜNGERE Stand. Nichts geht verloren, solange die Kappung reicht.
// `gone` = Grabsteine beider Seiten: eine dort vermerkte Partie ist erledigt und
// wird NICHT wieder aufgenommen — sonst macht die Union jedes Löschen zunichte.
export function mergeSaves(a, b, gone = null) {
  const dead = gone && typeof gone === 'object' ? gone : loadSavesGone();
  const byId = new Map();
  for (const g of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    if (!g || !g.id || (g.id in dead)) continue;   // erledigt = bleibt erledigt
    const prev = byId.get(g.id);
    if (!prev || (Number(g.ts) || 0) > (Number(prev.ts) || 0)) byId.set(g.id, g);
  }
  return pruneSaves([...byId.values()]);
}

export function pickActiveGame(localG, importedG) {
  // Bereits gelöste Stände wie „nicht vorhanden" behandeln (s. snapshotSolved).
  const l = localG && localG.puzzle && !snapshotSolved(localG) ? localG : null;
  const i = importedG && importedG.puzzle && !snapshotSolved(importedG) ? importedG : null;
  if (!l) return i;
  if (!i) return l;
  return (Number(i.ts) || 0) > (Number(l.ts) || 0) ? i : l;
}
// Wie pickActiveGame, aber für den ENDLOS-Slot: dort ist auch ein
// {pending:true}-Marker OHNE Brett ein gültiger fortsetzbarer Stand (zwischen
// zwei Leveln — das nächste Level wird beim Fortsetzen frisch generiert).
export function pickEndlessSlot(localG, importedG) {
  const valid = (g) => !!g && (g.pending === true || (g.puzzle && !snapshotSolved(g)));
  const l = valid(localG) ? localG : null;
  const i = valid(importedG) ? importedG : null;
  if (!l) return i;
  if (!i) return l;
  return (Number(i.ts) || 0) > (Number(l.ts) || 0) ? i : l;
}
export function importFromFile(jsonText) {
  const data = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
  // Vollständige Sicherung (v2): kontoweite Daten einmal, dann JEDES Spiel in
  // seinem eigenen Schlüssel-Bereich. Die Spiel-Felder der obersten Ebene sind
  // nur die Kopie des damals offenen Spiels für ältere Versionen → übergehen.
  if (data && data.games && typeof data.games === 'object' && !Array.isArray(data.games)) {
    const account = {};
    for (const key of Object.keys(data)) if (key !== 'games' && !GAME_FIELDS.includes(key)) account[key] = data[key];
    importFromFile(account);
    const done = [];
    for (const [g, half] of Object.entries(data.games)) {
      if (!GAME_IDS.includes(g) || !half || typeof half !== 'object') { log('storage', 'Sicherung: unbekanntes Spiel übergangen', { game: g }); continue; }
      withGameScope(g, () => importFromFile(half));
      done.push(g);
    }
    log('storage', 'Vollständige Sicherung eingespielt', { games: done });
    return data;
  }
  if (data.settings) save(KEYS.SETTINGS, data.settings);
  if (data.stats) save(KEYS.STATS, data.stats);
  if (data.daily) save(KEYS.DAILY, data.daily);
  if (data.mixStats) save(KEYS.MIX_STATS, data.mixStats);
  // Story-Fortschritt: mergen statt überschreiben (geschaffte Level nie verlieren).
  if (data.story) save(KEYS.STORY, mergeStory(load(KEYS.STORY, {}), data.story));
  if (data.history) save(KEYS.HISTORY, data.history);
  if (data.achievements) save(KEYS.ACHIEVEMENTS, data.achievements);
  // Missionen sind kontoweit: mergen statt überschreiben (Einlösungen nie verlieren).
  if (data.missions) save(KEYS.MISSIONS, mergeMissions(loadMissions(), data.missions));
  if (data.race) save(KEYS.RACE, data.race);
  if (data.inventory) save(KEYS.INVENTORY, data.inventory);
  if (data.wallet) save(KEYS.WALLET, data.wallet);
  // Geldverlauf: Union (nie schrumpfen) — Einträge beider Seiten bleiben erhalten.
  if (Array.isArray(data.walletLog)) save(KEYS.WALLET_LOG, mergeWalletLogs(loadWalletLog(), data.walletLog));
  // Union-Merge (nie schrumpfen): abgerechnete Partien beider Seiten behalten.
  if (data.completedGames) mergeCompletedGames(data.completedGames);
  if (data.profile) {
    // Die Rolle (Admin) ist SERVERSEITIG autoritativ (/users/{uid}/profile/role)
    // und darf NIE aus einem synchronisierten Datensnapshot überschrieben werden
    // — sonst überschreibt eine veraltete „user"-Rolle den in der DB gesetzten
    // Admin-Status. accountId ist zudem geräte-lokal. Beide lokal bewahren.
    const cur = loadProfile();
    save(KEYS.PROFILE, { ...data.profile, role: cur.role, accountId: cur.accountId });
  }
  if (data.activeGame !== undefined) {
    const local = loadActiveGame();
    const keep = pickActiveGame(local, data.activeGame);
    // Wird ein lokaler Stand durch einen jüngeren Import verdrängt: als Backup
    // sichern (Prinzip „nie still gelöscht", wie beim Session-defunct).
    if (local && local.puzzle && keep !== local) saveActiveGameBackup(local);
    if (local && local.puzzle && keep === local && !(data.activeGame && data.activeGame.puzzle)) {
      log('storage', 'Import ohne Aktivspiel — lokales laufendes Spiel bewahrt');
    }
    saveActiveGame(keep);
  }
  if (data.activeGameCoop !== undefined) {
    saveActiveGameCoop(pickActiveGame(loadActiveGameCoop(), data.activeGameCoop));
  }
  // Bibliothek: Union nach id, nie ersetzen — ein Import darf keine Partie
  // verlieren, die nur auf DIESEM Geraet existiert. Die Grabsteine laufen ZUERST,
  // damit die Union eine hier oder dort geloeschte Partie nicht wieder aufnimmt.
  if (data.savesGone !== undefined) saveSavesGone(mergeSavesGone(loadSavesGone(), data.savesGone));
  if (data.saves !== undefined) {
    const gone = loadSavesGone();
    const before = Array.isArray(data.saves) ? data.saves.filter((g) => g && g.id).length : 0;
    const merged = mergeSaves(loadSaves(), data.saves, gone);
    saveSaves(merged);
    const blocked = (Array.isArray(data.saves) ? data.saves : []).filter((g) => g && g.id && (g.id in gone)).length;
    if (blocked) log('storage', 'Grabsteine haben geloeschte Staende abgewiesen', { blocked, imported: before, kept: merged.length });
  }
  if (data.activeGameEndless !== undefined) {
    saveActiveGameEndless(pickEndlessSlot(loadActiveGameEndless(), data.activeGameEndless));
  }
  return data;
}

// ─── Alle lokalen Daten löschen ───────────────────────────────────────────────
export function deleteAllData() {
  remove(KEYS.SETTINGS);
  remove(KEYS.SAVES);
  remove(KEYS.SAVES_GONE);
  remove(KEYS.ACTIVE_GAME_ENDLESS);
  remove(KEYS.ACTIVE_GAME);
  remove(KEYS.ACTIVE_GAME_COOP);
  remove(KEYS.COOP_SESSION);
  remove(KEYS.STATS);
  remove(KEYS.SEEN_VERSION);
  remove(KEYS.DAILY);
  remove(KEYS.HISTORY);
  remove(KEYS.ACHIEVEMENTS);
  remove(KEYS.MISSIONS);
  remove(KEYS.RACE);
  remove(KEYS.INVENTORY);
  remove(KEYS.WALLET);
  remove(KEYS.WALLET_LOG);
  // Spielstil-Stichproben des entfernten KI-Duells (Alt-Bestand) mit aufräumen.
  localStorage.removeItem('cns_play_samples');
  remove(KEYS.PROFILE);
  remove(KEYS.DATA_REV);
  remove(KEYS.SYNCED_REV);
  remove(KEYS.LAST_SYNC);
  remove(KEYS.COMPLETED_GAMES);
  remove(KEYS.ACTIVE_GAME_BACKUP);
  // „Alle Daten loeschen" heisst ALLE Spiele, nicht nur das offene: die
  // spielspezifischen Schluessel tragen den Zusatz '__<kennung>' (s. k()) und
  // wuerden von den remove()-Aufrufen oben nur fuer das LAUFENDE Spiel getroffen.
  for (const key of allGameScopedKeys()) {
    try { localStorage.removeItem(key); } catch (e) { log('storage', `Entfernen von "${key}" fehlgeschlagen`, e); }
  }
  remove(KEYS.GAME);
  remove(KEYS.MIX_STATS);
  remove(KEYS.MIX_RUN);
  remove(KEYS.COOP_CHAT);
  remove(KEYS.STORY);
  remove(KEYS.STORY_RUN);
  remove(KEYS.MIX_ON);
  // DEVICE_ID bewusst behalten: es ist die Geräte-Identität (Handoff), keine Nutzdaten.
  clearLog();
}

/**
 * Alle tatsaechlich vorhandenen spielspezifischen Schluessel — auch die der
 * NICHT laufenden Spiele. Liest localStorage direkt, damit auch die Daten eines
 * inzwischen entfernten Spiels mitgeloescht werden.
 */
function allGameScopedKeys() {
  const out = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      const basis = key.includes('__') ? key.slice(0, key.indexOf('__')) : key;
      if (GAME_SCOPED_KEYS.has(basis)) out.push(key);
    }
  } catch (e) { log('storage', 'Durchsuchen von localStorage fehlgeschlagen', e); }
  return out;
}

export function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}
