/* ============================================================================
   Planner 2027 — Sincronização com login do Google (Firebase)
   ----------------------------------------------------------------------------
   Módulo drop-in, JS vanilla, sem build. Carregue DEPOIS do <script> principal
   do planner (ver INTEGRATION.md).

   O que ele faz:
   - Login com Google: popup PRIMEIRO em todo aparelho (o popup não
     recarrega a página, então a sessão não pode se perder na volta de
     um redirect); se o popup falhar, cai para redirect como fallback.
   - Um documento por usuário no Firestore: coleção "planners", doc = UID.
   - Tempo real: o que muda no celular aparece no notebook (onSnapshot).
   - Offline: o planner continua 100% local e sincroniza quando voltar.
   - Migração na primeira entrada SEMPRE com confirmação — nada é apagado
     em silêncio (ver openMigrationDialog()).

   O que ele NÃO faz:
   - Não mexe no state do planner, não reescreve save()/render()/mergeState().
     Ele só observa (gancho em save()) e aplica dados remotos com a trava
     `applyingRemote` para não gerar eco de escrita.
   - Não guarda senha, chave secreta ou credencial. A configuração abaixo é
     a configuração PÚBLICA do projeto Firebase (a apiKey do Firebase é um
     identificador público, não um segredo — ver FIREBASE_SETUP.md). A
     segurança de verdade está nas regras do Firestore (firestore.rules):
     só o dono lê/escreve o próprio documento.

   Dependências (carregadas sob demanda, só se houver configuração válida):
   Firebase JS SDK compat v10 via CDN:
     firebase-app-compat, firebase-auth-compat, firebase-firestore-compat
   ========================================================================== */
