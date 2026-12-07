import { auth, db, googleProvider } from "./firebase-config.js";
import { TEMPLATES } from "./templates.js";
import { openRestTimer, openTimer } from "./timer.js";
import { mountChart, mountBarChart } from "./charts.js";
import {
  notifStatus, pushConfigured, initNotifications,
  enableNotifications, disableNotifications, stopNotificationsForLogout, testNotification, syncSnapshot
} from "./notifications.js";
import "./reminders-core.js";

const RM = globalThis.MCReminders;
import {
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js";
import {
  collection,
  doc,
  onSnapshot,
  setDoc,
  updateDoc,
  deleteDoc,
  getDoc,
  writeBatch,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";

/* =========================================================
   Constantes
   ========================================================= */

const DAYS = ["Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi", "Dimanche"];
const DAYS_SHORT = ["L", "M", "M", "J", "V", "S", "D"];
const DAYS_ABBR = ["Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"];

const SPORT_ICONS = [
  { icon: "fa-dumbbell", label: "Musculation" },
  { icon: "fa-person-running", label: "Course" },
  { icon: "fa-person-biking", label: "Vélo" },
  { icon: "fa-person-swimming", label: "Natation" },
  { icon: "fa-person-hiking", label: "Randonnée" },
  { icon: "fa-hand-fist", label: "Sports de combat" },
  { icon: "fa-spa", label: "Yoga, mobilité" },
  { icon: "fa-heart-pulse", label: "Cardio" },
  { icon: "fa-futbol", label: "Football" },
  { icon: "fa-basketball", label: "Basket" },
  { icon: "fa-table-tennis-paddle-ball", label: "Raquette" },
  { icon: "fa-person-skiing", label: "Ski" }
];

const SPORT_COLORS = ["#3B4BDB", "#E0364F", "#12936A", "#D98A00", "#8340D6", "#0B8FAE", "#4B5568"];

const UNIT_SUGGESTIONS = ["kg", "km/h", "bpm", "W", "m", "min"];

const MAX_IMAGE_SIDE = 900;
const IMAGE_QUALITY = 0.72;

/* =========================================================
   État
   ========================================================= */

const state = {
  user: null,
  sports: [],
  sessions: [],
  measures: [],
  maxes: [],
  logs: [],
  profile: {},
  ready: { sports: false, sessions: false },
  unsub: []
};

const imageCache = new Map();
let pendingRender = false;
let lastRouteKey = "";

/* =========================================================
   Utilitaires
   ========================================================= */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function newId() {
  if (crypto.randomUUID) return crypto.randomUUID().replace(/-/g, "").slice(0, 20);
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

const todayIdx = () => (new Date().getDay() + 6) % 7;

function localDateKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function toNum(v) {
  if (v === null || v === undefined || v === "") return NaN;
  return parseFloat(String(v).replace(",", ".").replace(/\s/g, ""));
}

function fmtNum(n, digits = 1) {
  return n.toLocaleString("fr-FR", { maximumFractionDigits: digits });
}

function fmtDuration(sec) {
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

// "90" → 90 ; "1:30", "1'30", "1m30" → 90 ; "2'" ou "2 min" → 120
function parseDuration(str) {
  if (str === null || str === undefined) return 0;
  const s = String(str).trim().toLowerCase();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const m = s.match(/^(\d+)\s*(?::|'|′|m|min)\s*(\d{1,2})?/);
  if (m) return parseInt(m[1], 10) * 60 + (parseInt(m[2], 10) || 0);
  const sec = s.match(/^(\d+)\s*s/);
  if (sec) return parseInt(sec[1], 10);
  return 0;
}

// Temps de course : 53″, 1′53″, 1 h 05′
function fmtRunTime(sec) {
  sec = Math.round(sec);
  if (sec < 60) return `${sec}″`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h} h ${String(m).padStart(2, "0")}′`;
  return `${m}′${String(s).padStart(2, "0")}″`;
}

function fmtPace(speedKmh) {
  const secPerKm = Math.round(3600 / speedKmh);
  return `${Math.floor(secPerKm / 60)}′${String(secPerKm % 60).padStart(2, "0")}″/km`;
}

// "400 m" → 0.4 ; "2 km" → 2 ; "10 min" → null
function parseDistanceKm(text) {
  const m = String(text ?? "").match(/(\d+(?:[.,]\d+)?)\s*(km|m)\b/i);
  if (!m) return null;
  const v = toNum(m[1]);
  return m[2].toLowerCase() === "km" ? v : v / 1000;
}

function fmtDistance(km) {
  return km >= 1 ? `${fmtNum(km, 2)} km` : `${fmtNum(km * 1000, 0)} m`;
}

/* Type d'effort d'un exercice : répétitions, distance (km), durée,
   ou « Autre » : seulement des séries, avec un objectif libre facultatif
   (ex. « 30 s par côté »), sans intensité ni charge. */

const EX_MODES = [
  { key: "reps", label: "Répétitions" },
  { key: "distance", label: "Distance" },
  { key: "time", label: "Durée" },
  { key: "other", label: "Autre" }
];

const seriesLabel = n => `${n} série${n > 1 ? "s" : ""}`;

// "20" → 20 min ; "2:30" → 2 min 30 ; "1h15" → 1 h 15 (résultat en secondes)
function parseMinutes(str) {
  const s = String(str ?? "").trim().toLowerCase();
  if (!s) return null;
  let m = s.match(/^(\d+)\s*h\s*(\d{1,2})?/);
  if (m) return (parseInt(m[1], 10) * 60 + (parseInt(m[2], 10) || 0)) * 60;
  m = s.match(/^(\d+)\s*[:'′]\s*(\d{1,2})/);
  if (m) return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  m = s.match(/^(\d+(?:[.,]\d+)?)/);
  if (m) return Math.round(toNum(m[1]) * 60);
  return null;
}

function fmtClock(sec) {
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h} h ${String(m).padStart(2, "0")}`;
  if (s === 0) return `${m} min`;
  return `${m}′${String(s).padStart(2, "0")}″`;
}

function fmtClockInput(sec) {
  if (!sec) return "";
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s ? `${m}:${String(s).padStart(2, "0")}` : String(m);
}

// Anciennes données : on déduit le type depuis le texte des répétitions ("400 m", "20 min")
function exMode(ex) {
  if (ex.mode) return ex.mode;
  const r = String(ex.reps || "").trim();
  if (/^\d+(?:[.,]\d+)?\s*(km|m)$/i.test(r)) return "distance";
  if (/^\d+\s*(min|h)\b/i.test(r) || /^\d+\s*h\s*\d+$/i.test(r)) return "time";
  return "reps";
}

function exDistanceKm(ex) {
  if (ex.mode === "distance") return toNum(ex.distance) || null;
  if (ex.mode) return null;
  return parseDistanceKm(ex.reps);
}

function exDurationSec(ex) {
  if (ex.mode === "time") return toNum(ex.duration) || null;
  if (ex.mode) return null;
  return exMode(ex) === "time" ? parseMinutes(String(ex.reps).replace(/\s*min.*/i, "")) : null;
}

// Seules les informations renseignées sont affichées : sans valeur, on indique le nombre de séries.
function volumeLabel(ex) {
  const sets = setsCount(ex);
  const mode = exMode(ex);
  let unit = "";
  if (mode === "distance") {
    const d = exDistanceKm(ex);
    if (d) unit = fmtDistance(d);
  } else if (mode === "time") {
    const t = exDurationSec(ex);
    if (t) unit = fmtClock(t);
  } else if (mode === "other") {
    unit = String(ex.goal || "").trim();
  } else {
    const reps = String(ex.reps || "").trim();
    return reps ? `${sets} × ${reps}` : seriesLabel(sets);
  }
  if (!unit) return seriesLabel(sets);
  return sets > 1 ? `${sets} × ${unit}` : unit;
}

function isPaceRef(ref) {
  return (ref?.unit || "").trim().toLowerCase() === "km/h";
}

function daysLabel(days, optionalDays = []) {
  const list = [...(days || [])].sort((a, b) => a - b);
  if (!list.length) return "Sans jour fixe";
  return list.map(d => DAYS[d] + (optionalDays.includes(d) ? " (facultatif)" : "")).join(", ");
}

function setsCount(ex) {
  const n = parseInt(ex.sets, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 30) : 1;
}

// Séance facultative : proposée, mais ni comptée comme prévue ni relancée si elle n'est pas faite.
// Elle peut l'être tous ses jours, ou seulement certains (optionalDays).
// Sans optionalDays (anciennes séances), « optional » vaut pour tous les jours.
function optionalDaysOf(session) {
  if (!session?.optional) return [];
  const days = session.days || [];
  if (!Array.isArray(session.optionalDays)) return [...days];
  return days.filter(d => session.optionalDays.includes(d));
}
const isOptionalOn = (session, day) => optionalDaysOf(session).includes(day);
// Facultative tous ses jours (ou sans jour fixe et marquée facultative)
function isOptional(session) {
  if (!session?.optional) return false;
  const days = session.days || [];
  return !days.length || optionalDaysOf(session).length === days.length;
}
// Facultative certains jours seulement
const isPartlyOptional = session => !isOptional(session) && optionalDaysOf(session).length > 0;
// Facultative le jour où elle a été (ou sera) faite ; hors de ses jours, on suit le réglage global
function isOptionalForDate(session, key) {
  const d = (new Date(dateKeyToTime(key)).getDay() + 6) % 7;
  return (session.days || []).includes(d) ? isOptionalOn(session, d) : isOptional(session);
}
const optTag = `<span class="opt-tag">Facultative</span>`;

function sportOf(session) {
  return state.sports.find(s => s.id === session.sportId);
}

function sessionsOf(sportId) {
  return state.sessions.filter(s => s.sportId === sportId);
}

const userCol = name => collection(db, "users", state.user.uid, name);
const userDoc = (name, id) => doc(db, "users", state.user.uid, name, id);

// Les écritures Firestore se résolvent à la synchronisation serveur : on ne les attend pas
// pour garder une interface réactive hors ligne, mais on signale les erreurs.
function persist(promise, okMsg) {
  if (okMsg) toast(okMsg);
  return promise.catch(err => {
    console.error(err);
    toast(errorMessage(err), true);
  });
}

function errorMessage(err) {
  const code = err?.code || "";
  if (code.includes("permission-denied")) return "Accès refusé. Vérifie les règles Firestore du projet.";
  if (code.includes("resource-exhausted")) return "Quota Firebase atteint. Réessaie plus tard.";
  if (code.includes("invalid-argument")) return "Donnée refusée par Firebase (image trop lourde ?).";
  return "L’enregistrement a échoué. Réessaie.";
}

let toastTimer;
function toast(msg, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.toggle("is-error", isError);
  el.classList.add("is-visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("is-visible"), isError ? 4200 : 2000);
}

/* =========================================================
   Progression du jour (stockée sur l'appareil)
   ========================================================= */

const progressKey = sid => `mc:progress:${sid}:${localDateKey()}`;

function getProgress(sid) {
  try { return JSON.parse(localStorage.getItem(progressKey(sid))) || {}; }
  catch { return {}; }
}

function setProgress(sid, data) {
  try {
    localStorage.setItem(progressKey(sid), JSON.stringify(data));
    // Ménage : on ne garde que les progressions du jour
    const today = localDateKey();
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.startsWith("mc:progress:") && !k.endsWith(today)) localStorage.removeItem(k);
    }
  } catch { /* stockage indisponible */ }
}

/* =========================================================
   Calcul des intensités (% d'une charge max, d'une VMA…)
   ========================================================= */

function computeTarget(ex, sport) {
  const pct = toNum(ex.pct);
  if (!pct || !ex.refId) return null;
  const ref = (sport?.refs || []).find(r => r.id === ex.refId);
  if (!ref) return null;
  const base = toNum(ref.value);
  if (!base) return { pct, ref, main: null, extra: "" };

  const v = base * pct / 100;
  const unit = (ref.unit || "").trim();
  const u = unit.toLowerCase();
  let main;
  let extra = "";

  if (u === "kg" || u === "lb" || u === "lbs") {
    main = `${fmtNum(Math.round(v * 2) / 2)} ${unit}`; // arrondi au demi-kilo
  } else if (u === "km/h") {
    main = `${fmtNum(v)} km/h`;
    extra = fmtPace(v);
    const d = exDistanceKm(ex);
    const t = exDurationSec(ex);
    if (d) extra += `, soit ${fmtDistance(d)} en ${fmtRunTime(d / v * 3600)}`;
    else if (t) extra += `, soit environ ${fmtDistance(v * t / 3600)}`;
  } else {
    main = `${fmtNum(v)}${unit ? " " + unit : ""}`;
  }
  return { pct, ref, main, extra };
}

/* =========================================================
   Images (compressées puis stockées dans Firestore)
   ========================================================= */

function compressImage(file) {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith("image/")) return reject(new Error("not-image"));
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(img.width, img.height));
      const w = Math.round(img.width * scale);
      const h = Math.round(img.height * scale);
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      let quality = IMAGE_QUALITY;
      let data = canvas.toDataURL("image/jpeg", quality);
      while (data.length > 700000 && quality > 0.3) {
        quality -= 0.12;
        data = canvas.toDataURL("image/jpeg", quality);
      }
      resolve(data);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("load")); };
    img.src = url;
  });
}

