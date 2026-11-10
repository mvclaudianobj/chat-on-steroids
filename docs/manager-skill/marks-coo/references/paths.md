# Caminhos e variáveis

Os valores reais ficam **fora do git**, em `$MARKS_MANAGER_ENV` (padrão
`~/.local/state/chat-marks-handoff/manager-paths.env`). Modelo: [manager-paths.env.example](manager-paths.env.example).

| Variável | O que é |
|---|---|
| `MARKS_REPO` | Clone principal do Chat Marks (árvore compartilhada; não trocar branch nela) |
| `MARKS_WT` | Pasta dos worktrees de trabalho (um por tarefa) |
| `MARKS_DEPS` | Worktree cujo `node_modules` é compartilhado por link (tem `.bin/vitest` → `vitest.guard`) |
| `TASKS` | Pasta das tarefas: `COMMON.md`, `TASK-*.md`, logs de CI anexados |
| `HISTORY` | `EXECUTION-HISTORY.md` — diário de entregas, vereditos e pendências de todos os agentes |
| `HANDOFF` | Pasta de handoff: `HANDOFF.md`, `dispatch.json`, `releases-commit.txt`, `releases-backup/` |
| `RELEASES_BACKUP` | Cópia das releases publicadas, para recriá-las no repositório público se ele for refeito |
| `PROD_PROFILE` | Perfil do app de produção (`app.log`, `company/`, `control-api/`) — só leitura |
| `DEV_PROFILE` | Perfil do app de desenvolvimento (`npm run dev`) |
| `OWNER_USER` | Usuário dono dos arquivos e do `gh` logado; rode git/gh/npm como ele, não como root |

## Repositórios
- `marks` → repositório **privado** com todo o código (branches, tags de versão, CI de verificação).
- `public` → repositório **público** só de releases. As tags apontam para um commit sem código (só README),
  cujo SHA está em `$HANDOFF/releases-commit.txt`. O app de cada usuário consulta
  `api.github.com/repos/<público>/releases/latest` para se atualizar — essa é a URL que define "Latest".
- `upstream` → a comunidade (chat-on-steroids original). Só fetch. Push desativado.

## dispatch.json
Mapa `funcionário → chat` e `current` (tarefa atual de cada um), `ready.approved` / `ready.in_review`, e `old`
(chats aposentados). Mantenha-o atualizado a cada despacho — é o que o substituto lê primeiro.
