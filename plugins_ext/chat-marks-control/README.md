# Chat Marks Control (MCP local)

Adaptador MCP stdio para a **API de controle local opt-in** do Chat Marks.
Exige Node.js 22+, o Chat Marks aberto e a API de controle habilitada no aplicativo.
Executa `node plugins_ext/chat-marks-control/server.mjs`. Não abre portas nem expõe tokens
nos resultados; oferece `chat_marks_health`, `chat_marks_status`, `chat_marks_sessions`
e `chat_marks_rename_session`. `chat_marks_read_control` consulta projetos, eventos de
notificação e metadados da Empresa, sem expor credenciais. Renomear exige que a opção de ações da API de controle
esteja ativada no app; a alteração passa pelo mesmo controle da rota HTTP.

Busca `control-api/endpoint.json` e `control-api/token` no **mesmo** perfil, nesta ordem:

1. `CHAT_MARKS_USERDATA` se definido (única origem, sem fallback silencioso).
2. `~/.config/chatmarks` no Linux, ou diretório equivalente de dados do app no sistema.
3. `ChatMarks` e as identidades históricas `chat-on-steroids`/`Chat On Steroids`.

Cada candidato precisa oferecer endpoint de protocolo válido. A ausência de configuração
ou controle desligado resulta em erro explícito. Nenhuma pasta é criada ou modificada.
O adaptador só acessa `127.0.0.1` na porta informada pelo endpoint; nenhuma chamada remota.
O MCP não substitui as ferramentas Core e não concede permissões extras.

No Codex, inclua esta entrada no `~/.codex/config.toml` (substitua somente
o caminho do projeto, sem usar um arquivo do perfil de outro usuário):

```toml
[mcp_servers.chat-marks-control]
command = "node"
args = ["/caminho/absoluto/plugins_ext/chat-marks-control/server.mjs"]

# Opcional, quando você escolheu explicitamente outro perfil:
# [mcp_servers.chat-marks-control.env]
# CHAT_MARKS_USERDATA = "/caminho/do/perfil"
```

O `CHAT_MARKS_USERDATA` opcional aponta para o perfil da instância desejada.
Não configure tokens manualmente no arquivo TOML nem em prompts.
