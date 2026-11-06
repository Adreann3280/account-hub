'use strict';
const store = require('./store');
const browser = require('./browser');

/**
 * 身份写回后调用：合并重复记录，并关闭已无账号入口的重复浏览器。
 * 浏览器目录不删除，保留作登录数据备份；账号管理只保留先添加的记录。
 */
async function mergeDuplicates(accId) {
  const result = store.mergeDuplicateAccounts(accId);
  if (!result.merged) return result;
  for (const duplicateId of result.mergedAccountIds) {
    await browser.close(duplicateId).catch(() => {});
  }
  return result;
}

function responseFields(result) {
  if (!result || !result.merged) return { duplicate: false, merged: false, mergedAccountIds: [] };
  return {
    duplicate: true,
    merged: true,
    mergedAccountIds: result.mergedAccountIds,
    mergeEvent: result.event,
    message: '这个账号已经添加过了，已自动合并',
  };
}

module.exports = { mergeDuplicates, responseFields };
