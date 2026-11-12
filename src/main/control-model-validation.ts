/** Validation shared by the control endpoint and focused tests, without an engine side effect. */
import { z } from 'zod';
import { RequestError } from './control-request-error.js';
import type { ApiChatModel } from '../shared/api-chat.js';

export const controlModelId = z.string().min(1).max(80)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+\-]*$/, 'invalid model identifier');

type CatalogSource = (query: { limit: number; offset: number; modality: 'chat'; refresh?: boolean;
  route?: 'direct' | 'router' }) => Promise<{ models: Pick<ApiChatModel, 'id'>[]; total: number }>;

export async function verifyControlModel(model: string, models: CatalogSource,
  route?: 'direct' | 'router'): Promise<void> {
  if (!controlModelId.safeParse(model).success) throw new RequestError(400, 'invalid_body', 'invalid model identifier');
  const query = { limit: 200, offset: 0, modality: 'chat' as const, refresh: true,
    ...(route ? { route } : {}) };
  const first = await models(query).catch(() => { throw new RequestError(409, 'model_catalog_unavailable'); });
  if (!Number.isSafeInteger(first.total) || first.total < 0 || first.total > 2000)
    throw new RequestError(409, 'model_catalog_unavailable', 'the model catalog exceeds the verification limit');
  if (first.models.some(row => row.id === model)) return;
  for (let offset = 200; offset < first.total; offset += 200) {
    const page = await models({ ...query, offset, refresh: false })
      .catch(() => { throw new RequestError(409, 'model_catalog_unavailable'); });
    if (page.models.some(row => row.id === model)) return;
  }
  throw new RequestError(422, 'model_unknown', 'the model is not listed by the chat engine for its current route');
}