async function loadImage(id) {
  if (!id) return null;
  if (imageCache.has(id)) return imageCache.get(id);
  const p = getDoc(userDoc("images", id))
    .then(snap => (snap.exists() ? snap.data().data : null))
    .catch(() => null);
  imageCache.set(id, p);
  const data = await p;
  if (!data) imageCache.delete(id);
  return data;
}

function hydrateImages(root) {
  $$("img[data-image-id]", root).forEach(async img => {
    const data = await loadImage(img.dataset.imageId);
    if (data) {
      img.src = data;
      img.closest(".is-loading")?.classList.remove("is-loading");
    } else {
      img.closest(".ex-thumb")?.classList.add("is-missing");
    }
  });
}

/* =========================================================
   Boîte de confirmation
   (remplace confirm(), bloqué ou ignoré dans certaines applis installées et navigateurs intégrés)
   ========================================================= */

function confirmDialog(message, { confirmLabel = "Confirmer", danger = false } = {}) {
  return new Promise(resolve => {
    const wrap = document.createElement("div");
    wrap.className = "dialog-backdrop";
    wrap.innerHTML = `
      <div class="dialog" role="alertdialog" aria-modal="true" aria-describedby="dialog-msg">
        <p id="dialog-msg" class="dialog-msg">${esc(message)}</p>
        <div class="dialog-actions">
          <button type="button" class="btn btn-ghost" data-no>Annuler</button>
          <button type="button" class="btn ${danger ? "btn-danger" : "btn-primary"}" data-yes>${esc(confirmLabel)}</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    requestAnimationFrame(() => wrap.classList.add("is-open"));
    const done = value => {
      document.removeEventListener("keydown", onKey, true);
      wrap.classList.remove("is-open");
      setTimeout(() => wrap.remove(), 180);
      resolve(value);
    };
    const onKey = e => {
      if (e.key === "Escape") { e.stopImmediatePropagation(); done(false); }
    };
    document.addEventListener("keydown", onKey, true);
    wrap.addEventListener("click", e => { if (e.target === wrap) done(false); });
    $("[data-no]", wrap).addEventListener("click", () => done(false));
    $("[data-yes]", wrap).addEventListener("click", () => done(true));
    $("[data-yes]", wrap).focus();
  });
}

// Dialogue à plusieurs choix : résout la valeur du bouton choisi, ou null si on annule
function choiceDialog(message, choices, { detail = "" } = {}) {
  return new Promise(resolve => {
    const wrap = document.createElement("div");
    wrap.className = "dialog-backdrop";
    wrap.innerHTML = `
      <div class="dialog" role="alertdialog" aria-modal="true" aria-describedby="dialog-msg">
        <p id="dialog-msg" class="dialog-msg">${esc(message)}</p>
        ${detail ? `<div class="dialog-detail">${detail}</div>` : ""}
        <div class="dialog-actions dialog-actions--stack">
          ${choices.map((c, i) => `<button type="button" class="btn ${c.kind === "primary" ? "btn-primary" : c.kind === "danger" ? "btn-danger" : "btn-ghost"}" data-choice="${i}">${esc(c.label)}</button>`).join("")}
          <button type="button" class="link-btn" data-no>Annuler</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    requestAnimationFrame(() => wrap.classList.add("is-open"));
    const done = value => {
      document.removeEventListener("keydown", onKey, true);
      wrap.classList.remove("is-open");
      setTimeout(() => wrap.remove(), 180);
      resolve(value);
    };
    const onKey = e => {
      if (e.key === "Escape") { e.stopImmediatePropagation(); done(null); }
    };
    document.addEventListener("keydown", onKey, true);
    wrap.addEventListener("click", e => { if (e.target === wrap) done(null); });
    $("[data-no]", wrap).addEventListener("click", () => done(null));
    $$("[data-choice]", wrap).forEach(b => b.addEventListener("click", () => done(choices[+b.dataset.choice].value)));
    $("[data-choice]", wrap)?.focus();
  });
}

/* =========================================================
   Panneaux (bottom sheets) avec gestion du bouton retour
   ========================================================= */

const sheetStack = [];

function openSheet({ title, body, footer = "", onMount, isDirty, wide = false }) {
  const backdrop = document.createElement("div");
  backdrop.className = "sheet-backdrop";
  backdrop.innerHTML = `
    <div class="sheet ${wide ? "sheet--wide" : ""}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="sheet-grip"></div>
      <header class="sheet-head">
        <h2>${esc(title)}</h2>
        <button type="button" class="icon-btn" data-close aria-label="Fermer"><i class="fa-solid fa-xmark"></i></button>
      </header>
      <div class="sheet-body">${body}</div>
      ${footer ? `<footer class="sheet-foot">${footer}</footer>` : ""}
    </div>`;
  $("#sheet-root").appendChild(backdrop);
  document.body.classList.add("no-scroll");

  const entry = { backdrop, isDirty, force: false, after: null };
  sheetStack.push(entry);
  history.pushState({ mcSheet: sheetStack.length }, "");

  const requestClose = () => history.back();
  backdrop.addEventListener("click", e => { if (e.target === backdrop) requestClose(); });
  $("[data-close]", backdrop).addEventListener("click", requestClose);

  requestAnimationFrame(() => backdrop.classList.add("is-open"));
  const sheetEl = $(".sheet", backdrop);
  entry.close = (after) => { entry.force = true; entry.after = after || null; history.back(); };
  onMount?.(sheetEl, entry);
  return entry;
}

function destroySheet(entry) {
  const i = sheetStack.indexOf(entry);
  if (i >= 0) sheetStack.splice(i, 1);
  entry.backdrop.classList.remove("is-open");
  setTimeout(() => entry.backdrop.remove(), 220);
  if (!sheetStack.length) document.body.classList.remove("no-scroll");
  if (entry.after) setTimeout(entry.after, 0);
}

window.addEventListener("popstate", () => {
  const top = sheetStack[sheetStack.length - 1];
  if (!top) return;
  if (!top.force && top.isDirty && top.isDirty()) {
    // On remet l'entrée d'historique du panneau, puis on demande confirmation
    history.pushState({ mcSheet: sheetStack.length }, "");
    confirmDialog("Fermer sans enregistrer les modifications ?", { confirmLabel: "Fermer", danger: true })
      .then(ok => { if (ok) top.close(); });
    return;
  }
  destroySheet(top);
});

document.addEventListener("keydown", e => {
  if (e.key === "Escape" && sheetStack.length && !document.querySelector(".dialog-backdrop")) history.back();
});

/* =========================================================
   En-tête et bouton flottant
   ========================================================= */

function setHeader({ title, kicker = "", back = null, actions = [] }) {
  $("#topbar-title").textContent = title;
  $("#topbar-kicker").textContent = kicker;
  $("#topbar-kicker").classList.toggle("hidden", !kicker);
  const backBtn = $("#btn-back");
  backBtn.classList.toggle("hidden", !back);
  $("#btn-home").classList.toggle("hidden", !!back);
  backBtn.onclick = back ? () => goBack(back) : null;
  document.title = title === "Mes cadences" ? "Mes cadences" : `${title} · Mes cadences`;

  const wrap = $("#topbar-actions");
  wrap.innerHTML = actions.map((a, i) =>
    `<button type="button" class="icon-btn" data-action-idx="${i}" aria-label="${esc(a.label)}" title="${esc(a.label)}"><i class="fa-solid ${a.icon}"></i></button>`
  ).join("");
  $$("[data-action-idx]", wrap).forEach(btn => {
    btn.addEventListener("click", () => actions[+btn.dataset.actionIdx].onClick());
  });
}

function setFab(config) {
  const fab = $("#fab");
  if (!config) { fab.classList.add("hidden"); fab.onclick = null; return; }
  fab.classList.toggle("fab--round", !!config.iconOnly);
  fab.setAttribute("aria-label", config.label);
  fab.title = config.label;
  fab.innerHTML = config.iconOnly
    ? `<i class="fa-solid ${config.icon || "fa-plus"}" aria-hidden="true"></i>`
    : `<i class="fa-solid ${config.icon || "fa-plus"}" aria-hidden="true"></i><span>${esc(config.label)}</span>`;
  fab.classList.remove("hidden");
  fab.onclick = config.onClick;
}

/* =========================================================
   Routage (#/, #/sport/:id, #/sport/:id/session/:sid)
   ========================================================= */

function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  return {
    page: ["history", "body"].includes(parts[0]) ? parts[0] : null,
    sportId: parts[0] === "sport" ? parts[1] : null,
    sessionId: parts[2] === "session" ? parts[3] : null,
    progress: parts[0] === "sport" && parts[2] === "progress"
  };
}

