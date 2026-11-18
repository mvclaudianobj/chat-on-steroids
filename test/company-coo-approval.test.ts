/** marks-coo's opt-in host approval answers: exact attribution, CEO risk hold, audit, revocation. Synthetic only. */
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/main/notification-whatsapp-web.js', () => ({ sendWhatsAppWeb: vi.fn() }));
import {
  approvalAnswerFor, approvalAnswerPreview, approvalCardView, approvalDecisionStatus, noteApprovalCard, requestApprovalAnswer, resetApprovalWaits,
  approvalNoticeChats, routeApprovalCard,
  settleApprovalAnswer, withdrawApprovalAnswer, type ApprovalWaitDeps, parseApprovalCard

} from '../src/main/approval-wait.js';
import {
  companyApprovalOwner, companyWorkerInheritsSeat, cooApprovalCardExcerpt, cooApprovalRisk, cooApprovalTool, createCooHostApprover, type CooApprovalDeps
} from '../src/main/company-coo-approval.js';
import { companyAuthoritySnapshot, getCompany, initCompanyStore, mutateCompany, resetCompanyStoreForTests } from '../src/main/company-store.js';
import { companyIpcSchema } from '../src/main/company-ipc.js';
import { COO_HOST_APPROVAL_DEFAULT_RISKS, companySnapshotSchema, emptyCompany, type CompanySnapshot } from '../src/shared/company.js';
import { mountCooHostApproval } from '../src/renderer/company-coo-approval-ui.js';
import { classifyCooRisk, cooReadPathVerified } from '../src/main/company-coo-risk.js';
import * as nativeAgents from '../src/main/agents.js';
import type { AgentInfo } from '../src/shared/session.js';

const WORKER_CHAT = '6a1b2c3d-0000-4000-8000-00000000aaaa';
const OTHER_CHAT = '6a1b2c3d-0000-4000-8000-00000000bbbb';
const TICKET = '00000000-0000-4000-8000-000000000001';
const OWNER = '00000000-0000-4000-8000-000000000002';
const RUN = '00000000-0000-4000-8000-000000000003';
const SAFE = ['Allow ChatGPT to use Chat Marks Core?', 'Tool: exec_command', 'cmd: git status'];
const READ = ['Allow ChatGPT to use Chat Marks Core?', 'Tool: read_file', 'path: src/index.ts'];

function ticket(conversationId = WORKER_CHAT, phase: 'running' | 'reported' = 'running', id = TICKET): CompanySnapshot['requests'][number] {
  return {
    id, title: 'Synthetic worker ticket', project: 'Tests', origin: 'ceo', owner: 'marks-cto', seat: 'marks1', engine: 'chatgpt', model: 'fake',
    acceptance: 'Verify', tokenBudget: 100, timeBudgetMinutes: 30, tokensUsed: 0, minutesUsed: 0, dueAt: null, status: 'working',
    raci: { responsible: 'marks1', accountable: 'ceo', consulted: [], informed: [] },
    execution: { mode: 'live', phase, ownerId: OWNER, workerId: 'worker-1', runId: RUN, conversationId, reportId: null, result: null, evidence: null, authorizedAt: 1 },
    history: [], createdAt: 1, updatedAt: 1
  };
}
function company(enabled = true, requests = [ticket()]): CompanySnapshot {
  const snapshot = emptyCompany();
  snapshot.requests = requests;
  snapshot.cooHostApproval.enabled = enabled;
  snapshot.cooHostApproval.epoch = 3;
  return companySnapshotSchema.parse(snapshot);
}

describe('exact Company ownership', () => {
  it('inherits a confirmed parent only with exact native worker run evidence',()=>{
    const parent=company(true,[]);
    parent.suggestedChatBindings={marks2:{sessionId:'parent-session',conversationId:WORKER_CHAT}};
    parent.confirmedChatBindings={marks2:{sessionId:'parent-session',conversationId:WORKER_CHAT,confirmedBy:'ceo',confirmedAt:1}};
    const prime=vi.spyOn(nativeAgents,'workerPrimeOwner').mockReturnValue({owned:true,primeConversationId:WORKER_CHAT,runId:RUN});
    const worker=vi.spyOn(nativeAgents,'agentInfoForOwnedConversation').mockReturnValue({id:'worker-2',role:'worker',conversationId:OTHER_CHAT,runId:RUN} as AgentInfo);
    try{
      expect(companyApprovalOwner(parent,OTHER_CHAT)).toEqual({kind:'owned',requestId:null,seat:'marks2'});
      worker.mockReturnValue({id:'worker-2',role:'worker',conversationId:OTHER_CHAT,runId:'wrong-run'} as AgentInfo);
      expect(companyApprovalOwner(parent,OTHER_CHAT)).toBeNull();
      parent.suggestedChatBindings={marks2:{sessionId:'another-session',conversationId:WORKER_CHAT}};
      worker.mockReturnValue({id:'worker-2',role:'worker',conversationId:OTHER_CHAT,runId:RUN} as AgentInfo);
      expect(companyApprovalOwner(parent,OTHER_CHAT)).toBeNull();
    }finally{prime.mockRestore();worker.mockRestore();}
  });
  it('accepts only CEO confirmed seat ownership, never suggestions or revoked seats',()=>{
    const sample=company(true,[]);
    expect(companyApprovalOwner(sample,OTHER_CHAT)).toBeNull();
    sample.suggestedChatBindings={marks2:{sessionId:'session-1',conversationId:OTHER_CHAT}};
    expect(companyApprovalOwner(sample,OTHER_CHAT)).toBeNull();
    sample.confirmedChatBindings={marks2:{sessionId:'session-1',conversationId:OTHER_CHAT,confirmedBy:'ceo',confirmedAt:12}};
    expect(companyApprovalOwner(sample,OTHER_CHAT)).toEqual({kind:'owned',requestId:null,seat:'marks2'});
    sample.suggestedChatBindings={marks2:{sessionId:'session-2',conversationId:WORKER_CHAT}};
    expect(companyApprovalOwner(sample,OTHER_CHAT)).toBeNull();
    expect(companyApprovalOwner(sample,WORKER_CHAT)).toBeNull();
    sample.suggestedChatBindings={marks2:{sessionId:'session-1',conversationId:WORKER_CHAT}};
    expect(companyApprovalOwner(sample,OTHER_CHAT)).toBeNull();
    expect(companyApprovalOwner(sample,WORKER_CHAT)).toEqual({kind:'owned',requestId:null,seat:'marks2'});
    sample.suggestedChatBindings={marks2:{sessionId:'session-1',conversationId:OTHER_CHAT}};
    sample.confirmedChatBindings={};
    expect(companyApprovalOwner(sample,OTHER_CHAT)).toBeNull();
  });
  it('inherits a CEO-confirmed worker seat across a same-session Compact & Resume rotation',()=>{
    const snapshot=company(true,[]);
    snapshot.confirmedChatBindings={marks2:{sessionId:'prime-session',conversationId:'old-prime-chat',confirmedBy:'ceo',confirmedAt:12}};
    snapshot.suggestedChatBindings={marks2:{sessionId:'prime-session',conversationId:WORKER_CHAT}};
    const lineage=vi.spyOn(nativeAgents,'workerPrimeOwner').mockReturnValue({
      owned:true,primeConversationId:WORKER_CHAT,runId:RUN
    });
    const worker=vi.spyOn(nativeAgents,'agentInfoForOwnedConversation').mockReturnValue({
      id:'worker-22',role:'worker',conversationId:OTHER_CHAT,runId:RUN
    } as AgentInfo);
    try {
      expect(companyWorkerInheritsSeat(snapshot,OTHER_CHAT,'marks2')).toBe(true);
      expect(companyApprovalOwner(snapshot,OTHER_CHAT)).toEqual({kind:'owned',requestId:null,seat:'marks2'});

      snapshot.suggestedChatBindings={marks2:{sessionId:'different-session',conversationId:WORKER_CHAT}};
      expect(companyWorkerInheritsSeat(snapshot,OTHER_CHAT,'marks2')).toBe(false);
      snapshot.suggestedChatBindings={marks2:{sessionId:'prime-session',conversationId:'unrelated-prime-chat'}};
      expect(companyWorkerInheritsSeat(snapshot,OTHER_CHAT,'marks2')).toBe(false);
      snapshot.suggestedChatBindings={marks2:{sessionId:'prime-session',conversationId:WORKER_CHAT}};
      worker.mockReturnValue({id:'worker-22',role:'worker',conversationId:OTHER_CHAT,runId:'different-run'} as AgentInfo);
      expect(companyWorkerInheritsSeat(snapshot,OTHER_CHAT,'marks2')).toBe(false);
      worker.mockReturnValue({id:'prime-22',role:'worker',conversationId:OTHER_CHAT,runId:RUN} as AgentInfo);
      expect(companyWorkerInheritsSeat(snapshot,OTHER_CHAT,'marks2')).toBe(false);
      worker.mockReturnValue({id:'worker-22',role:'worker',conversationId:OTHER_CHAT,runId:RUN} as AgentInfo);
      snapshot.confirmedChatBindings={};
      expect(companyWorkerInheritsSeat(snapshot,OTHER_CHAT,'marks2')).toBe(false);
    } finally { lineage.mockRestore(); worker.mockRestore(); }
  });
  it('owns only the conversation id the broker recorded on one active live ticket', () => {
    expect(companyApprovalOwner(company(), WORKER_CHAT)).toEqual({ kind: 'owned', requestId: TICKET, seat: 'marks1' });
    // The person's own chat, whatever it is called, is not the Company's.
    expect(companyApprovalOwner(company(), OTHER_CHAT)).toBeNull();
    expect(companyApprovalOwner(company(true, [ticket(WORKER_CHAT, 'reported')]), WORKER_CHAT)?.kind).toBe('ambiguous');
    expect(companyApprovalOwner(company(true, [ticket(), ticket(WORKER_CHAT, 'running', '00000000-0000-4000-8000-000000000009')]), WORKER_CHAT)?.kind).toBe('ambiguous');
    const demo = company(); demo.demo = true;
    expect(companyApprovalOwner(demo, WORKER_CHAT)).toBeNull();
  });
});

