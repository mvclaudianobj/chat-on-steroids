/** Main-process-only, one-shot native-consent proof for the approved Ollama pull. */
import { RECOMMENDED_MODEL, RECOMMENDED_ORIGIN, RECOMMENDED_LICENSE, RECOMMENDED_BYTES, type DownloadConsent } from '../shared/marksllm-install.js';
import { localLlmDownloadableModel } from '../shared/local-llm.js';

const TTL_MS=45_000;
export type NativeMarksLlmTicket={readonly purpose:'marksllm-pull'};
const pending=new WeakMap<NativeMarksLlmTicket,{consent:DownloadConsent;expires:number}>();
const permitted=(name=RECOMMENDED_MODEL):DownloadConsent=>{
 const model=localLlmDownloadableModel(name);
 if(!model)throw Error('Native CEO consent required');
 // Preserve the approved original Qwen origin in older settings/fixtures.
 return {model:name,origin:name===RECOMMENDED_MODEL?RECOMMENDED_ORIGIN:model.source,
   license:name===RECOMMENDED_MODEL?RECOMMENDED_LICENSE:model.license,
   sizeBytes:name===RECOMMENDED_MODEL?RECOMMENDED_BYTES:model.weightBytes,confirmed:true};
};

/** Only the owner-frame IPC handler may call this, after the CEO accepts the native dialog. */
export function issueNativeMarksLlmConsent(approved:boolean,now=Date.now(),modelName=RECOMMENDED_MODEL):NativeMarksLlmTicket|null{
 if(!approved)return null;
 const consent=permitted(modelName);
 const ticket=Object.freeze({purpose:'marksllm-pull' as const});
 pending.set(ticket,{consent:Object.freeze(consent),expires:now+TTL_MS});
 return ticket;
}

/** A proof is consumed *before* any async work, including the first Ollama call. */
export function consumeNativeMarksLlmConsent(ticket:NativeMarksLlmTicket|null,expected?:Omit<DownloadConsent,'confirmed'>,now=Date.now()):DownloadConsent{
 if(!ticket||typeof ticket!=='object')throw Error('Native CEO consent required');
 const entry=pending.get(ticket);
 pending.delete(ticket);
 if(!entry||now>entry.expires||(expected!==undefined&&(expected.model!==entry.consent.model||expected.origin!==entry.consent.origin||expected.license!==entry.consent.license||expected.sizeBytes!==entry.consent.sizeBytes)))
   throw Error('Native CEO consent required');
 return entry.consent;
}

export function marksLlmConsentDetails(modelName=RECOMMENDED_MODEL):Omit<DownloadConsent,'confirmed'>{
 const {confirmed: _confirmation, ...details}=permitted(modelName);
 void _confirmation;
 return details;
}

/** A separate protected IPC owns the OS-native interaction. It never trusts a
 * renderer-supplied approval bit, sender id, frame, model, or origin. */
export async function requestNativeMarksLlmConsent<Window extends {isDestroyed():boolean;webContents:{mainFrame:unknown}}, Event extends {sender:unknown;senderFrame:unknown}>(
 event:Event,
 getWindow:()=>Window|null,
 askCEO:(window:Window,details:ReturnType<typeof marksLlmConsentDetails>)=>Promise<boolean>,
 execute:(ticket:NativeMarksLlmTicket)=>Promise<unknown>,
 modelName=RECOMMENDED_MODEL
):Promise<unknown>{
 const sameOwner=():Window|null=>{
  const owner=getWindow();
  return owner&&!owner.isDestroyed()&&event.sender===owner.webContents&&event.senderFrame===owner.webContents.mainFrame?owner:null;
 };
 const window=sameOwner();if(!window)throw Error('Window not authorized');
 const details=marksLlmConsentDetails(modelName);
 const confirmed=await askCEO(window,details);
 if(!sameOwner()||getWindow()!==window)throw Error('Window not authorized');
 if(!confirmed)throw Error('Native CEO consent required');
 const ticket=issueNativeMarksLlmConsent(true,Date.now(),modelName);
 if(!ticket)throw Error('Native CEO consent required');
 return execute(ticket);
}
