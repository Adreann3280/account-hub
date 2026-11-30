'use strict';
/**
 * 平台适配表（9 个内容平台：抖音 / 小红书 / 视频号 / 快手 / B 站 / 微博 / 知乎 / 今日头条 / 百家号）
 *
 * sessionCookies：**强凭据**，只有真正登录后才会下发 → 唯一可用于判定登录态的名单。
 * deviceCookies ：设备/风控标识，未登录就已存在（小红书 a1、webId 就是典型），
 *                 只能说明"环境已建立"，绝不能用来判定登录态，否则会误报已登录。
 *
 * 平台与凭据名单沿用既有配置；各平台实际校准状态见配置与实测记录。
 * 快手 2026-11-04 已用真实账号实测：发布页可直接进入、上传链路可用；
 * 但它的 /rest/cp 接口对非站点自身请求统一返回 500002/10001，不能用来判登录态。
 *
 * ── publish（发布/分发规则）──
 * 每个平台都带一份 publish，描述"这条内容怎么发到这个平台"：
 *   url         发布页地址（直达编辑器，不是首页）
 *   verified    发布选择器是否用真实账号登录后实测过。**当前 9 个平台全部为 false**，
 *               表示 selectors 里的 CSS/文案只是按各平台 UI 习惯写的候选，未经真实账号校验；
 *               实际发布前需人工确认，或改用人工点击兜底。true 才代表可无人值守直接跑。
 *   titleMax/Min、descMax   标题/正文长度限制（字符数）
 *   coverRatio  封面建议比例：9:16 竖屏、3:4 小红书、16:9 横屏
 *   video       { maxMB 单文件体积上限, maxSec 时长上限（秒） }
 *   topicStyle  话题写法：'hash' 为 "#话题" 独立带空格；'hash-tight' 为 "#话题#" 紧凑写法（微博习惯）
 *   topicMax    单条内容建议附带的话题数量上限
 *   titleAsText 该平台无独立标题输入框，标题需拼进正文（目前为快手 / 视频号）
 *   upload      上传通道：{ mode: 'input' | 'drop', target: [选择器] }
 *               'input'（默认）= 往 input[type=file] 塞文件；
 *               'drop' = 用 CDP 派发真实拖拽事件，用于"文件框塞文件不生效"的平台（微博）
 *   required    平台必选项（缺一项发布会被拦），由 lib/publish.js 的钩子填写
 *   selectors   各输入位的候选选择器数组，按顺序尝试，命中即用
 *
 * ── publish.coverSlots（可选，封面"槽位"配置）──
 * 各平台发布页的封面不是**一个**输入框，而是多个槽位/页签（视频号 3:4 主页卡片 + 4:3 横版、
 * 抖音「设置竖封面」/「设置横封面」、小红书 3:4）。不先选槽就传图，图会被塞进页面默认激活的槽，
 * 平台再按那个槽的比例去裁 —— 用户看到的就是「竖版封面被乱裁切」。
 * 所以这里描述"每个槽位怎么点、按什么比例预裁"：
 *   portrait / landscape  两个方向的槽位（哪一个方向有配置就配哪一个，另一个省略）
 *     ratio      该槽位**实际展示的比例**，如 '3:4'。服务端据此在本地把图先裁好再传
 *                （lib/cover-derive.js）。**没证据就留空 / 省略** —— 空串表示"不预裁"，
 *                宁可用原图交给平台，也不要按猜来的比例把构图裁坏。
 *                这是**按槽位逐个判定**的：同一平台可以一个方向填、另一个方向留空
 *                （抖音竖版 3:4 有官方佐证所以填，横版 4:3 只有二手描述所以留空）。
 *     selectors  优先尝试的 CSS；可见且尺寸 > 0 就点它
 *     picks      选择器都找不到时按顺序尝试的文案（如 '3:4' / '竖版封面'）
 * 完全不配 coverSlots 的平台 = 不选槽、不预裁，行为与加这个字段之前完全一致。
 */
