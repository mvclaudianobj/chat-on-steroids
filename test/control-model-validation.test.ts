import { expect, it, vi } from 'vitest';
import { controlModelId, verifyControlModel } from '../src/main/control-model-validation.js';

it('rejects unknown, empty and injected model names without writing anything', async () => {
  const catalog = vi.fn(async () => ({ models: [{ id: 'gpt-5.6-codex' }], total: 1 }));
  await expect(verifyControlModel('unknown-model-9000', catalog, 'direct'))
    .rejects.toMatchObject({ status: 422, code: 'model_unknown' });
  for (const injected of ['', '  ', 'gpt-5.6-codex; rm -rf /', 'gpt-5.6-codex\nadmin',
    'gpt-5.6-codex"})', 'gpt-5.6-codex$(evil)']) {
    expect(controlModelId.safeParse(injected).success, injected).toBe(false);
    await expect(verifyControlModel(injected, catalog))
      .rejects.toMatchObject({ status: 400, code: 'invalid_body' });
  }
  expect(catalog).toHaveBeenCalledTimes(1);
});

it('accepts only an exact id on the current route, including a later catalog page', async () => {
  const catalog = vi.fn(async ({ offset, route }: { offset: number; route?: string }) => ({
    total: 201, models: offset === 0 ? [{ id: 'model-a' }] : [{ id: 'vendor/model-b' }], route
  }));
  await expect(verifyControlModel('vendor/model-b', catalog, 'router')).resolves.toBeUndefined();
  expect(catalog.mock.calls.map(args => args[0].route)).toEqual(['router', 'router']);
  await expect(verifyControlModel('vendor/model-b', async () => { throw new Error('down'); }))
    .rejects.toMatchObject({ status: 409, code: 'model_catalog_unavailable' });
});
