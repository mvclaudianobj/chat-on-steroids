# Instalar e remover (uso local, manual)

Este skill não é carregado automaticamente: ele mora em `docs/manager-skill/` do repositório privado.

```sh
scripts/manager-skill.sh install     # copia para ${CLAUDE_SKILLS_DIR:-~/.claude/skills}/marks-coo
scripts/manager-skill.sh status      # mostra se está instalado e se difere da versão do repositório
scripts/manager-skill.sh uninstall   # remove a cópia instalada
```

Depois de instalar, crie (uma vez por máquina) o arquivo de caminhos a partir de
`references/manager-paths.env.example` em `~/.local/state/chat-marks-handoff/manager-paths.env`
(ou aponte `MARKS_MANAGER_ENV` para outro lugar). Ele não vai para o git.

Para atualizar o conhecimento do gerente: edite os arquivos em `docs/manager-skill/marks-coo/` num branch, commit
(com `verify:privacy`) e push só para o remoto privado; reinstale com `install`.
