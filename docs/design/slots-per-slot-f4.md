# Chat Marks 2.1.53.2 — F4: Setup por slot e gate de Plugins

Esta fatia parte do commit F0 dfbd4b5e4c76a177a42ebdc15affc7e24c41deb2.
O registro slots-per-slot-setup.md é parcial e **não substitui o desenho
integral do CTO**. Reconciliar com o desenho original e F2 antes da integração.

## Configuração e autoridade

- Browser profileId é apenas a partição do navegador; setupProfileId referencia
  um perfil Setup existente, sem copiar chaves. Slot 1 acompanha o seletor
  Setup legado, slots 2/3 iniciam desligados.
- O painel mostra IDs Core/Desktop/Plugins e a presença (ou desconhecimento)
  da chave no cofre, nunca o valor.
- allowedPlugins guarda IDs explícitos de instalações autorizadas por slot.
  pluginPolicyEpoch aumenta quando o vínculo ou a permissão muda.
- Salvar exige clique humano isTrusted no preload, janela proprietária,
  autorização MarksPanel, confirmação nativa do CEO e revalidação dentro
  de updateConfig. A F0 recusa IDs de túnel duplicados em slots ativos.

## Execução

- Plugins manager verifica identidade interna MCP, permissão atual e epoch
  congelado antes da aquisição e antes de Client.callTool. Uma revogação
  durante a espera não é revertida por reatribuição com os mesmos IDs.
- O verificador nativo de binding/epoch/endpoint pertence à F2 e NÃO é
  instalado por esta fatia. Até a integração e prova exata, plugins de slots
  adicionais são recusados e não emprestam a autoridade do Slot 1.
- Compatibilidade: uma instalação legada de uma conta mantém os plugins quando
  slots 2/3 estão desligados. Uma lista explícita do Slot 1 continua limitando
  os plugins, mesmo nessa configuração.
- Não há login automático, cópia de credenciais ou autorização por argumentos
  do modelo.

## Gate CTO

Reconciliar o desenho integral e a prova F2 de endpoint e binding do chamador.
Testar revogação de binding, substituição de época, mudança de Setup e chamadas
pendentes antes de autorizar execução de Plugins nos slots 2/3. Não integrar
sem a revisão formal do SHA desta fatia.
