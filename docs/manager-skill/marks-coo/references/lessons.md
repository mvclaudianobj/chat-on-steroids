# Lições

| Situação | O que aprendemos | O que fazer |
|---|---|---|
| 2.1.48.1 cancelada no CI | O job de contratos tinha 35 min; a suíte Marks leva ~41 min no Linux e >60 no Windows | Limite 70 min; preferir release local |
| 2.1.48.2 falhou no `.deb` | `release-version.mjs --deb` fixava `-1`; o electron-builder usa `buildNumber` | Revisão Debian = N; gerar o `.deb` localmente antes de criar a tag |
| Duas versões queimadas | O CI assina o Firefox no começo; a Mozilla não assina a mesma versão de novo | Assinar por último (release local) |
| Windows: 29 testes Marks falham | Testes supõem Linux (0600, EBUSY, caminhos) e alguns recursos não existem no Windows | Registro de compatibilidade por recurso; desabilitar fora do suportado |
| Campo de senha morto no modal | `window.confirm` nativo antes de um `<dialog>` deixa inputs sem foco/redesenho no Electron | Diálogo do app (`askConfirm`/`askFields`), nunca confirm/alert/prompt nativos |
| Codex: "'none' is not supported with gpt-6.1-sol" | `config.toml` do usuário tem `model_reasoning_effort="none"`; sem a linha do modelo carregada nenhum effort era enviado | Sempre enviar o effort do modelo (carregar `model/list` antes do turno) |
| Codex sem modelos / 401 | Outra ferramenta reescreve `config.toml` (provider, catálogo, URL loopback) | Rota direta com overrides oficiais e catálogo próprio |
| "Os 10 estão ocupados" estava errado | Ocioso costuma ser "terminou"; a fila travou na revisão | Conferir estado real e o `$HISTORY` antes de afirmar; ter 2 revisores |
| Trabalho longo para no meio | O "Continue" automático de rotação é cancelado sem envio | Acompanhar e reenviar; correção em andamento (AUTO-CONTINUE) |
| Máquina congelou | Seis suítes completas em paralelo | `vitest.guard`: uma suíte por vez, 6 workers |
| ChatGPT recusou tarefas | Temas de auto-aprovação/aprovação remota | Contexto do dono aprovando a própria ação; senão subagente Claude |
| WhatsApp "aprovar" não aprovava | Avisos caíam no limite por hora; respostas do próprio número (fromMe) ignoradas (hipótese) | Aprovação nunca cai em limite; aceitar fromMe só no chat do dono |
| Comunidade lança rápido | Esperar tudo ficar pronto = nunca lançar | Lançar o aprovado; ensaiar o merge da próxima versão antes da tag sair |
| Disco a 84% | 256 worktrees, `.tmp` de builds antigos | Limpeza ao fim de cada ciclo (dispatch.md) |
