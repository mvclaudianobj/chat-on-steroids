import { z } from 'zod';
import { AGENT_ENGINE_IDS, AGENT_ENGINE_ROUTES } from './agent-engine.js';
import { API_CHAT_APPROVAL_MODES, API_CHAT_EFFORTS } from './api-chat.js';

export const MIXED_MODE_STATE = 'marks-mixed-mode';
const commonStep = {
  id: z.string().uuid(), model: z.string().min(1).max(200).nullable(), effort: z.enum(API_CHAT_EFFORTS).nullable(),
  approval: z.enum(API_CHAT_APPROVAL_MODES), limits: z.object({
    maxTurnsPerHour: z.number().int().min(1).max(1000).nullable(), maxTokensPerDay: z.number().int().min(1).max(100_000_000).nullable()
  }).strict()
};
const routedStep = (engine: 'codex' | 'claude') => z.object({ ...commonStep, engine: z.literal(engine), route: z.enum(AGENT_ENGINE_ROUTES).optional() }).strict();
const unroutedStep = (engine: Exclude<typeof AGENT_ENGINE_IDS[number], 'codex' | 'claude'>) => z.object({ ...commonStep, engine: z.literal(engine), route: z.never().optional() }).strict();
/**
 * ChatGPT web as a step (2.1.49.3): the chat's account answers with its own default model, so a
 * ChatGPT step has no model, route or effort of its own to choose.
 */
const chatgptStep = z.object({ ...commonStep, engine: z.literal('chatgpt'), model: z.null(), effort: z.null(), route: z.never().optional() }).strict();
export const mixedStepSchema = z.discriminatedUnion('engine', [
  chatgptStep, unroutedStep('cliproxy'), unroutedStep('opencode'), routedStep('codex'), routedStep('claude'), unroutedStep('markscode')
]);
/** The engines a new list proposes, in this order, leaving out the chat's own engine. */
export const MIXED_DEFAULT_ORDER = ['chatgpt', 'codex', 'claude', 'opencode'] as const;
export const mixedChatSchema = z.object({ enabled: z.boolean(), steps: z.array(mixedStepSchema).min(1).max(8) }).strict().superRefine((chat, context) => {
  if (chat.enabled) chat.steps.forEach((step, index) => {
    if (step.engine === 'chatgpt') return;
    if (!step.model || !step.model.trim() || step.model.trim().toLowerCase() === 'default') context.addIssue({ code: z.ZodIssueCode.custom, message: 'Enabled steps need a concrete model', path: ['steps', index, 'model'] });
  });
});
export const mixedStoreSchema = z.record(z.string().regex(/^[0-9a-z-]{8,64}$/i), mixedChatSchema);
export type MixedModeStep = z.infer<typeof mixedStepSchema>;
export type MixedModeEngine = MixedModeStep['engine'];
export type MixedModeChat = z.infer<typeof mixedChatSchema>;
