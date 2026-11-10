# Despacho, acompanhamento e limpeza

## Criar o worktree de uma tarefa
```sh
source "$MARKS_MANAGER_ENV"
cd "$MARKS_DEPS" && git fetch -q marks
su "$OWNER_USER" -c "cd $MARKS_DEPS && git worktree add -q -b <tipo>/marks-<assunto> ../<pasta> marks/main \
  && ln -s $MARKS_DEPS/node_modules ../<pasta>/node_modules"
```
- Tipos: `fix/`, `feat/`, `docs/`, `integration/`. Pasta curta com prefixo `n-` (ex.: `n-waapprove`).
- O `node_modules` compartilhado precisa ter `.bin/vitest -> vitest.guard`. Se faltar, copie o guard de outro
  `node_modules` e refaça o link (`ln -sfn vitest.guard .bin/vitest`).

## Modelo de tarefa (`$TASKS/TASK-<NOME>.md`)
```markdown
# TASK <NOME> — <resultado esperado em uma linha> (marksN) — alvo <versão>
Leia COMMON.md. Worktree: <caminho> (branch <branch>, base marks/main <sha> = <versão>).
<Pedido do CEO, com as palavras dele quando importarem.>
<Evidência: log, arquivo:linha, comportamento observado, hipóteses numeradas para provar ou descartar.>
Entregue:
1. <comportamento>  2. <UI/12 idiomas se houver tela>  3. <segurança/limites>  4. <testes: falha antes, passa depois>
Commit, push em marks e "PRONTO PARA INTEGRAR: <branch> <sha>".
```
Regras de boa tarefa: uma causa por tarefa; dizer o que NÃO fazer (não mexer na fila do outro, não instalar pacotes do
sistema, não incorporar código AGPL); pedir teste que falha sem a correção; pedir captura de tela quando for visual.

## Mensagem de despacho
`marksN — [NOME] <frase do porquê>. Leia <$TASKS/COMMON.md> e execute <$TASKS/TASK-NOME.md> no worktree <pasta>.
Registre cada etapa no EXECUTION-HISTORY.md e termine com "PRONTO PARA INTEGRAR: <branch> <sha>".`
Revisor: `marks7 — [REVIEW-Rn] … (só revisão, worktree destacado, testes focados, veredito APROVADO ou MUDANÇAS
PEDIDAS com arquivo:linha e gravidade no EXECUTION-HISTORY.md)`.

## Esperar um chat ficar livre (sem interromper)
```sh
C=$PROD_PROFILE/control-api; TOK=$(cat $C/token)
U=http://127.0.0.1:$(python3 -c "import json;print(json.load(open('$C/endpoint.json'))['port'])")
n=0; while :; do a=$(curl -s -H "Authorization: Bearer $TOK" $U/v1/sessions/$SID \
  | python3 -c "import json,sys;print(json.load(sys.stdin)['session'].get('activeTurnId'))")
  [ "$a" = None ] && n=$((n+1)) || n=0; [ $n -ge 2 ] && break; sleep 30; done
```
Rode em segundo plano; quando terminar, mande a mensagem com `chatmarks_send`.

## Acompanhar
- Estado de todos: para cada chat de `dispatch.json`, `session.activeTurnId`, `lastToolCallAt`, `lastAssistantFinalAt`.
- Entregas: `grep -nE "^## |PRONTO PARA INTEGRAR|APROVADO|MUDANÇAS PEDIDAS|NADA A CORRIGIR" "$HISTORY" | tail -60`.
- Progresso no worktree: `git -C <wt> log --oneline marks/main..HEAD` e `git -C <wt> status --short`.
- Turno que termina só com tool_calls e sem resposta final = trabalho interrompido; mande "continue" ou abra chat novo.
- ChatGPT às vezes recusa temas (aprovação remota, auto-aprovação). Reformule com o contexto real (o dono aprovando a
  própria ação); se recusar de novo, delegue a um subagente Claude e registre por quê.

## Integração (coo)
```sh
git worktree add -b integration/marks-<versão> ../c<versão> marks/main
git merge --no-ff marks/<branch-aprovado>   # um por um, só APROVADOS
```
Depois: typecheck, suíte completa (uma), `.deb` local para o CEO homologar (`npm run dist:linux:x64`; conferir
`dpkg-deb --field ... Version` = `node scripts/release-version.mjs --deb`).

## Limpeza de disco (ao fim de cada ciclo)
- Worktree pode sair se: sem alterações (`git status --porcelain` vazio), não está em `dispatch.json.current`, não é
  fornecedor de `node_modules` de outro worktree mantido, e não foi tocado nas últimas 24 h (worktrees de workers do
  app). Use `git worktree remove` **sem** `--force`; o branch continua no repositório (nada se perde e nada é publicado).
- Worktree com alterações não commitadas: não apague; liste para o CEO.
- Apague builds antigos em `$MARKS_REPO/.tmp/` (não-worktrees com mais de 2 dias), `.deb` de candidatos já
  superados em Downloads (mantenha o instalado até o próximo), pastas de download de artefatos depois do backup.
