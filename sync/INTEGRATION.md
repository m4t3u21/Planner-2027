# Integração — ligar o Firebase Sync no `index.html` final

> **Não edite o `index.html` real enquanto outro agente estiver corrigindo
> os defeitos graves nele.** Faça a integração numa cópia, confira, e só
> depois leve ao arquivo final. As âncoras abaixo são trechos estáveis do
> arquivo (não números de linha) e foram conferidas no snapshot
> `/tmp/planner-github-base.html`. Se o arquivo final mudou, procure o
> trecho pelo texto — ele deve estar igual ou quase igual.

São **4 inserções** e **nenhuma reescrita** de função existente. Ordem:
config no `firebase-sync.js` → scripts → gancho em `save()` → caixa na
sidebar → Ajustes + aviso de versão.

---

## 0. Antes de tudo: colar a configuração

No arquivo `sync/firebase-sync.js`, preencha `FIREBASE_CONFIG` com os
valores do console (passo 5 do `FIREBASE_SETUP.md`). Enquanto qualquer
valor for `COLE_AQUI_...`, o módulo fica desligado e o planner segue
100% local — dá para integrar e publicar sem medo, a sincronização só
liga quando a config estiver completa.

## 1. Scripts do Firebase + `firebase-sync.js` (no fim do `<body>`)

Âncora — o final do arquivo, logo após o `</script>` do script principal:

```html
document.getElementById("overlay").addEventListener("click",function(ev){if(ev.target===this)closeSheet()});
render();
</script>
</body>
```

Inserir **entre** `</script>` e `</body>` (depois do script principal,
nunca antes — o módulo usa os globais `state`, `save`, `render`,
`mergeState`, `freshState`, `toast` e `APP_ID`/`FORMAT_VERSION`):

```html
<script src="https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js"></script>
<script src="https://www.gstatic.com/firebasejs/10.12.2/firebase-auth-compat.js"></script>
<script src="https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore-compat.js"></script>
<script src="sync/firebase-sync.js"></script>
</body>
```

> Caminho relativo: `sync/firebase-sync.js` só funciona se a pasta `sync/`
> for publicada junto com o `index.html` no repositório
> `m4t3u21/Planner-2027` (mesma raiz do GitHub Pages). Se o arquivo não
> estiver no ar, o navegador dá 404 no script e o planner segue local —
> o módulo não existe nesse caso, então nada quebra; só não há sincronização.
>
> As tags do SDK acima são um carregamento antecipado opcional: o módulo
> também carrega o SDK sozinho sob demanda se elas faltarem. Mantê-las
> aqui deixa o login mais rápido na primeira vez.

## 2. Gancho em `save()` — 1 linha

Âncora — dentro de `save()`, logo após a gravação local:

```js
function save(){
  try{localStorage.setItem(LS_KEY,JSON.stringify(state));
    if(saveFailed){saveFailed=false;hideSaveError()}
```

Inserir **depois** da linha `try{localStorage.setItem(LS_KEY,JSON.stringify(state));`
e **antes** de `}catch(e){` — ou seja, dentro do `try`, logo após o
`setItem` ter dado certo:

```js
function save(){
  try{localStorage.setItem(LS_KEY,JSON.stringify(state));
    if(window.PlannerSync)PlannerSync.onLocalSave();
    if(saveFailed){saveFailed=false;hideSaveError()}
```

Por que aqui: `save()` é chamado em todo `render()`, então este é o único
ponto que captura **toda** edição local. O `onLocalSave()` tem guarda
interno: ignora saves sem mudança real (compara o JSON do state com o
último enviado), ignora quando está aplicando dado remoto (`applyingRemote`)
e não faz nada sem login — por isso o `if(window.PlannerSync)` basta como
proteção caso o script de sync não tenha carregado.

**Não** coloque o gancho dentro de `idbBackup()`, nem dentro de
`render()` — `save()` já cobre os dois.

## 3. Caixa de sincronização na sidebar — 1 linha

Âncora — o rodapé da sidebar:

```html
    <div class="side-foot">
      <button class="btn sm" id="btn-settings">⚙ Ajustes e metas diárias</button>
```

Inserir `<div id="sync-box"></div>` como **primeiro filho** de
`.side-foot`, antes do botão de Ajustes:

```html
    <div class="side-foot">
      <div id="sync-box"></div>
      <button class="btn sm" id="btn-settings">⚙ Ajustes e metas diárias</button>
```

