# Três slots de conta e navegadores independentes

## Desenho de dados e roteamento

`ChatSlot` é a identidade fixa `1 | 2 | 3`; `src/shared/slots.ts` publica os tipos e os nomes
de IPC consumidos pela interface. `SlotConfig` guarda rótulo, navegador/perfil, teto de páginas,
fechamento de ociosas e orçamento de leituras. Conexão da extensão é observação viva do bridge,
nunca configuração persistida nem prova de qual conta está autenticada.

A configuração durável dos slots fica em `config.json`, sob o dono já existente `config.ts`.
Na primeira carga sem `ui.slots`, a migração cria o slot 1 a partir de `ui.chatBrowser`,
`ui.tabsToKeepOpen` e `ui.closeIdleTabsMinutes`; os campos legados são mantidos como projeção
compatível enquanto consumidores antigos existirem. Slots 2 e 3 recebem defaults sem copiar
identificadores de perfil, cookies ou credenciais. Uma migração parcialmente inválida conserva
as escolhas legadas do slot 1 e recupera apenas os campos inválidos com defaults validados.

A atribuição pertence à sessão local (`SessionSummary`/`meta.json`), não ao id da conversa no
ChatGPT. Sessões antigas sem campo são slot 1. Sessão nova inicia no slot 1; workers, abertura,
envio, retomada e recuperação usam o slot da sessão dona. `resumeBrowser`, `offerPlacement`,
`pendingBrowserPlacement`, `wait-manager` e a política de páginas recebem a identidade do slot
antes de escolher extensão, orçamento, limite ou navegador. O navegador nunca é escolhido pelo
slot atualmente selecionado na interface.

Slots têm conexão própria observada via `browserId` e estado da extensão. Uma extensão de outra
conta não pode reivindicar conversa, envio ou retomada do slot. Perfil ausente/desconhecido é
desconectado para execução; o bridge não adivinha pelo navegador selecionado globalmente.
Avisos de limite e retomadas abandonadas devem ser contados por slot e também manter os totais
atuais, para comparar conta, IP e conversa sem atribuir conta por inferência.

Mover uma sessão sem conversa salva apenas a preferência. Para sessão vinculada a conversa, o
main valida origem e destino; como hoje não há prova confiável de conta autenticada por slot,
aplica a confirmação nativa explícita do CEO prevista na especificação. Agentes, COO e API não
alteram esse vínculo. A confirmação não é tratada como prova de conta: uma conversa não existente
no destino permanece erro visível e não pode receber mensagens por fallback em outro slot.

## Navegadores independentes: viabilidade

**Recomendação inicial: partições persistentes do navegador embutido**, uma por slot. Electron já
permite sessões de storage separadas (`session.fromPartition('persist:…')`), com cookies e
armazenamento de site isolados, sem senha no app ou diretório de perfil externo. O custo é adaptar
o host atual, hoje singular (`CosBrowserHost.ses`, um worker, um conjunto de abas), para manter
hosts/sessões identificados por slot e garantir que cada extensão converse com o dono correto.
Essa opção reutiliza controle, lifecycle e distribuição do app e é a menor mudança segura.

**Perfis de Chrome/Firefox:** suportam contas independentes por perfil e preservam os logins no
navegador do usuário, mas o código atual abre o navegador selecionado pelo perfil padrão; não há
identidade de perfil no protocolo da extensão nem roteamento de instâncias paralelas do mesmo
navegador. Chrome exige gerenciamento de `user-data-dir`, instalação/pairing por perfil e prova de
processo/aba por instância. Firefox ainda não tem validação de runtime equivalente: o staging da
extensão é evidência de empacotamento, não de suporte operacional. Essa opção tem maior custo e
risco de confundir instâncias, então não é a base recomendada para a primeira versão.

## Limites e implementação

O `history-governor.ts` atual tem um bucket global (capacidade 2, recarga em 20 s) e holds por
conversa. Cada slot deve manter orçamento/contadores de admissão independentes e o limitador
global de concorrência permanece para não multiplicar carga de memória. Os limites de conversa
continuam por conversa. Isto mede a taxa de avisos por slot sem afirmar que a causa é a conta.

O registro de slots é canônico; campos globais antigos só são lidos na migração e não viram um
segundo seletor de autoridade. O contrato compartilhado define `CHAT_SLOTS`, `ChatSlot`,
`SlotConfig`, estado vivo de conexão, snapshot e nomes `slots:*` de IPC.

## Validação pendente

Cobrir migração nova/legada/corrompida, defaults e limites do schema; persistência antes da
publicação; atribuição de sessão e herança por worker/retomada; isolamento de comandos e abas
entre slots; recusa de origem/destino não provados; e contadores por slot. A integração concreta
com múltiplas sessões Electron requer testes de host e observação ao vivo, que não são provados por
typecheck ou testes unitários.

# Três slots de conta e navegador

## Interface — desenho inicial

