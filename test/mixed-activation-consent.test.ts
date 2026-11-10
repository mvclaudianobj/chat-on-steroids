import { describe, expect, it } from 'vitest';
import { requireMixedActivationConsent } from '../src/main/mixed-mode/activation.js';
import type { MixedStageIdentity } from '../src/shared/mixed-runtime.js';

const stage=(engine:string,model:string|null=null):MixedStageIdentity=>({engine,model,route:null,approval:'ask',endpointProfile:'local',adapter:'engine@1'});
describe('Mixed Mode plan activation',()=>{
  it('needs at least two stages and a positive explicit native decision',async()=>{
    await expect(requireMixedActivationConsent('s',async()=>true,async()=>[stage('chatgpt')])).rejects.toThrow('at least');
    await expect(requireMixedActivationConsent('s',async()=>false,async()=>[stage('chatgpt'),stage('codex')])).rejects.toThrow('denied');
  });
  it('rejects changed destinations/models during the dialog, without granting anything',async()=>{
    const original=[stage('chatgpt'),stage('codex','model-a')];
    let current=original;
    await expect(requireMixedActivationConsent('s',async()=>{
      current=[stage('chatgpt'),stage('codex','model-b')];return true;
    },async()=>current)).rejects.toThrow('changed');
  });
  it('returns the same exact plan after native consent',async()=>{
    const expected=[stage('chatgpt'),stage('codex','model-a')];
    expect(await requireMixedActivationConsent('s',async stages=>{
      expect(stages).toEqual(expected);return true;
    },async()=>expected)).toEqual(expected);
  });
});