function setActiveTab(page) {
  $$(".tabbar a").forEach(a => {
    const active = a.dataset.tab === page;
    a.classList.toggle("is-active", active);
    if (active) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
}

function scheduleRender() {
  const active = document.activeElement;
  if (active && $("#view").contains(active) && active.matches("input, textarea, select")) {
    pendingRender = true;
    return;
  }
  render();
}

$("#view").addEventListener("focusout", () => {
  if (!pendingRender) return;
  setTimeout(() => {
    const active = document.activeElement;
    if (active && $("#view").contains(active) && active.matches("input, textarea, select")) return;
    pendingRender = false;
    render();
  }, 0);
});

// Historique interne : le bouton retour de l'en-tête revient en arrière dans l'historique
// du navigateur au lieu d'empiler les pages (le retour Android reste cohérent).
const currentHash = () => (location.hash && location.hash !== "#" ? location.hash : "#/");
const navHistory = [currentHash()];
let replacingHash = false;

function replaceHash(h) {
  replacingHash = true;
  navHistory[navHistory.length - 1] = h;
  location.replace(h);
}

function goBack(target) {
  if (navHistory.length > 1 && navHistory[navHistory.length - 2] === target) history.back();
  else location.hash = target;
}

window.addEventListener("hashchange", () => {
  const h = currentHash();
  if (replacingHash) {
    replacingHash = false;
  } else if (navHistory.length > 1 && navHistory[navHistory.length - 2] === h) {
    navHistory.pop();
  } else if (navHistory[navHistory.length - 1] !== h) {
    navHistory.push(h);
  }
  render();
});

// Identifiants tout juste créés : on attend leur arrivée dans le cache avant de conclure qu'ils n'existent pas.
const awaiting = new Set();

function render() {
  if (!state.user) return;
  pendingRender = false;
  const { page, sportId, sessionId, progress } = parseRoute();
  const routeKey = `${page}/${sportId}/${sessionId}/${progress}`;
  const routeChanged = routeKey !== lastRouteKey;
  lastRouteKey = routeKey;

  if (!state.ready.sports || !state.ready.sessions) {
    renderLoading();
    return;
  }

  setActiveTab(page || "home");

  if (page === "body") {
    renderBody();
  } else if (page === "history") {
    renderHistory();
  } else if (sportId) {
    const sport = state.sports.find(s => s.id === sportId);
    if (!sport) {
      if (awaiting.has(sportId)) { renderLoading(); return; }
      replaceHash("#/");
      return;
    }
    awaiting.delete(sportId);
    if (sessionId) {
      const session = state.sessions.find(s => s.id === sessionId && s.sportId === sportId);
      if (!session) {
        if (awaiting.has(sessionId)) { renderLoading(); return; }
        replaceHash(`#/sport/${sportId}`);
        return;
      }
      awaiting.delete(sessionId);
      renderSession(sport, session);
    } else if (progress) {
      renderProgress(sport);
    } else {
      renderSport(sport);
    }
  } else {
    renderHome();
  }

  if (routeChanged) {
    window.scrollTo(0, 0);
    $("#view").focus({ preventScroll: true });
  }
}

function renderLoading() {
  setHeader({ title: "Mes cadences" });
  setFab(null);
  $("#view").innerHTML = `<div class="loading"><div class="brand-mark brand-mark--lg"><span></span><span></span><span></span></div></div>`;
}

/* =========================================================
   Vue : accueil (aujourd'hui + liste des sports)
   ========================================================= */

function weekSummary() {
  const planned = state.sessions.filter(sportOf).reduce((n, s) => n + (s.days || []).length - optionalDaysOf(s).length, 0);
  const start = weekStart(Date.now());
  const done = state.logs.filter(l => weekStart(dateKeyToTime(l.date)) === start).length;
  if (!planned && !done) return "";
  return `<a class="week-summary" href="#/history">Cette semaine : <strong>${done}</strong> séance${done > 1 ? "s" : ""} effectuée${done > 1 ? "s" : ""}${planned ? ` sur ${planned} prévue${planned > 1 ? "s" : ""}` : ""}</a>`;
}

function renderHome() {
  setHeader({ title: "Mes cadences" });
  const t = todayIdx();
  const view = $("#view");

  if (!state.sports.length) {
    setFab(null);
    view.innerHTML = `
      <section class="onboarding">
        <h2 class="display">Choisis ton premier sport</h2>
        <p class="lead">Pars d’un programme d’exemple que tu adapteras, ou crée le tien de zéro.</p>
        <div class="template-list">
          ${TEMPLATES.map(tp => `
            <button type="button" class="template-card" data-template="${tp.key}" style="--sport:${tp.color}">
              <span class="sport-badge"><i class="fa-solid ${tp.icon}"></i></span>
              <span class="template-text">
                <strong>${esc(tp.name)}</strong>
                <span>${esc(tp.summary)}</span>
              </span>
              <i class="fa-solid fa-chevron-right chevron"></i>
            </button>`).join("")}
        </div>
        <button type="button" class="btn btn-ghost btn-block" data-new-sport>
          <i class="fa-solid fa-plus"></i> Créer un sport vide
        </button>
      </section>`;
    $$("[data-template]", view).forEach(b => b.addEventListener("click", () => createFromTemplate(b.dataset.template)));
    $("[data-new-sport]", view).addEventListener("click", () => openSportEditor());
    return;
  }

  setFab({ label: "Nouveau sport", onClick: () => openSportEditor() });

  const todays = state.sessions
    .filter(s => (s.days || []).includes(t) && sportOf(s))
    .sort((a, b) => (isOptionalOn(a, t) - isOptionalOn(b, t)) || (sportOf(a).order || 0) - (sportOf(b).order || 0));
  const hasMandatory = todays.some(s => !isOptionalOn(s, t));

  let nextHtml = "";
  if (!todays.length) {
    for (let i = 1; i <= 7; i++) {
      const d = (t + i) % 7;
      const list = state.sessions.filter(s => (s.days || []).includes(d) && sportOf(s));
      if (list.length) {
        const when = i === 1 ? "Demain" : DAYS[d];
        nextHtml = `<p class="next-up">Prochaine séance : <strong>${when}</strong>, ${list.map(s => esc(s.name) + (isOptionalOn(s, d) ? " (facultative)" : "")).join(" et ")}</p>`;
        break;
      }
    }
  }

  const dateLabel = new Date().toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });

  view.innerHTML = `
    <section class="today">
      <p class="today-date">${esc(dateLabel.charAt(0).toUpperCase() + dateLabel.slice(1))}</p>
      <h2 class="display">${hasMandatory ? "Au programme aujourd’hui" : todays.length ? `Séance${todays.length > 1 ? "s" : ""} facultative${todays.length > 1 ? "s" : ""} aujourd’hui` : "Pas de séance prévue aujourd’hui"}</h2>
      ${weekSummary()}
      ${todays.length ? `
        <div class="today-list">
          ${todays.map(s => {
            const sp = sportOf(s);
            const prog = getProgress(s.id);
            const total = (s.exercises || []).reduce((n, ex) => n + setsCount(ex), 0);
            const done = (s.exercises || []).reduce((n, ex) => n + Math.min(prog[ex.id] || 0, setsCount(ex)), 0);
            const isDone = logsToday(s.id).length > 0;
            return `
              <a class="today-card ${isDone ? "is-done" : ""} ${isOptionalOn(s, t) ? "is-optional" : ""}" href="#/sport/${sp.id}/session/${s.id}" style="--sport:${sp.color}">
                <span class="sport-badge"><i class="fa-solid ${sp.icon}"></i></span>
                <span class="today-card-text">
                  <strong>${esc(s.name)}</strong>
                  <span>${esc(sp.name)}, ${(s.exercises || []).length} exercice${(s.exercises || []).length > 1 ? "s" : ""}</span>
                  ${isOptionalOn(s, t) ? optTag : ""}
                </span>
                ${isDone ? `<span class="done-tag"><i class="fa-solid fa-check"></i> Faite</span>` : ""}
                ${total && !isDone ? `<span class="mini-progress" aria-label="${done} séries sur ${total}"><span style="width:${Math.round(done / total * 100)}%"></span></span>` : ""}
              </a>`;
          }).join("")}
        </div>` : nextHtml}
    </section>

    <section class="block">
      <h3 class="block-title">Mes sports</h3>
      <div class="sport-grid">
        ${state.sports.map(sp => {
          const list = sessionsOf(sp.id);
          const busy = new Set(list.flatMap(s => (s.days || []).filter(d => !isOptionalOn(s, d))));
          const optBusy = new Set(list.flatMap(optionalDaysOf));
          return `
            <a class="sport-card" href="#/sport/${sp.id}" style="--sport:${sp.color}">
              <span class="sport-badge"><i class="fa-solid ${sp.icon}"></i></span>
              <span class="sport-card-text">
                <strong>${esc(sp.name)}</strong>
                <span>${list.length} séance${list.length > 1 ? "s" : ""}</span>
              </span>
              <span class="week-dots" aria-label="Jours d’entraînement : ${esc([...busy].sort().map(d => DAYS[d]).join(", ") || "aucun")}${optBusy.size ? `, facultatif : ${esc([...optBusy].filter(d => !busy.has(d)).sort().map(d => DAYS[d]).join(", ") || "aucun autre jour")}` : ""}">
                ${DAYS_SHORT.map((d, i) => `<span class="${busy.has(i) ? "on" : optBusy.has(i) ? "opt" : ""} ${i === t ? "today" : ""}">${d}</span>`).join("")}
              </span>
            </a>`;
        }).join("")}
      </div>
    </section>`;
}

/* =========================================================
   Vue : un sport (semaine + repères)
   ========================================================= */

function renderSport(sport) {
  setHeader({
    title: sport.name,
    back: "#/",
    actions: [
      { icon: "fa-chart-line", label: "Évolution des max", onClick: () => { location.hash = `#/sport/${sport.id}/progress`; } },
      { icon: "fa-pen", label: "Modifier le sport", onClick: () => openSportEditor(sport) }
    ]
  });
  setFab({ label: "Nouvelle séance", iconOnly: true, onClick: () => openSessionEditor(sport) });

  const t = todayIdx();
  const list = sessionsOf(sport.id).sort((a, b) => (a.order || 0) - (b.order || 0));
  const byDay = DAYS.map((_, d) => list.filter(s => (s.days || []).includes(d)));
  const floating = list.filter(s => !(s.days || []).length);
  const refs = sport.refs || [];

  // day : jour de la ligne (null pour « Sans jour fixe »)
  const sessionCard = (s, day = null) => {
    const n = (s.exercises || []).length;
    const opt = day === null ? isOptional(s) : isOptionalOn(s, day);
    return `
      <a class="session-card" href="#/sport/${sport.id}/session/${s.id}">
        <span class="session-card-text">
          <strong>${esc(s.name)}</strong>
          <span>${n ? `${n} exercice${n > 1 ? "s" : ""}` : "Aucun exercice"}</span>
          ${opt ? optTag : ""}
        </span>
        <i class="fa-solid fa-chevron-right chevron"></i>
      </a>`;
  };

  $("#view").innerHTML = `
    <div class="sport-page" style="--sport:${sport.color}">
      <nav class="cadence" aria-label="Semaine">
        ${DAYS.map((d, i) => {
          const count = byDay[i].length;
          const mandatory = byDay[i].filter(s => !isOptionalOn(s, i)).length;
          return `
            <a class="cadence-day ${mandatory ? "on" : count ? "opt" : ""} ${i === t ? "today" : ""}" href="#day-${i}" data-day="${i}" aria-label="${d} : ${count ? byDay[i].map(s => esc(s.name) + (isOptionalOn(s, i) ? " (facultative)" : "")).join(", ") : "repos"}">
              <span class="cadence-bar"><span style="height:${count ? Math.min(100, 55 + count * 22) : 14}%"></span></span>
              <span class="cadence-letter">${DAYS_ABBR[i]}</span>
            </a>`;
        }).join("")}
      </nav>

      <section class="refs-card">
        <div class="refs-head">
          <h3 class="block-title">Mes repères</h3>
          <div class="refs-actions">
            ${refs.length ? `<a class="btn btn-small btn-ghost" href="#/sport/${sport.id}/progress"><i class="fa-solid fa-chart-line"></i> Évolution</a>` : ""}
            <button type="button" class="btn btn-small btn-ghost" data-edit-refs><i class="fa-solid fa-pen"></i> ${refs.length ? "Modifier" : "Ajouter"}</button>
          </div>
        </div>
        ${refs.length ? `
          <div class="refs-list">
            ${refs.map(r => `
              <div class="ref-chip">
                <span>${esc(r.label)}</span>
                <strong>${toNum(r.value) ? fmtNum(toNum(r.value), 2) : "?"} ${esc(r.unit || "")}</strong>
              </div>`).join("")}
          </div>` : `<p class="muted">Renseigne ta charge max ou ta VMA : les pourcentages de tes séances seront convertis en kilos ou en allure.</p>`}
      </section>

      <section class="week">
        ${DAYS.map((d, i) => `
          <div class="day-row ${byDay[i].length ? "" : "is-rest"} ${i === t ? "is-today" : ""}" id="day-${i}">
            <div class="day-label">
              <span>${d}</span>
              ${i === t ? `<span class="today-tag">Aujourd’hui</span>` : ""}
            </div>
            <div class="day-sessions">
              ${byDay[i].length ? byDay[i].map(s => sessionCard(s, i)).join("") : `<span class="rest-label">Repos</span>`}
            </div>
          </div>`).join("")}
        ${floating.length ? `
          <div class="day-row" id="day-none">
            <div class="day-label"><span>Sans jour fixe</span></div>
            <div class="day-sessions">${floating.map(s => sessionCard(s)).join("")}</div>
          </div>` : ""}
      </section>

      ${!list.length ? `<p class="empty-hint">Ajoute ta première séance avec le bouton +.</p>` : ""}

      <button type="button" class="btn btn-danger-ghost btn-block sport-delete" data-delete-sport>
        <i class="fa-solid fa-trash"></i> Supprimer ce sport
      </button>
    </div>`;

  $("[data-edit-refs]").addEventListener("click", () => openRefsEditor(sport));
  $("[data-delete-sport]").addEventListener("click", async () => {
    if (await confirmSportDeletion(sport)) leaveSportThenDelete(sport);
  });
  $$(".cadence-day").forEach(a => a.addEventListener("click", e => {
    e.preventDefault();
    const target = document.getElementById(`day-${a.dataset.day}`);
    target?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" });
    target?.classList.add("flash");
    setTimeout(() => target?.classList.remove("flash"), 900);
  }));
}

/* =========================================================
   Vue : une séance
   ========================================================= */