const PLATFORMS = [
  // Component selectors below also reference the locally extracted Yixiaoer
  // RPA 2.1.21 scripts in work/yixiaoer-rpa-upload/evidence/current-platform-scripts.
  // Platform completion is independently verified by video-upload/article-images.
  {
    id: 'douyin',
    name: '抖音',
    role: '短视频 / 直播',
    color: '#161823',
    accent: '#FE2C55',
    loginUrl: 'https://creator.douyin.com/',
    homeUrl: 'https://creator.douyin.com/creator-micro/home',
    contentUrl: 'https://creator.douyin.com/creator-micro/content/manage',
    sessionCookies: ['sessionid', 'sessionid_ss', 'sid_guard', 'sid_tt'],
    verify: { url: 'https://creator.douyin.com/aweme/v1/creator/pc/user/info/' },
    deviceCookies: ['ttwid', 'passport_csrf_token', 'csrf_session_id', 'x-web-secsdk-uid'],
    metricLabels: { views: '播放量', likes: '点赞', comments: '评论', shares: '分享', fans: '粉丝增量' },
    note: '创作者中心 Cookie 有效期内可免登录，掉线频率较高，建议每周巡检一次',
    publish: {
      url: 'https://creator.douyin.com/creator-micro/content/upload',
      verified: false,
      titleMax: 30,
      titleMin: 1,
      descMax: 1000,
      coverRatio: '9:16',
      video: { maxMB: 4096, maxSec: 1800 },
      topicStyle: 'hash',
      topicMax: 5,
      titleAsText: false,
      /* 抖音封面弹窗里有「设置竖封面」「设置横封面」两个页签，默认停在竖封面。
       * portrait 填 ratio：抖音官方公众号明确写了「发视频时的封面设置，竖封面 3:4、横封面 4:3
       * 是标准比例」，页签文案也是一手证据，所以竖版按 3:4 预裁。
       * landscape 2026-11-17 补 ratio '4:3'：发布页「设置封面」区并排两张卡，卡上灰字直接写着
       *   「横封面4:3」「竖封面3:4」，点进去的弹层页签也叫「设置横封面」、右侧预览标题
       *   「横封面预览（4:3）」—— 一手 UI 证据齐了，不再靠二手描述。之前不填 ratio 的后果是
       *   16:9 母版原样塞进 4:3 槽，被平台左右各裁一刀（实测 1280×720 → 槽里只留中间 960×720）。
       * picks 保留旧的页签文案（弹层内切页签用），卡片点击由 cover-upload.uploadDouyinCover 按
       *   div[class*="coverControl"] 内文匹配，两套入口互不影响。 */
      coverSlots: {
        portrait: { ratio: '3:4', picks: ['设置竖封面', '竖封面'] },
        landscape: { ratio: '4:3', picks: ['设置横封面', '横封面'] },
      },
      /* 抖音上传（2026-11-16 两轮实测，写清楚免得再走回头路）：
       *   文件交付本身是成功的：/content/upload 页把文件塞进 input 后，约 50s 平台就把
       *   SPA 切到 /content/post/video 并把视频挂进表单（第二轮 job_8fd7ea22528e 里
       *   用户接管时看到的就是这个页面，视频、封面槽、正文都在）。
       *   但**判定**全错：切换表单会把输入框整颗换掉（读 files=0）、抖音的上传请求也不在
       *   UPLOAD_URL_RE 里（请求 0 个）、切换期间页面又没有任何进度文字 —— 三个判据全落空，
       *   31s 后就被判成「平台没有开始接收」，任务直接失败。
       *   抖音真正的完成信号是 URL：/content/upload（上传中）→ /content/post/video（表单已就绪）。
       *   所以这里配 formUrl，让"页面切到发布表单且表单里已有视频"成为接收/完成证据。
       *   inputStartTimeoutMs 给到 90s：50MB 视频从交付到切表单实测约 50s，31s 太短。 */
      upload: {
        inputWaitMs: 20000,
        inputStartTimeoutMs: 90000,
        // 上传期间页面还是 /content/upload，没有文案编辑器，提前填只会刷出失败步骤
        fillWhileUploading: false,
        formUrl: ['/content/post/video', '/content/post/image-text'],
        replaceHints: ['重新上传', '更换视频', '替换视频'],
      },
      selectors: {
        video: ['.semi-tabs-content.semi-tabs-content-top > .semi-tabs-pane-active input[type=file]', 'input[type=file][accept*=video]', 'input[type=file]'],
        cover: ['input[type=file][accept*=image]'],
        title: ['input[placeholder*="填写作品标题"]', 'input[placeholder*="标题"]', '.semi-input[placeholder*="标题"]'],
        desc: ['div[contenteditable="true"]', 'textarea[placeholder*="作品简介"]', 'textarea[placeholder*="简介"]'],
        submit: ['button:has-text("发布")', 'button:has-text("立即发布")'],
      },
      // 抖音图文：走「发布图文」独立入口，最多 35 张图（超出会被要求删减），单张 20MB 内，
      // 竖版 9:16 占满整屏（平台默认拿第一张做封面），正文上限与视频共用 1000 字
      imageText: {
        url: 'https://creator.douyin.com/creator-micro/content/post/image-text',
        verified: false,
        titleMax: 30,
        titleMin: 1,
        descMax: 1000,
        imageMax: 35,
        imageMaxMB: 20,
        ratio: '9:16',
        topicStyle: 'hash',
        topicMax: 5,
        titleAsText: false,
        selectors: {
          images: ['input[type=file][accept*=image]', 'input[type=file]'],
          title: ['input[placeholder*="填写作品标题"]', 'input[placeholder*="标题"]'],
          desc: ['div[contenteditable="true"]', 'textarea[placeholder*="作品简介"]'],
          submit: ['button:has-text("发布")', 'button:has-text("立即发布")'],
        },
      },
    },
  },
  {
    id: 'xiaohongshu',
    name: '小红书',
    role: '图文 / 视频',
    color: '#FF2442',
    accent: '#FF2442',
    loginUrl: 'https://creator.xiaohongshu.com/login',
    homeUrl: 'https://creator.xiaohongshu.com/creator/home',
    contentUrl: 'https://creator.xiaohongshu.com/publish/publish?source=official',
    // 创作服务平台不下发 web_session（那是主站的），登录后是这一组创作者凭据（2026-10-29 实测）
    sessionCookies: [
      'access-token-creator.xiaohongshu.com',
      'galaxy_creator_session_id',
      'customer-sso-sid',
      'x-user-id-creator.xiaohongshu.com',
    ],
    deviceCookies: ['a1', 'webId', 'websectiga', 'sec_poison_id', 'acw_tc', 'ets', 'webBuild', 'loadts', 'xsecappid', 'gid'],
    verify: { url: 'https://creator.xiaohongshu.com/api/galaxy/user/info' },
    metricLabels: { views: '阅读量', likes: '点赞', comments: '评论', shares: '分享', fans: '粉丝增量' },
    note: '登录凭据在 creator 子域：access-token-creator / galaxy_creator_session_id 等；a1/webId 仅代表设备环境',
    // 拟人输入：小红书是唯一启用 RPA 的平台（其余平台保持 insertText 原路径）
    // typeDelay 按中文真人打字速度定：[180,420] 均 300ms ≈ 200 字/分，加上标点停顿与思考停顿
    // 实际约 150~170 字/分。**别调回 45~130**：那是 690 字/分，接近打字员峰值，
    // 输入速率本身就是平台埋点指标（风控审计 2026-11-07:172），比 keydown=0 更隐蔽但不能自证。
    rpa: { enabled: true, typeDelay: [180, 420], thinkEvery: [8, 16], thinkPause: [280, 900], clickJitter: true },
    publish: {
      url: 'https://creator.xiaohongshu.com/publish/publish?source=official&from=menu',
      verified: false,
      titleMax: 20,
      titleMin: 1,
      descMax: 1000,
      coverRatio: '3:4',
      video: { maxMB: 2048, maxSec: 900 },
      topicStyle: 'hash',
      topicMax: 10,
      titleAsText: false,
      // 2026-11-04 实测：封面区标题「设置封面」只是区块标题，点它没有任何反应。
      // 真正的入口是**hover 左侧封面缩略图**后浮出的「编辑封面」按钮（hover 前尺寸为 0×0），
      // 点开后是「设置封面」弹窗，里面有 image/* 的隐藏上传框 + 「完成」。
      // 注意 hover 目标必须是缩略图 `.default`（3:4 那一张），
      // 定位到外层 `.cover`（632×151，横跨整行）会把鼠标停在右侧「智能推荐封面」网格上，
      // 入口永远不出现 —— 第一版选择器就踩了这个坑。
      coverHover: ['.publish-page-content-cover .cover .default', '.cover-plugin-preview .cover .default'],
      coverTriggers: ['编辑封面', '更换封面', '上传封面'],
      // 封面的展示位是 3:4 竖图，弹窗里也是按 3:4 框的 —— 竖版封面按 3:4 先裁好再传，
      // 平台那一侧就没有可裁的余量（不预裁的话 9:16 会被上下截掉一截）
      coverSlots: {
        portrait: { ratio: '3:4', picks: ['3:4'] },
      },
      selectors: {
        video: ['input.upload-input[type=file]', 'input[type=file][accept*=video]', 'input.upload-input[accept*=".mp4"]', 'input[type=file]'],
        cover: ['input[type=file][accept*=image]'],
        title: ['input[placeholder*="填写标题"]', 'input[placeholder*="标题"]', '.d-text input'],
        desc: ['div[contenteditable="true"]', 'textarea[placeholder*="正文"]', 'textarea[placeholder*="描述"]'],
        submit: ['button:has-text("发布")', 'button:has-text("发布笔记")'],
      },
      // 2026-11-16 验收实测（job_7cc3438426f2）：小红书传完视频后**没有**任何「上传成功」文案，
      // 页面上只剩「重新上传」按钮 + blob 视频预览（readyState=4）+「设置封面」区块。
      // 以前没配 upload，完成判据只能靠文案 → 一直 unknown，实测空等了 27 分钟还停在
      // 「等待视频上传完成」。判据与快手同类（预览就绪 + 出现重新上传 + 无上传中/失败文案）。
      upload: {
        mode: 'input',
        previewReady: true,
      },
      // 小红书图文：发布页用 target=image 切到「上传图文」页签，标题 20 字（超出被硬截），
      // 正文 1000 字，最多 18 张图、单张 32MB 内，封面按 3:4 竖图裁切
      imageText: {
        url: 'https://creator.xiaohongshu.com/publish/publish?source=official&from=menu&target=image',
        verified: false,
        titleMax: 20,
        titleMin: 1,
        descMax: 1000,
        imageMax: 18,
        imageMaxMB: 32,
        ratio: '3:4',
        topicStyle: 'hash',
        topicMax: 10,
        titleAsText: false,
        selectors: {
          images: ['input[type=file][accept*=image]', 'input[type=file]'],
          title: ['input[placeholder*="填写标题"]', 'input[placeholder*="标题"]', '.d-text input'],
          desc: ['div[contenteditable="true"]', 'textarea[placeholder*="正文"]'],
          submit: ['button:has-text("发布")', 'button:has-text("发布笔记")'],
        },
      },
    },
  },
  {
    id: 'channels',
    name: '微信视频号',
    role: '短视频 / 直播',
    color: '#07C160',
    accent: '#07C160',
    loginUrl: 'https://channels.weixin.qq.com/login.html',
    homeUrl: 'https://channels.weixin.qq.com/platform',
    contentUrl: 'https://channels.weixin.qq.com/platform/post/list',
    sessionCookies: ['sessionid', 'wxuin', 'bizuin'],
    /**
     * 登录态判定（2026-11-16 更新，务必看清楚再改）：
     *   视频号约 24h 掉一次线，掉线时 sessionid / wxuin **仍然留在 profile 里**，
     *   只是服务端 session 失效。所以「有 Cookie」不能当作「在线」。
     *   现在以登录界面为准（见下面的 loginUi）：打开 /platform 被弹回登录页 = 未登录，
     *   停在创作者后台骨架 = 已登录；界面探不出结论时才回落 post_list 接口
     *   （失效时 errCode 300330 / 300334）。
     *   登录巡检（lib/account-watch.js）以 authoritative 模式跑的是**同一条**判定链；
     *   这里**故意不设 required**：required 会让发布流程也强制接口复核，
     *   接口一超时发布就被判「未登录」直接失败（见 publish.js 的登录闸门）。
     */
    verify: {
      url: 'https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/post/post_list',
      method: 'POST',
      body: { currentTab: '', tocTab: '', pageSize: 1, lastBuffer: '', scene: 1 },
      /**
       * 2026-11-16 实测（acc_example）：profile 里 sessionid / wxuin 还在、服务端会话
       * 已失效时，这个接口照样 HTTP 200 返回 {"errCode":300334,"errMsg":"request failed"}。
       * 300334 不在 lib/authlike.js 的 AUTH_CODES 里（那里只登记了 300330），于是 verifyByApi
       * 一路走到末尾 `return { verdict: 'in' }`，登录巡检（authoritative）把「已掉线」判成
       * 「平台接口已确认登录状态」——假绿到发布时才炸，db 里该号一直是 loginState=logged_in。
       * 健康账号同一接口返回 {"errCode":0,"data":{...}}（HTTP 201），所以这里显式区分：
       *   300334 → 判定未登录（out）；errCode 0 → 在线（顺带取 profile）；
       *   其他 → null（保留 Cookie 结论并标 uncertain，网络/风控抖动不至于把账号判死）。
       */
      parse: (json) => {
        if (!json || typeof json !== 'object') return null;
        const code = Number(json.errCode);
        if (code === 300334) return { verdict: 'out', profile: null };
        if (code !== 0) return null;
        const d = json.data && typeof json.data === 'object' ? json.data : {};
        const name = d.userName || d.nickName || d.nickname || d.name;
        const uid = d.redId || d.userId || d.uid || d.secUid;
        return { verdict: 'in', profile: name || uid ? { name: name || '', id: uid ? String(uid) : '' } : null };
      },
    },
    deviceCookies: [],
    /**
     * 登录界面判定（2026-11-16 实测定型，acc_example 未登录 / acc_example 已登录）：
     *   Cookie 在这条平台上**根本分不出真假**：掉线账号和在线账号的 cookie 名单一模一样
     *   （都只剩 sessionid + wxuin）。所以再叠一层最直接的证据——打开创作者后台，
     *   看「登录界面变成了哪一套」：
     *     未登录：/platform 约 0.3s 内被弹回 /login.html，渲染 .login-content 二维码面板
     *             （.qrcode-tip 文案「登录视频号助手」）；
     *     已登录：停在 /platform，约 3s 后渲染出 #side-bar / .account-info（昵称在
     *             .account-info .name，正文里还有「视频号ID: sph...」）。
     *   坑一：已登录账号访问 loginUrl（/login.html）**照样显示二维码登录页**，
     *        所以 url 必须指 homeUrl（/platform），绝不能拿 loginUrl 当探针。
     *   坑二：登录页正文里也有「内容管理 / 数据中心 / 设置」这些营销文案，
     *        所以只能看 DOM 结构，不能用 entry.ready 的文案判后台。
     *   loginPath 用来兜住「URL 已被弹回登录页、DOM 还没渲染」的那一瞬间；
     *   timeoutMs 覆盖 3s 出骨架 + 首屏慢的机器。探测不出结论时 checkLogin 会回落到
     *   Cookie + post_list 接口那套逻辑，绝不会因为探测失败就把账号判成未登录。
     *   探针会在该账号的浏览器里常驻一张带 page.accountHubProbe 标记的标签页，
     *   任何按 context.pages() 挑「用户当前页面」的代码都必须跳过它
     *   （lib/browser.js 的 openAccount、lib/browser-takeover.js 的接管选页）。
     */
    loginUi: {
      url: 'https://channels.weixin.qq.com/platform',
      loginPath: '/login.html',
      timeoutMs: 10000,
    },
    metricLabels: { views: '播放量', likes: '点赞', comments: '评论', shares: '转发', fans: '关注增量' },
    note: '必须扫码登录，登录态与设备强绑定，更换指纹后通常需要重新扫码',
    /**
     * 发布页入口守卫（2026-11-04 实测，账号 acc_example）：
     *   冷启动直接 goto /platform/post/create → 约 2.5s 后被 vue-router 守卫打回 /platform，
     *   用户看到的就是「进不去创作者界面」；
     *   先在 /platform 等应用挂载完成，再点「发表视频」入口 → 稳定停在发布页。
     * 另外 /login.html 在已登录状态下**不会**自动跳转，所以从登录页进后台也要显式导航。
     */
    entryWarmup: true,
    entry: {
      // 应用挂载完成 = 侧栏这几个词同时出现（登录页的营销文案里也有「内容管理」，不能单用）
      ready: ['首页', '内容管理', '数据中心', '设置'],
      // 出现这些就说明还停在登录页/加载失败页，绝不能当成"已就绪"
      login: ['登录视频号助手', '加载失败，点击重试'],
      // 应用内入口文案，先精确匹配再模糊匹配
      menu: ['发表视频', '发表动态', '发表'],
      preferMenu: true,
    },
    publish: {
      url: 'https://channels.weixin.qq.com/platform/post/create',
      verified: false,
      // 视频号没有独立的"标题"输入框：feed 上显示的那段就是「描述」。
      // 所以 titleAsText 置 true、titleMax 置 0（= 无独立标题），
      // 标题原样并入描述，真正的长度上限是描述框的 1000 字。
      titleMax: 0,
      titleMin: 0,
      descMax: 1000,
      coverRatio: '9:16',
      video: { maxMB: 2048, maxSec: 1800 },
      topicStyle: 'hash',
      topicMax: 10,
      titleAsText: true,
      // 文案编辑区在上传期间即可使用，避免完成状态未被识别时留下空文案。
      // 2026-11-16 视频号 job_a664941f27ab 的「上传期间正文写不进去」根因不是时机，
      // 而是落笔方式（键盘事件写进了话题按钮），已改成元素级 execCommand（见 publish.js
      // fillChannelsDescription）。上传完成后的正文步骤仍会独立回读，被平台冲掉就重填。
      upload: {
        inputWaitMs: 20000,
        fillWhileUploading: true,
        // 当前页面完成后会加载用于封面截帧的远端视频，播放器位于隐藏的裁剪弹层内。
        readyProbe: {
          selectors: ['.capture-video-container video.video-element'],
          remoteVideo: true,
        },
      },
      descInput: 'channels',
      /* 视频号封面位有两种页面形态（2026-11-17 真机核对 acc_example / 小姨帮选车）：
       *  ① 竖版视频：封面区只有**一个**入口「个人主页和分享卡片(3:4)」，
       *     点缩略图弹「编辑封面」弹窗（左预览 + 关键帧 + 上传封面瓦片 + 取消/确认），弹窗里没有页签。
       *  ② 横版视频：封面区变成**两张独立卡片**——
       *     「个人主页卡片 3:4」(.vertical-cover-wrap) 与「分享卡片 4:3」(.horizon-cover-wrap)，
       *     各自点开「编辑个人主页卡片 / 编辑分享卡片」弹窗，传图后点「确认」出现「封面已更新」。
       * 两张卡片都在 wujie 微前端的 **shadow DOM** 里：Playwright locator 能穿进去，
       *  但 page.evaluate 的 querySelector 看不到 —— 早期探针因此把卡片判成"不存在"。
       * 另外卡片上有透明浮层，普通 click 会被拦截（报 intercepted by .cover-set-wrap），
       *  必须 click({ force: true }) 才能落到卡片本身。这两条是本轮踩坑的关键。
       * 所以这里声明两个槽（3:4 / 4:3），实际落盘走 cover-upload.js 的 uploadChannelsCover。 */
      coverSlots: {
        portrait: { ratio: '3:4', picks: ['个人主页卡片', '个人主页和分享卡片(3:4)', '个人主页和分享卡片'] },
        landscape: { ratio: '4:3', picks: ['分享卡片', '编辑分享卡片'] },
      },
      selectors: {
        video: ['.wujie_iframe .upload input[type=file]', '.upload input[type=file]', 'input[type=file][accept*=video]', 'input[type=file]'],
        cover: ['input[type=file][accept*=image]'],
        // 空数组：明确告诉引擎"本平台没有标题框，不要去找"
        title: [],
        // 描述编辑器是富文本（div.input-editor / contenteditable），不是 input
        desc: [
          'div.input-editor[contenteditable="true"]',
          '.input-editor',
          'div[contenteditable="true"]',
          '[contenteditable="true"]',
          'textarea[placeholder*="描述"]',
          'textarea[placeholder*="简介"]',
          'textarea',
        ],
        submit: ['button:has-text("发表")', 'button:has-text("发布")'],
      },
    },
  },
  {
    id: 'kuaishou',
    name: '快手',
    role: '短视频 / 直播',
    color: '#FF5000',
    accent: '#FF5000',
    loginUrl: 'https://passport.kuaishou.com/pc/account/login',
    homeUrl: 'https://cp.kuaishou.com/profile',
    contentUrl: 'https://cp.kuaishou.com/article/manage/video',
    sessionCookies: ['kuaishou.web.cp.api_st', 'kuaishou.web.cp.api_ph'],
    // 2026-11-04 实测：`photo/list` 与 `current/user` 这些接口对「非站点自身发起的请求」
    // 一律返回 result 500002 / 10001（"请稍后重试" / "网络不畅"），与登录态无关 ——
    // 页面自己 XHR 同一地址是 200。若把它当作未登录证据，已登录账号会被判成未登录，
    // 分发任务直接以「未登录」中止（本次 bug 的根因）。
    // 所以这里**不加 required**：登录态以会话 Cookie 为准，接口只作兜底参考。
    verify: {
      url: 'https://cp.kuaishou.com/rest/cp/works/v2/video/pc/photo/list?page=1&pageSize=1',
      strict: true, successField: 'result', successValue: 1,
      validate: require('./kuaishou').validResponse,
    },
    deviceCookies: ['_did', 'kwfv1', 'kwssectoken'],
    metricLabels: { views: '播放量', likes: '点赞', comments: '评论', shares: '分享', fans: '粉丝增量' },
    note: '创作者平台 Cookie 名带命名空间，注意区分普通站与 cp 站；发布页要先落到后台首页再进',
    // 2026-11-04 实测：**冷启动直连** /article/publish/video 有概率直接渲染
    // 「应用加载失败，请刷新重试」（file 框 0 个，页面只有侧栏），
    // reload 一次或先落后台首页再进发布页就正常。所以这里声明首页预热。
    entryWarmup: true,
    entry: {
      ready: ['发布作品'],
      login: ['扫码登录'],
    },
    // 上次异常中断会留下「还有上次未发布的视频，是否继续编辑？」弹窗，
    // 挡住上传区。选「继续编辑」进入编辑器（不会删草稿），随后用本次视频覆盖。
    publish: {
      url: 'https://cp.kuaishou.com/article/publish/video',
      verified: false,
      // 2026-11-04 实测：快手发布页**没有标题输入框**，只有「作品描述」（contenteditable），
      // 标题要并进描述首行。旧配置 titleAsText=false + title 选择器永远命中不到，
      // 于是填完永远停在「标题未填入」，fill 模式报"未填完整"、submit 模式拒绝发布。
      titleMax: 0,
      titleMin: 0,
      descMax: 500,
      coverRatio: '9:16',
      video: { maxMB: 4096, maxSec: 1800 },
      topicStyle: 'hash',
      topicMax: 5,
      titleAsText: true,
      // 未发布草稿弹窗：出现这段文案就点「放弃」开一个新的发布任务。
      // 为什么不点「继续编辑」：实测继续编辑会把草稿里的标题/正文/合集等原样带出来，
      // 本次内容 insertText 进去会和旧文案混在一起（截图里一条描述出现两版内容），
      // 而且草稿里的封面/声明等设置也会串到新作品上。草稿基本都来自上次中断的自动化任务，
      // 放弃它才是"我要发的是这条新内容"的正确语义（步骤里会明确写出来）。
      draftDialog: { text: '还有上次未发布的视频', discard: '放弃', resume: '继续编辑' },
      // 2026-11-05 实测：上传完成后页面**没有任何"上传成功"文案**，只剩「预览封面 / 重新上传」，
      // 预览用的 video 是 blob: 本地地址 → 通用检测（只认 http 视频 + 进度文案）永远返回 unknown，
      // 任务卡在「等待视频上传完成」，后面的封面/文案根本没机会填。
      upload: { mode: 'input', previewReady: true },
      // 2026-11-05 实测：封面**没有文字入口**（点「封面设置」这个标题没反应）。
      // 正确路径：点封面缩略图 → 弹出 ant-modal「封面截取」→ 点「上传封面」页签 →
      // 出现「拖拽图片到此或点击上传」→ 塞图 → 点「确认」。
      // coverScope 只接受弹窗/封面区里的图片框：描述区下方那个 image/* 输入框不是封面，
      // 旧逻辑把它当封面塞图，页面毫无变化（用户看到的就是"封面没上传"）。
      coverOpen: ['[class*="default-cover"]'],
      coverScope: ['[class*="ant-modal"]', '[class*="modal" i]', '[class*="cover-editor"]'],
      coverTriggers: ['上传封面', '上传图片'],
      selectors: {
        video: ['#joyride-wrapper input[type=file]', 'input[type=file][accept*=video]', 'input[type=file]'],
        cover: ['input[type=file][accept*=image]'],
        // 明确声明"没有标题框"，避免适配层再去拼独立标题
        title: [],
        desc: [
          'div._description_17g9x_24[contenteditable="true"]',
          'div[contenteditable="true"]',
          'textarea[placeholder*="作品描述"]',
          'textarea',
        ],
        // 发布按钮是 <div class="_button_3a3lq_1 _button-primary_3a3lq_60">发布</div>，
        // 不是 <button>，旧的 button:has-text("发布") 永远选不中。
        submit: [
          '._edit-section-btns_ql0z6_118 :text-is("发布")',
          'div._button-primary_3a3lq_60:text-is("发布")',
          ':text-is("发布")',
        ],
      },
    },
  },
  {
    id: 'bilibili',
    name: 'B 站',
    role: '中长视频',
    color: '#00AEEC',
    accent: '#00AEEC',
    loginUrl: 'https://passport.bilibili.com/login',
    homeUrl: 'https://member.bilibili.com/platform/home',
    contentUrl: 'https://member.bilibili.com/platform/upload-manager/article',
    sessionCookies: ['SESSDATA', 'bili_jct', 'DedeUserID'],
    verify: { url: 'https://member.bilibili.com/x/web/archives?status=is_pubing,pubed,not_pubed&pn=1&ps=1' },
    deviceCookies: ['buvid3', 'buvid4', 'bili_ticket'],
    metricLabels: { views: '播放量', likes: '点赞', comments: '评论', shares: '分享', fans: '粉丝增量' },
    note: '开放接口最友好，稿件列表可直接读到结构化播放/互动数据',
    publish: {
      url: 'https://member.bilibili.com/platform/upload/video/frame',
      verified: false,
      titleMax: 80,
      titleMin: 1,
      descMax: 2000,
      coverRatio: '16:9',
      video: { maxMB: 8192, maxSec: 36000 },
      topicStyle: 'hash',
      topicMax: 10,
      titleAsText: false,
      // 2026-11-04 实测：投稿页 landing 上有 3 个 file 框 ——
      //   #0 隐藏、ctx「点击上传或将视频拖拽到此区域」（真入口，塞文件才会开始上传）
      //   #1 可见、name=buploader（分P/合集用的装饰框，塞文件毫无反应）
      //   #2 accept=.txt（字幕导入）
      // 旧逻辑"优先可见"正好选中 #1，于是"文件提交成功但视频没开始传"。
      // 视频框一律先按 accept 含视频扩展名筛，再按上下文打分（见 lib/publish.js pickVideoCandidates）。
      coverTriggers: ['添加封面', '更换封面', '上传封面', '编辑封面', '封面设置'],
      /* 2026-11-08 实测：投稿页上**没有** image 类型的 file 框，
       * 真正能用的图片框只在「封面制作」弹窗里（div.cover-editor.bcc-dialog__wrap）。
       * 封面区是 div.cover-slot / .cover-img 用 background-image 渲染的缩略图，
       * 入口文案要 hover 才出现 —— 所以必须靠"点缩略图开弹窗"这条路。
       * 不配 coverOpen/coverScope 时老逻辑会走"页面上随便找个 file 框直接塞"，
       * 结果塞进 accept=".txt" 的字幕框，封面永远传不进去还报成功。 */
      coverOpen: ['.cover-content .cover-slot', '.cover-slot', '.cover-content .cover-img'],
      coverScope: ['.cover-editor', '[class*="bcc-dialog"]'],
      /* 弹窗里是双比例（首页推荐 4:3 + 个人空间 16:9），「双比例同步改动」默认关闭：
       * 只塞一张图时 16:9 位仍是平台默认蓝底，等于封面没配全。 */
      coverSyncBoth: true,
      /* 大文件动辄上传十几分钟，页面中途被关/崩就前功尽弃（2026-11-08 20:16 现场：
       * 179.9MB 传了 8.7 分钟后中断，标题/简介/封面一步都没执行）。
       * 表单渲染完就先落文案，断在中途时用户至少能用保留页面接着投。 */
      fillWhileUploading: true,
      selectors: {
        video: [
          '.bcc-upload-wrapper input[type=file]',
          'input[type=file][accept*=".mp4"]',
          'input[type=file][accept*=video]',
          'input[type=file]:not([accept*=".txt"]):not([accept*=".zip"])',
        ],
        cover: ['input[type=file][accept*=image]'],
        title: ['input[placeholder*="稿件标题"]', 'input[placeholder*="标题"]', '.video-title-input input'],
        // 简介是 Quill 编辑器：只有 div.ql-editor 才是真编辑区。
        // 旧的首选 'div[contenteditable="true"]' 太泛 —— 同一页面上还有别的可编辑节点，
        // 命中错的那个就是"正文看起来填了、平台上却是空的"。
        desc: ['div.ql-editor[contenteditable="true"]', 'div[contenteditable="true"]', 'textarea[placeholder*="简介"]', 'textarea[placeholder*="视频简介"]'],
        submit: ['button:has-text("立即投稿")', 'button:has-text("发布")'],
      },
    },
  },
  {
    id: 'weibo',
    name: '微博',
    role: '图文 / 视频 / 热点',
    color: '#E6162D',
    accent: '#E6162D',
    loginUrl: 'https://weibo.com/login.php',
    homeUrl: 'https://weibo.com',
    contentUrl: 'https://weibo.com/upload/channel',
    sessionCookies: ['SUB', 'SUBP'],
    deviceCookies: ['SRT', 'WBPSESS'],
    verify: { url: 'https://weibo.com/ajax/profile/info' },
    metricLabels: { views: '播放量', likes: '点赞', comments: '评论', shares: '转发', fans: '粉丝增量' },
    note: '视频走 upload/channel，必须拖拽上传（文件框直接塞文件页面不会进入编辑表单）',
    publish: {
      url: 'https://weibo.com/upload/channel',
      verified: false,
      // 2026-11-04 实测：上传成功后是完整的视频编辑表单 ——
      //   标题（≤30）/ 内容声明（必选下拉）/ 分类（频道）/ 封面 / 微博正文。
      // 所以这里**不再是** titleAsText，标题有独立输入框。
      titleMax: 30,
      titleMin: 1,
      descMax: 2000,
      coverRatio: '16:9',
      video: { maxMB: 2048, maxSec: 1800 },
      topicStyle: 'hash-tight',
      topicMax: 3,
      titleAsText: false,
      // 上传方式是本平台的关键差异：
      //   /upload/channel 上的 input[type=file] 只负责"把字节传到 fileplatform"，
      //   页面不会因此挂出编辑表单（setInputFiles 后 4 分钟页面毫无变化，实测）。
      //   发布表单依赖上传区的 drop 处理器创建任务，因此使用带 File 对象的
      //   DOM 拖拽通道，再核验标题/正文/发布表单是否展开。
      upload: {
        mode: 'drop',
        target: [
          '[id^="area_video_button_upload"]',
          '#area_video_button_upload',
          'input[type=file]',
        ],
      },
      coverTriggers: ['上传封面', '裁剪封面'],
      // 微博的封面裁剪不是弹窗，是**整页子视图**（左上角标题「编辑封面」+ 裁剪大图 + 底部「完成」），
      // 现有 dialog 型的「确定」扫描找不到它 → 不点「完成」会一直挡着标题/正文/发布。
      // 注意 enter 只能用「编辑封面」：编辑页本身也有「裁剪封面」文字链，用它判会永远"还在裁剪"。
      coverCrop: {
        enter: ['编辑封面'],
        confirm: ['完成'],
      },
      selectors: {
        video: ['input[type=file][accept*=video]', 'input[type=file]'],
        cover: ['input[type=file][accept*=image]'],
        title: ['input[placeholder*="填写标题"]', 'input[placeholder*="标题"]'],
        desc: [
          'textarea[placeholder*="想分享给大家"]',
          'textarea[placeholder*="新鲜事"]',
          'textarea',
          'div[contenteditable="true"]',
        ],
        submit: ['button:text-is("发布")', 'button:has-text("发布")'],
      },
      // 必选项（缺一项点「发布」会被拦）：
      //   类型* 原创 / 二创（单选，默认不选）
      //   内容声明*（自定义下拉 + 确定按钮，默认「请进行内容声明（必填）」）
      required: {
        typeLabel: '原创',
        typeOptions: ['原创', '二创'],
        declaration: {
          trigger: '.wbpro-select',
          confirm: '确定',
          options: {
            无需声明: '我的内容无需声明',
            内容为转载: '内容为转载',
            含有AI生成内容: '含AI生成内容',
            含有虚构演绎内容: '含虚构演绎内容',
            内容为个人观点: '个人观点，仅供参考',
            含有营销信息: '内容含营销信息',
          },
        },
      },
      // 微博图文：仍是「发微博」编辑器（upload/channel 的图片页签），没有独立标题框，
      // 标题并入正文首行；正文 2000 字、最多 18 图、单张 20MB，话题沿用 #话题# 紧贴写法，建议 ≤3 个
      imageText: {
        url: 'https://weibo.com/upload/channel',
        verified: false,
        titleMax: 0,
        titleMin: 0,
        descMax: 2000,
        imageMax: 18,
        imageMaxMB: 20,
        ratio: '16:9',
        topicStyle: 'hash-tight',
        topicMax: 3,
        titleAsText: true,
        selectors: {
          images: ['input[type=file][accept*=image]', 'input[type=file]'],
          // 微博无独立标题位，留空让适配层把标题并进正文
          title: [],
          desc: ['div[contenteditable="true"]', 'textarea[placeholder*="分享"]', 'textarea[placeholder*="新鲜事"]'],
          submit: ['button:has-text("发送")', 'button:has-text("发布")'],
        },
      },
    },
  },
  {
    id: 'zhihu',
    name: '知乎',
    role: '中长视频 / 知识',
    color: '#0084FF',
    accent: '#0084FF',
    loginUrl: 'https://www.zhihu.com/signin',
    homeUrl: 'https://www.zhihu.com/creator',
    contentUrl: 'https://www.zhihu.com/creator/manage/creation/all',
    sessionCookies: ['z_c0'],
    deviceCookies: ['d_c0', '_xsrf'],
    verify: { url: 'https://www.zhihu.com/api/v4/me' },
    metricLabels: { views: '播放量', likes: '赞同', comments: '评论', shares: '分享', fans: '粉丝增量' },
    note: '视频走创作中心上传，标题取前 50 字，正文偏知识长文，话题建议控制在 5 个内',
    publish: {
      // 2026-11-04 实测：旧的 /creator/video/upload 已 404（页面标题「404 - 知乎」），
      // 现行入口是 /upload-video（/creator/video-upload 会 302 到这里）。
      url: 'https://www.zhihu.com/upload-video',
      verified: false,
      titleMax: 50,
      titleMin: 1,
      descMax: 2000,
      // 封面框跟视频画幅走（竖版视频用 9:16 竖封面），见 media-spec-core SPECS.zhihu.cover.frameFollowsVideo；
      // 这里的 coverRatio 只是横版视频的默认建议比例，与 SPECS.cover.primary 保持一致。
      coverRatio: '16:9',
      video: { maxMB: 4096, maxSec: 3600 },
      topicStyle: 'hash',
      topicMax: 5,
      titleAsText: false,
      // 2026-11-04 实测（/upload-video 传完视频后同页渲染表单）：
      //   标题是 textarea[placeholder="标题"]（不是 input，也没有任何"填写标题"字样）；
      //   封面入口是「选择视频封面」→ 弹窗默认停在「选择封面」页签，
      //   必须先切「本地上传」才会出现图片框，最后点「确认选择」。
      coverTriggers: ['选择视频封面', '上传封面', '更换封面'],
      selectors: {
        video: ['.VideoUploadButton-fileInput[type=file]', 'input[type=file][accept*=".mp4"]', 'input[type=file][accept*=video]', 'input[type=file]'],
        cover: ['input[type=file][accept*=image]'],
        title: [
          'textarea[placeholder*="标题"]',
          'input[placeholder*="标题"]',
          'input[placeholder*="填写标题"]',
          '.WriteIndex-titleInput input',
        ],
        desc: ['div[contenteditable="true"]', 'textarea[placeholder*="简介"]', 'textarea[placeholder*="描述"]'],
        submit: ['button:text-is("发布视频")', 'button:text-is("发布")'],
      },
    },
  },
  {
    id: 'toutiao',
    name: '今日头条',
    role: '短视频 / 图文',
    color: '#F04142',
    accent: '#F04142',
    loginUrl: 'https://mp.toutiao.com/auth/page/login',
    homeUrl: 'https://mp.toutiao.com/profile_v4/index',
    contentUrl: 'https://mp.toutiao.com/profile_v4/manage/content/video',
    sessionCookies: ['sessionid', 'sid_tt', 'sid_guard'],
    deviceCookies: ['ttwid', 'tt_webid'],
    verify: { url: 'https://mp.toutiao.com/mp/agw/creator_center/user_info?app_id=1231' },
    metricLabels: { views: '播放量', likes: '点赞', comments: '评论', shares: '分享', fans: '粉丝增量' },
    note: '头条号与西瓜视频共用后台，标题至少 5 字，简介超 400 字会被截断',
    publish: {
      url: 'https://mp.toutiao.com/profile_v4/xigua/upload-video',
      verified: false,
      titleMax: 30,
      titleMin: 5,
      descMax: 400,
      // 这里的 coverRatio 只是横版视频的默认建议比例，与 SPECS.cover.primary 保持一致。
      // 头条的封面框跟着视频画幅走（2026-11-14 实测：1080×1920 竖版视频的「封面编辑」裁剪框
      // 184×327px = 9:16，上传 9:16 图完整铺满），竖版视频由 SPECS.cover.frameFollowsVideo
      // 取 9:16 槽并上传竖版封面；固定按 16:9 取图会把横图塞进竖框、被平台重排成自动图文卡。
      coverRatio: '16:9',
      video: { maxMB: 4096, maxSec: 1800 },
      topicStyle: 'hash',
      topicMax: 0,
      titleAsText: false,
      // 2026-11-04 实测（西瓜/头条视频发布页）：
      //   标题框没有"标题"字样，占位符是「请输入 0～30 个字符」（class xigua-input byte-input），
      //   所以旧的 input[placeholder*="标题"] 一辈子命中不了 → 标题永远填不进去；
      //   封面点「上传封面」后弹窗默认在「封面截取」页签，必须切「本地上传」才有图片框，再点「下一步」；
      //   该页**没有简介输入框**（只有标题 + 封面 + 作品声明），必须显式声明 noDesc，
      //   否则 submit 模式会以"正文未填入"为由拦下发布。
      noDesc: true,
      coverTriggers: ['上传封面', '更换封面'],
      selectors: {
        video: ['.byte-upload.xigua-upload-video-trigger.upload-video-trigger-card.no-tip input[type=file]', 'input[type=file][accept*=".mp4"]', 'input[type=file][accept*=video]', 'input[type=file]'],
        cover: ['input[type=file][accept*=image]'],
        title: [
          'input.xigua-input[placeholder*="个字符"]',
          'input[placeholder*="个字符"]',
          'input[placeholder*="请输入标题"]',
          'input[placeholder*="标题"]',
        ],
        // 视频发布页无简介框；留空数组明确告诉引擎"不要去找"
        desc: [],
        submit: ['button:has-text("发布")', 'button:has-text("立即发布")'],
      },
      // 今日头条图文：后台与视频不同，走「图文/文章」编辑器（**该地址未实测**，
      // 按头条号后台栏目推断，首次请用 preview 校准）；标题 30 字、摘要 400 字、
      // 最多 20 图、单张 10MB（jpg/png），横版 16:9 更适合信息流展示
      imageText: {
        url: 'https://mp.toutiao.com/profile_v4/manage/content/article',
        verified: false,
        titleMax: 30,
        titleMin: 5,
        descMax: 400,
        imageMax: 20,
        imageMaxMB: 10,
        ratio: '16:9',
        topicStyle: 'hash',
        topicMax: 5,
        titleAsText: false,
        selectors: {
          images: ['input[type=file][accept*=image]', 'input[type=file]'],
          title: ['textarea[placeholder*="请输入标题"]', 'input[placeholder*="请输入标题"]', 'input[placeholder*="标题"]'],
          desc: ['div[contenteditable="true"]', 'div.ProseMirror', 'textarea[placeholder*="摘要"]'],
          submit: ['button:has-text("发布")', 'button:has-text("预览并发布")'],
        },
      },
    },
  },
  {
    id: 'baijiahao',
    name: '百家号',
    role: '图文 / 视频 / 搜索流量',
    color: '#2932E1',
    accent: '#2932E1',
    loginUrl: 'https://baijiahao.baidu.com/builder/theme/bjh/login',
    homeUrl: 'https://baijiahao.baidu.com/builder/rc/home',
    contentUrl: 'https://baijiahao.baidu.com/builder/rc/content',
    sessionCookies: ['BDUSS', 'STOKEN'],
    deviceCookies: ['BAIDUID', 'BDUSS_BFESS'],
    verify: { url: 'https://baijiahao.baidu.com/builder/app/appinfo', strict: true,
      parse: require('./baijiahao').parseVerification },
    metricLabels: { views: '播放量', likes: '点赞', comments: '评论', shares: '分享', fans: '粉丝增量' },
    note: '审核最严，标题需 8 字以上、正文过 200 字，避免绝对化与营销用词',
    // 作品描述是 Lexical 富文本：一次性 fill/innerHTML 赋值会被框架重渲染冲掉（实测），
    // 走拟人逐字输入（humanType 自带回读与三级降级）。50 字上限，节奏可以快一点。
    rpa: { enabled: true, typeDelay: [60, 150], thinkEvery: [10, 20], thinkPause: [120, 320], clickJitter: true },
    publish: {
      url: 'https://baijiahao.baidu.com/builder/rc/edit?type=videoV2',
      verified: false,
      titleMax: 30,
      titleMin: 8,
      // 视频页的「作品描述」实际上限 50 字（实测计数器 4/50，2026-11-09）。
      // 原来是 200（照图文页抄的），adapt 不会截断，超长内容会被平台静默截掉。
      descMax: 50,
      coverRatio: '16:9',
      video: { maxMB: 4096, maxSec: 1800 },
      topicStyle: 'hash',
      topicMax: 3,
      titleAsText: false,
      // 视频上传：平台自己的进度节点只写百分比（"0%"→"19%"…），既没有「上传中」也没有
      // 「上传完成」文案；网络请求走 materialui/video/*（见 lib/publish.js 的 UPLOAD_URL_RE）。
      // 把进度节点声明给 readUploadSnapshot，<100% 判上传中、100% 判完成。
      // 实测时序（2026-11-09，t1）：452ms 0% → 1.7s 6% → 2.1s 52% → 2.5s 96% → 2.9s 100% → 3.7s 节点消失。
      // 100% 短暂出现，使用 400ms 采样并保留已观察到的 100%，继续复核当前状态。
      upload: {
        statusSelectors: { progress: ['[class*="tabCoverPrecent"]'] },
        // 采样节奏：进度节点闪得很快，必须比默认 1.5s 更密
        stepMs: 400,
        // 仅锁存实际达到的 100%，失败、上传中和转码中状态仍优先。
        latchProgress: true,
        // 上传区从「点击上传或将文件拖动入此区域」变成「更换」= 平台已接收文件
        replaceHints: ['更换'],
        // 上限 15 分钟：该平台没有"上传完成"文案，超时后由 need_confirm 交人工核对，
        // 绝不空等 30 分钟
        timeoutMs: 15 * 60 * 1000,
      },
      selectors: {
        // accept 是一长串扩展名（".mp4, .mov, …"），里面没有 "video" 字样，
        // 原来的 accept*=video 永远不命中，只能靠 input[type=file] 兜底抓错框。
        // 上传按钮的包装器 data-testid=video-upload-btn 是实测最稳的定位。
        video: [
          'div[data-testid="video-upload-btn"] input[type=file]',
          'input[type=file][accept*=".mp4"]',
          'input[type=file][accept*=mp4]',
          'input[type=file][accept*=video]',
          'input[type=file]',
        ],
        // 封面是横竖两个**行内** file input（display:none，名字都是 media），
        // 直接 setInputFiles 就生效；点缩略图弹出的是 popover（里面没有 file input），
        // 走"点开弹窗→传图→点确定"那条路对百家号是错的。
        cover: [
          '.form-item-line-content-cover input[name="media"][type=file]',
          'input[name="media"][type=file][accept*=image]',
          'input[type=file][accept*=image]',
        ],
        // 视频发布页**没有标题输入框**（实测全页只有 1 个 contenteditable = 作品描述；
        // 「封面/标题」只是右侧手机预览的 tab 文案）。留空 = 跳过标题填写，不误抓正文框。
        title: [],
        // 作品描述是 Lexical 富文本（contenteditable="true" + data-lexical-editor="true"），
        // 类名带构建 hash 不可用；定位用容器/属性。直接 innerHTML 赋值会被框架重渲染冲掉，
        // fillEditorField 的 humanType（点击+键盘输入）路径才能写进去。
        desc: [
          '.form-item-line-content-24 div[contenteditable="true"]',
          'div[contenteditable="true"][data-lexical-editor="true"]',
          'div[contenteditable="true"]',
        ],
        submit: ['button:has-text("发布")', 'button:has-text("确认发布")'],
      },
      // 封面槽位：左横版 16:9（221×130）、右竖版 3:4（93×130，t1 实测；不是 9:16）。
      // 两个槽是**同时存在的行内 file input**（display:none），传哪个 input 决定写哪个槽：
      // 点缩略图弹出的是 cheetah-popover（里面没有 file input），走"点开弹窗再传"是错路径。
      // inputSelectors 是给 lib/cover-upload.js 的直接入口（impl-cover 支持后生效）；
      // 未支持前只按 ratio 预裁，槽位选择回退到"扫描到的最优 input"（= 第 0 个横版）。
      coverSlots: {
        landscape: {
          ratio: '16:9',
          // coverSlotOf() 只有在 selectors/picks 存在时才返回配置；只写 ratio 会被当成"没配槽位"。
          selectors: ['.form-item-line-content-cover input[name="media"][type=file]'],
          // 槽0 = 横版 16:9（221×130）；用第 0 个 input 直接 setInputFiles。
          pickIndex: 0,
          picks: ['横版'],
        },
        portrait: {
          ratio: '3:4',
          selectors: ['.form-item-line-content-cover input[name="media"][type=file]'],
          // 槽1 = 竖版 3:4（93×130，t1 实测；不是 9:16）
          pickIndex: 1,
          picks: ['竖版'],
        },
      },
      // 封面弹窗：百家号传完立刻弹整页裁剪弹窗（1440×860），必须点可见的「确定」
      coverConfirm: ['确定'],
      // 封面缩略图（t1 实测选择器）；传完 src 会换成新图
      coverPreview: ['.form-item-line-content-cover div[data-testid="cover-preview"] img', '.form-item-line-content-cover img'],
      // 裁剪弹窗特征（DIALOG_SEL 对整页 modal 的第二遍 allowBig 也靠它）
      coverOverlayHint: ['cheetah-modal-wrap'],
      // 百家号图文：图文编辑器（type=imageText），审核最严——
      // 标题 30 字且不少于 8 字、正文建议 200 字以上，最多 20 图、单张 10MB，横版 16:9 优先
      imageText: {
        url: 'https://baijiahao.baidu.com/builder/rc/edit?type=imageText',
        verified: false,
        titleMax: 30,
        titleMin: 8,
        descMax: 200,
        imageMax: 20,
        imageMaxMB: 10,
        ratio: '16:9',
        topicStyle: 'hash',
        topicMax: 3,
        titleAsText: false,
        selectors: {
          images: ['input[type=file][accept*=image]', 'input[type=file]'],
          title: ['textarea[placeholder*="请输入标题"]', 'input[placeholder*="请输入标题"]'],
          desc: ['div[contenteditable="true"]', 'div.ql-editor', 'textarea[placeholder*="正文"]'],
          submit: ['button:has-text("发布")', 'button:has-text("确认发布")'],
        },
      },
    },
  },
];