describe('redacted approval audit excerpt', () => {
  it('keeps a bounded useful preview while removing credentials, personal paths and secrets', () => {
    const excerpt = cooApprovalCardExcerpt([
      'Tool: exec_command',
      'cmd: cat /home/marcos/private/.env',
      'Authorization: Bearer abcdef01234567890123456789012345',
      'token=top-secret-value',
      ...Array.from({ length: 8 }, (_, index) => `extra-${index}: value`)
    ], value => value);
    expect(excerpt).toHaveLength(8);
    expect(excerpt.join('\n')).not.toContain('marcos');
    expect(excerpt.join('\n')).not.toContain('top-secret-value');
    expect(excerpt.join('\n')).not.toContain('abcdef01234567890123456789012345');
    expect(excerpt.join('\n')).not.toContain('.env');
    expect(excerpt.every(line => line.length <= 300)).toBe(true);
    expect(excerpt[1]).toContain('[path redacted]');
    expect(excerpt[3]).toContain('[redacted]');
  });

  it('redacts the entire path when embedded in arguments, punctuation, quotes or file URLs', () => {
    const inputs = [
      'cmd: cat --file=/home/marcos/.ssh/id_rsa',
      'cmd: cat --file=/home/marcos/private/.env',
      'cmd: cat --file=~/.aws/credentials',
      'cmd: cat {"caminho":"/root/x"}',
      "cmd: cat --file='/home/marcos/.ssh/id_rsa'",
      'cmd: cat --file="/home/marcos/private/.env"',
      'cmd: cat (/root/x), and file:///home/marcos/.ssh/id_rsa',
      'cmd: cat file://localhost/root/x and C:\\Users\\marcos\\.ssh\\id_rsa'
    ];
    const excerpt = cooApprovalCardExcerpt(inputs, value => value);
    expect(excerpt).toHaveLength(inputs.length);
    for (const line of excerpt) {
      expect(line).not.toMatch(/(?:\/home\/(?:marcos|\[redacted\])|\/root\/x|\/private\/\.env|\.ssh|\.aws|\.env|id_rsa|credentials|file:\/\/|C:\\Users)/i);
      expect(line).toMatch(/\[path redacted\]|\[file URL redacted\]/);
    }
  });

  it.each([
    ['quoted Unix path with spaces', String.raw`cmd: cat --file="/home/marcos/My Documents/.ssh/id_rsa"`, /My Documents|\.ssh|id_rsa/],
    ['quoted Windows path with a spaced user name', String.raw`cmd: type "C:\Users\Marcos Claudiano\.ssh\id_rsa"`, /Marcos Claudiano|\.ssh|id_rsa/],
    ['UNC path', String.raw`cmd: type "\\server\share\marcos\.ssh\id_rsa"`, /server|share|marcos|\.ssh|id_rsa/],
    ['extended UNC path', String.raw`cmd: type "\\?\UNC\server\share\marcos\.ssh\id_rsa"`, /server|share|marcos|\.ssh|id_rsa/],
    ['file URI with hostname authority', String.raw`cmd: open file://server/share/marcos/.ssh/id_rsa`, /server|share|marcos|\.ssh|id_rsa/],
    ['quoted file URI with spaces and hostname authority', String.raw`cmd: open "file://server/share/My Documents/.env"`, /server|share|My Documents|\.env/],
    ['file URI with localhost authority', String.raw`cmd: open file://localhost/home/marcos/.aws/credentials`, /localhost|marcos|\.aws|credentials/],
    ['file URI with empty authority', String.raw`cmd: open file:///home/marcos/private/.env`, /marcos|private|\.env/],
    ['existing unquoted Unix path', String.raw`cmd: cat --file=/home/marcos/.ssh/id_rsa`, /marcos|\.ssh|id_rsa/],
    ['existing unquoted Windows drive path', String.raw`cmd: type C:\Users\marcos\.ssh\id_rsa`, /marcos|\.ssh|id_rsa/]
  ])('fully redacts %s', (_label, input, residue) => {
    const [line] = cooApprovalCardExcerpt([input], value => value);
    expect(line).toBeDefined();
    expect(line).not.toMatch(residue);
    expect(line).toContain(input.toLowerCase().includes('file://') ? '[file URL redacted]' : '[path redacted]');
  });

  it.each([
    ['Unix path', String.raw`cmd: cat /home/marcos/My Documents/.ssh/id_rsa`, /My|Documents|\.ssh|id_rsa/],
    ['Windows drive path', String.raw`cmd: type C:\Users\Marcos Claudiano\.ssh\id_rsa`, /Marcos|Claudiano|\.ssh|id_rsa/],
    ['UNC path', String.raw`cmd: type \\server\share\My Folder\.ssh\id_rsa`, /server|share|My|Folder|\.ssh|id_rsa/],
    ['extended UNC path', String.raw`cmd: type \\?\UNC\server\share\My Folder\.ssh\id_rsa`, /server|share|My|Folder|\.ssh|id_rsa/],
    ['file URI with hostname', String.raw`cmd: open file://server/share/My Documents/.env`, /server|share|My|Documents|\.env/],
    ['JSON path remains quote-delimited', String.raw`cmd: cat {"path":"/home/marcos/My Documents/.ssh/id_rsa","mode":"r"}`, /My|Documents|\.ssh|id_rsa/],
    ['tilde path', String.raw`cmd: cat ~/My Documents/.aws/credentials`, /My|Documents|\.aws|credentials/]
  ])('P1 unquoted audit path with spaces: %s', (_label, input, residue) => {
    const output = cooApprovalCardExcerpt([input], value => value)[0]!;
    expect(output).toContain(input.includes('file://') ? '[file URL redacted]' : '[path redacted]');
    expect(output).not.toMatch(residue);
  });

  it.each([
    'https://private.example/path',
    'http://example.test/guide/index.html?x=1',
    '[https://private.example/path](https://private.example/path)',
    'see (https://private.example/path) and [docs](https://example.test/api/v1)'
  ])('keeps ordinary URL syntax unchanged in audit excerpt: %s', input => {
    expect(cooApprovalCardExcerpt([input], value => value)).toEqual([input]);
  });

  it('redacts a spaced file path without altering an adjacent ordinary URL', () => {
    const input = String.raw`cmd: cat /home/marcos/My Documents/.env and https://private.example/path`;
    expect(cooApprovalCardExcerpt([input], value => value)).toEqual([
      'cmd: cat [path redacted] and https://private.example/path'
    ]);
  });
});

