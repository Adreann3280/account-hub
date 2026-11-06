'use strict';
/**
 * 数据采集层
 *
 * 设计原则：
 *   - 采集一定跑在「该账号自己的浏览器上下文」里，Cookie/UA/代理与人工操作完全一致，
 *     不在服务端裸调接口，避免风控把采集行为和账号环境割裂。
 *   - 平台接口随时会变，所以每个平台是一组「探针」，逐个尝试，全部失败就如实报错并保留诊断信息。
 *   - 失败不编造数据：宁可界面显示"采集失败"，也不要用假数据污染分析结论。
 */
const { getPlatform } = require('./platforms');
const { authLike, successLike, pickMessage } = require('./authlike');
const browser = require('./browser');
const store = require('./store');
const douyin = require('./douyin');
const { policy, riskResult, abortable, boundedCleanup } = require('./collect-policy');

const UA_HEADERS = {
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
  referer: 'https://member.bilibili.com/',
};

function isoFromTs(ts) {
  const n = Number(ts);
  if (!n) return null;
  const ms = n > 1e12 ? n : n * 1000;
  return new Date(ms).toISOString();
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/* ------------------------------------------------------------------ */
/* 各平台探针                                                          */
/* ------------------------------------------------------------------ */

/* 下面三个 pick* 小工具只服务于 ADAPTERS 里的解析函数，注意别和 authlike 的 pickMessage 重名 */

/** 猜列表容器：按点分路径逐个尝试，命中第一个数组就返回，全都不中返回 [] */
function pickFirstArray(json, paths) {
  if (!json || typeof json !== 'object') return [];
  for (const p of paths || []) {
    let cur = json;
    let hit = true;
    for (const seg of String(p).split('.')) {
      if (cur && typeof cur === 'object' && seg in cur) cur = cur[seg];
      else {
        hit = false;
        break;
      }
    }
    if (hit && Array.isArray(cur)) return cur;
  }
  return [];
}

/** 清洗标题：去 HTML 标签 / 转义实体 / 折叠空白，空串留给调用方兜底 */
function pickText(v) {
  if (v === undefined || v === null) return '';
  const s = String(v)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&');
  return s.replace(/\s+/g, ' ').trim();
}

/** 时间统一转 ISO：支持秒/毫秒时间戳、'2026-10-16 20:14'、'2026/11/04 22:57:33'、
 *  '2026年11月04日 22:57'（车家号）、'Thu Oct 16 20:14:00 +0800 2026' 等，失败给 null */
function pickIso(v) {
  try {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v === 'number') return isoFromTs(v);
    const s = String(v).trim();
    if (!s) return null;
    if (/^\d{9,14}$/.test(s)) return isoFromTs(Number(s));
    // 车家号用「2026年11月04日 22:57」、部分平台用「2026/11/04 22:57:33」，
    // 统一按 +08:00 解析，避免依赖进程本地时区
    const m = /^(\d{4})\s*[-\/年]\s*(\d{1,2})\s*[-\/月]\s*(\d{1,2})\s*日?(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
    if (m) {
      const p = (n) => String(n === undefined || n === null ? 0 : Number(n)).padStart(2, '0');
      const t = new Date(`${m[1]}-${p(m[2])}-${p(m[3])}T${p(m[4])}:${p(m[5])}:${p(m[6])}+08:00`);
      return isNaN(t.getTime()) ? null : t.toISOString();
    }
    const t = new Date(s);
    return isNaN(t.getTime()) ? null : t.toISOString();
  } catch (e) {
    return null;
  }
}

/**
 * 微博接口必须带 uid：优先用账号身份里的平台 id（识别身份时写入），
 * 退到主页标识；都拿不到就返回空串，由探针报出可执行的错误。
 */
function weiboUid(acc) {
  const p = (acc && acc.platformProfile) || {};
  const raw = String(p.id || p.uid || (acc && acc.homeId) || '').trim();
  return /^\d{5,}$/.test(raw) ? raw : '';
}

const ADAPTERS = {
  sohu: {
    label: '搜狐号内容管理页（待登录实测）', version: 1,
    mode: 'page', searchMode: 'page',
    // 2026-11-06 抓包：后台搜索框（ph="请输入关键词"）输入后，
    // 列表接口 /users/news 会多出 titleKeyword=<词>&sortType=0 —— 原生服务端搜索。
    searchBox: 'input[placeholder*="关键词"]',
    pageUrl: 'https://mp.sohu.com/mpfe/v4/contentManagement/news/articlelist',
    match: /^https:\/\/mp\.sohu\.com\/mpbp\/bp\/news\/v4\/users\/news(?:[?#]|$)/,
    parse: require('./sohu').parseContents, probes: [],
  },
  yiche: {
    label: '易车号内容管理页（文章 / 视频，待登录实测）', version: 1,
    mode: 'page', searchMode: 'page',
    // 2026-11-06 抓包：搜索框（ph="请输入文章标题"）→ POST /manage/newslist，
    // body 为 {cid,ver,uid,t,sign,param:{title:<词>,...}}。sign 是 md5 签名、
    // 由页面 JS 生成，无法离线复现 → 只能靠页面自己发请求再截响应。
    searchBox: 'input[placeholder*="文章标题"]',
    pageUrl: 'https://mp.yiche.com/detailManage',
    pageUrls: ['https://mp.yiche.com/detailManage', 'https://mp.yiche.com/detailManage/videos'],
    match: /^https:\/\/mp\.yiche\.com\/web_mp\/api\/v1\/manage\/(?:newslist|videolist)(?:[?#]|$)/,
    parse: require('./yiche').parseContents, probes: [],
  },
  bilibili: {
    label: 'B 站稿件列表接口',
    probes: [
      {
        name: 'member/x/web/archives',
        // pn 从 1 起：写成 (acc, pg) 才能被 probeAll / 按需搜索翻页
        url: (acc, pg) =>
          'https://member.bilibili.com/x/web/archives?status=is_pubing,pubed,not_pubed&pn=' +
          ((Number(pg) || 0) + 1) + '&ps=30&coop=1&interactive=1',
        pageSize: 30,
        pages: 10,
        // 2026-11-06 实测：member/x/web/archives 认 keyword 参数（稿件管理页的搜索框），
        // keyword=极狐 → 返回 19 条、100% 命中、与首页 0 重合；不传则正常返回列表。
        // 只在按需搜索时注入（见 searchAccount），采集路径不受影响。
        keywordParam: 'keyword',
        parse: (json) => {
          const list = (json && json.data && json.data.arc_audits) || [];
          return list.map((row) => {
            const a = row.Archive || {};
            const s = row.stat || a.stat || {};
            return {
              extId: String(a.bvid || a.aid || a.title),
              title: a.title,
              url: a.bvid ? `https://www.bilibili.com/video/${a.bvid}` : '',
              publishedAt: isoFromTs(a.ctime || a.pubdate || a.ptime),
              stats: {
                views: num(s.view),
                likes: num(s.like),
                comments: num(s.reply),
                shares: num(s.share),
                favs: num(s.favorite),
                coins: num(s.coin),
              },
            };
          });
        },
      },
      {
        name: 'member/x/web/data/archive',
        url: 'https://member.bilibili.com/x/web/data/archive?pn=1&ps=30',
        parse: (json) => {
          const list = (json && json.data && (json.data.list || json.data.archives)) || [];
          return list.map((a) => ({
            extId: String(a.bvid || a.aid || a.title),
            title: a.title,
            url: a.bvid ? `https://www.bilibili.com/video/${a.bvid}` : '',
            publishedAt: isoFromTs(a.ctime || a.pubdate || a.ptime),
            stats: {
              views: num(a.view || a.stat && a.stat.view),
              likes: num(a.like || a.stat && a.stat.like),
              comments: num(a.reply || a.stat && a.stat.reply),
              shares: num(a.share || a.stat && a.stat.share),
              favs: num(a.favorite || a.stat && a.stat.favorite),
            },
          }));
        },
      },
    ],
  },

  kuaishou: {
    label: '快手作品管理页（页面响应嗅探）',
    // 2026-11-06 实测：/rest/cp/works 系列接口对「非页面发起」的请求一律回 result=500002
    // 「请稍后重试」（__NS_sig3 签名由页面的请求拦截器加），直接请求必然失败。
    // 改为打开作品管理页、读页面自己发出的列表响应（条目字段是 workId / title / uploadTime）。
    mode: 'page',
    searchMode: 'page',
    // 2026-11-06 抓包：搜索框（.search-input，ph="输入搜索关键词"）→
    // POST /rest/cp/works/v2/video/pc/photo/list，body={"keyword":"极狐",limit:30,...}，
    // 且 URL 带 __NS_sig3 签名（body+cookie api_ph 参与计算）→ 直连恒 500002，只能截页面响应。
    searchBox: 'input.search-input',
    pageUrl: 'https://cp.kuaishou.com/article/manage/video',
    match: /\/rest\/cp\/works\/v2\/video\/pc\/photo\/list(?:[?#]|$)/,
    parse: require('./kuaishou').parseContents,
    probes: [],
  },

  xiaohongshu: {
    label: '小红书笔记管理（页面响应嗅探）',
    // 该接口需要页面携带的 x-s / x-t 签名，直接请求会 406，
    // 所以改为打开笔记管理页、读取页面自己的响应（2026-10-29 实测可用）
    mode: 'page',
    searchMode: 'page',
    // 2026-11-06 抓包：搜索框（.d-text，ph="搜索已发布的笔记"）→
    // GET edith.xiaohongshu.com/web_api/sns/v5/creator/note/managemaent/search?keyword=...
    // 注意路径里 managemaent 是平台自己的拼写错误，别"修正"。
    // 该域名同样要 x-s 签名 → 只能截页面响应，且响应不在 match 的域里，需要 searchMatch 单独识别。
    searchBox: 'input[placeholder*="搜索已发布的笔记"]',
    searchMatch: /\/creator\/note\/managemaent\/search/,
    pageUrl: 'https://creator.xiaohongshu.com/new/note-manager',
    match: /\/api\/galaxy\/v2?\/creator\/note\/user\/posted/,
    parse: (json) => {
      const list =
        (json && json.data && (json.data.notes || json.data.list || json.data.items)) || [];
      return list.map((n) => ({
        extId: String(n.id || n.note_id || n.display_title),
        title: n.display_title || n.title || '(无标题)',
        url: n.id
          ? 'https://www.xiaohongshu.com/explore/' +
            n.id +
            (n.xsec_token ? '?xsec_token=' + encodeURIComponent(n.xsec_token) + '&xsec_source=' + (n.xsec_source || 'pc_creatormng') : '')
          : '',
        publishedAt: n.time
          ? new Date(String(n.time).replace(' ', 'T') + ':00+08:00').toISOString()
          : isoFromTs(n.visible_time),
        stats: {
          views: num(n.view_count || n.read_count),
          likes: num(n.likes || n.liked_count),
          comments: num(n.comments_count),
          shares: num(n.shared_count || n.share_count),
          favs: num(n.collected_count || n.collect_count),
        },
      }));
    },
    probes: [
      {
        name: 'galaxy/v2/creator/note/user/posted',
        url: (acc, pg) =>
          'https://creator.xiaohongshu.com/api/galaxy/v2/creator/note/user/posted?tab=0&page=' +
          (Number(pg) || 0),
        pageSize: 20,
        pages: 8,
        parse: (json) => {
          const list = (json && json.data && (json.data.notes || json.data.list)) || [];
          return list.map((n) => ({
            extId: String(n.id || n.display_title),
            title: n.display_title || n.title,
            url: '',
            publishedAt: n.time ? new Date(String(n.time).replace(' ', 'T') + ':00+08:00').toISOString() : null,
            stats: {
              views: num(n.view_count),
              likes: num(n.likes),
              comments: num(n.comments_count),
              shares: num(n.shared_count),
              favs: num(n.collected_count),
            },
          }));
        },
      },
    ],
  },

  douyin: {
    label: '抖音创作者作品列表（游标分页）',
    version: 2,
    probes: [{ name: 'creator/pc/work_list', url: douyin.workListUrl(0),
      headers: { referer: douyin.REFERER }, parse: douyin.parseItems,
      validate: douyin.validShape, isEmpty: douyin.confirmedEmpty,
      cursorUrl: douyin.workListUrl, cursorOf: douyin.cursorOf, hasMore: douyin.hasMore, pages: 100 }],
    /**
     * 2026-11-06 核实：创作者中心确实有「搜索作品」框（input[placeholder="搜索作品"]），
     * 但它的实现是两步——先请求 www.douyin.com/openapi/aweme/v1/home/search/item/（全站搜索）
     * 拿到 aweme_id，再调 creator/pc/work_search?items=[id] 查自己作品的状态。
     * 对"在自己的作品里找老内容"没用，而且 work_list 对
     * keyword / search_word / desc / title / key_word / query / search_key 七个参数名
     * 全部忽略（返回内容逐条相同）→ 只能游标翻页 + 本地过滤。
     */
    search: { url: douyin.workListUrl, parse: douyin.parseItems, validate: douyin.validShape, isEmpty: douyin.confirmedEmpty,
      headers: { referer: douyin.REFERER }, cursorOf: douyin.cursorOf, hasMore: douyin.hasMore, maxPages: 30 },
  },

  channels: {
    label: '视频号助手作品列表接口',
    probes: [
      {
        name: 'cgi-bin/mmfinderassistant-bin/post/post_list',
        url: 'https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/post/post_list',
        method: 'POST',
        // 2026-11-06 实测：pageSize 可放大到 100（一次返回 100 条，验证过），
        // 响应里有 data.lastBuff + continueFlag 看着像游标，但把 lastBuff 回填到
        // body.lastBuffer（含 continueFlag 组合）始终返回首页，**翻页没调通**。
        // 所以视频号按「一次取 100 条」处理（取全部作品用）；按关键词找作品走下面的 search。
        body: { currentTab: '', tocTab: '', pageSize: 100, lastBuffer: '', scene: 1 },
        parse: (json) => {
          const list = (json && json.data && (json.data.list || json.data.postList)) || [];
          return list.map((it) => ({
            extId: String(it.objectId || it.id || it.desc?.description),
            title: (it.desc && (it.desc.description || it.desc.title)) || '(无标题)',
            url: '',
            // 存下 nonce：后续换分享短链要用（get_object_short_link 的 nonceId 参数）
            nonceId: it.objectNonce || it.nonceId || '',
            publishedAt: isoFromTs(it.createTime || it.publishTime),
            stats: {
              views: num(it.readCount || it.playCount),
              likes: num(it.likeCount),
              comments: num(it.commentCount),
              shares: num(it.forwardCount || it.shareCount),
              favs: num(it.favCount),
            },
          }));
        },
      },
    ],
    /**
     * 2026-11-06 人工陪抓拿到（有头窗口里手动点一次「搜索视频」，脚本在旁边截请求）：
     *   POST /micro/content/cgi-bin/mmfinderassistant-bin/post/post_search_user_page
     *   body {"wording":"奔驰","lastBuffer":"","continueFlag":false,"scene":7,"reqScene":7,...}
     * 实测：奔驰 49 条、极狐 17 条、乱码 0 条，**`_log_finder_id` 传空也能用**（不必按账号取）。
     *
     * 关键词字段是 wording —— 之前盲试 keyword / searchWord / query 全部无效，就是这个原因。
     * 接口路径也不在 /post/{search,post_search,...} 里（那些全是 Cannot POST），
     * 而是 post_search_user_page，且带 /micro/content 前缀。
     *
     * 第 1 页就返回该词的全部匹配，lastBuffer 翻页返回空 → maxPages 给 3 足够，多余请求会被空页自动截断。
     */
    search: {
      url: 'https://channels.weixin.qq.com/micro/content/cgi-bin/mmfinderassistant-bin/post/post_search_user_page',
      method: 'POST',
      headers: { referer: 'https://channels.weixin.qq.com/platform/post/list' },
      // 写成函数：每页新建对象，避免 lastBuffer 串页
      body: (cursor) => ({
        wording: '',
        lastBuffer: cursor || '',
        continueFlag: !!cursor,
        timestamp: String(Date.now()),
        _log_finder_uin: '',
        _log_finder_id: '',
        rawKeyBuff: '',
        pluginSessionId: null,
        scene: 7,
        reqScene: 7,
      }),
      // 关键词在 body 里，searchAccount 会把 q 写进这个字段
      bodyKeywordField: 'wording',
      cursorOf: (json) => (json && json.data && json.data.lastBuffer) || null,
      hasMore: (json) => !!(json && json.data && json.data.continueFlag),
      maxPages: 3,
      parse: (json) => ADAPTERS.channels.probes[0].parse(json),
      validate: (json) => !!(json && json.data && Array.isArray(json.data.list)),
      isEmpty: (json) => !!(json && json.data && Array.isArray(json.data.list) && json.data.list.length === 0),
    },
  },

  /* -------------------- 以下 4 个平台均为「未实测」 -------------------- */
  /* 说明：本机没有可用的登录态，无法请求真实接口。                       */
  /* 接口地址、字段名均按平台公开前端/har 抓包的常见形态编写，可能随平台 */
  /* 调整而失效；所有解析都做了兜底，拿不到就返回 []，不会抛异常。      */

  weibo: {
    label: '微博个人主页动态接口（ajax/statuses/mymblog）',
    // 2026-11-06 实测：/ajax/profile/info 与 /ajax/statuses/mymblog 不带 uid 一律 400
    probes: [
      {
        // 2026-11-06 实测：不带 uid 一律 400，必须把当前账号 uid 拼进地址；
        // 列表在 data.list，data.total 给总数，每页固定 20 条。
        name: 'ajax/statuses/mymblog',
        url: (acc, pg) => {
          const uid = weiboUid(acc);
          if (!uid) throw Error('未能确定微博 uid（账号身份里没有平台 id），请先刷新账号身份再采集');
          return 'https://weibo.com/ajax/statuses/mymblog?uid=' + encodeURIComponent(uid) +
            '&page=' + ((Number(pg) || 0) + 1) + '&feature=0';
        },
        headers: { referer: 'https://weibo.com/' },
        pageSize: 20,
        pages: 20,
        validate: (json) => !!(json && json.data && (Array.isArray(json.data.list) || Array.isArray(json.data.statuses))),
        isEmpty: (json) => {
          const d = json && json.data;
          const list = d && (d.list || d.statuses);
          return !!(Array.isArray(list) && list.length === 0 && Number(d.total || 0) === 0);
        },
        totalOf: (json) => Number(json && json.data && json.data.total) || 0,
        parse: (json) => {
          try {
            const list = pickFirstArray(json, [
              'data.list',
              'data.data',
              'data.statuses',
              'data.notes',
              'list',
              'statuses',
            ]);
            // uid 兜底：cardlistInfo.containerid 形如 107603+uid
            const cid = String(
              (json && json.data && json.data.cardlistInfo && json.data.cardlistInfo.containerid) || ''
            );
            const uidFromCid = (/^107603(\d+)$/.exec(cid) || [])[1] || '';
            const out = [];
            for (const row of list) {
              try {
                const it = row && typeof row === 'object' ? row : {};
                const idstr = String(it.idstr || it.mid || it.id || '');
                const uid = String(
                  (it.user && (it.user.idstr || it.user.id)) || uidFromCid || ''
                );
                const text = pickText(it.text).slice(0, 40);
                out.push({
                  extId: idstr || text,
                  title: text || '(无标题)',
                  url: idstr && uid ? 'https://weibo.com/' + uid + '/' + idstr : '',
                  publishedAt: pickIso(it.created_at),
                  stats: {
                    views: num(it.reads_count || it.read_count || it.mblog_view_count),
                    likes: num(it.attitudes_count || it.like_count),
                    comments: num(it.comments_count || it.comment_count),
                    shares: num(it.reposts_count || it.share_count),
                  },
                });
              } catch (e) {}
            }
            return out;
          } catch (e) {
            return [];
          }
        },
      },
    ],
    /**
     * 2026-11-06 抓包（个人主页「搜索我的微博」输入框）：
     * 作品列表 mymblog 不认 keyword / q，真正的搜索是独立接口
     * ajax/profile/searchblog?uid=&page=&feature=0&q=<词>，实测 q=极狐/吉利 各 20 条、
     * 全部命中、page=2 内容不同 → 原生服务端搜索 + 可翻页。
     */
    search: {
      url: (cursor, acc) => {
        const uid = weiboUid(acc);
        if (!uid) throw Error('未能确定微博 uid（账号身份里没有平台 id），请先刷新账号身份再搜索');
        return 'https://weibo.com/ajax/profile/searchblog?uid=' + encodeURIComponent(uid) +
          '&page=' + ((Number(cursor) || 0) + 1) + '&feature=0&q=';
      },
      headers: { referer: 'https://weibo.com/' },
      keywordParam: 'q',
      pageCursor: true,
      pageSize: 20,
      maxPages: 20,
      parse: (json) => ADAPTERS.weibo.probes[0].parse(json),
      validate: (json) => ADAPTERS.weibo.probes[0].validate(json),
      isEmpty: (json) => ADAPTERS.weibo.probes[0].isEmpty(json),
    },
  },

  zhihu: {
    label: '知乎创作中心内容管理接口（creators/creations/v2/all）',
    // 2026-11-06 实测：/api/v4/members/me/videos 已 404（知乎视频已下线），
    // 创作中心统一列表在 creators/creations/v2/all，data[] 每条是 {type, data}，
    // type ∈ article / pin / zvideo / answer，标题与 id 都在 data 内。
    probes: [
      {
        name: 'creators/creations/v2/all',
        url: (acc, pg) =>
          'https://www.zhihu.com/api/v4/creators/creations/v2/all?start=0&end=0&limit=20&offset=' +
          ((Number(pg) || 0) * 20) + '&need_co_creation=1&sort_type=created',
        headers: { referer: 'https://www.zhihu.com/creator/manage/creation/all' },
        pageSize: 20,
        pages: 10,
        validate: (json) => !!(json && Array.isArray(json.data)),
        isEmpty: (json) => !!(json && Array.isArray(json.data) && json.data.length === 0 &&
          Number((json.paging && json.paging.totals) || 0) === 0),
        totalOf: (json) => Number(json && json.paging && json.paging.totals) || 0,
        parse: (json) => {
          const list = Array.isArray(json && json.data) ? json.data : [];
          const base = {
            article: 'https://zhuanlan.zhihu.com/p/',
            zvideo: 'https://www.zhihu.com/zvideo/',
            answer: 'https://www.zhihu.com/answer/',
            pin: 'https://www.zhihu.com/pin/',
          };
          const out = [];
          for (const row of list) {
            try {
              const d = row && row.data;
              if (!d || typeof d !== 'object') continue;
              const id = String(d.id || d.token || '');
              let title = pickText(d.title);
              // 想法（pin）没有顶层 title，标题在 content[] 的 text 段里
              if (!title && Array.isArray(d.content)) {
                for (const c of d.content) {
                  if (c && c.title) { title = pickText(c.title); break; }
                }
              }
              if (!title) title = pickText(d.excerpt).slice(0, 40);
              if (!title && !id) continue;
              const prefix = base[row.type] || '';
              out.push({
                extId: id || title,
                title: title || '(无标题)',
                url: prefix && id ? prefix + id : '',
                publishedAt: pickIso(d.created_time || d.created || d.updated_time),
                stats: {
                  views: num(d.play_count || (d.video_info && d.video_info.play_count)),
                  likes: num(d.voteup_count),
                  comments: num(d.comment_count),
                },
              });
            } catch (e) {}
          }
          return out;
        },
      },
    ],
    /**
     * 2026-11-06 抓包（创作中心内容管理页搜索框）：作品列表认 search_word 参数，
     * 实测 search_word=极狐 → 6 条全命中、=吉利 → 20 条全命中，与不带参数的结果完全不同。
     * 注意：之前试 keyword 无效，是参数名不对，不是没有搜索。
     */
    search: {
      url: (cursor, acc) =>
        'https://www.zhihu.com/api/v4/creators/creations/v2/all?start=0&end=0&limit=20&offset=' +
        ((Number(cursor) || 0) * 20) + '&need_co_creation=1&sort_type=created&search_word=',
      headers: { referer: 'https://www.zhihu.com/creator/manage/creation/all' },
      keywordParam: 'search_word',
      pageCursor: true,
      pageSize: 20,
      maxPages: 10,
      parse: (json) => ADAPTERS.zhihu.probes[0].parse(json),
      validate: (json) => ADAPTERS.zhihu.probes[0].validate(json),
      isEmpty: (json) => ADAPTERS.zhihu.probes[0].isEmpty(json),
    },
  },

  toutiao: {
    label: '头条号作品列表接口（creator_center/list）',
    // 2026-10-29 真实账号实测：
    //  - 头条号后台 SPA 在 Chromium 153 下会自己报错（Cannot read properties of undefined 'network'）导致内容区白屏，
    //    因此不能靠"打开管理页嗅探响应"，只能直接请求接口；
    //  - 接口需要 referer 指向作品管理页，否则 400；
    //  - 列表在 json.contents[]，统计在 article_stat（play_count/impression_count/digg_count/comment_count/repin_count）。
    probes: [
      {
        name: 'creator_center/list',
        url: 'https://mp.toutiao.com/mp/agw/creator_center/list?app_id=1231&content_type=video&page=0&size=30',
        headers: { referer: 'https://mp.toutiao.com/profile_v4/manage/content/video' },
        // 日常采集只取最近一页（30 条）：头条接口不支持关键词过滤、翻页又慢，
        // 历史作品改成“搜索时按需拉取”（见 searchAccount）
        parse: (json) => {
          const list = (json && json.contents) || [];
          const out = [];
          for (const row of Array.isArray(list) ? list : []) {
            try {
              const a = (row && row.article_attr) || {};
              const s = (row && row.article_stat) || {};
              const itemId = String(a.item_id || a.gid || '');
              const title = pickText(a.title) || pickText(a.abstract);
              out.push({
                extId: itemId || title,
                title: title || '(无标题)',
                url: itemId ? 'https://www.toutiao.com/video/' + itemId + '/' : '',
                publishedAt: pickIso(a.create_time || a.show_time),
                stats: {
                  views: num(s.play_count),
                  likes: num(s.digg_count),
                  comments: num(s.comment_count),
                  shares: num(s.repin_count),
                  impressions: num(s.impression_count),
                },
              });
            } catch (e) {}
          }
          return out;
        },
      },
      {
        // v2 通道：content_type 用数字枚举
        name: 'creator_center/list/v2',
        url: 'https://mp.toutiao.com/mp/agw/creator_center/list/v2?app_id=1231&content_type=2&page=0&count=20',
        headers: { referer: 'https://mp.toutiao.com/profile_v4/manage/content/video' },
        parse: (json) => {
          const list = (json && (json.contents || (json.data && json.data.contents))) || [];
          const out = [];
          for (const row of Array.isArray(list) ? list : []) {
            try {
              const a = (row && row.article_attr) || {};
              const s = (row && row.article_stat) || {};
              const itemId = String(a.item_id || a.gid || '');
              const title = pickText(a.title) || pickText(a.abstract);
              out.push({
                extId: itemId || title,
                title: title || '(无标题)',
                url: itemId ? 'https://www.toutiao.com/video/' + itemId + '/' : '',
                publishedAt: pickIso(a.create_time || a.show_time),
                stats: {
                  views: num(s.play_count),
                  likes: num(s.digg_count),
                  comments: num(s.comment_count),
                  shares: num(s.repin_count),
                  impressions: num(s.impression_count),
                },
              });
            } catch (e) {}
          }
          return out;
        },
      },
    ],
    // 按需搜索（不落全量）：只在用户搜索时向平台要数据
    // 2026-11-06 破案（推翻之前"后台没有作品搜索"的结论）：
    //  ① 从 mp 前端 bundle（index_*.js）的 API 层 List 参数表里挖到真正的搜索参数：
    //     不是 keyword / search_word / title / key_word（这四个藏在 URL 上实测全返空），
    //     而是 **filter_params**，一个 JSON，键名 search_word：
    //       list?...&filter_params={"search_word":"极狐"}  → 服务端全文搜索
    //     实测 acc_df5052efda19：极狐 total=61 命中 30/30、吉利 total=64 命中 20/20、
    //     乱词 zzzqqqxyw total=0、空串退化为全量 9711。另一个号极狐 total=13、12 条里 8 条标题命中。
    //  ② 硬限制（全都试过，别再试）：结果固定只给最近 20 个不同作品。
    //     size 有个恶心的临界点：≤20 全部唯一，≥21 就退化成"10 个作品重复填充到 size 行"
    //     （size=30 拿回来 30 行、只有 10 个 item_id，size=40/60 更是只回 30 行 10 个）→ 必须锁 size=20。
    //     page=1/2、end_cursor/start_cursor/total_end_cursor、page_time（数组/数字）、
    //     mode=2+cursor、PageCursor 拿到的 490/164 个毫秒游标 —— 全部返回同一批，
    //     连"三件套+mode=2"都无效。total=61 时多出来的 41 条拿不到 → maxPages 固定 1。
    //     （另：type=2 的 total 是 content_type=video 的子集，34 vs 61，并集无收益）
    //  ③ v2 接口认 cursor 但完全不认 filter_params，搜索只能走 v1。
    // 平台按全文匹配，标题里可能不含关键词（实测 12 条里 4 条只命中摘要/正文），
    // 所以 serverFiltered=true，让上层别按标题二次过滤把正确结果删掉。
    search: {
      url: 'https://mp.toutiao.com/mp/agw/creator_center/list?app_id=1231&content_type=video&size=20&filter_params=',
      headers: { referer: 'https://mp.toutiao.com/profile_v4/manage/content/video' },
      keywordParam: 'filter_params',
      keywordJsonField: 'search_word',
      serverFiltered: true,
      totalOf: (json) => Number(json && json.total_count) || 0,
      pageSize: 20,
      maxPages: 1,
    },
  },

  baijiahao: {
    label: '百家号内容管理接口（pcui/article/lists）',
    // 2026-11-06 实测：老接口 /builder/app/video/list 已 404，
    // 后台改走 /pcui/article/lists，图文与视频混排（type 字段区分），
    // 阅读/点赞等计数在 read_amount / like_amount。
    probes: [
      {
        name: 'pcui/article/lists',
        url: (acc, pg) =>
          'https://baijiahao.baidu.com/pcui/article/lists?currentPage=' + ((Number(pg) || 0) + 1) +
          '&pageSize=20&search=&type=&collection=&startDate=&endDate=&clearBeforeFetch=false&dynamic=1',
        // 后台列表自带关键词筛选框，search= 就是它 → 按需搜索可以直接搜全库，不用逐页翻
        keywordParam: 'search',
        headers: { referer: 'https://baijiahao.baidu.com/builder/rc/content' },
        pageSize: 20,
        pages: 10,
        validate: (json) => !!(json && json.data && Array.isArray(json.data.list)),
        isEmpty: (json) => {
          const d = json && json.data;
          return !!(d && Array.isArray(d.list) && d.list.length === 0 &&
            Number((d.page && d.page.totalCount) || 0) === 0);
        },
        totalOf: (json) => Number(json && json.data && json.data.page && json.data.page.totalCount) || 0,
        parse: (json) => {
          const list = (json && json.data && json.data.list) || [];
          const out = [];
          for (const row of list) {
            try {
              const it = row && typeof row === 'object' ? row : {};
              const nid = String(it.nid || it.id || it.article_id || '');
              const title = pickText(it.title) || pickText(it.abstract).slice(0, 40);
              if (!nid && !title) continue;
              out.push({
                extId: nid || title,
                title: title || '(无标题)',
                url: nid ? 'https://baijiahao.baidu.com/s?id=' + nid : '',
                publishedAt: pickIso(it.publish_time || it.publish_at || it.created_at),
                stats: {
                  views: num(it.read_amount),
                  likes: num(it.like_amount),
                  comments: num(it.comment_amount),
                  shares: num(it.share_amount),
                },
              });
            } catch (e) {}
          }
          return out;
        },
      },
    ],
  },

  qq: {
    label: '企鹅号内容管理接口（marticle/article/list）',
    // 2026-11-06 实测：图文与视频共用一个列表，data.articles[] 里靠 type 区分，
    // 阅读量在 read、点赞在 like_count、评论在 commentnum。
    probes: [
      {
        name: 'marticle/article/list',
        url: (acc, pg) =>
          'https://om.qq.com/marticle/article/list?category=&ftype=&search=&startDate=&endDate=' +
          '&num=20&index=' + ((Number(pg) || 0) + 1) +
          '&readChannel=all&source=&dstChannel=&isPartDst=0&ignoreTotal=0&relogin=1',
        keywordParam: 'search',
        headers: { referer: 'https://om.qq.com/main/management/articleManage' },
        pageSize: 20,
        pages: 10,
        validate: (json) => !!(json && json.data && Array.isArray(json.data.articles)),
        isEmpty: (json) => {
          const d = json && json.data;
          return !!(d && Array.isArray(d.articles) && d.articles.length === 0 && Number(d.totalNumber || 0) === 0);
        },
        totalOf: (json) => Number(json && json.data && json.data.totalNumber) || 0,
        parse: (json) => {
          const list = (json && json.data && json.data.articles) || [];
          const out = [];
          for (const row of list) {
            try {
              const it = row && typeof row === 'object' ? row : {};
              const id = String(it.article_id || it.vid || '');
              const title = pickText(it.title) || pickText(it.title2).slice(0, 40);
              if (!id && !title) continue;
              out.push({
                extId: id || title,
                title: title || '(无标题)',
                url: it.url || '',
                publishedAt: pickIso(it.pub_time || it.alt_time),
                stats: {
                  views: num(it.read),
                  likes: num(it.like_count),
                  comments: num(it.commentnum),
                },
              });
            } catch (e) {}
          }
          return out;
        },
      },
    ],
  },

  autohome: {
    label: '车家号创作平台作品列表（creator/workslist）',
    // 2026-11-06 实测：内容管理页 /web/content，列表在 result.result[]，
    // publish_time 是「2026年11月04日 22:57」这种中文格式，pv=浏览、vv=播放。
    probes: [
      {
        name: 'creator/workslist',
        url: (acc, pg) =>
          'https://creator.autohome.com.cn/openapi/ypttd/yjc/csc/creator/workslist?pageno=' +
          ((Number(pg) || 0) + 1) +
          '&infotype=0&status=&searchtext=&pagesize=20&source=0&contenttype=0&userid=&isdel=0',
        keywordParam: 'searchtext',
        headers: { referer: 'https://creator.autohome.com.cn/web/content' },
        pageSize: 20,
        pages: 10,
        validate: (json) => !!(json && json.result && Array.isArray(json.result.result)),
        isEmpty: (json) => {
          const r = json && json.result;
          return !!(r && Array.isArray(r.result) && r.result.length === 0 && Number(r.totalcount || 0) === 0);
        },
        totalOf: (json) => Number(json && json.result && json.result.totalcount) || 0,
        parse: (json) => {
          const list = (json && json.result && json.result.result) || [];
          const out = [];
          for (const row of list) {
            try {
              const it = row && typeof row === 'object' ? row : {};
              const id = String(it.biz_id || it.global_id || '');
              const title = pickText(it.title);
              if (!id && !title) continue;
              out.push({
                extId: id || title,
                title: title || '(无标题)',
                url: it.pc_url || '',
                publishedAt: pickIso(it.publish_time || it.biz_update_time),
                stats: {
                  views: num(it.vv || it.pv),
                  likes: num(it.like_count),
                  comments: num(it.reply_count),
                },
              });
            } catch (e) {}
          }
          return out;
        },
      },
    ],
  },

  yidian: {
    label: '一点号内容管理接口（model/Article simply_query）',
    // 2026-11-06 实测：老后台是 model 接口（不是 /api/），
    // 一页固定 10 条（page_size 不生效），总数看 total。
    probes: [
      {
        name: 'model/Article',
        url: (acc, pg) =>
          'https://mp.yidianzixun.com/model/Article?action=simply_query&page=' + ((Number(pg) || 0) + 1) + '&title=',
        keywordParam: 'title',
        headers: { referer: 'https://mp.yidianzixun.com/' },
        pageSize: 10,
        pages: 10,
        validate: (json) => Array.isArray(json && json.posts),
        isEmpty: (json) => Array.isArray(json && json.posts) && json.posts.length === 0 && Number(json.total || 0) === 0,
        totalOf: (json) => Number(json && json.total) || 0,
        parse: (json) => {
          const list = (json && json.posts) || [];
          const out = [];
          for (const row of list) {
            try {
              const it = row && typeof row === 'object' ? row : {};
              const id = String(it.id || it.news_id || '');
              const title = pickText(it.title);
              if (!id && !title) continue;
              out.push({
                extId: id || title,
                title: title || '(无标题)',
                url: it.news_id ? 'https://www.yidianzixun.com/article/' + it.news_id : '',
                publishedAt: isoFromTs(it.created_time || it.date),
                stats: {},
              });
            } catch (e) {}
          }
          return out;
        },
      },
    ],
  },

  dongchedi: {
    label: '懂车号作品列表（content/v2/get_graphic，文章 + 视频）',
    // 2026-11-06 实测：字节系统一接口，feature=0 取图文、feature=1 取视频，
    // 两个列表必须合并（merge:true），否则只会拿到其中一半。
    // 2026-11-06 核实：作品管理页只有「开始日期 / 结束日期」两个 input，
    // DOM 诊断里没有任何含「搜索」的文案 → 懂车号后台确实没有搜索框，不是我们没找到。
    // 响应 data 里有 end_cursor / start_cursor / has_more / total，
    // 但 cursor / end_cursor / max_cursor / page / offset / page_num 六种参数名都试过，
    // 一律返回完全相同的第一页（21 条）→ 游标确实存在，参数名没命中，暂按首页处理。
    probes: [0, 1].map((feature) => ({
      name: 'content/v2/get_graphic?feature=' + feature,
      merge: true,
      url: 'https://mp.dcdapp.com/motor/creator/api/content/v2/get_graphic?feature=' + feature +
        '&sort=2&status=0&page_size=20',
      headers: { referer: 'https://mp.dcdapp.com/profile_v2/manage/content/' + (feature ? 'video' : 'article') },
      validate: (json) => !!(json && json.data && Array.isArray(json.data.list)),
      isEmpty: (json) => {
        const d = json && json.data;
        return !!(d && Array.isArray(d.list) && d.list.length === 0 && Number(d.total || 0) === 0);
      },
      parse: (json) => {
        const list = (json && json.data && json.data.list) || [];
        const out = [];
        for (const row of list) {
          try {
            const it = row && typeof row === 'object' ? row : {};
            const id = String(it.item_id || it.gid || '');
            const title = pickText(it.title);
            if (!id && !title) continue;
            out.push({
              extId: id || title,
              title: title || '(无标题)',
              url: it.share_url || '',
              publishedAt: pickIso(it.create_time || it.content_publish_time),
              stats: {
                views: num(it.play_count || it.go_detail_count),
                likes: num(it.digg_count),
                comments: num(it.comment_count),
                shares: num(it.forward_count || it.repin_count),
              },
            });
          } catch (e) {}
        }
        return out;
      },
    })),
  },
};

/* ------------------------------------------------------------------ */

/**
 * 页面响应嗅探：打开平台自己的管理页，读取它自己发出的列表请求响应。
 * 适用于接口强制要求页面签名（x-s / x-t 之类）的平台 —— 比如小红书，
 * 直接请求会返回 406，但页面自身请求是正常的。
 */
async function collectViaPage(ctx, adapter, signal) {
  signal?.throwIfAborted();
  const page = await ctx.newPage();
  const cancel = () => { boundedCleanup(() => page.close()); };
  signal?.addEventListener('abort', cancel, { once: true });
  const payloads = [];
  let risk = null;
  const onResp = async (res) => {
    try {
      if (!adapter.match.test(res.url())) return;
      const statusRisk = riskResult(res.status(), null, '', res.headers()['retry-after']);
      if (statusRisk) { risk = statusRisk; return; }
      if (res.status() !== 200) {
        payloads.push({ status: res.status() });
        return;
      }
      const json = await res.json();
      risk = risk || riskResult(res.status(), json, '');
      payloads.push({ json, url: res.url() });
    } catch (e) {}
  };
  ctx.on('response', onResp);

  try {
    const pageList = adapter.pageUrls || [adapter.pageUrl];
    // 滚动轮数按页面数摊分：单页平台给足轮数（快手 424 条作品要滚很久），
    // 多页平台（易车图文/视频两个入口）少滚一些，保证整次采集不越过 90 秒上限。
    const rounds = Math.max(8, Math.round(20 / pageList.length));
    for (const pageUrl of pageList) {
      signal?.throwIfAborted();
      if (risk) break;
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(4000);
      // 列表是虚拟滚动，没有「下一页」按钮：必须一步一步把滚动条往下推，
      // 一次跳到底（scrollTop = scrollHeight）不会触发下一页请求 —— 快手管理页就是这样。
      // 每滚一次等一会儿，看看有没有新的列表响应进来；连续几次没有新数据就收手。
      let lastPayloads = payloads.length;
      let idleRounds = 0;
      for (let i = 0; i < rounds; i++) {
        signal?.throwIfAborted();
        if (risk) break;
        await page
          .evaluate((step) => {
            // 滚动容器不一定是 div：快手作品管理页真正的滚动元素是 main.el-main，
            // 只挑 div 永远滚不动 → 一页之后就再也拿不到新数据。按 overflow 判定最可靠。
            const all = Array.from(document.querySelectorAll('div,main,section,article'));
            const cands = all.filter((e) => {
              const s = getComputedStyle(e);
              return /(auto|scroll)/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 50;
            });
            cands.sort((a, b) => b.scrollHeight - a.scrollHeight);
            if (cands[0]) cands[0].scrollTop = Math.min(cands[0].scrollTop + step, cands[0].scrollHeight);
            window.scrollBy(0, step);
            if (document.scrollingElement) document.scrollingElement.scrollTop += step;
          }, 900)
          .catch(() => {});
        await page.mouse.wheel(0, 900).catch(() => {});
        await page.waitForTimeout(1300);
        if (payloads.length > lastPayloads) {
          lastPayloads = payloads.length;
          idleRounds = 0;
        } else if (++idleRounds >= 5) {
          break;
        }
      }
      await page.waitForTimeout(1200);
    }
  } catch (e) {
    // 页面打不开也把已捕获的响应交给上层判断
  } finally {
    ctx.off('response', onResp);
    signal?.removeEventListener('abort', cancel);
    await boundedCleanup(() => page.close());
  }

  const items = [];
  const seen = new Set();
  for (const p of payloads) {
    if (!p.json) continue;
    for (const it of adapter.parse(p.json, p.url) || []) {
      const key = it.extId || it.title;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      items.push(it);
    }
  }
  return {
    items,
    payloads: payloads.length,
    risk,
    authFailed: payloads.some((p) => p.status === 401 || p.status === 403),
  };
}

/**
 * 探针（支持翻页）
 * 平台接口一般一页只给 20~30 条，账号作品多时必须翻页，否则只能拿到最近一页。
 * probes 里声明 pages + pageUrl(pg) 即可；可选 totalOf(json) 用于按总数收敛页数。
 * 翻页策略：先取第一页 → 用 totalOf 算出总页数 → 小批并发抓剩下的 → 遇到整页重复就停。
 */
async function probeAll(ctx, p, platform, signal, acc) {
  signal?.throwIfAborted();
  const maxPages = Math.max(1, Number(p.pages) || 1);
  if (typeof p.cursorUrl === 'function') {
    let cursor = 0;
    const cursors = new Set();
    const items = new Map();
    for (let page = 0; page < maxPages; page++) {
      if (cursors.has(String(cursor))) return { ok: false, kind: 'shape', reason: '作品分页游标重复，未完成全部采集' };
      cursors.add(String(cursor));
      const r = await probe(ctx, { ...p, url: p.cursorUrl(cursor) }, platform, signal, acc);
      if (!r.ok) return { ...r, reason: '作品列表第 ' + (page + 1) + ' 页失败：' + r.reason };
      (r.items || []).forEach(it => items.set(String(it.extId), it));
      if (!p.hasMore(r.raw)) return { ok: true, status: r.status, items: [...items.values()], pages: page + 1 };
      const next = p.cursorOf(r.raw);
      if (next === undefined || next === null || next === '' || String(next) === String(cursor)) return { ok: false, kind: 'shape', reason: '作品列表仍有下一页，但没有有效游标' };
      cursor = next;
      await abortable(new Promise(resolve => setTimeout(resolve, policy.pageGapMs)), signal);
    }
    return { ok: false, kind: 'shape', reason: '作品列表超过分页上限，采集未完成' };
  }

  const pageSize = Number(p.pageSize) || 30;
  // 有的平台（微博）接口地址必须带当前账号标识，所以 url 允许写成 (acc, pg) => string
  const urlOf = (pg) => {
    if (typeof p.pageUrl === 'function') return p.pageUrl(pg);
    if (typeof p.url === 'function') return p.url(acc, pg);
    return p.url;
  };
  if (maxPages === 1) return probe(ctx, Object.assign({}, p, { url: urlOf(0) }), platform, signal, acc);

  const first = await probe(ctx, Object.assign({}, p, { url: urlOf(0) }), platform, signal, acc);
  if (!first.ok) return first;

  const seen = new Set();
  const items = [];
  const pushAll = (arr) => {
    let added = 0;
    for (const it of arr) {
      const key = String(it.extId || it.title || '');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      items.push(it);
      added++;
    }
    return added;
  };
  pushAll(first.items || []);

  // 用总数收敛页数：total=967、size=30 → 33 页足够，不必盲目翻到上限
  let totalPages = maxPages;
  if (typeof p.totalOf === 'function') {
    try {
      const total = Number(p.totalOf(first.raw || {}));
      if (total > 0) totalPages = Math.min(maxPages, Math.ceil(total / pageSize) + 1);
    } catch (e) {}
  }
  if (!first.items || first.items.length < pageSize) totalPages = 1;

  // 串行翻页：实测并发 3 会被平台限流（同一页重复/直接失败），
  // 单页失败不立刻放弃，连续失败 3 页才判到底。
  let pg = 1;
  let failStreak = 0;
  let pagesDone = 1;
  while (pg < totalPages) {
    await abortable(new Promise(resolve => setTimeout(resolve, policy.pageGapMs)), signal);
    const r = await probe(ctx, Object.assign({}, p, { url: urlOf(pg) }), platform, signal, acc).catch((e) => ({ ok: false, error: e }));
    signal?.throwIfAborted();
    if (r.kind === 'risk' || r.kind === 'auth') return r;
    if (!r || !r.ok || !r.items || !r.items.length) {
      failStreak++;
      if (failStreak >= 3) break;
      pg++;
      continue;
    }
    failStreak = 0;
    pagesDone++;
    const added = pushAll(r.items);
    if (!added) break; // 整页都是重复 → 已经到底
    pg++;
  }

  return { ok: items.length > 0, items, status: first.status, pages: pagesDone };
}

function pgCount(items, p) {
  const size = Number(p.pageSize) || 30;
  return Math.max(1, Math.ceil(items.length / size));
}

async function probe(ctx, probe, platform, signal, acc) {
  signal?.throwIfAborted();
  // 平台可以覆盖 referer 等头（头条号的接口不认默认 referer，会直接 400）
  const headers = Object.assign({}, UA_HEADERS, { referer: platform.homeUrl + '/' }, probe.headers || {});
  // 个别平台（微博）的接口地址必须带当前账号的 uid，url 允许写成 (acc, pg) => string
  const target = typeof probe.url === 'function' ? probe.url(acc, 0) : probe.url;
  let res;
  if (probe.method === 'POST') {
    res = await abortable(ctx.request.post(target, {
      headers: Object.assign(headers, { 'content-type': 'application/json' }),
      data: probe.body || {},
      timeout: 25000,
    }), signal);
  } else {
    res = await abortable(ctx.request.get(target, { headers, timeout: 25000 }), signal);
  }
  const status = res.status();
  const text = await abortable(res.text(), signal);
  signal?.throwIfAborted();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  const risk = riskResult(status, json, text, typeof res.headers === 'function' ? res.headers()['retry-after'] : null);
  if (risk) return risk;
  try {
    json = JSON.parse(text);
  } catch (e) {
    if (authLike(status, null, text)) {
      return { ok: false, kind: 'auth', status, reason: pickMessage(null, text), sample: text.slice(0, 160) };
    }
    return { ok: false, kind: 'shape', status, reason: '返回非 JSON（可能被重定向到登录页）', sample: text.slice(0, 160) };
  }

  if (authLike(status, json, text)) {
    return { ok: false, kind: 'auth', status, reason: pickMessage(json, text) };
  }
  if (probe.strictStatus && (status < 200 || status >= 300)) {
    return { ok: false, kind: 'http', status, reason: '接口返回 HTTP ' + status };
  }
  if (typeof probe.validate === 'function' && !probe.validate(json)) {
    return { ok: false, kind: 'shape', status, reason: '接口缺少预期的作品列表字段，不能判定为没有作品' };
  }
  const items = probe.parse(json) || [];
  if (items.length) return { ok: true, status, items, raw: json };

  const msg = pickMessage(json, text);
  if (authLike(status, json, text)) {
    return { ok: false, kind: 'auth', status, reason: msg, sample: text.slice(0, 160) };
  }
  // 接口明确返回成功、只是没有作品（新号/没发过内容）——这不是失败
  if (successLike(json)) {
    if (typeof probe.isEmpty === 'function' && !probe.isEmpty(json)) return { ok: false, kind: 'shape', status, reason: '接口未明确确认作品为空，不能判定为没有作品' };
    return { ok: true, status, items: [], empty: true, raw: json };
  }
  return {
    ok: false,
    kind: 'shape',
    status,
    reason: '接口有响应但未解析到作品（code=' + (json.code !== undefined ? json.code : json.errCode !== undefined ? json.errCode : json.status_code !== undefined ? json.status_code : json.result) + '，' + msg + '）',
    sample: text.slice(0, 160),
  };
}

/**
 * 采集某账号的数据
 * @returns {{ok:boolean, items?:number, adapter?:string, reason?:string, needLogin?:boolean, probes?:Array}}
 */
async function collectAccount(acc, opts = {}) {
  const platform = getPlatform(acc.platform);
  if (!platform) return { ok: false, reason: '未知平台：' + acc.platform };
  const adapter = ADAPTERS[acc.platform];
  if (!adapter) return { ok: false, reason: '该平台暂未接入采集适配器' };

  const controller = new AbortController();
  const signal = controller.signal;
  const timer = setTimeout(() => controller.abort(new Error('单账号采集超过 90 秒，已中止，请稍后重试')), policy.timeoutMs);
  let opened;
  let cleanupTask;
  const cleanup = () => opened && (cleanupTask || (cleanupTask = opened.reused
    ? boundedCleanup(() => opened.page.close())
    : opts.headless !== false ? boundedCleanup(() => opened.context.close()) : Promise.resolve()));
  try {
    const opening = browser.open(acc, { headless: opts.headless !== false, newPage: true,
      navigateIfReused: false, url: platform.homeUrl, signal }).then(async result => {
      opened = result;
      if (signal.aborted) await cleanup();
      return result;
    });
    await abortable(opening, signal);
    signal.throwIfAborted();
    return await abortable(runCollect(acc, platform, adapter, opened.context, signal), signal);
  } catch (e) {
    return { ok: false, kind: signal.aborted ? 'timeout' : 'error', reason: e.message };
  } finally {
    clearTimeout(timer);
    await cleanup();
  }
}

/** 写入采集结果（含"成功但没内容"的情况） */
function saveItems(acc, adapterName, rawItems, diagnostics) {
  // 上限放到 2000 条：单个成熟账号几百上千条作品很常见，卡 200 会丢历史数据
  const items = rawItems.filter((x) => x.title).slice(0, 2000);
  if (!items.length) {
    store.updateAccount(acc.id, {
      lastCollectAt: new Date().toISOString(),
      lastCollectResult: { ok: true, adapter: adapterName, count: 0, note: '已登录，暂无已发布作品' },
      loginState: 'logged_in',
      lastLoginCheckAt: new Date().toISOString(),
    });
    store.addLog(acc.id, 'collect', `登录正常，暂无已发布作品（${adapterName}）`, 'info');
    return { ok: true, items: 0, empty: true, adapter: adapterName, message: '登录正常，该账号暂无已发布作品', diagnostics };
  }
  const write = store.upsertContents(acc.id, acc.platform, items, 'live');
  store.updateAccount(acc.id, {
    lastCollectAt: new Date().toISOString(),
    lastCollectResult: { ok: true, adapter: adapterName, count: items.length },
    dataSource: 'live',
    loginState: 'logged_in',
    lastLoginCheckAt: new Date().toISOString(),
  });
  store.addLog(acc.id, 'collect', `采集成功 ${items.length} 条（${adapterName}）`, 'success');
  return { ok: true, adapter: adapterName, items: items.length, added: write.added, updated: write.updated, diagnostics };
}

function authFail(acc, msg, diagnostics) {
  store.updateAccount(acc.id, {
    loginState: 'logged_out',
    lastLoginCheckAt: new Date().toISOString(),
    lastCollectAt: new Date().toISOString(),
    lastCollectResult: { ok: false, reason: '登录已失效：' + msg },
  });
  store.addLog(acc.id, 'collect', '登录已失效（' + msg + '），采集中止', 'error');
  return {
    ok: false,
    needLogin: true,
    reason: '登录已失效：' + msg + '。请点「打开浏览器」在该账号窗口重新登录后再采集。',
    diagnostics,
  };
}

async function runCollect(acc, platform, adapter, ctx, signal) {
  const login = await abortable(browser.checkLogin(acc, { signal }), signal);
  signal?.throwIfAborted();
  if (login.riskLimited) return login;
  if (login.state !== 'logged_in') {
    store.updateAccount(acc.id, {
      loginState: login.state,
      lastLoginCheckAt: new Date().toISOString(),
      lastCollectAt: new Date().toISOString(),
      lastCollectResult: { ok: false, reason: '未登录' },
    });
    store.addLog(acc.id, 'collect', '采集中止：' + login.reason, 'warn');
    return {
      ok: false,
      needLogin: true,
      reason: '账号未登录 —— ' + login.reason,
      login,
    };
  }

  const diagnostics = [];

  // ① 页面嗅探模式：接口要求页面签名时，只能读页面自己发出的请求
  if (adapter.mode === 'page') {
    const sniff = await abortable(collectViaPage(ctx, adapter, signal), signal);
    signal?.throwIfAborted();
    if (sniff.risk) return sniff.risk;
    diagnostics.push({
      probe: 'page-sniff',
      ok: sniff.items.length > 0,
      status: 'captured:' + sniff.payloads,
      reason: sniff.items.length ? '' : '页面未捕获到列表响应',
    });
    if (sniff.items.length) return saveItems(acc, 'page-sniff', sniff.items, diagnostics);
    if (sniff.authFailed) return authFail(acc, '笔记管理页返回未授权', diagnostics);
    // 没捕获到就继续走接口探针兜底
  }

  // ② 接口探针
  // merge:true 的探针用于「同一平台要多列表合并」的场景（懂车号的文章、视频是两个接口），
  // 其余平台仍是「第一个成功即返回」。
  const merged = [];
  const mergeNames = [];
  const mergedSeen = new Set();
  let mergeOk = 0;
  for (const p of adapter.probes) {
    signal?.throwIfAborted();
    try {
      const r = await probeAll(ctx, p, platform, signal, acc);
      signal?.throwIfAborted();
      diagnostics.push({ probe: p.name, ok: r.ok, kind: r.kind || '', status: r.status, reason: r.reason || '' });
      if (r.ok) {
        if (p.merge) {
          mergeOk++;
          mergeNames.push(p.name);
          // 合并前按 extId 去重：有的平台两个 feature 会返回同一批作品
          for (const it of r.items || []) {
            const key = String(it.extId || it.title || '');
            if (!key || mergedSeen.has(key)) continue;
            mergedSeen.add(key);
            merged.push(it);
          }
          continue;
        }
        if (merged.length) return saveItems(acc, mergeNames.join(' + ') + ' + ' + p.name, merged.concat(r.items || []), diagnostics);
        return saveItems(acc, p.name, r.items, diagnostics);
      }
      if (p.merge && merged.length) continue; // 图文为空、视频有内容属于常态，单项失败不等于整体失败
      if (r.kind === 'risk') return { ...r, diagnostics };
      if (r.kind === 'auth') return authFail(acc, r.reason, diagnostics);
    } catch (e) {
      diagnostics.push({ probe: p.name, ok: false, kind: 'error', reason: e.message });
    }
  }
  if (merged.length || mergeOk) return saveItems(acc, mergeNames.join(' + '), merged, diagnostics);

  signal?.throwIfAborted();
  const reason = '所有采集方式均未取到数据，可能是平台接口结构调整';
  store.updateAccount(acc.id, {
    lastCollectAt: new Date().toISOString(),
    lastCollectResult: { ok: false, reason },
    lastLoginCheckAt: new Date().toISOString(),
  });
  store.addLog(acc.id, 'collect', reason + '：' + diagnostics.map((d) => d.probe + '(' + (d.status || d.kind) + ')').join(' / '), 'error');
  return { ok: false, reason, diagnostics, login };
}

/**
 * 在后台搜索框里输入关键词并回车。
 * 四个 page 平台（搜狐 / 易车 / 快手 / 小红书）的后台都有搜索框，
 * 输入后接口会带上 titleKeyword / param.title / keyword 等字段做**服务端**过滤 ——
 * 这比"滚列表再本地匹配"准得多，也不会漏掉排在很后面的老作品。
 */
async function typeSearchBox(page, selector, q) {
  if (!selector) return false;
  // 有些平台（视频号）整个内容区都在 iframe 里，主文档找不到框 → 逐个 frame 试
  const scopes = [page];
  try {
    for (const f of page.frames()) if (f !== page.mainFrame()) scopes.push(f);
  } catch (e) {}
  for (const scope of scopes) {
    try {
      const box = scope.locator(selector).first();
      if (!(await box.count())) continue;
      await box.click({ timeout: 5000 });
      await box.fill(q, { timeout: 5000 });
      await scope.waitForTimeout(700).catch(() => page.waitForTimeout(700));
      await box.press('Enter').catch(() => {});
      // 有的后台不认回车，必须点按钮（易车实测就是这样）
      for (const label of ['搜索', '查询', '搜索一下']) {
        const btn = scope.locator('button:has-text("' + label + '")').first();
        if (await btn.count().catch(() => 0)) {
          await btn.click({ timeout: 3000 }).catch(() => {});
          break;
        }
      }
      return true;
    } catch (e) {}
  }
  return false;
}

/**
 * 页面嗅探式按需搜索：给没有可直连接口的平台（搜狐 / 易车 / 快手 / 小红书）用。
 * 两条腿走路：
 *   ① 先在后台搜索框里输入关键词 —— 接口原生服务端过滤，命中准、能覆盖全库；
 *   ② 搜索框不可用或没命中，再退回"滚列表 + 本地过滤"。
 */
async function searchViaPage(acc, adapter, ctx, q, opts = {}) {
  const kw = String(q).toLowerCase();
  const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 100);
  const hits = [];
  const seen = new Set();
  let fetched = 0;
  let payloads = 0;
  let risk = null;
  let authFailed = false;
  let stop = false;
  let boxUsed = false;

  // 搜索响应可能落在另一个接口上（小红书搜索结果在 edith 域），所以两个正则都认
  const matches = (u) =>
    (adapter.match && adapter.match.test(u)) || (adapter.searchMatch && adapter.searchMatch.test(u));

  const page = await ctx.newPage();
  const onResp = async (res) => {
    try {
      if (stop || !matches(res.url())) return;
      payloads++;
      const status = res.status();
      if (status === 401 || status === 403) {
        authFailed = true;
        return;
      }
      if (status !== 200 && status !== 201) return;
      const json = await res.json().catch(() => null);
      if (!json) return;
      const r = riskResult(status, json, '');
      if (r) {
        risk = r;
        return;
      }
      for (const it of adapter.parse(json, res.url()) || []) {
        const key = String(it.extId || it.title || '');
        if (!key || seen.has(key)) continue;
        seen.add(key);
        fetched++;
        if (String(it.title || '').toLowerCase().includes(kw)) hits.push(it);
      }
      if (hits.length >= limit) stop = true;
    } catch (e) {}
  };
  ctx.on('response', onResp);

  try {
    const pageList = adapter.pageUrls || [adapter.pageUrl];
    const rounds = Math.max(8, Math.round(20 / pageList.length));
    for (const pageUrl of pageList) {
      if (stop || risk) break;
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await page.waitForTimeout(4000);

      // ① 后台搜索框：主动搜，让平台自己做服务端过滤
      if (adapter.searchBox && !stop && !risk) {
        const typed = await typeSearchBox(page, adapter.searchBox, q);
        if (typed) {
          boxUsed = true;
          await page.waitForTimeout(6000); // 等搜索请求回来
        }
      }

      // ② 没有搜索框 / 搜索没命中 → 滚列表兜底
      if (!stop && !risk && !hits.length) {
        let last = payloads;
        let idle = 0;
        for (let i = 0; i < rounds && !stop && !risk; i++) {
          await scrollPage(page);
          await page.waitForTimeout(1300);
          if (payloads > last) {
            last = payloads;
            idle = 0;
          } else if (++idle >= 5) break;
        }
      }
    }
  } catch (e) {
  } finally {
    ctx.off('response', onResp);
    await boundedCleanup(() => page.close());
  }

  return { hits, fetched, payloads, risk, authFailed, partial: true, boxUsed };
}

/** 列表是虚拟滚动，必须一步步往下推（一次跳到底不会触发下一页请求） */
async function scrollPage(page) {
  await page
    .evaluate((step) => {
      // 滚动容器不一定是 div：快手作品管理页真正的滚动元素是 main.el-main
      const all = Array.from(document.querySelectorAll('div,main,section,article'));
      const cands = all.filter((e) => {
        const s = getComputedStyle(e);
        return /(auto|scroll)/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 50;
      });
      cands.sort((a, b) => b.scrollHeight - a.scrollHeight);
      if (cands[0]) cands[0].scrollTop = Math.min(cands[0].scrollTop + step, cands[0].scrollHeight);
      window.scrollBy(0, step);
      if (document.scrollingElement) document.scrollingElement.scrollTop += step;
    }, 900)
    .catch(() => {});
  await page.mouse.wheel(0, 900).catch(() => {});
}

/**
 * 把各种形态的 search 描述符统一成 { steps:[{url,parse,...}], maxPages, pageSize, partial }。
 * 手写的 search（抖音、头条）是单地址，归一化成一个 step；派生出来的可能多 step（懂车帝图文+视频）。
 */
function normalizeSearch(search, adapter) {
  if (!search) return null;
  if (Array.isArray(search.steps)) return search;
  const parse =
    search.parse ||
    (adapter.probes || []).map((p) => p.parse).find((f) => typeof f === 'function');
  if (typeof parse !== 'function') return null;
  const step = {
    url: search.url,
    parse,
    validate: search.validate,
    isEmpty: search.isEmpty,
    totalOf: search.totalOf,
    headers: search.headers,
    method: search.method,
    body: search.body,
    keywordParam: search.keywordParam,
    keywordJsonField: search.keywordJsonField,
    bodyKeywordField: search.bodyKeywordField,
  };
  return Object.assign({}, search, { steps: [step] });
}

/**
 * 从采集探针派生按需搜索。
 *
 * 之前只有抖音、头条手写了 search，其余平台虽然探针本来就支持 (acc, pg) => url 翻页，
 * 却没接到搜索上，于是界面上 13 个平台一律显示「该平台暂不支持按需搜索」。
 * 这里统一派生，规则：
 *   - 探针 url 写成 (acc, pg) 函数 → 可翻页，cursor 直接当页码；
 *   - 只有静态 url（懂车帝 / 视频号）→ 只能取首页，标 partial 如实告诉用户覆盖范围有限；
 *   - 带 merge:true 的多探针（懂车帝图文 + 视频）→ 全部纳入，每页都取，避免只搜到一半。
 */
/**
 * 把关键词塞进平台接口自带的搜索参数（百家号 search= / 企鹅号 search= /
 * 汽车之家 searchtext= / 一点号 title= / B站 keyword= 都是后台筛选框的同名参数）。
 * 用上它就能一次拿到全库匹配，不必逐页翻 —— 比纯客户端过滤强一个数量级。
 *   - 地址里预留了该参数（`&search=`）→ 就地替换；
 *   - 没预留（B 站 archives 接口）→ 追加。
 * 没有 keywordParam 声明的平台原样返回，采集路径也不会注入。
 *
 * jsonField：参数值不是裸词，而是一个 JSON 对象里的某个键
 * （头条 filter_params={"search_word":"极狐"} 就是这种），
 * 此时把关键词包进对象再整体 URL 编码；JSON.stringify 会自带转义，别先 encodeURIComponent 词。
 */
function injectKeyword(url, param, q, jsonField) {
  if (!param || !q) return url;
  const encoded = encodeURIComponent(jsonField ? JSON.stringify({ [jsonField]: q }) : q);
  const re = new RegExp('([?&])' + param + '=([^&]*)');
  if (re.test(url)) return url.replace(re, (m, pre) => pre + param + '=' + encoded);
  return url + (url.includes('?') ? '&' : '?') + param + '=' + encoded;
}

function deriveSearch(adapter) {
  if (!adapter) return null;
  if (adapter.search) return normalizeSearch(adapter.search, adapter);
  const probes = (adapter.probes || []).filter((p) => typeof p.parse === 'function');
  if (!probes.length) return null;

  const mergeGroup = probes.filter((p) => p.merge);
  const paginable = probes.filter((p) => typeof p.url === 'function');
  const chosen =
    mergeGroup.length > 1 ? mergeGroup : paginable.length ? [paginable[0]] : [probes[0]];
  const canPage = chosen.every((p) => typeof p.url === 'function');

  return {
    derived: true,
    partial: !canPage,
    // 上限对齐探针声明的 pages（微博 20 页 = 400 条，正好覆盖它的作品总量），
    // 再往上是 20 页封顶：一次搜索最多扫 400 条，够找到历史作品又不至于跑到卡死。
    maxPages: canPage ? Math.min(Math.max(Number(chosen[0].pages) || 8, 1), 20) : 1,
    pageSize: Number(chosen[0].pageSize) || 0,
    steps: chosen.map((p) => ({
      name: p.name,
      url:
        typeof p.url === 'function'
          ? (cursor, acc) => p.url(acc, Number(cursor) || 0)
          : () => p.url,
      parse: p.parse,
      validate: p.validate,
      isEmpty: p.isEmpty,
      totalOf: p.totalOf,
      headers: p.headers,
      method: p.method,
      body: p.body,
      keywordParam: p.keywordParam,
      keywordJsonField: p.keywordJsonField,
      bodyKeywordField: p.bodyKeywordField,
    })),
  };
}

/**
 * 按需搜索：只在用户搜索时向平台逐页取数，命中就入库，不落全量。
 * 好处：日常采集只取最近一页（秒级），历史作品不会因为"全量翻页"拖到几分钟；
 * 需要找老内容时再用关键词触发，逐页扫到命中够数就停。
 */
async function searchAccount(acc, opts = {}) {
  const q = String(opts.q || '').trim();
  if (!q) return { ok: false, reason: '请提供搜索关键词' };
  const platform = getPlatform(acc.platform);
  if (!platform) return { ok: false, reason: '未知平台：' + acc.platform };
  const adapter = ADAPTERS[acc.platform];
  if (!adapter) return { ok: false, reason: '该平台暂未接入采集适配器' };
  // page 平台（搜狐/易车/快手/小红书）没有直连探针，deriveSearch 必然返回 null，
  // 不能因此判死 —— 它们走下面的「打开管理页 + 后台搜索框」通道。
  const pageMode = adapter.searchMode === 'page' && typeof adapter.parse === 'function';
  const search = pageMode ? null : deriveSearch(adapter);
  if (!pageMode && !search) return { ok: false, reason: '该平台没有可用的作品列表接口，暂不支持按需搜索' };

  let opened;
  try {
    opened = await browser.open(acc, { headless: true, url: platform.homeUrl });
  } catch (e) {
    return { ok: false, reason: '启动浏览器失败：' + e.message };
  }
  const autoClose = !opened.reused;

  try {
    const login = await browser.checkLogin(acc);
    if (login.state !== 'logged_in') {
      return { ok: false, needLogin: true, reason: '账号未登录 —— ' + login.reason };
    }
    const ctx = opened.context;

    // ① 纯页面嗅探平台：读完列表就地过滤，命中够数就停止滚动
    if (adapter.searchMode === 'page') {
      const r = await searchViaPage(acc, adapter, ctx, q, opts);
      if (r.risk) return r.risk;
      if (r.authFailed && !r.fetched) {
        return { ok: false, needLogin: true, reason: '作品管理页返回未授权，请重新登录后再搜' };
      }
      if (r.hits.length) store.upsertContents(acc.id, acc.platform, r.hits, 'live');
      store.addLog(
        acc.id,
        'search',
        `按需搜索「${q}」：${r.boxUsed ? '后台搜索框' : '页面嗅探'} ${r.payloads} 个响应，扫描 ${r.fetched} 条，命中 ${r.hits.length} 条`,
        r.hits.length ? 'success' : 'info'
      );
      return {
        ok: true, q, fetched: r.fetched, pages: r.payloads,
        matched: r.hits.length, items: r.hits,
        partial: true,
        note: r.boxUsed
          ? '已用后台搜索框做服务端过滤，扫描 ' + r.fetched + ' 条'
          : '后台搜索框不可用，退化为滚动列表本地过滤，覆盖范围有限',
      };
    }

    // ② 接口探针通道
    const maxPages = Math.min(Math.max(Number(opts.maxPages) || search.maxPages || 8, 1), 30);
    const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 100);
    const kw = q.toLowerCase();
    const hits = [];
    const seen = new Set();
    let cursor = null;
    let pages = 0;
    let fetched = 0;
    let platformTotal = null; // 平台自报的匹配总数（仅服务端搜索的平台会给）

    while (pages < maxPages) {
      let gotItems = 0;
      let lastJson = null;
      for (const step of search.steps) {
        const raw = typeof step.url === 'function' ? step.url(cursor, acc) : step.url;
        if (!raw) continue;
        // 平台接口自带搜索参数时直接搜全库；没有就退化成逐页取 + 客户端过滤
        const target = injectKeyword(raw, step.keywordParam, q, step.keywordJsonField);
        const headers = Object.assign({}, UA_HEADERS, step.headers || {});
        const reqOpts = { headers, timeout: 20000 };
        const body = typeof step.body === 'function' ? step.body(cursor, acc) : step.body;
        // 有的平台关键词在 body 里（视频号 wording），不能在 URL 上拼
        const data = step.bodyKeywordField && q
          ? Object.assign({}, body || {}, { [step.bodyKeywordField]: q })
          : body || {};
        const r =
          step.method === 'POST'
            ? await ctx.request.post(target, Object.assign({}, reqOpts, {
                headers: Object.assign({}, headers, { 'content-type': 'application/json' }),
                data,
              }))
            : await ctx.request.get(target, reqOpts);
        // 视频号/微信系接口正常状态码是 201，不是 200 —— 只认 200 会把整页丢掉
        if (r.status() < 200 || r.status() >= 300) {
          if (acc.platform === 'douyin') return { ok: false, reason: '抖音搜索接口返回 HTTP ' + r.status() + '，未能完成搜索' };
          continue;
        }
        let json = null;
        try {
          json = await r.json();
        } catch (e) {
          continue;
        }
        if (authLike(r.status(), json, '')) {
          return { ok: false, needLogin: true, reason: '搜索接口提示登录失效，请重新登录' };
        }
        if (typeof step.validate === 'function' && !step.validate(json)) continue;
        const items = step.parse(json) || [];
        if (!items.length && typeof step.isEmpty === 'function' && !step.isEmpty(json)) continue;
        gotItems += items.length;
        if (!lastJson) lastJson = json;
        // 平台在服务端做了关键词过滤时，"匹配数"就是它自己给的，别用本地筛选覆盖
        if (typeof step.totalOf === 'function' || typeof search.totalOf === 'function') {
          const tf = step.totalOf || search.totalOf;
          const t = Number(tf(json));
          if (Number.isFinite(t)) platformTotal = t;
        }

        for (const it of items) {
          const key = String(it.extId || it.title || '');
          if (!key || seen.has(key)) continue;
          seen.add(key);
          // serverFiltered：平台按全文匹配（头条就是），标题里可能不含关键词，
          // 此时再按标题过滤会把正确结果误删 —— 直接采用平台给的结果。
          if (search.serverFiltered || String(it.title || '').toLowerCase().includes(kw)) hits.push(it);
        }

        // 兜底自检：服务端过滤却一条标题都不含关键词，且匹配数远超一页 → 多半是参数被平台忽略了，
        // 退回按标题本地过滤，免得把一屏不相干作品当搜索结果交给用户。
        if (search.serverFiltered && items.length >= 10 && platformTotal > 200 &&
            !items.some((it) => String(it.title || '').toLowerCase().includes(kw))) {
          const before = hits.length;
          for (let i = hits.length - 1; i >= 0; i--) {
            if (!String(hits[i].title || '').toLowerCase().includes(kw)) hits.splice(i, 1);
          }
          store.addLog(
            acc.id, 'search',
            `「${acc.platform}」搜索参数疑似失效（${items.length} 条标题全不含「${q}」，平台匹配数 ${platformTotal}），` +
            `已退回本地标题过滤：${before} → ${hits.length} 条`,
            'error'
          );
        }
      }

      if (!gotItems) break;
      pages++;
      fetched += gotItems;
      if (hits.length >= limit) break;

      const pageSize = Number(search.pageSize) || 0;
      if (pageSize && gotItems < pageSize) break; // 不足一页 → 已经到底
      const more =
        typeof search.hasMore === 'function' ? search.hasMore(lastJson || {}) : search.derived ? true : true;
      // 三种游标：平台自带游标（抖音/头条）→ pageCursor（微博/知乎按页码）→ 派生页码
      const next =
        search.pageCursor
          ? pages
          : typeof search.cursorOf === 'function'
            ? search.cursorOf(lastJson || {})
            : search.derived
              ? pages
              : null;
      if (!more || next === null || next === undefined || next === '' || String(next) === String(cursor)) break;
      cursor = next;
      await new Promise((s) => setTimeout(s, 600)); // 轻限速，避免触发风控
    }

    if (hits.length) store.upsertContents(acc.id, acc.platform, hits, 'live');
    const truncated =
      platformTotal !== null && Number.isFinite(platformTotal) && platformTotal > fetched;
    store.addLog(
      acc.id,
      'search',
      `按需搜索「${q}」：扫描 ${fetched} 条 / ${pages} 页，命中 ${hits.length} 条` +
        (platformTotal !== null ? `（平台匹配 ${platformTotal} 条）` : ''),
      hits.length ? 'success' : 'info'
    );
    const notes = [];
    if (search.partial) notes.push('该平台接口翻页未调通，只覆盖最近一页（实际扫描 ' + fetched + ' 条）');
    if (truncated) {
      notes.push('平台匹配 ' + platformTotal + ' 条，接口一次只返回最近 ' + fetched + ' 条（该接口搜索结果不能翻页）');
    }
    return {
      ok: true, q, fetched, pages, matched: hits.length, items: hits,
      ...(platformTotal !== null ? { platformTotal } : {}),
      ...(notes.length ? { partial: true, note: notes.join('；') } : {}),
    };
  } catch (e) {
    return { ok: false, reason: '搜索失败：' + e.message };
  } finally {
    if (autoClose) await browser.close(acc.id).catch(() => {});
  }
}

module.exports = { collectAccount, searchAccount, ADAPTERS, probe, probeAll, authLike, collectViaPage, deriveSearch, normalizeSearch, searchViaPage, injectKeyword };
