# Plano de testes — sincronização Firebase do Planner 2027

Data: 29 de dezembro de 2026. Base: snapshot `/tmp/planner-github-base.html`
(1039 linhas). Harness reproduzível em
`~/workspace/planner-github-pages/sync/test-sync-harness.js`
(rode com `node test-sync-harness.js` — na época do teste estava em
`/tmp/test-sync.js`).

## O que foi testado (e passou)

### 1. Sintaxe — `node --check`
- `firebase-sync.js`: sem erro.
- Script principal do planner **após aplicar as 4 inserções da
  integração** numa cópia (`/tmp/test-integration.js`): sem erro. Ou seja,
  as edições do `INTEGRATION.md` não quebram o JS do planner.

### 2. Carga do módulo com config placeholder (Node `vm`, sem navegador, sem Firebase)
Simulei `window`/`document`/`localStorage`/`navigator` e os globais do
planner (`state`, `save`, `render`, `mergeState`, `freshState`, `toast`,
`APP_ID`, `FORMAT_VERSION`). Resultado:
- Módulo carrega sem lançar exceção; `window.PlannerSync` existe.
- `isConfigured()` é `false`; status inicial `not-configured`.
- `syncBoxHTML()` mostra "Sincronização ainda não configurada".
- `versionNoticeExtra()` devolve `""` sem login (aviso inalterado).
- **Nenhum script do Firebase é carregado** sem config válida
  (nenhum `createElement("script")` / append no `head`).
- `login()`, `onLocalSave()` e `logout()` sem config/login não quebram
  (login só mostra o toast de "não configurada").
- `deviceId` (`dev-...`) é criado em `localStorage`.
- Nenhuma credencial no código: sem `BEGIN PRIVATE KEY`, sem
  `serviceAccount`, sem `password`; a config tem os 6 placeholders
  `COLE_AQUI_...`.

### 3. Lógica pura de migração (`PlannerSync._internals`, sem Firebase)
- `hasLocalData()`: `false` para o estado fresco (inclusive só com hábitos
  padrão); `true` com dia, meta, nome ou meta diária alterada.
- `decideMigration()` — os 5 casos:
  - sem nuvem + local vazio → `create-empty`
  - sem nuvem + local com dados → `ask-upload`
  - nuvem + local vazio → `download-cloud`
  - nuvem + local iguais → `nothing`
  - nuvem + local diferentes → `ask-choose`
- `sameState()` distingue conteúdos; `countState()` conta dias/tarefas.

### 4. Âncoras de integração no snapshot base
Todas presentes: `save()` com `localStorage.setItem(LS_KEY, ...)`,
`<div class="side-foot">`, `function simpleVersionNotice(){`, trecho
"Backup dos seus dados" em `openSettings()`, `render();` + `</script>`
no fim, `function mergeState(incoming){`, `id="overlay"`.

### 5. Simulação da integração (cópia, sem tocar no `index.html` real)
Apliquei as 4 inserções do `INTEGRATION.md` por script numa cópia do base
e validei a sintaxe do script principal resultante: **PASS**.

**Total: 34 PASS, 0 FAIL** no harness + 1 PASS na simulação de integração.

## O que NÃO foi possível testar (limites honestos)

Sem projeto Firebase real e sem navegador ao vivo, **não** foi testado:

1. **Login com Google de verdade** — popup no computador, redirect no
   celular, `auth/unauthorized-domain`, `getRedirectResult()`. O código
   segue o fluxo documentado do SDK compat v10, mas só um login real
   prova.
2. **Tempo real entre dois aparelhos** — `onSnapshot`, eco de escrita,
   trava `applyingRemote` e o merge em caso de edição local pendente.
   A lógica está isolada em funções pequenas e comentadas, mas o
   comportamento em rede real (latência, ordem de chegada, `updatedAt`
   com `serverTimestamp`) não foi observado.
3. **Persistência offline real** — `enablePersistence()` e a retomada ao
   voltar a internet. O tratamento de erro (`failed-precondition` /
   `unimplemented`) é o documentado, mas não foi executado num navegador.
4. **Regras do Firestore** — `firestore.rules` não foi publicado nem
   testado contra um banco real (leitura/escrita do dono OK, leitura de
   outro usuário negada, anônimo negado). Antes de confiar, rode o
   teste do passo 7 do `FIREBASE_SETUP.md` com duas contas Google.
5. **Renderização visual** — caixa `#sync-box` na sidebar, diálogos de
   migração no overlay `#sheet` e o aviso de versão. O HTML usa as
   mesmas classes do planner (`.btn`, `.card-head`, `.import-counts`),
   mas ninguém viu o resultado numa tela ainda — confira no primeiro
   teste no celular e no notebook.
6. **Carga do SDK via CDN no GitHub Pages** — depende de rede e do
   `gstatic.com` estar acessível; sem config o módulo nem tenta carregar.

## Antes de considerar pronto (checklist manual, com projeto real)

1. Criar o projeto e publicar as regras (ver `FIREBASE_SETUP.md`).
2. Colar a config, integrar (ver `INTEGRATION.md`) e publicar.
3. Entrar com o Google no notebook → confirmar o diálogo de migração →
   status "Sincronizado ✓".
4. Entrar com a **mesma conta** no celular → ver os dados chegarem.
5. Editar nos dois aparelhos (um de cada vez e ao mesmo tempo) e conferir
   o resultado.
6. Desligar a internet, editar, religar → conferir a sincronização.
7. Entrar com outra conta (Eloá) → confirmar que o planner vem vazio.
8. Exportar backup → confirmar que continua igual.
