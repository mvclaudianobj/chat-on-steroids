import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { assertCompanyRpgMotion } = require('../scripts/fixtures/company-animation-check.cjs');
const { removeHostApprovalFixture } = require('../scripts/fixtures/host-approval-cleanup.cjs');

describe('Windows UI check regressions (CTO review R1)', () => {
  it('fails when the Windows compositor is running but the RPG is paused', () => {
    const motion = { visible:true, hidden:false, frames:2, active:false };
    expect(() => assertCompanyRpgMotion(motion, true)).toThrow('Visible scene must be animatable');
    expect(assertCompanyRpgMotion({ ...motion, active:true }, true)).toBe(true);
  });

  it('does not mistake a hidden document or suspended frame loop for an animation failure', () => {
    const motion = { visible:true, hidden:false, frames:2, active:false };
    expect(assertCompanyRpgMotion({ ...motion, hidden:true }, true)).toBe(false);
    expect(assertCompanyRpgMotion({ ...motion, frames:0 }, true)).toBe(false);
    expect(() => assertCompanyRpgMotion({ ...motion, visible:false }, true)).toThrow('RPG scene must be visible');
  });

  it('retries after a temporary Windows file lock and verifies directory removal', async () => {
    let calls = 0;
    const fs = {
      rmSync: vi.fn(() => {
        if (++calls < 3) throw Object.assign(new Error('locked'), { code:'EPERM' });
      }),
      existsSync: vi.fn(() => calls < 3)
    };
    const sleep = vi.fn(async () => undefined);
    await expect(removeHostApprovalFixture('synthetic-fixture', fs, sleep)).resolves.toBeUndefined();
    expect(fs.rmSync).toHaveBeenCalledTimes(3);
    expect(fs.existsSync).toHaveBeenCalledOnce();
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('rejects permanent EPERM and other cleanup failures rather than reporting success', async () => {
    for (const code of ['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES']) {
      const fs = {
        rmSync: () => { throw Object.assign(new Error('still locked'), { code }); },
        existsSync: () => true
      };
      await expect(removeHostApprovalFixture('synthetic-fixture', fs, async () => undefined))
        .rejects.toThrow('Synthetic approval fixture cleanup failed');
    }
  });
});
