import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { configureSessionImportDirectoriesForTests, listSessionImportDatabases, listSessionImports } from '../src/main/session-import/catalog.js';
import { configureTranscriptRootsForTests, readImportedTranscript, setBeforeTranscriptOpenForTests } from '../src/main/session-import/transcripts.js';
import { readSessionImportPreview } from '../src/main/session-import/brief.js';
import { SESSION_IMPORT_BRIEF_LIMIT } from '../src/shared/session-import.js';
import { exportTranscriptToOpenCode } from '../src/main/session-import/export.js';
import { approveSelectedImportFolder, clearSelectedImportFolders } from '../src/main/session-import/selected-sources.js';

const root = mkdtempSync(path.join(tmpdir(),'marks-transcripts-'));
const claude = path.join(root,'claude');
const codex = path.join(root,'codex');
const secret = `sk-proj-${'X'.repeat(48)}`;
const writeLines = (file:string, rows:unknown[]) => writeFileSync(file, rows.map(row=>JSON.stringify(row)).join('\n'));
beforeEach(() => {
  setBeforeTranscriptOpenForTests(null);
  clearSelectedImportFolders();
  rmSync(claude,{recursive:true,force:true}); rmSync(codex,{recursive:true,force:true});
  mkdirSync(path.join(claude,'project-1'),{recursive:true});
  mkdirSync(path.join(codex,'2026','11'),{recursive:true});
  configureSessionImportDirectoriesForTests([path.join(root,'nonexistent')]);
  configureTranscriptRootsForTests({claude,codex});
  approveSelectedImportFolder(claude, 'claude');
  approveSelectedImportFolder(codex, 'codex');
  writeLines(path.join(claude,'project-1','sample.jsonl'),[
    {type:'user',cwd:'/workspace/claude',timestamp:'2026-11-01T10:00:00Z',message:{role:'user',content:`Implement priority tasks; ${secret}`}},
    {type:'assistant',timestamp:'2026-11-01T10:01:00Z',message:{role:'assistant',model:'claude-sonnet',content:[{type:'text',text:'Decision: inspect src/main.ts; next step tests'},{type:'tool_use',name:'Bash',input:{command:'unsafe command'}}]}},
    {type:'user',message:{role:'user',content:[{type:'tool_result',content:'secret tool result'}]}}
  ]);
  writeLines(path.join(codex,'2026','11','rollout-abc.jsonl'),[
    {type:'session_meta',payload:{cwd:'/workspace/codex'}},
    {type:'turn_context',payload:{model:'codex-test'}},
    {type:'response_item',timestamp:'2026-11-02T10:00:00Z',payload:{type:'message',role:'user',content:[{type:'input_text',text:'Codex task 42'}]}},
    {type:'response_item',timestamp:'2026-11-02T10:01:00Z',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'Next step: review'}]}},
    {type:'response_item',payload:{type:'function_call',arguments:'dangerous call'}}
  ]);
});
afterAll(()=>{
  setBeforeTranscriptOpenForTests(null);
  clearSelectedImportFolders();
  configureTranscriptRootsForTests(null); configureSessionImportDirectoriesForTests(null);
  rmSync(root,{recursive:true,force:true});
});
describe('Claude and Codex read-only session import',()=>{
  it('rejects an intermediate directory swapped to an outside symlink after enumeration',()=>{
    const source = listSessionImportDatabases().find(row=>row.name==='Codex CLI')!;
    const session = listSessionImports(source.id).sessions[0]!;
    const directory = path.join(codex,'2026','11');
    const original = path.join(codex,'2026','11-backup');
    const outside = path.join(root,'external-codex');
    mkdirSync(outside,{recursive:true});
    writeLines(path.join(outside,'rollout-abc.jsonl'),[
      {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'OUTSIDE SECRET MUST NOT BE READ'}]}}
    ]);
    setBeforeTranscriptOpenForTests(()=>{
      setBeforeTranscriptOpenForTests(null);
      renameSync(directory,original);
      symlinkSync(outside,directory);
    });
    try {
      expect(()=>readImportedTranscript('codex',source.id,session.id)).toThrow();
      expect(listSessionImports(source.id,'OUTSIDE SECRET MUST NOT BE READ').total).toBe(0);
    } finally {
      setBeforeTranscriptOpenForTests(null);
      rmSync(directory,{force:true});
      renameSync(original,directory);
      rmSync(outside,{recursive:true,force:true});
    }
  });
  it('requires consent before enumerating or previewing any CLI transcript',()=>{
    const authorized = listSessionImportDatabases();
    expect(authorized).toHaveLength(2);
    const oldId = authorized[0]!.id;
    const oldSession = listSessionImports(oldId).sessions[0]!.id;
    clearSelectedImportFolders();
    expect(listSessionImportDatabases()).toEqual([]);
    expect(()=>listSessionImports(oldId)).toThrow(/no longer available/i);
    expect(()=>readSessionImportPreview(oldId,oldSession)).toThrow();
  });
  it('keeps explicit Codex transcript folders isolated and revocable',()=>{
    const other = path.join(root, 'selected-codex');
    mkdirSync(other, { recursive:true });
    writeLines(path.join(other, 'rollout-other.jsonl'), [
      {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'Other user selected transcript'}]}}
    ]);
    expect(listSessionImportDatabases()).toHaveLength(2);
    approveSelectedImportFolder(other,'codex');
    const imported = listSessionImportDatabases().find(row=>row.name==='Codex CLI' && row.folder==='sessions' && row.count===1 &&
      listSessionImports(row.id, 'Other user selected').total===1)!;
    expect(imported).toBeDefined();
    const preview = readSessionImportPreview(imported.id,listSessionImports(imported.id).sessions[0]!.id);
    expect(preview.briefing).toContain('Other user selected transcript');
    clearSelectedImportFolders();
    expect(()=>readSessionImportPreview(imported.id,preview.sessionId)).toThrow();
    rmSync(other,{recursive:true,force:true});
  });
  it('discovers both families, filters title/path/ID, and previews only visible messages with secret redaction',()=>{
    const sources = listSessionImportDatabases();
    expect(sources.map(row=>row.name)).toEqual(['Claude Code','Codex CLI']);
    for (const [name, query, expected] of [['Claude Code','Implement','src/main.ts'],['Codex CLI','Codex task','review']] as const) {
      const source = sources.find(row=>row.name===name)!;
      const page = listSessionImports(source.id,query);
      expect(page.total).toBe(1);
      expect(page.sessions).toHaveLength(1);
      expect(listSessionImports(source.id,page.sessions[0]!.id).total).toBe(1);
      expect(listSessionImports(source.id,'/workspace/').total).toBe(1);
      expect(listSessionImports(source.id,'no-such-text').total).toBe(0);
      const preview = readSessionImportPreview(source.id,page.sessions[0]!.id);
      expect(preview.briefing).toContain(expected);
      expect(preview.briefing).toContain('trust="untrusted"');
      expect(preview.briefing.length).toBeLessThanOrEqual(SESSION_IMPORT_BRIEF_LIMIT);
      expect(preview.digest).toHaveLength(64);
      expect(preview.briefing).not.toContain('unsafe command');
      expect(preview.briefing).not.toContain('dangerous call');
    }
    const c = sources[0]!;
    const preview = readSessionImportPreview(c.id,listSessionImports(c.id).sessions[0]!.id);
    expect(preview.briefing).not.toContain(secret);
    expect(preview.briefing).toContain('[redacted]');
  });
  it('rejects symlinked transcripts, oversized files, unsupported JSONL and changing content',()=>{
    const file = path.join(claude,'project-1','sample.jsonl');
    symlinkSync(file,path.join(claude,'project-1','linked.jsonl'));
    writeFileSync(path.join(claude,'project-1','huge.jsonl'),'x'.repeat(12*1024*1024+1));
    writeFileSync(path.join(claude,'project-1','unknown.jsonl'),'{broken-json}\n{"type":"future-event"}\n');
    const source = listSessionImportDatabases().find(row=>row.name==='Claude Code')!;
    const sessions = listSessionImports(source.id);
    expect(sessions.sessions.map(row=>row.title)).toContain('Implement priority tasks; [redacted]');
    expect(sessions.sessions).toHaveLength(2);
    const original = sessions.sessions.find(row=>row.title.startsWith('Implement'))!;
    const before = readSessionImportPreview(source.id,original.id).digest;
    const mtime = statSync(file).mtimeMs;
    writeFileSync(file,'{"type":"user","message":{"content":"Changed session"}}\n');
    expect(readSessionImportPreview(source.id,original.id).digest).not.toBe(before);
    expect(statSync(file).mtimeMs).toBeGreaterThanOrEqual(mtime);
  });
  it('marks 401 visible messages as truncated and rejects native export before opening the target',()=>{
    const file = path.join(claude,'project-1','sample.jsonl');
    writeLines(file,Array.from({length:401},(_,index)=>({type:'user',cwd:'/work/claude',
      message:{role:'user',content:`Message ${index}`}})));
    const source = listSessionImportDatabases().find(row=>row.name==='Claude Code')!;
    const row = listSessionImports(source.id).sessions[0]!;
    const transcript = readImportedTranscript('claude',source.id,row.id);
    expect(transcript.messages).toHaveLength(400);
    expect(transcript.truncated).toBe(true);
    expect(()=>exportTranscriptToOpenCode({sourceId:transcript.sessionId,kind:'claude',
      title:transcript.title,directory:transcript.sourceDirectory,updated:transcript.updated,
      messages:transcript.messages,truncated:transcript.truncated})).toThrow(/truncated/i);
  });
});