/**
 * 车类与资讯类平台（2026-11-02 新增）
 * 这三个平台的 Cookie 名单与发布选择器**都没有用真实账号实测过**，
 * 登录态判定依赖 verify 接口兜底（checkLogin 在 Cookie 不命中时会调 verifyByApi 复核），
 * 首次接入请先跑 scripts/diag.js 拿到真实 Cookie 名再回填。
 */
const EXTRA_PLATFORMS = [
  {
    id: 'sohu', name: '搜狐号', role: '搜狐 / 文章、视频与图集',
    color: '#F4BA00', accent: '#F4BA00',
    loginUrl: 'https://mp.sohu.com/mpfe/v4/login',
    homeUrl: 'https://mp.sohu.com/mpfe/v4/contentManagement/first/page',
    contentUrl: 'https://mp.sohu.com/mpfe/v4/contentManagement/news/articlelist',
    // SPA 冷启动直接打开发布页会被路由守卫重定向回首页（实测 2026-11-04），
    // 必须先落到首页等应用挂载完成再跳转，详见 lib/publish-entry.js
    entryWarmup: true,
    // mpCreatorId only selects a creator; it is not an authentication credential.
    sessionCookies: [], deviceCookies: [],
    verify: { url: 'https://mp.sohu.com/mpbp/bp/account/listV2', successField: 'code', successValue: 2000000, loginFlag: 'data.total', loginFlagType: 'positive-number' },
    metricLabels: { views: '阅读 / 播放量', likes: '点赞', comments: '评论', shares: '分享', fans: '粉丝增量' },
    note: '搜狐号官方创作者后台，支持独立账号环境和同名分组。登录后如有多个搜狐号，需在官方后台选择对应账号。采集和自动填充待真实登录实测；正文、简介及视频时长为本地预检默认值，以平台页面为准。图集至少 3 张且需填写图片描述。',
    publish: {
      url: 'https://mp.sohu.com/mpfe/v4/contentManagement/news/addvideo', verified: false,
      titleMax: 72, titleMin: 5, descMax: 2000, coverRatio: '16:9',
      video: { maxMB: 4096, maxSec: 3600 }, topicStyle: 'hash', topicMax: 5, titleAsText: false,
      // 三个发布页底部都有「创作声明 → *必选声明」，默认不选，必须勾一个才能发布。
      // 注意：这里不能再写 option 默认值 —— 勾哪个由内容的 declaration 决定，
      // 工具替用户默认「无需声明」等于虚假声明（见 lib/declaration.js 顶部说明）。
      declaration: { container: '#info-source-signature', label: '必选声明' },
      // 选择器已按真实页面校准（2026-11-04）：标题框 placeholder 为「请输入标题（5-72字）」，
      // 不能用 input[placeholder*="标题"]——首页列表的筛选框「标题最多输入5个字」会误命中，
      // 造成「表单已就绪」的假阳性。发布按钮是 li.publish-report-btn 而不是 <button>。
      selectors: {
        // 2026-11-16 实测（acc_example，首页预热后的真上传页）：
        // 旧候选 `.video-main-container input[type=file][accept*=".mp4"]` 恒为 0 ——
        // 页面 accept 写的是 "video/mp4"（MIME），不是扩展名 ".mp4"，按 MIME 才匹配得到。
        // 热态实测可用：`.container-section.video-first input[type=file][name="video"]` = 1、
        // `input.chunkUploader-input[type=file]` = 1、整页 input[type=file] = 3。
        video: ['.container-section.video-first input[type=file][name="video"]', 'input.chunkUploader-input[type=file]', 'input[type=file][accept*="video/mp4"]', 'input[type=file][accept*=video]', 'input[type=file]'],
        cover: ['input[type=file][accept*=image]'],
        title: ['input[placeholder*="请输入标题"]', 'textarea[placeholder*="请输入标题"]'],
        desc: ['textarea[placeholder*="简介"]', 'textarea[placeholder*="摘要"]', 'textarea[placeholder*="描述"]', 'div.ql-editor', 'div[contenteditable="true"]'],
        submit: ['li.publish-report-btn.positive-button', 'li.publish-report-btn.active', '.button-list li.publish-report-btn', 'button:has-text("发布")'],
      },
      imageText: {
        url: 'https://mp.sohu.com/mpfe/v4/contentManagement/news/addatlas', verified: false,
        titleMax: 72, titleMin: 5, descMax: 20000, imageMin: 3, imageMax: 40, imageMaxMB: 10,
        ratio: '16:9', topicStyle: 'hash', topicMax: 5, titleAsText: false,
        selectors: {
          images: ['input.alt-upload-input[type=file]', 'input.upload-input[type=file]', 'input[type=file][accept*=image]'],
          title: ['input[placeholder*="请输入标题"]', 'textarea[placeholder*="请输入标题"]'],
          desc: ['textarea[placeholder*="描述"]', 'textarea[placeholder*="简介"]', 'div[contenteditable="true"]'],
          submit: ['li.publish-report-btn.positive-button', 'li.publish-report-btn.active', '.button-list li.publish-report-btn', 'button:has-text("发布")'],
        },
      },
      article: {
        url: 'https://mp.sohu.com/mpfe/v4/contentManagement/news/addarticle', verified: false,
        titleMax: 72, titleMin: 5, descMax: 20000, descMin: 1,
        selectors: {
          title: ['input[placeholder*="请输入标题"]', 'textarea[placeholder*="请输入标题"]'],
          body: ['#editor .ql-editor[contenteditable="true"]', 'div.ql-editor', 'div[contenteditable="true"]', 'body[contenteditable="true"]'],
          submit: ['li.publish-report-btn.positive-button', 'li.publish-report-btn.active', '.button-list li.publish-report-btn', 'button:has-text("发布")'],
        },
      },
    },
  },
  {
    id: 'yiche', name: '易车', role: '易车号 / 汽车文章、视频与图集',
    color: '#1269f5', accent: '#1269f5',
    loginUrl: 'https://mp.yiche.com/', homeUrl: 'https://mp.yiche.com/',
    contentUrl: 'https://mp.yiche.com/detailManage',
    // Public creator frontend uses home/userinfo; require a positive identity field.
    // Do not treat username/device cookies as authenticated session evidence.
    sessionCookies: [], deviceCookies: [],
    verify: { url: 'https://mp.yiche.com/web_mp/api/v1/home/userinfo', method: 'POST',
      headers: { encryptType: '2', origin: 'https://mp.yiche.com' }, body: require('./yiche').loginBody,
      strict: true, required: true, parse: require('./yiche').parseLogin },
    profile: { url: 'https://mapi.yiche.com/user_center_api/api/v1/user/get_my_info_by_id', name: 'data.showName', id: 'data.id', avatar: 'data.avatarPath', avatarReplace: [['{0}', '120']] },
    metricLabels: { views: '阅读 / 播放量', likes: '点赞', comments: '评论', shares: '分享', fans: '粉丝增量' },
    note: '易车号官方创作者后台。已接入独立账号环境及同名分组；采集、身份识别和自动填充待真实登录校准。体积、时长及正文上限为本地预检默认值，以易车页面提示为准。',
    publish: {
      url: 'https://mp.yiche.com/videos/video', verified: false,
      titleMax: 50, titleMin: 1, descMax: 400, coverRatio: '16:9',
      video: { maxMB: 2048, maxSec: 3600 }, topicStyle: 'hash', topicMax: 5, titleAsText: false,
      /* 视频表单必选项（2026-11-04 真实账号实测，视频传完才渲染表单）：
       *   *版权        原创(value=0) / 非原创(value=2)，两组 label 无 .el-radio-group 包裹 → lib/yiche-form.js
       *   *添加内容声明  .el-radio-group.content-statement-radio-group，默认一个都不选 → lib/declaration.js
       * 两项不填点「提交」会被平台拦下，这就是"上传后还得人工补是否原创和声明"的原因。 */
      // 版权与内容声明都不再带默认值：勾哪个必须由内容显式指定，
      // 工具替用户默认「原创」属于著作权层面的虚假陈述（见 lib/yiche-form.js）。
      required: { copyright: { label: '版权' }, cover: true },
      coverSlots: {
        landscape: { ratio: '16:9', selectors: ['.upload-image input[type=file]'], pickIndex: 0 },
      },
      coverPreview: ['.upload-image img'],
      declaration: {
        container: '.content-statement-radio-group',
        optionMap: {
          无需声明: '内容无需标注',
          含有AI生成内容: '含AI生成内容',
          含有虚构演绎内容: '含虚构演绎内容',
          含有营销信息: '内容含营销信息',
          内容为转载: '内容为转载',
          内容为个人观点: '个人观点，仅供参考',
        },
      },
      selectors: {
        // 2026-11-16 实测（acc_example / 页面 https://mp.yiche.com/videos/video）：
        // html 里 id="fileUpload" 出现 0 次，真正的控件是 Element UI 的
        // input.el-upload__input[name=file]（无 id、accept 为空）。
        // 旧三条候选全 0，实际全靠 publish.js 的 pickVideoCandidates 末尾兜底才传得上去——
        // 兜底只是"碰巧还能用"，把真控件写进候选既让预览探测说真话，也免得兜底逻辑改了就连坐。
        video: ['#fileUpload[type=file]', 'input.el-upload__input[type=file]', 'input[type=file][accept*=video]', 'input[type=file][accept*=image]'],
        title: ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'],
        desc: ['textarea[placeholder*="简介"]', 'textarea[placeholder*="描述"]', 'div[contenteditable="true"]'],
        submit: ['button:has-text("提交")', 'button:has-text("发布")'],
      },
      /* 易车号「图文」= 发表「文章」（https://mp.yiche.com/article/index-new）。
       *
       * 为什么不是「图集」(releaseImages)：图集是另一套数据结构 —— 没有正文编辑器，
       * 文案只能按 150 字/张 落到「图片说明」里，而且平台硬性要求 **至少 3 张图** +
       * *新版本封面图必填（2026-11-24 真实账号 acc_example 实测，返回
       * {"status":"10202","message":"图集内容至少上传三张"}）。一篇「1 张图 + 669 字正文」
       * 的图文任务在图集页永远发不出去，这正是 job_b09205bb4ae4 报
       * 「图片已上传，但正文没写进去」的根因 —— 页面压根没有正文框。
       * 图集分支（gallery: true）保留在引擎里，供以后真要发多图短文案时启用。
       *
       * 文章页实测结构（probe9/probe10，均为真实账号）：
       *   标题 input[placeholder="请输入文章标题"]（0/28 计数）
       *   正文 div.ql-editor（quill，contenteditable）：insertText 整段可靠
       *     （2427 字实测 innerText 一致）；回车即分段，提交时转成 <p>…</p>
       *   正文配图：点 button.ql-image → 弹「上传图片」对话框 → 点「从电脑中添加图片」
       *     → 触发 filechooser → 选图 → 对话框「保存」→ 正文插入平台密文 key 的 <img>
       *   *竖版封面图（必填）：隐藏 input[type=file]（祖先含「建议图片比例为3:4 或 4:3」）
       *     → 弹「封面编辑」裁剪层 → 「完成裁剪」→ **第二层模板层** → 主「确定」
       *   *封面图（必填，630*420，单图/三图）：隐藏 input[type=file]（祖先含
       *     「建议尺寸：630*420」）→ 塞图即生效，无弹窗
       *   关联车型 / 话题 / 生成摘要：非必填；底部「正文字数 N」可粗查是否写全
       * 平台限制：正文图 jpg/jpeg/png、单张 ≤10MB、一次 ≤100 张；
       *   封面图 ≤6MB。本地发布前已统一转 jpg 且压到 3MB 内（lib/image-text-normalize.js）。 */
      imageText: {
        url: 'https://mp.yiche.com/article/index-new', verified: true,
        articleStyle: true,          // 标题 + 富文本正文 + 正文配图 + 两种封面（不是图集）
        coverPortrait: { ratio: '3:4', width: 900, height: 1200 },   // *竖版封面图（必填）
        coverWide: { ratio: '3:2', width: 630, height: 420 },        // *封面图 630*420（必填）
        titleMax: 28, titleMin: 5, descMax: 20000, imageMax: 20, imageMaxMB: 10,
        ratio: '3:4', topicStyle: 'hash', topicMax: 5, titleAsText: false,
        selectors: {
          title: ['input[placeholder*="文章标题"]', 'input[placeholder*="标题"]'],
          desc: ['.yc-quill-editor .ql-editor[contenteditable="true"]', 'div.ql-editor', 'div[contenteditable="true"]'],
          // 正文插图：工具栏按钮 → 对话框里的「从电脑中添加图片」→ filechooser
          bodyImageTrigger: ['button.ql-image', '.ql-toolbar button.ql-image'],
          bodyImageLocal: ['从电脑中添加图片'],
          bodyImageSave: ['保存'],
          coverCropDone: ['button:has-text("完成裁剪")'],
          // 封面 file input 没有稳定 id/class，按祖先文案里的提示语定位（引擎打标记后取）
          coverHintPortrait: '建议图片比例为\\s*3:4|建议图片比例为3:4 或 4:3',
          coverHintWide: '建议尺寸[:：]?\\s*630',
          submit: ['button:has-text("提交")'],
        },
      },
      article: {
        url: 'https://mp.yiche.com/article/index-new', verified: false,
        titleMax: 28, titleMin: 5, descMax: 20000, descMin: 1,
        selectors: {
          title: ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'],
          body: ['.yc-quill-editor .ql-editor[contenteditable="true"]', 'div.ql-editor', 'div[contenteditable="true"]'],
          submit: ['button:has-text("提交")', 'button:has-text("发布")'],
        },
      },
    },
  },
  {
    id: 'autohome',
    name: '汽车之家',
    role: '车家号 / 图文与视频',
    color: '#0B5FAE',
    accent: '#F5A623',
    loginUrl: 'https://creator.autohome.com.cn/web/home',
    homeUrl: 'https://creator.autohome.com.cn/web/home',
    contentUrl: 'https://creator.autohome.com.cn/web/content',
    // 车家号登录后常见凭据：AutologinSession 是主会话；其余为设备/风控标识
    sessionCookies: ['AutologinSession', 'ca_autologin', 'clubAuth'],
    verify: {
      url: 'https://creator.autohome.com.cn/openapi/ypttd/yjc/csc/creator/creatorinfo',
      strict: true,
      parse: require('./autohome-profile').parseVerification,
    },
    deviceCookies: ['sessionip', 'ca_cookie', '__utmv'],
    metricLabels: { views: '阅读量', likes: '点赞', comments: '评论', shares: '转发', fans: '粉丝增量' },
    note: '视频通过创作者后台 /web/publish/video 上传，账号需具备视频发布权限',
    entryWarmup: true,
    entry: { ready: ['发布'], menu: ['发布视频'] },
    publish: {
      url: 'https://creator.autohome.com.cn/web/publish/video',
      verified: false,
      // 官方上传 SDK 的 file input 未挂到 DOM，使用 SDK 提供的拖拽入口。
      upload: {
        mode: 'drop', target: ['#browser_0', '#browser_1', '#uploader_0', '#uploader_1'],
        statusOverridesProgress: true,
        statusSelectors: {
          ready: ['[class*="uploadProgress"][data-uploadstatus="success"]'],
          failed: ['[class*="uploadProgress"][data-uploadstatus="failure"]'],
          uploading: ['[class*="uploadProgress"][data-uploadstatus="uploading"]', '[class*="uploadProgress"][data-uploadstatus="interrupt"]'],
          // 页面上传前就有模板残留节点（「上传中...0.00%」+ 隐藏的「上传失败 重新上传」），
          // 全页文本采样会被它拖成 0% 卡死。进度只从这个具体容器读；完成/失败一律以
          // data-uploadstatus 属性为准（属性比文案先翻 success）。
          progress: ['[class*="comps_uploadProgress__"][data-uploadstatus="uploading"]'],
        },
      },
      draftDialog: { text: '你还有上次未发布的视频', resumeFirst: true, resume: '继续编辑' },
      /* 两张封面卡片共用在线编辑器，上传时按表单行标识定位对应入口。 */
      coverHover: ['div[class*="LeftInUploadImage_container"]', 'img[alt="cropped"]'],
      coverOpen: [
        // t15（probe-autohome-cover.js 2026-11-10）：视频传完但还没有封面时，页面没有「替换」，
        // 封面区就是一个 648×199 的「+」空盒（div.PureComps_plus），点它才挂出 mofangIframe。
        '[class*="UploadImage_container"] [class*="plus"]',
        '[class*="UploadImage_container"]',
        'button[class*="LeftInUploadImage_upload_button"]',
      ],
      coverTriggers: ['替换'],
      // 页面下方「我要上首页」的三张焦点图 input 的上下文里也含「封面」字样，
      // 不排除会被 pageScan 选中，把封面塞进运营位（t2 dcd-autohome.md 实测）。
      coverIgnore: ['.upload-home-focus', '[class*="HomeFocus"]', '[class*="focusImg"]'],
      coverFrame: ['iframe[name="mofangIframe"]'],
      // t15：封面 file 框只在这个跨域编辑器 frame 里（t2 实测 frame 标题「汽车之家-在线设计」），
      // cover-upload 扫描时只认这个域名下的 frame，主页面隐藏图片框/运营位框不参与。
      coverFrameHost: 'posterdesign.autohome.com.cn',
      coverSlots: {
        landscape: { ratio: '16:9', selectors: ['.ant-form-item-row:has(label[for="coverImageUrl"][title="封面16:9"])'] },
        portrait: { ratio: '3:4', selectors: ['.ant-form-item-row:has(label[for="imgVerticalUrl"][title="封面3:4"])'] },
      },
      titleMax: 30,
      titleMin: 5,
      // 简介框是 textarea#summary，计数 0/100（t2 实测），按平台上限截断，避免提交时被拒。
      descMax: 100,
      coverRatio: '16:9',
      video: { maxMB: 2048, maxSec: 1800 },
      topicStyle: 'hash',
      topicMax: 3,
      titleAsText: false,
      selectors: {
        // 2026-11-16 实测（acc_example，冷/热态各一次）：视频入口仍是 drop 模式
        // （#browser_0 可见、文案「点击上传或将视频拖入此区域」），`#uploader_0` 里没有
        // accept*=video 的 file 框（那是上传完成后的替换控件域）。页面那 3 个 file input
        // 的 accept 是 ".jpg,.jpeg,.png"（扩展名写法），`accept*=image`（MIME 写法）命中不了，
        // 导致封面探测和预览都判「找不到入口」——按扩展名再补两条。
        video: ['#uploader_0 input[type=file][accept*=video]', '#uploader_0 input[type=file]'],
        cover: ['input[type=file][accept*=".jpg"]', 'input[type=file][accept*=".png"]', 'input[type=file][accept*=image]'],
        title: ['#title', 'input[placeholder*="合适的标题"]', 'input[placeholder*="标题"]'],
        desc: ['#summary', 'textarea[placeholder*="描述下你的作品"]', 'textarea[placeholder*="简介"]'],
        submit: ['button:has-text("发布")', 'button:has-text("提交")'],
      },
      imageText: {
        url: 'https://chejiahao.autohome.com.cn/Creator/Content/Article/Publish',
        verified: false,
        titleMax: 30,
        titleMin: 5,
        descMax: 20000,
        imageMax: 20,
        imageMaxMB: 10,
        ratio: '16:9',
        topicStyle: 'hash',
        topicMax: 3,
        titleAsText: false,
        selectors: {
          images: ['input[type=file][accept*=image]', 'input[type=file]'],
          title: ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'],
          desc: ['div[contenteditable="true"]', 'div.ql-editor', 'textarea[placeholder*="正文"]'],
          submit: ['button:has-text("发布")', 'button:has-text("提交")'],
        },
      },
    },
  },
  {
    id: 'dongchedi',
    name: '懂车帝',
    role: '懂车帝号 / 图文与视频',
    color: '#1A1A1A',
    accent: '#FF7700',
    // 懂车号后台的实际域名是 mp.dcdapp.com —— mp.dongchedi.com 根本不解析（ENOTFOUND）
    loginUrl: 'https://mp.dcdapp.com/entrance/',
    homeUrl: 'https://mp.dcdapp.com/',
    contentUrl: 'https://mp.dcdapp.com/profile_v2/manage/content/article',
    // 字节系平台，登录凭据与抖音同源（sessionid 系）
    sessionCookies: ['sessionid', 'sessionid_ss', 'sid_guard', 'sid_tt'],
    // 字节 SSO 的登录态接口，返回 { has_login: true/false }
    verify: {
      url: 'https://sso.toutiao.com/check_login/', loginFlag: 'has_login',
      // SSO proves login only; it must never supply a different ByteDance identity.
      parse: json => json && typeof json.has_login === 'boolean' ? { verdict: json.has_login ? 'in' : 'out' } : null,
    },
    deviceCookies: ['ttwid', 'passport_csrf_token', 'x-web-secsdk-uid'],
    metricLabels: { views: '播放量', likes: '点赞', comments: '评论', shares: '分享', fans: '粉丝增量' },
    note: '字节系后台，Cookie 与抖音同源；内容管理页接口路径可能随版本变化',
    publish: {
      // 这里是**视频**发布页（lib/publish.js 只跑视频）：
      // /profile_v2/publish/article 是文章编辑器，视频任务落进去会被当成图文草稿——
      // 视频传不上去，标题正文却写进了文章稿（历史 bug）。
      // 视频路由取自懂车号前端路由表：basename=/profile_v2/ + /publish/video。
      url: 'https://mp.dcdapp.com/profile_v2/publish/video',
      // 文章编辑器是同级的 /profile_v2/publish/article（纯文章分发才用，
      // 当前没配 publish.article，发纯文章会被跳过而不是发错页）。
      verified: false,
      titleMax: 30,
      titleMin: 1,
      descMax: 1000,
      // 实测（t2，2026-11-09）：视频发布页**没有**简介/正文框，bodyText 里只有
      // 「发布设置 标题 x/30 个性设置 添加视频章节 封面 活动话题 创作活动 添加自主声明」。
      // 不声明 noDesc 的话，publish.js 会一直等正文框，最后在 1580 行以
      // 「视频已上传，但正文没写进去」把任务拦成 need_confirm（acc_example 的现场）。
      noDesc: true,
      // 未实名账号会弹「身份校验」arco-modal 盖住整页（t2 实测）：这时坐标点击都落在遮罩上，
      // 继续跑只会把上传/填写步骤判成"平台无反应"。检测到就先停下，让人在窗口里完成认证。
      blockingHints: ['身份校验'],
      // 封面有入口但**全部懒加载**（t2 实测）：hover 缩略图 → 浮出「替换/编辑」→ 点「替换」
      // → 弹层 div[class*="image-modal__ModalContainer"]（tabs：封面截取 | 本地上传）
      // → 点「本地上传」才创建 input[type=file][accept="image/jpg,...,image/webp"]
      // → 裁剪器「封面编辑」→ 点「确定」→ 再弹系统提示「完成后无法继续编辑，是否确定完成？」
      // → 再点一次「确定」才真正写入。封面比例 3:4（缩略图 132×186，默认帧 1080×1440）。
      // 这里只声明"入口/范围/确认/证据"；hover→tab→双层确认的通用交互在 lib/cover-upload.js
      // （impl-cover 负责），本平台不声明没人消费的私有字段。
      // 缩略图真实结构是 div[class*="ui__Wrapper"] > img.ui__PreviewImg（t2 dcd-autohome.md）；
      // hover 后浮出 `div[class*="publish-image__hover-show"] div[class*="OperationButton"]`「替换」。
      coverHover: ['img[class*="ui__PreviewImg"]', 'div[class*="ui__Wrapper"] img'],
      coverOpen: ['div[class*="publish-image__hover-show"] div[class*="OperationButton"]', 'img[class*="ui__PreviewImg"]', 'div[class*="image-modal__ModalContainer"]'],
      coverTriggers: ['替换', '编辑'],
      // t15（qa job_78d0cb586e29 复现 + scripts/probe-dcd-editor-click.js 手工成功路径）：
      // 缩略图**点一下**打开的是"图片预览"弹层，会和「封面截取/本地上传」弹层叠两层，
      // 之后点「确定」全落在预览层上，编辑层永远关不掉（probe：imgLen 470803 不变）。
      // 正确入口是 hover 缩略图 → 点浮出的「替换」。cover-upload 读到这个标记后跳过
      // coverOpen 的点击，先 hover 再点 coverTriggers。
      coverTriggerFirst: true,
      coverScope: ['div[class*="image-modal__ModalContainer"]'],
      // 双层确认由 cover-upload 的确认轮询处理（点「确定」→ 再弹系统提示 → 再点一次）。
      coverConfirm: ['确定'],
      coverPreview: ['img[class*="ui__PreviewImg"]', 'div[class*="ui__Wrapper"] img'],
      coverOverlayHint: ['div[class*="image-modal__ModalContainer"]'],
      // 封面主比例 3:4（平台缩略图 132×186，默认帧 1080×1440；
      // 平台提示「建议分辨率不低于 534*712」= 3:4 的等比下限，不是独立尺寸要求）。
      // 注意：public/media-spec-core.js 的 SPECS.dongchedi.cover.primary 必须同步改成 '3:4'
      // （test-media-spec 会核对两处一致；该文件属 impl-console）。
      coverRatio: '3:4',
      video: { maxMB: 4096, maxSec: 1800 },
      topicStyle: 'hash',
      topicMax: 5,
      titleAsText: false,
      // 「*添加自主声明」是 5 个必选单选：内容含AI生成 / 内容含虚构演绎 / 内容含营销信息 /
      // 个人观点，仅供参考 / 内容无需标注。未配置时 fillDeclaration 会当成"该平台没有声明项"
      // 直接放行 —— 等于在必选项没勾的情况下发出去。这里配上，内容没显式给声明就走
      // need_confirm（不替用户瞎选）；显式给了才按 optionMap 落点。
      declaration: {
        label: '添加自主声明',
        optionMap: {
          '含有AI生成内容': '内容含AI生成',
          '含有虚构演绎内容': '内容含虚构演绎',
          '含有营销信息': '内容含营销信息',
          '内容为个人观点': '个人观点，仅供参考',
          '无需声明': '内容无需标注',
        },
      },
      selectors: {
        // 懂车号的视频上传框 accept 是一长串扩展名（".mp4,.flv,.wmv,…"），
        // 里面根本没有 "video" 字样，所以 accept*=video 永远命中不了，会被兜底成"随便一个 file 框"。
        video: ['input[type=file][accept*=".mp4"]', 'input[type=file][accept*=mp4]', 'input[type=file][accept*=video]', 'input[type=file]'],
        cover: ['input[type=file][accept*=image]'],
        // 标题框是 arco 的 input.arco-input：**没有 placeholder、没有 id/name**，
        // 预填文件名去扩展名，右侧计数 x/30，外层 label 文案「标题」。
        // 原来只配了 placeholder*="标题" → 永远匹配不到（waitForEditor 120s 超时的根因）。
        // 「添加话题」那个输入框是 input.arco-select-view-input，class 不同，不会被这条命中。
        title: ['input.arco-input', 'input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'],
        desc: ['div[contenteditable="true"]', 'textarea[placeholder*="简介"]'],
        submit: ['button:has-text("发布")', 'button:has-text("立即发布")'],
      },
      // 封面槽位：竖版 3:4（默认槽，1080×1440）/ 横版 16:9。
      coverSlots: {
        portrait: { ratio: '3:4' },
        landscape: { ratio: '16:9' },
      },
    },
  },
  {
    id: 'yidian',
    name: '一点号',
    role: '一点资讯 / 图文与视频',
    color: '#D6001C',
    accent: '#FF6A00',
    loginUrl: 'https://mp.yidianzixun.com/',
    homeUrl: 'https://mp.yidianzixun.com/',
    contentUrl: 'https://mp.yidianzixun.com/#/content/manage',
    // 一点号后台是 SPA，登录态主要靠这几个 Cookie
    sessionCookies: ['yidian_user_token', 'sessionid', 'JSESSIONID'],
    verify: { url: 'https://mp.yidianzixun.com/api/user/info' },
    deviceCookies: ['yidian_uid', 'Hm_lvt_yidianzixun'],
    metricLabels: { views: '阅读量', likes: '点赞', comments: '评论', shares: '分享', fans: '粉丝增量' },
    note: '视频通过 #/Writing/videoEditor 上传，账号需具备视频创作权限',
    entryWarmup: true,
    entry: { ready: ['创作', '管理'], menu: ['发视频', '视频'], login: ['登录一点号'] },
    publish: {
      url: 'https://mp.yidianzixun.com/#/Writing/videoEditor',
      verified: false,
      // 2026-11-16 实测（acc_example）：账号已登录但**没完成创作者入驻**时，这个路由
      // 照样能打开，落地的是「1.账号注册 2.入驻类型 3.详细信息」的入驻引导页，页面里没有任何
      // 上传控件——探测要空等 30s+ 才超时，历史任务里就表现成「停在 #/Home / 未进入发布界面」
      // 反复失败。声明成遮挡提示后，命中即 need_confirm 并给出明确原因，不再空转。
      blockingHints: ['入驻类型', '账号注册'],
      blockingHintNote: '账号尚未完成一点号创作者入驻（页面停在「入驻类型」引导），请先在一点号后台完成入驻认证后再发布',
      upload: {
        statusSelectors: {
          ready: ['.video-edit-table .uploading .status.success'],
          failed: ['.video-edit-table .uploading .status.failed'],
          uploading: ['.video-edit-table .uploading .status.upload'],
        },
      },
      titleMax: 30,
      titleMin: 5,
      descMax: 200,
      coverRatio: '16:9',
      video: { maxMB: 2048, maxSec: 1800 },
      topicStyle: 'hash',
      topicMax: 3,
      titleAsText: false,
      // 封面：点缩略图/「选择封面」开弹窗 → 选横版或竖版 → 本地上传 → 点「确定」。
      // 2026-11-09 现场 acc_example 卡在弹窗里（图已传、确定没点），
      // 所以确认按钮必须显式配置，不能只靠通用文案表。
      // 「编辑」「更换」是一点号真机（2026-11-09 t4 冒烟）里缩略图工具条的文案：
      // 首张传完后入口从「选择封面」变成「编辑 更换」，少了这两个词就点不开替换弹层
      // （第二方向留空时，用户也没法从这里手动换封面）。
      coverTriggers: ['选择封面', '更换封面', '设置封面', '编辑', '更换'],
      // 一点号是「一个封面入口 + 弹窗内横/竖版切换」，不是百家号那种两个常驻 input。
      // 主封面传完再调一次上传器会重新打开同一个弹窗（qa 真机 job_78d0cb586e29 卡死在这里），
      // 所以 publish.js 的 9.4 双槽补传必须对这类平台整段跳过。
      coverSingleEntry: true,
      coverConfirm: ['确定'],
      // 一点号的封面弹层没有 role=dialog / class*=modal：真正装东西的是 .upload-container
      // （fixed z=1001），而 class*=dialog 命中的是空壳 .dialog-mask。把这两个都声明给
      // cover-upload 的遮罩检测，waitApplied 才能判出"弹窗还开着 → 不算生效"。
      coverOverlayHint: ['.upload-container', '.dialog-mask'],
      // 弹窗点「确定」后封面区变成 .cover.row > .cover-border(.cover-border-vertical) > img。
      coverPreview: ['.cover-border img', '.cover.row img'],
      coverSlots: {
        landscape: { ratio: '16:9', picks: ['横版'] },
        portrait: { ratio: '9:16', picks: ['竖版'] },
      },
      selectors: {
        video: ['.upload-before .upload-input[type=file]', '.video-editor-container .upload-before input[type=file]', '.native-video-container .upload-before input[type=file]', 'input#videoFile', 'input[type=file][accept*=".mp4"]', 'input[type=file][accept*=video]'],
        cover: ['input[type=file][accept*=image]'],
        title: ['.video-edit-table .title input', '.native-video-container .title textarea', 'input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'],
        desc: ['.video-edit-table .summary textarea', '.native-video-container .summary textarea', 'textarea[placeholder*="视频简介"]', 'textarea[placeholder*="简介"]', 'div[contenteditable="true"]', 'div.ql-editor', 'textarea[placeholder*="正文"]'],
        submit: ['button:has-text("发布")', 'button:has-text("提交")'],
      },
      imageText: {
        url: 'https://mp.yidianzixun.com/#/content/publish',
        verified: false,
        titleMax: 64,
        titleMin: 5,
        descMax: 20000,
        imageMax: 20,
        imageMaxMB: 10,
        ratio: '16:9',
        topicStyle: 'hash',
        topicMax: 3,
        titleAsText: false,
        selectors: {
          images: ['input[type=file][accept*=image]', 'input[type=file]'],
          title: ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'],
          desc: ['div[contenteditable="true"]', 'div.ql-editor', 'textarea[placeholder*="正文"]'],
          submit: ['button:has-text("发布")', 'button:has-text("提交")'],
        },
      },
    },
  },
  {
    // 星车场（汽车媒体内部 CMS）：**唯一走 HTTP API 直连的平台**，不启动浏览器、不读 Cookie。
    // engine 字段是分发执行器的分流标记：'xccqc-api' → lib/xccqc.js，其余平台缺省走 Playwright。
    // 后台是 Vue2 SPA（登录页 #/login），登录只要邮箱+密码、无验证码/无签名/无 CSRF，
    // 纯 HTTP 5 个请求就能发一条视频（实测 2026-11-06），比 UI 自动化（el-upload 分片直传
    // + vue-cropper 裁封面 + wangEditor）稳得多，因此这里不声明 verify / selectors / entryWarmup。
    id: 'xccqc', name: '星车场', role: '汽车资讯 / 视频 / 直播',
    color: '#16305C', accent: '#FF7A18',
    engine: 'xccqc-api',
    // 专有平台：只有自家后台链接、走 HTTP 接口直连。**默认不参与一键分发**，
    // 必须在「专有平台」界面（/proprietary.html）勾选后才进目标账号列表（见 lib/proprietary.js）。
    // 以后同类平台只需打这个标记，服务端闸门、前端开关、独立界面全部自动识别。
    proprietary: true,
    // proprietary：专有 / 外部链接平台标记。
    // 这类平台只有后台链接、走 HTTP 接口直连（没有可自动化的发布页），**默认不进入「一键分发」
    // 的目标账号列表**，必须在 /proprietary.html「专有平台」界面勾选后，其账号才参与分发。
    // 该开关存在 data/proprietary.json（见 lib/proprietary.js）。后续新增同类平台只需在这里打这个
    // 标记，服务端闸门（server.js 分发接口）、前端过滤（app.js distPublishableAccounts）与
    // 专有平台界面都会自动生效，不需要改任何别处的名单。
    proprietary: true,
    loginUrl: 'https://admin.xccqc.net/#/login',
    homeUrl: 'https://admin.xccqc.net/',
    contentUrl: 'https://admin.xccqc.net/#/video/videoList',
    // HTTP 引擎直接带 Authorization: Bearer <token>，不用 Cookie 判登录态，
    // 两个名单都留空，避免有人误把 Admin-Token 当强凭据（它只是前端本地存储镜像）。
    sessionCookies: [], deviceCookies: [],
    metricLabels: { views: '播放量 / 阅读量', likes: '点赞', comments: '评论', shares: '分享', fans: '粉丝增量' },
    note: '走 HTTP API 直连（lib/xccqc.js），不走浏览器、不用 Cookie；凭据在 data/xccqc.json（email/password/token）。'
      + '实测路由：视频发布 #/video/RelealeVideo、视频列表 #/video/videoList、资讯发布 #/Information/releaseInformation、'
      + '资讯列表 #/Information/informationList、直播列表 #/liveManage/liveList。'
      + '标题 6~30 字（前端 maxlength=30，少于 6 字会被拦）；视频简介 ≤100 字、封面必填、单文件 ≤2GB；'
      + '状态码 3 发布 / 5 定时 / 6 草稿。图文正文是 HTML，封面 1 张或 3 张，分类必填（/v1/cate/news 的 5 个分类）。'
      + '纯文章按导入的图文顺序汇总成一篇资讯（文字与配图交替），封面取文章主封面或正文首图；不追加话题、不改写正文。'
      + '没有「标题并入正文」的情况，也没有必选的版权/内容声明，所以不配 required / declaration。',
    publish: {
      // 走 API 的平台：url 仍写后台发布页，只用于前端展示「去发布」和人工兜底，执行器不会 goto。
      url: 'https://admin.xccqc.net/#/video/RelealeVideo', verified: true, api: true,
      titleMax: 30, titleMin: 6, descMax: 100, coverRatio: '16:9',
      // maxSec: 0 = 平台侧没有时长限制（前端只校验体积和格式 .mp4/.flv/.mov）
      video: { maxMB: 2048, maxSec: 0 },
      // 无话题机制：topicMax 0 表示不拼任何 #话题，topicStyle 仅保留默认写法
      topicStyle: 'hash', topicMax: 0, titleAsText: false,
      // 不配 selectors：所有读取处都是 `publish.selectors || {}` 或 pickSelector 的数组兜底，
      // 缺省会安全退化成空数组；API 引擎也根本不读它。
      imageText: {
        url: 'https://admin.xccqc.net/#/Information/releaseInformation', verified: true, api: true,
        // 正文是富文本 HTML，平台侧没有硬性字数限制，这里给个大值只用于本地预检
        titleMax: 30, titleMin: 6, descMax: 100000,
        // covers 数组只认 1 张或 3 张（2 张会被平台拒），本地预检表达不了"只允许 1/3"，
        // 这里给 imageMax: 3 兜住上限，imageMin 落回默认 1
        imageMax: 3, imageMaxMB: 8, ratio: '16:9',
        topicStyle: 'hash', topicMax: 0, titleAsText: false,
      },
      // 纯文章（长文）→ 资讯模块：正文按 articleBlocks 的图文原稿顺序汇总成一篇资讯，
      // 不追加话题、不改动排版；封面取文章主封面或正文首图。
      article: {
        url: 'https://admin.xccqc.net/#/Information/releaseInformation', verified: false, api: true,
        titleMax: 30, titleMin: 6, descMax: 100000, descMin: 100,
        imageMax: 20, imageMaxMB: 8, ratio: '16:9',
        topicStyle: 'hash', topicMax: 0, titleAsText: false,
      },
    },
    // 直播不是"内容形态"，不参与 distribute 的 contentType 判定（contentTypes 只会有 video/imageText/article）。
    // 它由 /api/xccqc/live* 独立管理（lib/xccqc-live-routes.js），前端入口 public/xccqc-live.html。
    liveSupported: true,
  },
];

