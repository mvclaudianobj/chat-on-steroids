/** Opt-in push-to-talk for the currently selected ChatGPT or CLIProxy chat.
 * MediaRecorder retains bounded audio only in memory until the selected transcriber consumes it.
 * J3 adds the user's OpenAI-compatible voice provider, sentence-by-sentence spoken answers with
 * barge-in, optional continuous conversation and a visible turn state.
 */
import { isApiConversationId } from '../shared/api-chat.js';
import { responseTurnId, type TimelineTurns } from '../shared/chronology.js';
import type { DictationEvent } from '../shared/dictation.js';
import type { SessionEvent } from '../shared/session.js';
import { markdownVisibleText } from '../shared/markdown-text.js';
import {
  JARVIS_VOICE_PRESETS, JARVIS_VOICE_SUGGESTIONS, emptyJarvisVoiceConfig, jarvisVoiceSttReady,
  jarvisVoiceTtsReady, parseJarvisVoiceConfig, emptyJarvisVoiceRouting, parseJarvisVoiceRouting,
  type JarvisVoiceConfig, type JarvisVoiceRouting
} from '../shared/jarvis-voice.js';
import type { AppApi } from '../preload/index.js';
import { currentLanguage, onLanguageChange, t } from './i18n.js';
import { JarvisSpeechQueue, JarvisStreamingSplitter, playEarcon, watchSilence } from './jarvis-speech.js';
import { JarvisProgressiveAudio } from './jarvis-progressive.js';
import { JarvisPlaybackMetrics } from './jarvis-playback-metrics.js';
import type { JarvisTrace } from '../shared/jarvis-trace.js';
import {
  DEFAULT_PIPER_VOICE_SETTINGS, parsePiperVoiceSettings, type PiperVoiceSettings, type PiperVoiceId
} from '../shared/jarvis-piper-voices.js';

const KEY = 'chat-marks.jarvis.settings.v1';
type Engine = 'provider' | 'cliproxy' | 'local' | 'windows' | 'voice-studio';
type EngineChoice = 'auto' | Engine;
type TtsEngine = 'auto' | 'provider' | 'local' | 'system' | 'voice-studio' | 'chatgpt-native';
export type JarvisPhase = 'idle' | 'listening' | 'stopping' | 'transcribing' | 'thinking' | 'speaking';
type Preferences = {
  enabled: boolean; key: 'F8' | 'F9' | 'F10' | 'F11'; language: string; tts: boolean; voice: string; engine: EngineChoice; audioModel: string;
  ttsEngine: TtsEngine; studioVoice: string; studioStt: boolean; continuous: boolean; earcons: boolean; provider: JarvisVoiceConfig; routing: JarvisVoiceRouting; version: 2;
};
const defaults: Preferences = {
  enabled: false, key: 'F8', language: '', tts: false, voice: '', engine: 'auto', audioModel: '',
  ttsEngine: 'auto', studioVoice: '', studioStt: false, continuous: false, earcons: true, provider: emptyJarvisVoiceConfig(), routing: emptyJarvisVoiceRouting(), version: 2
};
/** Default order once a voice provider is configured: provider → CLIProxy → local Whisper → Windows. */
const ORDER: Engine[] = ['provider', 'cliproxy', 'local', 'voice-studio', 'windows'];
const MAX_SPOKEN = 8000;

export function parseJarvisPreferences(value: unknown): Preferences {
  if (!value || typeof value !== 'object') return { ...defaults, provider: emptyJarvisVoiceConfig(), routing: emptyJarvisVoiceRouting() };
  const data = value as Partial<Omit<Preferences, 'engine' | 'version'>> & { engine?: unknown; version?: unknown };
  let engine: EngineChoice = data.engine === 'provider' || data.engine === 'cliproxy' || data.engine === 'local' || data.engine === 'windows' ? data.engine : 'auto';
  // J1/J2 stored their default "cliproxy" on every save; the J3 default adds the provider first.
  if (data.version !== 2 && engine === 'cliproxy') engine = 'auto';
  return {
    enabled: data.enabled === true,
    key: data.key === 'F9' || data.key === 'F10' || data.key === 'F11' ? data.key : 'F8',
    language: typeof data.language === 'string' ? data.language.slice(0, 35).replace(/[^a-zA-Z-]/g, '') : '',
    tts: data.tts === true,
    voice: typeof data.voice === 'string' ? data.voice.slice(0, 120) : '',
    engine,
    audioModel: typeof data.audioModel === 'string' && /^[\w./-]{0,128}$/.test(data.audioModel) ? data.audioModel : '',
    ttsEngine: data.ttsEngine === 'provider' || data.ttsEngine === 'local' || data.ttsEngine === 'system' || data.ttsEngine === 'voice-studio' || data.ttsEngine === 'chatgpt-native' ? data.ttsEngine : 'auto',
    studioVoice: typeof data.studioVoice === 'string' && /^[a-zA-Z0-9][\w.:-]{0,127}$/.test(data.studioVoice) ? data.studioVoice : '',
    studioStt: data.studioStt === true,
    continuous: data.continuous === true,
    earcons: data.earcons !== false,
    provider: parseJarvisVoiceConfig(data.provider),
    routing: parseJarvisVoiceRouting(data.routing),
    version: 2
  };
}

type ProviderCapability = { checked: boolean; primary: boolean; fallback: boolean; fallback2?: boolean; fallback3?: boolean; ffmpeg: boolean; stt: string[]; tts: string[]; error: string | null };
type Playable = { kind: 'audio'; url: string } | { kind: 'system'; text: string } | { kind: 'stream'; player: JarvisProgressiveAudio };

