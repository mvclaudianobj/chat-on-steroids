# Chat Marks 2.1.53.2 — Slots com configuração própria

> **Proveniência:** contrato F0 obtido da ordem do COO a Patrick em 14/11/2026. **Não é a transcrição integral do CTO.** A mensagem “[CTO → COO-Claude] Desenho técnico da 2.1.53.2 — Slots com configuração própria” (chat f974898d) não foi recuperável pelo identificador abreviado. CTO/COO devem reconciliar este registro com o desenho original antes de considerar esta documentação sua cópia aprovada.

## Contrato F0 — migração sem segredos

- O campo ui.slots[n].profileId mantém exclusivamente a identidade da partição/perfil do navegador.
- O novo campo ui.slots[n].setupProfileId referencia um perfil Setup preexistente e não carrega credencial ou prova de conta ChatGPT.
- A migração versão 1 aponta o Slot 1 para o perfil selecionado em tunnel.profileId, ou default quando ausente. A identidade default continua no cofre sob openaiApiKey; outras identidades seguem sob setup:<id>. Nenhuma chave é copiada nem incluída em configurações ou journal.
- Slots 2 e 3 são desligados e ficam sem setupProfileId durante a adoção inicial. Habilitá-los mais tarde exige perfil Setup existente e autorização do usuário; não se habilitam por migração.
- O journal separado slots-setup-migration.json possui estado preparado com cópia apenas dos campos não secretos dos slots anteriores e estado committed sem snapshot. Um journal prepared recupera o vínculo anterior ao iniciar o aplicativo, sem repetir a migração na mesma abertura; uma próxima abertura poderá tentar novamente.
- A seleção global legada de perfil Setup fica restrita ao Slot 1; as associações dos slots 2 e 3 não são modificadas. Não é permitido remover perfil ainda associado a outro slot.
- Reuso de Secure Tunnel ID entre dois slots ativos é recusado antes da gravação e antes de iniciar o endpoint ou o túnel. Nenhum valor do ID aparece na mensagem de erro ou no log. O aviso legado sobre duas superfícies no mesmo perfil permanece independente.

## Verificação obrigatória

- Migração repetida como no-op; journal committed persistido e ausência de nova gravação após segundo load.
- Interrupção após prepared restaura os vínculos prévios, sem copiar segredos.
- Browser profileId e Setup setupProfileId permanecem campos independentes.
- Trocar seleção global A→B→A não retargeta slots 2/3.
- IDs duplicados entre slots ativos falham fechado. Slot desligado não produz falso conflito. Slot ativo sem Setup é recusado.
- Testes focais com --maxWorkers=2; typecheck e verificador de privacidade; commit noreply; CTO revisa SHA exato antes de merge.

## Limites da F0

Esta fatia não cria login automático, não estabelece identidade nativa de navegador, não autoriza ferramentas por argumento do modelo e não substitui os controles de F1–F5 de bridge, UI, política por slot e QA. Não reproduzir o documento do CTO sem acesso à fonte.