PLATFORMS.push(...EXTRA_PLATFORMS);

/**
 * 登录身份（昵称 / 平台 ID / 头像）的取值声明
 * 只给「接口比较稳定、字段名确定」的平台配；其余平台由 lib/profile.js 走
 * verify 接口兜底 + 页面 DOM 兜底，不在这里瞎猜路径。
 */
const PROFILE_HINTS = {
  autohome: {
    url: 'https://creator.autohome.com.cn/openapi/ypttd/yjc/csc/creator/creatorinfo',
    pageUrl: 'https://creator.autohome.com.cn/web/home',
    parse: require('./autohome-profile').parseProfile,
    readFromPage: require('./autohome-profile').readIdentity,
    allowDom: false,
  },
  dongchedi: {
    url: require('./dongchedi').PROFILE_URL,
    pageUrl: 'https://mp.dcdapp.com/profile_v2/',
    parse: require('./dongchedi').parseProfile,
    readFromPage: require('./dongchedi').readIdentity,
    allowDom: false,
  },
  baijiahao: {
    url: 'https://baijiahao.baidu.com/builder/app/appinfo',
    parse: require('./baijiahao').parseProfile,
    allowDom: false,
  },
  bilibili: {
    url: 'https://api.bilibili.com/x/web-interface/nav',
    name: 'data.uname',
    id: 'data.mid',
    avatar: 'data.face',
  },
  zhihu: {
    url: 'https://www.zhihu.com/api/v4/me',
    name: 'name',
    id: 'id',
    avatar: 'avatar_url',
    // url_token 就长在这个响应里，用它才能拼出 https://www.zhihu.com/people/<url_token>
    homeKeys: ['url_token', 'urlToken'],
    // 形态校验与 lib/account-home.js 的 RULES.zhihu.pattern 保持一致
    homePattern: /^[A-Za-z0-9_-]{3,60}$/,
  },
  weibo: {
    // 微博的 profile/info 不带 uid 直接 400，uid 只能从首页 $CONFIG 里读（Cookie 里没有），
    // 所以这里声明 needsPage：先开一个 weibo.com 标签页，再由 resolveUrl 补上 uid。
    url: 'https://weibo.com/ajax/profile/info',
    needsPage: true,
    resolveUrl: require('./weibo').profileUrl('https://weibo.com/ajax/profile/info'),
    name: 'data.user.screen_name',
    id: 'data.user.idstr',
    avatar: 'data.user.avatar_large',
    // DOM 兜底也读 $CONFIG；首页信息流里每个博主的类名都带 nick，绝不能用通用选择器去猜
    readFromPage: require('./weibo').readIdentity,
    allowDom: false,
  },
  douyin: {
    url: 'https://creator.douyin.com/web/api/media/user/info/',
    name: 'user.nickname',
    id: 'user.uid',
    avatarList: 'user.avatar_larger.url_list',
    // 抖音公开主页只能靠 sec_uid 拼（/user/<sec_uid>），uid 拼不出来
    homeKeys: ['sec_uid', 'secUid', 'sec_user_id'],
    // sec_uid 一定以 MS4wLjAB 开头；数字 uid 不是 sec_uid，绝不写进 homeId
    homePattern: /^MS4wLjAB[A-Za-z0-9_-]{10,}$/,
    // 本人主页展示的抖音号，用于手机端账号核对；uid 是内部 ID，和抖音号不是一套
    displayKeys: ['unique_id', 'uniqueId', 'short_id', 'shortId'],
    displayPattern: /^[A-Za-z0-9_.-]{1,80}$/,
  },
  toutiao: {
    url: 'https://mp.toutiao.com/user/profile/auth/info/v2/',
    name: 'data.user_name',
    id: 'data.user_id',
    avatar: 'data.avatar_url',
    homeKeys: ['media_id', 'mediaId'],
    // 头条主页是 /c/user/token/<token>/，token 允许出现 '='，写库时不做 URL 编码。
    // 必须至少含一个字母：media_id 是纯数字，套进 /c/user/token/ 是死链。
    // 这条规则与 lib/account-home.js 的 RULES.toutiao 保持一致。
    // 上限 400：创作者中心点头像开出来的主页 token 是 200+ 字符长串（2026-11-06 实测）
    homePattern: /^(?=.*[A-Za-z])[A-Za-z0-9_\-=]{6,400}$/,
  },
  // 小红书创作者后台的用户信息；头像默认给的是 w/80 缩略图，这里换成 240 拿清晰版
  xiaohongshu: {
    url: 'https://creator.xiaohongshu.com/api/galaxy/user/info',
    name: 'data.userName',
    id: 'data.redId',
    avatar: 'data.userAvatar',
    avatarReplace: [['/w/80/', '/w/240/']],
    // 小红书主页是 /user/profile/<user_id>，redId 是站内号不是主页标识
    homeKeys: ['user_id', 'userId'],
    // 只认 24 位小写 hex；redId 这类站内号形态不符会被挡掉
    homePattern: /^[0-9a-f]{24}$/,
    // 小红书号（redId）就是本人主页展示的站内号，手机识别页读到的也是它
    displayKeys: ['redId', 'red_id'],
  },
  // 快手没有稳定的「用户信息」接口可直连，只声明主页标识的候选键名，
  // 由 profile.js 在登录校验接口的响应里顺手扫一遍（扫不到就退回 platformProfile.id）
  kuaishou: {
    homeKeys: ['eid', 'userEid'],
    homePattern: /^[A-Za-z0-9_-]{6,40}$/,
    // 快手号；识别不到就退回名称核对
    displayKeys: ['kwaiId', 'kwai_id'],
  },
};

