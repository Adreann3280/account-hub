'use strict';
// Generates disposable noise fixtures; never reads any real user image/profile.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const run = promisify(require('node:child_process').execFile);
const { MAX_IMAGE_BYTES, resizeImageFile } = require('../lib/image-resize');
function crc32(b) { let n = 0xffffffff; for (const v of b) { n ^= v; for (let j=0;j<8;j++) n = (n>>>1) ^ (0xedb88320 & -(n&1)); } return (n ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const t = Buffer.from(type), b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length); t.copy(b,4); data.copy(b,8); b.writeUInt32BE(crc32(Buffer.concat([t,data])),b.length-4); return b; }
function noisePng(width, height) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height,4); ihdr[8]=8; ihdr[9]=6;
  const scan = Buffer.alloc((width*4+1)*height); crypto.randomFillSync(scan);
  for(let y=0;y<height;y++) scan[y*(width*4+1)]=0;
  scan.fill(0,1,5); // transparent top-left pixel
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',zlib.deflateSync(scan)),chunk('IEND',Buffer.alloc(0))]);
}
const digest = b => crypto.createHash('sha256').update(b).digest('hex');
(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'ah-image-resize-'));
  const original = path.join(dir,'原图含 空格.png');
  const big = noisePng(2048,1536); assert.ok(big.length > MAX_IMAGE_BYTES);
  await fs.writeFile(original,big);
  const small = path.join(dir,'small.png'); await fs.writeFile(small,noisePng(16,16));
  const smallFile={ path:small, originalname:'small.png',size:123,mimetype:'image/png' };
  assert.strictEqual(await resizeImageFile(smallFile),smallFile);
  const boundary=path.join(dir,'boundary.jpg'); await fs.writeFile(boundary,Buffer.alloc(MAX_IMAGE_BYTES));
  const boundaryFile={path:boundary}; assert.strictEqual(await resizeImageFile(boundaryFile),boundaryFile);
  if(process.platform !== 'win32') { await assert.rejects(resizeImageFile({path:original}),/Windows/); return; }
  const result=await resizeImageFile({path:original,originalname:'原图含 空格.png',size:1,mimetype:'application/octet-stream'});
  assert.ok(result.size <= MAX_IMAGE_BYTES); assert.notEqual(result.path,original); assert.equal(result.mimetype,'image/png');
  assert.equal(digest(await fs.readFile(original)),digest(big));
  assert.equal(result.imageResize.originalBytes,big.length); assert.ok(result.imageResize.width<=2048);
  assert.ok(Math.abs(result.imageResize.width/result.imageResize.height - 2048/1536) < 0.01);
  const jpg = path.join(dir,'source.jpg');
  const checkScript=path.join(dir,'fixture.ps1');
  const bmp=path.join(dir,'source.bmp');
  await fs.writeFile(checkScript,`param([string]$InputPath,[string]$PngPath,[string]$JpegPath,[string]$BmpPath)
Add-Type -AssemblyName System.Drawing
$p=[Drawing.Bitmap]::FromFile($PngPath)
try { if($p.GetPixel(0,0).A -eq 255){throw 'Alpha lost'} } finally {$p.Dispose()}
$s=[Drawing.Image]::FromFile($InputPath)
try {$s.Save($JpegPath,[Drawing.Imaging.ImageFormat]::Jpeg);$s.Save($BmpPath,[Drawing.Imaging.ImageFormat]::Bmp)} finally {$s.Dispose()}
`);
  await run('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',checkScript,'-InputPath',original,'-PngPath',result.path,'-JpegPath',jpg,'-BmpPath',bmp],{windowsHide:true});
  const bmpResult=await resizeImageFile({path:bmp,originalname:'source.bmp'});
  assert.equal(bmpResult.mimetype,'image/jpeg');assert.ok(bmpResult.size<=MAX_IMAGE_BYTES);
  const animated=path.join(dir,'animated.png');
  const animationControl=Buffer.alloc(8);animationControl.writeUInt32BE(2);
  await fs.writeFile(animated,Buffer.concat([big.subarray(0,33),chunk('acTL',animationControl),big.subarray(33)]));
  await assert.rejects(resizeImageFile({path:animated}),/动态 PNG/);
  const jpeg=await fs.readFile(jpg);
  const exif=Buffer.from('45786966000049492a0008000000010012010300010000000600000000000000','hex');
  const marker=Buffer.alloc(4); marker[0]=255;marker[1]=225;marker.writeUInt16BE(exif.length+2,2);
  const rotated=path.join(dir,'orientation6.jpg');
  await fs.writeFile(rotated,Buffer.concat([jpeg.subarray(0,2),marker,exif,jpeg.subarray(2),Buffer.alloc(MAX_IMAGE_BYTES)]));
  const r=await resizeImageFile({path:rotated,originalname:'orientation6.jpg'});
  assert.equal(r.imageResize.width,1536);assert.equal(r.imageResize.height,2048);assert.ok(r.size<=MAX_IMAGE_BYTES);
  const bad=path.join(dir,'bad.png'); const junk=Buffer.alloc(MAX_IMAGE_BYTES+1);junk[0]=137;await fs.writeFile(bad,junk);
  await assert.rejects(resizeImageFile({path:bad}),/仅支持/);
  const corrupt=path.join(dir,'corrupt.jpg');junk[0]=255;junk[1]=216;junk[2]=255;await fs.writeFile(corrupt,junk);
  await assert.rejects(resizeImageFile({path:corrupt}),/自动缩小失败/);
  const fixtureDir='C:/Users/79869/Documents/ChatGPT/Account hub/verification/image-resize-fixture';
  await fs.mkdir(fixtureDir,{recursive:true}); await fs.copyFile(original,path.join(fixtureDir,'large-noise.png'));
  console.log(JSON.stringify({pass:true,originalBytes:big.length,resizedBytes:result.size,fixture:path.join(fixtureDir,'large-noise.png'),temporaryDirectory:dir,
    checks:['threshold','actual disk size','new output','original preserved','PNG alpha','aspect ratio','BMP to JPEG','EXIF orientation','APNG/corrupt/unsupported rejection']}));
})().catch(e=>{console.error(e);process.exitCode=1;});
