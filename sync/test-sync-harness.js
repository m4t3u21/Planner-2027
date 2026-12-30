/* Harness de teste do firebase-sync.js (Node, sem navegador e sem Firebase).
   Uso: node /tmp/test-sync.js
   Cobre: sintaxe, carga com config placeholder (nada quebra, nada é
   carregado), lógica pura de migração/hasLocalData e presença das âncoras
   de integração no snapshot base. Não testa login real nem Firestore. */
"use strict";
const fs = require("fs");
const vm = require("vm");
const { execSync } = require("child_process");

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log("  PASS " + name); }
  else { fail++; console.log("  FAIL " + name + (extra ? " — " + extra : "")); }
}

const SYNC_PATH = process.env.HOME + "/workspace/planner-github-pages/sync/firebase-sync.js";
const BASE_PATH = "/tmp/planner-github-base.html";
const syncSrc = fs.readFileSync(SYNC_PATH, "utf8");
const baseSrc = fs.readFileSync(BASE_PATH, "utf8");

/* 1. Sintaxe ---------------------------------------------------------- */
console.log("== sintaxe ==");
try { execSync("node --check " + SYNC_PATH, { stdio: "pipe" }); check("node --check firebase-sync.js", true); }
catch (e) { check("node --check firebase-sync.js", false, e.message); }

/* 2. Carga com stubs (config placeholder) ------------------------------- */
console.log("== carga com config placeholder ==");
const scriptTagsCreated = [];
const store = {};
const listeners = {};
const fakeSheet = { innerHTML: "" };
const fakeOverlay = { classList: { add() {}, remove() {} } };
const fakeBox = { innerHTML: "" };
const elements = { sheet: fakeSheet, overlay: fakeOverlay, "sync-box": fakeBox, toast: { textContent: "", classList: { add() {}, remove() {} } } };
const fakeDocument = {
  readyState: "complete",
  head: { appendChild(el) { scriptTagsCreated.push(el.src); } },
  createElement(tag) { return { tagName: tag.toUpperCase(), src: "", async: false, set onload(f) { this._onload = f; }, set onerror(f) { this._onerror = f; } }; },
  getElementById(id) { return elements[id] || null; },
  querySelector(sel) { return sel === ".side-foot" ? null : null; },
  addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
};
const sandbox = {
  console,
  window: null, document: fakeDocument,
  localStorage: {
    getItem(k) { return k in store ? store[k] : null; },
    setItem(k, v) { store[k] = String(v); },
    removeItem(k) { delete store[k]; },
  },
  navigator: { onLine: true, userAgent: "NodeTest" },
  setTimeout, clearTimeout,
  Promise,
  addEventListener(ev, fn) { (listeners["win:" + ev] = listeners["win:" + ev] || []).push(fn); },
};
sandbox.window = sandbox;
sandbox.window.matchMedia = () => ({ matches: false });
// Globais do planner que o módulo espera encontrar:
sandbox.state = { name: "", targets: { water: 2000, sleep: 8, protein: 120, focus: 120, pages: 10, workoutsWeek: 4 },
  reserve: { goal: 10000, saved: 0 }, alcoholFree: 0, book: { title: "", page: 0, total: 0 },
  habits: [{ id: "h1", name: "Acordar cedo" }], days: {}, goals: [], finance: [], reviews: {} };