describe('CEO risk list', () => {
  const terms = [...COO_HOST_APPROVAL_DEFAULT_RISKS];
  it.each([
    ['exec_command: rm -rf build', 'rm -r'], ['git push --force origin main', '--force'], ['npm publish --access public', 'publish'],
    ['git tag v2.1.47', 'git tag'], ['read ~/.config/app/vault.json', 'vault'], ['curl https://example.test', 'curl'],
    ['ssh build@remote', 'ssh'], ['tool: fs_delete', 'delete']
  ])('holds %s', (line, term) => expect(cooApprovalRisk(['Allow?', line], terms)).toBe(term));
  it('matches at word starts only and passes ordinary reads', () => {
    expect(cooApprovalRisk(SAFE, terms)).toBeNull();
    expect(cooApprovalRisk(['submit the form -r flag'], ['rm -r'])).toBeNull();
    expect(cooApprovalRisk(['DELETED rows'], ['delete'])).toBe('delete');
  });
  it('keeps classification independent from layout bounds and names the tool', () => {
    expect(cooApprovalTool(SAFE)).toBe('exec_command');
    expect(cooApprovalTool(READ)).toBe('read_file');
    expect(cooApprovalRisk(Array.from({ length: 8 }, (_, i) => `line ${i}`), terms)).toBeNull();
  });
});

describe('CEO irreversible boundary and category classification', () => {
  it.each([
    '.env', 'src/.ssh/id_rsa', 'secrets/credentials.json', '.npmrc',
    'certs/server.pem', 'certs/private.key', 'keys/id_ed25519',
    'keys/id_custom', '.git/config', 'secrets/.git/config'
  ])('keeps sensitive read_file path %s with the CEO', file => {
    expect(classifyCooRisk(['Tool: read_file', `path: ${file}`]))
      .toMatchObject({ level: 'disaster', category: 'disaster' });
  });
  it.each(['README.md', 'src/index.ts', 'docs/guide.md'])('keeps ordinary read_file path %s with the CEO too', file => {
    expect(classifyCooRisk(['Tool: read_file', `path: ${file}`]))
      .toMatchObject({ level: 'disaster', category: 'disaster', reason: 'read_file approvals are decided by the CEO' });
  });
  it.each([
    'git status --short', 'git log --oneline', 'git diff --stat',
    'npm test', 'ls', 'ls src', 'cat README.md'
  ])('recognizes the seven safe commands from REVIEW-R4c: %s', command => {
    expect(classifyCooRisk(['Tool: exec_command', `cmd: ${command}`]))
      .toMatchObject({ level: 'normal', category: 'normal' });
  });
  it.each([
    'git status -sb', 'git diff --check', 'git log -1',
    'npm run test', 'npm run lint', 'npm run typecheck',
    'ls -l', 'ls -la src', 'cat src/index.ts',
    'head README.md', 'head -n 20 README.md',
    'tail README.md', 'tail -n 10 README.md',
    'wc README.md', 'wc -l README.md',
    'grep TODO README.md', 'grep -n TODO src/index.ts'
  ])('recognizes an explicitly allowed read-only command: %s', command => {
    expect(classifyCooRisk(['Tool: exec_command', `cmd: ${command}`]))
      .toMatchObject({ level: 'normal', category: 'normal' });
  });
  it.each([
    'git status --ignored', 'git log --format=%H', 'git diff --no-index src/a src/b',
    'npm test -- --run', 'npm run deploy', 'npm run build', 'npm --prefix /tmp test',
    'ls -R src', 'ls /', 'ls --color=always', 'ls src > /tmp/out',
    'cat -', 'cat /etc/passwd', 'cat .env', 'cat src/.env', 'cat README.md | sh',
    'head -c 200 README.md', 'head -n -10 README.md', 'tail -f README.md',
    'wc -L README.md', 'grep -R TODO .', 'grep -e TODO README.md',
    'grep TODO /etc/passwd', 'grep -n TODO src/file | bash',
    'git status --short; rm x', 'git status --short && git push origin main',
    'npm run lint $(whoami)', 'ls src/${DYNAMIC}'
  ])('preserves CEO-only behavior for unknown flags or shell syntax: %s', command => {
    expect(classifyCooRisk(['Tool: exec_command', `cmd: ${command}`]))
      .toMatchObject({ level: 'disaster', category: 'disaster' });
  });
  it.each([
    'python3 -B -c print(1)', 'bash --noprofile -lc true', 'node --no-warnings -e test',
    'perl -Ilib -e test', 'ruby --disable-gems -e test', 'bash -l -c test',
    './scripts/run-task.sh', 'make test', 'git -c alias.run=!true run', 'busybox ash -c test',
    'rm -rf ./build', 'rm ./database.sqlite', 'rm --recursive --force ./cache',
    'git push --force origin main', 'git branch -D staging',
    'find . -delete', 'shred ./secret', 'truncate -s 0 data.txt', 'DROP TABLE customers',
    'DELETE FROM customers', 'kill 1', 'pkill systemd', 'systemctl stop nginx',
    'reboot', 'shutdown -h now', 'dd if=/dev/zero of=disk', 'mkfs.ext4 /dev/sda',
    'env git status', 'xargs git status', 'eval git status', 'sudo git status',
    'nohup git status', 'timeout 5 git status', 'git status | sh',
    'git status > /tmp/out', 'git status $(echo x)', 'git status; rm file',
    'git status && git push origin main', 'git push origin main --force',
    'curl -o out https://example.test', 'ssh host rm file'
  ])('never allows unknown, destructive or compound command: %s', command => {
    expect(classifyCooRisk(['Tool: exec_command', `cmd: ${command}`])).toMatchObject({ level: 'disaster', category: 'disaster' });
  });
  it.each([
    ['cmd: rm -rf /home', 'disaster'], ['cmd: sudo rm -rf ./src', 'disaster'],
    ['cmd: sh -c "rm -rf ./src"', 'disaster'], ['cmd: rm -rf "$TARGET"', 'disaster'],
    ['cmd: git push --force origin main', 'disaster'], ['cmd: git reset --hard', 'disaster'],
    ['cmd: wipefs /dev/sda', 'disaster'], ['cmd: mkfs.ext4 /dev/sdb', 'disaster'],
    ['cmd: drop database production', 'disaster'], ['cmd: shutdown -h now', 'disaster'],
    ['cmd: rm -rf ./build', 'disaster'], ['cmd: git push origin feature', 'risk'],
    ['cmd: curl https://example.test', 'risk'], ['cmd: ssh myhost', 'risk'],
    ['cmd: npm publish', 'risk'], ['Tool: read_file', 'disaster']
  ])('classifies %s as %s', (line, level) => expect(classifyCooRisk([line]).level).toBe(level));
  it('does not include command arguments or embedded secrets in the audit summary', () => {
    expect(classifyCooRisk(['Tool: exec_command', 'cmd: curl https://host.test/secret-password']).command).toBe('exec_command');
  });
  it.each([
    'python3 -c "import os"', 'python3.12 -c "print(1)"', '/usr/bin/python3.11 -c "print(1)"',
    'python -c "print(1)"', 'node -e "process.exit(0)"', 'perl -e "print 1"', 'ruby -e "puts 1"',
    'bash -lc "echo ok"', 'sh -ec "echo ok"', 'zsh -lc "echo ok"', 'dash -ec "echo ok"',
    'bash -c "echo ok"', 'env python3 -c "print(1)"', 'xargs sh -c "echo ok"',
    'eval "echo ok"', 'sudo -s sh -c "echo ok"', 'sudo -s',
    'env SOME_FLAG=1 curl https://example.test', 'xargs echo', 'unknown-interpreter -e "print(1)"',
    '"bash" "-lc" "echo ok"', "'python3' '-c' 'print(1)'", 'sh -c "$DYNAMIC_COMMAND"'
  ])('keeps indirect or unknown executable %s with the CEO', cmd => {
    expect(classifyCooRisk(['Tool: exec_command', `cmd: ${cmd}`])).toMatchObject({ level: 'disaster', category: 'disaster' });
  });
  it.each([
    ['cmd: git push origin feature', 'risk', 'gitPush'],
    ['cmd: curl https://example.test', 'risk', 'network'],
    ['cmd: rm -rf ./build', 'disaster', 'disaster'],
    ['cmd: git status', 'normal', 'normal'],
    ['Tool: read_file', 'disaster', 'disaster']
  ])('preserves direct understood operation %s', (line, level, category) => {
    expect(classifyCooRisk([line])).toMatchObject({ level, category });
  });
});

