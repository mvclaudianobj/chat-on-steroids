import { describe, expect, it } from 'vitest';
import { parseJarvisPreferences } from '../src/renderer/jarvis.js';
import { jarvisVoiceSttReady, JARVIS_VOICE_PRESETS } from '../src/shared/jarvis-voice.js';

const provider = { baseUrl: '', sttMode: 'transcriptions', sttModel: '', ttsModel: '', voice: '' };
const base = { enabled: false, key: 'F8', language: '', tts: false, voice: '', engine: 'auto', audioModel: '', ttsEngine: 'auto', studioVoice: '', studioStt: false, continuous: false, earcons: true, provider,
  routing: { mode: 'off', g4f: [
    { baseUrl: '', ttsModel: 'gpt-4o-mini-tts', voice: 'alloy' },
    { baseUrl: '', ttsModel: 'gpt-4o-mini-tts', voice: 'alloy' }
  ] }, version: 2 };

describe('Jarvis preference admission', () => {
  it('starts opt-out, push-to-talk only and with no speech synthesis', () => {
    expect(parseJarvisPreferences(null)).toEqual(base);
  });
  it('only admits supported hold keys and bounded language and voice settings', () => {
    expect(parseJarvisPreferences({ enabled: true, key: 'Alt+Space', tts: 'yes', voice: 'a'.repeat(500), language: 'pt-BR<script>', continuous: 'yes' })).toEqual({
      ...base, enabled: true, language: 'pt-BRscript', voice: 'a'.repeat(120)
    });
    expect(parseJarvisPreferences({ key: 'F10', tts: true }).key).toBe('F10');
  });
  it('accepts an explicit local VoiceStudio choice and rejects unsafe cloned voice identifiers', () => {
    expect(parseJarvisPreferences({ ttsEngine: 'voice-studio', studioStt: true, studioVoice: 'sample-voice-1' })).toMatchObject({
      ttsEngine: 'voice-studio', studioStt: true, studioVoice: 'sample-voice-1'
    });
    expect(parseJarvisPreferences({ studioVoice: '../private' }).studioVoice).toBe('');
    expect(parseJarvisPreferences({ studioVoice: '<script>' }).studioVoice).toBe('');
  });
  it('moves J1/J2 saved defaults to the provider-first order but keeps an explicit J3 choice', () => {
    expect(parseJarvisPreferences({ engine: 'cliproxy' }).engine).toBe('auto');
    expect(parseJarvisPreferences({ engine: 'cliproxy', version: 2 }).engine).toBe('cliproxy');
    expect(parseJarvisPreferences({ engine: 'windows' }).engine).toBe('windows');
    expect(parseJarvisPreferences({ engine: 'provider', version: 2 }).engine).toBe('provider');
  });
  it('keeps a valid voice provider and drops unsafe URLs or names', () => {
    const ok = parseJarvisPreferences({ provider: { baseUrl: 'https://g4f.space/v1/', sttMode: 'chat-audio', sttModel: 'srv_abc:models/gemini-flash-latest', ttsModel: 'gpt-4o-mini-tts', voice: 'alloy' } });
    expect(ok.provider).toEqual({ baseUrl: 'https://g4f.space/v1', sttMode: 'chat-audio', sttModel: 'srv_abc:models/gemini-flash-latest', ttsModel: 'gpt-4o-mini-tts', voice: 'alloy' });
    expect(parseJarvisPreferences({ provider: { baseUrl: 'http://g4f.space/v1', sttModel: 'a b', voice: '<x>' } }).provider).toEqual(provider);
    expect(parseJarvisPreferences({ provider: { baseUrl: 'http://127.0.0.1:8080/v1' } }).provider.baseUrl).toBe('http://127.0.0.1:8080/v1');
  });
  it('upgrades the existing Gemini TTS-only configuration to provide microphone transcription', () => {
    const fromRevisionSeven = parseJarvisPreferences({
      enabled: true, tts: true, engine: 'auto', ttsEngine: 'provider',
      provider: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', sttMode: 'transcriptions', sttModel: '', ttsModel: 'gemini-3.8-flash-tts', voice: 'Charon' },
      version: 2
    });
    expect(fromRevisionSeven.provider.sttModel).toBe('gemini-3.5-transcribe');
    expect(jarvisVoiceSttReady(fromRevisionSeven.provider)).toBe(true);
    expect(fromRevisionSeven.provider.ttsModel).toBe('gemini-3.8-flash-tts');
    expect(fromRevisionSeven.ttsEngine).toBe('provider');
    expect(JARVIS_VOICE_PRESETS['Google Gemini TTS'].sttModel).toBe('gemini-3.5-transcribe');
    expect(parseJarvisPreferences({ provider: { ...fromRevisionSeven.provider, sttModel: 'gemini-3.8-flash' } }).provider.sttModel).toBe('gemini-3.5-transcribe');
    expect(parseJarvisPreferences({ provider: { ...fromRevisionSeven.provider, sttModel: 'gemini-3.8-flash-lite' } }).provider.sttModel).toBe('gemini-3.5-transcribe');
    // The Gemini TTS setting was sometimes copied into the STT field by earlier versions.
    // Never send a speech-generation model to the transcription endpoint.
    expect(parseJarvisPreferences({ provider: { ...fromRevisionSeven.provider, sttModel: 'gemini-3.8-flash-tts' } }).provider.sttModel).toBe('gemini-3.5-transcribe');
    expect(parseJarvisPreferences({ provider: { ...fromRevisionSeven.provider, sttModel: 'gemini-3.8-flash-lite-tts' } }).provider.sttModel).toBe('gemini-3.5-transcribe');
    expect(parseJarvisPreferences({ provider: { ...fromRevisionSeven.provider, sttModel: 'gemini-custom-audio' } }).provider.sttModel).toBe('gemini-custom-audio');
    expect(parseJarvisPreferences({ provider: { baseUrl: 'https://g4f.space/v1', sttModel: '' } }).provider.sttModel).toBe('');
  });
});