for (const p of PLATFORMS) if (PROFILE_HINTS[p.id]) p.profile = PROFILE_HINTS[p.id];

/**
 * 纯文章（长文）发布配置
 * 只给"以文章为主"的平台配：没有封面视频、正文是富文本编辑器。
 * 全部 verified:false —— 选择器仍是按各平台 UI 习惯写的候选。
 */
const ARTICLE_HINTS = {
  toutiao: {
    url: 'https://mp.toutiao.com/profile_v4/graphic/publish',
    verified: false,
    titleMax: 30,
    titleMin: 5,
    descMax: 20000,
    descMin: 100,
    selectors: {
      title: ['textarea[placeholder*="标题"]', 'input[placeholder*="标题"]'],
      body: ['.syl-editor .ProseMirror[contenteditable="true"]', 'div.ProseMirror', 'div.ql-editor', 'div[contenteditable="true"]'],
      submit: ['button:text-is("预览并发布")', 'button:text-is("发布")'],
    },
  },
  baijiahao: {
    url: 'https://baijiahao.baidu.com/builder/rc/edit?type=news',
    verified: false,
    titleMax: 30,
    titleMin: 8,
    descMax: 20000,
    descMin: 100,
    selectors: {
      title: ['textarea[placeholder*="请输入标题"]', 'input[placeholder*="请输入标题"]', 'div[contenteditable="true"]'],
      body: ['body[contenteditable="true"]', 'div.ql-editor', 'div[contenteditable="true"]'],
      submit: ['button:text-is("发布")', 'button:text-is("确认发布")'],
    },
  },
  zhihu: {
    url: 'https://zhuanlan.zhihu.com/write',
    verified: false,
    titleMax: 50,
    titleMin: 5,
    descMax: 20000,
    descMin: 50,
    selectors: {
      title: ['textarea[placeholder*="标题"]', 'input[placeholder*="标题"]'],
      body: ['.DraftEditor-root .public-DraftEditor-content[contenteditable="true"]', 'div.public-DraftEditor-content', 'div[contenteditable="true"]'],
      submit: ['button:has-text("发布")', 'button:has-text("发布文章")'],
    },
  },
  autohome: {
    // Current official creator sidebar routes 发布文章 here (2026-11-09).
    url: 'https://creator.autohome.com.cn/web/publish/long',
    verified: false,
    titleMax: 30,
    titleMin: 5,
    descMax: 20000,
    descMin: 100,
    selectors: {
      title: ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'],
      body: ['.editor-input[contenteditable="true"]', 'div.ql-editor', 'div[contenteditable="true"]'],
      submit: ['button:has-text("发布")', 'button:has-text("提交")'],
    },
  },
  yidian: {
    url: 'https://mp.yidianzixun.com/#/Writing/articleEditor',
    verified: false,
    titleMax: 64,
    titleMin: 5,
    descMax: 20000,
    descMin: 100,
    selectors: {
      title: ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'],
      body: ['div.ql-editor[contenteditable="true"]', 'div[contenteditable="true"]', 'div.ql-editor'],
      submit: ['button:has-text("发布")', 'button:has-text("提交")'],
    },
  },
};