describe('background answer through the existing exact-card path', () => {
  const waitDeps: ApprovalWaitDeps = { record: async () => ({ seq: 1, time: 1 }), notify: () => true, log: () => undefined };
  let snapshot: CompanySnapshot;
  let audit: Array<Record<string, unknown>>;
  let notices: string[];
  let woken: string[];
  let deps: CooApprovalDeps;
  let testWorkspace: string;
  let authorityRevision: number;
  const show = (conversationId: string, lines = SAFE, allow = true, id = 'card-0001-abcd', complete = true) =>
    noteApprovalCard(conversationId, true, null, waitDeps, Date.now(), { id, lines, raw: lines.join('\n'), complete, allow });
  beforeEach(async () => {
    testWorkspace = await mkdtemp(path.join(tmpdir(), 'coo-workspace-'));
    await mkdir(path.join(testWorkspace, 'src'));
    await writeFile(path.join(testWorkspace, 'src/index.ts'), '');
    await writeFile(path.join(testWorkspace, 'README.md'), '');
    resetApprovalWaits();
    snapshot = company();
    authorityRevision = 1;
    audit = []; notices = []; woken = [];
    deps = {
      company: async () => snapshot,
      authoritySnapshot: () => ({ snapshot, revision: authorityRevision }),
      audit: async entry => {
        if (entry.decision === 'allowed' && (!snapshot.cooHostApproval.enabled || snapshot.cooHostApproval.epoch !== entry.epoch))
          throw new Error('COO host approval authority changed');
        audit.push(entry);
      },
      card: approvalCardView,
      answer: (conversationId, cardId, valid) => requestApprovalAnswer(conversationId, cardId, 'allow', Date.now(), valid),
      status: (conversationId, cardId) => approvalDecisionStatus(conversationId, cardId),
      withdraw: withdrawApprovalAnswer,
      wake: conversationId => { woken.push(conversationId); },
      session: async () => 'session-1',
      workspace: async () => testWorkspace,
      notify: (_title, excerpt) => { notices.push(excerpt); },
      redact: text => text,
      log: () => undefined
    };
  });
  afterEach(async () => {
    resetApprovalWaits();
    await rm(testWorkspace, { recursive: true, force: true });
  });
  // Synthetic files in temp folders only; no file content is ever read by these checks.
  const linkFixture = async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'coo-read-'));
    const outside = await mkdtemp(path.join(tmpdir(), 'coo-read-outside-'));
    await mkdir(path.join(root, 'docs'));
    await mkdir(path.join(root, 'secrets'));
    await writeFile(path.join(root, 'docs', 'normal.txt'), 'ordinary');
    await writeFile(path.join(root, 'secrets', 'credentials.json'), 'synthetic');
    await writeFile(path.join(outside, 'external.txt'), 'synthetic-outside');
    await symlink('normal.txt', path.join(root, 'docs', 'link'));
    await symlink('../secrets/credentials.json', path.join(root, 'docs', 'sensitive'));
    await symlink(path.join(outside, 'external.txt'), path.join(root, 'docs', 'external'));
    return { root: await realpath(root), outside: await realpath(outside) };
  };
  it('broad consent files only a verified workspace read_file, not symlink, sensitive or absent files', async () => {
    snapshot.cooHostApproval.mode = 'broad';
    snapshot.cooHostApproval.riskTerms = ['delete', 'rm -rf'];
    const { root, outside } = await linkFixture();
    try {
      await show(WORKER_CHAT, ['Tool: read_file', 'path: docs/normal.txt'], true, 'read-safe');
      await createCooHostApprover({ ...deps, workspace: async () => root }).consider(WORKER_CHAT);
      expect(approvalAnswerPreview(WORKER_CHAT)).toMatchObject({ choice: 'allow' });
      expect(audit.at(-1)).toMatchObject({ decision: 'allowed', tool: 'read_file', mode: 'broad' });
      resetApprovalWaits();
      for (const file of ['docs/link', 'docs/external', 'docs/missing', 'secrets/credentials.json']) {
        await show(WORKER_CHAT, ['Tool: read_file', `path: ${file}`], true, `read-${file}`);
        await createCooHostApprover({ ...deps, workspace: async () => root }).consider(WORKER_CHAT);
        expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
        expect(audit.at(-1)).toMatchObject({ decision: 'held-risk' });
        resetApprovalWaits();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
  it.each(['docs/normal.txt', 'docs/link', 'docs/sensitive', 'docs/external', 'docs/missing', 'secrets/credentials.json'])(
    'leaves every read_file card for %s with the CEO', async file => {
      const { root, outside } = await linkFixture();
      try {
        await show(WORKER_CHAT, ['Tool: read_file', `path: ${file}`], true, `card-${file.replace(/[^a-z]/g, '')}`);
        await createCooHostApprover({ ...deps, workspace: async () => root }).consider(WORKER_CHAT);
        expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
        expect(audit).toEqual([expect.objectContaining({ decision: 'held-risk', tool: 'read_file' })]);
      } finally {
        await rm(root, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
      }
    });
  it('sends shell reads through any symlink component to the CEO (residual shell race accepted)', async () => {
    // cat/head/tail/wc/grep open the file themselves, so only a path with no symlink
    // component is auto-approved; a regular file swapped during the approval window
    // by the agent itself is the accepted residual risk.
    const { root, outside } = await linkFixture();
    try {
      await symlink('docs', path.join(root, 'alias'));
      for (const [file, expected] of [
        ['docs/link', false], ['alias/normal.txt', false], ['docs/sensitive', false], ['docs/external', false],
        ['docs/missing', false], ['secrets/credentials.json', false], ['docs/normal.txt', true]
      ] as const) expect(await cooReadPathVerified(root, file), file).toBe(expected);
      for (const [command, expected] of [
        ['cat docs/link', false], ['head -n 5 alias/normal.txt', false], ['wc -l docs/link', false],
        ['grep -n TODO alias/normal.txt', false], ['cat docs/sensitive', false], ['cat docs/external', false],
        ['cat docs/missing', false], ['tail docs/normal.txt', true], ['cat docs/normal.txt', true]
      ] as const) {
        resetApprovalWaits();
        await show(WORKER_CHAT, ['Tool: exec_command', `cmd: ${command}`], true, `card-${command.replace(/[^a-z]/g, '')}`);
        await createCooHostApprover({ ...deps, workspace: async () => root }).consider(WORKER_CHAT);
        expect(approvalAnswerPreview(WORKER_CHAT)?.choice === 'allow', command).toBe(expected);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('files Allow once for a REAL parsed card (raw and complete stay in the identity)', async () => {
    const approver = createCooHostApprover(deps);
    const real = parseApprovalCard(JSON.stringify({ id: 'card-real-0001', allow: true, lines: SAFE, raw: SAFE.join(' '), complete: true,
      recognized:true,surfaceKind:'tool-approval' }))!;
    expect(real).toMatchObject({ complete: true });
    expect(real.raw).not.toBe('');
    await noteApprovalCard(WORKER_CHAT, true, null, waitDeps, Date.now(), real);
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(WORKER_CHAT)).toMatchObject({ cardId: 'card-real-0001', choice: 'allow' });
    expect(audit.map(row => row.decision)).toEqual(['allowed']);
  });
  it('files Allow once for a Company worker card without the chat open, wakes its page and audits it', async () => {
    const approver = createCooHostApprover(deps);
    await show(WORKER_CHAT);
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(WORKER_CHAT)).toMatchObject({ cardId: 'card-0001-abcd', choice: 'allow' });
    expect(woken).toEqual([WORKER_CHAT]);
    expect(audit).toEqual([expect.objectContaining({ actor: 'marks-coo', decision: 'allowed', tool: 'exec_command', conversationId: WORKER_CHAT,
      sessionId: 'session-1', requestId: TICKET, seat: 'marks1', cardId: 'card-0001-abcd', epoch: 3, fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/),
      cardExcerpt: expect.arrayContaining(['Tool: exec_command']) })]);
    // The page presses it and reports; the next poll settles the audit.
    const answer = approvalAnswerFor(WORKER_CHAT)!;
    expect(settleApprovalAnswer(WORKER_CHAT, answer.token, 'clicked')).toBe(true);
    await noteApprovalCard(WORKER_CHAT, false, null, waitDeps);
    await approver.consider(WORKER_CHAT);
    expect(audit.map(row => row.decision)).toEqual(['allowed', 'clicked']);
    expect(approver.pending()).toBe(0);
    // A standing card is decided once.
    await approver.consider(WORKER_CHAT);
    expect(audit).toHaveLength(2);
  });
  it('revalidates COO authority on a replacement card for the same provider request', async () => {
    const providerCard = (id: string) => ({
      id, lines: SAFE, raw: SAFE.join(' '), complete: true, allow: true,
      nativeRequestId: 'provider-request-redraw-1', recognized: true,
      surfaceKind: 'tool-approval' as const,
      structuredTool: { connector: 'chat-marks-core', tool: 'exec_command', argsDigest: 'a'.repeat(64) }
    });
    const first = providerCard('coo-card-A-001');
    await noteApprovalCard(WORKER_CHAT, true, null, waitDeps, Date.now(), first);
    const approver = createCooHostApprover(deps);
    expect(await approver.consider(WORKER_CHAT)).toBe('coo-auto-approve');
    const answer = approvalAnswerFor(WORKER_CHAT)!;
    expect(settleApprovalAnswer(WORKER_CHAT, answer.token, 'card_changed')).toBe(true);

    const replacement = providerCard('coo-card-B-002');
    await noteApprovalCard(WORKER_CHAT, true, null, waitDeps, Date.now(), replacement);
    expect(approvalCardView(WORKER_CHAT)?.answer).toBeNull();
    const replacementRoute = await approver.consider(WORKER_CHAT);
    expect(replacementRoute).toBe('coo-auto-approve');
    expect(approvalAnswerPreview(WORKER_CHAT)).toMatchObject({ cardId: replacement.id, choice: 'allow' });
    expect(audit).toEqual(expect.arrayContaining([
      expect.objectContaining({ cardId: first.id, decision: 'allowed' }),
      expect.objectContaining({ cardId: replacement.id, decision: 'allowed' })
    ]));
  });

  it.each([
    ['clicked', 'coo-auto-approve', 'clicked'],
    ['dismissed', 'none', 'dismissed'],
    ['expired', 'ceo', 'unconfirmed'],
    ['not_confirmed', 'ceo', 'unconfirmed'],
    ['card_changed', 'ceo', 'unconfirmed'],
    ['unavailable', 'ceo', 'unconfirmed'],
    ['revoked', 'ceo', 'revoked'],
    [null, 'ceo', 'unconfirmed']
  ] as const)('never treats receipt %s as a successful COO approval without page ACK', async (status, expected, auditStatus) => {
    const approver = createCooHostApprover({ ...deps, status: () => status });
    await show(WORKER_CHAT);
    expect(await approver.consider(WORKER_CHAT)).toBe('coo-auto-approve');
    expect(await approver.consider(WORKER_CHAT)).toBe(expected);
    expect(audit.at(-1)?.decision).toBe(auditStatus);
    expect(approver.pending()).toBe(0);
  });

  it('cannot approve from stale card facts after a malformed subsequent poll', async () => {
    const approver = createCooHostApprover(deps);
    await show(WORKER_CHAT);
    await noteApprovalCard(WORKER_CHAT, true, null, waitDeps, Date.now(), null);
    expect(approvalCardView(WORKER_CHAT)).toBeNull();
    expect(await approver.consider(WORKER_CHAT)).toBe('ceo');
    expect(approvalAnswerFor(WORKER_CHAT)).toBeNull();
    expect(audit).toEqual([]);
  });

  it.each([
    'git status --short', 'git log --oneline', 'git diff --stat',
    'npm test', 'ls', 'ls src', 'cat README.md'
  ])('files Allow once for recognized read-only command %s', async command => {
    const approver = createCooHostApprover(deps);
    await show(WORKER_CHAT, ['Tool: exec_command', `cmd: ${command}`]);
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(WORKER_CHAT)).toMatchObject({ choice: 'allow' });
    expect(audit).toEqual([expect.objectContaining({ decision: 'allowed', category: 'legacy', tool: 'exec_command' })]);
  });

  it('leaves the person\'s own chats alone and does nothing while the policy is off', async () => {
    const approver = createCooHostApprover(deps);
    await show(OTHER_CHAT);
    await approver.consider(OTHER_CHAT);
    snapshot = company(false);
    await show(WORKER_CHAT);
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(OTHER_CHAT)).toBeNull();
    expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
    expect(audit).toEqual([]);
  });

  it('routes an unconfirmed Company project chat to CEO without COO action or grant', async () => {
    snapshot = company(true, []);
    snapshot.suggestedChatBindings = { marks4: { sessionId: 'old-A', conversationId: WORKER_CHAT } };
    const approver = createCooHostApprover(deps);
    const wait = { ...waitDeps, notify: vi.fn(), outbound: vi.fn() };
    const card = { id: 'unconfirmed-rescue-card', lines: SAFE, allow: true };
    const now = Date.now();
    await noteApprovalCard(OTHER_CHAT, true, 'new-rescue-B', wait, now, card);
    expect(await approver.consider(OTHER_CHAT)).toBe('ceo');
    routeApprovalCard(OTHER_CHAT, card.id, 'ceo', wait, now + 30_000);
    expect(approvalNoticeChats(now + 30_000)).toEqual([{
      conversationId: OTHER_CHAT, sessionId: 'new-rescue-B', cardId: card.id
    }]);
    expect(wait.notify).toHaveBeenCalledTimes(1);
    expect(wait.outbound).toHaveBeenCalledWith(expect.objectContaining({ event: 'approval-pending',
      approvals: [{ conversationId: OTHER_CHAT, cardId: card.id, allow: true }] }));
    expect(approvalAnswerPreview(OTHER_CHAT)).toBeNull();
    expect(audit).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('always holds read_file for the CEO even with an empty configurable risk list',async()=>{
    const approver=createCooHostApprover(deps);
    snapshot.cooHostApproval.riskTerms=[];
    await show(WORKER_CHAT,READ);
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
    expect(audit).toEqual([expect.objectContaining({decision:'held-risk',tool:'read_file',reason:'read_file target is not a verified workspace file'})]);
  });
  it('never grants read_file for a CEO-confirmed seat even without risk terms',async()=>{
    snapshot=company(true,[]);
    snapshot.cooHostApproval.riskTerms=[];
    snapshot.suggestedChatBindings={marks2:{sessionId:'session-1',conversationId:OTHER_CHAT}};
    snapshot.confirmedChatBindings={marks2:{sessionId:'session-1',conversationId:OTHER_CHAT,confirmedBy:'ceo',confirmedAt:12}};
    const approver=createCooHostApprover(deps);
    await show(OTHER_CHAT,READ);
    await approver.consider(OTHER_CHAT);
    expect(approvalAnswerPreview(OTHER_CHAT)).toBeNull();
    expect(audit.at(-1)).toMatchObject({seat:'marks2',decision:'held-risk',reason:'read_file target is not a verified workspace file'});
  });
  it('does not compare a worker session id with its inherited prime seat binding',async()=>{
    snapshot=company(true,[]);
    snapshot.suggestedChatBindings={marks2:{sessionId:'prime-session',conversationId:WORKER_CHAT}};
    snapshot.confirmedChatBindings={marks2:{sessionId:'prime-session',conversationId:'old-prime-chat',confirmedBy:'ceo',confirmedAt:12}};
    deps.session=async()=> 'worker-session';
    const lineage=vi.spyOn(nativeAgents,'workerPrimeOwner').mockReturnValue({
      owned:true,primeConversationId:WORKER_CHAT,runId:RUN
    });
    const worker=vi.spyOn(nativeAgents,'agentInfoForOwnedConversation').mockReturnValue({
      id:'worker-2',role:'worker',conversationId:OTHER_CHAT,runId:RUN
    } as AgentInfo);
    try {
      const approver=createCooHostApprover(deps);
      await show(OTHER_CHAT,SAFE,true,'worker-seat-card');
      expect(await approver.consider(OTHER_CHAT)).toBe('coo-auto-approve');
      expect(approvalAnswerPreview(OTHER_CHAT)).toMatchObject({choice:'allow'});
      expect(audit).toEqual([expect.objectContaining({seat:'marks2',decision:'allowed',sessionId:'worker-session'})]);
    } finally { lineage.mockRestore(); worker.mockRestore(); }
  });
  it('withdraws a pending Allow as soon as the confirmed seat suggests a different session',async()=>{
    snapshot=company(true,[]);
    snapshot.suggestedChatBindings={marks2:{sessionId:'session-1',conversationId:OTHER_CHAT}};
    snapshot.confirmedChatBindings={marks2:{sessionId:'session-1',conversationId:OTHER_CHAT,confirmedBy:'ceo',confirmedAt:12}};
    const approver=createCooHostApprover(deps);
    await show(OTHER_CHAT,SAFE);
    await approver.consider(OTHER_CHAT);
    expect(approvalAnswerPreview(OTHER_CHAT)?.choice).toBe('allow');
    snapshot.suggestedChatBindings={marks2:{sessionId:'session-2',conversationId:WORKER_CHAT}};
    await approver.consider(OTHER_CHAT);
    expect(approvalAnswerPreview(OTHER_CHAT)).toBeNull();
    expect(approver.pending()).toBe(0);
    expect(audit.map(row=>row.decision)).toEqual(['allowed','revoked']);
  });

  it('holds risky, unattributable and Allow-disabled cards for the CEO and notifies once', async () => {
    const approver = createCooHostApprover(deps);
    await show(WORKER_CHAT, ['Allow ChatGPT to use Chat Marks Core?', 'Tool: exec_command', 'cmd: git push --force origin main']);
    await approver.consider(WORKER_CHAT);
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
    expect(audit).toEqual([expect.objectContaining({ decision: 'held-risk', reason: 'suspect:publication' })]);
    expect(notices).toEqual(['marks1 · exec_command · suspect:publication']);

    snapshot = company(true, [ticket(WORKER_CHAT, 'reported')]);
    await show(WORKER_CHAT, SAFE, true, 'card-0002-abcd');
    await approver.consider(WORKER_CHAT);
    expect(audit.at(-1)).toMatchObject({ decision: 'held-unattributed', cardId: 'card-0002-abcd' });

    snapshot = company();
    await show(WORKER_CHAT, SAFE, false, 'card-0003-abcd');
    await approver.consider(WORKER_CHAT);
    expect(audit.at(-1)).toMatchObject({ decision: 'held-unavailable' });
    expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
    expect(notices).toHaveLength(3);
  });

  it.each([
    ['eight-line bounded card', ['Tool: exec_command', 'cmd: git push origin feature', '1', '2', '3', '4', '5', '6'], 'suspect:publication'],
    ['provider-incomplete card', ['Tool: exec_command', 'cmd: npm test'], 'the card text may be cut off', false],
    ['CEO risk term even with category enabled', ['Tool: exec_command', 'cmd: git push origin feature'], 'suspect:publication'],
    ['blocked indirect interpreter', ['Tool: exec_command', 'cmd: python3.12 -c "print(1)"'], 'unrecognized or dynamic command requires CEO inspection']
  ])('never auto-approves %s despite all six categories being enabled', async (label, lines, reason, complete = true) => {
    const approver = createCooHostApprover(deps);
    snapshot.cooHostApproval.categories = { network: true, gitPush: true, secrets: true, release: true, remote: true };
    snapshot.cooHostApproval.riskTerms = label === 'CEO risk term even with category enabled' ? ['git push'] : [];
    await show(WORKER_CHAT, lines, true, undefined, complete);
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
    expect(audit).toEqual([expect.objectContaining({ decision: 'held-risk', reason })]);
    expect(notices).toHaveLength(1);
  });

  it('does not treat a provider-complete card as cut off because of line or character count', async () => {
    const approver = createCooHostApprover(deps);
    const lines = ['Tool: exec_command', 'cmd: git status', ...Array.from({ length: 7 }, () => 'x'.repeat(310))];
    await show(WORKER_CHAT, lines, true, 'long-complete-card', true);
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
    expect(audit).toEqual([expect.objectContaining({ decision: 'held-risk', cardId: 'long-complete-card',
      reason: 'unrecognized or dynamic command requires CEO inspection' })]);
  });

  it('never allows git push through a category grant, even if the CEO risk list is empty', async () => {
    snapshot.cooHostApproval.categories = { network: false, gitPush: true, secrets: false, release: false, remote: false };
    snapshot.cooHostApproval.riskTerms = [];
    const approver = createCooHostApprover(deps);
    await show(WORKER_CHAT, ['Tool: exec_command', 'cmd: git push origin feature']);
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
    expect(audit).toEqual([expect.objectContaining({ decision: 'held-risk', reason: 'suspect:publication' })]);
  });

  it('never overrides an answer a person already filed', async () => {
    const approver = createCooHostApprover(deps);
    await show(WORKER_CHAT);
    expect(requestApprovalAnswer(WORKER_CHAT, 'card-0001-abcd', 'deny').ok).toBe(true);
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(WORKER_CHAT)?.choice).toBe('deny');
    expect(audit).toEqual([]);
  });

  it('revocation withdraws an answer no page took and leaves the card for the person', async () => {
    const approver = createCooHostApprover(deps);
    await show(WORKER_CHAT);
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(WORKER_CHAT)).not.toBeNull();
    snapshot = company(false);
    expect(await approver.revoke('COO host approval revoked by the CEO')).toBe(1);
    expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
    expect(audit.map(row => row.decision)).toEqual(['allowed', 'revoked']);
    // The person can still answer it themselves; the COO does not come back for it.
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
    expect(requestApprovalAnswer(WORKER_CHAT, 'card-0001-abcd', 'deny').ok).toBe(true);
  });

  it('FAIL-FIRST: a COO appointment or away-window change invalidates a filed Allow before page delivery', async () => {
    const approver = createCooHostApprover(deps);
    await show(WORKER_CHAT);
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(WORKER_CHAT)?.choice).toBe('allow');
    snapshot = { ...snapshot, cooHostApproval: { ...snapshot.cooHostApproval, epoch: snapshot.cooHostApproval.epoch + 1 },
      company: { ...snapshot.company, roleAssignments: { ...snapshot.company.roleAssignments,
        'marks-coo': { ...snapshot.company.roleAssignments['marks-coo'], awayFrom: 1793462400000, awayUntil: 1793469600000 } } } };
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
    expect(approver.pending()).toBe(0);
    expect(audit.map(row => row.decision)).toEqual(['allowed', 'revoked']);
  });
  it('blocks pending COO Allow synchronously when seat identity changes during asynchronous revalidation',async()=>{
    let revision=1;
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const approver=createCooHostApprover({...deps,
      identityRevision:()=>revision,
      answer:(conversationId,cardId,valid)=>requestApprovalAnswer(conversationId,cardId,'allow',Date.now(),valid),
      company:async()=>{await gate;return snapshot;}
    });
    await show(WORKER_CHAT);
    release();
    await approver.consider(WORKER_CHAT);
    expect(approvalAnswerPreview(WORKER_CHAT)?.choice).toBe('allow');
    // A session catalog mutation happens synchronously while the async COO check
    // has not resumed; the bridge's synchronous token release must fail closed.
    revision++;
    expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
    expect(approvalDecisionStatus(WORKER_CHAT,'card-0001-abcd')).toBe('revoked');
  });

  it.each([
    ['before awayFrom', 1_999, true], ['at awayFrom', 2_000, false], ['after awayFrom', 2_001, false],
    ['before awayUntil', 2_999, false], ['at awayUntil', 3_000, true], ['after awayUntil', 3_001, true]
  ])('FAIL-FIRST temporal delivery fence: %s while deps.company is suspended', async (_label, now, allowed) => {
    vi.useFakeTimers();
    try {
      snapshot.company.roleAssignments['marks-coo'] = { primary: 'marks-coo', substitute: 'marks-cpo', awayFrom: 2_000, awayUntil: 3_000 };
      const approver = createCooHostApprover(deps);
      vi.setSystemTime(1_999);
      await show(WORKER_CHAT);
      await approver.consider(WORKER_CHAT);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      deps.company = async () => {
        entered();
        await gate;
        return snapshot;
      };
      // Hold settle's asynchronous Company read while the synchronous delivery fence
      // sees the clock at, before or after each temporal boundary.
      const settling = approver.consider(WORKER_CHAT);
      await started;
      vi.setSystemTime(now);
      expect(!!approvalAnswerFor(WORKER_CHAT)).toBe(allowed);
      release();
      await settling;
    } finally { vi.useRealTimers(); }
  });

  it('does not pretend a token already delivered to the Bridge was withdrawn', async () => {
    await show(WORKER_CHAT);
    const approver = createCooHostApprover(deps);
    await approver.consider(WORKER_CHAT);
    const delivered = approvalAnswerFor(WORKER_CHAT);
    expect(delivered).not.toBeNull();
    expect(approvalAnswerFor(WORKER_CHAT)).toBeNull();
    expect(withdrawApprovalAnswer(WORKER_CHAT, delivered!.token)).toBe(false);
    expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
    expect(approvalDecisionStatus(WORKER_CHAT, delivered!.cardId)).toBe('pending');
    expect(await approver.revoke('CEO revoked after delivery')).toBe(0);
    expect(audit.at(-1)).toMatchObject({ decision: 'unconfirmed', reason: 'already taken by the page before revocation' });
  });

  it('a revocation during the decision sends nothing', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const approver = createCooHostApprover({ ...deps, session: async () => { await gate; return 'session-1'; } });
    await show(WORKER_CHAT);
    const deciding = approver.consider(WORKER_CHAT);
    await new Promise(resolve => setTimeout(resolve, 0));
    snapshot = company(false);
    const revoked = approver.revoke('revoked');
    release();
    await Promise.all([deciding, revoked]);
    expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
    expect(audit.some(row => row.decision === 'allowed')).toBe(false);
  });

  it('does not audit Allow or file an answer when MarksPanel proof is lost during Company read', async () => {
    let entered!: () => void;
    let release!: () => void;
    let blocked = false;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const approver = createCooHostApprover({ ...deps,
      assertAuthorized: () => { if (blocked) throw new Error('MarksPanel blocked'); },
      company: async () => { entered(); await gate; return snapshot; }
    });
    await show(WORKER_CHAT);
    const deciding = approver.consider(WORKER_CHAT);
    await reached;
    blocked = true;
    release();
    await deciding;
    expect(approvalAnswerPreview(WORKER_CHAT)).toBeNull();
    expect(audit.some(row => row.decision === 'allowed')).toBe(false);
  });
});