function renderSession(sport, session) {
  setHeader({
    title: session.name,
    kicker: sport.name,
    back: `#/sport/${sport.id}`,
    actions: [{ icon: "fa-pen", label: "Modifier la séance", onClick: () => openSessionEditor(sport, session) }]
  });
  setFab(null);

  const exercises = session.exercises || [];
  const prog = getProgress(session.id);
  const total = exercises.reduce((n, ex) => n + setsCount(ex), 0);
  const done = exercises.reduce((n, ex) => n + Math.min(prog[ex.id] || 0, setsCount(ex)), 0);

  $("#view").innerHTML = `
    <div class="session-page" style="--sport:${sport.color}">
      <section class="session-meta">
        <p class="session-days"><i class="fa-regular fa-calendar"></i> ${esc(daysLabel(session.days, isPartlyOptional(session) ? optionalDaysOf(session) : []))}${isOptional(session) ? optTag : ""}</p>
        ${isOptional(session) ? `<p class="hint">Séance proposée en plus : si tu la fais, elle compte dans tes statistiques ; sinon, rien n’est perdu.</p>` : ""}
        ${isPartlyOptional(session) ? `<p class="hint">Facultative le ${esc(optionalDaysOf(session).map(d => DAYS[d].toLowerCase()).join(", ").replace(/, ([^,]*)$/, " et $1"))} : ces jours-là, si tu la fais, elle compte dans tes statistiques ; sinon, rien n’est perdu.</p>` : ""}
        ${session.notes ? `<p class="session-notes">${esc(session.notes)}</p>` : ""}
        ${total ? `
          <div class="progress" data-progress>
            <div class="progress-bar"><span style="width:${Math.round(done / total * 100)}%"></span></div>
            <span class="progress-text">${done} / ${total} séries</span>
          </div>` : ""}
      </section>

      ${exercises.length ? `<div class="ex-list">${exercises.map((ex, i) => exerciseCard(ex, i, sport, prog)).join("")}</div>` : `
        <div class="empty-state">
          <p>Cette séance n’a pas encore d’exercice.</p>
          <button type="button" class="btn btn-primary" data-edit-session><i class="fa-solid fa-plus"></i> Ajouter des exercices</button>
        </div>`}

      ${exercises.length ? (() => {
        const todayLogs = logsToday(session.id);
        return `
          <div class="complete-zone">
            ${todayLogs.length ? `
              <a class="done-banner" href="#/history">
                <i class="fa-solid fa-circle-check"></i>
                <span><strong>Séance effectuée aujourd’hui</strong><span>Voir l’historique</span></span>
              </a>` : ""}
            <button type="button" class="btn ${todayLogs.length ? "btn-ghost" : "btn-primary btn-complete"} btn-block" data-complete>
              <i class="fa-solid fa-flag-checkered"></i> ${todayLogs.length ? "Enregistrer une autre séance" : "Séance effectuée"}
            </button>
            ${done > 0 ? `<button type="button" class="btn btn-ghost btn-block" data-reset><i class="fa-solid fa-rotate-left"></i> Remettre la séance à zéro</button>` : ""}
          </div>`;
      })() : ""}
    </div>`;

  const view = $("#view");
  hydrateImages(view);
  $("[data-edit-session]", view)?.addEventListener("click", () => openSessionEditor(sport, session));
  $("[data-complete]", view)?.addEventListener("click", () => openCompleteSession(sport, session));
  $("[data-reset]", view)?.addEventListener("click", async () => {
    if (!await confirmDialog("Effacer les séries validées aujourd’hui pour cette séance ?", { confirmLabel: "Remettre à zéro" })) return;
    setProgress(session.id, {});
    render();
  });

  $$(".ex", view).forEach(card => {
    const exId = card.dataset.ex;
    const ex = exercises.find(e => e.id === exId);
    if (!ex) return;

    $$(".set-dot", card).forEach(dot => dot.addEventListener("click", () => onSetTap(session, ex, +dot.dataset.set, card)));

    $(".rest-btn", card)?.addEventListener("click", () => openRestTimer(parseDuration(ex.rest), ex.name));

    $(".ex-thumb", card)?.addEventListener("click", async () => {
      const data = await loadImage(ex.imageId);
      if (data) openLightbox(data, ex.name);
    });

    const loadInput = $("[data-load]", card);
    loadInput?.addEventListener("change", () => saveLoad(session, ex.id, loadInput.value.trim()));
    loadInput?.addEventListener("keydown", e => { if (e.key === "Enter") loadInput.blur(); });
  });
}

function exerciseCard(ex, index, sport, prog) {
  const sets = setsCount(ex);
  const done = Math.min(prog[ex.id] || 0, sets);
  const target = computeTarget(ex, sport);
  const restSec = parseDuration(ex.rest);
  const mode = exMode(ex);
  const isOther = mode === "other";
  const pct = isOther ? NaN : toNum(ex.pct);

  let intensity = "";
  if (target && !isOther) {
    intensity = `
      <p class="ex-target">
        <span class="pct">${fmtNum(target.pct)} %</span>
        <span>de ${esc(target.ref.label)}</span>
        ${target.main ? `<strong>${esc(target.main)}</strong>` : `<em>repère à renseigner</em>`}
      </p>
      ${target.extra ? `<p class="ex-extra">${esc(target.extra)}</p>` : ""}`;
  } else if (pct) {
    intensity = `<p class="ex-target"><span class="pct">${fmtNum(pct)} %</span></p>`;
  }

  return `
    <article class="ex ${done >= sets ? "is-complete" : ""}" data-ex="${ex.id}">
      <div class="ex-head">
        <span class="ex-index" aria-hidden="true">${index + 1}</span>
        <div class="ex-main">
          <h3>${esc(ex.name || "Exercice")}</h3>
          <p class="ex-volume">${esc(volumeLabel(ex))}</p>
          ${intensity}
        </div>
        ${ex.imageId ? `
          <button type="button" class="ex-thumb is-loading" aria-label="Agrandir l’image de ${esc(ex.name)}">
            <img data-image-id="${esc(ex.imageId)}" alt="">
          </button>` : ""}
      </div>

      ${isOther ? "" : `
      <label class="ex-load">
        <span>${mode === "reps" ? "Ma charge" : "Mon temps"}</span>
        <input type="text" data-load value="${esc(ex.load || "")}" placeholder="${mode === "reps" ? "ex. 82,5 kg" : "ex. 24′30″ ou 4′50″/km"}" enterkeyhint="done" autocomplete="off">
      </label>`}

      <div class="ex-sets">
        <div class="set-dots" role="group" aria-label="Séries réalisées">
          ${Array.from({ length: sets }, (_, i) => `
            <button type="button" class="set-dot ${i < done ? "done" : ""}" data-set="${i}" aria-pressed="${i < done}" aria-label="Série ${i + 1}">${i + 1}</button>`).join("")}
        </div>
        ${restSec ? `<button type="button" class="rest-btn"><i class="fa-solid fa-hourglass-half"></i> ${fmtDuration(restSec)}</button>` : ""}
      </div>

      ${ex.notes ? `<p class="ex-notes">${esc(ex.notes)}</p>` : ""}
    </article>`;
}

function onSetTap(session, ex, index, card) {
  const prog = getProgress(session.id);
  const sets = setsCount(ex);
  const current = Math.min(prog[ex.id] || 0, sets);
  const next = index < current ? index : index + 1;
  prog[ex.id] = next;
  setProgress(session.id, prog);

  $$(".set-dot", card).forEach((dot, i) => {
    dot.classList.toggle("done", i < next);
    dot.setAttribute("aria-pressed", String(i < next));
  });
  card.classList.toggle("is-complete", next >= sets);
  updateSessionProgress(session);

  if (next > current) {
    try { navigator.vibrate?.(30); } catch { /* ignore */ }
    const restSec = parseDuration(ex.rest);
    if (restSec && next < sets) {
      openRestTimer(restSec, `Avant la série ${next + 1} sur ${sets}`);
    } else if (next >= sets) {
      const all = (session.exercises || []).every(e => Math.min(prog[e.id] || 0, setsCount(e)) >= setsCount(e));
      if (all) {
        toast("Toutes les séries sont faites !");
        setTimeout(() => $("[data-complete]")?.scrollIntoView({ behavior: "smooth", block: "center" }), 400);
      }
      else if (restSec) openRestTimer(restSec, "Avant l’exercice suivant");
    }
  }
}

function updateSessionProgress(session) {
  const box = $("[data-progress]");
  if (!box) return;
  const prog = getProgress(session.id);
  const exercises = session.exercises || [];
  const total = exercises.reduce((n, ex) => n + setsCount(ex), 0);
  const done = exercises.reduce((n, ex) => n + Math.min(prog[ex.id] || 0, setsCount(ex)), 0);
  $(".progress-bar span", box).style.width = `${Math.round(done / total * 100)}%`;
  $(".progress-text", box).textContent = `${done} / ${total} séries`;
  const resetBtn = $("[data-reset]");
  if (!resetBtn && done > 0) scheduleRender();
}

function saveLoad(session, exId, value) {
  const exercises = (session.exercises || []).map(e => (e.id === exId ? { ...e, load: value } : e));
  persist(updateDoc(userDoc("sessions", session.id), { exercises, updatedAt: serverTimestamp() }), "Charge enregistrée");
}

function openLightbox(src, title) {
  openSheet({
    title: title || "Image",
    wide: true,
    body: `<img class="lightbox-img" src="${src}" alt="${esc(title)}">`
  });
}

/* =========================================================
   Création depuis un programme d'exemple
   ========================================================= */

function createFromTemplate(key) {
  const tp = TEMPLATES.find(t => t.key === key);
  if (!tp) return;
  const batch = writeBatch(db);
  const sportRef = doc(userCol("sports"));
  const refIds = {};
  const refs = tp.refs.map(r => {
    const id = newId();
    refIds[r.key] = id;
    return { id, label: r.label, value: r.value, unit: r.unit };
  });
  batch.set(sportRef, {
    name: tp.name, icon: tp.icon, color: tp.color, refs,
    order: Date.now(), createdAt: serverTimestamp()
  });
  tp.sessions.forEach((s, i) => {
    const ref = doc(userCol("sessions"));
    batch.set(ref, {
      sportId: sportRef.id,
      name: s.name,
      days: s.days,
      notes: s.notes || "",
      order: i,
      exercises: s.exercises.map(ex => ({
        id: newId(),
        name: ex.name,
        sets: ex.sets,
        mode: ex.mode || "reps",
        reps: ex.reps || "",
        distance: ex.distance ?? "",
        duration: ex.duration ?? "",
        goal: ex.goal || "",
        pct: ex.pct ?? "",
        refId: ex.ref ? refIds[ex.ref] : "",
        rest: ex.rest ?? "",
        load: "",
        notes: ex.notes || "",
        imageId: null
      })),
      createdAt: serverTimestamp()
    });
  });
  awaiting.add(sportRef.id);
  persist(batch.commit(), `${tp.name} ajouté`);
  location.hash = `#/sport/${sportRef.id}`;
}

/* =========================================================
   Éditeur : sport
   ========================================================= */

function openSportEditor(sport = null) {
  const isNew = !sport;
  const initial = {
    name: sport?.name || "",
    icon: sport?.icon || SPORT_ICONS[0].icon,
    color: sport?.color || SPORT_COLORS[state.sports.length % SPORT_COLORS.length]
  };
  const count = sport ? sessionsOf(sport.id).length : 0;

  const body = `
    <form class="form" data-form novalidate>
      <label class="field">
        <span class="field-label">Nom du sport</span>
        <input type="text" name="name" value="${esc(initial.name)}" placeholder="ex. Musculation, Course à pied" maxlength="40" required autocomplete="off">
      </label>

      <fieldset class="field">
        <legend class="field-label">Icône</legend>
        <div class="icon-grid">
          ${SPORT_ICONS.map(ic => `
            <label class="icon-choice" title="${esc(ic.label)}">
              <input type="radio" name="icon" value="${ic.icon}" ${ic.icon === initial.icon ? "checked" : ""}>
              <span><i class="fa-solid ${ic.icon}"></i><span class="sr-only">${esc(ic.label)}</span></span>
            </label>`).join("")}
        </div>
      </fieldset>

      <fieldset class="field">
        <legend class="field-label">Couleur</legend>
        <div class="color-row">
          ${SPORT_COLORS.map(c => `
            <label class="color-choice" style="--c:${c}">
              <input type="radio" name="color" value="${c}" ${c === initial.color ? "checked" : ""}>
              <span><span class="sr-only">${c}</span></span>
            </label>`).join("")}
        </div>
      </fieldset>

      ${!isNew ? `
        <button type="button" class="btn btn-danger-ghost btn-block" data-delete>
          <i class="fa-solid fa-trash"></i> Supprimer ce sport
        </button>` : ""}
    </form>`;

  const footer = `<button type="button" class="btn btn-primary btn-block" data-save>${isNew ? "Créer le sport" : "Enregistrer"}</button>`;

  let form;
  const read = () => {
    const fd = new FormData(form);
    return { name: String(fd.get("name") || "").trim(), icon: fd.get("icon"), color: fd.get("color") };
  };

  openSheet({
    title: isNew ? "Nouveau sport" : "Modifier le sport",
    body, footer,
    isDirty: () => JSON.stringify(read()) !== JSON.stringify(initial),
    onMount(el, entry) {
      form = $("[data-form]", el);
      if (isNew) setTimeout(() => $("input[name=name]", el).focus(), 250);
      form.addEventListener("submit", e => { e.preventDefault(); $("[data-save]", el).click(); });

      $("[data-save]", el).addEventListener("click", () => {
        const data = read();
        if (!data.name) {
          toast("Donne un nom à ce sport.", true);
          $("input[name=name]", el).focus();
          return;
        }
        if (isNew) {
          const ref = doc(userCol("sports"));
          awaiting.add(ref.id);
          persist(setDoc(ref, { ...data, refs: [], order: Date.now(), createdAt: serverTimestamp() }), "Sport créé");
          entry.close(() => { location.hash = `#/sport/${ref.id}`; });
        } else {
          persist(updateDoc(userDoc("sports", sport.id), { ...data, updatedAt: serverTimestamp() }), "Sport enregistré");
          entry.close();
        }
      });

      $("[data-delete]", el)?.addEventListener("click", async () => {
        if (!await confirmSportDeletion(sport)) return;
        // On ferme le panneau et on quitte la page du sport AVANT de supprimer,
        // pour que l'historique et l'affichage restent cohérents.
        entry.close(() => {
          leaveSportThenDelete(sport);
        });
      });
    }
  });
}

