import {expect,it,vi} from 'vitest';
import {consumeNativeMarksLlmConsent,issueNativeMarksLlmConsent,marksLlmConsentDetails,requestNativeMarksLlmConsent} from '../src/main/marksllm-consent.js';

const details=marksLlmConsentDetails();
function context(){
 const frame={id:1};const sender={mainFrame:frame};
 const window={webContents:sender,isDestroyed:()=>false};
 return {window,sender,frame,getWindow:()=>window};
}
it('refuses a missing sender or a forged iframe without calling the native dialog',async()=>{
 const {sender,frame,getWindow}=context();const ask=vi.fn(async()=>true);const execute=vi.fn(async()=>true);
 await expect(requestNativeMarksLlmConsent({sender:null,senderFrame:frame},getWindow,ask,execute)).rejects.toThrow('Window not authorized');
 await expect(requestNativeMarksLlmConsent({sender,senderFrame:{id:2}},getWindow,ask,execute)).rejects.toThrow('Window not authorized');
 expect(ask).not.toHaveBeenCalled();expect(execute).not.toHaveBeenCalled();
});
it('requires actual native approval rather than a renderer-supplied true value',async()=>{
 const {sender,frame,getWindow}=context();const execute=vi.fn();
 await expect(requestNativeMarksLlmConsent({sender,senderFrame:frame},getWindow,async()=>false,execute)).rejects.toThrow('Native CEO consent required');
 expect(execute).not.toHaveBeenCalled();
});
it('rechecks sender and main frame after awaited dialog before issuing consent',async()=>{
 const {window,sender,frame,getWindow}=context();const execute=vi.fn();
 await expect(requestNativeMarksLlmConsent({sender,senderFrame:frame},getWindow,async()=>{
  window.webContents.mainFrame={id:3};return true;
 },execute)).rejects.toThrow('Window not authorized');
 expect(execute).not.toHaveBeenCalled();
});
it('allows only a single use and rejects replay',async()=>{
 const {sender,frame,getWindow}=context();let captured:ReturnType<typeof issueNativeMarksLlmConsent>=null;
 await requestNativeMarksLlmConsent({sender,senderFrame:frame},getWindow,async()=>true,async ticket=>{captured=ticket;return true;});
 expect(captured).not.toBeNull();
 expect(consumeNativeMarksLlmConsent(captured,details)).toMatchObject({...details,confirmed:true});
 expect(()=>consumeNativeMarksLlmConsent(captured,details)).toThrow('Native CEO consent required');
});
it('invalidates ticket for different model, origin, license, size or expiry',()=>{
 for(const changed of [{model:'other:7b'},{origin:'https://example.com'},{license:'unknown'},{sizeBytes:2}]){
  const ticket=issueNativeMarksLlmConsent(true,100)!;
  expect(()=>consumeNativeMarksLlmConsent(ticket,{...details,...changed},120)).toThrow('Native CEO consent required');
  expect(()=>consumeNativeMarksLlmConsent(ticket,details,120)).toThrow('Native CEO consent required');
 }
 const ticket=issueNativeMarksLlmConsent(true,100)!;
 expect(()=>consumeNativeMarksLlmConsent(ticket,details,100+45_001)).toThrow('Native CEO consent required');
});
it('does not authorize an opaque token fabricated by renderer or API',()=>{
 expect(()=>consumeNativeMarksLlmConsent({purpose:'marksllm-pull'} as never,details)).toThrow('Native CEO consent required');
 expect(issueNativeMarksLlmConsent(false)).toBeNull();
});
it('native confirmation freezes the exact selected model even when the caller later names another',async()=>{
 const {sender,frame,getWindow}=context();
 const selected='qwen3:8b-q4_K_M';let reviewed:ReturnType<typeof marksLlmConsentDetails>|null=null;
 let approved:ReturnType<typeof issueNativeMarksLlmConsent>=null;
 await requestNativeMarksLlmConsent({sender,senderFrame:frame},getWindow,
  async (_window,details)=>{reviewed=details;return true;},async ticket=>{approved=ticket;},selected);
 expect(reviewed).toMatchObject({model:selected,license:'Apache-2.0',sizeBytes:5_225_374_496});
 expect(()=>consumeNativeMarksLlmConsent(approved,details)).toThrow('Native CEO consent required');
 expect(()=>consumeNativeMarksLlmConsent(approved,marksLlmConsentDetails(selected))).toThrow('Native CEO consent required');
 const another=issueNativeMarksLlmConsent(true,100,selected)!;
 expect(consumeNativeMarksLlmConsent(another,undefined,120).model).toBe(selected);
 expect(()=>issueNativeMarksLlmConsent(true,100,'unreviewed:latest')).toThrow('Native CEO consent required');
});
