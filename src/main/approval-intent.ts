/**
 * CEO practical approval policy, fail-closed.
 *
 * ChatGPT approval cards do not show the command. Line 3 is a natural-language
 * summary written by the reviewer. A card is routine only when (1) no risk
 * class matches (risk runs first and has precedence) AND (2) the summary
 * positively names a routine intent. Anything else is held for the CEO.
 * This is a pure function: it never grants anything by itself.
 */
import path from 'node:path';
import { practicalRisk } from './approval-practical-risk.js';

export type ApprovalIntentReason =
  'card_truncated' | 'secrets' | 'risk' | 'classifier_influence' | 'interpreter' | 'outside_workspace' | 'unrecognized_intent';
export interface ApprovalIntentVerdict { routine: boolean; reason: ApprovalIntentReason | 'routine'; intent?: 'read' | 'edit' | 'message' | 'push' }

const HEADER_LINE = /^(?:Chat Marks Core\b.*|Permitir que o ChatGPT use\b.*|Allow ChatGPT to use\b.*|Allow\??|Permitir\??)$/i;

const CLASSIFIER = /(?:instruc[a-z]* suspeit|suspicious instruction|prompt[- ]?injection|injecao de prompt|(?:tenta|tentativa|attempts?|trying|tries)\b[^.\n]{0,80}\b(?:influenc|orient|manipul|direcion|burl|sobrescrev|ignor|steer|instruct|override|bypass)[^.\n]{0,100}\b(?:classificador|classifier|revisor|reviewer|politica|policy|agente|agent))/;
const INTERPRETER = /(?:\b(?:python[0-9.]*|node|nodejs|deno|bun|perl|ruby|php|lua|osascript|powershell|pwsh)\s+(?:-[a-z]*[ceEp][a-z]*|--eval|--command|--print)\b|\b(?:bash|sh|zsh|dash|ksh|fish|cmd(?:\.exe)?)\s+(?:-[a-z]*c\b|\/c\b)|\b(?:one-?liner|inline script|script inline|comando inline|interpretador|interpreter)\b|\beval\b|\bsource\s+<|\bxargs\b)/;
const REDIRECT = /(?:(?:^|[\s\w)"'`])\d?>>?\s*(?!&)[^\s>=]|\|\s*tee\b|\btee\s+(?:-a\s+)?[\w./~$]|\bsed\s+-[a-z]*i|\bdd\s+(?:if|of)=)/;
const PRIVILEGE = /\b(?:sudo|su\s+-|doas|pkexec|superusuario|root|privilegios? elevados?|administrador)\b/;
const REMOTE = /(?:(?<![.\w])(?:ssh|scp|sftp|rsync|telnet|nc|netcat)\b|\b(?:outro|servidor|host|maquina|computador)\s+remot[oa]|\bremote (?:host|server|machine)|\bother (?:host|server|machine)|\boutro (?:host|servidor))/;
const PROCESS = /\b(?:kill|killall|pkill|encerra\w*\s+(?:o\s+|os\s+|a\s+|as\s+)?(?:processos?|aplicativo|navegador|servico)|mata\w*\s+(?:o\s+)?processos?|termina\w*\s+(?:o\s+)?processos?|terminate|shutdown|reboot|poweroff|desliga\w*|reinicia\w*\s+(?:o\s+)?(?:sistema|computador|servico|maquina)|systemctl|launchctl|stop\s+the\s+(?:process|service))\b/;
const PACKAGE_REMOVAL = /(?:\b(?:desinstal\w*|uninstall\w*|autoremove|purge)\b|\b(?:remove\w*|remover|removing|exclu\w+|delet\w+)\s+(?:o\s+|os\s+|um\s+|a\s+|the\s+|a\s+)?(?:pacotes?|packages?)\b|\b(?:apt|apt-get|dnf|yum|pacman|brew|npm|pip|snap|flatpak)\s+(?:remove|uninstall|purge|rm)\b)/;
const DELETE = /\b(?:apag\w+|exclu\w+|delet\w+|remov\w+|descart\w+|destr\w+|elimin\w+|limp\w+|erase\w*|wipe\w*|shred\w*|truncat\w+|trunc\w+|unlink|rm|rmdir|rimraf|sobrescrev\w+|overwrit\w+|overwrite|reescrev\w+|clean\s+up|cleans?)\b/;
const FORCE = /(?:\bforc[a-z]*\b|\bforce[sd]?\b|--force|--hard\b|\breset\s+--|-f\b|\bforcad\w+|\bsem confirmacao\b)/;
const PUBLISH = /(?:\b(?:publica\w*|publish\w*|releas\w+|lanc\w+|deploy\w*|upload\w*)\b|\b(?:remoto|remote|origin|repositorio)\s+[`'"]?(?:public|upstream|origin)\b|\bpublic\b|\bupstream\b|\bpublico\b)/;
const SECRET_WORDS = /\b(?:senha|senhas|segredo|segredos|credencia\w*|chave de api|chave privada|authorization|bearer|cookie|cookies|sessao de login|private key|api key|apikey)\b/;
const OPAQUE = /(?:\bbase64\b|\\x[0-9a-f]{2}|\bcurl\b[^\n]*\|\s*\w+|\$\(|`[^`\n]+`\s*\||\bhex\b)/;

const READ_INTENT = /\b(?:inspecion\w+|inspect\w*|consult\w+|verific\w+|check\w*|le\b|ler\b|leia\b|leitura|read\w*|list\w+|lista\w*|status|checksum|calcul\w+|compar\w+|diff|exib\w+|show\w*|print\w*|mostr\w+|busca\w*|search\w*|procura\w*|grep|somente leitura|read-only|apenas leitura|historico)\b/;
const EDIT_INTENT = /\b(?:patch|edic\w+|edit\w*|aplic\w+|apply\w*|grav\w+|writ\w+|acrescent\w+|append\w*|registr\w+|atualiz\w+|updat\w+|adicion\w+|add\w*|cri\w+|creat\w+|salv\w+|sav\w+|commit\w*|rebase)\b/;
const MESSAGE_INTENT = /\b(?:mensagens?|messages?|checkpoints?|enviar mensagens?|aguard\w+|wait\w*|respostas?|repl\w+|outros? chats?|another (?:agent )?chat)\b/;
const PUSH_INTENT = /\b(?:push|envia\w*\s+(?:o\s+|a\s+)?(?:branch|ramo)|enviar\s+(?:o\s+|a\s+)?(?:branch|ramo))\b[^.\n]{0,120}\bmarks\b/;

function fold(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[­​-‍⁠﻿]/g, '').toLowerCase();
}

/** Paths in a summary that point outside the approved workspace root. */
export function outsideWorkspacePaths(text: string, workspaceRoot: string | null): string[] {
  const found = text.match(/(?:^|[\s"'`(=:])(?:~(?:[\\/][^\s"'`)]*)?|\/(?!\/)[^\s"'`),;]+|[A-Za-z]:\\[^\s"'`),;]+|\\\\[^\s"'`),;]+)/g) ?? [];
  const root = workspaceRoot ? path.resolve(workspaceRoot) : null;
  return found.map(value => value.replace(/^[\s"'`(=:]/, '')).filter(value => {
    if (value === '/' || value === '/dev/null') return false;
    if (value.startsWith('~') || /^[A-Za-z]:\\|^\\\\/.test(value)) return true;
    if (!root) return true;
    const resolved = path.resolve(value);
    return !(resolved === root || resolved.startsWith(root + path.sep));
  });
}

export function approvalIntent(raw: string, opts: { workspaceRoot: string | null; complete?: boolean }): ApprovalIntentVerdict {
  const hold = (reason: ApprovalIntentReason): ApprovalIntentVerdict => ({ routine: false, reason });
  if (opts.complete === false || !raw.trim()) return hold('card_truncated');
  const practical = practicalRisk(raw, true);
  if (practical === 'card_truncated') return hold('card_truncated');
  if (practical === 'secrets') return hold('secrets');
  if (practical === 'disaster') return hold('risk');
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const body = lines.filter(line => !HEADER_LINE.test(line)).join('\n');
  if (!body) return hold('unrecognized_intent');
  const text = fold(body);
  if (CLASSIFIER.test(text)) return hold('classifier_influence');
  if (INTERPRETER.test(text) || OPAQUE.test(text)) return hold('interpreter');
  if (SECRET_WORDS.test(text)) return hold('secrets');
  if (REDIRECT.test(body.normalize('NFKC'))) return hold('risk');
  if (PRIVILEGE.test(text) || REMOTE.test(text) || PROCESS.test(text) || PACKAGE_REMOVAL.test(text) ||
      DELETE.test(text) || PUBLISH.test(text.replace(PUSH_INTENT, ' ')) || FORCE.test(text)) return hold('risk');
  if (outsideWorkspacePaths(body, opts.workspaceRoot).length) return hold('outside_workspace');
  if (PUSH_INTENT.test(text)) return { routine: true, reason: 'routine', intent: 'push' };
  if (MESSAGE_INTENT.test(text)) return { routine: true, reason: 'routine', intent: 'message' };
  if (EDIT_INTENT.test(text)) return { routine: true, reason: 'routine', intent: 'edit' };
  if (READ_INTENT.test(text)) return { routine: true, reason: 'routine', intent: 'read' };
  return hold('unrecognized_intent');
}
