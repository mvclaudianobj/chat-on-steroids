# Cargos e fluxo

Fluxo de uma mudança: executor (marksN) → revisão (cto) → testes/homologação (cqo) → integração (coo) →
aprovação do CEO → lançamento (cio) → aviso (cco) → registro (cko).

| Cargo | Responsabilidade | Substituto |
|---|---|---|
| CEO (usuário) | Prioridades, aprovação de risco, "pode lançar" | — |
| marks-coo | Planeja, despacha, acompanha, integra | — |
| marks-cto | Code review de toda entrega; prova de "nenhuma linha Marks perdida" nos merges | marks-cqo |
| marks-cqo | Suíte completa, testes no app, homologação; pode barrar a release | marks-cto |
| marks-cio | Lança: pipeline/script local, tags, assinatura, publicação | marks-coo |
| marks-cpo | Ordem do backlog, planos pagos, exclusivos | marks-coo |
| marks-cko | Notas de versão, CHANGELOG, docs, handoff | marks-cco |
| marks-cco | Avisos (WhatsApp, e-mail, notificações) | marks-cko |
| marks1..N | Executores (N configurável na Empresa) | — |

- Quem implementa não revisa nem lança a mesma mudança; o revisor não pode ser o lançador.
- Na prática atual os cargos são exercidos por funcionários marksN designados (ex.: marks7 como cto, marks4 como
  revisor substituto); registre a designação no `$HISTORY`.
- Ausência/férias: o CEO ou o coo designa o substituto com início e fim; quando a Empresa tiver os cargos editáveis
  no app, use a tela de cargos.