describe('persistent policy and audit', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'marks-coo-host-')); initCompanyStore(dir); });
  afterEach(async () => { resetCompanyStoreForTests(); await rm(dir, { recursive: true, force: true }); });

  it('FAIL-FIRST: exposes only hydrated immutable authority and invalidates it throughout mutations, no-ops and errors', async () => {
    expect(companyAuthoritySnapshot()).toBeNull();
    const initial = await getCompany();
    const hydrated = companyAuthoritySnapshot();
    expect(hydrated?.snapshot).toEqual(initial);
    expect(hydrated).not.toBeNull();
    hydrated!.snapshot.demo = true;
    expect(companyAuthoritySnapshot()?.snapshot.demo).toBe(false);

    const enabling = mutateCompany('cooHostPolicy', { enabled: true, riskTerms: [] });
    expect(companyAuthoritySnapshot()).toBeNull();
    const enabled = await enabling;
    const afterSave = companyAuthoritySnapshot();
    expect(afterSave?.snapshot.cooHostApproval).toEqual(enabled.cooHostApproval);
    expect(afterSave!.revision).toBeGreaterThan(hydrated!.revision);

    const auditRow = { at: 5, actor: 'marks-coo' as const, conversationId: WORKER_CHAT, sessionId: null, requestId: null, seat: 'marks1' as const,
      cardId: 'card-0001-abcd', fingerprint: '0123456789abcdef', tool: 'exec_command', decision: 'allowed' as const, reason: 'exact Company ownership', epoch: enabled.cooHostApproval.epoch };
    const auditWrite = mutateCompany('cooHostAudit', auditRow);
    expect(companyAuthoritySnapshot()).toBeNull();
    await auditWrite;
    const afterAudit = companyAuthoritySnapshot();
    expect(afterAudit?.snapshot.cooHostApproval.audit[0]).toEqual(auditRow);
    expect(afterAudit!.revision).toBe(afterSave!.revision);

    const noOp = mutateCompany('roleAssignment', { role: 'marks-coo', assignment: enabled.company.roleAssignments['marks-coo'] });
    expect(companyAuthoritySnapshot()).toBeNull();
    await noOp;
    const afterNoOp = companyAuthoritySnapshot();
    expect(afterNoOp?.snapshot).toEqual(afterAudit?.snapshot);
    expect(afterNoOp!.revision).toBe(afterAudit!.revision);

    const failed = mutateCompany('prepare', { id: '00000000-0000-4000-8000-000000000099', seat: 'marks1' });
    expect(companyAuthoritySnapshot()).toBeNull();
    await expect(failed).rejects.toThrow();
    expect(companyAuthoritySnapshot()?.snapshot).toEqual(afterAudit?.snapshot);
    expect(companyAuthoritySnapshot()?.revision).toBe(afterAudit!.revision);

    await writeFile(path.join(dir, 'company', 'company.json'), '{malformed');
    await expect(getCompany()).rejects.toThrow('could not be read');
    expect(companyAuthoritySnapshot()).toBeNull();
  });

  it('is off by default with the CEO risk list, bumps the epoch on every change and refuses a stale Allow row', async () => {
    const initial = await getCompany();
    expect(initial.cooHostApproval).toMatchObject({ enabled: false, epoch: 0, audit: [] });
    expect(initial.cooHostApproval.riskTerms).toEqual([...COO_HOST_APPROVAL_DEFAULT_RISKS]);
    const on = await mutateCompany('cooHostPolicy', { enabled: true, riskTerms: ['Delete', 'delete', ' --force '] });
    expect(on.cooHostApproval).toMatchObject({ enabled: true, epoch: 1, riskTerms: ['delete', '--force'] });
    const row = { at: 5, actor: 'marks-coo' as const, conversationId: WORKER_CHAT, sessionId: null, requestId: null, seat: 'marks1' as const,
      cardId: 'card-0001-abcd', fingerprint: '0123456789abcdef', tool: 'read_file', decision: 'allowed' as const, reason: 'exact Company ownership', epoch: 1 };
    await mutateCompany('cooHostAudit', row);
    await mutateCompany('cooHostAudit', row);
    await mutateCompany('cooHostPolicy', { enabled: false, riskTerms: ['delete'] });
    await expect(mutateCompany('cooHostAudit', { ...row, cardId: 'card-0002-abcd' })).rejects.toThrow('authority changed');
    await mutateCompany('cooHostAudit', { ...row, decision: 'revoked', reason: 'revoked' });
    resetCompanyStoreForTests(); initCompanyStore(dir);
    const reread = await getCompany();
    expect(reread.cooHostApproval.enabled).toBe(false);
    expect(reread.cooHostApproval.epoch).toBe(2);
    expect(reread.cooHostApproval.audit.map(entry => entry.decision)).toEqual(['revoked', 'allowed']);
    expect(reread.activities.some(entry => entry.actor === 'marks-coo' && entry.message.includes('Host approval allowed'))).toBe(true);
  });

  it('refuses the policy on demonstration data and validates the IPC payload', async () => {
    await mutateCompany('demo', undefined);
    await expect(mutateCompany('cooHostPolicy', { enabled: true, riskTerms: [] })).rejects.toThrow('real company');
    expect(companyIpcSchema.safeParse({ action: 'cooHostPolicy', payload: { enabled: true, riskTerms: ['ok-term'], mode: 'strict' } }).success).toBe(true);
    expect(companyIpcSchema.safeParse({ action: 'cooHostPolicy', payload: { enabled: true, riskTerms: ['x'], mode: 'strict' } }).success).toBe(false);
  });

  it('FAIL-FIRST: every effective COO appointment or away-window change advances the approval epoch', async () => {
    const initial = await getCompany();
    const assignment = { ...initial.company.roleAssignments['marks-coo'], awayFrom: 1793462400000, awayUntil: 1793469600000 };
    const changed = await mutateCompany('roleAssignment', { role: 'marks-coo', assignment });
    expect(changed.cooHostApproval.epoch).toBe(initial.cooHostApproval.epoch + 1);
    const reassigned = await mutateCompany('roleAssignment', { role: 'marks-coo', assignment: { ...assignment, primary: 'marks3' } });
    expect(reassigned.cooHostApproval.epoch).toBe(changed.cooHostApproval.epoch + 1);
  });
});

