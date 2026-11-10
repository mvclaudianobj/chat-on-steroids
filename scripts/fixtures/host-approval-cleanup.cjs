const fs = require('node:fs');

// Chromium can hold SQLite/NSS files until its Electron process has exited,
// particularly on Windows. Called only by the parent after the child exits.
// Never report success if the generated synthetic fixture is still on disk.
async function removeHostApprovalFixture(directory, filesystem = fs, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  let failure;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      filesystem.rmSync(directory, { recursive:true, force:true, maxRetries:4, retryDelay:120 });
      if (!filesystem.existsSync(directory)) return;
      failure = new Error('Fixture directory still exists after removal');
    } catch (error) {
      failure = error;
      if (!['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) break;
    }
    if (attempt < 9) await wait(150);
  }
  throw new Error('Synthetic approval fixture cleanup failed', { cause:failure });
}

module.exports = { removeHostApprovalFixture };