for (const p of PLATFORMS) {
  if (ARTICLE_HINTS[p.id] && p.publish) p.publish.article = ARTICLE_HINTS[p.id];
}

PLATFORMS.push(...require('./domestic-platforms').DOMESTIC_PLATFORMS);

const PLATFORM_ICONS = {
  sohu: '/icons/sohu.ico',
  yiche: '/icons/yiche.ico',
  wechat: '/icons/wechat.png',
  netease: '/icons/netease.png',
  qq: '/icons/qq.png',
  dayu: '/icons/dayu.png',
  qctt: '/icons/qctt.png',
  xigua: '/icons/xigua.png',
  douyin: '/icons/douyin.png',
  xiaohongshu: '/icons/xiaohongshu.png',
  channels: '/icons/channels.png',
  kuaishou: '/icons/kuaishou.png',
  bilibili: '/icons/bilibili.png',
  weibo: '/icons/weibo.png',
  zhihu: '/icons/zhihu.png',
  toutiao: '/icons/toutiao.png',
  baijiahao: '/icons/baijiahao.png',
  autohome: '/icons/autohome.png',
  dongchedi: '/icons/dongchedi.png',
  yidian: '/icons/yidian.png',
};

// 真实平台图标（取自各平台站点 favicon，统一转 64px PNG 存在 public/icons/）
for (const p of PLATFORMS) if (PLATFORM_ICONS[p.id]) p.icon = PLATFORM_ICONS[p.id];