export interface JarvisChatActions {
  createCliProxyChat(): Promise<string | null>;
  selectChat(id: string): Promise<void> | void;
  openSettings?(): void;
  openChat?(): void;
}
type JarvisSelection = { id: string; conversationId: string | null; engine?: string; title?: string; model?: string };
export function initJarvis(api: AppApi, selected: () => JarvisSelection | null, actions?: JarvisChatActions): void {
  const trace = (step: JarvisTrace['step'], fields: Omit<JarvisTrace, 'step'> = {}): void => {
    void api.jarvisTrace?.({ step, ...fields }).catch(() => undefined);
  };
  const find = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const maybe = <T extends HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;
  const button = find<HTMLButtonElement>('jarvisTalk');
  const pauseSpeech = maybe<HTMLButtonElement>('jarvisPauseSpeech');
  const status = find<HTMLElement>('jarvisSettingsStatus');
  const targetLabel = maybe<HTMLElement>('jarvisActiveChat');
  const readiness = maybe<HTMLElement>('jarvisReadiness');
  const modelLabel = maybe<HTMLElement>('jarvisModelInfo');
  const goToChat = maybe<HTMLButtonElement>('jarvisGoToChat');
  const setupChat = maybe<HTMLButtonElement>('jarvisSetupChat');
  const enable = find<HTMLInputElement>('jarvisEnabled');
  const consent = find<HTMLInputElement>('jarvisConsent');
  const key = find<HTMLSelectElement>('jarvisKey');
  const language = find<HTMLInputElement>('jarvisLanguage');
  const tts = find<HTMLInputElement>('jarvisTts');
  const voice = find<HTMLSelectElement>('jarvisVoice');
  const engine = maybe<HTMLSelectElement>('jarvisEngine');
  const audioModel = maybe<HTMLSelectElement>('jarvisAudioModel');
  const ttsEngine = maybe<HTMLSelectElement>('jarvisTtsEngine');
  const studioVoice = maybe<HTMLSelectElement>('jarvisStudioVoice');
  const studioStt = maybe<HTMLInputElement>('jarvisStudioStt');
  const studioRefresh = maybe<HTMLButtonElement>('jarvisStudioRefresh');
  const continuous = maybe<HTMLInputElement>('jarvisContinuous');
  const earcons = maybe<HTMLInputElement>('jarvisEarcons');
  const preset = maybe<HTMLSelectElement>('jarvisProviderPreset');
  const providerUrl = maybe<HTMLInputElement>('jarvisProviderUrl');
  const sttMode = maybe<HTMLSelectElement>('jarvisSttMode');
  const sttModel = maybe<HTMLInputElement>('jarvisSttModel');
  const ttsModel = maybe<HTMLInputElement>('jarvisTtsModel');
  const providerVoice = maybe<HTMLInputElement>('jarvisProviderVoice');
  const providerStatus = maybe<HTMLElement>('jarvisProviderStatus');
  const localStatus = maybe<HTMLElement>('jarvisLocalStatus');
  const localInstall = maybe<HTMLButtonElement>('jarvisLocalInstall');
  const localModel = maybe<HTMLSelectElement>('jarvisLocalModel');
  const piperVoice = maybe<HTMLSelectElement>('jarvisPiperVoice');
  const piperSpeed = maybe<HTMLInputElement>('jarvisPiperSpeed');
  const piperVariation = maybe<HTMLInputElement>('jarvisPiperVariation');
  const piperPause = maybe<HTMLInputElement>('jarvisPiperPause');
  const piperStatus = maybe<HTMLElement>('jarvisPiperStatus');
  const piperPreview = maybe<HTMLButtonElement>('jarvisPiperPreview');
  const piperSave = maybe<HTMLButtonElement>('jarvisPiperSave');
  const piperDefaults = maybe<HTMLButtonElement>('jarvisPiperDefaults');
  const piperDownload = maybe<HTMLButtonElement>('jarvisPiperDownload');
  const routeMode = maybe<HTMLSelectElement>('jarvisRoutingMode');
  const routeStatus = maybe<HTMLElement>('jarvisG4fStatus');
  const routeFields = [1, 2].map(n => ({
    url: maybe<HTMLInputElement>(`jarvisG4f${n}Url`),
    model: maybe<HTMLInputElement>(`jarvisG4f${n}Model`),
    voice: maybe<HTMLInputElement>(`jarvisG4f${n}Voice`),
    key: maybe<HTMLInputElement>(`jarvisG4f${n}Key`)
  }));
  const stateLabel = maybe<HTMLElement>('jarvisStatus');
  const createChat = maybe<HTMLButtonElement>('jarvisCreateCliProxyChat');
  const returnChat = maybe<HTMLButtonElement>('jarvisReturnChat');
  let creating = false;
  let previousChat: string | null = null;
  let preferences = defaults;
  try { preferences = parseJarvisPreferences(JSON.parse(localStorage.getItem(KEY) ?? '{}')); } catch { /* default */ }
  enable.checked = preferences.enabled;
  key.value = preferences.key;
  language.value = preferences.language;
  tts.checked = preferences.tts;
  if (engine) engine.value = preferences.engine;
  if (ttsEngine) ttsEngine.value = preferences.ttsEngine;
  if (studioStt) studioStt.checked = preferences.studioStt;
  let studioReady = false;
  const refreshStudio = (): void => {
    if (!api.jarvisStudioVoices) return;
    void Promise.all([api.jarvisStudioVoices(), api.modulesStatus()]).then(([result, modules]) => {
      studioReady = modules.ok && Array.isArray(modules.data) &&
        modules.data.some(item => item.id === 'voice-studio' && item.running && item.supported);
      studioVoice?.replaceChildren(new Option('Choose a local voice', ''));
      if (result.ok) for (const voice of result.data) studioVoice?.append(new Option(voice.name, voice.id));
      if (studioVoice) studioVoice.value = result.ok && result.data.some(v => v.id === preferences.studioVoice) ? preferences.studioVoice : '';
      paint();
    }).catch(() => { studioReady = false; paint(); });
  };
  studioRefresh?.addEventListener('click', refreshStudio);
  refreshStudio();
  if (continuous) continuous.checked = preferences.continuous;
  if (earcons) earcons.checked = preferences.earcons;
  const showRouting = (): void => {
    if (routeMode) routeMode.value = preferences.routing.mode;
    routeFields.forEach((fields, n) => {
      const config = preferences.routing.g4f[n]!;
      if (fields.url) fields.url.value = config.baseUrl;
      if (fields.model) fields.model.value = config.ttsModel;
      if (fields.voice) fields.voice.value = config.voice;
    });
  };
  showRouting();
  const showProvider = (): void => {
    const config = preferences.provider;
    if (providerUrl) providerUrl.value = config.baseUrl;
    if (sttMode) {
      sttMode.value = config.sttMode;
      // Google's transcription endpoint is not OpenAI's /audio/transcriptions
      // or /chat/completions. Both choices would otherwise imply a fake switch.
      sttMode.disabled = config.baseUrl === 'https://generativelanguage.googleapis.com/v1beta';
    }
    if (sttModel) sttModel.value = config.sttModel;
    if (ttsModel) ttsModel.value = config.ttsModel;
    if (providerVoice) providerVoice.value = config.voice;
    if (preset) preset.value = Object.entries(JARVIS_VOICE_PRESETS).find(([, value]) => value.baseUrl === config.baseUrl)?.[0] ?? '';
  };
  showProvider();
  let consented = false;
  let attempt = 0;
  let owner: string | null = null;
  let running = false;
  let stopping = false;
  let committed = '';
  let finished = false;
  let held = false;
  let handsFree = false;
  let stopWatching: () => void = () => undefined;
  let phase: JarvisPhase = 'idle';
  let speechVoice = preferences.voice;
  let speechGroup: { turn: string; id: string } | null = null;
  let selectionIdentity = `${selected()?.id ?? ''}:${selected()?.conversationId ?? ''}`;
  let playbackMetric: JarvisPlaybackMetrics | null = null;
  let manualAnswer: string | null = null;
  const manualState = (): void => {
    window.dispatchEvent(new window.CustomEvent('jarvis:listen-state', { detail: { identity: manualAnswer } }));
  };
  const activateSpeechGroup = (sessionId: string, turnId: string): void => {
    const turn = `${sessionId}:${turnId}`;
    if (speechGroup?.turn !== turn) {
      speechGroup = { turn, id: crypto.randomUUID() };
      // Starts on the first TTS-ready clause, not when the user first spoke.
      playbackMetric = new JarvisPlaybackMetrics(performance.now());
    }
  };
  let answer: { sessionId: string; turnId: string; splitter: JarvisStreamingSplitter; spoken: number } | null = null;
  // The recorded question -> response relation also covers ordinary typed messages.
  // Each selection/voice opt-in gets a new baseline so historical answers stay silent.
  let typedWatch: {
    sessionId: string; conversationId: string; ready: boolean; questions: Set<string>;
    pending: Set<string>; spoken: Set<string>;
    streaming: { questionId: string; turnId: string; splitter: JarvisStreamingSplitter; spokenChars: number; snapshot: string } | null;
  } | null = null;
  let typedEpoch = 0;
  const resetTypedWatch = (): void => { typedWatch = null; typedEpoch++; };
  const typedSelection = () => {
    const chat = selected();
    return preferences.enabled && preferences.tts && consented && chat?.conversationId && eligible() === chat.id
      ? { sessionId: chat.id, conversationId: chat.conversationId } : null;
  };
  const activeTypedWatch = () => {
    const target = typedSelection();
    if (!target) return null;
    if (!typedWatch || typedWatch.sessionId !== target.sessionId || typedWatch.conversationId !== target.conversationId) {
      resetTypedWatch();
      typedWatch = { ...target, ready: false, questions: new Set(), pending: new Set(), spoken: new Set(), streaming: null };
    }
    return typedWatch;
  };
  // A native outbox acceptance is NOT a ChatGPT turn. Only the browser's recorded
  // user_message with this exact inputId can bind the resulting assistant turn.
  let nativePending: { sessionId: string; inputId: string; generation: number } | null = null;
  let nativePlayback: { sessionId: string; conversationId: string; messageId: string; turnId?: string } | null = null;
  let nativePoll: ReturnType<typeof setTimeout> | null = null;
  let nativePlaybackRequestEpoch = 0;
  let nativePlaybackPending = false;
  let nativePlaybackRequestTarget: { sessionId: string; conversationId: string; messageId: string } | null = null;
  let nativeDeadline: ReturnType<typeof setTimeout> | null = null;
  let answerDone = false;
  let resumeTimer: ReturnType<typeof setTimeout> | null = null;
  const recognitionAvailable = api.dictationSupported && typeof api.startDictation === 'function';
  const recorderAvailable = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined';
  const systemSpeechApi = (): boolean => typeof window !== 'undefined' &&
    'speechSynthesis' in window && typeof window.speechSynthesis?.getVoices === 'function';
  // Chromium on Linux exposes speechSynthesis even without speech-dispatcher or a voice.
  // The mere API object must not advertise an audible fallback.
  const systemSpeech = (): boolean => {
    if (!systemSpeechApi()) return false;
    try { return window.speechSynthesis.getVoices().length > 0; }
    catch { return false; }
  };
  let capability: { models: string[]; local: boolean; windows: boolean; error: string | null } = { models: [], local: false, windows: recognitionAvailable, error: null };
  let localVoice = false;
  let localStatusPending: Promise<void> | null = null;
  const refreshLocal = (): void => {
    if (!api.jarvisLocalStatus) return;
    localStatusPending = api.jarvisLocalStatus().then(reply => {
      if (!reply.ok) { if (localStatus) localStatus.textContent = reply.error; return; }
      localVoice = reply.data.tts; // Piper alone is enough to speak; Whisper is a separate capability.
      capability.local = reply.data.stt || capability.local;
      if (localStatus) localStatus.textContent = `${reply.data.version}. ${reply.data.detail}`;
      paint();
    }).catch(() => { if (localStatus) localStatus.textContent = 'Local voice status unavailable.'; }).finally(() => { localStatusPending = null; });
  };
  let piperInstalled = new Set<PiperVoiceId>();
  let piperPreviewAudio: HTMLAudioElement | null = null;
  let piperPreviewUrl: string | null = null;
  const showPiperSettings = (value: PiperVoiceSettings): void => {
    if (piperVoice) piperVoice.value = value.voice;
    if (piperSpeed) piperSpeed.value = String(value.lengthScale);
    if (piperVariation) piperVariation.value = String(value.noiseW);
    if (piperPause) piperPause.value = String(value.sentenceSilence);
  };
  const currentPiperSettings = (): PiperVoiceSettings => parsePiperVoiceSettings({
    voice: piperVoice?.value,
    lengthScale: Number(piperSpeed?.value),
    noiseW: Number(piperVariation?.value),
    sentenceSilence: Number(piperPause?.value)
  });
  const piperNotice = (label: string): void => { if (piperStatus) piperStatus.textContent = t(label); };
  const refreshPiper = (): void => {
    if (!api.jarvisLocalVoices) return;
    void api.jarvisLocalVoices().then(result => {
      if (!result.ok) { piperNotice('Local voice status unavailable.'); return; }
      piperInstalled = new Set(result.data.voices.filter(item => item.installed).map(item => item.id));
      showPiperSettings(result.data.settings);
      if (piperVoice) {
        for (const option of Array.from(piperVoice.options)) {
          const item = result.data.voices.find(voice => voice.id === option.value);
          option.text = item ? item.label + ' (' + item.quality + ', ' + item.datasetLicense + (item.installed ? '' : ', ' + t('not installed')) + ')' : option.text;
        }
      }
      piperNotice('Local Piper voice settings loaded.');
    }).catch(() => piperNotice('Local voice status unavailable.'));
  };
  refreshPiper();
  piperDefaults?.addEventListener('click', () => {
    showPiperSettings(DEFAULT_PIPER_VOICE_SETTINGS);
    piperSave?.click();
  });
  piperSave?.addEventListener('click', () => {
    if (!api.jarvisLocalVoiceSave) return;
    piperSave.disabled = true;
    void api.jarvisLocalVoiceSave(currentPiperSettings()).then(result => {
      piperNotice(result.ok ? 'Local Piper voice saved.' : 'Could not save local Piper voice.');
      if (result.ok) refreshLocal();
    }).catch(() => piperNotice('Could not save local Piper voice.'))
      .finally(() => { piperSave.disabled = false; });
  });
  piperDownload?.addEventListener('click', () => {
    if (!api.jarvisLocalVoiceInstall || !piperVoice) return;
    const chosen = currentPiperSettings().voice;
    if (chosen === 'faber' || piperInstalled.has(chosen)) {
      piperNotice('This Piper voice is already available.');
      return;
    }
    piperDownload.disabled = true;
    piperNotice('Downloading and verifying local voice models…');
    void api.jarvisLocalVoiceInstall(chosen).then(result => {
      piperNotice(result.ok ? 'Verified Piper voice installed.' : 'Piper voice download failed.');
      if (result.ok) refreshPiper();
    }).catch(() => piperNotice('Piper voice download failed.'))
      .finally(() => { piperDownload.disabled = false; });
  });
  piperPreview?.addEventListener('click', () => {
    if (!api.jarvisLocalVoicePreview) return;
    piperPreviewAudio?.pause();
    if (piperPreviewUrl) URL.revokeObjectURL(piperPreviewUrl);
    piperPreview.disabled = true;
    piperNotice('Preparing local voice preview…');
    void api.jarvisLocalVoicePreview(currentPiperSettings()).then(async result => {
      if (!result.ok) { piperNotice('Local voice preview failed.'); return; }
      piperPreviewUrl = URL.createObjectURL(new Blob([new Uint8Array(result.data.bytes)], { type: result.data.mime }));
      piperPreviewAudio = new Audio(piperPreviewUrl);
      const preview = piperPreviewAudio;
      const previewUrl = piperPreviewUrl;
      preview.addEventListener('ended', () => {
        URL.revokeObjectURL(previewUrl);
        if (piperPreviewAudio === preview) {
          piperPreviewAudio = null;
          piperPreviewUrl = null;
        }
      }, { once: true });
      await piperPreviewAudio.play();
      piperNotice('Playing local voice preview.');
    }).catch(() => piperNotice('Local voice preview failed.'))
      .finally(() => { piperPreview.disabled = false; });
  });
  let provider: ProviderCapability = { checked: false, primary: false, fallback: false, ffmpeg: false, stt: [], tts: [], error: null };
  let providerCheckGeneration = 0;
  let providerStatusConfig: string | null = null;
  let nativeFallbackSpeech = false;
  let media: { recorder: MediaRecorder; stream: MediaStream; chunks: Blob[]; bytes: number; id: number; mode: Engine } | null = null;
  // An explicit offline choice is a privacy boundary: never send its audio to a
  // remote fallback when whisper.cpp is unavailable or returns no speech.
  const modes = (): Engine[] => preferences.engine === 'auto' ? ORDER
    : preferences.engine === 'local' ? ['local']
      : [preferences.engine, ...ORDER.filter(candidate => candidate !== preferences.engine)];
  const providerReachable = (): boolean => provider.primary || provider.fallback ||
    provider.fallback2 === true || provider.fallback3 === true || (provider.checked && !provider.error);
  const usable = (mode: Engine): boolean => mode === 'windows' ? recognitionAvailable
    : recorderAvailable && (mode === 'voice-studio' ? preferences.studioStt && studioReady : mode === 'provider' ? jarvisVoiceSttReady(preferences.provider) && providerReachable()
      : mode === 'local' ? capability.local : capability.models.length > 0);
  const mode = (): Engine | null => modes().find(usable) ?? null;
  // The credential-status request is advisory and can lag the already completed
  // transcription. In auto mode an unresolved status must not silently discard a
  // completed answer; the main process owns the definitive credential check.
  const providerSpeaks = (): boolean => jarvisVoiceTtsReady(preferences.provider) && typeof api.jarvisSpeak === 'function' &&
    (preferences.ttsEngine === 'provider' || preferences.ttsEngine === 'auto');
  const usesNativeVoice = (sessionId: string, conversationId: string | null): boolean => {
    if (preferences.ttsEngine === 'chatgpt-native') return true;
    const chat = selected();
    return preferences.ttsEngine === 'auto' && !!conversationId && chat?.engine === 'chatgpt' &&
      chat.id === sessionId && chat.conversationId === conversationId;
  };
  const nativeVoiceSelected = (): boolean => {
    const chat = selected();
    return preferences.ttsEngine === 'chatgpt-native' ||
      (preferences.ttsEngine === 'auto' && chat?.engine === 'chatgpt' && !!chat.conversationId);
  };
  const localSpeaks = (): boolean => localVoice && typeof api.jarvisLocalSpeak === 'function' &&
    (preferences.ttsEngine === 'local' || preferences.ttsEngine === 'auto' || preferences.ttsEngine === 'chatgpt-native');
  /** Explicit Local, native fallback, or Auto without a provider voice uses Piper. */
  const piperFirst = (): boolean => localSpeaks() && (nativeFallbackSpeech || preferences.ttsEngine === 'local' || preferences.ttsEngine === 'chatgpt-native' || !providerSpeaks());
  const gateReason = (): JarvisTrace['reason'] => !preferences.tts ? 'tts-disabled'
    : preferences.ttsEngine === 'voice-studio' && studioReady && !!preferences.studioVoice ? 'provider'
      : piperFirst() ? 'local' : providerSpeaks() ? 'provider' : systemSpeech() ? 'system' : 'unavailable';
  const speaks = (): boolean => preferences.tts && (nativeVoiceSelected() || (preferences.ttsEngine === 'voice-studio' && studioReady && !!preferences.studioVoice) || providerSpeaks() || localSpeaks() || systemSpeech());
  const traceGate = (reason: JarvisTrace['reason'], sessionId?: string, turnId?: string): void => {
    trace('gate', { reason, sessionId, turnId, enabled: preferences.enabled, tts: preferences.tts,
      consented, target: !!eligible(), engine: preferences.ttsEngine === 'voice-studio' ? 'provider' : preferences.ttsEngine === 'chatgpt-native' ? 'local' : preferences.ttsEngine,
      providerReady: jarvisVoiceTtsReady(preferences.provider), providerChecked: provider.checked,
      providerSpeaks: providerSpeaks(), localSpeaks: localSpeaks(), systemSpeech: systemSpeech() });
  };
  const liveStreams = new Set<JarvisProgressiveAudio>();
  let activeAudio: HTMLAudioElement | null = null;
  const retainedAudioUrls = new Map<string, () => void>();
  type RouteReply = { ok: true; data: { g4f1: boolean; g4f2: boolean; error: string | null } } | { ok: false; error: string };
  const routedApi = api as AppApi & {
    jarvisVoiceRouteStatus?: (routing: JarvisVoiceRouting) => Promise<RouteReply>;
  };
  let routeCheck = 0;
  const refreshRouteStatus = (): void => {
    const generation = ++routeCheck;
    if (!routeStatus) return;
    routeFields.forEach(fields => {
      if (fields.key) { fields.key.value = ''; fields.key.placeholder = ''; fields.key.setAttribute('aria-label', t('G4F credential not verified.')); }
    });
    routeStatus.textContent = t('Checking G4F credentials…');
    if (!routedApi.jarvisVoiceRouteStatus) {
      routeStatus.textContent = t('G4F routing is unavailable in this version.');
      return;
    }
    const routing = preferences.routing;
    void routedApi.jarvisVoiceRouteStatus(routing).then(reply => {
      if (generation !== routeCheck || routing !== preferences.routing) return;
      if (!reply.ok) { routeStatus.textContent = reply.error; return; }
      const states = [reply.data.g4f1, reply.data.g4f2];
      routeFields.forEach((fields, n) => {
        if (!fields.key) return;
        const saved = states[n] === true;
        fields.key.placeholder = saved ? '••••••••' : '';
        fields.key.setAttribute('aria-label', t(saved ? 'G4F credential saved.' : 'No G4F credential saved.'));
      });
      routeStatus.textContent = reply.data.error ?? states.map((saved, n) =>
        `${t('G4F profile')} ${n + 1}: ${t(saved ? 'G4F credential saved.' : 'No G4F credential saved.')}`).join(' ');
    }).catch(() => {
      if (generation === routeCheck) routeStatus.textContent = t('G4F credential status unavailable.');
    });
  };
  const readRouting = (): JarvisVoiceRouting => parseJarvisVoiceRouting({
    mode: routeMode?.value ?? preferences.routing.mode,
    g4f: routeFields.map((fields, n) => ({
      baseUrl: fields.url?.value ?? preferences.routing.g4f[n]?.baseUrl,
      ttsModel: fields.model?.value ?? preferences.routing.g4f[n]?.ttsModel,
      voice: fields.voice?.value ?? preferences.routing.g4f[n]?.voice
    }))
  });

  const setPhase = (next: JarvisPhase): void => { phase = next; paint(); };
  const cue = (kind: 'listen' | 'done' | 'error'): void => { if (preferences.earcons) playEarcon(kind); };
  const recordFirstPlaying = (metric: JarvisPlaybackMetrics | null): void => {
    if (!metric || playbackMetric !== metric) return;
    metric.playing();
    const first = metric.snapshot().firstPlayingEventMs;
    if (first !== null) status.textContent = t('Jarvis first playback event after TTS enqueue (not verified audible): {0} ms.', [first]);
  };
  const recordEnded = (metric: JarvisPlaybackMetrics | null): void => {
    if (metric && playbackMetric === metric) metric.ended();
  };
  const publishPlayback = (): void => {
    const metric = playbackMetric;
    if (!metric) return;
    const sample = metric.summary();
    status.textContent = t('Playback events, not verified sound: first {0} ms; average gap {1} ms; segments {2}; errors {3}; queue peak {4}.',
      [sample.first ?? '—', sample.meanGap ?? '—', sample.played, sample.failures, sample.queuePeak]);
  };

  const speech = new JarvisSpeechQueue<Playable>({
    synthesize: async (text, signal, groupId) => {
      if (preferences.ttsEngine === 'voice-studio' && preferences.studioVoice && studioReady && api.jarvisStudioSpeak) {
        const reply = await api.jarvisStudioSpeak(text, preferences.studioVoice);
        if (reply.ok) return signal.aborted ? { kind: 'system', text: '' } : {
          kind: 'audio', url: URL.createObjectURL(new Blob([new Uint8Array(reply.data.bytes)], { type: reply.data.mime }))
        };
        if (!systemSpeech()) throw new Error(reply.error);
      }
      if (piperFirst()) {
        trace('speak-call', { reason: 'local' });
        const reply = await api.jarvisLocalSpeak(text);
        trace('speak-result', { reason: reply.ok ? 'success' : 'failed' });
        if (reply.ok) return signal.aborted ? { kind: 'system', text: '' }
          : { kind: 'audio', url: URL.createObjectURL(new Blob([new Uint8Array(reply.data.bytes)], { type: reply.data.mime })) };
        if (!systemSpeech()) throw new Error(reply.error);
        trace('decision', { reason: 'system' });
        return { kind: 'system', text };
      }
      if (providerSpeaks()) {
        try {
          // Start the HTTP request before the next sentence finishes: the player can begin
          // as soon as its first decodable frames arrive, without waiting for the whole MP3.
          if (api.jarvisSpeakStream && api.onJarvisSpeechStream) {
            trace('speak-call', { reason: 'stream' });
            const requestId = crypto.randomUUID();
            const player = new JarvisProgressiveAudio(requestId, api.onJarvisSpeechStream);
            liveStreams.add(player);
            if (signal.aborted) { player.cancel(); liveStreams.delete(player); return { kind: 'system', text: '' }; }
            const requestGroup = groupId ?? speechGroup?.id ?? crypto.randomUUID();
            const speakStream = api.jarvisSpeakStream as unknown as (
              provider: JarvisVoiceConfig, text: string, requestId: string, routing: JarvisVoiceRouting, groupId: string
            ) => ReturnType<NonNullable<typeof api.jarvisSpeakStream>>;
            void speakStream(preferences.provider, text, requestId, preferences.routing, requestGroup).then(reply => {
              trace('speak-result', { reason: reply.ok ? 'success' : 'failed' });
              if (!reply.ok) player.fail(new Error(reply.error));
            }).catch(error => { trace('speak-result', { reason: 'error' }); player.fail(error); });
            return { kind: 'stream', player };
          }
          const requestGroup = groupId ?? speechGroup?.id ?? crypto.randomUUID();
          trace('speak-call', { reason: 'audio' });
          const speak = api.jarvisSpeak as unknown as (
            provider: JarvisVoiceConfig, text: string, routing: JarvisVoiceRouting, groupId: string
          ) => ReturnType<typeof api.jarvisSpeak>;
          const reply = await speak(preferences.provider, text, preferences.routing, requestGroup);
          trace('speak-result', { reason: reply.ok ? 'success' : 'failed' });
          if (reply.ok) {
            if (signal.aborted) return { kind: 'system', text: '' };
            return { kind: 'audio', url: URL.createObjectURL(new Blob([new Uint8Array(reply.data.bytes)], { type: reply.data.mime })) };
          }
          if (!systemSpeech()) throw new Error(reply.error);
          status.textContent = `${t('Provider speech failed; using the system voice.')} ${reply.error}`;
        } catch (error) { if (!systemSpeech()) throw error; }
      }
      trace('decision', { reason: systemSpeech() ? 'system' : 'unavailable' });
      return { kind: 'system', text };
    },
    play: (item, signal) => new Promise<void>((resolve, reject) => {
      const metric = playbackMetric;
      if (item.kind === 'stream') {
        void item.player.play(signal, () => recordFirstPlaying(metric))
          .then(() => { if (!signal.aborted) recordEnded(metric); resolve(); }, reject)
          .finally(() => { item.player.cancel(); liveStreams.delete(item.player); });
        return;
      }
      if (signal.aborted) { if (item.kind === 'audio') URL.revokeObjectURL(item.url); resolve(); return; }
      if (item.kind === 'system') {
        if (!item.text || !systemSpeech()) { resolve(); return; }
        const utterance = new SpeechSynthesisUtterance(item.text);
        if (preferences.language) utterance.lang = preferences.language;
        const chosen = speechSynthesis.getVoices().find(candidate => candidate.voiceURI === preferences.voice);
        if (chosen) utterance.voice = chosen;
        utterance.onstart = () => recordFirstPlaying(metric);
        utterance.onend = () => { if (!signal.aborted) recordEnded(metric); resolve(); };
        utterance.onerror = () => resolve();
        signal.addEventListener('abort', () => { speechSynthesis.cancel(); resolve(); }, { once: true });
        speechSynthesis.speak(utterance);
        return;
      }
      const audio = new Audio(item.url);
      activeAudio = audio;
      let settled = false;
      const done = (error?: unknown, revoke = true): void => {
        if (settled) return;
        settled = true;
        if (activeAudio === audio) activeAudio = null;
        audio.onended = audio.onerror = audio.onplaying = null;
        if (revoke) {
          retainedAudioUrls.delete(item.url);
          URL.revokeObjectURL(item.url);
        } else retainedAudioUrls.set(item.url, () => URL.revokeObjectURL(item.url));
        if (error) reject(error); else resolve();
      };
      audio.onplaying = () => recordFirstPlaying(metric);
      audio.onended = () => { if (!signal.aborted) recordEnded(metric); done(); };
      audio.onerror = () => done(new Error('Audio playback failed'));
      signal.addEventListener('abort', () => {
        audio.pause();
        if (settled) {
          retainedAudioUrls.get(item.url)?.();
          retainedAudioUrls.delete(item.url);
        } else done();
      }, { once: true });
      void audio.play().then(() => { if (speech.paused) audio.pause(); }).catch(error => {
        if (signal.aborted) return;
        if (speech.paused && error instanceof Error && error.name === 'AbortError') done(error, false);
        else done(error);
      });
    }),
    pause: () => {
      activeAudio?.pause();
      for (const stream of liveStreams) stream.pause();
      if (systemSpeechApi()) speechSynthesis.pause();
    },
    resume: () => {
      if (activeAudio) void activeAudio.play().catch(() => undefined);
      for (const stream of liveStreams) stream.resume();
      if (systemSpeechApi()) speechSynthesis.resume();
    }
  }, {
    speaking: active => { if (active) setPhase('speaking'); else if (phase === 'speaking') setPhase(answer ? 'thinking' : 'idle'); paintSpeechPause(); },
    drained: () => {
      nativeFallbackSpeech = false;
      if (manualAnswer) { manualAnswer = null; manualState(); }
      publishPlayback(); if (answerDone) turnComplete();
    },
    error: (_error, _text, detail) => {
      playbackMetric?.failed();
      trace('speak-result', { reason: detail.stage === 'synthesize' ? 'synthesis-failed' : 'playback-failed',
        segment: detail.segment, attempt: detail.attempt, retrying: detail.retrying });
      if (!detail.retrying) status.textContent = t('Jarvis could not speak part of the answer.');
    }
  });
  const paintSpeechPause = (): void => {
    if (!pauseSpeech) return;
    pauseSpeech.hidden = !speech.speaking;
    pauseSpeech.setAttribute('aria-pressed', String(speech.paused));
    pauseSpeech.textContent = t(speech.paused ? 'Resume' : 'Pause');
  };
  pauseSpeech?.addEventListener('click', () => {
    if (!speech.speaking) return;
    if (speech.paused) speech.resume(); else speech.pause();
    paintSpeechPause();
  });
  /** Barge-in or cancel: stop the voice now, wherever it comes from. */
  const silence = (reason: JarvisTrace['reason']): void => {
    nativePlaybackRequestEpoch++;
    const pendingTarget = nativePlaybackRequestTarget;
    nativePlaybackRequestTarget = null;
    nativePlaybackPending = false;
    if (pendingTarget) {
      const nativeApi = api as AppApi & { jarvisNativeStop?: (sessionId: string, conversationId: string, messageId: string) => Promise<{ ok: boolean }> };
      void nativeApi.jarvisNativeStop?.(pendingTarget.sessionId, pendingTarget.conversationId, pendingTarget.messageId).catch(() => undefined);
    }
    if (nativePlayback) {
      const active = nativePlayback;
      nativePlayback = null;
      if (nativePoll) { clearTimeout(nativePoll); nativePoll = null; }
      const nativeApi = api as AppApi & { jarvisNativeStop?: (sessionId: string, conversationId: string, messageId: string) => Promise<{ ok: boolean }> };
      void nativeApi.jarvisNativeStop?.(active.sessionId, active.conversationId, active.messageId).catch(() => undefined);
    }
    if (manualAnswer) { manualAnswer = null; manualState(); }
    if (speech.speaking || speech.queued || liveStreams.size) trace('cancel', { reason });
    speechGroup = null;
    playbackMetric = null;
    nativeFallbackSpeech = false;
    speech.stop();
    paintSpeechPause();
    for (const stream of liveStreams) stream.cancel();
    liveStreams.clear();
    void api.jarvisSpeakCancel?.().catch(() => undefined);
    if (systemSpeechApi()) speechSynthesis.cancel();
  };
  // The timeline uses the same TTS queue and configured engine/voice as Jarvis.
  // Manual playback does not require microphone consent or Jarvis to be enabled.
  window.addEventListener('jarvis:listen-answer', event => {
    const detail = (event as CustomEvent<{ identity: string; sessionId: string; text: string }>).detail;
    if (!detail || selected()?.id !== detail.sessionId) return;
    if (manualAnswer === detail.identity) { silence('user-stop'); return; }
    const text = markdownVisibleText(detail.text, { codeBlocks: false }).trim().slice(0, MAX_SPOKEN);
    if (!text) return;
    manualAnswer = detail.identity;
    manualState();
    activateSpeechGroup(detail.sessionId, detail.identity);
    const splitter = new JarvisStreamingSplitter();
    speech.enqueue(splitter.finish(text), speechGroup?.id);
  });
  const clearNativeDeadline = (): void => {
    if (nativeDeadline) { clearTimeout(nativeDeadline); nativeDeadline = null; }
  };
  const nativeApi = api as AppApi & {
    jarvisNativeSpeak?: (sessionId: string, conversationId: string, messageId: string, turnId?: string) => Promise<{ ok: boolean; data?: { outcome: string } }>;
    jarvisNativeStop?: (sessionId: string, conversationId: string, messageId: string) => Promise<{ ok: boolean }>;
    jarvisNativePlaybackStatus?: (sessionId: string, conversationId: string, messageId: string) => Promise<{ ok: boolean; data?: { outcome: string } }>;
  };
  const pollNativePlayback = (active: NonNullable<typeof nativePlayback>): void => {
    if (nativePlayback !== active || !nativeApi.jarvisNativePlaybackStatus) return;
    nativePoll = setTimeout(() => {
      nativePoll = null;
      if (nativePlayback !== active || selected()?.id !== active.sessionId || selected()?.conversationId !== active.conversationId) return;
      void nativeApi.jarvisNativePlaybackStatus!(active.sessionId, active.conversationId, active.messageId).then(reply => {
        if (nativePlayback !== active) return;
        const outcome = reply.ok ? reply.data?.outcome : 'unavailable';
        if (outcome === 'finished') {
          nativePlayback = null;
          if (phase === 'speaking') turnComplete();
        } else pollNativePlayback(active);
      }).catch(() => {
        if (nativePlayback === active) pollNativePlayback(active);
      });
    }, 1000);
  };
  const tryNativePlayback = async (sessionId: string, conversationId: string | null, messageId: string | undefined, turnId?: string): Promise<'played' | 'failed' | 'cancelled'> => {
    if (!conversationId || !messageId || !nativeApi.jarvisNativeSpeak || !usesNativeVoice(sessionId, conversationId)) return 'failed';
    const previous = nativePlayback;
    if (previous) void nativeApi.jarvisNativeStop?.(previous.sessionId, previous.conversationId, previous.messageId).catch(() => undefined);
    nativePlayback = null;
    if (nativePoll) { clearTimeout(nativePoll); nativePoll = null; }
    const requestEpoch = ++nativePlaybackRequestEpoch;
    nativePlaybackPending = true;
    nativePlaybackRequestTarget = { sessionId, conversationId, messageId };
    const reply = await nativeApi.jarvisNativeSpeak(sessionId, conversationId, messageId, turnId).catch(() => null);
    const cancelled = requestEpoch !== nativePlaybackRequestEpoch;
    if (requestEpoch === nativePlaybackRequestEpoch) {
      nativePlaybackPending = false;
      nativePlaybackRequestTarget = null;
    }
    if (cancelled || !usesNativeVoice(sessionId, conversationId) || selected()?.id !== sessionId || selected()?.conversationId !== conversationId) {
      if (reply?.ok && reply.data?.outcome === 'played') void nativeApi.jarvisNativeStop?.(sessionId, conversationId, messageId).catch(() => undefined);
      return 'cancelled';
    }
    if (!reply?.ok || reply.data?.outcome !== 'played') return 'failed';
    nativePlayback = { sessionId, conversationId, messageId, ...(turnId ? { turnId } : {}) };
    setPhase('speaking');
    pollNativePlayback(nativePlayback);
    return 'played';
  };
  const enqueuePiperFallback = (sentences: string[], groupId: string | undefined): void => {
    if (!localSpeaks()) return;
    nativeFallbackSpeech = true;
    speech.enqueue(sentences, groupId);
  };

  const fillList = (id: string, values: readonly string[]): void => {
    const list = maybe<HTMLDataListElement>(id);
    if (!list) return;
    list.replaceChildren(...values.slice(0, 300).map(value => { const option = document.createElement('option'); option.value = value; return option; }));
  };
  fillList('jarvisProviderVoices', JARVIS_VOICE_SUGGESTIONS);
  function paintProvider(): void {
    // A saved-key indicator is a placeholder, NEVER the password field value.
    // Presence comes only from the main-process provider status, not the schema.
    const keyState = (id: string, saved: boolean, savedText: string, absentText: string): void => {
      const field = maybe<HTMLInputElement>(id);
      if (!field) return;
      field.placeholder = provider.checked && saved ? '••••••••' : '';
      field.setAttribute('aria-label', !provider.checked
        ? t('Checking the voice provider…') : provider.error && !provider.primary && !provider.fallback && !provider.fallback2 && !provider.fallback3
          ? t('Voice provider is unavailable.') : saved ? t(savedText) : t(absentText));
      field.setAttribute('aria-describedby', 'jarvisProviderStatus');
    };
    keyState('jarvisProviderKey', provider.primary, 'Primary key saved.', 'No primary key saved.');
    keyState('jarvisProviderFallbackKey', provider.fallback, 'Fallback key saved.', 'No fallback key saved.');
    keyState('jarvisProviderFallbackKey2', provider.fallback2 === true, 'Fallback key saved.', 'No fallback key saved.');
    keyState('jarvisProviderFallbackKey3', provider.fallback3 === true, 'Fallback key saved.', 'No fallback key saved.');
    if (!providerStatus) return;
    const config = preferences.provider;
    if (!config.baseUrl) { providerStatus.textContent = t('No voice provider configured.'); return; }
    // An unreadable provider must not be announced as two absent credentials.
    if (provider.error && !provider.primary && !provider.fallback && !provider.fallback2 && !provider.fallback3) { providerStatus.textContent = provider.error; return; }
    const parts = [
      provider.primary ? t('Primary key saved.') : t('No primary key saved.'),
      provider.fallback ? t('Fallback key saved.') : t('No fallback key saved.'),
      `2: ${provider.fallback2 ? t('Fallback key saved.') : t('No fallback key saved.')}`,
      `3: ${provider.fallback3 ? t('Fallback key saved.') : t('No fallback key saved.')}`
    ];
    if (provider.checked && !provider.error) parts.push(t('Model list read.'));
    if (provider.checked && !provider.error && provider.stt.length && config.sttModel && !provider.stt.includes(config.sttModel)) {
      parts.push(t("The speech-to-text model is not in the provider's model list."));
    }
    if (config.sttMode === 'chat-audio' && provider.checked && !provider.ffmpeg) parts.push(t('Chat-model transcription needs ffmpeg installed.'));
    if (provider.error) parts.push(provider.error);
    providerStatus.textContent = parts.join(' ');
  }
  const refreshProvider = (): void => {
    const generation = ++providerCheckGeneration;
    if (!api.jarvisVoiceStatus) return;
    const config = preferences.provider;
    const configKey = JSON.stringify(config);
    // A credential or model catalog observed for another URL/model is never
    // authority to arm the microphone while this configuration is still loading.
    if (providerStatusConfig !== configKey) {
      provider = { checked: false, primary: false, fallback: false, ffmpeg: false, stt: [], tts: [], error: null };
      providerStatusConfig = null;
      paint();
    }
    if (!config.baseUrl) { providerStatusConfig = null; paintProvider(); paint(); return; }
    if (providerStatus) providerStatus.textContent = t('Checking the voice provider…');
    void api.jarvisVoiceStatus(config).then(reply => {
      if (generation !== providerCheckGeneration || JSON.stringify(preferences.provider) !== JSON.stringify(config)) return;
      providerStatusConfig = configKey;
      if (!reply.ok) { provider = { ...provider, checked: true, primary: false, fallback: false, error: reply.error }; paintProvider(); paint(); return; }
      const data = reply.data;
      provider = {
        checked: true, primary: data?.primary === true, fallback: data?.fallback === true, fallback2: data?.fallback2 === true, fallback3: data?.fallback3 === true, ffmpeg: data?.ffmpeg === true,
        stt: Array.isArray(data?.stt) ? data.stt : [], tts: Array.isArray(data?.tts) ? data.tts : [],
        error: typeof data?.error === 'string' ? data.error : null
      };
      fillList('jarvisSttModels', provider.stt);
      fillList('jarvisTtsModels', provider.tts);
      paintProvider();
      paint();
    }).catch(() => {
      if (generation !== providerCheckGeneration || JSON.stringify(preferences.provider) !== JSON.stringify(config)) return;
      providerStatusConfig = configKey;
      provider = { ...provider, checked: true, primary: false, fallback: false, error: t('Voice provider is unavailable.') };
      paintProvider(); paint();
    });
  };
  const refresh = (): void => {
    refreshLocal();
    refreshProvider();
    if (!api.jarvisAudioStatus) return;
    void api.jarvisAudioStatus().then(result => {
      if (!result.ok) { capability.error = result.error; paint(); return; }
      // A reply without data (an old main process, a mocked API) keeps the last known engines.
      const data = result.data as Partial<typeof capability> | null | undefined;
      capability = {
        models: Array.isArray(data?.models) ? data.models.filter((name): name is string => typeof name === 'string') : [],
        local: data?.local === true,
        windows: data?.windows === true || recognitionAvailable,
        error: typeof data?.error === 'string' ? data.error : null
      };
      if (audioModel) {
        const selectedModel = preferences.audioModel;
        audioModel.replaceChildren(new Option(t('Detect automatically'), ''));
        for (const name of capability.models) audioModel.append(new Option(name, name));
        audioModel.value = capability.models.includes(selectedModel) ? selectedModel : '';
      }
      paint();
    }).catch(() => { capability.error = 'Transcription model catalog is unavailable.'; paint(); });
  };
  const eligible = (): string | null => {
    const chat = selected();
    if (!chat?.conversationId) return null;
    return isApiConversationId(chat.conversationId)
      ? (!chat.engine || chat.engine === 'cliproxy' ? chat.id : null)
      : (!chat.engine || chat.engine === 'chatgpt' ? chat.id : null);
  };
  const phaseText = (): string => phase === 'listening' ? t('Listening…') : phase === 'stopping' || phase === 'transcribing' ? t('Transcribing…')
    : phase === 'thinking' ? t('Thinking…') : phase === 'speaking' ? t('Speaking… press to interrupt') : '';
  function paint(): void {
    const chat = selected();
    const target = eligible();
    const native = !!target && !!chat?.conversationId && !isApiConversationId(chat.conversationId);
    const stt = mode();
    const ready = preferences.enabled && !!stt && consented && !!target && !stopping;
    // Keep the microphone discoverable in the normal ChatGPT composer, including
    // before initial opt-in. Setup is an explicit UI action and never captures audio.
    button.hidden = !native && !preferences.enabled;
    button.disabled = !ready;
    if (setupChat) {
      setupChat.hidden = !native || (ready && speaks());
      setupChat.textContent = t('Set up Jarvis');
    }
    if (targetLabel) targetLabel.textContent = !target
      ? t('No active ChatGPT conversation. Select a normal chat, then return to Jarvis settings.')
      : native ? t('Selected ChatGPT conversation: {0}', [chat?.title?.trim() || t('Current chat')])
        : t('Selected CLIProxy conversation: {0}', [chat?.title?.trim() || t('Current chat')]);
    if (goToChat) goToChat.disabled = !target;
    if (modelLabel) modelLabel.textContent = !target ? t('Select a ChatGPT conversation')
      : chat?.model ? t('Current chat model: {0}', [chat.model])
        : native ? t('ChatGPT model: use the model selected in this chat') : t('CLIProxy model: use the model selected in this chat');
    if (readiness) {
      const checks = [!preferences.enabled ? t('Enable Jarvis to start.') : !target ? t('Select a ChatGPT or CLIProxy conversation.')
        : !consented ? t('Allow microphone capture and audio transmission in Jarvis settings.')
          : stt ? t('Speech-to-text (STT) is ready.') : t('Speech-to-text (STT) is not configured or available.')];
      checks.push(!preferences.tts ? t('Spoken replies (TTS) are off. Enable Speak replies to hear ChatGPT.')
        : speaks() ? t('Spoken replies (TTS) are available.') : t('Spoken replies (TTS) need a working provider or system voice.'));
      readiness.textContent = checks.join(' ');
    }
    if (createChat) {
      // Jarvis speaks with ChatGPT and CLIProxy chats only; in a Codex, Claude or OpenCode chat the offer
      // to open another chat was clutter drawn over that chat's own route control.
      // A CLIProxy chat is already a target, so any app-run chat that is not one is an engine chat
      // (the selection does not always carry its engine).
      const engineChat = !!chat?.conversationId && isApiConversationId(chat.conversationId);
      createChat.hidden = !preferences.enabled || !!target || !actions || engineChat;
      createChat.disabled = creating;
      createChat.textContent = t(creating ? 'Creating CLIProxy chat…' : 'Open optional CLIProxy chat');
      createChat.title = t('Jarvis needs a ChatGPT or CLIProxy conversation. The voice provider configures audio, not chat.');
    }
    if (returnChat) {
      returnChat.hidden = !preferences.enabled || !previousChat || !target || !actions;
      returnChat.textContent = t('Return to previous chat');
    }
    const reason = !preferences.enabled ? t('Set up Jarvis in Settings to speak with ChatGPT.') : !target
      ? t('Jarvis needs a ChatGPT or CLIProxy conversation. The voice provider configures audio, not chat.')
      : !consented ? t('Enable microphone and audio transmission consent in Jarvis settings.')
      : !stt ? t('No transcription engine is ready. Check the voice provider URL, saved key and STT model, or choose a CLIProxy transcription model.')
      : !recorderAvailable && stt !== 'windows' ? t('This app cannot access microphone recording. Check system permissions and restart the app.')
      : '';
    const shown = running ? stopping ? 'stopping' : 'listening' : phase;
    button.dataset.state = shown;
    button.setAttribute('aria-pressed', String(running));
    button.setAttribute('aria-label', native ? t('Hold to speak to Jarvis in ChatGPT') : t('Hold to speak to Jarvis'));
    button.title = reason || (phase === 'speaking' ? t('Press to interrupt Jarvis') : t('Hold to speak to Jarvis')) + ` (${preferences.key})`;
    if (stateLabel) {
      stateLabel.dataset.state = shown;
      stateLabel.textContent = reason || phaseText();
      stateLabel.title = reason;
      // Outside a ChatGPT/CLIProxy chat the "Open optional CLIProxy chat" button already says it; the
      // long reason squeezed beside it in an engine chat's composer wrapped one letter per line.
      stateLabel.hidden = !native && !preferences.enabled || (!reason && shown === 'idle') || (!target && !createChat?.hidden);
    }
    if (!mode()) status.textContent = t('No transcription engine available. Configure a voice provider, a CLIProxy audio model, an installed local Whisper engine, or Windows speech recognition.') + (capability.error ? ` ${capability.error}` : '');
    else if (!consented) status.textContent = t('Enable microphone consent to use Jarvis.');
    else if (!eligible()) status.textContent = t('Select a ChatGPT or CLIProxy chat to use Jarvis.');
    else if (!running && !status.textContent) status.textContent = t('Jarvis is ready.');
  }
  setupChat?.addEventListener('click', () => { actions?.openSettings?.(); });
  goToChat?.addEventListener('click', () => { if (eligible()) actions?.openChat?.(); });
  createChat?.addEventListener('click', () => {
    if (!actions || creating || !preferences.enabled || eligible()) return;
    const origin = selected()?.id ?? null;
    creating = true; paint();
    void actions.createCliProxyChat().then(id => {
      if (!id) { status.textContent = t('Could not create a CLIProxy chat. Check CLIProxy settings.'); return; }
      if (origin && origin !== id) previousChat = origin;
      status.textContent = t('CLIProxy chat selected. Give microphone consent, then hold the Jarvis key to speak.');
    }).catch(() => { status.textContent = t('Could not create a CLIProxy chat. Check CLIProxy settings.'); })
      .finally(() => { creating = false; paint(); });
  });
  returnChat?.addEventListener('click', () => {
    if (!actions || !previousChat || !eligible() || running) return;
    const target = previousChat;
    void Promise.resolve(actions.selectChat(target)).then(() => { previousChat = null; paint(); })
      .catch(() => { status.textContent = t('Could not return to the previous chat.'); });
  });
  function stop(): void {
    if (!running || stopping) return;
    stopping = true;
    stopWatching(); stopWatching = () => undefined;
    status.textContent = t('Finishing dictation…');
    cue('done');
    paint();
    if (media) {
      const current = media;
      if (current.recorder.state !== 'inactive') current.recorder.stop();
      current.stream.getTracks().forEach(track => track.stop());
      return;
    }
    if (mode() !== 'windows') { running = false; stopping = false; owner = null; phase = 'idle'; paint(); return; }
    void api.stopDictation().then(reply => {
      if (!reply.ok) { cancel(); status.textContent = t(reply.error); }
    }).catch(() => { cancel(); });
  }
  function cancel(reason: JarvisTrace['reason'] = 'error', preserveSpeech = false): void {
    attempt++;
    resetTypedWatch();
    owner = null;
    committed = '';
    finished = false;
    held = false;
    handsFree = false;
    stopWatching(); stopWatching = () => undefined;
    if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = null; }
    if (media) {
      const previous = media; media = null;
      previous.recorder.ondataavailable = null;
      previous.recorder.onstop = null;
      if (previous.recorder.state !== 'inactive') previous.recorder.stop();
      previous.stream.getTracks().forEach(track => track.stop());
      previous.chunks.length = 0;
    }
    void api.jarvisCancel?.().catch(() => undefined);
    if (running) void api.stopDictation().catch(() => undefined);
    running = false;
    stopping = false;
    answer = null;
    nativePending = null;
    clearNativeDeadline();
    answerDone = false;
    if (!preserveSpeech) silence(reason);
    phase = preserveSpeech && speech.speaking ? 'speaking' : 'idle';
    paint();
  }
  /** Recorded audio goes to the first usable recorder engine; a failure tries the next one. */
  async function transcribe(id: number, first: Engine, mime: 'audio/webm' | 'audio/ogg' | 'audio/mp4', bytes: Uint8Array): Promise<{ ok: true; data: string } | { ok: false; error: string } | null> {
    const chain = [first, ...modes().filter(candidate => candidate !== first && candidate !== 'windows' && usable(candidate))];
    let last: { ok: false; error: string } = { ok: false, error: t('Transcription failed.') };
    for (const candidate of chain) {
      if (id !== attempt) return null;
      const model = preferences.audioModel && capability.models.includes(preferences.audioModel) ? preferences.audioModel : capability.models[0] ?? '';
      const speechLanguage = preferences.language || currentLanguage();
      const reply = candidate === 'provider'
        ? await api.jarvisTranscribe('provider', '', speechLanguage, mime, bytes, preferences.provider)
        : await api.jarvisTranscribe(candidate === 'voice-studio' ? 'voice-studio' : candidate === 'local' ? 'local' : 'cliproxy', model, speechLanguage, mime, bytes);
      if (reply.ok && reply.data.trim()) return reply;
      last = reply.ok ? { ok: false, error: t('No speech was recognized.') } : reply;
    }
    return last;
  }
  function start(options: { handsFree?: boolean } = {}): void {
    if (phase === 'speaking' || phase === 'thinking' || answer || nativePending || nativePlaybackPending) {
      // Barge-in: the person talks over Jarvis, so its voice stops at once.
      answer = null; nativePending = null; clearNativeDeadline(); answerDone = false; silence('new-turn');
      if (phase === 'speaking' || phase === 'thinking') phase = 'idle';
    }
    if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = null; }
    if (running && handsFree && !options.handsFree) {
      // A press during hands-free listening turns it into an ordinary hold.
      handsFree = false; stopWatching(); stopWatching = () => undefined; return;
    }
    if (running || !preferences.enabled || !consented || !mode()) { paint(); return; }
    const target = eligible();
    if (!target) { paint(); return; }
    // A new microphone turn supersedes any unfinished typed-reply watch.
    resetTypedWatch();
    const id = ++attempt;
    owner = target;
    running = true;
    stopping = false;
    handsFree = options.handsFree === true;
    committed = '';
    finished = false;
    status.textContent = t('Preparing microphone…');
    phase = 'listening';
    paint();
    const chosen = mode()!;
    if (chosen !== 'windows') {
      void navigator.mediaDevices.getUserMedia({ audio: true, video: false }).then(stream => {
        if (id !== attempt || (!held && !handsFree) || !running) { stream.getTracks().forEach(track => track.stop()); return; }
        const mime = ['audio/webm', 'audio/ogg', 'audio/mp4'].find(type => MediaRecorder.isTypeSupported(type));
        if (!mime) { stream.getTracks().forEach(track => track.stop()); cancel(); status.textContent = t('MediaRecorder audio format is unavailable.'); return; }
        const recorder = new MediaRecorder(stream, { mimeType: mime });
        const row = { recorder, stream, chunks: [] as Blob[], bytes: 0, id, mode: chosen };
        media = row;
        recorder.ondataavailable = event => {
          if (media !== row || !event.data.size) return;
          row.bytes += event.data.size;
          if (row.bytes > 12_000_000) { cancel(); status.textContent = t('Recording exceeds the 12 MB limit.'); return; }
          row.chunks.push(event.data);
        };
        recorder.onstop = () => {
          stream.getTracks().forEach(track => track.stop());
          if (media !== row) return;
          media = null;
          if (!stopping || id !== attempt || !consented || owner !== eligible()) { cancel(); return; }
          if (!row.bytes) { cancel(); status.textContent = t('No speech was sent.'); return; }
          const blob = new Blob(row.chunks, { type: mime });
          row.chunks.length = 0;
          status.textContent = t('Transcribing recorded audio…');
          phase = 'transcribing';
          paint();
          void blob.arrayBuffer().then(buffer => {
            if (id !== attempt || !stopping || !consented || owner !== eligible()) return null;
            return transcribe(id, chosen, mime as 'audio/webm' | 'audio/ogg' | 'audio/mp4', new Uint8Array(buffer));
          }).then(reply => {
            if (!reply || id !== attempt || !stopping) return;
            if (!reply.ok) { cancel(); cue('error'); status.textContent = reply.error; return; }
            committed = reply.data.trim();
            eventReceived({ type: 'status', status: 'stopped' });
          }).catch(() => { if (id === attempt) { cancel(); status.textContent = t('Transcription failed.'); } });
        };
        try { recorder.start(250); } catch { cancel(); status.textContent = t('MediaRecorder audio format is unavailable.'); return; }
        if (handsFree) {
          stopWatching = watchSilence(stream, verdict => {
            if (id !== attempt || !handsFree) return;
            if (verdict === 'end') stop();
            else { cancel(); status.textContent = t('Continuous conversation paused. Hold the key to speak again.'); }
          });
        }
        cue('listen');
        status.textContent = handsFree ? t('Listening… stop talking to send.') : t('Listening…');
      }).catch(() => { if (id === attempt) { cancel(); status.textContent = t('Dictation could not start. Check microphone access and try again.'); } });
      return;
    }
    void api.startDictation(preferences.language).then(reply => {
      if (id !== attempt) { void api.stopDictation().catch(() => undefined); return; }
      if (!reply.ok) { cancel(); status.textContent = t(reply.error); }
    }).catch(() => { if (id === attempt) { cancel(); status.textContent = t('Dictation could not start. Check microphone access and try again.'); } });
  }
  function eventReceived(event: DictationEvent): void {
    if (!running || !owner) return;
    if (selected()?.id !== owner || !consented || !preferences.enabled) { cancel(); return; }
    if (event.type === 'final' && typeof event.text === 'string') {
      const chunk = event.text.trim();
      if (chunk) committed = chunk.startsWith(committed) ? chunk : committed ? `${committed} ${chunk}` : chunk;
    } else if (event.type === 'error') {
      cancel(); status.textContent = event.message.slice(0, 240);
    } else if (event.type === 'status' && event.status === 'stopped') {
      const text = committed.trim().slice(0, 32_000);
      const target = owner;
      const shouldSend = stopping && !finished && text && target === eligible();
      finished = true;
      running = false;
      stopping = false;
      handsFree = false;
      owner = null;
      phase = shouldSend ? 'thinking' : 'idle';
      paint();
      if (!shouldSend) { status.textContent = t('No speech was sent.'); return; }
      status.textContent = t('Sending Jarvis message…');
      // Either transport can outlive the next PTT press or loss of microphone consent.
      // A late receipt belongs to the capture that submitted it, never to the new voice turn.
      const submittedAttempt = attempt;
      const currentSend = (): boolean => submittedAttempt === attempt && eligible() === target &&
        preferences.enabled && consented && phase === 'thinking';
      const chat = selected();
      if (chat?.conversationId && !isApiConversationId(chat.conversationId)) {
        const inputId = crypto.randomUUID();
        trace('send', { reason: 'accepted', sessionId: target!, inputId });
        void api.sendInput({ id: inputId, sessionId: target, text, mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null }).then(reply => {
          trace('receipt', { reason: reply.ok ? 'accepted' : 'rejected', sessionId: target!, inputId });
          if (!currentSend()) return;
          if (!reply.ok || reply.data.id !== inputId || reply.data.sessionId !== target ||
              reply.data.state === 'failed' || reply.data.state === 'cancelled') {
            status.textContent = t('Jarvis message could not be sent.'); setPhase('idle'); return;
          }
          nativePending = { sessionId: target!, inputId, generation: submittedAttempt };
          status.textContent = t('Waiting for ChatGPT to confirm the Jarvis message…');
          nativeDeadline = setTimeout(() => {
            if (nativePending?.inputId !== inputId) return;
            nativePending = null;
            trace('wait', { reason: 'not-confirmed', sessionId: target!, inputId });
            nativeDeadline = null;
            status.textContent = t('ChatGPT did not confirm the Jarvis message. Check this chat in the timeline.');
            if (phase === 'thinking') setPhase('idle');
          }, 120_000);
          void readAnswer();
        }).catch(() => { if (currentSend()) { status.textContent = t('Jarvis message could not be sent.'); setPhase('idle'); } });
      } else {
        void api.apiChatSend(target!, text).then(reply => {
          if (!currentSend()) return;
          if (reply.ok) {
            answer = { sessionId: target!, turnId: reply.data.turnId, splitter: new JarvisStreamingSplitter(), spoken: 0 };
            answerDone = false;
            status.textContent = t('Jarvis message sent to this CLIProxy chat.');
            void readAnswer();
          } else { status.textContent = t(reply.error); setPhase('idle'); }
        }).catch(() => { if (currentSend()) { status.textContent = t('Jarvis message could not be sent.'); setPhase('idle'); } });
      }
    } else if (event.type === 'status' && event.status === 'listening') status.textContent = t('Listening…');
  }
  api.onDictationEvent(eventReceived);

  /** After a spoken answer, continuous conversation listens again; otherwise Jarvis waits. */
  function turnComplete(): void {
    if (nativePlayback) return;
    answerDone = false;
    if (phase === 'thinking' || phase === 'speaking') setPhase('idle');
    if (!preferences.continuous || !preferences.enabled || !consented || running || !eligible() || !recorderAvailable) return;
    const usableRecorder = mode();
    if (!usableRecorder || usableRecorder === 'windows') return;
    // A short pause keeps the end of Jarvis's own voice out of the next recording.
    resumeTimer = setTimeout(() => { resumeTimer = null; if (!running && !answer && phase === 'idle') start({ handsFree: true }); }, 450);
  }
  let reading = false;
  let readAgain = false;
  /** Stream only a uniquely linked, new user-authored typed answer. No historical replay. */
  function readTypedFinal(
    watch: NonNullable<typeof typedWatch>, events: SessionEvent[], turns: TimelineTurns | undefined
  ): void {
    const questions = events.filter((event): event is Extract<SessionEvent, { kind: 'user_message' }> =>
      event.kind === 'user_message' && !!event.messageId && event.inputDelivery !== 'offered');
    if (!watch.ready) {
      for (const event of questions) watch.questions.add(event.messageId!);
      watch.ready = true;
      return;
    }
    for (const event of questions) {
      const id = event.messageId!;
      if (watch.questions.has(id)) continue;
      watch.questions.add(id);
      if (!event.automatic && (!event.inputId || event.inputId !== nativePending?.inputId)) {
        // A newer authored question supersedes any older pending reply, even if
        // the old server turn finishes after this message was already submitted.
        watch.pending.clear();
        watch.pending.add(id);
        watch.streaming = null;
      }
    }
    // An authored question changes response ownership, but is not itself an
    // interruption: keep speaking until the linked new answer really arrives.
    if (!turns || answer || nativePending || running || stopping) return;
    for (const questionId of watch.pending) {
      const linked = [...new Set(Object.entries(turns)
        .filter(([, turn]) => turn.questionId === questionId)
        .map(([id]) => responseTurnId(turns, id)))];
      if (linked.length !== 1) continue;
      const turnId = linked[0]!;
      const key = `${questionId}:${turnId}`;
      if (watch.spoken.has(key)) { watch.pending.delete(questionId); continue; }
      const terminal = events.find(event => event.kind === 'turn_end' && !!event.turnId &&
        responseTurnId(turns, event.turnId) === turnId);
      if (terminal && terminal.kind === 'turn_end' && terminal.outcome !== 'completed') {
        // A stopped/failed turn cannot continue speech from buffered partials.
        if (watch.streaming?.turnId === turnId || (nativePlayback?.sessionId === watch.sessionId && nativePlayback.conversationId === watch.conversationId))
          silence(terminal.outcome === 'stopped' ? 'user-stop' : 'failed');
        watch.pending.delete(questionId);
        watch.streaming = null;
        watch.spoken.add(key);
        continue;
      }
      const messages = new Map<string, Extract<SessionEvent, { kind: 'assistant_message' }>>();
      for (const event of events) {
        if (event.kind === 'assistant_message' && event.turnId &&
            responseTurnId(turns, event.turnId) === turnId) messages.set(event.messageId ?? String(event.seq), event);
      }
      const text = [...messages.values()].map(event => event.message.text).join('\n\n');
      if (!text.trim()) continue;
      if (watch.streaming?.turnId !== turnId && (speech.speaking || speech.queued)) silence('new-turn');
      if (nativePlayback && (nativePlayback.sessionId !== watch.sessionId || nativePlayback.conversationId !== watch.conversationId ||
          nativePlayback.messageId !== [...messages.values()].at(-1)?.messageId)) silence('new-turn');
      if (!watch.streaming || watch.streaming.questionId !== questionId || watch.streaming.turnId !== turnId) {
        watch.streaming = { questionId, turnId, splitter: new JarvisStreamingSplitter(), spokenChars: 0, snapshot: '' };
      }
      const streaming = watch.streaming;
      // Recorder snapshots must extend the same response. A replacement or
      // retraction must not cause already spoken text to be played twice.
      if (streaming.snapshot && !text.startsWith(streaming.snapshot)) continue;
      streaming.snapshot = text;
      const complete = !!terminal;
      const nativeVoice = usesNativeVoice(watch.sessionId, watch.conversationId);
      const sentences = nativeVoice ? (complete ? streaming.splitter.finish(text) : [])
        : complete ? streaming.splitter.finish(text) : streaming.splitter.push(text);
      const bounded = sentences.filter(sentence => {
        streaming.spokenChars += sentence.length;
        return streaming.spokenChars <= MAX_SPOKEN;
      });
      if (speaks() && bounded.length) {
        activateSpeechGroup(watch.sessionId, turnId);
        playbackMetric?.queued(bounded.length + speech.queued);
        if (nativeVoice && complete) {
          const lastMessage = [...messages.values()].at(-1);
          void tryNativePlayback(watch.sessionId, watch.conversationId, lastMessage?.messageId, lastMessage?.turnId).then(result => {
            if (result === 'failed' && usesNativeVoice(watch.sessionId, watch.conversationId) && localSpeaks() && watch === typedWatch &&
                selected()?.id === watch.sessionId && selected()?.conversationId === watch.conversationId)
              enqueuePiperFallback(bounded, speechGroup?.id);
          });
        } else if (!nativeVoice) speech.enqueue(bounded, speechGroup?.id);
      }
      if (complete) {
        watch.spoken.add(key);
        watch.pending.delete(questionId);
        watch.streaming = null;
      }
    }
    // Session reads are bounded, so keep only identities that can still be observed.
    while (watch.questions.size > 160) watch.questions.delete(watch.questions.values().next().value!);
    while (watch.spoken.size > 160) watch.spoken.delete(watch.spoken.values().next().value!);
  }
  /** Streamed answer text becomes speech sentence by sentence while the chat is still writing. */
  async function readAnswer(): Promise<void> {
    if (reading) { readAgain = true; return; }
    reading = true;
    try {
      // The first finished answer can race the initial asynchronous Piper check.
      // Resolve it before applying the TTS gate, without substituting a remote voice.
      if (preferences.tts && preferences.ttsEngine === 'local' && localStatusPending)
        await Promise.race([localStatusPending, new Promise<void>(resolve => setTimeout(resolve, 3000))]);
      do {
        readAgain = false;
        let current = answer;
        const pending = nativePending;
        const typed = activeTypedWatch();
        const epoch = typedEpoch;
        if (!current && !pending && !typed) return;
        if (!api.getSession) { trace('wait', { reason: 'unavailable', sessionId: (current ?? pending ?? typed)?.sessionId }); return; }
        const sessionId = (current ?? pending ?? typed)!.sessionId;
        const reply = await api.getSession(sessionId, { limit: 80 });
        if (!reply.ok || answer !== current || nativePending !== pending) { trace('wait', { reason: 'stale', sessionId }); continue; }
        if (typed && (typed !== typedWatch || epoch !== typedEpoch)) continue;
        if (selected()?.id !== sessionId) return; // Selection already detached the old watch; do not silence its voice.
        if (!consented || !preferences.enabled) { cancel(); return; }
        let page = reply.data;
        // The native outbox stores the exact inputId on its confirmed user bubble, but
        // the ordinary timeline exposes only 80 recent events. A long tool-heavy turn
        // can push that bubble out of the window before a response arrives. Expand
        // this one read while pending, never guessing an answer from nearby messages.
        if (pending && page.total > 80 && !page.events.some(event => event.kind === 'user_message' &&
            event.inputId === pending.inputId && event.inputDelivery === 'confirmed')) {
          const expanded = await api.getSession(sessionId, { limit: 1000 });
          if (!expanded.ok || answer !== current || nativePending !== pending ||
              (typed && (typed !== typedWatch || epoch !== typedEpoch))) continue;
          if (selected()?.id !== sessionId) return;
          if (!consented || !preferences.enabled) { cancel(); return; }
          page = expanded.data;
        }
        if (typed && typedSelection()?.conversationId === typed.conversationId) {
          readTypedFinal(typed, page.events, page.summary?.timelineTurns);
        }
        if (pending) {
          if (pending.generation !== attempt || phase !== 'thinking') { nativePending = null; return; }
          const submitted = page.events.filter((event): event is Extract<SessionEvent, { kind: 'user_message' }> =>
            event.kind === 'user_message').find(event => event.inputId === pending.inputId &&
            event.inputDelivery === 'confirmed' && (!!event.messageId || !!event.turnId));
          if (!submitted) { trace('wait', { reason: 'not-confirmed', sessionId, inputId: pending.inputId }); continue; }
          trace('observed', { reason: 'accepted', sessionId, inputId: pending.inputId, messageId: submitted.messageId });
          // ChatGPT's native user-message turnId is not the response turnId. The recorder's
          // exact questionId -> response-turn relation is the only valid bridge between them.
          // The relation may arrive after the confirmed input: wait for the next session change.
          const turns = page.summary?.timelineTurns;
          const linked = turns && submitted.messageId
            ? [...new Set(Object.entries(turns)
              .filter(([, turn]) => turn.questionId === submitted.messageId)
              .map(([id]) => responseTurnId(turns, id)))] : [];
          // No recorded relation or two independent responses: leave the input pending.
          const responseTurn = linked.length === 1 ? linked[0] : null;
          if (!responseTurn) { trace('wait', { reason: linked.length ? 'ambiguous-link' : 'no-link', sessionId, inputId: pending.inputId, messageId: submitted.messageId }); continue; }
          trace('observed', { reason: 'accepted', sessionId, messageId: submitted.messageId, turnId: responseTurn });
          nativePending = null;
          clearNativeDeadline();
          current = { sessionId: pending.sessionId, turnId: responseTurn, splitter: new JarvisStreamingSplitter(), spoken: 0 };
          answer = current;
          status.textContent = t('Jarvis message delivered to ChatGPT.');
        }
        if (!current) continue;
        const messages = new Map<string, Extract<SessionEvent, { kind: 'assistant_message' }>>();
        let terminal: Extract<SessionEvent, { kind: 'turn_end' }> | null = null;
        const turns = page.summary?.timelineTurns;
        for (const event of page.events) {
          if (!event.turnId || responseTurnId(turns, event.turnId) !== current.turnId) continue;
          if (event.kind === 'assistant_message') messages.set(event.messageId ?? String(event.seq), event);
          else if (event.kind === 'turn_end') terminal = event;
        }
        if (terminal && terminal.outcome !== 'completed') {
          answer = null;
          answerDone = false;
          silence(terminal.outcome === 'stopped' ? 'user-stop' : 'failed');
          if (phase === 'thinking') setPhase('idle');
          continue;
        }
        const ended = !!terminal;
        const text = [...messages.values()].map(event => event.message.text).join('\n\n');
        traceGate(gateReason(), sessionId, current.turnId);
        if (speaks()) {
          const conversationId = selected()?.id === sessionId ? selected()?.conversationId ?? null : null;
          const nativeVoice = usesNativeVoice(sessionId, conversationId);
          const sentences = (nativeVoice ? (ended ? current.splitter.finish(text) : [])
            : ended ? current.splitter.finish(text) : current.splitter.push(text)).filter(sentence => {
            current.spoken += sentence.length;
            return current.spoken <= MAX_SPOKEN;
          });
          const lastMessage = [...messages.values()].at(-1);
          if (sentences.length) activateSpeechGroup(current.sessionId, current.turnId);
          if (sentences.length) playbackMetric?.queued(sentences.length + speech.queued);
          trace('decision', { reason: sentences.length ? 'accepted' : text ? 'empty-sentences' : 'no-text', sessionId, turnId: current.turnId });
          if (nativeVoice && ended && lastMessage?.messageId && sentences.length) {
            const result = await tryNativePlayback(sessionId, conversationId, lastMessage.messageId, lastMessage.turnId);
            if (result === 'failed' && usesNativeVoice(sessionId, conversationId) && selected()?.id === sessionId &&
                selected()?.conversationId === conversationId && localSpeaks()) {
              trace('decision', { reason: 'failed', sessionId, turnId: current.turnId });
              enqueuePiperFallback(sentences, speechGroup?.id);
            }
          } else if (!nativeVoice) speech.enqueue(sentences, speechGroup?.id);
        } else {
          trace('decision', { reason: !preferences.tts ? 'tts-disabled' : 'unavailable', sessionId, turnId: current.turnId });
        }
        if (ended) {
          answer = null;
          answerDone = true;
          if (!speech.speaking && !speech.queued && !nativePlayback) turnComplete();
        }
      } while (readAgain);
    } catch { trace('wait', { reason: 'error' }); /* the next session change retries */ }
    finally { reading = false; }
  }
  api.onSessionChanged(change => {
    const expected = answer ?? nativePending;
    const watch = typedSelection();
    if (!expected && !watch) return;
    if (change?.sessionIds && !change.sessionIds.includes((expected ?? watch)!.sessionId)) return;
    void readAnswer();
  });

  const readProvider = (): JarvisVoiceConfig => parseJarvisVoiceConfig({
    baseUrl: providerUrl?.value ?? preferences.provider.baseUrl, sttMode: sttMode?.value ?? preferences.provider.sttMode,
    sttModel: sttModel?.value ?? preferences.provider.sttModel, ttsModel: ttsModel?.value ?? preferences.provider.ttsModel,
    voice: providerVoice?.value ?? preferences.provider.voice
  });
  function persist(): void {
    if ((!enable.checked || !tts.checked) &&
        (running || stopping || nativePending || answer || phase === 'thinking' || speech.speaking))
      cancel(!enable.checked ? 'jarvis-disabled' : 'tts-disabled');
    resetTypedWatch();
    const before = JSON.stringify(preferences.provider);
    const oldRouting = JSON.stringify(preferences.routing);
    preferences = parseJarvisPreferences({
      enabled: enable.checked, key: key.value, language: language.value, tts: tts.checked, voice: voice.value, engine: engine?.value ?? preferences.engine,
      audioModel: audioModel?.value ?? preferences.audioModel, ttsEngine: ttsEngine?.value ?? preferences.ttsEngine,
      studioVoice: studioVoice?.value ?? preferences.studioVoice,
      studioStt: studioStt?.checked ?? preferences.studioStt,
      continuous: continuous?.checked ?? preferences.continuous, earcons: earcons?.checked ?? preferences.earcons,
      provider: readProvider(), routing: readRouting(), version: 2
    });
    try { localStorage.setItem(KEY, JSON.stringify(preferences)); } catch { /* preferences stay for this session */ }
    if (!preferences.enabled && phase !== 'idle') cancel('jarvis-disabled');
    if (JSON.stringify(preferences.provider) !== before) { showProvider(); refreshProvider(); }
    else if (preferences.enabled) refresh();
    if (JSON.stringify(preferences.routing) !== oldRouting) { showRouting(); refreshRouteStatus(); }
    paintProvider();
    paint();
    void readAnswer();
  }
  for (const element of [enable, key, language, tts, voice, engine, audioModel, ttsEngine, studioVoice, studioStt, continuous, earcons, providerUrl, sttMode, sttModel, ttsModel, providerVoice,
    routeMode, ...routeFields.flatMap(fields => [fields.url, fields.model, fields.voice])]) element?.addEventListener('change', persist);
  localInstall?.addEventListener('click', () => {
    if (!api.jarvisLocalInstall) return;
    localInstall.disabled = true;
    if (localStatus) localStatus.textContent = 'Downloading and verifying local voice models…';
    void api.jarvisLocalInstall(localModel?.value === 'small' ? 'small' : 'base').then(reply => {
      if (localStatus) localStatus.textContent = reply.ok ? `${reply.data.version}. ${reply.data.detail}` : reply.error;
      if (reply.ok) refresh();
    }).catch(error => { if (localStatus) localStatus.textContent = String(error); })
      .finally(() => { localInstall.disabled = false; });
  });
  preset?.addEventListener('change', () => {
    const chosen = JARVIS_VOICE_PRESETS[preset.value as keyof typeof JARVIS_VOICE_PRESETS];
    if (!chosen) return;
    if (providerUrl) providerUrl.value = chosen.baseUrl;
    if (sttMode) sttMode.value = chosen.sttMode;
    if (sttModel) sttModel.value = chosen.sttModel;
    if (ttsModel) ttsModel.value = chosen.ttsModel;
    if (providerVoice) providerVoice.value = chosen.voice;
    persist();
  });
  maybe<HTMLButtonElement>('jarvisSaveKeys')?.addEventListener('click', () => {
    const primary = maybe<HTMLInputElement>('jarvisProviderKey');
    const fallback = maybe<HTMLInputElement>('jarvisProviderFallbackKey');
    const fallback2 = maybe<HTMLInputElement>('jarvisProviderFallbackKey2');
    const fallback3 = maybe<HTMLInputElement>('jarvisProviderFallbackKey3');
    const password = maybe<HTMLInputElement>('jarvisVaultPassword');
    const say = (text: string): void => { if (providerStatus) providerStatus.textContent = text; };
    const baseUrl = preferences.provider.baseUrl;
    if (!baseUrl) { say(t('Enter the provider URL first.')); return; }
    if (!password?.value) { say(t('Enter the vault master password first.')); password?.focus(); return; }
    const writes = ([['primary', primary], ['fallback', fallback], ['fallback2', fallback2], ['fallback3', fallback3]] as const).filter(([, field]) => field?.value.trim());
    if (!writes.length) { say(t('Enter a key to save.')); return; }
    void (async () => {
      for (const [slot, field] of writes) {
        const reply = await api.jarvisVoiceSetKey(slot, baseUrl, field!.value, password.value);
        if (!reply.ok) { say(reply.error); return; }
        field!.value = '';
      }
      password.value = '';
      say(t('Keys saved in the vault.'));
      refreshProvider();
    })().catch(() => say(t('The keys could not be saved.')));
  });
  maybe<HTMLButtonElement>('jarvisG4fSaveKeys')?.addEventListener('click', () => {
    const writes = routeFields.flatMap((fields, n) => fields.key?.value.trim()
      ? [{ slot: (n === 0 ? 'g4f1' : 'g4f2') as 'g4f1' | 'g4f2', key: fields.key,
        value: fields.key.value.trim(), url: readRouting().g4f[n]!.baseUrl }] : []);
    if (!writes.length) { if (routeStatus) routeStatus.textContent = t('Enter a G4F key to save.'); return; }
    if (writes.some(write => !write.url)) { if (routeStatus) routeStatus.textContent = t('Enter the G4F profile URL first.'); return; }
    const password = maybe<HTMLInputElement>('jarvisVaultPassword');
    if (!password?.value) { if (routeStatus) routeStatus.textContent = t('Enter the vault master password first.'); password?.focus(); return; }
    const master = password.value;
    const saveKey = api.jarvisVoiceSetKey as unknown as (slot: 'g4f1' | 'g4f2', url: string, value: string, password: string) =>
      ReturnType<typeof api.jarvisVoiceSetKey>;
    void (async () => {
      for (const write of writes) {
        const reply = await saveKey(write.slot, write.url, write.value, master);
        if (!reply.ok) { if (routeStatus) routeStatus.textContent = reply.error; return; }
        write.key.value = '';
      }
      password.value = '';
      refreshRouteStatus();
    })().catch(() => { if (routeStatus) routeStatus.textContent = t('G4F key could not be saved.'); });
  });
  maybe<HTMLButtonElement>('jarvisTestProviderVoice')?.addEventListener('click', () => {
    const button = maybe<HTMLButtonElement>('jarvisTestProviderVoice');
    if (!button || !api.jarvisSpeak) return;
    persist();
    if (!jarvisVoiceTtsReady(preferences.provider)) { if (providerStatus) providerStatus.textContent = 'Configure a voice and TTS model first.'; return; }
    const config = { ...preferences.provider };
    button.disabled = true;
    if (providerStatus) providerStatus.textContent = 'Generating a PT-BR audio sample…';
    void api.jarvisSpeak(config, 'Olá! Aqui é o Jarvis do Chat Marks. Estou testando minha voz natural em português brasileiro.')
      .then(async reply => {
        if (!reply.ok) throw new Error(reply.error);
        const audio = new Audio(URL.createObjectURL(new Blob([new Uint8Array(reply.data.bytes)], { type: reply.data.mime })));
        try { await audio.play(); await new Promise<void>((resolve, reject) => { audio.onended = () => resolve(); audio.onerror = () => reject(new Error('Audio playback failed.')); });
          if (providerStatus) providerStatus.textContent = 'Voice test completed.';
        } finally { URL.revokeObjectURL(audio.src); }
      }).catch(error => { if (providerStatus) providerStatus.textContent = error instanceof Error ? error.message.slice(0, 240) : 'Voice test failed.'; })
      .finally(() => { button.disabled = false; });
  });
  let consentRequest = 0;
  consent.addEventListener('change', () => {
    const enabled = consent.checked;
    const epoch = ++consentRequest;
    consented = false;
    if (!enabled) cancel('microphone-revoked');
    resetTypedWatch();
    paint();
    void api.jarvisMicrophoneConsent(enabled).then(reply => {
      if (epoch !== consentRequest) return;
      consented = reply.ok && reply.data === enabled && enabled;
      consent.checked = reply.ok ? reply.data : false;
      if (!reply.ok) status.textContent = t('Microphone consent could not be saved.');
      paint();
      if (consented) void readAnswer();
    }).catch(() => {
      if (epoch !== consentRequest) return;
      consented = false; consent.checked = false;
      status.textContent = t('Microphone consent could not be saved.');
      paint();
    });
  });
  const fillVoices = (): void => {
    if (!systemSpeechApi()) return;
    const voices = speechSynthesis.getVoices();
    voice.replaceChildren(new Option(t('System default'), ''));
    for (const candidate of voices) voice.appendChild(new Option(`${candidate.name} (${candidate.lang})`, candidate.voiceURI));
    voice.value = speechVoice;
  };
  fillVoices();
  if (systemSpeechApi()) speechSynthesis.addEventListener('voiceschanged', () => { fillVoices(); paint(); });
  voice.addEventListener('change', () => { speechVoice = voice.value; });
  maybe<HTMLButtonElement>('jarvisRefreshAudio')?.addEventListener('click', refresh);
  button.addEventListener('pointerdown', event => { if (event.button !== 0 || button.disabled) return; event.preventDefault(); held = true; button.setPointerCapture(event.pointerId); start(); });
  button.addEventListener('pointerup', () => { if (held) { held = false; stop(); } });
  button.addEventListener('lostpointercapture', () => { if (held) { held = false; stop(); } });
  const input = find<HTMLTextAreaElement>('chatInput');
  input.addEventListener('keydown', event => {
    if (event.code !== preferences.key || event.repeat || event.altKey || event.ctrlKey || event.metaKey || !preferences.enabled) return;
    event.preventDefault(); held = true; start();
  });
  window.addEventListener('keyup', event => { if (held && event.code === preferences.key) { held = false; stop(); } }, true);
  // Changing window focus alone does not revoke a completed answer's audio queue.
  // An active microphone capture must still stop when it loses focus.
  window.addEventListener('blur', () => { held = false; if (running || stopping) cancel('focus-lost'); });
  window.addEventListener('jarvis:selection', () => {
    const identity = `${selected()?.id ?? ''}:${selected()?.conversationId ?? ''}`;
    if (identity === selectionIdentity) return;
    selectionIdentity = identity;
    // Switching chats abandons capture/turn ownership, never an already-playing
    // response. Its queue continues to drain in the original voice and order.
    if (running || stopping || nativePending || answer || phase === 'thinking')
      cancel('chat-switch', true);
    resetTypedWatch();
    paint();
    void readAnswer();
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden && (running || stopping)) cancel('focus-lost'); });
  window.addEventListener('beforeunload', () => cancel('window-close'), { once: true });
  onLanguageChange(paint);
  // Only permission survives reload. Running capture/turn ownership never does.
  void api.jarvisMicrophoneConsent().then(reply => {
    if (consentRequest || !reply.ok) return;
    consented = reply.data;
    consent.checked = reply.data;
    paint();
  }).catch(() => undefined);
  refresh();
  refreshRouteStatus();
  paintProvider();
  paint();
}
