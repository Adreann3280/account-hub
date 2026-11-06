'use strict';
// This list deliberately excludes live-account, collection and publishing tools.
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const tests = [
  'test-store-reliability.js', 'test-inbox-hidden-draft.js', 'test-share-tab-preservation.js',
  'test-auto-share.js', 'test-preview-ui.js', 'test-upload-safety-preview-http.js',
  'test-upload-cleanup.js', 'test-upload-lifecycle.js', 'test-upload-cleanup-http.js',
  'test-manual-publishing.js', 'test-schedule-routing.js', 'test-media-spec.js',
  'test-content-date-filter.js', 'test-material-video-groups.js', 'test-inbox-name-first.js',
  'test-platform-window.js',
  'test-article.js', 'test-article-images-http.js', 'test-article-images-ui.js', 'test-article-images.js',
  'test-article-layout.js', 'test-word-import.js', 'test-clipboard-rtf.js',
  'test-article-import-http.js', 'test-article-import-ui.js',
  'test-platform-sync-plan.js', 'test-platform-sync-probe.js', 'test-platform-sync-service.js', 'test-platform-sync-ui.js',
  'test-platform-sync-engines.js', 'test-platform-sync-http.js',
];
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-review-fixes-'));
try {
  for (const test of tests) {
    const result = spawnSync(process.execPath, [path.join(__dirname, test)], {
      cwd: path.resolve(__dirname, '..'), windowsHide: true, encoding: 'utf8', timeout: 180000,
      env: { ...process.env, AH_TEST_DATA_DIR: isolated, AH_DATA_DIR: path.join(isolated, 'fallback-data'),
        AH_NO_SEED: '1', YICHEN_VAULT_DIR: path.join(isolated, 'isolated-vault') },
    });
    if (result.status !== 0) {
      process.stderr.write(result.stdout || ''); process.stderr.write(result.stderr || '');
      if (result.error) console.error(result.error);
      throw Error('FAIL: ' + test);
    }
    console.log('PASS:', test);
  }
  console.log('PASS: ' + tests.length + ' isolated review-fix suites; no live account access.');
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally {
  const absolute = path.resolve(isolated);
  if (path.dirname(absolute).toLowerCase() !== path.resolve(os.tmpdir()).toLowerCase() ||
      !path.basename(absolute).startsWith('ah-review-fixes-')) throw Error('Unsafe fixture cleanup path');
  fs.rmSync(absolute, { recursive: true, force: true });
}