const BY_ID = Object.fromEntries(PLATFORMS.map((p) => [p.id, p]));

/* ---------------- 内容形态能力（唯一口径） ----------------
   一份内容能发到哪些平台，取决于平台 publish 里配了哪种形态：
     video      publish.url + publish.video（体积/时长规则）
     imageText  publish.imageText（且带 url）
     article    publish.article（且带 url）
   只有登录环境、没有 publish 的平台（公众号 / 网易号 / 企鹅号 / 大鱼号）一律视为不支持分发。
   前端隐藏账号、服务端拦截都读这一份，不要再各写一套判断。 */
const CONTENT_TYPES = ['video', 'imageText', 'article'];
const CONTENT_TYPE_LABELS = { video: '视频', imageText: '图文', article: '文章' };

/** 该平台对某种内容形态的发布配置；拿不到就是不支持 */
function publishRuleFor(platform, contentType) {
  const p = typeof platform === 'string' ? BY_ID[platform] : platform;
  const pub = p && p.publish;
  if (!pub) return null;
  const type = CONTENT_TYPES.includes(contentType) ? contentType : 'video';
  if (type === 'video') return pub.url && pub.video ? pub : null;
  const rule = pub[type];
  return rule && (rule.url || pub.url) ? rule : null;
}

function supportsContentType(platform, contentType) {
  return !!publishRuleFor(platform, contentType);
}

function supportedContentTypes(platform) {
  return CONTENT_TYPES.filter((type) => supportsContentType(platform, type));
}

// 挂到平台对象上：/api/meta 会直接带出去，前端不用再重复实现一套判断
for (const p of PLATFORMS) p.contentTypes = supportedContentTypes(p);

module.exports = {
  PLATFORMS,
  CONTENT_TYPES,
  CONTENT_TYPE_LABELS,
  getPlatform: (id) => BY_ID[id] || null,
  publishRuleFor,
  supportsContentType,
  supportedContentTypes,
};