function confirmSportDeletion(sport) {
  const count = sessionsOf(sport.id).length;
  const msg = count
    ? `Supprimer « ${sport.name} » et ses ${count} séance${count > 1 ? "s" : ""} ? Cette action est définitive.`
    : `Supprimer « ${sport.name} » ? Cette action est définitive.`;
  return confirmDialog(msg, { confirmLabel: "Supprimer", danger: true });
}

function leaveSportThenDelete(sport) {
  const { sportId } = parseRoute();
  if (sportId === sport.id) replaceHash("#/");
  setTimeout(() => deleteSport(sport), 0);
}

function deleteSport(sport) {
  const batch = writeBatch(db);
  sessionsOf(sport.id).forEach(s => {
    (s.exercises || []).forEach(ex => { if (ex.imageId) batch.delete(userDoc("images", ex.imageId)); });
    batch.delete(userDoc("sessions", s.id));
  });
  state.maxes.filter(m => m.sportId === sport.id).forEach(m => batch.delete(userDoc("maxes", m.id)));
  batch.delete(userDoc("sports", sport.id));
  persist(batch.commit(), "Sport supprimé");
}

/* =========================================================
   Éditeur : repères (charge max, VMA…)
   ========================================================= */

function refRow(r) {
  return `
    <div class="ref-row" data-ref-id="${esc(r.id)}">
      <input type="text" data-f="label" value="${esc(r.label)}" placeholder="ex. Max squat, VMA" aria-label="Nom du repère" maxlength="40">
      <input type="text" data-f="value" value="${esc(r.value)}" placeholder="120" inputmode="decimal" aria-label="Valeur">
      <input type="text" data-f="unit" value="${esc(r.unit)}" placeholder="kg" list="unit-list" aria-label="Unité" maxlength="10">
      <button type="button" class="icon-btn icon-btn--danger" data-remove aria-label="Supprimer ce repère"><i class="fa-solid fa-xmark"></i></button>
    </div>`;
}

function openRefsEditor(sport) {
  const initial = (sport.refs || []).map(r => ({ id: r.id, label: r.label || "", value: String(r.value ?? ""), unit: r.unit || "" }));
  const used = new Set(sessionsOf(sport.id).flatMap(s => (s.exercises || []).map(e => e.refId)).filter(Boolean));

  const body = `
    <p class="muted">Un repère est une valeur de référence : ta charge maximale sur un mouvement, ta VMA, ta FTP… Dans tes séances, une intensité de 80 % sera calculée à partir de ce repère. Chaque nouvelle valeur est ajoutée à l’évolution de tes max.</p>
    <div class="ref-rows" data-rows>
      <div class="ref-row ref-row--head" aria-hidden="true"><span>Nom</span><span>Valeur</span><span>Unité</span><span></span></div>
      ${initial.map(refRow).join("")}
    </div>
    <datalist id="unit-list">${UNIT_SUGGESTIONS.map(u => `<option value="${u}">`).join("")}</datalist>
    <button type="button" class="btn btn-ghost btn-block" data-add><i class="fa-solid fa-plus"></i> Ajouter un repère</button>`;

  let rowsEl;
  const read = () => $$(".ref-row[data-ref-id]", rowsEl).map(row => ({
    id: row.dataset.refId,
    label: $('[data-f="label"]', row).value.trim(),
    value: $('[data-f="value"]', row).value.trim(),
    unit: $('[data-f="unit"]', row).value.trim()
  }));

  openSheet({
    title: "Mes repères",
    body,
    footer: `<button type="button" class="btn btn-primary btn-block" data-save>Enregistrer</button>`,
    isDirty: () => JSON.stringify(read()) !== JSON.stringify(initial),
    onMount(el, entry) {
      rowsEl = $("[data-rows]", el);
      const bindRemove = row => $("[data-remove]", row).addEventListener("click", async () => {
        if (used.has(row.dataset.refId) && !await confirmDialog("Ce repère est utilisé dans tes séances. Le supprimer quand même ?", { confirmLabel: "Supprimer", danger: true })) return;
        row.remove();
      });
      $$(".ref-row[data-ref-id]", rowsEl).forEach(bindRemove);

      $("[data-add]", el).addEventListener("click", () => {
        rowsEl.insertAdjacentHTML("beforeend", refRow({ id: newId(), label: "", value: "", unit: "" }));
        const row = rowsEl.lastElementChild;
        bindRemove(row);
        $('[data-f="label"]', row).focus();
      });
      if (!initial.length) $("[data-add]", el).click();

      $("[data-save]", el).addEventListener("click", () => {
        const refs = read()
          .filter(r => r.label)
          .map(r => ({ ...r, value: Number.isFinite(toNum(r.value)) ? toNum(r.value) : r.value }));
        const batch = writeBatch(db);
        batch.update(userDoc("sports", sport.id), { refs, updatedAt: serverTimestamp() });
        // Historique : une nouvelle valeur est datée d'aujourd'hui
        const today = localDateKey();
        refs.forEach(r => {
          const before = initial.find(i => i.id === r.id);
          const v = toNum(r.value);
          if (!Number.isFinite(v) || v <= 0) return;
          if (before && toNum(before.value) === v) return;
          batch.set(userDoc("maxes", maxDocId(r.id, today)), {
            sportId: sport.id, refId: r.id, date: today, value: v, updatedAt: serverTimestamp()
          });
        });
        // Repères supprimés : on retire leur historique
        const keptIds = new Set(refs.map(r => r.id));
        state.maxes.filter(m => m.sportId === sport.id && !keptIds.has(m.refId)).forEach(m => batch.delete(userDoc("maxes", m.id)));
        persist(batch.commit(), "Repères enregistrés");
        entry.close();
      });
    }
  });
}

/* =========================================================
   Éditeur : séance et exercices
   ========================================================= */

function exerciseBlock(ex, refs) {
  const mode = exMode(ex);
  const dist = exDistanceKm(ex);
  const dur = exDurationSec(ex);
  const ref = refs.find(r => r.id === ex.refId);
  return `
    <div class="exb" data-ex-id="${esc(ex.id)}">
      <div class="exb-head">
        <input type="text" class="exb-name" data-f="name" value="${esc(ex.name)}" placeholder="Nom de l’exercice" aria-label="Nom de l’exercice" maxlength="60">
        <div class="exb-tools">
          <button type="button" class="icon-btn" data-move="-1" aria-label="Monter"><i class="fa-solid fa-arrow-up"></i></button>
          <button type="button" class="icon-btn" data-move="1" aria-label="Descendre"><i class="fa-solid fa-arrow-down"></i></button>
          <button type="button" class="icon-btn icon-btn--danger" data-remove aria-label="Supprimer l’exercice"><i class="fa-solid fa-trash"></i></button>
        </div>
      </div>

      <div class="mode-switch" role="radiogroup" aria-label="Type d’effort">
        ${EX_MODES.map(m => `
          <label>
            <input type="radio" name="mode-${esc(ex.id)}" value="${m.key}" data-mode ${m.key === mode ? "checked" : ""}>
            <span>${m.label}</span>
          </label>`).join("")}
      </div>

      <div class="exb-grid">
        <label class="field field--compact">
          <span class="field-label">Séries</span>
          <input type="number" data-f="sets" value="${esc(ex.sets)}" min="1" max="30" inputmode="numeric" placeholder="3">
        </label>
        <label class="field field--compact ${mode === "reps" ? "" : "hidden"}" data-mode-field="reps">
          <span class="field-label">Répétitions</span>
          <input type="text" data-f="reps" value="${mode === "reps" ? esc(ex.reps) : ""}" placeholder="10, 8-12">
        </label>
        <label class="field field--compact ${mode === "distance" ? "" : "hidden"}" data-mode-field="distance">
          <span class="field-label">Distance (km)</span>
          <input type="text" data-f="distance" value="${dist ? String(dist).replace(".", ",") : ""}" inputmode="decimal" placeholder="5 ou 0,4">
        </label>
        <label class="field field--compact ${mode === "time" ? "" : "hidden"}" data-mode-field="time">
          <span class="field-label">Durée (min)</span>
          <input type="text" data-f="duration" value="${fmtClockInput(dur)}" inputmode="decimal" placeholder="20 ou 2:30">
        </label>
        <label class="field field--compact ${mode === "other" ? "" : "hidden"}" data-mode-field="other">
          <span class="field-label">Objectif (facultatif)</span>
          <input type="text" data-f="goal" value="${esc(ex.goal || "")}" placeholder="30 s par côté" maxlength="40">
        </label>
        <label class="field field--compact ${mode === "other" ? "hidden" : ""}" data-hide-other>
          <span class="field-label" data-pct-label>${ref ? `% de ${esc(ref.label)}` : "Intensité (%)"}</span>
          <input type="text" data-f="pct" value="${esc(ex.pct)}" inputmode="decimal" placeholder="80">
        </label>
        <label class="field field--compact ${mode === "other" ? "hidden" : ""}" data-hide-other>
          <span class="field-label">Calculée sur</span>
          <select data-f="refId">
            <option value="">Aucun repère</option>
            ${refs.map(r => `<option value="${esc(r.id)}" ${r.id === ex.refId ? "selected" : ""}>${esc(r.label)}${r.unit ? ` (${esc(r.unit)})` : ""}</option>`).join("")}
          </select>
        </label>
        <label class="field field--compact">
          <span class="field-label">Repos</span>
          <input type="text" data-f="rest" value="${ex.rest ? fmtDuration(parseDuration(ex.rest)) : ""}" placeholder="1:30" inputmode="numeric">
        </label>
        <label class="field field--compact ${mode === "other" ? "hidden" : ""}" data-hide-other>
          <span class="field-label" data-load-label>${mode === "reps" ? "Ma charge" : "Mon temps"}</span>
          <input type="text" data-f="load" value="${esc(ex.load)}" placeholder="${mode === "reps" ? "80 kg" : "24′30″"}">
        </label>
      </div>

      <label class="field field--compact">
        <span class="field-label">Consignes</span>
        <textarea data-f="notes" rows="2" placeholder="Tempo, placement, variante…">${esc(ex.notes)}</textarea>
      </label>

      <div class="exb-image" data-image>
        <div class="exb-image-preview ${ex.imageId ? "" : "hidden"}">
          <img ${ex.imageId ? `data-image-id="${esc(ex.imageId)}"` : ""} alt="">
        </div>
        <div class="exb-image-actions">
          <label class="btn btn-small btn-ghost">
            <i class="fa-regular fa-image"></i> <span data-image-label>${ex.imageId ? "Changer l’image" : "Ajouter une image"}</span>
            <input type="file" accept="image/*" class="sr-only" data-image-input>
          </label>
          <button type="button" class="btn btn-small btn-danger-ghost ${ex.imageId ? "" : "hidden"}" data-image-remove>Retirer</button>
        </div>
      </div>
    </div>`;
}