1. Cada linha de chat mostra o número do slot e descreve seu rótulo de forma acessível.
2. O submenu “Mover para slot…” apresenta os três destinos como opções exclusivas, marcando o atual.
3. Mover solicita a alteração ao processo principal; a interface só reflete a resposta confirmada.
4. Chats com conversa e cadeiras da Empresa passam pela validação e confirmação nativa do proprietário no processo principal.
5. Configurações → Slots apresenta três cartões com rótulo, navegador/perfil e limites independentes.
6. Cada cartão mostra a conexão observada da extensão, incluindo estado desconhecido quando não há prova.
7. Um aviso de desconexão identifica o slot e permite abrir sua configuração, sem mudar o destino do chat.
8. Os textos entram nos doze catálogos traduzidos existentes; o alemão usa “du”.
9. Testes de interface verificam seleção atual, falhas de alteração, edição e desconexão, com no máximo dois workers.
10. O contrato definitivo pertence a `src/shared/slots.ts`; tipos provisórios, se necessários, ficam explicitamente marcados e são removidos na integração.

## Pontos de implementação da interface

| Arquivo | Responsabilidade prevista |
| --- | --- |
| `src/renderer/chat.ts` | `sessionRow`: marca do slot e submenu nas mesmas ações usadas pelo botão de opções e pelo clique direito. Excluir fluxos sem navegador, como chats por API, conforme o contrato final. |
| `src/renderer/row-menu.ts` | Reutilizar `submenu`, `checked`, `disabled` e navegação por teclado; não criar outro proprietário de menu. |
| `src/renderer/index.html` | Entrada Slots na navegação de Configurações, painel correspondente e aviso acessível. |
| `src/renderer/main.ts` | Inicializar o painel e projetar mudanças confirmadas; abrir Slots pelo aviso. |
| `src/renderer/slots.ts` | Módulo previsto para cartões, edição, erros e projeção da conexão; nenhuma autoridade de roteamento. |
| `src/renderer/settings-search.ts` | Reutilizar a descoberta de `.setting` e `.settings-section-head` do novo painel. |
| `src/renderer/settings.css` e `src/renderer/styles.css` | Layout dos cartões e marca compacta na linha, seguindo os estilos existentes. |
| `src/renderer/locales/*.json` | Doze catálogos existentes: de, es, fr, ja, ko, pt-BR, pt-PT, ru, tr, vi, zh-CN e zh-TW. Inglês permanece nas chaves. |
| `src/preload/index.ts` | Entradas fixas e tipadas de leitura, gravação e movimentação, alinhadas ao contrato do backend. |
| `test/slots-renderer.test.ts` | Testes previstos para ações, formulário, erros, acessibilidade e conexão. |

## Fronteira com o backend

O processo principal é o único proprietário da atribuição, persistência, confirmação nativa e prova de conta. A interface não infere identidade de conta pelo rótulo nem usa estado local para autorizar movimentação. O contrato deve definir configuração, estado observado, slot da sessão, resultado de cancelamento e nomes de IPC. A indicação de sucesso depende do resultado confirmado, preservando o estado anterior em cancelamento ou falha.

Esta seção descreve a interface. A análise dos navegadores independentes e o contrato de dados pertencem à frente de dados e roteamento e serão integrados neste documento.

## Fatia E — host Electron por slot (DEV/TESTE LOCAL)

- O slot 1 mantém a sessão original `persist:cos-browser`, o fluxo de entrada, a UI e o controle que já existiam.
- Slots 2/3 usam respectivamente `persist:cos-browser-slot-2` e `persist:cos-browser-slot-3`, com `CosBrowser`, `TabModel`, janelas, views, `ExtensionWorkerLink` e worker independentes.
- Ambos começam desligados, inclusive após reiniciar o aplicativo. Somente a escolha no menu nativo do Chat Marks **seguida de confirmação nativa** abre o host correspondente. A confirmação exige MarksPanel não bloqueado e roteamento canônico instalado.
- A confirmação **não autentica a conta ChatGPT**. O CEO acessa e entra na conta na janela do próprio slot; o app não solicita credenciais. Os hosts 2/3 não verificam nem importam cookies, e links do popup não abrem perfis externos.
- A extensão embutida guarda `browserId` aleatório no `chrome.storage.local` da partição, comunica-o ao host através do canal nativo `app.slotBinding`, e o bridge exige também observação HTTP recente daquele mesmo ID. Cabeçalho fornecido por extensão isoladamente não prova slot.
- A reatribuição para outro slot não ocorre por navegar, selecionar um cartão ou reabrir uma aba. A fatia B permanece responsável por autorizar cada comando/input/retomada pelo dono da sessão.
- Prova de runtime isolada: `test/cos-browser-slots-electron.cjs` inicia Electron com `userData` temporário, sem janela/página/rede e sem dados reais, e verifica cookie **sintético** ausente das outras partições e registro/carregamento independente de extensão **sintética** por sessão.
- O teste acima **não substitui** QA real das três instâncias com a extensão de produção e login efetuado pelo CEO. Abertura de perfis Chrome/Firefox externos permanece na fase 2.
