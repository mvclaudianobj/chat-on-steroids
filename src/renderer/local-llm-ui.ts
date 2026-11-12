/** Single MarksLLM settings panel; runtime and admission belong solely to main. */
import type { AppApi } from '../preload/index.js';
import type { MarksLlmAction, MarksLlmState, MarksLlmPayload } from '../main/marksllm-runtime.js';
import { t, onLanguageChange } from './i18n.js';
import { RECOMMENDED_MODEL, RECOMMENDED_ORIGIN, RECOMMENDED_LICENSE, RECOMMENDED_BYTES, REQUIRED_FREE_BYTES } from '../shared/marksllm-install.js';
import { LOCAL_LLM_MODELS, localLlmFit } from '../shared/local-llm.js';
const el=<K extends keyof HTMLElementTagNameMap>(tag:K,className='')=>{const n=document.createElement(tag);n.className=className;return n;};
function btn(parent:Element,label:string,fn:()=>void,id:string){const b=el('button','btn');b.id=id;b.type='button';b.textContent=t(label);b.addEventListener('click',fn);parent.append(b);return b;}
const GIB=1024**3;
type InstallCandidate={name:string;label:string;source:string;license:string;weightBytes:number;pullBytes:number;role:string;suitability?:string};
/** The catalog describes candidates, never installed or authorized models. Main validates every tag again. */
const catalogCandidates:InstallCandidate[]=LOCAL_LLM_MODELS.flatMap(entry=>{
 const item=entry as typeof entry & {ollamaName?:string;pullBytes?:number;weightSha256?:string;suitability?:string};
 if(!item.ollamaName||item.integrityBlocked||!item.pullBytes||!/^[a-f0-9]{64}$/.test(item.sha256??'')||!/^[a-f0-9]{64}$/.test(item.weightSha256??''))return [];
 return [{name:item.ollamaName,label:item.label,source:item.ollamaName===RECOMMENDED_MODEL?RECOMMENDED_ORIGIN:item.source,license:item.license,weightBytes:item.weightBytes,pullBytes:item.pullBytes,role:item.role,suitability:item.suitability}];
});
/** Old pre-merge builds support only the original Qwen flow. Do not invent new catalog tags. */
const installCandidates:readonly InstallCandidate[]=catalogCandidates.length?catalogCandidates:[
 {name:RECOMMENDED_MODEL,label:'Qwen2.5-Coder 7B',source:RECOMMENDED_ORIGIN,license:RECOMMENDED_LICENSE,weightBytes:RECOMMENDED_BYTES,pullBytes:REQUIRED_FREE_BYTES-GIB,role:'programmer'}
];
const candidateFor=(name:string)=>installCandidates.find(candidate=>candidate.name===name)??null;
export function createLocalLlmUi(api:Pick<AppApi,'marksLlmStatus'|'marksLlmAction'|'marksLlmRequestDownload'>,parent:Element):{refresh():Promise<void>}{
 const section=el('section','appearance-section llm-module');section.id='localLlmModule';
 const head=el('h2');head.textContent='MarksLLM';head.translate=false;
 const surface=el('div','settings-surface llm-module-content');
 const status=el('p','modules-detail');status.id='localLlmState';status.setAttribute('role','status');
 const error=el('p','modules-error');error.setAttribute('role','alert');error.hidden=true;
 const controls=el('div','llm-controls');
 const install=btn(controls,'Ollama installation guide',()=>void act('open-install'),'marksLlmInstall');
 const refreshButton=btn(controls,'Refresh local models',()=>void refresh(),'localLlmRefresh');
 const toggle=btn(controls,'Enable MarksLLM',()=>void act(current?.enabled?'disable':'enable'),'marksLlmToggle');
 const stopMesh=btn(controls,'Stop legacy Mesh-LLM',()=>void act('stop-mesh'),'marksLlmStopMesh');
 const modelLabel=el('label');modelLabel.textContent=t('Installed local model');
 const model=el('select');model.id='marksLlmModel';modelLabel.append(model);
 const contextLabel=el('label');contextLabel.textContent=t('Context limit');const context=el('input');context.type='number';context.min='256';context.max='8192';context.step='256';contextLabel.append(context);
 const tokensLabel=el('label');tokensLabel.textContent=t('Max output tokens');const tokens=el('input');tokens.type='number';tokens.min='16';tokens.max='2048';tokens.step='16';tokensLabel.append(tokens);
 const routingLabel=el('label');const routing=el('input');routing.type='checkbox';routingLabel.append(routing,document.createTextNode(t('Route by role (opt in)')));
 const roles=el('div','llm-roles');const roleInputs=new Map<string,HTMLSelectElement>();
 for(const role of ['programmer','reviewer','operator','reasoning']){const label=el('label');label.textContent=t(({programmer:'Programmer',reviewer:'Reviewer',operator:'CPU operator',reasoning:'Reasoning alternative'} as Record<string,string>)[role]!);const select=el('select');label.append(select);roles.append(label);roleInputs.set(role,select);select.addEventListener('change',()=>void act('configure',{role,model:select.value}));}
 const save=btn(controls,'Save MarksLLM settings',()=>void act('configure',{model:model.value,context:Number(context.value),maxTokens:Number(tokens.value),routeByRole:routing.checked}),'marksLlmSave');
 const testPromptLabel=el('label');testPromptLabel.textContent=t('Test prompt');const prompt=el('textarea');prompt.rows=2;prompt.maxLength=1000;prompt.value=t('Answer in one sentence: what is 2 + 2?');testPromptLabel.append(prompt);
 const run=btn(controls,'Test model',()=>void act('test',{prompt:prompt.value}),'marksLlmTest');
 const cancel=btn(controls,'Cancel inference',()=>void act('cancel'),'marksLlmCancel');
 const result=el('pre','llm-test-result');result.id='marksLlmTestResult';result.setAttribute('aria-live','polite');
 const hardware=el('p','modules-detail');hardware.id='localLlmHardware';
 const advice=el('p','modules-detail');advice.id='marksLlmDownloadAdvice';
 const setup=el('section','marksllm-setup');setup.id='marksLlmSetup';setup.setAttribute('aria-label',t('MarksLLM guided installation'));
 const setupTitle=el('h3');setupTitle.textContent=t('MarksLLM guided installation');
 const stepOllama=el('p','modules-detail');const stepModels=el('p','modules-detail');
 const downloadModelLabel=el('label');downloadModelLabel.textContent=t('Choose model to install');
 const downloadModel=el('select');downloadModel.id='marksLlmDownloadModel';downloadModel.setAttribute('aria-label',t('Choose model to install'));downloadModelLabel.append(downloadModel);
 const candidateDetails=el('p','modules-detail');candidateDetails.id='marksLlmCandidateDetails';
 const measurement=el('p','modules-detail');measurement.id='marksLlmMemoryMeasurement';
 const stepConsent=el('p','modules-detail');const stepTransfer=el('p','modules-detail');const stepTest=el('p','modules-detail');
 const progressLabel=el('p','modules-detail');progressLabel.setAttribute('role','status');progressLabel.setAttribute('aria-live','polite');
 const progressBar=el('progress');progressBar.id='marksLlmPullProgress';progressBar.max=100;progressBar.value=0;progressBar.setAttribute('aria-label',t('Model download progress'));
 const download=btn(controls,'Install selected model',()=>openConsent(),'marksLlmDownload');
 const cancelPull=btn(controls,'Cancel model download',()=>void act('cancel-download'),'marksLlmCancelDownload');
 const setupDialog=el('dialog','marksllm-consent');setupDialog.id='marksLlmConsentDialog';
 setupDialog.setAttribute('aria-labelledby','marksLlmConsentHeading');
 const dialogHeading=el('h3');dialogHeading.id='marksLlmConsentHeading';
 const dialogDetails=el('p','modules-detail');
 const diskDetails=el('p','modules-detail');
 const consentLabel=el('label','marksllm-consent-check');const consentCheck=el('input');consentCheck.type='checkbox';consentCheck.id='marksLlmExplicitConsent';const consentText=el('span');consentLabel.append(consentCheck,consentText);
 const consentActions=el('div','llm-controls');const confirm=btn(consentActions,'Confirm model download',()=>void confirmDownload(),'marksLlmConfirmDownload');
 const dismiss=btn(consentActions,'Cancel',()=>setupDialog.close(),'marksLlmDismissDownload');
 confirm.disabled=true;consentCheck.addEventListener('change',()=>{confirm.disabled=!consentCheck.checked;});
 setupDialog.append(dialogHeading,dialogDetails,diskDetails,consentLabel,consentActions);
 setup.append(setupTitle,stepOllama,stepModels,downloadModelLabel,candidateDetails,stepConsent,stepTransfer,progressBar,progressLabel,stepTest,setupDialog);
 const concurrency=el('p','modules-detail');
 surface.append(status,error,setup,hardware,measurement,modelLabel,contextLabel,tokensLabel,routingLabel,roles,testPromptLabel,controls,result,concurrency,advice);
 section.append(head,surface);parent.append(section);
 let current:MarksLlmState|null=null;let busy=false;let testing=false;let downloading=false;let consentOpener:HTMLButtonElement|null=null;let consentedModel:InstallCandidate|null=null;
 for(const item of installCandidates){const option=el('option');option.value=item.name;option.textContent=`${item.label} (${item.name})`;downloadModel.append(option);}
 downloadModel.value=candidateFor(RECOMMENDED_MODEL)?.name??installCandidates[0]?.name??'';
 downloadModel.addEventListener('change',()=>{if(!setupDialog.open)paint();});
 function paint(){
 status.textContent=current?`${t(current.enabled?'Enabled':'Off by default')} · ${current.ollamaRunning?t('Ollama running'):current.ollamaInstalled?t('Ollama stopped'):t('Ollama not installed')} · ${current.apiListening?current.apiAddress??'':''}`:t('Checking status…');
 install.textContent=t('Ollama installation guide');refreshButton.textContent=t('Refresh local models');toggle.textContent=t(current?.enabled?'Disable MarksLLM':'Enable MarksLLM');stopMesh.textContent=t('Stop legacy Mesh-LLM');stopMesh.hidden=!current?.meshRunning;stopMesh.disabled=busy||!!current?.enabled;save.textContent=t('Save MarksLLM settings');run.textContent=t('Test model');cancel.textContent=t('Cancel inference');download.textContent=t(current?.download?.stage==='cancelled'||current?.download?.stage==='error'?'Resume model installation':'Install selected model');
 cancelPull.textContent=t('Cancel model download');
 setupTitle.textContent=t('MarksLLM guided installation');setup.setAttribute('aria-label',t('MarksLLM guided installation'));
 stepOllama.textContent=`${t('Step 1 — Ollama')}: ${t(current?.ollamaRunning?'Ollama running':current?.ollamaInstalled?'Ollama stopped':'Ollama not installed')} · ${t('Install Ollama in user space only; no sudo required')}`;
 stepModels.textContent=`${t('Step 2 — Installed models')}: ${current?.installedModels?.join(', ')||t('No local models detected')}`;
 const candidate=candidateFor(downloadModel.value)??installCandidates[0]!;
 downloadModelLabel.firstChild!.textContent=t('Choose model to install');downloadModel.setAttribute('aria-label',t('Choose model to install'));
 for(const option of [...downloadModel.options]){const entry=candidateFor(option.value);if(entry)option.textContent=`${entry.label} (${entry.name}) · ${t(current?.installedModels.includes(entry.name)?'Installed':'Not installed')}`;}
 const modelForFit=LOCAL_LLM_MODELS.find(entry=>(entry as typeof entry&{ollamaName?:string}).ollamaName===candidate.name);
 const fit=modelForFit&&current?.hardware?.hardware?localLlmFit(modelForFit,current.hardware.hardware):'unknown';
 const purpose=candidate.suitability?t(candidate.suitability):t('Local models are initially suitable for summarizing and classifying. They are not recommended for heavy programming.');
 candidateDetails.textContent=`${t('Model')}: ${candidate.name} · ${t('Origin')}: ${candidate.source} · ${t('License')}: ${candidate.license} · ${t('Size')}: ${(candidate.weightBytes/1e9).toFixed(2)} GB · ${t('Required free disk')}: ${((candidate.pullBytes+GIB)/1e9).toFixed(2)} GB · ${t('Memory fit')}: ${t(fit)}. ${purpose}`;
 stepConsent.textContent=`${t('Step 3 — Confirm model')}: ${candidate.name}`;
 stepTransfer.textContent=`${t('Step 4 — Model transfer')}: ${t(current?.download?.stage??'idle')}`;
 stepTest.textContent=`${t('Step 5 — Automatic test')}: ${t(current?.download?.stage==='completed'?'completed':current?.download?.stage==='testing'?'testing':'not started')}`;
 const progress=current?.download;const pct=progress?.total?Math.min(100,Math.round(progress.completed/progress.total*100)):0;
 progressBar.value=pct;progressBar.setAttribute('aria-valuetext',`${pct}%`);
 progressLabel.textContent=progress?`${pct}% · ${((progress.speedBytesPerSecond||0)/1024**2).toFixed(1)} MiB/s · ${t(progress.message??progress.stage)}`:t('not started');
 download.disabled=busy||downloading||!current?.ollamaRunning||!!current?.installedModels.includes(candidate.name)||current?.download?.stage==='downloading'||current?.download?.stage==='verifying'||current?.download?.stage==='testing';
 downloadModel.disabled=busy||downloading||setupDialog.open;
 cancelPull.hidden=!(downloading||['downloading','verifying','testing'].includes(current?.download?.stage??''));
 cancelPull.disabled=!downloading&&!['downloading','verifying','testing'].includes(current?.download?.stage??'');
 dialogHeading.textContent=t('Confirm selected model installation');
 const consentDetails=consentedModel??candidate;
 dialogDetails.textContent=`${t('Model')}: ${consentDetails.name} · ${t('Origin')}: ${consentDetails.source} · ${t('Size')}: ${(consentDetails.weightBytes/1e9).toFixed(2)} GB · ${t('License')}: ${consentDetails.license} · ${t('Purpose')}: ${consentDetails.suitability?t(consentDetails.suitability):t('Programmer')}`;
 diskDetails.textContent=`${t('Required free disk')}: ${((consentDetails.pullBytes+GIB)/1e9).toFixed(2)} GB · ${t('Available disk')}: ${current?.freeDiskBytes===null||current?.freeDiskBytes===undefined?t('Unavailable'):(current.freeDiskBytes/1e9).toFixed(2)+' GB'}`;
 consentText.textContent=t('I authorize this exact model and origin for this download only');
 confirm.textContent=t('Confirm model download');dismiss.textContent=t('Cancel');
 modelLabel.firstChild!.textContent=t('Installed local model');contextLabel.firstChild!.textContent=t('Context limit');tokensLabel.firstChild!.textContent=t('Max output tokens');routingLabel.lastChild!.textContent=t('Route by role (opt in)');testPromptLabel.firstChild!.textContent=t('Test prompt');
 for(const [role,select] of roleInputs){select.parentElement!.firstChild!.textContent=t(({programmer:'Programmer',reviewer:'Reviewer',operator:'CPU operator',reasoning:'Reasoning alternative'} as Record<string,string>)[role]!);}
 const models=current?.installedModels??[];
 const update=(select:HTMLSelectElement,value:string|null,includeNone=false)=>{const previous=select.value;select.replaceChildren();if(includeNone){const opt=el('option');opt.value='';opt.textContent=t('Select model');select.append(opt);}for(const name of models){const opt=el('option');opt.value=name;opt.textContent=name;select.append(opt);}select.value=value??previous;if(!select.value&&models.length&&!includeNone)select.value=models[0]!;};
 if(current){update(model,current.selectedModel);for(const [role,select] of roleInputs)update(select,current.roles[role]??null,true);context.value=String(current.context);tokens.value=String(current.maxTokens);routing.checked=current.routeByRole;}
 const hw=current?.hardware.hardware;
 hardware.textContent=hw?`${t('RAM available')}: ${(hw.ramAvailableBytes/GIB).toFixed(1)} GiB · ${t('VRAM free')}: ${hw.vramFreeBytes===null?t('GPU information unavailable'):(hw.vramFreeBytes/GIB).toFixed(1)+' GiB'}`:'';
 const usage=(current as (MarksLlmState&{memoryUsage?:{model:string;ramUsedBytes:number;vramUsedBytes:number;sampledAt:number}|null})|null)?.memoryUsage;
 measurement.textContent=usage?`${t('Measured memory use')}: ${usage.model} · RAM ${(usage.ramUsedBytes/GIB).toFixed(2)} GiB · VRAM ${(usage.vramUsedBytes/GIB).toFixed(2)} GiB` :t('Memory use not measured');
 concurrency.textContent=t('One heavy model at a time. Inference is disabled until you enable MarksLLM.');
 advice.textContent=t('Qwen2.5-Coder-7B Q4_K_M: 4.68 GB, Qwen GGUF, Apache-2.0. Review free disk space and obtain separate CEO consent before download.');
 const metric=current?.latestTest;
 if(testing)result.textContent=t('Testing local model…');
 else if(metric)result.textContent=`${metric.response}\n${t('Latency')}: ${metric.latencyMs} ms · ${t('Tokens/s')}: ${metric.tokensPerSecond} · ${t('Memory used')}: ${metric.ramUsedBytes===null?t('Unavailable'):(metric.ramUsedBytes/GIB).toFixed(2)+' GiB'} / ${metric.vramUsedBytes===null?t('Unavailable'):(metric.vramUsedBytes/GIB).toFixed(2)+' GiB'}`;
 refreshButton.disabled=busy;toggle.disabled=busy||!current?.ollamaRunning&& !current?.enabled;save.disabled=busy||!models.length;run.disabled=busy||!current?.enabled||!models.length;cancel.disabled=!(testing||current?.busy);
 model.disabled=busy||!models.length;context.disabled=busy;tokens.disabled=busy;routing.disabled=busy;
 for(const select of roleInputs.values())select.disabled=busy||!models.length;
 }
 function openConsent():void{
 if(busy||downloading||!current?.ollamaRunning)return;
 const selected=candidateFor(downloadModel.value);
 if(!selected||current.installedModels.includes(selected.name))return;
 consentOpener=download;consentedModel=selected;consentCheck.checked=false;confirm.disabled=true;
 const available=current.freeDiskBytes;
 if(available===null||available<selected.pullBytes+GIB){error.hidden=false;error.textContent=t('Insufficient disk space');consentedModel=null;return;}
 paint();setupDialog.showModal();consentCheck.focus();
 }
 setupDialog.addEventListener('close',()=>{consentOpener?.focus();consentOpener=null;consentedModel=null;paint();});
 async function confirmDownload():Promise<void>{
 const requested=consentedModel?.name;
 if(!consentCheck.checked||!current?.ollamaRunning||!requested)return;
 setupDialog.close();downloading=true;paint();
 const polling=setInterval(()=>{void api.marksLlmStatus().then(reply=>{if(reply.ok){current=reply.data;paint();}}).catch(()=>{});},350);
 try{const requestDownload=api.marksLlmRequestDownload as (model?:string)=>ReturnType<AppApi['marksLlmRequestDownload']>;
 const reply=await requestDownload(requested);
 if(!reply.ok)throw Error(reply.error);current=reply.data;error.hidden=true;
 }catch(e){const message=e instanceof Error?e.message:'';
 if(message==='Native CEO consent required'){error.hidden=true;error.textContent='';}
 else {error.hidden=false;error.textContent=t(['Download cancelled','Insufficient disk space','Invalid model digest','Ollama is stopped','Ollama pull failed','Invalid pull response','Download integrity unavailable','Download failed: check network and Ollama'].includes(message)?message:'Operation failed.');}
 }finally{clearInterval(polling);downloading=false;try{const statusReply=await api.marksLlmStatus();if(statusReply.ok)current=statusReply.data;}catch{}paint();}
 }
 async function refresh(){if(busy)return;busy=true;paint();try{const reply=await api.marksLlmStatus();if(!reply.ok)throw Error(reply.error);current=reply.data;error.hidden=true;}catch(e){error.hidden=false;error.textContent=t('Status unavailable');}finally{busy=false;paint();}}
 async function act(action:MarksLlmAction,payload?:MarksLlmPayload){
 if(busy&&!['cancel','cancel-download'].includes(action))return;
 const isTest=action==='test';
 if(isTest){testing=true;result.textContent=t('Testing local model…');}
 if(!['cancel','cancel-download'].includes(action))busy=true;
 paint();
 try{const reply=await api.marksLlmAction(action,payload);if(!reply.ok)throw Error(reply.error);current=reply.data;error.hidden=true;}
 catch(e){error.hidden=false;error.textContent=e instanceof Error&&['Ollama is stopped','Selected model not installed','Model not installed','Insufficient RAM or VRAM for selected model','MarksLLM busy','MarksLLM disabled','Cancelled','Another Ollama model is loaded','Mesh-LLM is running; stop it first','Ollama model admission unavailable','Model is not selected','Model route unavailable'].includes(e.message)?t(e.message):t('Operation failed.');}
 finally{if(isTest)testing=false;if(!['cancel','cancel-download'].includes(action))busy=false;paint();}
 }
 onLanguageChange(()=>{
  // Language changes repaint labels, never discard unsaved local settings or the test prompt.
  const draft={model:model.value,context:context.value,tokens:tokens.value,routing:routing.checked,prompt:prompt.value,roles:new Map([...roleInputs].map(([role,input])=>[role,input.value]))};
  paint();
  model.value=draft.model;context.value=draft.context;tokens.value=draft.tokens;routing.checked=draft.routing;prompt.value=draft.prompt;
  for(const [role,value] of draft.roles)roleInputs.get(role)!.value=value;
 });paint();return {refresh};
}
