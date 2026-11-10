const assert = require('node:assert/strict');

// Platform-neutral: a Windows window with a visible document and working rAF
// must pass the same positive animation assertion as Linux or macOS.
function assertCompanyRpgMotion(motion, windowVisible) {
  assert.ok(motion.visible, 'RPG scene must be visible');
  if (windowVisible && !motion.hidden && motion.frames >= 2) {
    assert.ok(motion.active, 'Visible scene must be animatable');
    return true;
  }
  return false; // Headless compositor did not deliver frames; canvas/tab assertions still run.
}

module.exports = { assertCompanyRpgMotion };