describe('Company settings section', () => {
  const doms: JSDOM[] = [];
  afterEach(() => { for (const dom of doms) dom.window.close(); doms.length = 0; vi.unstubAllGlobals(); });
  const host = () => {
    const dom = new JSDOM('<section id="host"></section>', { url: 'https://local.test/' }); doms.push(dom);
    vi.stubGlobal('window', dom.window); vi.stubGlobal('document', dom.window.document);
    return dom.window.document.getElementById('host')!;
  };
  it('toggles, edits the risk list, revokes in one click and lists the audit', () => {
    const node = host();
    const snapshot = company();
    snapshot.cooHostApproval.audit = [{ at: 5, actor: 'marks-coo', conversationId: WORKER_CHAT, sessionId: null, requestId: TICKET, seat: 'marks1',
      cardId: 'card-0001-abcd', fingerprint: '0123456789abcdef', tool: 'read_file', decision: 'allowed', reason: 'exact Company ownership', epoch: 3 }];
    const change = vi.fn();
    mountCooHostApproval(node, snapshot, change);
    expect(node.dataset.cooHostApproval).toBe('on');
    expect(node.querySelector('li[data-decision="allowed"]')?.textContent).toContain('read_file');
    const terms = node.querySelector<HTMLTextAreaElement>('#companyCooHostTerms')!;
    terms.value = 'Delete\nx\n--force';
    const buttons = [...node.querySelectorAll('button')];
    buttons.find(button => button.textContent === 'Save COO host approval')!.click();
    expect(change).toHaveBeenLastCalledWith({ action: 'cooHostPolicy', payload: { enabled: true, riskTerms: ['delete', '--force'], categories: expect.objectContaining({ network: false, remote: false }), mode: 'strict' } });
    buttons.find(button => button.textContent === 'Revoke COO host approvals now')!.click();
    expect(change).toHaveBeenLastCalledWith({ action: 'cooHostPolicy', payload: { enabled: false, riskTerms: snapshot.cooHostApproval.riskTerms } });
  });
  it.each(['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW'])('translates every COO host approval label in %s', locale => {
    const catalog = JSON.parse(readFileSync(`src/renderer/locales/${locale}.json`, 'utf8')) as Record<string, string>;
    const source = readFileSync('src/renderer/company-coo-approval-ui.ts', 'utf8');
    const keys = [...source.matchAll(/\b(?:t|button)\('([^']+)'/g), ...source.matchAll(/: '([A-Z][^']+)'/g)].map(match => match[1]!);
    expect(keys.length).toBeGreaterThan(18);
    for (const key of keys) expect(catalog[key], `${locale}: ${key}`).toBeTruthy();
  });
});
