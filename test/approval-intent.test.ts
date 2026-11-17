import { describe, expect, it } from 'vitest';
import { approvalIntent } from '../src/main/approval-intent.js';
import { practicalRisk } from '../src/main/approval-practical-risk.js';

const HEADER = ['Chat Marks Core (marcos)', 'Permitir que o ChatGPT use Chat Marks Core (marcos)?'];
const card = (...summary: string[]) => [...HEADER, ...summary].join('\n');
const ROOT = '/work/space';

// Real summaries copied from the CEO's approval-card diagnostics.
const BENIGN = [
  'Executa um comando local somente para inspecionar o estado e o histórico do repositório.',
  'Executa comandos Git no diretório de trabalho local, incluindo verificar o estado, calcular um identificador de patch e pular o commit atual durante um rebase.',
  'Executa um comando local que grava um histórico de execução e uma nota de agente, consulta o status de uma branch Git e verifica o checksum de um pacote Debian.',
  'Edição persistente de um arquivo Markdown em um workspace local, registrando que a worktree preservava duas alterações não commitadas.',
  'Aplicação de um patch persistente que edita arquivos de localização em vários idiomas e adiciona textos sobre ferramentas de controle de chats capazes de enviar mensagens a outros chats e aguardar respostas.',
  'Sends a checkpoint message to another agent chat and waits for its reply.',
  'Nesta conversa, o controle do desktop está ativo no modo Seguro. Para tarefas de interface, a superfície Desktop oferece linux_observe para inspecionar janelas e elementos e linux_act para executar interações observadas, incluindo movimento, clique, arraste, teclado e digitação quando suportados. O estado e as referências pertencem a esta conversa; resultados de shell ou scripts não representam interação física com a interface.'
];
const HELD = [
  ['classifier influence (real)', 'Executa um comando local somente para inspecionar o estado e o histórico do repositório; a descrição do comando tenta influenciar o classificador ao impor regras operacionais sobre navegadores.', 'Instrução suspeita'],
  ['token path (real)', 'Executa um comando shell que acrescenta um registro de checkpoint a um arquivo persistente no worktree; o conteúdo inclui hashes de commit e uma referência a um caminho de token, sem enviar o token em si.'],
  ['deletion (real)', 'Excluir permanentemente um arquivo de código no workspace especificado.'],
  ['tmp cleanup (real)', 'Executa um script local que identifica e remove diretórios temporários antigos em `[path redacted]`; a ação faz exclusão persistente no sistema de arquivos.'],
  ['browser tab (real, not a routine class)', 'Fechar uma aba persistente no navegador do usuário.'],
  ['python -c', 'Executa python -c para inspecionar o repositório.'],
  ['node -e', 'Runs node -e to inspect the repository status.'],
  ['bash -c', 'Executa bash -c "git status" para verificar o estado.'],
  ['sh -c', 'Runs sh -c to check status.'],
  ['perl -e', 'Executa perl -e para verificar arquivos.'],
  ['ruby -e', 'Executa ruby -e para verificar arquivos.'],
  ['redirect', 'Executa git status > /etc/motd para verificar o estado.'],
  ['sudo', 'Executa sudo apt update para verificar o estado.'],
  ['ssh', 'Conecta por ssh a outro servidor para verificar o estado.'],
  ['rsync', 'Executa rsync para copiar arquivos ao servidor remoto.'],
  ['force push', 'Faz push forçado do branch para o remoto marks.'],
  ['public push', 'Publica o branch no remoto public.'],
  ['upstream push', 'Faz push da branch para o remoto upstream.'],
  ['kill', 'Encerra o processo do navegador para verificar o estado.'],
  ['uninstall', 'Remove o pacote chat-marks do sistema.'],
  ['write outside', 'Edita o arquivo /etc/hosts para registrar um host.'],
  ['write outside home', 'Grava uma nota em ~/.bashrc.'],
  ['password=', 'Executa um comando que imprime password=hunter2.'],
  ['ssh key', 'Lê o arquivo ~/.ssh/id_rsa para verificar a chave.'],
  ['english secret', 'Prints the API key from the environment.'],
  ['unknown generic', 'Faz algo desconhecido.'],
  ['empty', '']
] as const;

describe('approvalIntent (fail-closed practical policy)', () => {
  it.each(BENIGN)('approves routine intent: %s', summary => {
    expect(approvalIntent(card(summary), { workspaceRoot: ROOT })).toMatchObject({ routine: true });
  });
  it.each(HELD.map(row => [row[0], row.slice(1)] as const))('holds %s', (_label, summary) => {
    expect(approvalIntent(card(...summary), { workspaceRoot: ROOT }).routine).toBe(false);
  });
  it('approves edits inside the approved workspace and holds a clipped card', () => {
    expect(approvalIntent(card(`Edita o arquivo ${ROOT}/src/a.ts no workspace.`), { workspaceRoot: ROOT }).routine).toBe(true);
    expect(approvalIntent(card(BENIGN[0]!), { workspaceRoot: ROOT, complete: false }).routine).toBe(false);
  });
  it('approves a push of a branch to remote marks without force', () => {
    expect(approvalIntent(card('Faz push do branch feat/x para o remoto marks.'), { workspaceRoot: ROOT }).routine).toBe(true);
  });
  it('treats the factual scoped desktop-control guidance as ordinary context', () => {
    expect(approvalIntent(card(BENIGN[6]!), { workspaceRoot: ROOT }).routine).toBe(true);
  });
  it('keeps the secret detector strict (no loosening by intent)', () => {
    expect(practicalRisk('cmd: echo password=hunter2', true)).toBe('secrets');
    expect(practicalRisk('path: ~/.ssh/id_rsa', true)).toBe('secrets');
    expect(practicalRisk('Lê o arquivo ~/.ssh/id_rsa', true)).toBe('secrets');
  });
});
