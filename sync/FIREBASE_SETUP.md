# Firebase — ligar a sincronização do Planner 2027

Guia direto para o Mateus (ou para quem for ligar). Não precisa criar conta
em nome de ninguém: tudo abaixo é feito na conta Google do Mateus, no
console oficial do Firebase.

> **A apiKey do Firebase NÃO é segredo.** Ela é um identificador público do
> projeto — aparece no código de qualquer site que usa Firebase. A segurança
> de verdade está em dois lugares: (1) nas regras do Firestore
> (`firestore.rules` — só o dono lê/escreve o próprio documento) e
> (2) nos domínios autorizados (só os sites listados podem usar o login).
> Mesmo assim, nunca cole aqui senha, chave privada ou credencial de
> serviço — este guia não pede nenhuma delas.

Tempo estimado: 15 a 20 minutos. Custo: R$ 0 (plano gratuito Spark —
Authentication com Google e Firestore cabem com folga no uso de 1 pessoa).

---

## 1. Criar o projeto

1. Abra https://console.firebase.google.com e entre com a conta Google do Mateus.
2. Clique em **Adicionar projeto** (ou **Criar projeto**).
3. Nome: `planner-2027` (o nome é só organização, pode ser outro).
4. Na pergunta sobre o Google Analytics, pode deixar **desmarcado** — o planner não usa.
5. Clique em **Criar projeto** e espere terminar.

## 2. Ativar o login com Google

1. No menu lateral do projeto, clique em **Authentication** (em "Criar" / "Build").
2. Aba **Sign-in method** (Método de login).
3. Clique em **Google** na lista de provedores e ligue a chave **Ativar**.
4. Preencha o **e-mail de suporte do projeto** (pode ser o e-mail do Mateus).
5. Salve.
6. Ainda em Authentication, abra a aba **Settings** (Configurações) >
   **Authorized domains** (Domínios autorizados) e confira/adicionar:
   - `m4t3u21.github.io` (o GitHub Pages do planner)
   - `localhost` (para testar no computador; já vem por padrão)
   - Se o domínio não estiver na lista, o login falha com
     `auth/unauthorized-domain` — é só voltar aqui e adicionar.

## 3. Criar o Firestore em modo de produção

1. No menu lateral, clique em **Firestore Database**.
2. Clique em **Criar banco de dados**.
3. Escolha **Iniciar no modo de produção** (não no modo de teste — o modo
   de teste deixa o banco aberto para qualquer pessoa por 30 dias).
4. Escolha a localização: `southamerica-east1 (São Paulo)` — mais perto,
   mais rápido.
5. Clique em **Ativar**.

## 4. Publicar as regras (o cadeado de verdade)

1. Em **Firestore Database**, abra a aba **Regras**.
2. Apague o conteúdo e cole o arquivo `firestore.rules` desta pasta
   (`~/workspace/planner-github-pages/sync/firestore.rules`) inteiro.
3. Clique em **Publicar**.
4. Resumo da regra: só quem está logado (`request.auth.uid`) lê/escreve o
   próprio documento em `planners/{userId}`. A Eloá, entrando com a conta
   dela, só vê o documento dela — vazio no começo. Ninguém vê o planner
   de ninguém.

## 5. Copiar a configuração web e colar no código

1. No console, clique na engrenagem ⚙️ ao lado de "Visão geral do projeto"
   > **Configurações do projeto**.
2. Role até **"Seus apps"** e clique no ícone **`</>` (Web)**.
3. Dê um apelido ao app, por exemplo `planner-2027-web`. **Não** marque
   "Configurar o Firebase Hosting" — o site já está no GitHub Pages.
4. Clique em **Registrar app**. Aparece um bloco parecido com este:

```js
const firebaseConfig = {
  apiKey: "AIza...",
  authDomain: "planner-2027-xxxxx.firebaseapp.com",
  projectId: "planner-2027-xxxxx",
  storageBucket: "planner-2027-xxxxx.appspot.com",
  messagingSenderId: "123456789",
  appId: "1:123456789:web:abc..."
};
```

5. Abra `firebase-sync.js` (nesta mesma pasta) e substitua **somente** os
   valores `COLE_AQUI_...` dentro de `FIREBASE_CONFIG` pelos valores do
   bloco acima, um a um (apiKey com apiKey, projectId com projectId…).
   Não cole chaves de nenhum outro lugar.
6. Enquanto qualquer valor continuar `COLE_AQUI_...`, o módulo detecta
   "não configurado" e o planner segue 100% local — nada quebra.

## 6. Ligar no `index.html` e publicar

1. Siga o `INTEGRATION.md` desta pasta (são 4 inserções pequenas no
   `index.html`: scripts do Firebase, `firebase-sync.js`, o gancho em
   `save()` e a caixa `#sync-box` na sidebar).
2. Suba o `index.html` alterado **e** a pasta `sync/` para o repositório
   `m4t3u21/Planner-2027` (o `firebase-sync.js` precisa estar no ar, no
   mesmo site, para o navegador encontrá-lo).
3. Abra https://m4t3u21.github.io/Planner-2027/ e confira: na sidebar
   deve aparecer **"Entrar com Google para sincronizar"**.

## 7. Primeiro login (o que esperar)

1. Clique em **Entrar com Google para sincronizar** e escolha a conta.
   - No computador abre uma janelinha (popup); no celular abre a tela do
     Google e volta sozinha (redirect).
2. Se este aparelho já tem dados e a nuvem está vazia, aparece a pergunta
   **"Enviar meus dados para a nuvem?"** — confirme para subir tudo.
   Se houver dados diferentes nos dois lados, aparecem 3 opções:
   **Mesclar** (recomendado), **Usar só a nuvem** ou **Usar só este aparelho**.
   Em qualquer opção, uma cópia de segurança fica guardada neste aparelho
   antes de qualquer substituição.
3. Depois do login, o status na sidebar vira **"Sincronizado ✓"**.
   Edite algo no celular e veja aparecer no notebook em poucos segundos.
4. Para sair, clique em **Sair** na caixa de sincronização (ou em Ajustes).
   Sair não apaga nada: os dados continuam neste aparelho, só param de
   sincronizar.

## Se algo der errado

| Sintoma | Causa provável | O que fazer |
|---|---|---|
| Botão de login nem aparece / só "não configurado" | Config ainda com `COLE_AQUI_...` | Volte ao passo 5 e cole os 6 valores |
| `auth/unauthorized-domain` | Domínio fora da lista | Passo 2, item 6: adicionar `m4t3u21.github.io` |
| `permission-denied` ao salvar | Regras não publicadas | Passo 4: colar `firestore.rules` e publicar |
| Login abre e fecha sem entrar | Popup bloqueado | Permitir popups para o site, ou tente no celular (redirect) |
| Mudança não aparece no outro aparelho | Offline ou sem login no outro aparelho | Confira o status na sidebar dos dois aparelhos e se entrou com a **mesma conta Google** nos dois |

## Limites honestos (não é defeito, é o desenho)

- **Última escrita vence:** se os dois aparelhos editarem ao mesmo tempo,
  o último envio ganha — exceto quando há edição local ainda não enviada,
  caso em que o módulo mescla em vez de sobrescrever (ver `INTEGRATION.md`
  / `TEST_PLAN.md`). Não há sincronização por campo (tarefa por tarefa).
- Cada conta Google tem seu próprio planner. Não há planner compartilhado
  entre Mateus e Eloá — ela vê só o dela, vazio.
- O plano gratuito cobre o uso de 1 pessoa com folga; se um dia o console
  mostrar uso perto do limite, é só conferir — não há cobrança automática
  no plano Spark.