(function () {
  "use strict";

  /* ------------------------------------------------------------------ */
  /* 1. CONFIGURAÇÃO — COLE AQUI a configuração web do SEU projeto       */
  /*    Firebase console > Configurações do projeto > "Seus apps" > Web.  */
  /*    Enquanto os valores abaixo estiverem como "COLE_AQUI_...", a      */
  /*    sincronização fica DESLIGADA e o planner segue 100% local.        */
  /* ------------------------------------------------------------------ */
  var FIREBASE_CONFIG = {
    apiKey: "AIzaSyBxKZY25fzBC3H5a24U_yjTHsOW5ZHy718",
    authDomain: "planner-2027-dafc6.firebaseapp.com",
    projectId: "planner-2027-dafc6",
    storageBucket: "planner-2027-dafc6.firebasestorage.app",
    messagingSenderId: "1065498613152",
    appId: "1:1065498613152:web:6afa7177eb6190903c80c5"
  };

  /* Versão do SDK compat usada (fixa, para o comportamento não mudar
     sozinho quando o Firebase lançar versão nova). */
  var FIREBASE_SDK_VERSION = "10.12.2";
  var FIREBASE_CDN = "https://www.gstatic.com/firebasejs/" + FIREBASE_SDK_VERSION + "/";

  /* Chaves de localStorage próprias deste módulo. */
  var LS_DEVICE_KEY = "planner-2027-device-id";
  var LS_MIGRATED_PREFIX = "planner-2027-sync-migrado-"; // + UID
  var LS_CLOUD_BACKUP_KEY = "planner-2027-dados-v1-backup-antes-nuvem";

  /* ------------------------------------------------------------------ */
  /* 2. Estado interno do módulo (nada disso é o `state` do planner).     */
  /* ------------------------------------------------------------------ */
  var firebaseApp = null;      // firebase.app()
  var auth = null;             // firebase.auth()
  var db = null;               // firebase.firestore()
  var currentUser = null;      // firebase.User ou null
  var unsubscribeSnapshot = null;

  var applyingRemote = false;  // trava: true enquanto aplica dado da nuvem
  var pendingLocal = false;    // há edição local ainda não enviada
  var saveTimer = null;        // debounce do envio (~800 ms)
  var lastLocalEditAt = 0;     // Date.now() da última edição local
  var lastAppliedRemoteAt = 0; // updatedAt (ms) do último snapshot aplicado
  var lastCloudStateJSON = ""; // JSON do último state vindo da nuvem
  var lastSentJSON = "";       // JSON do último state enviado à nuvem
  var syncStatus = "not-configured"; // not-configured|logged-out|synced|syncing|offline|error|awaiting-first-sync
  var syncError = "";
  /* Persistência da sessão do Auth: LOCAL (padrão) grava a sessão no
     aparelho; SESSION só dura na aba; NONE é só memória (morre ao
     fechar/recarregar). Sem setPersistence explícito, o Firebase
     assume LOCAL e, se a gravação falha, o redirect volta do Google
     sem sessão e ninguém fica sabendo (getRedirectResult engolido).
     O celular do Mateus guarda 0,90 MB de dados do planner (o
     armazenamento funciona) e mesmo assim o redirect voltava vazio
     nos dois navegadores, com cookies liberados — por isso o login
     agora tenta popup primeiro (sem recarregar a página) e só cai
     para redirect se o popup falhar. */
  var authPersistence = "desconhecida"; // desconhecida|local|session|memoria|indisponivel
  var authPersistencePromise = null;
  /* Diagnóstico do último login: visível em Ajustes para o Mateus (e
     para mim) ver o que aconteceu sem abrir console. */
  var loginDiag = null; // {at, kind, result, error, user}
  /* Medição real do armazenamento (ver measureStorage): o diagnóstico
     registra o que foi medido — localStorage/sessionStorage/IndexedDB
     OK ou falhou — e nunca um palpite como "armazenamento bloqueado". */
  var storageProbe = null; // {localStorage, sessionStorage, indexedDB, at}
  var LS_LOGIN_DIAG_KEY = "planner-2027-login-diagnostico";
  var LS_REDIRECT_PENDING_KEY = "planner-2027-redirect-pendente";
  var migrationDoneForUid = null;
  var migrationDoneMem = {}; // decisão por UID (localStorage pode falhar)
  var lastSyncedAt = 0;      // Date.now() da última confirmação da nuvem
  var cloudHasDoc = false;   // já existe documento deste usuário na nuvem?
  /* Consentimento para enviar: só vira true quando o usuário decidiu
     (enviar, mesclar, usar nuvem, ou quando não havia nada a decidir) —
     "Decidir depois" NÃO autoriza envio: sem isso, a primeira edição
     depois do "depois" subiria tudo sozinha, furando a escolha dele. */
  var cloudUploadAllowed = false;
  var migrationResolved = false; // a migração terminou (qualquer decisão)?
  var migrationPromise = null;   // migração em andamento (evita duplicar)

  /* ------------------------------------------------------------------ */
  /* 3. Utilitários pequenos                                              */
  /* ------------------------------------------------------------------ */
  function $(id) { return document.getElementById(id); }

  function toast(msg) {
    if (typeof window.toast === "function") { window.toast(msg); return; }
    var el = $("toast");
    if (el) { el.textContent = msg; el.classList.add("on"); }
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* ID do aparelho: tenta o localStorage; se ele falhar (caso do Mateus),
     usa um id em memória persistido no IndexedDB (idbPut/idbGet do
     planner). Sem isso, todos os aparelhos sem localStorage viram
     "dev-desconhecido" e passam a ignorar as escritas uns dos outros. */
  var deviceIdMem = null;
  var deviceIdEphemeral = false;
  function getDeviceId() {
    if (deviceIdMem) return deviceIdMem;
    try {
      var id = localStorage.getItem(LS_DEVICE_KEY);
      if (!id) {
        id = "dev-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
        localStorage.setItem(LS_DEVICE_KEY, id);
      }
      deviceIdMem = id; deviceIdEphemeral = false;
      return id;
    } catch (e) { /* localStorage indisponível: cai para o id efêmero abaixo */ }
    deviceIdMem = "dev-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    deviceIdEphemeral = true;
    if (typeof window.idbPut === "function") {
      try { window.idbPut("device-id", deviceIdMem); } catch (e2) {}
    }
    return deviceIdMem;
  }

  function restoreDeviceIdFromIdb() {
    if (typeof window.idbGet !== "function") return;
    try {
      window.idbGet("device-id").then(function (v) {
        /* Só adota o id guardado se o atual for efêmero (ou não existir):
           um id de localStorage válido nunca é trocado. */
        if (v && typeof v === "string" && (deviceIdEphemeral || !deviceIdMem)) {
          deviceIdMem = v; deviceIdEphemeral = false;
        }
      }).catch(function () {});
    } catch (e) {}
  }

  /* ------------------------------------------------------------------ */
  /* Diagnóstico do login + persistência da sessão (ver §7 e §5).         */
  /* ------------------------------------------------------------------ */
  function recordLoginDiag(patch) {
    var d = loginDiag || {};
    if (patch) {
      Object.keys(patch).forEach(function (k) { d[k] = patch[k]; });
    }
    d.at = new Date().toISOString();
    d.persistence = authPersistence;
    if (storageProbe) d.storage = storageProbe;
    loginDiag = d;
    try { localStorage.setItem(LS_LOGIN_DIAG_KEY, JSON.stringify(d)); } catch (e) {}
    if (typeof window.idbPut === "function") {
      try { window.idbPut("login-diag", d); } catch (e2) {}
    }
    updateSyncUI();
  }

  function restoreLoginDiag() {
    try {
      var raw = localStorage.getItem(LS_LOGIN_DIAG_KEY);
      if (raw) { loginDiag = JSON.parse(raw); return; }
    } catch (e) {}
    if (typeof window.idbGet === "function") {
      try {
        window.idbGet("login-diag").then(function (v) {
          if (v && typeof v === "object") { loginDiag = v; updateSyncUI(); }
        }).catch(function () {});
      } catch (e2) {}
    }
  }

  /* ---------------------------------------------------------------- */
  /* Medição REAL do armazenamento (nunca palpite).                    */
  /* O diagnóstico antigo escrevia "(armazenamento bloqueado)" quando */
  /* a volta do redirect vinha vazia — mas o armazenamento do planner */
  /* funcionava (0,90 MB guardados no celular do Mateus). A partir    */
  /* daqui, o módulo testa de verdade: escreve, lê e apaga um valor   */
  /* em localStorage, sessionStorage e IndexedDB, e guarda o resultado */
  /* em storageProbe (que vai para o diagnóstico). Sem isso, um erro   */
  /* do fluxo de redirect seria lido como "armazenamento bloqueado".   */
  /* ---------------------------------------------------------------- */
  function probeWebStorage(store) {
    try {
      if (!store) return false;
      var k = "__planner2027_probe__";
      store.setItem(k, "1");
      var ok = store.getItem(k) === "1";
      store.removeItem(k);
      return ok;
    } catch (e) { return false; }
  }

  function probeIndexedDB() {
    return new Promise(function (resolve) {
      var done = false;
      var timer = setTimeout(function () { if (!done) { done = true; resolve(false); } }, 1500);
      try {
        if (!window.indexedDB || typeof window.indexedDB.open !== "function") {
          clearTimeout(timer); resolve(false); return;
        }
        var req = window.indexedDB.open("planner-2027-probe", 1);
        req.onupgradeneeded = function () {
          try { req.result.createObjectStore("probe"); } catch (e) {}
        };
        req.onsuccess = function () {
          try {
            var db = req.result;
            var tx = db.transaction("probe", "readwrite");
            var store = tx.objectStore("probe");
            var put = store.put(1, "teste");
            put.onsuccess = function () {
              var get = store.get("teste");
              get.onsuccess = function () {
                clearTimeout(timer);
                if (!done) { done = true; try { db.close(); } catch (e2) {} resolve(get.result === 1); }
              };
              get.onerror = function () { clearTimeout(timer); if (!done) { done = true; resolve(false); } };
            };
            put.onerror = function () { clearTimeout(timer); if (!done) { done = true; resolve(false); } };
          } catch (e) { clearTimeout(timer); if (!done) { done = true; resolve(false); } }
        };
        req.onerror = function () { clearTimeout(timer); if (!done) { done = true; resolve(false); } };
        req.onblocked = function () { clearTimeout(timer); if (!done) { done = true; resolve(false); } };
      } catch (e) { clearTimeout(timer); if (!done) { done = true; resolve(false); } }
    });
  }

  var storageProbePromise = null;
  function measureStorage() {
    if (storageProbePromise) return storageProbePromise;
    storageProbePromise = probeIndexedDB().then(function (idbOk) {
      storageProbe = {
        localStorage: probeWebStorage(window.localStorage),
        sessionStorage: probeWebStorage(window.sessionStorage),
        indexedDB: idbOk,
        at: new Date().toISOString()
      };
      return storageProbe;
    });
    return storageProbePromise;
  }

  function storageProbeText(p) {
    if (!p) return "Armazenamento ainda não medido.";
    function mark(v) { return v ? "OK" : "falhou"; }
    return "Armazenamento medido: localStorage " + mark(p.localStorage) +
      ", sessionStorage " + mark(p.sessionStorage) + ", IndexedDB " + mark(p.indexedDB) + ".";
  }

  /* Tenta LOCAL, cai para SESSION, cai para memória (NONE). Devolve o
     nível que realmente grudou. Sem setPersistence no SDK mockado
     (testes), assume o padrão LOCAL do Firebase. */
  function ensureAuthPersistence() {
    if (authPersistencePromise) return authPersistencePromise;
    authPersistencePromise = new Promise(function (resolve) {
      if (!auth || typeof auth.setPersistence !== "function" ||
          !window.firebase.auth || !window.firebase.auth.Auth ||
          !window.firebase.auth.Auth.Persistence) {
        authPersistence = "local"; // SDK padrão (ou mock de teste)
        resolve("local");
        return;
      }
      var P = window.firebase.auth.Auth.Persistence;
      var levels = [
        { name: "local", value: P.LOCAL },
        { name: "session", value: P.SESSION },
        { name: "memoria", value: P.NONE }
      ];
      var chain = Promise.resolve(null);
      levels.forEach(function (lv) {
        chain = chain.then(function (ok) {
          if (ok) return ok;
          return auth.setPersistence(lv.value).then(function () { return lv.name; })
            .catch(function () { return null; });
        });
      });
      chain.then(function (ok) {
        authPersistence = ok || "indisponivel";
        resolve(authPersistence);
      });
    });
    return authPersistencePromise;
  }

  /* Marcador "saí para o Google e ainda não voltei": prova que houve um
     redirect, para a volta sem sessão não ser confundida com "nunca
     tentou entrar". Vai para localStorage E IndexedDB (o primeiro falha
     no celular do Mateus). */
  function markRedirectPending() {
    var v = { at: Date.now(), kind: "redirect" };
    try { localStorage.setItem(LS_REDIRECT_PENDING_KEY, JSON.stringify(v)); } catch (e) {}
    if (typeof window.idbPut === "function") {
      try { window.idbPut("redirect-pendente", v); } catch (e2) {}
    }
  }
  function clearRedirectPending() {
    try { localStorage.removeItem(LS_REDIRECT_PENDING_KEY); } catch (e) {}
    if (typeof window.idbPut === "function") {
      try { window.idbPut("redirect-pendente", null); } catch (e2) {}
    }
  }
  function readRedirectPendingAsync() {
    var lsFailed = false;
    try {
      var raw = localStorage.getItem(LS_REDIRECT_PENDING_KEY);
      if (raw) return Promise.resolve(JSON.parse(raw));
    } catch (e) { lsFailed = true; }
    /* localStorage funciona e não há marcador: não houve redirect — não
       precisa consultar o IndexedDB (evita até 1 s de atraso no
       carregamento e na escuta do login). Só com o localStorage quebrado
       o marcador pode estar só no IndexedDB. */
    if (!lsFailed) return Promise.resolve(null);
    if (typeof window.idbGet !== "function") return Promise.resolve(null);
    var timeout = new Promise(function (res) { setTimeout(function () { res(null); }, 1000); });
    return Promise.race([window.idbGet("redirect-pendente").catch(function () { return null; }), timeout]);
  }

  function friendlyAuthError(code, err) {
    if (code === "auth/unauthorized-domain") return "Este domínio não está autorizado no Firebase (domínios autorizados).";
    if (code === "auth/operation-not-supported-in-this-environment") return "Este navegador não suporta o login do Google aqui.";
    if (code === "auth/web-storage-unsupported") return "O armazenamento deste navegador está bloqueado — o login não consegue gravar a sessão.";
    if (code === "auth/popup-blocked") return "O popup do login foi bloqueado pelo navegador.";
    if (code === "auth/popup-closed-by-user") return "Você fechou a janela do login antes de terminar.";
    if (code === "auth/cancelled-popup-request") return "O login foi cancelado.";
    if (code === "auth/network-request-failed") return "Sem internet para falar com o Google agora.";
    if (err && err.message) return err.message;
    return "Não consegui entrar com o Google.";
  }

  /* ------------------------------------------------------------------ */
  /* 4. "Está configurado?" — sem config válida, nada quebra.             */
  /* ------------------------------------------------------------------ */
  function isConfigured() {
    var c = FIREBASE_CONFIG;
    if (!c) return false;
    var fields = ["apiKey", "authDomain", "projectId", "storageBucket", "messagingSenderId", "appId"];
    for (var i = 0; i < fields.length; i++) {
      var v = c[fields[i]];
      if (!v || typeof v !== "string") return false;
      if (v.indexOf("COLE_AQUI") === 0) return false;
    }
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* 5. Carregamento do SDK (só quando configurado)                       */
  /* ------------------------------------------------------------------ */
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src; s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error("Falha ao carregar " + src)); };
      document.head.appendChild(s);
    });
  }

  function ensureSdk() {
    if (window.firebase && window.firebase.apps && window.firebase.apps.length) {
      return Promise.resolve();
    }
    if (window.firebase && window.firebase.initializeApp) return Promise.resolve();
    return loadScript(FIREBASE_CDN + "firebase-app-compat.js")
      .then(function () { return loadScript(FIREBASE_CDN + "firebase-auth-compat.js"); })
      .then(function () { return loadScript(FIREBASE_CDN + "firebase-firestore-compat.js"); });
  }

  function initFirebase() {
    if (!isConfigured()) { setStatus("not-configured"); return Promise.resolve(false); }
    return ensureSdk().then(function () {
      if (!window.firebase.apps.length) {
        firebaseApp = window.firebase.initializeApp(FIREBASE_CONFIG);
      } else {
        firebaseApp = window.firebase.app();
      }
      auth = window.firebase.auth();
      db = window.firebase.firestore();
      /* Persistência offline: o Firestore guarda uma cópia local e
         sincroniza quando a internet voltar. Se outro app/aberto em outra
         aba já estiver com persistência, o erro é esperado e ignorado. */
      db.enablePersistence({ synchronizeTabs: true }).catch(function (err) {
        /* failed-precondition = outra aba já tem persistência;
           unimplemented = navegador sem suporte. Nos dois casos o
           planner segue funcionando; só perde o cache offline. */
        if (err && err.code !== "failed-precondition" && err.code !== "unimplemented") {
          setStatus("error", "Não consegui ativar o modo offline.");
        }
      });
      /* 1) Descobre onde a sessão consegue ser gravada (LOCAL → SESSION
         → memória) e MEDE o armazenamento de verdade (localStorage,
         sessionStorage, IndexedDB) — o diagnóstico registra o medido,
         nunca um palpite. 2) Lê o marcador de redirect (o Google
         devolveu?). 3) Só então escuta o login e trata o resultado do
         redirect — antes o erro era engolido e a volta sem sessão
         parecia "nunca tentou entrar". */
      return Promise.all([ensureAuthPersistence(), measureStorage()]).then(function () {
        return readRedirectPendingAsync();
      }).then(function (redirectPending) {
        auth.onAuthStateChanged(onAuthChanged);
        return auth.getRedirectResult().then(function (res) {
          if (res && res.user) {
            recordLoginDiag({ kind: "redirect", result: "ok", user: res.user.email || res.user.displayName || "", error: "" });
            clearRedirectPending();
          } else if (redirectPending) {
            /* A volta do redirect veio vazia: sem usuário E sem erro.
               Isso NÃO prova "armazenamento bloqueado" — o diagnóstico
               registra o fato medido (getRedirectResult vazio + o teste
               real de escrita). O login por popup (primeira tentativa
               agora) não passa por essa volta. */
            var probeTxt = storageProbeText(storageProbe);
            recordLoginDiag({ kind: "redirect", result: "sessao-nao-persistiu", user: "",
              error: "A volta do login veio vazia (getRedirectResult sem usuário e sem erro). " + probeTxt });
            clearRedirectPending();
            setStatus("error", "O login voltou sem sessão. " + probeTxt + " Veja o diagnóstico em Ajustes.");
          }
        }).catch(function (err) {
          var code = (err && err.code) || "";
          var msg = friendlyAuthError(code, err);
          recordLoginDiag({ kind: "redirect", result: "falhou", user: "", error: (code ? code + " — " : "") + msg });
          if (redirectPending) {
            clearRedirectPending();
            setStatus("error", msg);
          }
        }).then(function () { return true; });
      });
    }).catch(function (err) {
      setStatus("error", "Não consegui carregar o Firebase. O planner segue local.");
      return false;
    });
  }

  /* ------------------------------------------------------------------ */
  /* 6. Status (o que a UI mostra)                                        */
  /* ------------------------------------------------------------------ */
  var STATUS_TEXT = {
    "not-configured": { label: "Sincronização não configurada", detail: "O planner está só neste aparelho. Veja FIREBASE_SETUP.md para ligar." },
    "logged-out": { label: "Sincronização desligada", detail: "Entre com o Google para ver o planner em todos os aparelhos." },
    "synced": { label: "Sincronizado ✓", detail: "Seus dados estão salvos na nuvem e atualizam em todos os aparelhos." },
    "syncing": { label: "Sincronizando…", detail: "Enviando suas últimas mudanças para a nuvem." },
    "offline": { label: "Offline — sincroniza quando voltar", detail: "Sem internet agora. Tudo continua salvo neste aparelho e sobe sozinho quando voltar." },
    "awaiting-first-sync": { label: "Logado — nada enviado ainda", detail: "Você entrou com o Google, mas ainda não há nada seu na nuvem. Toque em Enviar agora." },
    "error": { label: "Erro ao sincronizar", detail: "Não consegui falar com a nuvem. Seus dados continuam salvos neste aparelho." }
  };

  function setStatus(status, errorDetail) {
    syncStatus = status;
    syncError = errorDetail || "";
    updateSyncUI();
    if (typeof window.renderSyncStatus === "function") { /* gancho opcional */ }
  }

  function currentStatusText() {
    var t = STATUS_TEXT[syncStatus] || STATUS_TEXT["logged-out"];
    return { status: syncStatus, label: t.label, detail: syncError || t.detail };
  }

  /* ------------------------------------------------------------------ */
  /* 7. Login / logout                                                     */
  /* ------------------------------------------------------------------ */
  function login() {
    if (!isConfigured()) {
      toast("A sincronização ainda não foi configurada. Veja FIREBASE_SETUP.md.");
      return;
    }
    if (!auth) { toast("O Firebase ainda está carregando — tente de novo em instantes."); return; }
    /* A escolha redirect/popup depende de onde a sessão consegue ser
       gravada — espera a detecção terminar (na prática já terminou no
       carregamento da página). */
    (authPersistencePromise || Promise.resolve()).then(function () {
      doLogin(new window.firebase.auth.GoogleAuthProvider());
    });
  }

  function doLogin(provider) {
    setStatus("syncing");
    /* Popup PRIMEIRO em todo aparelho: o popup não recarrega a página,
       então a sessão não pode se perder na volta de um redirect. Foi o
       que acontecia no celular do Mateus — o Google confirmava, a
       página recarregava e a sessão sumia, nos dois navegadores e com
       cookies liberados. Se o popup falhar, signInPopup cai para o
       redirect (quando a sessão puder ser gravada). */
    var warn = "";
    if (authPersistence === "memoria" || authPersistence === "indisponivel") {
      warn = "Sem armazenamento para guardar a sessão — entrando por popup; a sessão só dura enquanto esta aba estiver aberta.";
    }
    recordLoginDiag({ kind: "popup", result: "tentando", user: "", error: warn });
    signInPopup(provider);
  }

  function signInPopup(provider) {
    auth.signInWithPopup(provider).then(function (res) {
      /* Sucesso: o onAuthStateChanged confirma o login e registra o
         diagnóstico "ok". Registra aqui também, caso o evento demore. */
      if (res && res.user) {
        recordLoginDiag({ kind: "popup", result: "ok", user: res.user.email || res.user.displayName || "", error: "" });
      }
    }).catch(function (err) {
      var code = (err && err.code) || "";
      if (code === "auth/unauthorized-domain") {
        /* Domínio não autorizado: o redirect falharia igual — não há
           para onde cair. */
        recordLoginDiag({ kind: "popup", result: "falhou", user: "", error: code + " — Este domínio não está autorizado no Firebase (domínios autorizados)." });
        setStatus("error", "Este domínio não está autorizado no Firebase (domínios autorizados).");
        toast("Domínio não autorizado no Firebase. Veja FIREBASE_SETUP.md.");
        return;
      }
      /* Popup não abriu, foi fechado ou não é suportado aqui: cai para
         o redirect, que precisa de sessão gravável (LOCAL ou SESSION).
         Sem sessão gravável, não há para onde cair — mostra o erro
         real do popup, com o código. */
      if (authPersistence === "local" || authPersistence === "session") {
        recordLoginDiag({ kind: "popup-redirect", result: "tentando", user: "",
          error: "Popup não abriu (" + (code || "sem código") + ") — tentando pelo redirect." });
        markRedirectPending();
        auth.signInWithRedirect(provider).catch(function (err2) {
          clearRedirectPending();
          var msg2 = friendlyAuthError(err2 && err2.code, err2);
          recordLoginDiag({ kind: "redirect", result: "falhou", user: "", error: ((err2 && err2.code) ? err2.code + " — " : "") + msg2 });
          setStatus("error", msg2);
        });
        return;
      }
      var msg = friendlyAuthError(code, err);
      recordLoginDiag({ kind: "popup", result: "falhou", user: "", error: (code ? code + " — " : "") + msg });
      setStatus("error", msg);
    });
  }

  function logout() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    /* Envia o que ainda estiver pendente antes de sair, sem travar a saída. */
    if (pendingLocal) { try { flushCloudSave(); } catch (e) {} }
    stopListening();
    if (auth) {
      auth.signOut().catch(function () { /* sair localmente já basta */ });
    }
    currentUser = null;
    pendingLocal = false;
    cloudHasDoc = false;
    lastSyncedAt = 0;
    cloudUploadAllowed = false;
    migrationResolved = false;
    setStatus("logged-out");
    toast("Você saiu da sincronização. O planner continua salvo neste aparelho.");
    if (typeof window.render === "function") window.render();
  }

  /* ------------------------------------------------------------------ */
  /* 8. O documento no Firestore                                         */
  /* ------------------------------------------------------------------ */
  function docRef() {
    if (!db || !currentUser) return null;
    return db.collection("planners").doc(currentUser.uid);
  }

  /* Envelope gravado no Firestore. `state` é o state inteiro do planner. */
  function buildCloudDoc() {
    return {
      app: (typeof window.APP_ID !== "undefined" ? window.APP_ID : "planner-2027"),
      formatVersion: (typeof window.FORMAT_VERSION !== "undefined" ? window.FORMAT_VERSION : 1),
      updatedAt: window.firebase.firestore.FieldValue.serverTimestamp(),
      updatedByDevice: getDeviceId(),
      state: JSON.parse(JSON.stringify(window.state || {}))
    };
  }

  function writeCloudDoc() {
    var ref = docRef();
    if (!ref) return Promise.reject(new Error("sem usuário"));
    return ref.set(buildCloudDoc(), { merge: true });
  }

  /* Guarda uma cópia de segurança local ANTES de qualquer operação que
     possa substituir dados (nuvem ou deste aparelho). Tenta o
     localStorage e, se ele falhar, o IndexedDB (idbPutState do planner
     guarda o state atual — que é o dado a preservar aqui). */
  function backupLocal(reason) {
    var ok = false;
    try {
      localStorage.setItem(LS_CLOUD_BACKUP_KEY, JSON.stringify({
        app: (typeof window.APP_ID !== "undefined" ? window.APP_ID : "planner-2027"),
        formatVersion: (typeof window.FORMAT_VERSION !== "undefined" ? window.FORMAT_VERSION : 1),
        savedAt: new Date().toISOString(),
        reason: reason,
        state: window.state
      }));
      ok = true;
    } catch (e) { ok = false; }
    if (typeof window.idbPutState === "function") {
      try { window.idbPutState(); } catch (e2) {}
    }
    return ok;
  }

  function markSynced() { lastSyncedAt = Date.now(); }

  /* ------------------------------------------------------------------ */
  /* 9. O planner tem dados locais? (para decidir a migração)             */
  /*    "Vazio" = estado fresco: sem dias, sem metas, sem finanças, sem   */
  /*    nome, metas diárias padrão, reserva zerada, sem livro e sem       */
  /*    dias sem álcool. Os 6 hábitos padrão NÃO contam como "dados".     */
  /* ------------------------------------------------------------------ */
  function hasLocalData(st) {
    if (!st || typeof st !== "object") return false;
    if (st.name) return true;
    /* Um dia só conta como "dados" se tiver conteúdo de verdade: o
       render da Hoje cria a entrada do dia atual vazia (água 0, sem
       tarefas) só por exibir a tela — sem este filtro, todo usuário novo
       cairia no diálogo de "enviar dados" sem ter nada para enviar, e
       o download automático da nuvem nunca aconteceria. */
    var days = st.days || {};
    var dayKeys = Object.keys(days);
    for (var i = 0; i < dayKeys.length; i++) {
      var d = days[dayKeys[i]] || {};
      if ((d.tasks || []).length) return true;
      if ((d.habitsDone || []).length) return true;
      if (d.water || d.sleep || d.protein || d.focus || d.pages) return true;
      if (d.workout) return true;
      if (d.close) return true;
    }
    if ((st.goals || []).length) return true;
    if ((st.finance || []).length) return true;
    if (st.alcoholFree) return true;
    if (st.book && (st.book.title || st.book.page)) return true;
    if (st.reserve && (st.reserve.saved || (st.reserve.goal && st.reserve.goal !== 10000))) return true;
    var t = st.targets || {};
    if (t.water !== 2000 || t.sleep !== 8 || t.protein !== 120 ||
        t.focus !== 120 || t.pages !== 10 || t.workoutsWeek !== 4) return true;
    if (Object.keys(st.reviews || {}).length) return true;
    return false;
  }

  function sameState(a, b) {
    try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return false; }
  }

  /* Decisão pura de migração (testável sem Firebase — ver TEST_PLAN.md):
     - cloud null + local vazio  -> "create-empty" (nada a decidir)
     - cloud null + local com dados -> "ask-upload" (perguntar se envia)
     - cloud + local vazio      -> "download-cloud" (baixar direto, nada a perder)
     - cloud + local com dados, iguais -> "nothing"
     - cloud + local com dados, diferentes -> "ask-choose" (3 opções) */
  function decideMigration(localHasData, cloudDoc) {
    if (!cloudDoc) return localHasData ? "ask-upload" : "create-empty";
    if (!localHasData) return "download-cloud";
    if (sameState(cloudDoc.state, window.state)) return "nothing";
    return "ask-choose";
  }

  function migrationKey(uid) { return LS_MIGRATED_PREFIX + uid; }

  /* Decisão guardada: "1" (legado, de quando só havia flag), "upload",
     "merge", "use-cloud", "later", "create-empty", "download-cloud" ou
     "nothing". null = nunca decidiu. */
  function storedMigrationDecision(uid) {
    if (migrationDoneMem[uid]) return migrationDoneMem[uid];
    try { var v = localStorage.getItem(migrationKey(uid)); if (v) return v; } catch (e) {}
    return null;
  }

  function migrationAlreadyDone(uid) {
    return storedMigrationDecision(uid) !== null;
  }

  function markMigrationDone(uid, decision) {
    migrationDoneForUid = uid;
    var d = decision || "1";
    migrationDoneMem[uid] = d;
    try { localStorage.setItem(migrationKey(uid), d); } catch (e) {}
    if (typeof window.idbPut === "function") {
      try { window.idbPut(migrationKey(uid), d); } catch (e2) {}
    }
  }

  /* ------------------------------------------------------------------ */
  /* 10. Mudança de login: migração + escuta em tempo real                */
  /* ------------------------------------------------------------------ */
  function onAuthChanged(user) {
    currentUser = user || null;
    stopListening();
    pendingLocal = false;
    cloudUploadAllowed = false;
    migrationResolved = false;
    if (!user) {
      /* A volta de um redirect falho já registrou erro + diagnóstico:
         o disparo inicial de null não pode apagar esse erro e voltar
         para "desligada" como se nada tivesse acontecido. */
      if (loginDiag && (loginDiag.result === "falhou" || loginDiag.result === "sessao-nao-persistiu")) {
        var ageMs = Date.now() - new Date(loginDiag.at || 0).getTime();
        if (ageMs < 60000 && syncStatus === "error") { updateSyncUI(); return; }
      }
      setStatus("logged-out"); updateSyncUI(); return;
    }
    recordLoginDiag({ kind: loginDiag && loginDiag.kind ? loginDiag.kind : "login", result: "ok", user: user.email || user.displayName || "", error: "" });
    setStatus("syncing");
    updateSyncUI();
    /* Migração (uma vez por usuário/aparelho) e depois a escuta contínua. */
    migrateIfNeeded()
      .then(function () { startListening(); })
      .catch(function () { startListening(); }); // mesmo com erro, escuta
  }

  /* Uma migração por vez: chamadas repetidas (login + voltar online)
     devolvem a mesma promise em vez de abrir o diálogo duas vezes. */
  function migrateIfNeeded() {
    if (migrationPromise) return migrationPromise;
    migrationPromise = doMigrate().then(function (v) { migrationPromise = null; return v; },
      function (e) { migrationPromise = null; throw e; });
    return migrationPromise;
  }

  function doMigrate() {
    var ref = docRef();
    if (!ref) return Promise.resolve();
    if (migrationAlreadyDone(currentUser.uid)) {
      /* Decisão de uma sessão anterior: só "later" segue sem autorizar
         envio automático (o usuário ainda não decidiu). */
      cloudUploadAllowed = storedMigrationDecision(currentUser.uid) !== "later";
      migrationResolved = true;
      return Promise.resolve();
    }
    /* Com o localStorage quebrado a flag some a cada recarregada e o
       diálogo voltaria sempre: confere o IndexedDB antes de perguntar. */
    var checkIdb = (typeof window.idbGet === "function")
      ? window.idbGet(migrationKey(currentUser.uid)).then(function (v) {
          if (v) { migrationDoneMem[currentUser.uid] = v; return v; }
          return null;
        }).catch(function () { return null; })
      : Promise.resolve(null);
    return checkIdb.then(function (storedDecision) {
      if (storedDecision) {
        cloudUploadAllowed = storedDecision !== "later";
        migrationResolved = true;
        return;
      }
      return ref.get().then(function (snap) {
      var cloudDoc = snap.exists ? snap.data() : null;
      if (snap.exists) cloudHasDoc = true;
      var decision = decideMigration(hasLocalData(window.state), cloudDoc);
      if (decision === "create-empty" || decision === "nothing") {
        markMigrationDone(currentUser.uid, decision);
        cloudUploadAllowed = true;
        migrationResolved = true;
        return;
      }
      if (decision === "download-cloud") {
        applyRemoteState(cloudDoc.state, cloudDoc);
        markMigrationDone(currentUser.uid, decision);
        cloudUploadAllowed = true;
        migrationResolved = true;
        toast("Seus dados da nuvem foram carregados ✓");
        return;
      }
      /* "ask-upload" ou "ask-choose": NADA acontece sem a escolha do
         usuário. O diálogo fica aberto até ele decidir; a escuta em tempo
         real só começa depois (onAuthChanged chama startListening no
         .then — e openMigrationDialog resolve a promise ao decidir). */
      return new Promise(function (resolve) {
        openMigrationDialog(decision, cloudDoc, function (d) {
          markMigrationDone(currentUser.uid, d || "1");
          cloudUploadAllowed = (d !== "later");
          migrationResolved = true;
          resolve();
        });
      });
      }).catch(function () {
      /* Sem rede na primeira entrada: não trava nada. A migração será
         tentada de novo no próximo login (ou quando voltar online);
         a escuta cobre o resto. */
      return;
      });
    });
  }

  /* As 3 escolhas do diálogo (e a de "enviar" quando só há dado local).
     Todas guardam cópia de segurança antes de substituir qualquer lado. */
  function migrationUseCloud(cloudDoc, done) {
    backupLocal("antes-usar-nuvem");
    applyRemoteState(cloudDoc.state, cloudDoc);
    toast("Usando os dados da nuvem ✓ (seus dados de antes ficaram guardados neste aparelho)");
    if (done) done("use-cloud");
  }

  function migrationMerge(cloudDoc, done) {
    backupLocal("antes-mesclar-nuvem");
    /* Mesclar É consentimento para sincronizar: autoriza o envio ANTES
       de salvar, senão o save() daqui não marcaria nada como pendente e
       o snapshot inicial da escuta (que começa logo depois, com o
       documento antigo da nuvem) sobrescreveria o resultado mesclado. */
    cloudUploadAllowed = true;
    migrationResolved = true;
    if (typeof window.mergeState === "function") {
      applyingRemote = true;
      try { window.mergeState(cloudDoc.state || {}); } finally { applyingRemote = false; }
      /* O merge muda o state local: salva local e agenda o envio do
         resultado mesclado para a nuvem. */
      if (typeof window.save === "function") window.save();
      scheduleCloudSave();
      if (typeof window.render === "function") window.render();
      toast("Dados mesclados ✓ Nada foi apagado dos dois lados.");
    } else {
      /* Sem mergeState (integração incompleta): não inventa merge. */
      migrationUseCloud(cloudDoc, done);
      return;
    }
    if (done) done("merge");
  }

  function migrationUploadLocal(done) {
    backupLocal("antes-enviar-local");
    writeCloudDoc().then(function () {
      try { lastSentJSON = JSON.stringify(window.state); } catch (e) {}
      cloudHasDoc = true;
      markSynced();
      setStatus("synced");
      toast("Seus dados deste aparelho foram enviados para a nuvem ✓");
      if (done) done("upload");
    }).catch(function () {
      setStatus("error", "Não consegui enviar seus dados. Tente de novo.");
      if (done) done("upload");
    });
  }

  /* ------------------------------------------------------------------ */
  /* 11. Tempo real (onSnapshot)                                           */
  /* ------------------------------------------------------------------ */
  /* Redesenho após atualização remota, sem piscar (30/12/2026):
     render() recria o #main inteiro, rola para o topo e repete a
     animação de entrada (.view, 0.25s) — a tela pisca como se
     recarregasse quando o outro aparelho muda algo. Quando só os
     números da Hoje mudaram, atualiza em vigor (sem recriar nada);
     senão, re-render mantendo a rolagem e sem animação. `beforeJSON`
     é o JSON do state de antes da aplicação remota. */
  function stableJSON(v) {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map(stableJSON).join(",") + "]";
    return "{" + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ":" + stableJSON(v[k]); }).join(",") + "}";
  }
  function onlyMetricsChanged(beforeJSON) {
    try {
      var before = JSON.parse(beforeJSON || "null");
      var after = window.state;
      if (!before || !after) return false;
      var iso = (window.ui && window.ui.date) || null;
      if (!iso) return false;
      var b = JSON.parse(JSON.stringify(before));
      var a = JSON.parse(JSON.stringify(after));
      var fields = ["water", "sleep", "protein", "focus", "pages", "workout"];
      if (b.days && b.days[iso]) fields.forEach(function (f) { delete b.days[iso][f]; });
      if (a.days && a.days[iso]) fields.forEach(function (f) { delete a.days[iso][f]; });
      return stableJSON(b) === stableJSON(a);
    } catch (e) { return false; }
  }
  function renderRemote(beforeJSON) {
    if (onlyMetricsChanged(beforeJSON)) {
      try { if (typeof window.refreshHojeLive === "function" && window.refreshHojeLive()) return; } catch (e) {}
    }
    if (typeof window.rerenderKeepScroll === "function") {
      try { window.rerenderKeepScroll(); return; } catch (e) {}
    }
    if (typeof window.render === "function") window.render();
  }
  function startListening() {
    var ref = docRef();
    if (!ref) return;
    stopListening();
    unsubscribeSnapshot = ref.onSnapshot(function (snap) {
      if (!snap.exists) {
        /* Sem documento na nuvem: antes o código retornava sem mudar o
           status e ele ficava preso em "Sincronizando…" para sempre
           (caso de quem fechou o diálogo de migração com "Decidir
           depois"). Agora o status reflete a realidade: logado, mas
           nada enviado — com botão "Enviar agora". */
        cloudHasDoc = false;
        if (pendingLocal) { scheduleCloudSave(); return; }
        setStatus("awaiting-first-sync");
        return;
      }
      cloudHasDoc = true;
      var data = snap.data() || {};
      if (!data.state || typeof data.state !== "object") return;
      /* Mudança feita por ESTE aparelho (eco do nosso próprio envio):
         ignora — o state local já é esse. */
      if (data.updatedByDevice && data.updatedByDevice === getDeviceId()) {
        lastCloudStateJSON = JSON.stringify(data.state);
        lastSentJSON = lastCloudStateJSON; // confirma: a nuvem tem o que enviamos
        if (data.updatedAt && data.updatedAt.toMillis) {
          lastAppliedRemoteAt = data.updatedAt.toMillis();
        }
        markSynced();
        setStatus(pendingLocal ? "syncing" : "synced");
        return;
      }
      /* Conflito honesto: "última escrita vence" é o limite deste desenho
         (não há sincronização por campo). Mas se este aparelho tem edições
         locais ainda não enviadas, sobrescrever seria apagar trabalho:
         nesse caso MESCLA em vez de substituir. */
      if (pendingLocal) {
        if (typeof window.mergeState === "function") {
          var beforeJSON = "";
          try { beforeJSON = JSON.stringify(window.state); } catch (e) {}
          applyingRemote = true;
          try { window.mergeState(data.state); } finally { applyingRemote = false; }
          if (typeof window.save === "function") window.save();
          scheduleCloudSave(); // envia o resultado mesclado
          renderRemote(beforeJSON);
          toast("Mudança de outro aparelho mesclada com as suas ✓");
        } else {
          applyRemoteState(data.state, data);
          toast("Seus dados foram atualizados com os de outro aparelho.");
        }
        return;
      }
      applyRemoteState(data.state, data);
    }, function () {
      setStatus("error", "Perdi a conexão com a nuvem. Tentando de novo…");
    });
  }

  function stopListening() {
    if (unsubscribeSnapshot) { try { unsubscribeSnapshot(); } catch (e) {} unsubscribeSnapshot = null; }
  }

  /* Aplica o state remoto ao planner, com a trava anti-eco: enquanto
     applyingRemote for true, onLocalSave() não agenda envio à nuvem. */
  function applyRemoteState(remoteState, cloudDoc) {
    if (!remoteState || typeof remoteState !== "object") return;
    var beforeJSON = "";
    try { beforeJSON = JSON.stringify(window.state); } catch (e) {}
    applyingRemote = true;
    try {
      var fresh = (typeof window.freshState === "function") ? window.freshState() : {};
      window.state = Object.assign(fresh, JSON.parse(JSON.stringify(remoteState)));
      lastCloudStateJSON = JSON.stringify(remoteState);
      lastSentJSON = lastCloudStateJSON; // a nuvem já tem este conteúdo
      if (cloudDoc && cloudDoc.updatedAt && cloudDoc.updatedAt.toMillis) {
        lastAppliedRemoteAt = cloudDoc.updatedAt.toMillis();
      }
      pendingLocal = false;
      if (typeof window.save === "function") window.save(); // salva local (sem eco: trava ligada)
      renderRemote(beforeJSON);
    } finally {
      applyingRemote = false;
    }
    cloudHasDoc = true;
    markSynced();
    /* Dado vindo da nuvem: a sincronização está valendo. */
    cloudUploadAllowed = true;
    migrationResolved = true;
    setStatus("synced");
  }

  /* ------------------------------------------------------------------ */
  /* 12. Gancho em save() — edição local vira envio com debounce          */
  /*     Integração: chamar PlannerSync.onLocalSave() dentro de save(),   */
  /*     logo depois do localStorage.setItem (ver INTEGRATION.md).         */
  /* ------------------------------------------------------------------ */
  function onLocalSave() {
    if (applyingRemote) return;      // dado remoto sendo aplicado: não é edição
    if (!currentUser || !db) return; // sem login: planner segue 100% local
    if (!cloudUploadAllowed) return; // migração pendente ou "Decidir depois": nada sobe sozinho
    /* Planner vazio e sem documento na nuvem: não há nada para enviar —
       sem isso, o primeiro render depois do login criaria um documento
       vazio e o status pularia de "nada enviado ainda" para "sincronizado"
       sem nenhuma edição. Se já existe documento, o vazio propaga (ex.:
       o usuário apagou tudo de propósito). */
    if (!cloudHasDoc && !hasLocalData(window.state)) return;
    /* render() chama save() a cada render, mesmo sem mudança. Sem este
       guarda, cada render viraria uma escrita na nuvem. Só agenda envio
       quando o conteúdo realmente mudou desde o último envio. */
    var json = "";
    try { json = JSON.stringify(window.state); } catch (e) { return; }
    if (json === lastSentJSON && !pendingLocal) return;
    pendingLocal = true;
    lastLocalEditAt = Date.now();
    scheduleCloudSave();
  }

  function scheduleCloudSave() {
    if (!currentUser || !db || applyingRemote) return;
    if (saveTimer) clearTimeout(saveTimer);
    setStatus(navigator.onLine === false ? "offline" : "syncing");
    saveTimer = setTimeout(flushCloudSave, 800);
  }

  function flushCloudSave() {
    saveTimer = null;
    if (!currentUser || !db || applyingRemote) return;
    if (navigator.onLine === false) { setStatus("offline"); scheduleCloudSave(); return; }
    setStatus("syncing");
    writeCloudDoc().then(function () {
      pendingLocal = false;
      try { lastSentJSON = JSON.stringify(window.state); } catch (e) {}
      cloudHasDoc = true;
      markSynced();
      /* Envio explícito ("Enviar agora" ou edição após consentimento):
         a sincronização está valendo daqui em diante. */
      cloudUploadAllowed = true;
      migrationResolved = true;
      setStatus("synced");
    }).catch(function () {
      setStatus(navigator.onLine === false ? "offline" : "error",
        "Não consegui enviar suas mudanças. Tento de novo na próxima edição.");
      /* Não perde nada: o dado está no localStorage e o próximo save()
         agenda outro envio. */
    });
  }

  /* ------------------------------------------------------------------ */
  /* 13. Diálogos de migração — mesmo padrão visual do planner            */
  /*     (overlay #overlay + .sheet #sheet, botões .btn/.btn primary).    */
  /* ------------------------------------------------------------------ */
  function openMigrationDialog(decision, cloudDoc, done) {
    var sheet = $("sheet"), overlay = $("overlay");
    if (!sheet || !overlay) { if (done) done(); return; } // sem overlay: não trava
    var counts = countState(window.state);
    var cloudCounts = cloudDoc ? countState(cloudDoc.state || {}) : null;
    var head = '<div class="card-head"><h2 style="font-size:1.4rem;font-weight:900">Sincronizar com a nuvem?</h2>' +
      '<button class="icon" data-act="sync-migration-later" aria-label="Decidir depois">×</button></div>';
    var body = "";
    if (decision === "ask-upload") {
      body = '<p class="small">Você entrou com o Google e <b>este aparelho tem dados do planner</b> ' +
        '(' + counts.days + ' dia(s) com dados, ' + counts.tasks + ' tarefa(s), ' + counts.goals + ' meta(s)), ' +
        'mas ainda não há nada seu na nuvem.</p>' +
        '<p class="small muted" style="margin-bottom:14px">Quer enviar os dados deste aparelho para a nuvem? ' +
        'Depois disso eles aparecem em todos os aparelhos em que você entrar.</p>' +
        '<div style="display:grid;gap:8px">' +
        '<button class="btn primary" data-act="sync-upload-local">Enviar meus dados para a nuvem</button>' +
        '<button class="btn ghost" data-act="sync-migration-later">Não enviar agora (continuar só neste aparelho)</button></div>';
    } else {
      body = '<p class="small">Você entrou com o Google e há <b>dados diferentes nos dois lados</b>:</p>' +
        '<div class="import-counts">' +
        '<div><b>' + counts.days + '</b><span>dia(s) neste aparelho</span></div>' +
        '<div><b>' + counts.tasks + '</b><span>tarefa(s) neste aparelho</span></div>' +
        '<div><b>' + (cloudCounts ? cloudCounts.days : 0) + '</b><span>dia(s) na nuvem</span></div>' +
        '<div><b>' + (cloudCounts ? cloudCounts.tasks : 0) + '</b><span>tarefa(s) na nuvem</span></div></div>' +
        '<p class="small muted" style="margin-bottom:14px">Escolha o que fazer. Em qualquer opção, ' +
        'guardo antes uma cópia de segurança dos seus dados atuais neste aparelho.</p>' +
        '<div style="display:grid;gap:8px">' +
        '<button class="btn primary" data-act="sync-merge">Mesclar os dois (recomendado — sem apagar nada)</button>' +
        '<button class="btn" data-act="sync-use-cloud">Usar só os dados da nuvem</button>' +
        '<button class="btn" data-act="sync-upload-local">Usar só os dados deste aparelho</button>' +
        '<button class="btn ghost" data-act="sync-migration-later">Decidir depois</button></div>';
    }
    sheet.innerHTML = head + body;
    overlay.classList.add("on");
    /* Guarda o contexto para os botões (o handler global abaixo usa). */
    pendingMigration = { cloudDoc: cloudDoc, done: done };
  }

  var pendingMigration = null;

  function countState(st) {
    var tasks = 0;
    Object.keys((st && st.days) || {}).forEach(function (ds) {
      tasks += (((st.days[ds] || {}).tasks) || []).length;
    });
    return {
      days: Object.keys((st && st.days) || {}).length,
      tasks: tasks,
      finance: ((st && st.finance) || []).length,
      goals: ((st && st.goals) || []).length
    };
  }

  /* ------------------------------------------------------------------ */
  /* 14. UI — caixa na sidebar + selo na Hoje + bloco em Ajustes        */
  /* ------------------------------------------------------------------ */
  function userLabel() {
    if (!currentUser) return "";
    return currentUser.displayName || currentUser.email || "Você";
  }

  /* Primeiro nome do perfil do Google (displayName); sem nome, a parte
     antes do @ do e-mail. Sem login, devolve "". */
  function firstName() {
    if (!currentUser) return "";
    var n = (currentUser.displayName || "").trim();
    if (n) return n.split(/\s+/)[0];
    var e = (currentUser.email || "").trim();
    if (e) return e.split("@")[0];
    return "";
  }

  /* Saudação da Hoje: "Olá, Mateus · Sincronizado ✓ · às 00:52".
     Sem login, só "Olá" — nunca inventa nome. É redesenhada por
     updateSyncUI, então muda na hora do login, sem recarregar. */
  function greetingHTML() {
    if (!isConfigured()) return "Olá 👋";
    if (!currentUser) {
      return syncStatus === "syncing" ? "Olá · Sincronizando…" : "Olá 👋";
    }
    var n = firstName();
    var base = n ? "Olá, " + esc(n) : "Olá";
    if (syncStatus === "synced") {
      return base + " · Sincronizado ✓" + (lastSyncedAt ? " · às " + fmtSyncTime(lastSyncedAt) : "");
    }
    if (syncStatus === "syncing") return base + " · Sincronizando…";
    if (syncStatus === "awaiting-first-sync") return base + " · Logado — nada enviado ainda";
    if (syncStatus === "offline") return base + " · Offline — sincroniza quando voltar";
    if (syncStatus === "error") return base + " · Erro ao sincronizar — tente de novo";
    return base;
  }

  function userPhoto() {
    if (!currentUser || !currentUser.photoURL) return "";
    return '<img src="' + esc(currentUser.photoURL) + '" alt="" style="width:28px;height:28px;border-radius:50%;object-fit:cover;flex:none">';
  }

  function statusLine() {
    var t = currentStatusText();
    var dot = syncStatus === "synced" ? "🟢" : syncStatus === "syncing" ? "🔄" :
      syncStatus === "offline" ? "📴" : syncStatus === "error" ? "🔴" :
      syncStatus === "awaiting-first-sync" ? "☁️" : "⚪";
    return '<div class="small" style="line-height:1.35">' + dot + " <b>" + esc(t.label) + "</b><br>" +
      '<span class="muted">' + esc(t.detail) + "</span></div>";
  }

  function fmtSyncTime(ts) {
    try { return new Date(ts).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }); }
    catch (e) { return ""; }
  }

  /* Diagnóstico do login, visível em Ajustes → Sincronização (e na
     sidebar): última tentativa, resultado, erro e onde a sessão é
     gravada. Sem isso, um login que falha volta para "desligada" e
     ninguém sabe o porquê. */
  function loginDiagHTML() {
    var d = loginDiag;
    if (!d) return "";
    var when = "";
    try { when = new Date(d.at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }); } catch (e) {}
    var resultTxt = d.result === "ok" ? "Entrou como " + (d.user || "") :
      d.result === "tentando" ? "Tentando entrar…" :
      d.result === "sessao-nao-persistiu" ? "O login confirmou, mas a sessão não ficou gravada" :
      d.result === "falhou" ? "Falhou" : String(d.result || "");
    var pers = d.persistence === "local" ? "Sessão salva neste aparelho" :
      d.persistence === "session" ? "Sessão só nesta aba — fechou, sai" :
      d.persistence === "memoria" ? "Sessão só na memória desta aba — feche a aba e terá que entrar de novo" :
      d.persistence === "indisponivel" ? "Sem armazenamento para guardar a sessão neste navegador" : "";
    var html = '<div class="small" style="border-top:1px solid var(--line);padding-top:8px;margin-top:4px;line-height:1.45;overflow-wrap:anywhere;min-width:0">' +
      "<b>Diagnóstico do login</b><br>Última tentativa: " + esc(when) + " · " + esc(resultTxt);
    if (d.error) html += '<br><span style="color:var(--grena)">' + esc(d.error) + "</span>";
    if (pers) html += '<br><span class="muted">' + esc(pers) + "</span>";
    /* Medição real do armazenamento (feita pelo módulo ao carregar):
       mostra o que foi medido, não um palpite. Só sugere liberar
       cookies/dados quando o teste realmente falhou em algo. */
    if (d.storage) {
      html += '<br><span class="muted">Armazenamento medido: localStorage ' + (d.storage.localStorage ? "OK" : "falhou") +
        ' · sessionStorage ' + (d.storage.sessionStorage ? "OK" : "falhou") +
        ' · IndexedDB ' + (d.storage.indexedDB ? "OK" : "falhou") + "</span>";
    }
    if (d.storage && (!d.storage.localStorage || !d.storage.sessionStorage || !d.storage.indexedDB)) {
      html += '<br><span class="muted">O teste acima mostrou falha de armazenamento: saia do modo anônimo/privado, libere cookies e dados do site para m4t3u21.github.io, ou tente outro navegador.</span>';
    }
    return html + "</div>";
  }

  /* Selo de sincronização da tela Hoje: fica sempre visível no celular
     (a #sync-box da sidebar some em telas ≤900px) e mostra e-mail e hora
     da última sincronização. É redesenhado a cada updateSyncUI e a cada
     render() do planner, então não some ao navegar. */
  function syncBadgeHTML() {
    if (!isConfigured()) return "";
    if (!currentUser) {
      /* Durante o login (popup/redirect) o usuário ainda é null, mas o
         status já é "syncing": mostra isso na hora, em vez de continuar
         dizendo que a sincronização está desligada. */
      if (syncStatus === "syncing") {
        return '<div class="sync-badge"><span>🔄 <b>Sincronizando…</b> · Abrindo o login do Google…</span></div>';
      }
      return '<div class="sync-badge"><span>☁️ <b>Sincronização desligada</b> · entre com o Google pra ver o planner em todos os aparelhos</span>' +
        '<button class="btn sm" data-act="sync-login">Entrar com Google</button></div>';
    }
    var t = currentStatusText();
    var dot = syncStatus === "synced" ? "🟢" : syncStatus === "syncing" ? "🔄" :
      syncStatus === "offline" ? "📴" : syncStatus === "error" ? "🔴" : "☁️";
    var last = syncStatus === "synced" && lastSyncedAt ? " · última sync " + fmtSyncTime(lastSyncedAt) : "";
    var err = syncStatus === "error" && syncError ? " · " + syncError : "";
    var name = firstName();
    var who = name ? "Olá, " + esc(name) : esc(userLabel());
    var send = (pendingLocal || syncStatus === "awaiting-first-sync")
      ? '<button class="btn sm" data-act="sync-send-now">Enviar agora</button>' : "";
    return '<div class="sync-badge"><span>' + dot + " <b>" + esc(t.label) + "</b> · " +
      who + esc(last) + esc(err) + "</span>" +
      '<span style="display:flex;gap:6px;flex-wrap:wrap">' + send +
      '<button class="btn sm" data-act="sync-logout">Sair</button></span></div>';
  }

  /* HTML da caixa de sincronização (sidebar e Ajustes usam o mesmo). */
  function syncBoxHTML() {
    if (!isConfigured()) {
      return '<div style="display:flex;flex-direction:column;gap:8px">' +
        '<button class="btn sm" data-act="sync-not-configured">☁️ Sincronizar entre aparelhos</button>' +
        '<div class="small muted">Sincronização ainda não configurada — o planner está só neste aparelho.</div></div>';
    }
    if (!currentUser) {
      return '<div style="display:flex;flex-direction:column;gap:8px">' +
        '<button class="btn sm" data-act="sync-login">☁️ Entrar com Google para sincronizar</button>' +
        statusLine() + loginDiagHTML() + "</div>";
    }
    return '<div style="display:flex;flex-direction:column;gap:8px">' +
      '<div style="display:flex;align-items:center;gap:8px">' + userPhoto() +
      '<div style="min-width:0;flex:1"><b style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
      esc(userLabel()) + '</b><span class="small muted" title="' + esc(currentUser.email || "") + '" style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%">' + esc(currentUser.email || "") + "</span></div></div>" +
      statusLine() +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button class="btn sm" data-act="sync-logout">Sair</button>' +
      ((pendingLocal || syncStatus === "awaiting-first-sync") ? '<button class="btn sm" data-act="sync-send-now">Enviar agora</button>' : "") +
      "</div>" + loginDiagHTML() + "</div>";
  }

  /* (Re)desenha a caixa na sidebar. A integração cria <div id="sync-box">
     no topo do .side-foot; se ela não existir, o módulo cria sozinho. */
  function updateSyncUI() {
    var box = $("sync-box");
    if (!box) {
      var foot = document.querySelector(".side-foot");
      if (!foot) return;
      box = document.createElement("div");
      box.id = "sync-box";
      foot.insertBefore(box, foot.firstChild);
    }
    box.innerHTML = syncBoxHTML();
    /* Saudação da Hoje ("Olá, Mateus · Sincronizado ✓"): fica no hero,
       que o render() recria — redesenha aqui também, então o login
       aparece na hora, sem trocar de aba. */
    var greet = $("greeting-line");
    if (greet) greet.innerHTML = greetingHTML();
    /* Selo da tela Hoje (some em telas pequenas se não for redesenhado
       aqui — o render() do planner recria o main). */
    var badge = $("sync-badge-hoje");
    if (badge) badge.innerHTML = syncBadgeHTML();
    /* Mantém o bloco de Ajustes atualizado se ele estiver aberto. */
    var settingsBox = $("sync-settings-box");
    if (settingsBox) settingsBox.innerHTML = syncBoxHTML();
  }

  /* ------------------------------------------------------------------ */
  /* 15. Cliques (data-act) — o planner já delega cliques no document;   */
  /*     este listener só trata os data-act="sync-*" e ignora o resto.    */
  /* ------------------------------------------------------------------ */
  document.addEventListener("click", function (ev) {
    var el = ev.target && ev.target.closest ? ev.target.closest("[data-act]") : null;
    if (!el) return;
    var act = el.dataset.act;
    if (act === "sync-login") { login(); }
    else if (act === "sync-logout") { logout(); }
    else if (act === "sync-send-now") { flushCloudSave(); }
    else if (act === "sync-not-configured") {
      toast("A sincronização ainda não foi configurada. Veja FIREBASE_SETUP.md.");
    }
    else if (act === "sync-upload-local") {
      closeSheetIfOpen();
      var m = pendingMigration; pendingMigration = null;
      migrationUploadLocal(m && m.done);
    }
    else if (act === "sync-use-cloud") {
      closeSheetIfOpen();
      var m2 = pendingMigration; pendingMigration = null;
      if (m2) migrationUseCloud(m2.cloudDoc, m2.done);
    }
    else if (act === "sync-merge") {
      closeSheetIfOpen();
      var m3 = pendingMigration; pendingMigration = null;
      if (m3) migrationMerge(m3.cloudDoc, m3.done);
    }
    else if (act === "sync-migration-later") {
      /* "Decidir depois": não apaga nada, não envia nada. Marca a migração
         como feita neste aparelho para não perguntar a cada login; o
         usuário pode resolver em Ajustes (botão "Enviar agora" / entrar
         de novo) — e a escuta em tempo real segue desligada até lá? Não:
         a escuta começa, mas sem documento na nuvem não há o que aplicar,
         e sem envio não há o que subir. O planner segue local. */
      closeSheetIfOpen();
      var m4 = pendingMigration; pendingMigration = null;
      if (m4 && currentUser) markMigrationDone(currentUser.uid, "later");
      if (m4 && m4.done) m4.done("later");
      toast("Tudo bem — seus dados continuam só neste aparelho por enquanto.");
    }
  });

  function closeSheetIfOpen() {
    var overlay = $("overlay");
    if (overlay) overlay.classList.remove("on");
  }

  /* Online/offline do navegador: reflete no status e retoma o envio. */
  window.addEventListener("online", function () {
    if (currentUser && !migrationResolved) { migrateIfNeeded(); return; }
    if (currentUser && pendingLocal) { setStatus("syncing"); scheduleCloudSave(); }
    else if (currentUser) { setStatus(cloudHasDoc ? "synced" : "awaiting-first-sync"); }
    updateSyncUI();
  });
  window.addEventListener("offline", function () {
    if (currentUser) setStatus("offline");
    updateSyncUI();
  });

  /* ------------------------------------------------------------------ */
  /* 16. Inicialização                                                     */
  /* ------------------------------------------------------------------ */
  function init() {
    restoreDeviceIdFromIdb();
    restoreLoginDiag();
    getDeviceId();
    updateSyncUI(); // mostra a caixa mesmo sem configuração
    if (isConfigured()) { initFirebase().then(function () { updateSyncUI(); }); }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  /* API pública (o planner e a integração usam estes nomes). */
  window.PlannerSync = {
    login: login,
    logout: logout,
    onLocalSave: onLocalSave,
    scheduleCloudSave: scheduleCloudSave,
    flushCloudSave: flushCloudSave,
    isConfigured: isConfigured,
    getStatus: currentStatusText,
    syncBoxHTML: syncBoxHTML,
    syncBadgeHTML: syncBadgeHTML,
    greetingHTML: greetingHTML,
    firstName: firstName,
    updateSyncUI: updateSyncUI,
    getCurrentUser: function () { return currentUser; },
    getLoginDiag: function () { return loginDiag; },
    getAuthPersistence: function () { return authPersistence; },
    getStorageProbe: function () { return storageProbe; },
    /* Só para testes (ver TEST_PLAN.md) — não usar no planner. */
    _internals: {
      FIREBASE_CONFIG: FIREBASE_CONFIG,
      hasLocalData: hasLocalData,
      decideMigration: decideMigration,
      sameState: sameState,
      countState: countState,
      measureStorage: measureStorage,
      STATUS_TEXT: STATUS_TEXT
    }
  };
})();