// mode : type d'effort à reprendre (celui de l'exercice précédent), sinon type par défaut du sport
function blankExercise(sport, mode = null) {
  const paceRef = (sport?.refs || []).find(isPaceRef);
  const base = { id: newId(), name: "", reps: "", distance: "", duration: "", pct: "", refId: "", rest: "", goal: "", load: "", notes: "", imageId: null };
  if (!EX_MODES.some(m => m.key === mode)) mode = paceRef ? "distance" : "reps";
  switch (mode) {
    case "reps":
      return { ...base, sets: 3, mode, reps: "10", rest: 90 };
    case "distance":
    case "time":
      return { ...base, sets: 1, mode, refId: paceRef?.id || "", rest: paceRef ? "" : 90 };
    default:
      return { ...base, sets: paceRef ? 1 : 3, mode, rest: paceRef ? "" : 90 };
  }
}

function openSessionEditor(sport, session = null) {
  const isNew = !session;
  const refs = sport.refs || [];
  const original = session ? JSON.parse(JSON.stringify(session)) : null;
  const startExercises = session?.exercises?.length ? session.exercises : [blankExercise(sport)];
  // Jours facultatifs : par défaut tous les jours de la séance
  const optionalOn = !!session?.optional && (isOptional(session) || isPartlyOptional(session));
  const startOptDays = optionalOn && (session.days || []).length ? optionalDaysOf(session) : [...DAYS.keys()];

  // État des images par exercice : { imageId (existant), data (nouvelle), removed }
  const images = new Map();
  startExercises.forEach(ex => images.set(ex.id, { imageId: ex.imageId || null, data: null, removed: false }));

  const body = `
    <form class="form" data-form novalidate>
      <label class="field">
        <span class="field-label">Nom de la séance</span>
        <input type="text" name="name" value="${esc(session?.name || "")}" placeholder="ex. Push, Fractionné" maxlength="50" autocomplete="off">
      </label>

      <fieldset class="field">
        <legend class="field-label">Jours</legend>
        <div class="day-chips">
          ${DAYS.map((d, i) => `
            <label class="day-chip" title="${d}">
              <input type="checkbox" name="days" value="${i}" ${(session?.days || []).includes(i) ? "checked" : ""}>
              <span aria-hidden="true">${DAYS_ABBR[i]}</span><span class="sr-only">${d}</span>
            </label>`).join("")}
        </div>
      </fieldset>

      <label class="opt-switch">
        <input type="checkbox" name="optional" ${optionalOn ? "checked" : ""}>
        <span class="opt-switch-track" aria-hidden="true"></span>
        <span class="opt-switch-text">
          <strong>Séance facultative</strong>
          <span>Proposée à ses jours, mais pas comptée comme prévue. Faite, elle compte dans tes statistiques ; pas faite, elle ne pénalise rien et n’envoie pas de relance.</span>
        </span>
      </label>

      <fieldset class="field opt-days hidden" data-opt-days>
        <legend class="field-label">Facultative le…</legend>
        <div class="day-chips">
          ${DAYS.map((d, i) => `
            <label class="day-chip day-chip--opt" title="${d} facultatif" data-opt-day="${i}">
              <input type="checkbox" name="optionalDays" value="${i}" ${startOptDays.includes(i) ? "checked" : ""}>
              <span aria-hidden="true">${DAYS_ABBR[i]}</span><span class="sr-only">${d}</span>
            </label>`).join("")}
        </div>
        <p class="hint">Décoche les jours où la séance reste prévue normalement.</p>
      </fieldset>

      <label class="field">
        <span class="field-label">Notes</span>
        <textarea name="notes" rows="2" placeholder="Objectif, échauffement…">${esc(session?.notes || "")}</textarea>
      </label>

      <div class="field">
        <span class="field-label">Exercices</span>
        ${!refs.length ? `<p class="hint">Astuce : ajoute des repères (charge max, VMA) depuis la page du sport pour convertir les pourcentages.</p>` : ""}
        <div class="exb-list" data-exercises>
          ${startExercises.map(ex => exerciseBlock(ex, refs)).join("")}
        </div>
        <button type="button" class="btn btn-ghost btn-block" data-add-ex><i class="fa-solid fa-plus"></i> Ajouter un exercice</button>
      </div>

      ${!isNew ? `
        <button type="button" class="btn btn-danger-ghost btn-block" data-delete>
          <i class="fa-solid fa-trash"></i> Supprimer cette séance
        </button>` : ""}
    </form>`;

  let form, listEl;

  const read = () => {
    const fd = new FormData(form);
    const days = fd.getAll("days").map(Number).sort((a, b) => a - b);
    const optChecked = fd.getAll("optionalDays").map(Number);
    const optionalDays = fd.get("optional") !== "on" ? []
      : days.length <= 1 ? days
      : days.filter(d => optChecked.includes(d));
    return {
      name: String(fd.get("name") || "").trim(),
      days,
      optional: fd.get("optional") === "on" && (!days.length || optionalDays.length > 0),
      optionalDays,
      notes: String(fd.get("notes") || "").trim(),
      exercises: $$(".exb", listEl).map(block => {
        const f = name => $(`[data-f="${name}"]`, block).value.trim();
        const sets = parseInt(f("sets"), 10);
        const pct = toNum(f("pct"));
        const restSec = parseDuration(f("rest"));
        const mode = $("[data-mode]:checked", block)?.value || "reps";
        const distance = toNum(f("distance"));
        const duration = parseMinutes(f("duration"));
        const isOther = mode === "other";
        return {
          id: block.dataset.exId,
          name: f("name"),
          sets: Number.isFinite(sets) && sets > 0 ? sets : 1,
          mode,
          reps: mode === "reps" ? f("reps") : "",
          distance: mode === "distance" && distance > 0 ? distance : "",
          duration: mode === "time" && duration > 0 ? duration : "",
          goal: isOther ? f("goal") : "",
          pct: !isOther && Number.isFinite(pct) ? pct : "",
          refId: isOther ? "" : f("refId"),
          rest: restSec || "",
          load: isOther ? "" : f("load"),
          notes: f("notes")
        };
      })
    };
  };

  let initialSnapshot = "";
  const snapshot = () => JSON.stringify(read()) + JSON.stringify([...images.values()].map(i => [i.imageId, !!i.data, i.removed]));

  openSheet({
    title: isNew ? "Nouvelle séance" : "Modifier la séance",
    body,
    footer: `<button type="button" class="btn btn-primary btn-block" data-save>${isNew ? "Créer la séance" : "Enregistrer"}</button>`,
    isDirty: () => snapshot() !== initialSnapshot,
    onMount(el, entry) {
      form = $("[data-form]", el);
      listEl = $("[data-exercises]", el);
      hydrateImages(el);
      if (isNew) setTimeout(() => $("input[name=name]", el).focus(), 250);

      // Jours facultatifs : visibles quand la séance est facultative et prévue au moins 2 jours
      const optSwitch = $("input[name=optional]", el);
      const optBlock = $("[data-opt-days]", el);
      const syncOptDays = () => {
        const days = $$("input[name=days]:checked", el).map(i => Number(i.value));
        $$("[data-opt-day]", optBlock).forEach(c => c.classList.toggle("hidden", !days.includes(Number(c.dataset.optDay))));
        optBlock.classList.toggle("hidden", !optSwitch.checked || days.length < 2);
      };
      optSwitch.addEventListener("change", syncOptDays);
      $$("input[name=days]", el).forEach(input => input.addEventListener("change", () => {
        // Un jour ajouté suit le reste : facultatif si tous les autres jours le sont
        if (input.checked) {
          const others = $$("input[name=days]:checked", el).filter(i => i !== input).map(i => i.value);
          const allOpt = others.every(v => $(`input[name=optionalDays][value="${v}"]`, el).checked);
          $(`input[name=optionalDays][value="${input.value}"]`, el).checked = !optSwitch.checked || allOpt;
        }
        syncOptDays();
      }));
      syncOptDays();

      const bindBlock = block => {
        const id = block.dataset.exId;
        if (!images.has(id)) images.set(id, { imageId: null, data: null, removed: false });

        const syncMode = (fromUser = false) => {
          const mode = $("[data-mode]:checked", block)?.value || "reps";
          $$("[data-mode-field]", block).forEach(f => f.classList.toggle("hidden", f.dataset.modeField !== mode));
          $$("[data-hide-other]", block).forEach(f => f.classList.toggle("hidden", mode === "other"));
          $("[data-load-label]", block).textContent = mode === "reps" ? "Ma charge" : "Mon temps";
          $('[data-f="load"]', block).placeholder = mode === "reps" ? "80 kg" : "24′30″";
          const sel = $('[data-f="refId"]', block);
          if (fromUser && (mode === "distance" || mode === "time") && !sel.value) {
            const paceRef = refs.find(isPaceRef);
            if (paceRef) { sel.value = paceRef.id; sel.dispatchEvent(new Event("change")); }
          }
          if (fromUser) $(`[data-mode-field="${mode}"] input`, block)?.focus();
        };
        $$("[data-mode]", block).forEach(r => r.addEventListener("change", () => syncMode(true)));
        $('[data-f="refId"]', block).addEventListener("change", e => {
          const r = refs.find(x => x.id === e.target.value);
          $("[data-pct-label]", block).textContent = r ? `% de ${r.label}` : "Intensité (%)";
        });

        $("[data-remove]", block).addEventListener("click", async () => {
          const name = $('[data-f="name"]', block).value.trim();
          if (name && !await confirmDialog(`Supprimer l’exercice « ${name} » ?`, { confirmLabel: "Supprimer", danger: true })) return;
          block.remove();
        });
        $$("[data-move]", block).forEach(btn => btn.addEventListener("click", () => {
          const dir = +btn.dataset.move;
          const sibling = dir < 0 ? block.previousElementSibling : block.nextElementSibling;
          if (!sibling) return;
          if (dir < 0) listEl.insertBefore(block, sibling);
          else listEl.insertBefore(sibling, block);
          btn.focus();
        }));

        const input = $("[data-image-input]", block);
        const preview = $(".exb-image-preview", block);
        const img = $("img", preview);
        const removeBtn = $("[data-image-remove]", block);
        const label = $("[data-image-label]", block);

        input.addEventListener("change", async () => {
          const file = input.files?.[0];
          input.value = "";
          if (!file) return;
          try {
            label.textContent = "Préparation…";
            const data = await compressImage(file);
            const st = images.get(id);
            st.data = data;
            st.removed = false;
            img.src = data;
            preview.classList.remove("hidden");
            removeBtn.classList.remove("hidden");
            label.textContent = "Changer l’image";
          } catch {
            label.textContent = "Ajouter une image";
            toast("Impossible de lire cette image.", true);
          }
        });

        removeBtn.addEventListener("click", () => {
          const st = images.get(id);
          st.data = null;
          st.removed = true;
          img.removeAttribute("src");
          preview.classList.add("hidden");
          removeBtn.classList.add("hidden");
          label.textContent = "Ajouter une image";
        });
      };

      $$(".exb", listEl).forEach(bindBlock);

      $("[data-add-ex]", el).addEventListener("click", () => {
        // Le nouvel exercice reprend le type d'effort de l'exercice juste au-dessus
        const prevBlock = listEl.lastElementChild;
        const prevMode = prevBlock ? $("[data-mode]:checked", prevBlock)?.value : null;
        const ex = blankExercise(sport, prevMode);
        images.set(ex.id, { imageId: null, data: null, removed: false });
        listEl.insertAdjacentHTML("beforeend", exerciseBlock(ex, refs));
        const block = listEl.lastElementChild;
        bindBlock(block);
        block.scrollIntoView({ behavior: "smooth", block: "nearest" });
        $('[data-f="name"]', block).focus({ preventScroll: true });
      });

      initialSnapshot = snapshot();

      $("[data-save]", el).addEventListener("click", () => {
        const data = read();
        if (!data.name) {
          toast("Donne un nom à cette séance.", true);
          $("input[name=name]", el).focus();
          return;
        }
        data.exercises = data.exercises.filter(ex => ex.name);

        // Images : nouvelles à écrire, anciennes à supprimer
        const toDelete = new Set();
        const batch = writeBatch(db);
        data.exercises.forEach(ex => {
          const st = images.get(ex.id) || { imageId: null, data: null, removed: false };
          ex.imageId = st.imageId;
          if (st.data) {
            const imgId = newId();
            batch.set(userDoc("images", imgId), { data: st.data, createdAt: serverTimestamp() });
            imageCache.set(imgId, Promise.resolve(st.data));
            if (st.imageId) toDelete.add(st.imageId);
            ex.imageId = imgId;
          } else if (st.removed && st.imageId) {
            toDelete.add(st.imageId);
            ex.imageId = null;
          }
        });
        // Images des exercices supprimés
        const kept = new Set(data.exercises.map(e => e.imageId).filter(Boolean));
        (original?.exercises || []).forEach(e => { if (e.imageId && !kept.has(e.imageId)) toDelete.add(e.imageId); });
        toDelete.forEach(id => { batch.delete(userDoc("images", id)); imageCache.delete(id); });

        if (isNew) {
          const ref = doc(userCol("sessions"));
          awaiting.add(ref.id);
          batch.set(ref, {
            ...data, sportId: sport.id,
            order: sessionsOf(sport.id).length,
            createdAt: serverTimestamp()
          });
          persist(batch.commit(), "Séance créée");
          entry.close(() => { location.hash = `#/sport/${sport.id}/session/${ref.id}`; });
        } else {
          batch.update(userDoc("sessions", session.id), { ...data, updatedAt: serverTimestamp() });
          persist(batch.commit(), "Séance enregistrée");
          entry.close();
        }
      });

      $("[data-delete]", el)?.addEventListener("click", async () => {
        if (!await confirmDialog(`Supprimer la séance « ${session.name} » ? Cette action est définitive.`, { confirmLabel: "Supprimer", danger: true })) return;
        entry.close(() => {
          replaceHash(`#/sport/${sport.id}`);
          setTimeout(() => {
            const batch = writeBatch(db);
            (session.exercises || []).forEach(ex => { if (ex.imageId) batch.delete(userDoc("images", ex.imageId)); });
            batch.delete(userDoc("sessions", session.id));
            persist(batch.commit(), "Séance supprimée");
          }, 0);
        });
      });
    }
  });
}

