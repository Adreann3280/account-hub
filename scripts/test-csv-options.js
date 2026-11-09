'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright-core');
if(!process.env.AH_TEST_DATA_DIR)throw new Error('Set AH_TEST_DATA_DIR');
(async()=>{
 const browser=await chromium.launch({executablePath:require('../lib/browser').EXEC.path,headless:true});
 try{
  const page=await browser.newPage({viewport:{width:1450,height:1050},acceptDownloads:true});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  const accounts=['a','b'].map(id=>({id:'csv-'+id,platform:'toutiao',platformName:'今日头条',nickname:'账号'+id,summary:{}}));
  let refreshes=0,fail=false,downloads=0;
  const trace=[];
  page.on('download',()=>{downloads++;trace.push('download');});
  await page.route('**/api/accounts',r=>r.fulfill({contentType:'application/json',body:JSON.stringify({ok:true,accounts})}));
  await page.route('**/api/contents?**',r=>{
   trace.push('query');
   const rows=accounts.map((a,i)=>({id:'row-'+i,extId:String(i+100),accountId:a.id,platform:a.platform,accountName:a.nickname,title:(refreshes?'最新':'旧')+'作品'+i,stats:{views:refreshes?99:10,likes:7},url:'https://example.com/'+i,publishedAt:new Date().toISOString()}));
   if(refreshes)rows.push({...rows[0],id:'row-new',title:'刷新后新增作品'});
   return r.fulfill({contentType:'application/json',body:JSON.stringify({ok:true,total:rows.length,contents:rows})});
  });
  await page.route('**/api/accounts/*/collect',async r=>{
   const id=r.request().url().split('/').slice(-2)[0];trace.push('collect:'+id);refreshes++;
   await r.fulfill({status:fail&&id==='csv-b'?500:200,contentType:'application/json',body:JSON.stringify(fail&&id==='csv-b'?{ok:false,error:'Fixture failure'}:{ok:true,added:1,updated:2})});
  });
  await page.goto('http://127.0.0.1:5178/',{waitUntil:'networkidle'});
  await page.click('[data-view="content"]');
  await page.waitForFunction(()=>!S.contentsLoading&&S.contents.length===2);
  await page.click('#btnContentExport');
  // 默认不刷新：弹窗只导出最近一次采集的数据，要回源必须显式勾选
  assert.equal(await page.locator('#csvRefreshFirst').isChecked(),false);
  assert.equal(await page.locator('#csvExportConfirm').innerText(),'导出 CSV');
  await page.check('#csvRefreshFirst');
  assert.equal(await page.locator('#csvExportConfirm').innerText(),'刷新并导出');
  // 字段数写死：这是唯一的字段数守卫，不能拿页面里的 CONTENT_CSV_FIELDS 自证（字段被误删时两边会一起变小）
  // 14 项 = 标题/账号/平台/发布时间/播放/点赞/评论/分享/收藏/作品·分享链接/链接状态/数据来源/采集时间/作品ID
  assert.equal(await page.locator('#csvExportFields input:checked').count(),14);
  // 作品链接与分享链接合并成 url 一列，标签必须是合并后的文案
  assert.equal(await page.locator('#csvExportFields input[value="url"] + span').innerText(),'作品 / 分享链接');
  await page.click('#csvFieldsNone');assert.equal(await page.locator('#csvExportConfirm').isDisabled(),true);
  for(const k of ['title','views','url'])await page.check('#csvExportFields input[value="'+k+'"]');
  await page.screenshot({path:path.join(process.env.AH_TEST_DATA_DIR,'csv-export-options.png')});
  let event=page.waitForEvent('download');await page.click('#csvExportConfirm');
  let file=path.join(process.env.AH_TEST_DATA_DIR,'csv-custom-refreshed.csv');await(await event).saveAs(file);
  let csv=fs.readFileSync(file,'utf8');
  assert.ok(csv.startsWith('\ufeff"标题","播放量","作品 / 分享链接"\r\n'));
  assert.match(csv,/最新作品0","99"/);assert.match(csv,/刷新后新增作品/);assert.ok(!csv.includes('旧作品'));
  assert.equal(refreshes,2);assert.ok(trace.indexOf('download')>trace.indexOf('collect:csv-b'));
  await page.check('[data-content-select="row-1"]');await page.click('#btnContentExportSelected');
  assert.equal(await page.locator('#csvExportFields input:checked').count(),3);
  assert.equal(await page.locator('#csvRefreshFirst').isChecked(),false);
  await page.check('#csvRefreshFirst');
  event=page.waitForEvent('download');await page.click('#csvExportConfirm');
  file=path.join(process.env.AH_TEST_DATA_DIR,'csv-custom-selected.csv');await(await event).saveAs(file);
  csv=fs.readFileSync(file,'utf8');assert.match(csv,/最新作品1/);assert.ok(!csv.includes('最新作品0'));assert.ok(!csv.includes('刷新后新增作品'));
  assert.equal(refreshes,4);assert.equal(await page.locator('[data-content-select="row-1"]').isChecked(),true);
  fail=true;await page.click('#btnContentExport');await page.check('#csvRefreshFirst');await page.click('#csvExportConfirm');
  await page.waitForFunction(()=>!document.querySelector('#csvExportConfirm').disabled&&document.querySelector('#csvExportStatus').innerText.includes('刷新未全部成功'));
  assert.equal(downloads,2);assert.equal(await page.locator('#csvExportMask').isVisible(),true);
  assert.equal(await page.locator('#csvExportCancel').isDisabled(),false);
  await page.click('#csvExportCancel');fail=false;
  const before=refreshes;
  await page.click('#btnContentExport');await page.uncheck('#csvRefreshFirst');
  event=page.waitForEvent('download');await page.click('#csvExportConfirm');await(await event).path();assert.equal(refreshes,before);
  await page.reload({waitUntil:'networkidle'});await page.click('[data-view="content"]');
  await page.waitForFunction(()=>!S.contentsLoading&&S.contents.length===3);
  await page.click('#btnContentExport');assert.equal(await page.locator('#csvExportFields input:checked').count(),3);assert.equal(await page.locator('#csvRefreshFirst').isChecked(),false);
  await page.keyboard.press('Escape');assert.equal(await page.locator('#csvExportMask').isVisible(),false);
  assert.deepEqual(errors,[]);
  console.log('PASS: column chooser, all/none, persisted fields, refresh is opt-in (off by default), fresh/new records, selected IDs preserved, refresh failure blocks stale export, cached export by default, cancel/Escape, no real account operations.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