O módulo preenche `#sync-box` sozinho (`updateSyncUI()`): sem config,
mostra "Sincronização ainda não configurada"; sem login, o botão
"Entrar com Google para sincronizar"; logado, foto + nome + status + "Sair".
Se esta div não existir, o módulo cria uma sozinho — mas deixá-la no HTML
garante a posição certa (acima dos botões) desde o primeiro paint.

Não é preciso ligar nenhum `addEventListener` para o botão: os cliques
usam `data-act="sync-login"` / `"sync-logout"` e o próprio módulo escuta
`document` (o handler delegado do planner ignora `data-act` desconhecidos
— o `switch` dele só não tem `case` para eles — então não há conflito).

## 4. Mesmo controle dentro de Ajustes + aviso de versão

### 4a. Ajustes (`openSettings()`)

Âncora — dentro de `openSettings()`, o trecho:

```js
  '<hr style="border:0;border-top:1px solid var(--line);margin:20px 0">'+
  '<h3 style="margin-bottom:8px">Backup dos seus dados</h3>'+
```

Inserir **antes** dessa linha (ou seja, logo após o botão Salvar ajustes),
o bloco de sincronização:

```js
  '<hr style="border:0;border-top:1px solid var(--line);margin:20px 0">'+
  '<h3 style="margin-bottom:8px">Sincronização entre aparelhos</h3>'+
  '<div id="sync-settings-box" style="margin-bottom:16px">'+(window.PlannerSync?PlannerSync.syncBoxHTML():"")+'</div>'+
  '<hr style="border:0;border-top:1px solid var(--line);margin:20px 0">'+
  '<h3 style="margin-bottom:8px">Backup dos seus dados</h3>'+
```

O módulo atualiza `#sync-settings-box` junto com a sidebar sempre que o
status muda (`updateSyncUI()`).

### 4b. Aviso de versão (`simpleVersionNotice()`)

Âncora — o `return` da função:

```js
function simpleVersionNotice(){
  return '<div class="notice">📎 <b>Versão simples para compartilhar por link.</b> '+
  'Seus dados ficam salvos só neste navegador, neste aparelho — cada pessoa que abrir o link vê só o planner dela. '+
  'Esta versão não tem matriz de Eisenhower nem objetivos semanais (essas funções só existem na versão do Muse). '+
  'Para levar seus dados para outro aparelho, use <b>Exportar backup</b> e <b>Importar backup</b> em Ajustes.</div>';
}
```

Trocar **somente** o final, antes de `</div>';`:

```js
  'Para levar seus dados para outro aparelho, use <b>Exportar backup</b> e <b>Importar backup</b> em Ajustes.'+
  (window.PlannerSync?PlannerSync.versionNoticeExtra():"")+'</div>';
}
```

Sem login ou sem config, `versionNoticeExtra()` devolve `""` e o aviso
fica exatamente como antes. Logado, acrescenta:
"Sincronização ligada (Sincronizado ✓) como Mateus — o que muda aqui
aparece nos seus outros aparelhos."

---

## O que NÃO mexer

- **Não reescreva `save()`, `load()`, `mergeState()`, `render()` nem
  `freshState()`.** O módulo só observa e reutiliza; qualquer mudança
  nessas funções pode quebrar o sync e o backup.
- **Não mude `LS_KEY`, `APP_ID` nem `FORMAT_VERSION`.** O envelope da
  nuvem usa os mesmos valores do backup local.
- **Não remova o `id="overlay"` / `id="sheet"` nem o handler de
  `data-act` do planner.** Os diálogos de migração usam esse overlay.
- **Não troque o `render()` do fim do arquivo por uma versão que chame o
  sync.** O módulo se inicializa sozinho ao carregar.
- **Não coloque `firebase-sync.js` antes do script principal** — ele
  precisa dos globais do planner já definidos.
- **Não cole nenhuma chave no `index.html`.** A única configuração fica
  em `firebase-sync.js` (`FIREBASE_CONFIG`, valores públicos) — ver
  `FIREBASE_SETUP.md`.

## Checklist de verificação (depois de integrar)

1. `node --check sync/firebase-sync.js` — sem erro de sintaxe.
2. Abrir o planner sem config (valores `COLE_AQUI_...`): funciona normal,
   sidebar mostra "Sincronização ainda não configurada", nenhum erro no
   console.
3. Com config válida: aparece "Entrar com Google para sincronizar".
4. Login com Google → diálogo de migração (se houver dados locais) →
   status "Sincronizado ✓".
5. Editar no celular → ver mudar no notebook em poucos segundos, e
   vice-versa.
6. Desligar a internet, editar, religar: status volta a "Sincronizado ✓"
   e a mudança aparece no outro aparelho.
7. Exportar backup continua funcionando igual (o sync não toca nisso).