sandbox.APP_ID = "planner-2027"; sandbox.FORMAT_VERSION = 1;
sandbox.toast = (m) => { sandbox._lastToast = m; };
sandbox.render = () => { sandbox._rendered = true; };
sandbox.save = () => {};
sandbox.freshState = () => JSON.parse(JSON.stringify(sandbox.state));
sandbox.mergeState = () => {};
vm.createContext(sandbox);
let loaded = false;
try { vm.runInContext(syncSrc, sandbox, { filename: "firebase-sync.js" }); loaded = true; }
catch (e) { console.log("  erro ao carregar:", e.stack); }
check("módulo carrega sem lançar exceção", loaded);
check("window.PlannerSync existe", !!sandbox.PlannerSync);
if (sandbox.PlannerSync) {
  const PS = sandbox.PlannerSync;
  check("isConfigured() é false com placeholders", PS.isConfigured() === false);
  check("status inicial é not-configured", PS.getStatus().status === "not-configured");
  check("syncBoxHTML menciona 'não configurada'", PS.syncBoxHTML().includes("não configurada"));
  check("versionNoticeExtra removido junto com o aviso azul", typeof PS.versionNoticeExtra === "undefined");
  check("nenhum script do Firebase foi carregado (sem config)", scriptTagsCreated.length === 0);
  check("login() sem config só mostra toast, não quebra", (() => { try { PS.login(); return true; } catch (e) { return false; } })());
  check("onLocalSave() sem login não quebra nem agenda nada", (() => { try { PS.onLocalSave(); return true; } catch (e) { return false; } })());
  check("logout() sem login não quebra", (() => { try { PS.logout(); return true; } catch (e) { return false; } })());
  check("deviceId criado em localStorage", typeof store["planner-2027-device-id"] === "string" && store["planner-2027-device-id"].startsWith("dev-"));
  check("nenhuma credencial no código (sem 'BEGIN PRIVATE KEY', sem 'serviceAccount')",
    !syncSrc.includes("BEGIN PRIVATE KEY") && !syncSrc.includes("serviceAccount") && !syncSrc.includes("password"));
  check("config tem 6 placeholders COLE_AQUI (valores)", (syncSrc.match(/"COLE_AQUI_(SUA|SEU)_[A-Z_]+"/g) || []).length === 6);

  /* 3. Lógica pura --------------------------------------------------- */
  console.log("== lógica pura (_internals) ==");
  const I = PS._internals;
  const fresh = () => JSON.parse(JSON.stringify(sandbox.state));
  check("hasLocalData(fresh) é false", I.hasLocalData(fresh()) === false);
  const withDay = fresh(); withDay.days = { "2026-12-29": { tasks: [{ id: "t1", text: "x" }] } };
  check("hasLocalData com dia é true", I.hasLocalData(withDay) === true);
  const withGoal = fresh(); withGoal.goals = [{ id: "g1" }];
  check("hasLocalData com meta é true", I.hasLocalData(withGoal) === true);
  const withName = fresh(); withName.name = "Mateus";
  check("hasLocalData com nome é true", I.hasLocalData(withName) === true);
  const withTarget = fresh(); withTarget.targets.water = 3000;
  check("hasLocalData com meta diária alterada é true", I.hasLocalData(withTarget) === true);
  const onlyHabits = fresh(); onlyHabits.habits = [{ id: "a", name: "Correr" }];
  check("hasLocalData só com hábitos (padrão) é false", I.hasLocalData(onlyHabits) === false);

  // decideMigration: usa window.state como "local" — ajusta o sandbox.
  sandbox.state = fresh();
  check("decide: sem nuvem + local vazio = create-empty", I.decideMigration(false, null) === "create-empty");
  check("decide: sem nuvem + local com dados = ask-upload", I.decideMigration(true, null) === "ask-upload");
  const cloud = { state: withDay };
  check("decide: nuvem + local vazio = download-cloud", I.decideMigration(false, cloud) === "download-cloud");
  sandbox.state = withDay;
  check("decide: nuvem + local iguais = nothing", I.decideMigration(true, cloud) === "nothing");
  sandbox.state = withGoal;
  check("decide: nuvem + local diferentes = ask-choose", I.decideMigration(true, cloud) === "ask-choose");
  check("sameState distingue conteúdos", I.sameState(withDay, withDay) === true && I.sameState(withDay, withGoal) === false);
  check("countState conta dias/tarefas", (() => { const c = I.countState(withDay); return c.days === 1 && c.tasks === 1; })());
}

/* 4. Âncoras de integração no snapshot base ---------------------------- */
console.log("== âncoras no snapshot base ==");
[
  ["save() com localStorage.setItem(LS_KEY", 'localStorage.setItem(LS_KEY,JSON.stringify(state))'],
  ["<div class=\"side-foot\">", '<div class="side-foot">'],
  ["selo de sincronização na Hoje", 'id="sync-badge-hoje"'],
  ["openSettings() com Backup dos seus dados", "Backup dos seus dados</h3>"],
  ["fim do script principal (render(); + </script>)", "render();\n</script>"],
  ["mergeState(incoming)", "function mergeState(incoming){"],
  ["overlay #overlay / #sheet", 'id="overlay"'],
].forEach(([name, needle]) => check("âncora presente: " + name, baseSrc.includes(needle)));

console.log(`\nResultado: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