/* =========================================================
   Dates
   ========================================================= */

function dateKeyOf(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// "2026-11-23" → horodatage à midi (évite les décalages d'heure d'été)
function dateKeyToTime(key) {
  const [y, m, d] = String(key).split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1, 12).getTime();
}

function fmtDateKey(key, opts = { day: "numeric", month: "short", year: "numeric" }) {
  return new Date(dateKeyToTime(key)).toLocaleDateString("fr-FR", opts);
}

function fmtDateCompact(key) {
  return fmtDateKey(key, { day: "2-digit", month: "2-digit", year: "2-digit" });
}

// Lundi de la semaine contenant la date
function weekStart(time) {
  const d = new Date(time);
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

function capitalize(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

function signed(n, digits = 1) {
  const v = fmtNum(Math.abs(n), digits);
  if (Math.abs(n) < Math.pow(10, -digits) / 2) return "=";
  return `${n > 0 ? "+" : "−"}${v}`;
}

/* =========================================================
   Suivi personnel : poids, taille, IMC, masse grasse, masse musculaire, VMA
   ========================================================= */

const BODY_METRICS = [
  { key: "weight", label: "Poids", short: "Poids", unit: "kg", decimals: 1 },
  { key: "bmi", label: "IMC", short: "IMC", unit: "", decimals: 1 },
  { key: "fat", label: "Masse grasse", short: "MG", unit: "%", decimals: 1 },
  { key: "muscle", label: "Masse musculaire", short: "MM", unit: "kg", decimals: 1 },
  { key: "vma", label: "VMA", short: "VMA", unit: "km/h", decimals: 1 }
];

const RANGES = [
  { key: "3m", label: "3 mois", days: 92 },
  { key: "1y", label: "1 an", days: 366 },
  { key: "all", label: "Tout", days: Infinity }
];

const ui = { bodyMetric: "weight", bodyRange: "all", historySport: "all", logsShown: 30 };

function bmiOf(weight, heightCm) {
  const w = toNum(weight);
  const h = toNum(heightCm);
  if (!w || !h) return null;
  return w / Math.pow(h / 100, 2);
}

function bmiCategory(v) {
  if (v === null) return "";
  if (v < 18.5) return "Maigreur";
  if (v < 25) return "Corpulence normale";
  if (v < 30) return "Surpoids";
  return "Obésité";
}

function measureValue(m, key) {
  if (key === "bmi") return bmiOf(m.weight, m.height || state.profile.height);
  const v = toNum(m[key]);
  return Number.isFinite(v) ? v : null;
}

// Repères qui représentent ta VMA (unité km/h, nom contenant « VMA », sinon tout repère en km/h)
function vmaRefs() {
  const all = state.sports.flatMap(sp => (sp.refs || []).filter(isPaceRef).map(r => ({ sport: sp, ref: r })));
  const named = all.filter(x => /vma/i.test(x.ref.label || ""));
  return named.length ? named : all;
}

// VMA par date : mesures du suivi + historique des repères VMA des sports (sans doublon de date)
function vmaByDate() {
  const map = new Map();
  vmaRefs().forEach(({ sport, ref }) => {
    maxesOf(sport.id, ref.id).forEach(e => {
      const v = toNum(e.value);
      if (Number.isFinite(v) && !map.has(e.date)) map.set(e.date, v);
    });
  });
  state.measures.forEach(m => {
    const v = toNum(m.vma);
    if (Number.isFinite(v)) map.set(m.date, v);
  });
  return map;
}

function metricSeries(key) {
  if (key === "vma") {
    return [...vmaByDate().entries()]
      .map(([date, y]) => ({ t: dateKeyToTime(date), y, date }))
      .sort((a, b) => a.t - b.t);
  }
  return state.measures
    .map(m => ({ t: dateKeyToTime(m.date), y: measureValue(m, key), date: m.date }))
    .filter(p => p.y !== null && Number.isFinite(p.y))
    .sort((a, b) => a.t - b.t);
}

function renderBody() {
  setHeader({ title: "Suivi" });
  setFab({ label: "Nouvelle mesure", iconOnly: true, onClick: () => openMeasureEditor() });
  const view = $("#view");
  const height = toNum(state.profile.height);
  // Lignes du tableau : les mesures, plus les dates où seule la VMA a changé (via les repères)
  const vmaMap = vmaByDate();
  const rowsByDate = new Map(state.measures.map(m => [m.date, { ...m }]));
  vmaMap.forEach((v, date) => {
    const row = rowsByDate.get(date) || { date };
    row.vmaShown = v;
    rowsByDate.set(date, row);
  });
  const measures = [...rowsByDate.values()].sort((a, b) => b.date.localeCompare(a.date));

  const tiles = BODY_METRICS.map(mt => {
    const series = metricSeries(mt.key);
    const last = series[series.length - 1];
    const prev = series[series.length - 2];
    let sub = "";
    if (mt.key === "bmi") sub = last ? bmiCategory(last.y) : (height ? "Ajoute ton poids" : "Renseigne ta taille");
    else if (mt.key === "vma" && last && prev) sub = `${signed(last.y - prev.y)} km/h depuis le ${fmtDateKey(prev.date, { day: "numeric", month: "short" })}, allure ${fmtPace(last.y)}`;
    else if (mt.key === "vma" && last) sub = `Allure à 100 % : ${fmtPace(last.y)}`;
    else if (mt.key === "muscle" && last) {
      const sameDay = state.measures.find(m => m.date === last.date);
      const w = toNum(sameDay?.weight);
      const share = w ? `${fmtNum(last.y / w * 100)} % du poids` : "";
      const delta = prev ? `${signed(last.y - prev.y)} kg depuis le ${fmtDateKey(prev.date, { day: "numeric", month: "short" })}` : "";
      sub = [delta, share].filter(Boolean).join(", ") || fmtDateKey(last.date, { day: "numeric", month: "short" });
    }
    else if (last && prev) sub = `${signed(last.y - prev.y)}${mt.unit ? " " + mt.unit : ""} depuis le ${fmtDateKey(prev.date, { day: "numeric", month: "short" })}`;
    else if (last) sub = fmtDateKey(last.date, { day: "numeric", month: "short" });
    else sub = "Pas encore de mesure";
    return `
      <button type="button" class="metric-tile ${mt.key === "vma" ? "metric-tile--wide" : ""} ${ui.bodyMetric === mt.key ? "is-active" : ""}" data-metric="${mt.key}" aria-pressed="${ui.bodyMetric === mt.key}">
        <span class="metric-label">${mt.label}</span>
        <span class="metric-value">${last ? fmtNum(last.y, mt.decimals) : "–"}<small>${last && mt.unit ? " " + mt.unit : ""}</small></span>
        <span class="metric-sub">${esc(sub)}</span>
      </button>`;
  }).join("");

  const maxRows = state.sports.flatMap(sp => (sp.refs || []).map(r => ({ sp, r })));

  view.innerHTML = `
    <section class="body-page">
      <div class="metric-grid">${tiles}</div>

      <div class="height-line">
        <span>Taille : <strong>${height ? `${fmtNum(height, 0)} cm` : "non renseignée"}</strong></span>
        <button type="button" class="btn btn-small btn-ghost" data-height><i class="fa-solid fa-ruler-vertical"></i> ${height ? "Modifier" : "Renseigner"}</button>
      </div>

      <section class="card chart-card">
        <div class="chart-head">
          <h3 class="block-title">${BODY_METRICS.find(m => m.key === ui.bodyMetric).label}</h3>
          <div class="segmented" role="group" aria-label="Période">
            ${RANGES.map(r => `<button type="button" data-range="${r.key}" aria-pressed="${ui.bodyRange === r.key}">${r.label}</button>`).join("")}
          </div>
        </div>
        <div data-body-chart></div>
      </section>

      <section class="block">
        <h3 class="block-title">Récapitulatif</h3>
        ${measures.length ? `
          <p class="hint">Touche une ligne pour modifier ou supprimer une mesure déjà saisie.</p>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th scope="col">Date</th><th scope="col">Poids<br>kg</th><th scope="col">IMC</th><th scope="col">MG<br>%</th><th scope="col">MM<br>kg</th><th scope="col">VMA<br>km/h</th></tr></thead>
              <tbody>
                ${measures.map(m => {
                  const b = measureValue(m, "bmi");
                  const cell = (v, unit) => (v === null || v === undefined || v === "" || !Number.isFinite(toNum(v)) ? "–" : `${fmtNum(toNum(v))}${unit}`);
                  // Valeur convertie dans l'autre unité (MG : % → kg ; MM : kg → %), si le poids du jour est connu
                  const wt = toNum(m.weight);
                  const alt = (v, kind) => {
                    const n = toNum(v);
                    if (!Number.isFinite(n) || !Number.isFinite(wt) || wt <= 0) return "";
                    const conv = kind === "fat" ? n * wt / 100 : n / wt * 100;
                    return `<br><small class="muted">${fmtNum(conv)} ${kind === "fat" ? "kg" : "%"}</small>`;
                  };
                  return `
                    <tr data-measure="${esc(m.date)}" tabindex="0" role="button" aria-label="Modifier la mesure du ${fmtDateKey(m.date)}">
                      <td>${fmtDateCompact(m.date)}</td>
                      <td>${cell(m.weight, "")}</td>
                      <td>${b === null ? "–" : fmtNum(b)}</td>
                      <td>${cell(m.fat, "")}${alt(m.fat, "fat")}</td>
                      <td>${cell(m.muscle, "")}${alt(m.muscle, "muscle")}</td>
                      <td>${m.vmaShown === undefined ? "–" : fmtNum(m.vmaShown)}</td>
                    </tr>`;
                }).join("")}
              </tbody>
            </table>
          </div>` : `
          <div class="empty-state">
            <p>Note ton poids, ta masse grasse, ta masse musculaire et ta VMA pour suivre leur évolution.</p>
            <button type="button" class="btn btn-primary" data-first-measure><i class="fa-solid fa-plus"></i> Ajouter ma première mesure</button>
          </div>`}
      </section>

      <section class="block">
        <h3 class="block-title">Mes max</h3>
        ${maxRows.length ? `
          <div class="max-overview">
            ${maxRows.map(({ sp, r }) => {
              const entries = maxesOf(sp.id, r.id);
              const first = entries[0];
              const cur = toNum(r.value);
              const delta = first && Number.isFinite(cur) && entries.length > 1 ? cur - toNum(first.value) : null;
              return `
                <a class="max-row" href="#/sport/${sp.id}/progress" style="--sport:${sp.color}">
                  <span class="max-dot"></span>
                  <span class="max-text"><strong>${esc(r.label)}</strong><span>${esc(sp.name)}</span></span>
                  <span class="max-value">${Number.isFinite(cur) ? fmtNum(cur, 2) : "?"} ${esc(r.unit || "")}
                    ${delta !== null ? `<small>${signed(delta)} depuis le début</small>` : ""}</span>
                </a>`;
            }).join("")}
          </div>` : `<p class="muted">Ajoute des repères (charge max, VMA…) dans un sport pour suivre leur évolution ici.</p>`}
      </section>

      ${measures.length ? `
        <button type="button" class="btn btn-danger-ghost btn-block danger-zone" data-wipe-measures>
          <i class="fa-solid fa-trash"></i> Supprimer toutes mes mesures
        </button>` : ""}
    </section>`;

  drawBodyChart();

  $$("[data-metric]", view).forEach(b => b.addEventListener("click", () => {
    ui.bodyMetric = b.dataset.metric;
    $$("[data-metric]", view).forEach(x => {
      x.classList.toggle("is-active", x === b);
      x.setAttribute("aria-pressed", String(x === b));
    });
    $(".chart-card .block-title", view).textContent = BODY_METRICS.find(m => m.key === ui.bodyMetric).label;
    drawBodyChart();
  }));
  $$("[data-range]", view).forEach(b => b.addEventListener("click", () => {
    ui.bodyRange = b.dataset.range;
    $$("[data-range]", view).forEach(x => x.setAttribute("aria-pressed", String(x === b)));
    drawBodyChart();
  }));
  $("[data-height]", view).addEventListener("click", openHeightEditor);
  $("[data-first-measure]", view)?.addEventListener("click", () => openMeasureEditor());
  $$("[data-measure]", view).forEach(row => {
    const open = () => {
      const date = row.dataset.measure;
      const existing = state.measures.find(m => m.date === date);
      openMeasureEditor(existing || null, existing ? null : { date, vma: vmaByDate().get(date) ?? "" });
    };
    row.addEventListener("click", open);
    row.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
  });
  $("[data-wipe-measures]", view)?.addEventListener("click", async () => {
    if (!await confirmDialog(`Supprimer définitivement tes ${state.measures.length} mesures ?`, { confirmLabel: "Tout supprimer", danger: true })) return;
    const ids = state.measures.map(m => m.date);
    for (let i = 0; i < ids.length; i += 400) {
      const batch = writeBatch(db);
      ids.slice(i, i + 400).forEach(id => batch.delete(userDoc("measures", id)));
      persist(batch.commit(), i === 0 ? "Mesures supprimées" : null);
    }
  });
}

function drawBodyChart() {
  const host = $("[data-body-chart]");
  if (!host) return;
  const mt = BODY_METRICS.find(m => m.key === ui.bodyMetric);
  const range = RANGES.find(r => r.key === ui.bodyRange);
  const limit = Date.now() - range.days * 86400000;
  const points = metricSeries(mt.key).filter(p => p.t >= limit);
  mountChart(host, {
    points,
    unit: mt.unit,
    decimals: mt.decimals,
    label: `Évolution : ${mt.label}`,
    band: mt.key === "bmi" ? { from: 18.5, to: 25, label: "Normal" } : null,
    emptyText: mt.key === "bmi" && !state.profile.height
      ? "Renseigne ta taille pour calculer ton IMC."
      : mt.key === "vma"
        ? "Ajoute ta VMA dans une mesure ou dans les repères de ton sport de course."
        : "Pas encore de mesure sur cette période."
  });
}

function openHeightEditor() {
  const initial = state.profile.height ? String(state.profile.height) : "";
  openSheet({
    title: "Ma taille",
    body: `
      <label class="field">
        <span class="field-label">Taille (cm)</span>
        <input type="text" name="height" inputmode="decimal" value="${esc(initial)}" placeholder="178">
      </label>
      <p class="muted">Elle sert à calculer ton IMC pour toutes tes mesures.</p>`,
    footer: `<button type="button" class="btn btn-primary btn-block" data-save>Enregistrer</button>`,
    isDirty: () => $("[name=height]").value.trim() !== initial,
    onMount(el, entry) {
      const input = $("[name=height]", el);
      setTimeout(() => input.focus(), 250);
      $("[data-save]", el).addEventListener("click", () => {
        const h = toNum(input.value);
        if (!(h >= 80 && h <= 250)) { toast("Indique une taille entre 80 et 250 cm.", true); input.focus(); return; }
        persist(setDoc(userDoc("profile", "main"), { height: h, updatedAt: serverTimestamp() }, { merge: true }), "Taille enregistrée");
        entry.close();
      });
    }
  });
}

const MEASURE_FIELDS = [
  { key: "weight", label: "Poids", unit: "kg" },
  { key: "fat", label: "Masse grasse", unit: "%" },
  { key: "muscle", label: "Masse musculaire", unit: "kg" },
  { key: "vma", label: "VMA", unit: "km/h" }
];

const round2 = n => Math.round(n * 100) / 100;

// Masse grasse et masse musculaire sont stockées en % (MG) et en kg (MM) ;
// la saisie peut se faire dans l'autre unité, convertie avec le poids.
const MASS_UNITS = {
  fat: { stored: "%", other: "kg", placeholder: { "%": "18", kg: "14" } },
  muscle: { stored: "kg", other: "%", placeholder: { kg: "34,5", "%": "44" } }
};

// Convertit une valeur saisie (unité `unit`) vers l'unité de stockage. Renvoie NaN si le poids manque.
function massToStored(key, value, unit, weight) {
  if (unit === MASS_UNITS[key].stored) return value;
  if (!Number.isFinite(weight) || weight <= 0) return NaN;
  return round2(unit === "kg" ? value / weight * 100 : value * weight / 100);
}

// Convertit entre % et kg à partir du poids (value en `from`, résultat dans `to`)
function convertMass(value, from, to, weight) {
  if (from === to) return value;
  return from === "%" ? value * weight / 100 : value / weight * 100;
}

function numOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = toNum(v);
  return Number.isFinite(n) ? n : null;
}

// Valeurs déjà enregistrées pour une date (mesure du suivi, ou VMA venue des repères), null s'il n'y a rien
function existingValuesOn(date) {
  if (!date) return null;
  const m = state.measures.find(x => x.date === date);
  const vmaRef = vmaByDate().get(date);
  const prev = {
    weight: numOrNull(m?.weight),
    fat: numOrNull(m?.fat),
    muscle: numOrNull(m?.muscle),
    vma: numOrNull(m?.vma) ?? numOrNull(vmaRef)
  };
  return Object.values(prev).some(v => v !== null) ? prev : null;
}

function openMeasureEditor(measure = null, prefill = null) {
  const isNew = !measure;
  const height = state.profile.height || "";
  const src = measure || prefill || {};
  const init = {
    date: src.date || localDateKey(),
    height: String(height),
    weight: src.weight ?? "",
    fat: src.fat ?? "",
    muscle: src.muscle ?? "",
    vma: src.vma ?? (measure ? (vmaByDate().get(measure.date) ?? "") : ""),
    fatUnit: "%",
    muscleUnit: "kg"
  };
  const units = { fat: init.fatUnit, muscle: init.muscleUnit };
  const linked = vmaRefs();
  init.vma = String(init.vma).replace(".", ",");
  const initial = JSON.stringify(Object.values(init).map(String));

  const body = `
    <form class="form" data-form novalidate>
      <label class="field">
        <span class="field-label">Date</span>
        <input type="date" name="date" value="${esc(init.date)}" max="${localDateKey()}">
      </label>
      <div class="form-grid">
        <label class="field">
          <span class="field-label">Poids (kg)</span>
          <input type="text" name="weight" inputmode="decimal" value="${esc(init.weight)}" placeholder="78,5">
        </label>
        <label class="field">
          <span class="field-label">Taille (cm)</span>
          <input type="text" name="height" inputmode="decimal" value="${esc(init.height)}" placeholder="178">
        </label>
        ${["fat", "muscle"].map(key => {
          const label = key === "fat" ? "Masse grasse" : "Masse musculaire";
          const u = units[key];
          return `
        <div class="field">
          <span class="field-label" style="display:flex;align-items:center;justify-content:space-between;gap:8px">
            ${label}
            <span class="segmented" role="group" aria-label="Unité de la ${label.toLowerCase()}" data-unit-group="${key}">
              <button type="button" data-unit="%" aria-pressed="${u === "%"}">%</button>
              <button type="button" data-unit="kg" aria-pressed="${u === "kg"}">kg</button>
            </span>
          </span>
          <input type="text" name="${key}" inputmode="decimal" aria-label="${label}" value="${esc(init[key])}" placeholder="${MASS_UNITS[key].placeholder[u]}">
        </div>`;
        }).join("")}
        <label class="field">
          <span class="field-label">VMA (km/h)</span>
          <input type="text" name="vma" inputmode="decimal" value="${esc(String(init.vma).replace(".", ","))}" placeholder="15">
        </label>
      </div>
      <p class="hint">${linked.length
        ? `La VMA met aussi à jour le repère ${linked.map(x => `« ${esc(x.ref.label)} » (${esc(x.sport.name)})`).join(", ")} : tes allures de séance suivent.`
        : "Astuce : ajoute un repère « VMA » en km/h dans ton sport de course pour que tes allures de séance suivent cette valeur."}</p>
      <p class="hint existing-hint hidden" data-existing aria-live="polite"></p>
      <p class="hint" data-conv aria-live="polite"></p>
      <p class="bmi-preview" data-bmi aria-live="polite"></p>
      ${!isNew ? `<button type="button" class="btn btn-danger-ghost btn-block" data-delete><i class="fa-solid fa-trash"></i> Supprimer cette mesure</button>` : ""}
    </form>`;

  let form;
  const read = () => {
    const fd = new FormData(form);
    return {
      date: String(fd.get("date") || ""),
      height: String(fd.get("height") || "").trim(),
      weight: String(fd.get("weight") || "").trim(),
      fat: String(fd.get("fat") || "").trim(),
      muscle: String(fd.get("muscle") || "").trim(),
      vma: String(fd.get("vma") || "").trim(),
      fatUnit: units.fat,
      muscleUnit: units.muscle
    };
  };

  openSheet({
    title: isNew ? "Nouvelle mesure" : "Modifier la mesure",
    body,
    footer: `<button type="button" class="btn btn-primary btn-block" data-save>Enregistrer</button>`,
    isDirty: () => JSON.stringify(Object.values(read()).map(String)) !== initial,
    onMount(el, entry) {
      form = $("[data-form]", el);
      // Poids utilisable pour convertir : celui du formulaire, sinon celui déjà saisi ce jour-là
      const weightForConversion = () => {
        const d = read();
        const w = toNum(d.weight);
        if (Number.isFinite(w) && w > 0) return w;
        const merging = isNew || d.date !== measure.date;
        const prev = merging ? existingValuesOn(d.date) : null;
        return prev && prev.weight !== null ? prev.weight : NaN;
      };
      const preview = () => {
        const d = read();
        const b = bmiOf(d.weight, d.height);
        $("[data-bmi]", el).textContent = b ? `IMC : ${fmtNum(b)} (${bmiCategory(b).toLowerCase()})` : "";
        // Équivalent dans l'autre unité
        const w = weightForConversion();
        const lines = ["fat", "muscle"].map(key => {
          const v = toNum(d[key]);
          if (!Number.isFinite(v) || !Number.isFinite(w)) return "";
          const u = units[key];
          const to = u === "%" ? "kg" : "%";
          const label = key === "fat" ? "de masse grasse" : "de masse musculaire";
          return `${fmtNum(v, 2)} ${u} ≈ ${fmtNum(convertMass(v, u, to, w), 2)} ${to} ${label}`;
        }).filter(Boolean);
        $("[data-conv]", el).textContent = lines.join(" · ");
      };
      $$("[data-unit-group]", el).forEach(group => {
        const key = group.dataset.unitGroup;
        const input = $(`[name=${key}]`, el);
        $$("[data-unit]", group).forEach(btn => btn.addEventListener("click", () => {
          const to = btn.dataset.unit;
          const from = units[key];
          if (to === from) return;
          const raw = input.value.trim();
          if (raw !== "") {
            const v = toNum(raw);
            const w = weightForConversion();
            if (!Number.isFinite(v)) return toast("La valeur saisie n’est pas un nombre.", true);
            if (!Number.isFinite(w)) return toast("Renseigne d’abord le poids pour convertir entre % et kg.", true);
            input.value = String(round2(convertMass(v, from, to, w))).replace(".", ",");
          }
          units[key] = to;
          input.placeholder = MASS_UNITS[key].placeholder[to];
          $$("[data-unit]", group).forEach(x => x.setAttribute("aria-pressed", String(x === btn)));
          preview();
        }));
      });
      form.addEventListener("input", preview);
      preview();
      const showExisting = () => {
        const hint = $("[data-existing]", el);
        const date = $("[name=date]", el).value;
        const prev = (isNew || date !== measure.date) ? existingValuesOn(date) : null;
        cons
