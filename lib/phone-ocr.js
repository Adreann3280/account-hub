'use strict';

const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

const SCRIPT = path.join(__dirname, 'phone-ocr.ps1');

function failure(message, code = 'PHONE_OCR_FAILED') {
  return Object.assign(new Error(message), { code, status: 503 });
}

async function run(argumentsList, options = {}) {
  if ((options.platform || process.platform) !== 'win32') {
    throw failure('当前系统无法使用 Windows 本机文字识别', 'PHONE_OCR_UNAVAILABLE');
  }
  const executable = options.powershellPath || path.join(process.env.SystemRoot || 'C:/Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const execute = options.execFile || childProcess.execFile;
  // Invoke bundled source inline. This leaves the machine's script policy intact.
  // Paths travel through the child environment, never through PowerShell parsing.
  const command = '& ([scriptblock]::Create([IO.File]::ReadAllText($env:AH_PHONE_OCR_SCRIPT))) ' +
    '-ImagePath $env:AH_PHONE_OCR_IMAGE -Status:($env:AH_PHONE_OCR_STATUS -eq "1")';
  return new Promise((resolve, reject) => execute(executable,
    ['-NoProfile', '-NonInteractive', '-Command', command],
    { windowsHide: true, timeout: 60000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
      env: { ...process.env, AH_PHONE_OCR_SCRIPT: SCRIPT,
        AH_PHONE_OCR_IMAGE: argumentsList[0] === '-ImagePath' ? argumentsList[1] : '',
        AH_PHONE_OCR_STATUS: argumentsList[0] === '-Status' ? '1' : '0' } },
    (error, stdout) => {
      let result;
      try { result = JSON.parse(String(stdout || '').replace(/^\uFEFF/, '').trim()); }
      catch (_) { return reject(failure('Windows 文字识别未返回有效结果，请检查本机 OCR 组件')); }
      if (error || result.ok !== true) {
        return reject(failure(result.error || '本机文字识别失败，请检查截图和识别语言', result.code));
      }
      resolve(result);
    }));
}

async function status(options = {}) {
  try {
    const result = await run(['-Status'], options);
    return { available: true, languages: result.languages || [], language: result.language,
      maxImageDimension: result.maxImageDimension };
  } catch (error) {
    return { available: false, languages: [], code: error.code, error: error.message };
  }
}

async function recognizeImage(imagePath, options = {}) {
  if (typeof imagePath !== 'string' || !path.isAbsolute(imagePath) ||
    !fs.existsSync(imagePath) || !fs.statSync(imagePath).isFile()) {
    throw failure('请选择存在的本机截图完整路径', 'PHONE_OCR_INVALID_IMAGE');
  }
  if (fs.statSync(imagePath).size > 32 * 1024 * 1024) {
    throw failure('截图文件超过 32 MB，请缩小后重试', 'PHONE_OCR_INVALID_IMAGE');
  }
  const result = await run(['-ImagePath', imagePath], options);
  if (!Array.isArray(result.lines)) throw failure('Windows 文字识别未返回文本位置');
  return result.lines.map(line => ({ text: String(line.text || ''), left: Number(line.left),
    top: Number(line.top), right: Number(line.right), bottom: Number(line.bottom),
    words: Array.isArray(line.words) ? line.words : [] }));
}

module.exports = { recognizeImage, status };
