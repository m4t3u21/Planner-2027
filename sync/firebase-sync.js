/* ============================================================================
   Planner 2027 — Sincronização com login do Google (Firebase)
   ----------------------------------------------------------------------------
   Módulo drop-in, JS vanilla, sem build. Carregue DEPOIS do <script> principal
   do planner (ver INTEGRATION.md).

   O que ele faz:
   - Login com Google (popup no computador, redirect no celular).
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
  var syncStatus = "not-configured"; // not-configured|logged-out|synced|syncing|offline|error
  var syncError = "";
  var migrationDoneForUid = null;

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

  /* ID aleatório e estável por aparelho, para saber "quem" escreveu por
     último (campo updatedByDevice). Não identifica a pessoa, só o aparelho. */
  function getDeviceId() {
    try {
      var id = localStorage.getItem(LS_DEVICE_KEY);
      if (!id) {
        id = "dev-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
        localStorage.setItem(LS_DEVICE_KEY, id);
      }
      return id;
    } catch (e) { return "dev-desconhecido"; }
  }

  function isMobile() {
    try {
      return (window.matchMedia && window.matchMedia("(pointer:coarse)").matches) ||
        /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "");
    } catch (e) { return false; }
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
      auth.onAuthStateChanged(onAuthChanged);
      /* Se o login por redirect (celular) acabou de voltar, o resultado
         chega aqui; erro de redirect não pode travar o planner. */
      auth.getRedirectResult().catch(function () { /* ignora: onAuthStateChanged decide */ });
      return true;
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
    var provider = new window.firebase.auth.GoogleAuthProvider();
    setStatus("syncing");
    /* No celular o popup costuma ser bloqueado ou quebrar a sessão; lá o
       redirect é o caminho confiável. No computador o popup é melhor
       (não recarrega a página). Se o popup falhar, cai para redirect. */
    if (isMobile()) {
      auth.signInWithRedirect(provider).catch(function () {
        setStatus("error", "Não consegui abrir o login do Google.");
      });
      return;
    }
    auth.signInWithPopup(provider).catch(function (err) {
      var code = (err && err.code) || "";
      if (code === "auth/popup-blocked" || code === "auth/popup-closed-by-user" ||
          code === "auth/cancelled-popup-request" || code === "auth/operation-not-supported-in-this-environment") {
        auth.signInWithRedirect(provider).catch(function () {
          setStatus("error", "Não consegui abrir o login do Google.");
        });
      } else if (code === "auth/unauthorized-domain") {
        setStatus("error", "Este domínio não está autorizado no Firebase (domínios autorizados).");
        toast("Domínio não autorizado no Firebase. Veja FIREBASE_SETUP.md.");
      } else {
        setStatus("error", "Não consegui entrar com o Google.");
      }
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
     possa substituir dados (nuvem ou deste aparelho). */
  function backupLocal(reason) {
    try {
      localStorage.setItem(LS_CLOUD_BACKUP_KEY, JSON.stringify({
        app: (typeof window.APP_ID !== "undefined" ? window.APP_ID : "planner-2027"),
        formatVersion: (typeof window.FORMAT_VERSION !== "undefined" ? window.FORMAT_VERSION : 1),
        savedAt: new Date().toISOString(),
        reason: reason,
        state: window.state
      }));
      return true;
    } catch (e) { return false; }
  }

  /* ------------------------------------------------------------------ */
  /* 9. O planner tem dados locais? (para decidir a migração)             */
  /*    "Vazio" = estado fresco: sem dias, sem metas, sem finanças, sem   */
  /*    nome, metas diárias padrão, reserva zerada, sem livro e sem       */
  /*    dias sem álcool. Os 6 hábitos padrão NÃO contam como "dados".     */
  /* ------------------------------------------------------------------ */
  function hasLocalData(st) {
    if (!st || typeof st !== "object") return false;
    if (st.name) return true;
    if (Object.keys(st.days || {}).length) return true;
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

  function migrationAlreadyDone(uid) {
    try { return localStorage.getItem(migrationKey(uid)) === "1"; } catch (e) { return false; }
  }

  function markMigrationDone(uid) {
    migrationDoneForUid = uid;
    try { localStorage.setItem(migrationKey(uid), "1"); } catch (e) {}
  }

  /* ------------------------------------------------------------------ */
  /* 10. Mudança de login: migração + escuta em tempo real                */
  /* ------------------------------------------------------------------ */
  function onAuthChanged(user) {
    currentUser = user || null;
    stopListening();
    pendingLocal = false;
    if (!user) { setStatus("logged-out"); updateSyncUI(); return; }
    setStatus("syncing");
    updateSyncUI();
    /* Migração (uma vez por usuário/aparelho) e depois a escuta contínua. */
    migrateIfNeeded()
      .then(function () { startListening(); })
      .catch(function () { startListening(); }); // mesmo com erro, escuta
  }

  function migrateIfNeeded() {
    var ref = docRef();
    if (!ref) return Promise.resolve();
    if (migrationAlreadyDone(currentUser.uid)) return Promise.resolve();
    return ref.get().then(function (snap) {
      var cloudDoc = snap.exists ? snap.data() : null;
      var decision = decideMigration(hasLocalData(window.state), cloudDoc);
      if (decision === "create-empty" || decision === "nothing") {
        markMigrationDone(currentUser.uid);
        return;
      }
      if (decision === "download-cloud") {
        applyRemoteState(cloudDoc.state, cloudDoc);
        markMigrationDone(currentUser.uid);
        toast("Seus dados da nuvem foram carregados ✓");
        return;
      }
      /* "ask-upload" ou "ask-choose": NADA acontece sem a escolha do
         usuário. O diálogo fica aberto até ele decidir; a escuta em tempo
         real só começa depois (onAuthChanged chama startListening no
         .then — e openMigrationDialog resolve a promise ao decidir). */
      return new Promise(function (resolve) {
        openMigrationDialog(decision, cloudDoc, function () {
          markMigrationDone(currentUser.uid);
          resolve();
        });
      });
    }).catch(function () {
      /* Sem rede na primeira entrada: não trava nada. A migração será
         tentada de novo no próximo login; a escuta cobre o resto. */
      return;
    });
  }

  /* As 3 escolhas do diálogo (e a de "enviar" quando só há dado local).
     Todas guardam cópia de segurança antes de substituir qualquer lado. */
  function migrationUseCloud(cloudDoc, done) {
    backupLocal("antes-usar-nuvem");
    applyRemoteState(cloudDoc.state, cloudDoc);
    toast("Usando os dados da nuvem ✓ (seus dados de antes ficaram guardados neste aparelho)");
    if (done) done();
  }

  function migrationMerge(cloudDoc, done) {
    backupLocal("antes-mesclar-nuvem");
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
    if (done) done();
  }

  function migrationUploadLocal(done) {
    backupLocal("antes-enviar-local");
    writeCloudDoc().then(function () {
      try { lastSentJSON = JSON.stringify(window.state); } catch (e) {}
      setStatus("synced");
      toast("Seus dados deste aparelho foram enviados para a nuvem ✓");
      if (done) done();
    }).catch(function () {
      setStatus("error", "Não consegui enviar seus dados. Tente de novo.");
      if (done) done();
    });
  }

  /* ------------------------------------------------------------------ */
  /* 11. Tempo real (onSnapshot)                                           */
  /* ------------------------------------------------------------------ */
  function startListening() {
    var ref = docRef();
    if (!ref) return;
    stopListening();
    unsubscribeSnapshot = ref.onSnapshot(function (snap) {
      if (!snap.exists) return; // documento ainda não existe: nada a aplicar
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
        setStatus(pendingLocal ? "syncing" : "synced");
        return;
      }
      /* Conflito honesto: "última escrita vence" é o limite deste desenho
         (não há sincronização por campo). Mas se este aparelho tem edições
         locais ainda não enviadas, sobrescrever seria apagar trabalho:
         nesse caso MESCLA em vez de substituir. */
      if (pendingLocal) {
        if (typeof window.mergeState === "function") {
          applyingRemote = true;
          try { window.mergeState(data.state); } finally { applyingRemote = false; }
          if (typeof window.save === "function") window.save();
          scheduleCloudSave(); // envia o resultado mesclado
          if (typeof window.render === "function") window.render();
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
      if (typeof window.render === "function") window.render();
    } finally {
      applyingRemote = false;
    }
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
  /* 14. UI — caixa na sidebar + bloco em Ajustes + aviso de versão       */
  /* ------------------------------------------------------------------ */
  function userLabel() {
    if (!currentUser) return "";
    return currentUser.displayName || currentUser.email || "Você";
  }

  function userPhoto() {
    if (!currentUser || !currentUser.photoURL) return "";
    return '<img src="' + esc(currentUser.photoURL) + '" alt="" style="width:28px;height:28px;border-radius:50%;object-fit:cover;flex:none">';
  }

  function statusLine() {
    var t = currentStatusText();
    var dot = syncStatus === "synced" ? "🟢" : syncStatus === "syncing" ? "🔄" :
      syncStatus === "offline" ? "📴" : syncStatus === "error" ? "🔴" : "⚪";
    return '<div class="small" style="line-height:1.35">' + dot + " <b>" + esc(t.label) + "</b><br>" +
      '<span class="muted">' + esc(t.detail) + "</span></div>";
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
        statusLine() + "</div>";
    }
    return '<div style="display:flex;flex-direction:column;gap:8px">' +
      '<div style="display:flex;align-items:center;gap:8px">' + userPhoto() +
      '<div style="min-width:0"><b style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
      esc(userLabel()) + '</b><span class="small muted">' + esc(currentUser.email || "") + "</span></div></div>" +
      statusLine() +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button class="btn sm" data-act="sync-logout">Sair</button>' +
      (pendingLocal ? '<button class="btn sm" data-act="sync-send-now">Enviar agora</button>' : "") +
      "</div></div>";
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
    /* Mantém o bloco de Ajustes atualizado se ele estiver aberto. */
    var settingsBox = $("sync-settings-box");
    if (settingsBox) settingsBox.innerHTML = syncBoxHTML();
  }

  /* Trecho extra para simpleVersionNotice(): a integração concatena o
     retorno desta função ao aviso quando a sincronização estiver ativa. */
  function versionNoticeExtra() {
    if (!isConfigured() || !currentUser) return "";
    var t = currentStatusText();
    return " <b>Sincronização ligada</b> (" + esc(t.label) + ") como " + esc(userLabel()) +
      " — o que muda aqui aparece nos seus outros aparelhos.";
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
      if (m4 && currentUser) markMigrationDone(currentUser.uid);
      if (m4 && m4.done) m4.done();
      toast("Tudo bem — seus dados continuam só neste aparelho por enquanto.");
    }
  });

  function closeSheetIfOpen() {
    var overlay = $("overlay");
    if (overlay) overlay.classList.remove("on");
  }

  /* Online/offline do navegador: reflete no status e retoma o envio. */
  window.addEventListener("online", function () {
    if (currentUser && pendingLocal) { setStatus("syncing"); scheduleCloudSave(); }
    else if (currentUser) { setStatus("synced"); }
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
    updateSyncUI: updateSyncUI,
    versionNoticeExtra: versionNoticeExtra,
    getCurrentUser: function () { return currentUser; },
    /* Só para testes (ver TEST_PLAN.md) — não usar no planner. */
    _internals: {
      FIREBASE_CONFIG: FIREBASE_CONFIG,
      hasLocalData: hasLocalData,
      decideMigration: decideMigration,
      sameState: sameState,
      countState: countState,
      STATUS_TEXT: STATUS_TEXT
    }
  };
})();
