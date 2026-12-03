// B站搜索 + 播放 + 登录 + 历史 + 收藏夹 + 个性化推荐
// Node.js >= 18
const express = require("express");
const QRCode = require("qrcode");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs");
const { Readable } = require("stream");
const { execFile } = require("child_process");
const { promisify } = require("util");

const app = express();
const PORT = process.env.PORT || 3002;

app.use(express.urlencoded({ extended: false }));
app.use(express.json({ limit: "1mb" }));

const COMMON_HEADERS = {
  "User-Agent":
    process.env.BILI_USER_AGENT ||
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
  Referer: "https://www.bilibili.com/",
};

// 2026-11 起 playurl 也开始校验 dm_img 系列设备指纹参数，缺了会直接 -412（拦截页）。
// 这里用网页端下发的固定样本值，配合 buvid3 / bili_ticket 一起降低风控概率。
// 注意：这些是 query 参数，不是请求头。
const PLAYURL_DM_PARAMS = {
  dm_img_list: "[]",
  dm_img_str: "V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ",
  dm_cover_img_str: "QU5HTEUgKEludGVsLCBJbnRlbChSKSBVSEQgR3JhcGhpY3MgNjMwIERpcmVjdDNEMTEgdnNfNV8wIHBzXzVfMCwgRDNEMTEpR29vZ2xlIEluYy4gKEludGVsKQ",
  dm_img_inter: '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}',
};

// B 站 CDN 镜像节点：2026-11 起部分节点（尤其海外 mirror：upos-sz-mirrorcosov /
// upos-hz-mirrorakam）对整文件请求回 567/403，只有小 Range 才给 206。
// 同一 path + query 换到下面这些主机通常就能正常 200/206（签名与 host 无关）。
const CDN_MIRROR_HOSTS = ["upos-sz-mirrorcos.bilivideo.com", "upos-sz-mirrorali.bilivideo.com"];
const CDN_BLOCKED_STATUS = new Set([403, 412, 509, 567, 502, 503]);

let cachedCookie = "";
let cookieFetchedAt = 0;
const COOKIE_TTL_MS = 30 * 60 * 1000;

// 持久化：data/ 文件夹保存 buvid3 和每个设备的登录 cookie，
// 服务器重启后不用重新登录、不用冷启动等 buvid3。
// 公网部署强烈建议 PERSIST_COOKIES=0：cookie 只存内存，重启即清，
// 避免 B 站登录凭据长期明文落盘（平台管理员/入侵者拿不到）。
const DATA_DIR = path.join(__dirname, "data");
const COOKIE_FILE = path.join(DATA_DIR, "cookies.json");
const PERSIST_COOKIES = process.env.PERSIST_COOKIES !== "0";
let persistedCookies = { buvid3: "", devices: {} };
try {
  if (PERSIST_COOKIES) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(COOKIE_FILE)) {
      persistedCookies = JSON.parse(fs.readFileSync(COOKIE_FILE, "utf8"));
      if (persistedCookies.buvid3) { cachedCookie = persistedCookies.buvid3; cookieFetchedAt = Date.now(); }
    }
  }
} catch (e) { console.error("data/ 读取失败:", e.message); }
function savePersistedCookies() {
  if (!PERSIST_COOKIES) return; // 内存模式：不写盘
  try {
    persistedCookies.buvid3 = cachedCookie;
    persistedCookies.accounts = Object.fromEntries(accountDevices); // devices 字段仍由 getSession 按 X-Device-Id 维护
    fs.writeFileSync(COOKIE_FILE, JSON.stringify(persistedCookies, null, 2));
  } catch (e) { console.error("data/ 写入失败:", e.message); }
}

// ---------------- 账号专属设备指纹（风控优化） ----------------
// 背景：匿名侧只维护一套全局 buvid3（ensureCookie），如果所有登录账号都共用它，
// 上游看来就像"一台机器在批量操作"，点赞/投币/收藏写接口会被概率性 -403/-352。
// 这里为每个登录账号（按 DedeUserID）分配一套独立设备指纹（buvid3/buvid4/_uuid），
// 并配一个随机的桌面 Chrome UA，让每个账号看起来是独立的一台浏览器设备。
const accountDevices = new Map(); // key: DedeUserID -> { buvid3, buvid4, _uuid, ua }
try {
  if (PERSIST_COOKIES && persistedCookies.accounts) {
    for (const [uid, d] of Object.entries(persistedCookies.accounts)) {
      if (d && d.buvid3) accountDevices.set(uid, d);
    }
  }
} catch (e) { console.error("accounts 读取失败:", e.message); }

// 网页端 _uuid 格式：UUID v4 + 5 位数字 + "infoc" 后缀
function buildDeviceUuid() {
  const hex = "0123456789abcdef";
  const pick = (n) => Array.from({ length: n }, () => hex[Math.floor(Math.random() * 16)]).join("");
  const tail = String(Date.now() % 100000).padStart(5, "0");
  return `${pick(8)}-${pick(4)}-4${pick(3)}-8${pick(3)}-${pick(12)}${tail}infoc`;
}

// 随机桌面 Chrome UA（版本号在 124~138 之间浮动），避免所有账号共用同一固定 UA
function randomUA() {
  const major = 124 + Math.floor(Math.random() * 15);
  const build = Math.floor(Math.random() * 8999) + 1000;
  const patch = Math.floor(Math.random() * 90) + 10;
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.${build}.${patch} Safari/537.36`;
}

// 取一套全新设备指纹：finger/spi 给 buvid3/buvid4，首页 Set-Cookie 补齐 b_nut 等，
// _uuid 本地生成（上游不下发，网页端就是客户端本地生成的）。
async function fetchDeviceCookies() {
  const cookies = {};
  try {
    const r = await fetch("https://api.bilibili.com/x/frontend/finger/spi", {
      headers: COMMON_HEADERS,
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json();
    if (j.code === 0 && j.data) {
      if (j.data.b_3) cookies.buvid3 = j.data.b_3;
      if (j.data.b_4) cookies.buvid4 = j.data.b_4;
    }
  } catch {}
  try {
    const res = await fetch("https://www.bilibili.com/", {
      headers: COMMON_HEADERS,
      signal: AbortSignal.timeout(8000),
    });
    for (const c of extractSetCookies(res)) {
      const first = c.split(";")[0];
      const i = first.indexOf("=");
      if (i > 0) {
        const k = first.slice(0, i);
        if (!cookies[k]) cookies[k] = first.slice(i + 1);
      }
    }
  } catch {}
  cookies._uuid = buildDeviceUuid();
  return cookies;
}

// 按账号取（必要时生成）专属设备指纹。per-uid pending 去重：
// 同一个账号首次登录/首请求时会同时打多个上游接口，只取一次指纹。
const accountDevicesPending = new Map();
function getAccountDevice(uid) {
  if (!uid) return null;
  if (accountDevices.has(uid)) return accountDevices.get(uid);
  if (!accountDevicesPending.has(uid)) {
    const p = fetchDeviceCookies().then((device) => {
      accountDevicesPending.delete(uid);
      if (!device || !device.buvid3) return null; // 取值失败，下次再试
      device.ua = randomUA();
      accountDevices.set(uid, device);
      savePersistedCookies();
      return device;
    });
    accountDevicesPending.set(uid, p);
  }
  return accountDevicesPending.get(uid);
}

// 登录态说明：
// 凭证（SESSDATA / bili_jct / DedeUserID 等）由前端保存在 localStorage，
// 同时后端按设备 ID 持久化到 data/cookies.json，服务器重启后自动恢复。
const sessions = new Map();
const qrSessions = new Map();

function randomId(bytes = 24) {
  return crypto.randomBytes(bytes).toString("hex");
}

function parseCookieString(str) {
  const out = {};
  for (const part of String(str || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function cookieHeader(obj) {
  return Object.entries(obj || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function extractSetCookies(res) {
  if (typeof res.headers.getSetCookie === "function") {
    return res.headers.getSetCookie();
  }
  const one = res.headers.get("set-cookie");
  return one ? [one] : [];
}

function extractCookiesFromUrl(url) {
  try {
    const u = new URL(url);
    const names = ["DedeUserID", "DedeUserID__ckMd5", "SESSDATA", "bili_jct"];
    const result = {};
    for (const n of names) {
      const v = u.searchParams.get(n);
      if (v) result[n] = v;
    }
    return result;
  } catch {
    return {};
  }
}

async function followLoginTicket(url) {
  if (!url) return {};
  const r = await fetch(url, {
    redirect: "manual",
    headers: {
      ...COMMON_HEADERS,
      Referer: "https://passport.bilibili.com/",
    },
  });
  const cookies = {};
  for (const c of extractSetCookies(r)) {
    const first = c.split(";")[0];
    const i = first.indexOf("=");
    if (i > 0) cookies[first.slice(0, i)] = first.slice(i + 1);
  }
  return cookies;
}

// ---------------- 番剧高清：TV 端(aisee.tv 域)扫码登录 + App 播放接口 ----------------
// 背景：2026 起 B 站把番剧(PGC)高清下发绑定"浏览器完整运行时环境"（JS/TLS 指纹等），
// 后端用网页接口只能拿到 360P；App 端画质策略宽松（无浏览器风控），非大会员免费番通常 1080P。
// 方案：TV 端扫码拿 access_key（对齐 BBDown：auth_code 从 passport.snm0516.aisee.tv 申请，
// token 用 TV 版 appkey 签名验证，番剧播放走 api.snm0516.aisee.tv 域）。
// 注意：之前用 bilibili.com 主域申请 + HD 版签名 → 番剧一律 suee（无流），
// 原因就是"申请域/签名身份与 token 不匹配"；BBDown 用 aisee.tv 域 + TV 签名可正常拿番剧流。
const TV_APPKEY = "4409e2ce8ffd12b8";
const TV_APPSEC = "59b43e04ad6965f34319062b478f83dd";
const TV_MOBI_APP = "android_tv_yst";
const TV_UA = "Mozilla/5.0 (Linux; Android 11; TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.91 Mobile Safari/537.36";
const TV_PASSPORT_HOST = "https://passport.snm0516.aisee.tv"; // TV 端扫码申请域
const TV_API_HOST = "https://api.snm0516.aisee.tv";            // TV 端 API 域（番剧播放）

// App 签名：参数(含 appkey+ts)按 key 字母序排序 → k=v join(&) → 尾部拼 appsec → MD5。
// 参数值需 URL 编码（encodeURIComponent 语义，额外编码 !'()*），签名和发送都用同一份编码。
function encAppValue(v) {
  return encodeURIComponent(String(v)).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}
function appSign(params, appkey, appsec) {
  const p = { ...params, appkey, ts: Math.floor(Date.now() / 1000) };
  const qs = Object.keys(p).sort().map((k) => `${k}=${encAppValue(p[k])}`).join("&");
  return { ...p, sign: crypto.createHash("md5").update(qs + appsec).digest("hex") };
}

// 会话识别：登录凭证由前端通过 X-Bili-Cookie 请求头携带，
// 同时按 X-Device-Id 持久化到 data/cookies.json，服务器重启后自动恢复。
function getSession(req) {
  const deviceId = String(req.headers["x-device-id"] || "").trim();
  let raw = String(req.headers["x-bili-cookie"] || "").trim();
  // 前端没带 cookie 但后端有该设备的持久化记录，直接用
  if (!raw && deviceId && persistedCookies.devices[deviceId]) {
    raw = persistedCookies.devices[deviceId];
  }
  if (!raw) return null;
  const cookies = parseCookieString(raw);
  if (!cookies.SESSDATA) return null;
  // 有新 cookie 就更新持久化
  if (deviceId && req.headers["x-bili-cookie"]) {
    persistedCookies.devices[deviceId] = raw;
    savePersistedCookies();
  }
  return { cookies, user: null, createdAt: 0, lastSeen: 0 };
}

// 轻量 CSRF 防护：对改变状态的写接口校验 Origin/Referer 必须来自本站。
app.use((req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  const origin = req.headers.origin || req.headers.referer;
  if (!origin) return next(); // 非浏览器客户端（curl/脚本）不强制校验
  try {
    const u = new URL(origin);
    if (u.host === (req.headers.host || "")) return next();
  } catch {}
  res.status(403).json({ error: "拒绝跨站请求（Origin 不匹配）" });
});

// 公网访问口令：设置环境变量 ACCESS_TOKEN 后启用。
// 所有 /api/ 请求必须带 X-Access-Token 头（public/auth.js 自动附加），否则 403。
// 不设置时行为完全不变（局域网直用）。静态页面本身可公开访问，
// 敏感数据都在 /api/ 后面，口令挡住即可。
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || "";
app.use((req, res, next) => {
  if (!ACCESS_TOKEN) return next();
  if (req.path === "/api/config") return next(); // 前端用它探测是否需要口令
  if (req.path.startsWith("/api/") && req.get("X-Access-Token") !== ACCESS_TOKEN) {
    return res.status(403).json({ error: "访问口令错误" });
  }
  next();
});

// 前端 auth.js 探测用：返回本服务是否开启了访问口令
app.get("/api/config", (req, res) => {
  res.json({ authRequired: !!ACCESS_TOKEN });
});

function requireSession(req, res) {
  const session = getSession(req);
  if (!session || !session.cookies.SESSDATA) {
    res.status(401).json({ code: -101, error: "请先登录 B 站账号" });
    return null;
  }
  return session;
}

// 直播弹幕 WebSocket 不能自定义 header，前端把 B 站 cookie 塞进 URL query
// 在公网下会明文泄露（还会进平台访问日志）。改为：前端先调 /api/session/keep
// 把 cookie 存进这个内存缓存（短 TTL），WS 连接只带 device_id，服务端按 id 取回。
const wssCookieCache = new Map(); // deviceId -> { cookie, expires }
const WSS_COOKIE_TTL = 60 * 60 * 1000; // 1 小时，随请求续期
function getCachedWssCookie(deviceId) {
  if (!deviceId) return "";
  const hit = wssCookieCache.get(deviceId);
  if (hit && hit.expires > Date.now()) return hit.cookie;
  wssCookieCache.delete(deviceId);
  return "";
}

// 前端在建立直播弹幕 WS 前调用：把当前设备的 B 站 cookie 缓存到内存
app.post("/api/session/keep", (req, res) => {
  const deviceId = String(req.headers["x-device-id"] || "").trim();
  const raw = String(req.headers["x-bili-cookie"] || "").trim();
  if (!deviceId || !raw) return res.status(400).json({ error: "缺少设备或会话信息" });
  if (!parseCookieString(raw).SESSDATA) return res.status(400).json({ error: "无效会话" });
  wssCookieCache.set(deviceId, { cookie: raw, expires: Date.now() + WSS_COOKIE_TTL });
  res.json({ ok: true });
});

async function biliFetch(url, options = {}, session = null) {
  const headers = {
    ...COMMON_HEADERS,
    ...(options.headers || {}),
  };

  // B 站风控：写操作（点赞/投币/收藏/评论/弹幕/关注）缺 Origin 时容易被上游
  // 判定"不是浏览器发的"，概率性 -352。这里统一给 POST 补上 Origin 与 Referer，
  // 个别已经自定义的（直播/动态域）不会被覆盖。
  const isPost = (options.method || "GET").toUpperCase() === "POST";
  if (isPost) {
    headers.Origin = headers.Origin || "https://www.bilibili.com";
    headers.Referer = headers.Referer || COMMON_HEADERS.Referer;
  }

  let cookieStr = "";
  if (session?.cookies) {
    // 关键：登录会话里只有 SESSDATA/bili_jct/DedeUserID，buvid3 可能缺/可能是旧共享指纹。
    // 2026 起 B 站对点赞/投币/收藏写接口做概率性风控，缺 buvid3 会随机 -352，
    // 表现为"有时候能点，有时候不行"。
    // 风控优化：按 DedeUserID 为每个账号分配独立设备指纹（buvid3/buvid4/_uuid）+ 随机 UA，
    // 覆盖前端带回来的旧共享指纹，让每个账号在上游看来是独立的一台浏览器设备。
    const uid = session.cookies.DedeUserID;
    let accountDevice = null;
    if (uid) {
      try { accountDevice = await getAccountDevice(uid); } catch {}
    }
    if (accountDevice) {
      const { ua, ...deviceCookies } = accountDevice;
      cookieStr = cookieHeader({ ...session.cookies, ...deviceCookies }); // 专属指纹优先，登录三件套保留
      if (ua) headers["User-Agent"] = ua;
    } else {
      // 专属指纹暂不可用：退回匿名侧基础 cookie + 登录凭据合并
      if (!cachedCookie) {
        try { await ensureCookie(); } catch {}
      }
      const base = parseCookieString(cachedCookie || "");
      const merged = { ...base, ...session.cookies };
      cookieStr = cookieHeader(merged);
    }
  } else {
    // 匿名请求也需要 buvid3，否则直播/搜索等接口会 -352。ensureCookie 内部有缓存。
    if (!cachedCookie) {
      try { await ensureCookie(); } catch {}
    }
    cookieStr = cachedCookie;
  }

  if (cookieStr) headers.Cookie = cookieStr;
  // 关键：手机后端网络抖动时 fetch 默认永不超时，前端会干等几十秒。
  // 统一 15s 超时，挂了就快速失败让前端降级/重试，而不是死等。
  const started = Date.now();
  try {
    return await fetch(url, { ...options, headers, signal: AbortSignal.timeout(15000) });
  } catch (e) {
    throw e;
  }
}

// 风控退避重试：命中 -352/-412/-509 时刷新 bili_ticket 再试一次。
// 只重试一次，频繁重试反而会加深惩罚；两次都失败就交给上层走 DURL 兜底。
async function biliFetchJsonWithRetry(url, options = {}, session = null) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await biliFetch(url, options, session);
      if (r.ok) {
        const j = await r.json();
        if (![-352, -412, -509].includes(j.code)) return j;
        console.warn(`[风控] ${new URL(url).pathname} code=${j.code}，退避后重试`);
      } else {
        console.warn(`[风控] ${new URL(url).pathname} HTTP ${r.status}`);
      }
    } catch (e) {
      console.warn(`[风控] ${new URL(url).pathname} 请求异常: ${e.message}`);
    }
    if (attempt === 0) {
      await new Promise((res) => setTimeout(res, 900 + Math.floor(Math.random() * 700)));
      try {
        const t = await ensureBiliTicket(session, true);
        if (t && session?.cookies) session.cookies.bili_ticket = t;
      } catch (e) {}
    }
  }
  return null;
}

let ensureCookiePromise = null;
async function ensureCookie() {
  if (cachedCookie && Date.now() - cookieFetchedAt < COOKIE_TTL_MS) return cachedCookie;
  if (ensureCookiePromise) return ensureCookiePromise; // 并发去重：页面一打开同时发多个请求，只取一次指纹

  ensureCookiePromise = (async () => {
    const cookies = {};

    // 显式取设备指纹 buvid3/buvid4（2026 起 popular/series/one 等接口裸调会 -352）
    try {
      const r = await fetch("https://api.bilibili.com/x/frontend/finger/spi", {
        headers: COMMON_HEADERS,
        signal: AbortSignal.timeout(8000),
      });
      const j = await r.json();
      if (j.code === 0 && j.data) {
        if (j.data.b_3) cookies.buvid3 = j.data.b_3;
        if (j.data.b_4) cookies.buvid4 = j.data.b_4;
      }
    } catch {}

    // 再访问首页补齐其它基础 cookie（b_nut 等），已有的不覆盖。
    // 首页 HTML 很大，单独 8s 超时，拖慢不超过这个数。
    try {
      const res = await fetch("https://www.bilibili.com/", {
        headers: COMMON_HEADERS,
        signal: AbortSignal.timeout(8000),
      });
      for (const c of extractSetCookies(res)) {
        const first = c.split(";")[0];
        const i = first.indexOf("=");
        if (i > 0) {
          const k = first.slice(0, i);
          if (!cookies[k]) cookies[k] = first.slice(i + 1);
        }
      }
    } catch {}

    cachedCookie = cookieHeader(cookies);
    cookieFetchedAt = Date.now();
    savePersistedCookies();
    return cachedCookie;
  })().finally(() => { ensureCookiePromise = null; });

  return ensureCookiePromise;
}

// ----------------------------- WBI -----------------------------
const MIXIN_KEY_ENC_TAB = [
  46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,
  27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,
  37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,
  22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52
];

let wbiKeyCache = { mixin: "", expires: 0 };

function getKeyFromUrl(url) {
  const m = String(url || "").match(/\/([^/]+?)(?:\.png|\.jpg|\.webp)?$/);
  return m ? m[1] : "";
}

async function getWbiMixinKey(session) {
  if (wbiKeyCache.mixin && Date.now() < wbiKeyCache.expires) {
    return wbiKeyCache.mixin;
  }
  const r = await biliFetch("https://api.bilibili.com/x/web-interface/nav", {}, session);
  const j = await r.json();
  const img = j.data?.wbi_img?.img_url || "";
  const sub = j.data?.wbi_img?.sub_url || "";
  const raw = getKeyFromUrl(img) + getKeyFromUrl(sub);
  let mixin = "";
  for (const i of MIXIN_KEY_ENC_TAB) mixin += raw[i] || "";
  wbiKeyCache = { mixin: mixin.slice(0, 32), expires: Date.now() + 24 * 3600 * 1000 };
  return wbiKeyCache.mixin;
}

async function signWbi(params, session) {
  const mixin = await getWbiMixinKey(session);
  const p = { ...params, wts: Math.floor(Date.now() / 1000) };
  const query = Object.keys(p)
    .sort()
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(String(p[k]).replace(/[!'()*]/g, ""))}`)
    .join("&");
  p.w_rid = crypto.createHash("md5").update(query + mixin).digest("hex");
  return p;
}

// ----------------------------- 通用数据转换 -----------------------------
function sanitizeTitle(raw) {
  if (!raw) return "";
  return String(raw)
    .replace(/<em class="keyword">/g, "@@EM_OPEN@@")
    .replace(/<\/em>/g, "@@EM_CLOSE@@")
    .replace(/<[^>]+>/g, "")
    .replace(/@@EM_OPEN@@/g, '<em class="keyword">')
    .replace(/@@EM_CLOSE@@/g, "</em>");
}

// 从专栏页 HTML 里取出 __INITIAL_STATE__（新版专栏实际是 opus 详情结构）
function extractReadInitialState(html) {
  const m = String(html || "").match(/(?:window\.)?__INITIAL_STATE__\s*=\s*/);
  if (!m) return null;
  const start = m.index + m[0].length;
  let depth = 0, inStr = false, esc = false, end = -1;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  if (end < 0) return null;
  try { return JSON.parse(html.slice(start, end)); } catch { return null; }
}

function normalizeVideo(item) {
  return {
    bvid: item.bvid || item.bv_id || "",
    aid: item.aid || item.id || item.arc?.aid || null,
    title: sanitizeTitle(item.title || item.arc?.title || ""),
    author: item.owner?.name || item.upper?.name || item.author || "",
    pic: (item.pic || item.cover || item.arc?.pic || "").startsWith("//")
      ? `https:${item.pic || item.cover || item.arc?.pic}`
      : (item.pic || item.cover || item.arc?.pic || ""),
    play: item.stat?.view ?? item.cnt_info?.play ?? item.play ?? null,
    danmaku: item.stat?.danmaku ?? item.cnt_info?.danmaku ?? item.danmaku ?? null,
    duration: item.duration || item.arc?.duration || 0,
    pubdate: item.pubdate || item.ctime || item.arc?.pubdate || 0,
    description: item.desc || item.description || item.arc?.desc || "",
  };
}

// 历史记录 cursor 版条目转换。business 可能是 archive / live / article / pgc，
// 只有 archive 才有完整的 bvid/aid/cid；其它类型用 oid 兜底（只供展示，不可直接播放）。
function normalizeHistoryItem(item) {
  const h = item.history || {};
  const business = h.business || "archive";
  const pic = item.cover || "";
  return {
    bvid: h.bvid || "",
    aid: h.aid || h.oid || null,
    cid: h.cid || 0,
    // 分P信息：多P视频续播时要还原到上次看的那个P（参考 pilipawa）
    page: h.page || 1,
    part: h.part || "",
    title: sanitizeTitle(item.title || ""),
    author: item.author_name || item.author || "",
    pic: pic.startsWith("//") ? `https:${pic}` : pic,
    play: null,          // cursor 版不返回播放量
    danmaku: null,
    duration: item.duration || 0,
    pubdate: item.view_at || 0,
    description: item.show_title || item.new_desc || "",
    business,
    // ⚠ progress 是 item 顶层字段（history 子对象里没有，读 h.progress 恒为 undefined）：
    // 看到第几秒，-1 = 已看完。之前误读成 h.progress 导致进度条不显示、续播参数不生效。
    progress: item.progress ?? -1,
    viewAt: item.view_at || 0,
  };
}

// ----------------------------- 登录：Web QR -----------------------------
app.get("/api/auth/qr", async (req, res) => {
  try {
    const r = await fetch("https://passport.bilibili.com/x/passport-login/web/qrcode/generate", {
      headers: COMMON_HEADERS,
    });
    const j = await r.json();
    if (j.code !== 0 || !j.data?.qrcode_key) {
      return res.status(502).json({ error: j.message || "二维码生成失败" });
    }
    const loginId = randomId(16);
    qrSessions.set(loginId, {
      qrcodeKey: j.data.qrcode_key,
      createdAt: Date.now(),
    });
    const qr = await QRCode.toDataURL(j.data.url, {
      width: 280,
      margin: 2,
      errorCorrectionLevel: "M",
    });
    res.json({ login_id: loginId, url: j.data.url, qr, expires_in: 180 });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "登录二维码获取失败" });
  }
});

app.get("/api/auth/poll", async (req, res) => {
  const loginId = String(req.query.login_id || "");
  const qr = qrSessions.get(loginId);
  if (!qr) return res.status(400).json({ error: "登录二维码不存在或已过期" });
  if (Date.now() - qr.createdAt > 180000) {
    qrSessions.delete(loginId);
    return res.json({ status: "expired", message: "二维码已过期" });
  }

  try {
    const r = await fetch(
      `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(qr.qrcodeKey)}`,
      { headers: COMMON_HEADERS }
    );
    const j = await r.json();
    const state = j.data?.code;

    if (state === 86101) return res.json({ status: "waiting", message: "等待扫码" });
    if (state === 86090) return res.json({ status: "scanned", message: "已扫码，请在手机上确认" });
    if (state === 86038) {
      qrSessions.delete(loginId);
      return res.json({ status: "expired", message: "二维码已过期" });
    }
    if (state !== 0) return res.json({ status: "waiting", message: j.data?.message || "等待登录" });

// 关键修复：凭据随本次 poll 响应的 Set-Cookie 下发，不是从 data.url 解析。
const cookies = {};
for (const raw of extractSetCookies(r)) {
  const first = raw.split(";")[0];
  const i = first.indexOf("=");
  if (i <= 0) continue;
  const k = first.slice(0, i).trim();
  let v = first.slice(i + 1).trim();
  // B 站下发的 SESSDATA 等值经过 URL 编码（含 %2C 等），必须解码后再用。
  if (/%[0-9A-Fa-f]{2}/.test(v)) {
    try { v = decodeURIComponent(v); } catch {}
  }
  cookies[k] = v;
}

// 兜底（个别反代会剥掉 Set-Cookie）：从 data.url / crossDomain ticket 补齐。
if (!cookies.SESSDATA) {
  const fromUrl = extractCookiesFromUrl(j.data?.url || "");
  for (const [k, v] of Object.entries(fromUrl)) if (!cookies[k]) cookies[k] = v;
}
if (!cookies.SESSDATA && j.data?.url) {
  const followed = await followLoginTicket(j.data.url);
  for (const [k, v] of Object.entries(followed)) if (!cookies[k]) cookies[k] = v;
}

if (!cookies.SESSDATA) {
      qrSessions.delete(loginId);
      return res.status(502).json({
        status: "error",
        message: "登录成功但没有取得 SESSDATA，请重新扫码",
      });
    }
    // buvid3 一并交给前端存 localStorage，之后随 X-Bili-Cookie 整串带回。
    // 风控优化：优先给这个账号取一套全新独立设备指纹（含 _uuid），
    // 不再共用匿名侧那套全局 buvid3（多账号共用一个指纹 = 上游眼中的批量操作机器）。
    if (!cookies.buvid3) {
      try {
        const device = await getAccountDevice(cookies.DedeUserID);
        if (device) {
          if (!cookies.buvid3) cookies.buvid3 = device.buvid3;
          if (!cookies.buvid4) cookies.buvid4 = device.buvid4;
          if (!cookies._uuid) cookies._uuid = device._uuid;
        } else {
          // 取指纹失败时兜底：先用匿名侧指纹保证写接口不 -352
          if (!cachedCookie) await ensureCookie();
          const base = parseCookieString(cachedCookie || "");
          if (base.buvid3) cookies.buvid3 = base.buvid3;
        }
      } catch {}
    }
    qrSessions.delete(loginId);

    // 登录后立即验证并拿到用户信息（用刚拿到的 cookies 临时拼一个 session）。
    const userRes = await biliFetch("https://api.bilibili.com/x/web-interface/nav", {}, { cookies });
    const userJson = await userRes.json();

    // 关键：把完整 cookies 原样返回给前端，由前端存 localStorage。
    // 服务端不再保存任何登录态、不写 data/ 文件。
    res.json({
      status: "success",
      cookies, // 前端存 localStorage，之后每个请求用 X-Bili-Cookie 头带回
      user: {
        mid: userJson.data?.mid,
        uname: userJson.data?.uname,
        face: userJson.data?.face,
        vipStatus: userJson.data?.vipStatus,
      },
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ status: "error", message: "登录轮询失败" });
  }
});

// ---------------- App（TV 端扫码）登录：给番剧高清用 ----------------
// 前端拿 dataURL 二维码展示，轮询通过后把 access_token 等存进 localStorage（bili_app_tokens），
// 播放番剧时随 X-Bili-Access-Key 头带回。access_key 有效期 180 天。
app.get("/api/app-login/qr", async (req, res) => {
  try {
    // BBDown 式 TV 登录：local_id 用随机设备 ID（不再固定 0），poll 必须沿用同一个
    const localId = randomId(20);
    const params = appSign({ local_id: localId }, TV_APPKEY, TV_APPSEC);
    const body = Object.keys(params).sort().map((k) => `${k}=${encAppValue(params[k])}`).join("&");
    const r = await fetch(`${TV_PASSPORT_HOST}/x/passport-tv-login/qrcode/auth_code`, {
      method: "POST",
      headers: { ...COMMON_HEADERS, "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(10000),
    });
    const j = await r.json();
    if (j.code !== 0 || !j.data?.auth_code) {
      return res.status(502).json({ error: j.message || "二维码生成失败" });
    }
    const loginId = randomId(16);
    qrSessions.set(loginId, { authCode: j.data.auth_code, localId, createdAt: Date.now() });
    const qr = await QRCode.toDataURL(j.data.url, {
      width: 280,
      margin: 2,
      errorCorrectionLevel: "M",
    });
    res.json({ login_id: loginId, url: j.data.url, qr, expires_in: 180 });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "App 登录二维码获取失败" });
  }
});

app.get("/api/app-login/poll", async (req, res) => {
  const loginId = String(req.query.login_id || "");
  const qr = qrSessions.get(loginId);
  if (!qr) return res.status(400).json({ error: "登录二维码不存在或已过期" });
  if (Date.now() - qr.createdAt > 180000) {
    qrSessions.delete(loginId);
    return res.json({ status: "expired", message: "二维码已过期" });
  }
  try {
    const params = appSign({ auth_code: qr.authCode, local_id: qr.localId }, TV_APPKEY, TV_APPSEC);
    const body = Object.keys(params).sort().map((k) => `${k}=${encAppValue(params[k])}`).join("&");
    const r = await fetch("https://passport.bilibili.com/x/passport-tv-login/qrcode/poll", {
      method: "POST",
      headers: { ...COMMON_HEADERS, "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(10000),
    });
    const j = await r.json();
    // TV 轮询状态码在根 code：0=成功 86038=失效 86039=尚未确认 86090=已扫码未确认
    if (j.code !== 0) {
      if (j.code === 86038) {
        qrSessions.delete(loginId);
        return res.json({ status: "expired", message: "二维码已过期" });
      }
      if (j.code === 86090) return res.json({ status: "scanned", message: "已扫码，请在手机上确认" });
      return res.json({ status: "waiting", message: j.message || "等待登录" });
    }
    const d = j.data || {};
    if (!d.access_token) {
      qrSessions.delete(loginId);
      return res.status(502).json({ status: "error", message: "登录成功但没有取得 access_token" });
    }
    qrSessions.delete(loginId);
    res.json({
      status: "success",
      token: {
        mid: d.mid,
        access_token: d.access_token,
        refresh_token: d.refresh_token,
        expires_in: d.expires_in,
      },
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ status: "error", message: "网络请求失败" });
  }
});

// App 登录态验证：两步判定。
// 1) oauth2/info（TV 版 appkey 签名）验证 token 真伪（假/过期 token 返回非 0，真 token 返回 code=0+账号信息）
// 2) pgc/player/api/playurl 实测番剧有没有流（suee = 无流）
// 注意：pgc playurl 对无效 token 也返回 suee（不报 -663），所以必须靠 oauth2/info 区分"token 无效"与"番剧无流"。
app.get("/api/app-login/status", async (req, res) => {
  const accessKey = String(req.get("X-Bili-Access-Key") || "").trim();
  if (!accessKey) return res.json({ logged_in: false, message: "未提供 token" });
  try {
    // 1) token 真伪
    let tokenOk = false;
    let mid = 0, uname = "";
    let oauthCode = null;
    try {
      const p1 = appSign({ access_token: accessKey }, TV_APPKEY, TV_APPSEC);
      const q1 = Object.keys(p1).sort().map((k) => `${k}=${encAppValue(p1[k])}`).join("&");
      const r1 = await fetch(`https://passport.bilibili.com/x/passport-login/oauth2/info?${q1}`, {
        headers: { ...COMMON_HEADERS, "User-Agent": TV_UA },
        signal: AbortSignal.timeout(10000),
      });
      const j1 = await r1.json();
      oauthCode = j1.code;
      if (j1.code === 0 && j1.data) {
        tokenOk = true;
        mid = j1.data.mid || 0;
        uname = j1.data.uname || "";
      }
    } catch (e) { oauthCode = "net:" + e.message; }
    if (!tokenOk) {
      return res.json({ logged_in: false, code: oauthCode, message: `token 无效（oauth2 code=${oauthCode}）` });
    }

    // 2) 番剧流实测（默认《珈百璃的堕落》EP1）
    const epId = parseInt(req.query.ep, 10) || 98615;
    const params = appSign({
      cid: "898312977",
      ep_id: String(epId),
      fnval: "16",
      fnver: "0",
      fourk: "1",
      mobi_app: TV_MOBI_APP,
      otype: "json",
      platform: "android",
      qn: "80",
      access_key: accessKey,
    }, TV_APPKEY, TV_APPSEC);
    const qs = Object.keys(params).sort().map((k) => `${k}=${encAppValue(params[k])}`).join("&");
    const pr = await fetch(`${TV_API_HOST}/pgc/player/api/playurl?${qs}`, {
      headers: { ...COMMON_HEADERS, "User-Agent": TV_UA, Referer: "https://www.bilibili.com/" },
      signal: AbortSignal.timeout(15000),
    });
    const pj = await pr.json();
    console.log(`[app-status] oauth=${oauthCode} token=${String(accessKey).slice(0, 6)}... play_code=${pj.code} result=${pj.result?.result || (pj.result?.durl ? "has-durl" : (pj.result?.dash ? "has-dash" : "suee?"))}`);
    if (pj.code !== 0) {
      return res.json({ logged_in: true, appValid: true, playError: pj.code, message: `token 有效，但番剧接口报错（code=${pj.code}）` });
    }
    const d = pj.result || pj.data || {};
    if (!d.durl?.length && !d.dash?.video?.length) {
      return res.json({ logged_in: true, appValid: true, noStream: true, message: `token 有效（${uname || mid}），但该番 TV 端无流(suee)` });
    }
    return res.json({
      logged_in: true,
      appValid: true,
      mid,
      uname,
      quality: d.quality,
      accept_quality: d.accept_quality || [],
      accept_description: d.accept_description || [],
      message: `token 有效（${uname || mid}），番剧可播放`,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 粉丝数/关注数：参考 WristBilibili 的 UP 主关系统计接口。
async function fetchRelationStat(mid, session) {
  if (!mid) return { follower: null, following: null };
  try {
    const u = new URL("https://api.bilibili.com/x/relation/stat");
    u.searchParams.set("vmid", String(mid));
    const r = await biliFetch(u.toString(), {}, session);
    const j = await r.json();
    if (j.code !== 0 || !j.data) return { follower: null, following: null };
    return { follower: j.data.follower ?? null, following: j.data.following ?? null };
  } catch {
    return { follower: null, following: null };
  }
}

app.get("/api/me", async (req, res) => {
  const session = getSession(req);
  if (!session) return res.json({ loggedIn: false });
  try {
    const r = await biliFetch("https://api.bilibili.com/x/web-interface/nav", {}, session);
    const j = await r.json();
    if (j.code === -101) {
      return res.json({ loggedIn: false });
    }
    session.user = j.data || null;
    const relation = await fetchRelationStat(j.data?.mid, session);
    res.json({
      loggedIn: true,
      user: {
        mid: j.data?.mid,
        uname: j.data?.uname,
        face: j.data?.face,
        coin: j.data?.money,
        level: j.data?.level_info?.current_level,
        // 等级经验（nav 接口才有）：current_min 本级起点 / current_exp 当前经验 / next_exp 升下一级所需
        levelExp: {
          min: j.data?.level_info?.current_min ?? null,
          current: j.data?.level_info?.current_exp ?? null,
          next: j.data?.level_info?.next_exp ?? null,
        },
        vipStatus: j.data?.vipStatus,
        follower: relation.follower,
        following: relation.following,
      },
    });
  } catch {
    res.json({ loggedIn: false });
  }
});

app.post("/api/logout", async (req, res) => {
  // 凭证来自前端 X-Bili-Cookie 头，服务端无状态；调 B 站登出后前端清掉 localStorage 即可。
  const session = getSession(req);
  if (session?.cookies?.bili_jct) {
    try {
      await biliFetch("https://passport.bilibili.com/x/passport-login/web/logout", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `biliCSRF=${encodeURIComponent(session.cookies.bili_jct || "")}`,
      }, session);
    } catch {}
  }
  res.json({ ok: true });
});

// ----------------------------- 搜索 -----------------------------
const VALID_ORDERS = new Set(["", "totalrank", "click", "pubdate", "dm", "stow", "scores"]);

app.get("/api/search", async (req, res) => {
  const keyword = String(req.query.keyword || "").trim();
  const page = parseInt(req.query.page, 10) || 1;
  let order = String(req.query.order || "").trim();
  if (!VALID_ORDERS.has(order)) order = "";
  if (!keyword) return res.status(400).json({ error: "缺少 keyword 参数" });

  try {
    const cookie = await ensureCookie();
    const url = new URL("https://api.bilibili.com/x/web-interface/search/type");
    url.searchParams.set("keyword", keyword);
    url.searchParams.set("search_type", "video");
    url.searchParams.set("page", String(page));
    if (order) url.searchParams.set("order", order);

    const r = await fetch(url, { headers: { ...COMMON_HEADERS, Cookie: cookie } });
    const data = await r.json();
    if (data.code !== 0) return res.status(502).json({ error: `B站接口返回错误: ${data.message || data.code}` });

    res.json({
      total: data.data?.numResults || 0,
      totalPages: data.data?.numPages || 1,
      page,
      list: (data.data?.result || []).map(normalizeVideo),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "代理请求失败，请稍后重试" });
  }
});

// UP 主搜索：search_type=bili_user。字段名沿用 B 站原始返回（upic/usign）。
app.get("/api/search/users", async (req, res) => {
  const keyword = String(req.query.keyword || "").trim();
  const page = parseInt(req.query.page, 10) || 1;
  if (!keyword) return res.status(400).json({ error: "缺少 keyword 参数" });

  try {
    const session = getSession(req);
    const cookie = await ensureCookie();
    const url = new URL("https://api.bilibili.com/x/web-interface/search/type");
    url.searchParams.set("keyword", keyword);
    url.searchParams.set("search_type", "bili_user");
    url.searchParams.set("page", String(page));

    const r = await biliFetch(url.toString(), { headers: { Cookie: cookie } }, session);
    const data = await r.json();
    if (data.code !== 0) return res.status(502).json({ error: `B站接口返回错误: ${data.message || data.code}` });

    const list = (data.data?.result || []).map((u) => ({
      mid: u.mid ?? null,
      uname: sanitizeTitle(u.uname || ""),
      face: (u.upic || "").startsWith("//") ? `https:${u.upic}` : (u.upic || ""),
      sign: sanitizeTitle(u.usign || ""),
      fans: u.fans ?? null,
      videos: u.videos ?? null,
      level: u.level ?? null,
    }));

    // 批量补直播状态，供 UP 卡片显示"直播中"角标
    const liveMap = await fetchLiveStatusByUids(list.map((u) => u.mid), session);
    for (const u of list) {
      const live = liveMap[String(u.mid)];
      u.liveStatus = live?.liveStatus ?? 0;
      u.roomId = live?.roomId ?? null;
    }

    res.json({ total: data.data?.numResults || 0, page, list });
  } catch (e) {
    res.status(500).json({ error: "代理请求失败，请稍后重试" });
  }
});

// 番剧搜索：search_type=media_bangumi
app.get("/api/search/anime", async (req, res) => {
  const keyword = String(req.query.keyword || "").trim();
  if (!keyword) return res.status(400).json({ error: "缺少 keyword" });
  try {
    const session = getSession(req);
    const cookie = await ensureCookie();
    const signed = await signWbi({
      keyword,
      search_type: "media_bangumi",
      page: "1",
    }, session);
    const qs = new URLSearchParams(signed).toString();
    const r = await biliFetch(`https://api.bilibili.com/x/web-interface/search/type?${qs}`, { headers: { Cookie: cookie } }, session);
    const data = await r.json();
    if (data.code !== 0) return res.json({ list: [] });
    const list = (data.data?.result || []).slice(0, 10).map((a) => {
      const eps = Array.isArray(a.eps) ? a.eps : [];
      const firstEp = eps[0] || {};
      return {
        title: sanitizeTitle(a.title || ""),
        cover: (a.cover || "").startsWith("//") ? `https:${a.cover}` : (a.cover || ""),
        mediaId: a.media_id ?? a.season_id ?? null,
        indexShow: a.index_show || "",
        styles: Array.isArray(a.styles) ? a.styles.join(" / ") : (a.styles || ""),
        score: a.media_score?.score || "",
        epId: firstEp.id || null,
      };
    });
    res.json({ list });
  } catch (e) {
    res.json({ list: [] });
  }
});

// 电影/影视搜索：search_type=media_ft。结果里 eps 可能为 null，
// 但 url 通常是 bangumi/play/epXXXX，优先从 eps[0].id 或 url 里取 ep_id。
// ----------------------------- 搜索联想 / 热门搜索 -----------------------------
// 浏览器直连 s.search.bilibili.com 会被跨域 + Referer 风控挡掉，统一走服务端转发。
const SUGGEST_HOST = "https://s.search.bilibili.com";
const SEARCH_REFERER = { Referer: "https://search.bilibili.com/" };

app.get("/api/search/suggest", async (req, res) => {
  const term = String(req.query.term || "").trim().slice(0, 60);
  if (!term) return res.json({ list: [] });
  const session = getSession(req);
  const out = new Set();
  // 主接口：官网搜索框实际调用的 x/web-interface/suggest（带 wbi 签名）。
  // 它的返回顺序就是官网那套「热度 / 登录态个性化」排序，这里原样转发，不自己重排。
  try {
    const signed = await signWbi({ term, highlight: "0", spmid: "333.1007", web_location: "333.1007" }, session);
    const u = "https://api.bilibili.com/x/web-interface/suggest?" + new URLSearchParams(signed).toString();
    const j = await (await biliFetch(u, { headers: { Referer: "https://www.bilibili.com/" } }, session)).json();
    for (const t of (j?.data?.tag || [])) {
      const v = String(t.value || t.name || "").trim();
      if (v) out.add(v);
    }
  } catch (e) {
    console.warn("[suggest] 官网接口失败:", e.message);
  }
  // 兜底：s.search.bilibili.com 的老联想接口
  if (!out.size) {
    try {
      const u = new URL(`${SUGGEST_HOST}/main/suggest`);
      u.searchParams.set("term", term);
      u.searchParams.set("main_ver", "v1");
      u.searchParams.set("highlight", term);
      const j = await (await biliFetch(u.toString(), { headers: SEARCH_REFERER }, session)).json();
      for (const t of (j?.result?.tag || [])) {
        const v = String(t.value || t.name || "").trim();
        if (v) out.add(v);
      }
    } catch (e) {}
  }
  res.json({ list: [...out].slice(0, 10) });
});

app.get("/api/search/hot", async (req, res) => {
  const session = getSession(req);
  const list = [];
  try {
    const u = new URL(`${SUGGEST_HOST}/main/hotword`);
    u.searchParams.set("main_ver", "v1");
    u.searchParams.set("search_type", "video");
    const j = await (await biliFetch(u.toString(), { headers: SEARCH_REFERER }, session)).json();
    for (const it of (j?.list || [])) {
      const kw = String(it?.keyword || "").trim();
      if (kw) list.push({ keyword: kw, show: String(it.show_name || kw) });
    }
  } catch (e) {
    console.warn("[hot] 主接口失败:", e.message);
  }
  if (!list.length) {
    try {
      const u = new URL("https://api.bilibili.com/x/web-interface/search/square");
      u.searchParams.set("limit", "12");
      const j = await (await biliFetch(u.toString(), { headers: SEARCH_REFERER }, session)).json();
      for (const it of (j?.data?.trending?.list || [])) {
        const kw = String(it?.keyword || "").trim();
        if (kw) list.push({ keyword: kw, show: String(it.show_name || kw) });
      }
    } catch (e) {}
  }
  res.json({ list: list.slice(0, 12) });
});

app.get("/api/search/movies", async (req, res) => {
  const keyword = String(req.query.keyword || "").trim();
  if (!keyword) return res.status(400).json({ error: "缺少 keyword" });
  try {
    const session = getSession(req);
    const cookie = await ensureCookie();
    const signed = await signWbi({
      keyword,
      search_type: "media_ft",
      page: "1",
    }, session);
    const qs = new URLSearchParams(signed).toString();
    const r = await biliFetch(`https://api.bilibili.com/x/web-interface/search/type?${qs}`, {
      headers: { Cookie: cookie },
    }, session);
    const data = await r.json();
    if (data.code !== 0) return res.json({ list: [] });

    const list = (data.data?.result || []).slice(0, 10).map((a) => {
      const eps = Array.isArray(a.eps) ? a.eps : [];
      const firstEp = eps[0] || {};
      let epId = firstEp.id || null;
      if (!epId) {
        const m = String(a.url || a.goto_url || "").match(/\/ep(\d+)/);
        if (m) epId = Number(m[1]);
      }
      return {
        title: sanitizeTitle(a.title || ""),
        cover: (a.cover || "").startsWith("//") ? `https:${a.cover}` : (a.cover || ""),
        mediaId: a.media_id ?? null,
        seasonId: a.season_id ?? a.pgc_season_id ?? null,
        indexShow: a.index_show || "",
        styles: Array.isArray(a.styles) ? a.styles.join(" / ") : (a.styles || ""),
        areas: a.areas || "",
        score: a.media_score?.score || "",
        epId,
        url: a.goto_url || a.url || "",
      };
    });
    res.json({ list });
  } catch (e) {
    console.error("电影搜索失败:", e.message);
    res.json({ list: [] });
  }
});

// 电影只给 season_id 时，取第一集 ep_id 再进播放器
app.get("/api/season2ep", async (req, res) => {
  const seasonId = parseInt(req.query.season_id, 10) || 0;
  if (!seasonId) return res.status(400).json({ error: "缺少 season_id" });
  try {
    const session = getSession(req);
    const cookie = await ensureCookie();
    const r = await biliFetch(`https://api.bilibili.com/pgc/view/web/season?season_id=${seasonId}`, {
      headers: { Cookie: cookie },
    }, session);
    const j = await r.json();
    const eps = j.result?.episodes || [];
    const first = eps.find((e) => e.id) || null;
    if (!first) return res.status(404).json({ error: "没有找到可播放的分集" });
    res.json({
      epId: first.id,
      bvid: first.bvid || "",
      title: j.result?.title || "",
      episodes: eps.map((e) => ({ epId: e.id, bvid: e.bvid || "", title: e.title || "", longTitle: e.long_title || "" })),
    });
  } catch (e) {
    res.status(502).json({ error: e.message || "获取电影分集失败" });
  }
});

// 图文（专栏）搜索：search_type=article，需 WBI 签名；返回卡片需要的字段
app.get("/api/search/articles", async (req, res) => {
  const keyword = String(req.query.keyword || "").trim();
  const page = parseInt(req.query.page, 10) || 1;
  if (!keyword) return res.status(400).json({ error: "缺少 keyword 参数" });

  try {
    const session = getSession(req);
    const cookie = await ensureCookie();
    const signed = await signWbi({
      keyword,
      search_type: "article",
      page: String(page),
    }, session);
    const qs = new URLSearchParams(signed).toString();
    const r = await biliFetch(`https://api.bilibili.com/x/web-interface/search/type?${qs}`, {
      headers: { Cookie: cookie, Referer: `https://search.bilibili.com/article?keyword=${encodeURIComponent(keyword)}` },
    }, session);
    const data = await r.json();
    if (data.code !== 0) return res.status(502).json({ error: `B站接口返回错误: ${data.message || data.code}` });

    const list = (data.data?.result || []).map((a) => {
      const imgs = Array.isArray(a.image_urls) ? a.image_urls : [];
      let cover = imgs[0] || a.banner_url || "";
      if (cover.startsWith("//")) cover = `https:${cover}`;
      return {
        id: a.id ?? null,
        title: sanitizeTitle(a.title || ""),
        author: a.author || "",
        mid: a.mid ?? null,
        cover,
        view: a.view ?? null,
        like: a.like ?? null,
        reply: a.reply ?? null,
        pubdate: a.pubdate || a.pub_time || 0,
        category: a.category_name || "",
      };
    }).filter((a) => a.id);

    res.json({
      total: data.data?.numResults || 0,
      totalPages: data.data?.numPages || 1,
      page,
      list,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "代理请求失败，请稍后重试" });
  }
});

// 专栏 cvid -> 动态 id。
// 图文搜索返回的是专栏 cvid（read/cv{id}），而站内 opus 页用的是动态 id；
// x/article/view 的 dyn_id_str 就是它，之后前端继续走 /api/opus 渲染。
// 上游对 article/view 限频较严，这里做 6 小时内存缓存，失败再退回专栏页 SSR 解析。
const articleIdCache = new Map(); // cvid -> { opusId, at }
const ARTICLE_ID_TTL = 6 * 3600 * 1000;

app.get("/api/article", async (req, res) => {
  const id = String(req.query.id || "").trim();
  if (!/^\d{1,20}$/.test(id)) return res.status(400).json({ error: "缺少或无效的图文 id" });
  const url = `https://www.bilibili.com/read/cv${id}`;

  const hit = articleIdCache.get(id);
  if (hit && Date.now() - hit.at < ARTICLE_ID_TTL) {
    return res.json({ opusId: hit.opusId, url });
  }

  // 首选接口：article/view 直接给出 dyn_id_str（即 opus 详情接口要的 id）
  try {
    const session = getSession(req);
    const cookie = await ensureCookie();
    const r = await biliFetch(`https://api.bilibili.com/x/article/view?id=${id}`, {
      headers: { Cookie: cookie, Referer: url },
    }, session);
    const j = await r.json();
    const opusId = String(j.data?.dyn_id_str || j.data?.opus?.opus_id || "");
    if (j.code === 0 && /^\d{1,20}$/.test(opusId)) {
      articleIdCache.set(id, { opusId, at: Date.now() });
      return res.json({ opusId, url });
    }
  } catch (e) { /* 交给下面的 SSR 兜底 */ }

  // 兜底：专栏页 SSR 时会被重定向到 /opus/{id}，或页面里带 __INITIAL_STATE__.id。
  // 上游按请求概率返回 SPA 壳（约一半），所以重试几次；必须完全匿名请求
  // （带 Cookie 一定返回没有 __INITIAL_STATE__ 的 SPA 壳）。
  const readHeaders = {
    ...COMMON_HEADERS,
    Referer: "https://search.bilibili.com/all",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9",
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await fetch(`${url}?from=search`, {
        headers: readHeaders,
        redirect: "follow",
        signal: AbortSignal.timeout(15000),
      });
      if (r.status === 412) break; // 已被上游限流，继续重试只会更糟
      let opusId = (String(r.url || "").match(/\/opus\/(\d+)/) || [])[1] || "";
      if (!opusId) {
        const state = extractReadInitialState(await r.text());
        opusId = String(state?.id || state?.detail?.id_str || "");
      }
      if (/^\d{1,20}$/.test(opusId)) {
        articleIdCache.set(id, { opusId, at: Date.now() });
        return res.json({ opusId, url });
      }
    } catch (e) { /* 继续重试 */ }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 400));
  }

  res.status(502).json({ error: "专栏解析失败，可能已被删除或上游限流" });
});

// ep_id 转 bvid（番剧播放用），同时返回全部分集
app.get("/api/ep2bv", async (req, res) => {
  const epId = parseInt(req.query.ep, 10);
  if (!epId) return res.status(400).json({ error: "缺少 ep" });
  try {
    const session = getSession(req);
    const cookie = await ensureCookie();
    const r = await biliFetch(`https://api.bilibili.com/pgc/view/web/season?ep_id=${epId}`, { headers: { Cookie: cookie } }, session);
    const data = await r.json();
    if (data.code !== 0 || !data.result) return res.status(502).json({ error: "解析失败" });
    const eps = (data.result.episodes || []).map(e => ({
      epId: e.id,
      bvid: e.bvid || "",
      title: e.title || "",
      longTitle: e.long_title || "",
      cover: (e.cover || "").startsWith("//") ? `https:${e.cover}` : (e.cover || ""),
    }));
    const current = eps.find(e => e.epId === epId) || eps[0] || {};
    res.json({ bvid: current.bvid || "", aid: current.aid || 0, episodes: eps, seasonTitle: data.result.title || "" });
  } catch (e) {
    res.status(500).json({ error: "解析失败" });
  }
});

// ----------------------------- 首页 Banner -----------------------------
// 数据来源（2026-09 实测）：
//   - 季节头图：x/web-show/page/header/v2（可能含 split_layer 分层素材，图层里可能出现 webm/mp4）
//   - 轮播图：x/web-show/res/locs?pf=0&ids=4694（推荐位 ID 4694 = RecommendedSwipe）
// 两者都匿名可用，不需要 WBI 签名。
let bannerCache = { data: null, at: 0 };
const BANNER_TTL_MS = 30 * 60 * 1000;

function normalizeImgUrl(u) {
  if (!u) return "";
  if (u.startsWith("//")) return "https:" + u;
  if (u.startsWith("http://")) return "https://" + u.slice(7);
  return u;
}

app.get("/api/banner", async (req, res) => {
  if (bannerCache.data && Date.now() - bannerCache.at < BANNER_TTL_MS) {
    return res.json(bannerCache.data);
  }

  const result = { header: null, carousel: [] };

  // 1. 顶部季节头图
  try {
    const r = await fetch("https://api.bilibili.com/x/web-show/page/header/v2", {
      headers: COMMON_HEADERS,
    });
    const j = await r.json();
    if (j.code === 0 && j.data) {
      const d = j.data;
      const layers = [];
      if (d.split_layer) {
        try {
          const sl = typeof d.split_layer === "string" ? JSON.parse(d.split_layer) : d.split_layer;
          for (const layer of sl.layers || []) {
            for (const resItem of layer.resources || []) {
              if (!resItem.src) continue;
              const src = normalizeImgUrl(resItem.src);
              layers.push({
                src,
                type: /\.(webm|mp4|mov)(\?|$)/i.test(src) ? "video" : "image",
              });
            }
          }
        } catch (e) {
          console.warn("split_layer 解析失败:", e && e.message);
        }
      }
      result.header = {
        pic: normalizeImgUrl(d.pic || ""),
        litpic: normalizeImgUrl(d.litpic || ""),
        is_split_layer: !!d.is_split_layer,
        layers,
      };
    }
  } catch (e) {
    console.error("头图获取失败:", e && e.message);
  }

  // 2. 首页轮播 banner（资源位 4694）
  try {
    const r = await fetch("https://api.bilibili.com/x/web-show/res/locs?pf=0&ids=4694", {
      headers: COMMON_HEADERS,
    });
    const j = await r.json();
    const items = j.data?.["4694"] || [];
    result.carousel = items
      .filter(x => x.pic)
      .sort((a, b) => (a.pos_num || 0) - (b.pos_num || 0))
      .map(x => ({
        id: x.id,
        name: x.name || "",
        pic: normalizeImgUrl(x.pic),
        url: x.url || "",
        pos_num: x.pos_num || 0,
        color: x.pic_main_color || "",
      }));
  } catch (e) {
    console.error("轮播获取失败:", e && e.message);
  }

  bannerCache = { data: result, at: Date.now() };
  res.json(result);
});

// ----------------------------- 个性化推荐 -----------------------------
app.get("/api/recommend", async (req, res) => {
  const session = getSession(req);
  try {
    if (session?.cookies?.SESSDATA) {
      const params = await signWbi({
        web_location: 1430650,
        y_num: 8,
        fresh_type: 4,
        feed_version: "V8",
        fresh_idx_1h: 1,
        fetch_row: 1,
        fresh_idx: 1,
        brush: 1,
        homepage_ver: 1,
        ps: Math.min(parseInt(req.query.ps, 10) || 20, 30),
        last_y_num: 8,
        screen: "1920-1080",
        seo_info: "",
        last_showlist: "",
        uniq_id: String(Math.floor(Math.random() * 9e13) + 1e13),
      }, session);

      const u = new URL("https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd");
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
      const r = await biliFetch(u.toString(), {}, session);
      const j = await r.json();
      if (j.code === 0 && Array.isArray(j.data?.item) && j.data.item.length) {
        return res.json({
          personalized: true,
          list: j.data.item.filter(x => x.goto === "av" || x.bvid).map(normalizeVideo),
        });
      }
    }

    // 未登录或个性化接口失败时回退到全站热门。
    await ensureCookie();
    const pn = Math.max(1, parseInt(req.query.pn, 10) || Math.floor(Math.random() * 20) + 1);
    const u = new URL("https://api.bilibili.com/x/web-interface/popular");
    u.searchParams.set("pn", String(pn));
    u.searchParams.set("ps", "20");
    const r = await biliFetch(u.toString());
    const j = await r.json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "推荐加载失败" });
    res.json({ personalized: false, list: (j.data?.list || []).map(normalizeVideo) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "推荐加载失败，请稍后重试" });
  }
});

// ----------------------------- 视频信息 / 播放 -----------------------------
// 打开一个视频时，/api/info、/api/play(resolveCid)、/api/comments(resolveAid)
// 会各调一次 /x/web-interface/view。手机后端每次往返都慢，这里短缓存（60s）消除重复请求。
const viewCache = new Map();
const VIEW_TTL_MS = 60 * 1000;

async function fetchView({ aid, bvid }, session) {
  const key = bvid ? `bv:${bvid}` : `av:${aid}`;
  const hit = viewCache.get(key);
  if (hit && Date.now() - hit.at < VIEW_TTL_MS) return hit.data;

  const u = new URL("https://api.bilibili.com/x/web-interface/view");
  if (bvid) u.searchParams.set("bvid", bvid);
  else u.searchParams.set("aid", String(aid));
  const j = await (await biliFetch(u.toString(), {}, session)).json();
  if (j.code === 0 && j.data) {
    viewCache.set(key, { data: j.data, at: Date.now() });
    if (viewCache.size > 200) viewCache.delete(viewCache.keys().next().value); // 简单上限防膨胀
  }
  return j.data;
}

async function resolveCid({ aid, bvid, page = 1 }, session = null) {
  const data = await fetchView({ aid, bvid }, session);
  if (!data) throw new Error("获取视频信息失败");
  const pages = data.pages || [];
  const target = pages[(parseInt(page, 10) || 1) - 1];
  if (!target) throw new Error("该视频不存在对应分P");
  // redirectUrl：番剧 bvid 时 view 接口会返回 bangumi/play/epXXXX，用于反查 ep_id 走 SSR 1080P
  return { cid: target.cid, aid: data.aid, bvid: data.bvid, redirectUrl: data.redirect_url || "" };
}

// 番剧 1080P 提取：抓番剧页 HTML，正则抠出 SSR 内联的 playurlSSRData（完整 playurl 响应，
// 含 80 档 1080P 的三编码流 + 签名直链）。B 站服务端渲染时已带用户 cookies 取流，因此
// 无大会员账号也能拿到 1080P（accept_quality 里 80 档只需登录）。
async function fetchPgcPlayurlSSR(epId, session) {
  const url = `https://www.bilibili.com/bangumi/play/ep${epId}`;
  const res = await biliFetch(url, {
    headers: {
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9",
      Referer: "https://www.bilibili.com/",
    },
  }, session);
  const html = await res.text();
  const m = html.match(/const playurlSSRData = (\{[\s\S]*?\})\s*window\.__PLAYURL_HYDRATE_DATA__/);
  if (!m) return null;
  const j = JSON.parse(m[1]);
  const vi = j.data?.result?.video_info;
  if (!vi?.dash?.video?.length) return null;
  return vi;
}

async function fetchPlayUrl({ aid, bvid, cid, qn, epId }, session = null, streamMode = "dash", platform = "pc") {
  const playPlatform = platform === "html5" ? "html5" : "pc";
  const buildBase = (pgc) => {
    const u = new URL(pgc
      ? "https://api.bilibili.com/pgc/player/web/playurl"
      : "https://api.bilibili.com/x/player/playurl");
    u.searchParams.set("avid", String(aid || ""));
    u.searchParams.set("bvid", bvid || "");
    u.searchParams.set("cid", String(cid));
    u.searchParams.set("qn", String(qn || 80));
    u.searchParams.set("type", "mp4");
    u.searchParams.set("otype", "json");
    u.searchParams.set("fnver", "0");
    u.searchParams.set("fourk", "1");
    // platform=html5 更保守，某些 WebView/老设备兼容性更好，但不返回 60帧/4K；
    // platform=pc 才把 116(1080P60)、120(4K) 等放进 dash.video。
    u.searchParams.set("platform", playPlatform);
    u.searchParams.set("high_quality", "1");
    for (const [k, v] of Object.entries(PLAYURL_DM_PARAMS)) u.searchParams.set(k, v);
    return u;
  };

  // playurl 遇到 -352 / -412 / -509 时做一次退避重试：先刷 bili_ticket，再重新请求。
  // 频繁重试会加深惩罚，所以只试一次；两次都失败交给上层走 DURL 兜底。
  async function playurlJson(u, headers) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await biliFetch(u.toString(), { headers }, session);
        if (r.ok) {
          const j = await r.json();
          if (![-352, -412, -509].includes(j.code)) return j;
          console.warn(`[playurl] 风控 code=${j.code}，准备重试`);
        }
      } catch (e) {
        console.warn("[playurl] 请求异常:", e.message);
      }
      if (attempt === 0) {
        await new Promise((res) => setTimeout(res, 900 + Math.floor(Math.random() * 700)));
        try {
          const t = await ensureBiliTicket(session, true);
          if (t && session?.cookies) session.cookies.bili_ticket = t;
        } catch (e) {}
      }
    }
    return null;
  }

  async function tryOne(pgc) {
    const base = buildBase(pgc);
    const headers = pgc ? { Referer: "https://www.bilibili.com/bangumi/play/" } : {};
    let dashData = null;

    let dash = null;
    let fallbackUrl = "";
    // 用户设置"视频流格式 = durl"时跳过 DASH 请求，直接走 fnval=0 的 DURL 直链；
    // 默认 dash：先试 DASH，拿不到才兜底 DURL（保证能播）。
    if (streamMode !== "durl") {
      const dashUrl = new URL(base.toString());
      dashUrl.searchParams.set("fnval", pgc ? "4048" : "16");
      const dashRes = await playurlJson(dashUrl, headers);
      dashData = (dashRes && dashRes.code === 0) ? (dashRes.result || dashRes.data) : null;

      if (dashData?.dash?.video?.length) {
        const wantedQn = Number(qn) || 80;
        const codecRank = (v) => (Number(v.codecid) === 7 ? 0 : Number(v.codecid) === 12 ? 1 : 2);
        const all = dashData.dash.video.filter((v) => Number(v.id) > 0);
        const lower = all.filter((v) => Number(v.id) <= wantedQn);
        // 优先选不超过用户偏好的最高档；用户选 4K 但视频只有 1080P60 -> 降级 116；
        // 用户选 1080P60 -> 永远优先 116，不会被 4K 顶掉。
        const pool = lower.length
          ? lower.sort((a, b) => Number(b.id) - Number(a.id) || codecRank(a) - codecRank(b))
          : all.sort((a, b) => Number(a.id) - Number(b.id) || codecRank(a) - codecRank(b));
        const video = pool[0] || all[0];
        const audio = dashData.dash.audio?.[0];
        dash = {
          video: video.baseUrl || video.base_url,
          audio: audio ? (audio.baseUrl || audio.base_url) : null,
          videoId: video.id,
          audioId: audio ? audio.id : null,
        };
      }

      // DASH 响应里如果直接带了 durl（PGC 常见），先用它
      if (!dash && dashData?.durl?.length) {
        fallbackUrl = dashData.durl[0].url;
      }
    }
    if (!dash && !fallbackUrl) {
      const durlUrl = new URL(base.toString());
      durlUrl.searchParams.set("fnval", "0");
      const durlRes = await playurlJson(durlUrl, headers);
      const durlData = (durlRes && durlRes.code === 0) ? (durlRes.result || durlRes.data) : null;
      if (durlData?.durl?.length) fallbackUrl = durlData.durl[0].url;
    }

    if (!dash && !fallbackUrl) return null;
    const qualitySource = dashData || { accept_quality: [], accept_description: [] };
    return {
      quality: dash ? dash.videoId : qualitySource.quality,
      accept_quality: qualitySource.accept_quality,
      accept_description: qualitySource.accept_description,
      dash,
      fallbackUrl,
    };
  }

  // 番剧 1080P：B 站 SSR 在番剧页 HTML 里内联了 playurlSSRData（带用户 cookies 时服务端
  // 给无大会员账号也下发 80 档 1080P）。抓 HTML 提取，比 pgc/player/web/playurl（只给 360P）高清。
  // 仅 dash 模式走此路；durl 模式维持原逻辑（durl 只有 360P 兜底）。
  if (epId && streamMode !== "durl") {
    try {
      const ssr = await fetchPgcPlayurlSSR(epId, session);
      if (ssr) {
        const wanted = qn ? ssr.dash.video.find((v) => Number(v.id) === Number(qn)) : null;
        const video = wanted || ssr.dash.video.find((v) => Number(v.id) === 80) || ssr.dash.video[0];
        const audio = ssr.dash.audio?.[0];
        if (video && audio) {
          console.log(`[pgc-ssr] ep=${epId} qn=${qn || 80} -> 1080P id=${video.id} h=${video.height} codecid=${video.codecid} codecs=${video.codecs}`);
          // SSR 内联数据只有 dash 没有 durl：dash 播放失败时要能降级，
          // 顺手用 pgc/player/web/playurl(fnval=0) 拿一条 360P mp4 直链做兜底。
          let durlFallback = "";
          try {
            const du = new URL("https://api.bilibili.com/pgc/player/web/playurl");
            du.searchParams.set("avid", String(aid || ""));
            du.searchParams.set("bvid", bvid || "");
            du.searchParams.set("cid", String(cid));
            du.searchParams.set("qn", "16");
            du.searchParams.set("fnval", "0");
            du.searchParams.set("otype", "json");
            du.searchParams.set("platform", playPlatform);
            du.searchParams.set("high_quality", "1");
            const dj = await biliFetch(du.toString(), {
              headers: { Referer: "https://www.bilibili.com/bangumi/play/" },
            }, session).then((r) => r.json()).catch(() => null);
            durlFallback = dj?.result?.durl?.[0]?.url || "";
          } catch {}
          return {
            quality: video.id,
            accept_quality: ssr.accept_quality,
            accept_description: ssr.accept_description,
            dash: {
              video: video.base_url || video.baseUrl,
              audio: audio.base_url || audio.baseUrl,
              videoId: video.id,
              audioId: audio.id,
            },
            fallbackUrl: durlFallback,
            isPgc: true,
          };
        }
      }
    } catch (e) {
      console.log(`[pgc-ssr] ep=${epId} 提取失败，降级 pgc/player/web/playurl:`, e.message);
    }
  }

  let result = await tryOne(false);
  let isPgc = false;
  if (!result) {
    result = await tryOne(true); // PGC 番剧兜底
    isPgc = !!result;
  }

  if (!result) {
    throw new Error("未获取到可播放的直链");
  }
  return { ...result, isPgc };
}

app.get("/api/play", async (req, res) => {
  const bvid = String(req.query.bv || "").trim();
  const aid = parseInt(req.query.av || "", 10) || 0;
  const page = parseInt(req.query.p, 10) || 1;
  const qn = parseInt(req.query.qn, 10) || 0;
  const stream = String(req.query.stream || "").trim() === "durl" ? "durl" : "dash";
  const platform = String(req.query.platform || "").trim() === "html5" ? "html5" : "pc";
  const epId = parseInt(req.query.ep, 10) || 0; // 番剧分集 ep_id（前端番剧时传，用于 SSR 1080P 提取）
  if (!bvid && !aid) return res.status(400).json({ code: 1, message: "缺少 bv 或 av 参数" });

  try {
    const session = getSession(req);
    const resolved = await resolveCid({ aid, bvid, page }, session);
    // 收藏夹/历史记录等入口只带 bv 不带 ep：若 bvid 是番剧，view 接口会给 redirect_url
    // （bangumi/play/epXXXX），反查出 ep_id 后同样走 SSR 1080P 提取，让所有番剧入口的画质统一受设置控制。
    let useEp = epId;
    if (!useEp && resolved.redirectUrl) {
      const epm = String(resolved.redirectUrl).match(/ep(\d+)/);
      if (epm) useEp = epm[1];
    }
    const play = await fetchPlayUrl({ ...resolved, qn, epId: useEp }, session, stream, platform);
    const { redirectUrl: _ru, ...rest } = resolved;
    res.json({ code: 0, ...rest, page, ...play });
  } catch (e) {
    console.error(e);
    res.status(502).json({ code: 1, message: e.message || "解析失败" });
  }
});

// ---------------- 番剧播放（App 接口，需 App 扫码登录） ----------------
// 前端在番剧且有 bili_app_tokens 时调此接口（X-Bili-Access-Key 头带 access_token），
// 服务端用 TV 版 appkey 签名请求 pgc/player/api/playurl，绕过网页端的高清风控。
// 返回结构与 /api/play 对齐（dash / fallbackUrl / quality / accept_* / isPgc）。
app.get("/api/play/app", async (req, res) => {
  const accessKey = String(req.get("X-Bili-Access-Key") || "").trim();
  if (!accessKey) return res.status(400).json({ code: 1, message: "缺少 App 登录凭证（X-Bili-Access-Key）" });
  const epId = parseInt(req.query.ep, 10);
  const bvid = String(req.query.bv || "").trim();
  const aid = parseInt(req.query.av || "", 10) || 0;
  const qn = parseInt(req.query.qn, 10) || 80;
  const stream = String(req.query.stream || "").trim() === "durl" ? "durl" : "dash";
  if (!epId) return res.status(400).json({ code: 1, message: "缺少 ep 参数" });

  try {
    const session = getSession(req);

    // 1. season 接口拿当前分集的 cid（弹幕用），拿不到也不阻塞播放
    let cid = 0;
    try {
      const r = await biliFetch(`https://api.bilibili.com/pgc/view/web/season?ep_id=${epId}`, {}, session);
      const j = await r.json();
      const eps = (j.result?.episodes) || [];
      const cur = eps.find((e) => e.id === epId) || eps[0] || {};
      cid = cur.cid || 0;
    } catch {}

    // 2. App 番剧播放接口（TV 版 appkey 签名 + access_key，走 TV 专属域 api.snm0516.aisee.tv）
    const params = appSign({
      cid: String(cid || 0),
      ep_id: String(epId),
      fnval: stream === "durl" ? "0" : "16",
      fnver: "0",
      fourk: "1",
      mobi_app: TV_MOBI_APP,
      otype: "json",
      platform: "android",
      qn: String(qn),
      access_key: accessKey,
    }, TV_APPKEY, TV_APPSEC);
    const qs = Object.keys(params).sort().map((k) => `${k}=${encAppValue(params[k])}`).join("&");
    const pr = await fetch(`${TV_API_HOST}/pgc/player/api/playurl?${qs}`, {
      headers: { ...COMMON_HEADERS, "User-Agent": TV_UA, Referer: "https://www.bilibili.com/" },
      signal: AbortSignal.timeout(15000),
    });
    const pj = await pr.json();
    // 诊断日志：看到 B 站对这个 token 到底返回了什么（code/quality/dash/durl）
    {
      const d0 = pj.result || pj.data || {};
      console.log(`[app-play] ep=${epId} qn=${qn} token=${String(accessKey).slice(0, 6)}... code=${pj.code} msg=${pj.message} quality=${d0.quality} accept=[${(d0.accept_quality || []).join(",")}] dash_v=[${(d0.dash?.video || []).map((v) => v.id).join(",")}] durl=${(d0.durl || []).length}`);
      console.log(`[app-play-raw] ${JSON.stringify(pj).slice(0, 600)}`);
    }
    if (pj.code !== 0) {
      return res.status(502).json({ code: pj.code, message: pj.message || "App 播放接口失败" });
    }
    const d = pj.result || pj.data || {};

    // 3. 对齐 /api/play 的同构输出
    let dash = null;
    let fallbackUrl = "";
    if (d.dash?.video?.length) {
      const wanted = qn ? d.dash.video.find((v) => Number(v.id) === Number(qn)) : null;
      const video = wanted || d.dash.video[0];
      const audio = d.dash.audio?.[0];
      dash = {
        video: video.baseUrl || video.base_url,
        audio: audio ? (audio.baseUrl || audio.base_url) : null,
        videoId: video.id,
        audioId: audio ? audio.id : null,
      };
    } else if (d.durl?.length) {
      fallbackUrl = d.durl[0].url;
    }
    if (!dash && !fallbackUrl) {
      return res.status(502).json({ code: 1, message: "未获取到可播放的直链" });
    }

    res.json({
      code: 0,
      cid: cid || 0,
      aid: aid || 0,
      bvid,
      quality: dash ? dash.videoId : d.quality,
      accept_quality: d.accept_quality || [],
      accept_description: d.accept_description || [],
      dash,
      fallbackUrl,
      isPgc: true,
      via: "app",
      ...(req.query.debug === "1" ? {
        debug: {
          raw_quality: d.quality,
          raw_accept_quality: d.accept_quality || [],
          raw_accept_desc: d.accept_description || [],
          raw_dash_video_ids: (d.dash?.video || []).map((v) => v.id),
          raw_durl_count: (d.durl || []).length,
          raw_message: pj.message || "",
          token_prefix: String(accessKey).slice(0, 8) + "...",
        },
      } : {}),
    });
  } catch (e) {
    console.error(e);
    res.status(502).json({ code: 1, message: e.message || "App 播放解析失败" });
  }
});

app.get("/api/info", async (req, res) => {
  const bvid = String(req.query.bv || "").trim();
  const aid = parseInt(req.query.av || "", 10) || 0;
  if (!bvid && !aid) return res.status(400).json({ code: 1, message: "缺少 bv 或 av 参数" });
  try {
    const session = getSession(req);
    const j = await fetchView({ aid, bvid }, session);
    if (!j) throw new Error("获取视频信息失败");
    res.json({
      code: 0,
      aid: j.aid,
      bvid: j.bvid,
      title: j.title || "",
      pubdate: j.pubdate || 0,
      desc: j.desc || "",
      pages: (j.pages || []).map((p, i) => ({ page: i + 1, cid: p.cid, part: p.part || `第 ${i + 1} P` })),
      pic: j.pic?.startsWith("//") ? `https:${j.pic}` : j.pic,
      author: j.owner?.name || "",
      mid: j.owner?.mid ?? 0,
      face: j.owner?.face || "",
      duration: j.duration || 0,
      play: j.stat?.view ?? null,
      stat: {
        like: j.stat?.like ?? null,
        coin: j.stat?.coin ?? null,
        favorite: j.stat?.favorite ?? null,
        reply: j.stat?.reply ?? null,
        danmaku: j.stat?.danmaku ?? null,
        share: j.stat?.share ?? null,
      },
    });
  } catch (e) {
    res.status(502).json({ code: 1, message: e.message || "获取视频信息失败" });
  }
});

// ----------------------------- 视频字幕（听视频歌词） -----------------------------
// 字幕列表来自 x/player/v2；实测匿名请求 subtitles 恒为空，必须带登录 Cookie。
// 轨道排序：UP 上传（type=0）优先于 AI（type=1），同类里中文优先。
const subtitleTrackCache = new Map(); // "aid|bvid:cid" -> { tracks, at }
const subtitleCueCache = new Map();   // "cid:lan" -> { data, at }
const SUBTITLE_TRACK_TTL = 2 * 60 * 1000;
const SUBTITLE_CUE_TTL = 10 * 60 * 1000;

function subtitleTrackRank(t) {
  const lan = String(t.lan || "").toLowerCase();
  const isAi = Number(t.type) === 1;
  if (isAi) {
    // ai_type=0 是“原声/源语言”，ai_type=1 是翻译。
    // 英文歌的 ai-zh 是翻译，可能完全不对；必须优先 ai-en（源语言）。
    if (Number(t.aiType) === 0) return 100;
    return lan === "ai-zh" ? 120 : 130;
  }
  // UP 主字幕：中文优先，其余语言排后面
  if (lan === "zh" || lan === "zh-hans" || lan === "zh-cn" || lan === "zh-hant" || lan.startsWith("zh-")) return 0;
  return 20;
}

function normalizeSubtitleTracks(subs) {
  return (Array.isArray(subs) ? subs : [])
    .map((s) => ({
      id: String(s.id_str || s.id || ""),
      lan: String(s.lan || ""),
      lanDoc: String(s.lan_doc || s.lan || ""),
      type: Number(s.type) || 0,
      aiType: Number(s.ai_type) || 0,
      aiStatus: Number(s.ai_status) || 0,
      url: String(s.subtitle_url || ""),
    }))
    .filter((t) => t.url && t.lan)
    .sort((a, b) => subtitleTrackRank(a) - subtitleTrackRank(b));
}

// bili_ticket 不是必需，但官方文档说“存在可降低风控概率”。
// 这里按账号懒生成并缓存，失败就静默跳过，不影响字幕主流程。
const biliTicketCache = new Map(); // uid/csrf -> { ticket, at }
const biliTicketFailCache = new Map(); // uid/csrf -> 失败时间，10 分钟内不重复尝试
async function ensureBiliTicket(session, force) {
  const csrf = String(session?.cookies?.bili_jct || "");
  if (!session?.cookies?.SESSDATA) return "";
  const key = String(session.cookies.DedeUserID || csrf || "anon");
  const hit = biliTicketCache.get(key);
  if (!force && hit && Date.now() - hit.at < 2.5 * 24 * 3600 * 1000) return hit.ticket;
  const failAt = biliTicketFailCache.get(key) || 0;
  if (!force && Date.now() - failAt < 10 * 60 * 1000) return "";

  try {
    const ts = Math.floor(Date.now() / 1000);
    const hexsign = crypto.createHmac("sha256", "XgwSnGZ1p").update(`ts${ts}`).digest("hex");
    const body = new URLSearchParams({
      key_id: "ec02",
      hexsign,
      "context[ts]": String(ts),
      csrf,
    });
    const r = await fetch("https://api.bilibili.com/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket", {
      method: "POST",
      headers: {
        ...COMMON_HEADERS,
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookieHeader(session.cookies),
      },
      body: body.toString(),
      signal: AbortSignal.timeout(12000),
    });
    const j = await r.json();
    const ticket = String(j?.data?.ticket || "");
    if (j.code === 0 && ticket) {
      biliTicketCache.set(key, { ticket, at: Date.now() });
      return ticket;
    }
  } catch (e) { /* 可选增强，失败不阻塞 */ }
  biliTicketFailCache.set(key, Date.now());
  return "";
}

// 字幕请求优先用前端带回来的“原始浏览器 cookie”，不要一上来就换成服务端合成的设备指纹。
// 网页端登录态和 buvid3/_uuid 是配套的，换指纹反而更容易被风控判成异常环境。
// 原始 cookie 不被上游认（login_mid=0 / 风控码）时，再回退到 biliFetch 的账号设备链路。
async function fetchPlayerV2Json(url, session, bvid) {
  const rawCookie = cookieHeader(session.cookies);
  if (rawCookie) {
    try {
      const r = await fetch(url, {
        headers: {
          ...COMMON_HEADERS,
          Cookie: rawCookie,
          Referer: bvid ? `https://www.bilibili.com/video/${bvid}` : COMMON_HEADERS.Referer,
          "Accept-Language": "zh-CN,zh;q=0.9",
        },
        signal: AbortSignal.timeout(15000),
      });
      const j = await r.json();
      const tracks = j.data?.subtitle?.subtitles || [];
      if (j.code === 0 && (Number(j.data?.login_mid) > 0 || tracks.length)) return j;
      if (j.code !== 0 && ![-352, -412, -509].includes(j.code)) return j;
    } catch (e) { /* 回退到账号设备链路 */ }
  }
  return await (await biliFetch(url, {}, session)).json();
}

async function fetchSubtitleData({ aid, bvid, cid }, session, opts = {}) {
  if (!session || !cid) return { tracks: [], loginMid: 0, needLogin: false };
  const key = `${aid || bvid || ""}:${cid}`;
  const hit = opts.noCache ? null : subtitleTrackCache.get(key);
  if (hit && Date.now() - hit.at < SUBTITLE_TRACK_TTL) return hit;

  const u = new URL("https://api.bilibili.com/x/player/v2");
  if (aid) u.searchParams.set("aid", String(aid));
  else u.searchParams.set("bvid", String(bvid || ""));
  u.searchParams.set("cid", String(cid));
  const ticket = await ensureBiliTicket(session).catch(() => "");
  if (ticket) session.cookies.bili_ticket = ticket;
  let j = await fetchPlayerV2Json(u.toString(), session, bvid);

  // -352 / -412 / -509 都是风控/限流。只做一次退避重试：重新取 bili_ticket 再请求，
  // 频繁重试反而会加深惩罚。
  if (j.code === -101 || j.code === -111) {
    const err = new Error("登录态已失效，请重新登录");
    err.loginRequired = true;
    throw err;
  }
  if ([-352, -412, -509].includes(j.code)) {
    await new Promise((r) => setTimeout(r, 1000 + Math.floor(Math.random() * 800)));
    const fresh = await ensureBiliTicket(session, true).catch(() => "");
    if (fresh) session.cookies.bili_ticket = fresh;
    j = await fetchPlayerV2Json(u.toString(), session, bvid);
    // 老接口仍 412 时再试一次 WBI 签名版
    if (j.code === -412) {
      try {
        const signed = await signWbi({ aid: String(aid || ""), bvid: bvid || "", cid: String(cid) }, session);
        const wbiUrl = `https://api.bilibili.com/x/player/wbi/v2?${new URLSearchParams(signed).toString()}`;
        j = await fetchPlayerV2Json(wbiUrl, session, bvid);
      } catch (e) { /* 保留原始错误 */ }
    }
  }
  if (j.code !== 0) {
    const err = new Error(`${j.message || "获取字幕列表失败"}（code=${j.code}）`);
    err.code = j.code;
    throw err;
  }
  const loginMid = Number(j.data?.login_mid) || 0;
  const needLogin = !!j.data?.need_login_subtitle;
  let tracks = normalizeSubtitleTracks(j.data?.subtitle?.subtitles);

  // B 站 AI 字幕列表会“分次返回”：同一次请求可能只给中文翻译，下一次才给英文原声。
  // 只有翻译/空列表时再补拉 1–2 次并按轨道 id 合并，优先拿到 ai_type=0 的原声轨。
  const hasUpTrack = () => tracks.some((t) => Number(t.type) === 0);
  const hasSourceAi = () => tracks.some((t) => Number(t.type) === 1 && Number(t.aiType) === 0);
  for (let attempt = 0; attempt < 2 && loginMid > 0 && !hasUpTrack() && !hasSourceAi(); attempt++) {
    await new Promise((r) => setTimeout(r, 650 + attempt * 600 + Math.floor(Math.random() * 300)));
    try {
      const jj = await fetchPlayerV2Json(u.toString(), session, bvid);
      if (jj.code !== 0) continue;
      const more = normalizeSubtitleTracks(jj.data?.subtitle?.subtitles);
      if (!more.length) continue;
      const merged = new Map();
      for (const t of [...tracks, ...more]) merged.set(`${t.lan}:${t.type}:${t.aiType}:${t.id}`, t);
      tracks = [...merged.values()].sort((a, b) => subtitleTrackRank(a) - subtitleTrackRank(b));
    } catch (e) { /* 补拉失败就用手上有的 */ }
  }

  const data = {
    tracks,
    // 关键：会话里 SESSDATA 还在，并不代表 B 站认这个登录态。
    // player/v2 的 login_mid 为 0 说明上游实际是匿名请求，此时字幕列表一定为空。
    loginMid,
    needLogin,
  };
  // 登录失效不缓存，用户重新登录后应立刻生效
  if (data.loginMid > 0) {
    if (subtitleTrackCache.size > 200) subtitleTrackCache.clear();
    subtitleTrackCache.set(key, { ...data, at: Date.now() });
  }
  try {
    const brief = data.tracks.map((t) => {
      const u = new URL(t.url.startsWith("//") ? `https:${t.url}` : t.url);
      return `${t.lan}:${u.pathname}`;
    }).join(",");
    console.log(`[subtitle-tracks] aid=${aid || ""} bvid=${bvid || ""} cid=${cid} login=${data.loginMid} tracks=${data.tracks.length} [${brief}]`);
  } catch (e) {}
  return data;
}

async function fetchSubtitleTracks({ aid, bvid, cid }, session) {
  return (await fetchSubtitleData({ aid, bvid, cid }, session)).tracks;
}

// 字幕轨道列表（多语言切换用）
app.get("/api/subtitles", async (req, res) => {
  const aid = parseInt(req.query.aid || req.query.av || "", 10) || 0;
  const bvid = String(req.query.bvid || req.query.bv || "").trim();
  const cid = parseInt(req.query.cid || "", 10) || 0;
  if (!cid) return res.status(400).json({ error: "缺少 cid 参数" });

  const session = getSession(req);
  if (!session) return res.json({ tracks: [], loginRequired: true });
  try {
    const data = await fetchSubtitleData({ aid, bvid, cid }, session);
    // 不把带 auth_key 的临时下载地址交给前端，切换语言时再让服务端解析一次
    res.json({
      tracks: data.tracks.map(({ lan, lanDoc, type, aiType }) => ({ lan, lanDoc, type, aiType })),
      loginRequired: data.loginMid === 0,
      loginInvalid: data.loginMid === 0,
      needLogin: data.needLogin,
    });
  } catch (e) {
    if (e.loginRequired) return res.status(401).json({ error: e.message, loginRequired: true });
    console.error(`[subtitle] cid=${cid} 列表失败:`, e.message);
    res.status(502).json({ error: e.message || "获取字幕列表失败" });
  }
});

async function downloadSubtitlePayload(track, bvid) {
  let u;
  const raw = track.url.startsWith("//") ? `https:${track.url}` : track.url.replace(/^http:/i, "https:");
  try { u = new URL(raw); }
  catch { throw new Error("字幕地址无效"); }
  if (u.protocol !== "https:" || !/(^|\.)hdslb\.com$/i.test(u.hostname)) {
    throw new Error("字幕地址不在允许的域名内");
  }
  const r = await fetch(u.toString(), {
    headers: { ...COMMON_HEADERS, Referer: bvid ? `https://www.bilibili.com/video/${bvid}` : "https://www.bilibili.com/" },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`字幕下载失败（HTTP ${r.status}）`);
  const text = await r.text();
  try {
    const fin = new URL(r.url);
    console.log(`[subtitle-download] ${u.origin}${u.pathname} -> ${fin.origin}${fin.pathname} status=${r.status} type=${r.headers.get("content-type")} len=${text.length}`);
  } catch (e) {}
  let j;
  try { j = JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch { throw new Error("字幕内容不是有效 JSON"); }
  const list = (Array.isArray(j.body) ? j.body : [])
    .map((x) => ({
      from: Number(x.from) || 0,
      to: Number(x.to) || 0,
      text: String(x.content == null ? "" : x.content).trim(),
    }))
    .filter((x) => x.text);
  return { lan: track.lan, lanDoc: track.lanDoc, type: track.type, list };
}

// 单个字幕轨道的正文（服务端代理下载，避免前端跨域和 auth_key 暴露）
app.get("/api/subtitle", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const aid = parseInt(req.query.aid || req.query.av || "", 10) || 0;
  const bvid = String(req.query.bvid || req.query.bv || "").trim();
  const cid = parseInt(req.query.cid || "", 10) || 0;
  const wantLan = String(req.query.lan || "").trim();
  if (!cid) return res.status(400).json({ error: "缺少 cid 参数" });

  try {
    let data = await fetchSubtitleData({ aid, bvid, cid }, session);
    if (data.loginMid === 0) {
      return res.status(401).json({ error: "登录态已失效，请重新登录后加载字幕", loginRequired: true });
    }
    if (!data.tracks.length) {
      // 空轨道有时是上游风控降级，强制刷新一次再判断
      data = await fetchSubtitleData({ aid, bvid, cid }, session, { noCache: true });
      if (data.loginMid === 0) {
        return res.status(401).json({ error: "登录态已失效，请重新登录后加载字幕", loginRequired: true });
      }
    }
    let tracks = data.tracks;
    if (!tracks.length) return res.status(404).json({ error: "该视频没有可用字幕" });

    const ordered = (wantLan
      ? [...tracks.filter((t) => t.lan === wantLan), ...tracks.filter((t) => t.lan !== wantLan)]
      : tracks
    ).slice(0, 8);

    const cacheKeyOf = (t) => `${cid}:${t.lan}:${t.type || 0}:${t.id || ""}`;
    let payload = null;
    let usedTrack = null;
    const errors = [];

    for (const t of ordered) {
      const hit = subtitleCueCache.get(cacheKeyOf(t));
      if (hit && Date.now() - hit.at < SUBTITLE_CUE_TTL) {
        payload = hit.data;
        usedTrack = t;
        break;
      }
      try {
        payload = await downloadSubtitlePayload(t, bvid);
        usedTrack = t;
        break;
      } catch (err) {
        errors.push(`${t.lan}:${err.message}`);
      }
    }

    // 所有 URL 都失败时，强制刷新一次轨道列表（auth_key 可能过期）
    if (!payload) {
      data = await fetchSubtitleData({ aid, bvid, cid }, session, { noCache: true });
      tracks = data.tracks;
      const retry = (wantLan
        ? [...tracks.filter((t) => t.lan === wantLan), ...tracks.filter((t) => t.lan !== wantLan)]
        : tracks
      ).slice(0, 8);
      for (const t of retry) {
        try {
          payload = await downloadSubtitlePayload(t, bvid);
          usedTrack = t;
          break;
        } catch (err) {
          errors.push(`${t.lan}:${err.message}`);
        }
      }
    }

    if (!payload) {
      console.error(`[subtitle] cid=${cid} 全部轨道下载失败:`, errors.join(" | "));
      return res.status(502).json({ error: `字幕加载失败：${errors[0] || "上游无响应"}` });
    }

    if (subtitleCueCache.size > 200) subtitleCueCache.clear();
    if (usedTrack) subtitleCueCache.set(cacheKeyOf(usedTrack), { data: payload, at: Date.now() });
    res.json(payload);
  } catch (e) {
    if (e.loginRequired) return res.status(401).json({ error: e.message, loginRequired: true });
    console.error(`[subtitle] cid=${cid} 加载失败:`, e.message);
    res.status(502).json({ error: e.message || "字幕加载失败" });
  }
});

// ----------------------------- 本地 ASR 兜底（B站 AI 字幕内容错乱时） -----------------------------
// 复用 servers/.asr 里的 faster-whisper + small 模型。只按 cid 缓存结果，首次生成较慢。
const execFileAsync = promisify(execFile);
const ASR_ROOT = path.join(__dirname, "..", ".asr");
const ASR_SCRIPT = path.join(__dirname, "scripts", "asr_transcribe.py");
const ASR_CACHE_DIR = path.join(DATA_DIR, "asr");
const ASR_MODELS = {
  fast: process.env.ASR_MODEL_FAST || "E:\\ASR-Models\\faster-whisper-base",
  accurate: process.env.ASR_MODEL_ACCURATE || "E:\\ASR-Models\\faster-whisper-large-v3-turbo",
};
const ASR_FALLBACK_MODEL = path.join(ASR_ROOT, "models", "small");
const asrJobs = new Map();
let asrBusy = false;

function resolveAsrModel(quality) {
  const preferred = ASR_MODELS[quality] || ASR_MODELS.fast;
  if (fs.existsSync(path.join(preferred, "model.bin"))) return preferred;
  if (fs.existsSync(path.join(ASR_FALLBACK_MODEL, "model.bin"))) return ASR_FALLBACK_MODEL;
  return "";
}

async function runAsrJob({ bvid, aid, cid, req, quality }) {
  if (!fs.existsSync(ASR_SCRIPT)) throw new Error("缺少 scripts/asr_transcribe.py");
  const modelPath = resolveAsrModel(quality);
  if (!modelPath) throw new Error("缺少 ASR 模型");
  fs.mkdirSync(ASR_CACHE_DIR, { recursive: true });

  const qs = new URLSearchParams({ cid: String(cid), stream: "dash" });
  if (bvid) qs.set("bvid", bvid);
  if (aid) qs.set("aid", String(aid));
  const fwd = {};
  for (const h of ["x-bili-cookie", "x-device-id", "x-access-token"]) {
    if (req.headers[h]) fwd[h] = req.headers[h];
  }
  const ar = await fetch(`http://127.0.0.1:${PORT}/api/audio?${qs.toString()}`, {
    headers: fwd,
    signal: AbortSignal.timeout(40000),
  });
  const aj = await ar.json().catch(() => ({}));
  if (!ar.ok || !aj.audioUrl) throw new Error(aj.message || "获取音频直链失败");

  const audioFile = path.join(ASR_CACHE_DIR, `${cid}.m4a`);
  const r = await fetch(aj.audioUrl, {
    headers: { ...COMMON_HEADERS, Referer: "https://www.bilibili.com/" },
    signal: AbortSignal.timeout(180000),
  });
  if (!r.ok) throw new Error(`音频下载失败（HTTP ${r.status}）`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length) throw new Error("音频内容为空");
  fs.writeFileSync(audioFile, buf);

  try {
    const python = process.env.PYTHON || "python";
    const { stdout } = await execFileAsync(python, [ASR_SCRIPT, audioFile, "--model", modelPath], {
      env: {
        ...process.env,
        PYTHONPATH: path.join(ASR_ROOT, "lib"),
        PYTHONIOENCODING: "utf-8",
      },
      timeout: 45 * 60 * 1000,
      maxBuffer: 50 * 1024 * 1024,
      windowsHide: true,
    });
    const text = String(stdout || "").trim();
    const start = text.indexOf("{");
    if (start < 0) throw new Error("ASR 没有返回 JSON");
    const data = JSON.parse(text.slice(start));
    if (!Array.isArray(data.list) || !data.list.length) throw new Error("ASR 没有识别出文字");
    data.quality = quality;
    data.model = modelPath;
    fs.writeFileSync(path.join(ASR_CACHE_DIR, `${cid}.${quality}.json`), JSON.stringify(data));
    return data;
  } finally {
    try { fs.unlinkSync(audioFile); } catch (e) {}
  }
}

app.get("/api/subtitle/asr", async (req, res) => {
  const bvid = String(req.query.bvid || req.query.bv || "").trim();
  const aid = parseInt(req.query.aid || req.query.av || "", 10) || 0;
  const cid = parseInt(req.query.cid || "", 10) || 0;
  const quality = req.query.quality === "accurate" ? "accurate" : "fast";
  if (!cid) return res.status(400).json({ error: "缺少 cid 参数" });

  const cacheFile = path.join(ASR_CACHE_DIR, `${cid}.${quality}.json`);
  try {
    if (fs.existsSync(cacheFile)) {
      const data = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      return res.json({ ...data, cached: true, source: "asr" });
    }
    // 旧版只有 <cid>.json（small 模型），当作 fast 缓存继续用，避免重复跑
    const legacy = path.join(ASR_CACHE_DIR, `${cid}.json`);
    if (quality === "fast" && fs.existsSync(legacy)) {
      const data = JSON.parse(fs.readFileSync(legacy, "utf8"));
      data.quality = "fast";
      fs.writeFileSync(cacheFile, JSON.stringify(data));
      return res.json({ ...data, cached: true, source: "asr" });
    }
  } catch (e) { /* 缓存坏了就重新生成 */ }

  const jobKey = `${cid}:${quality}`;
  if (asrJobs.has(jobKey)) {
    try {
      const data = await asrJobs.get(jobKey);
      return res.json({ ...data, cached: true, source: "asr" });
    } catch (e) {
      return res.status(502).json({ error: e.message || "本地语音识别失败" });
    }
  }
  if (asrBusy) return res.status(409).json({ error: "正在识别另一个视频，请稍后再试" });

  asrBusy = true;
  const job = runAsrJob({ bvid, aid, cid, req, quality });
  asrJobs.set(jobKey, job);
  try {
    const data = await job;
    res.json({ ...data, cached: false, source: "asr" });
  } catch (e) {
    console.error(`[asr] cid=${cid} quality=${quality} 失败:`, e.message);
    res.status(502).json({ error: e.message || "本地语音识别失败" });
  } finally {
    asrBusy = false;
    asrJobs.delete(jobKey);
  }
});

// ----------------------------- 听视频（音频模式） -----------------------------
// 取音频直链：优先 DASH（fnval=16）取码率最高的一路，失败回退 fnval=0 的 durl。
// 未登录也能拿到（匿名可取音频，音质受限）。
app.get("/api/audio", async (req, res) => {
  const bvid = String(req.query.bvid || req.query.bv || "").trim();
  const aid = parseInt(req.query.aid || req.query.av || "", 10) || 0;
  const cidParam = parseInt(req.query.cid || "", 10) || 0;
  const page = parseInt(req.query.p, 10) || 1;
  if (!bvid && !aid) return res.status(400).json({ code: 1, message: "缺少 bvid/aid 参数" });

  try {
    const session = getSession(req);

    let cid = cidParam;
    let resolvedAid = aid;
    let resolvedBvid = bvid;
    if (!cid) {
      const resolved = await resolveCid({ aid, bvid, page }, session);
      cid = resolved.cid;
      resolvedAid = resolved.aid;
      resolvedBvid = resolved.bvid;
    }

    const base = new URL("https://api.bilibili.com/x/player/playurl");
    base.searchParams.set("avid", String(resolvedAid || aid || ""));
    base.searchParams.set("bvid", resolvedBvid || bvid || "");
    base.searchParams.set("cid", String(cid));
    base.searchParams.set("otype", "json");
    base.searchParams.set("platform", "html5");
    base.searchParams.set("high_quality", "1");
    for (const [k, v] of Object.entries(PLAYURL_DM_PARAMS)) base.searchParams.set(k, v);

    // 用户设置"视频流格式 = durl"时跳过 DASH，直接走 DURL（与视频播放一致）
    const stream = String(req.query.stream || "").trim() === "durl" ? "durl" : "dash";

    if (stream !== "durl") {
      // 先试 DASH，拿码率最高的音频轨；html5 不下发 dash.audio 时再补一次 pc
      let dashData = null;
      for (const pf of ["html5", "pc"]) {
        const dashUrl = new URL(base.toString());
        dashUrl.searchParams.set("fnval", "16");
        dashUrl.searchParams.set("platform", pf);
        const dashRes = await biliFetchJsonWithRetry(dashUrl.toString(), {}, session);
        const d = dashRes && dashRes.code === 0 ? dashRes.data : null;
        if (d?.dash?.audio?.length) { dashData = d; break; }
      }

      if (dashData?.dash?.audio?.length) {
        const bestAudio = [...dashData.dash.audio].sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
        return res.json({
          code: 0,
          audioUrl: bestAudio.baseUrl || bestAudio.base_url,
          quality: bestAudio.id,
          isDash: true,
        });
      }
    }

    // 回退：fnval=0 拿 durl（视频+音频混流，只取地址当音频播）
    const durlUrl = new URL(base.toString());
    durlUrl.searchParams.set("fnval", "0");
    durlUrl.searchParams.set("qn", "32");
    const durlRes = await biliFetchJsonWithRetry(durlUrl.toString(), {}, session);
    const durlData = durlRes && durlRes.code === 0 ? durlRes.data : null;

    if (durlData?.durl?.length) {
      return res.json({
        code: 0,
        audioUrl: durlData.durl[0].url,
        quality: durlData.quality ?? null,
        isDash: false,
      });
    }

    throw new Error("未获取到可播放的音频直链");
  } catch (e) {
    console.error(e);
    res.status(502).json({ code: 1, message: e.message || "获取音频失败" });
  }
});

// 音频直链走服务端代理：B 站直链有 Referer 防盗链限制，浏览器直接播放会被拒绝。
// 白名单只放行 B 站 CDN 域名，防止被当作任意地址的转发代理（SSRF）。
const AUDIO_PROXY_ALLOWED_HOST_RE = /^([a-z0-9-]+\.)*(bilivideo\.com|bilivideo\.cn|hdslb\.com|szbdyd\.com|mountaintoys\.cn)$/i;

// 同一 path+query 换到镜像主机（B 站 CDN 的签名和 host 无关，只校验 Referer/UA）。
function cdnFallbackUrls(rawUrl) {
  const out = [];
  let u;
  try { u = new URL(rawUrl); } catch { return out; }
  if (!/\.bilivideo\.(com|cn)$/i.test(u.hostname)) return out;
  for (const host of CDN_MIRROR_HOSTS) {
    if (u.hostname === host) continue;
    const alt = new URL(u.toString());
    alt.hostname = host;
    out.push(alt.toString());
  }
  return out;
}

// 拉 CDN 时依次尝试原节点 → 镜像节点；567/403 一律当"这个节点封了"处理。
async function fetchCdnWithFallback(rawUrl, upHeaders) {
  let last = null;
  for (const url of [rawUrl, ...cdnFallbackUrls(rawUrl)]) {
    try {
      const r = await fetch(url, { headers: upHeaders });
      last = r;
      if (!CDN_BLOCKED_STATUS.has(r.status)) return r;
      console.warn(`[CDN] ${r.status} from ${new URL(url).host}，切换镜像节点重试`);
      try { r.body?.cancel?.(); } catch {}
    } catch (e) {
      console.warn(`[CDN] ${new URL(url).host} 连接失败: ${e.message}`);
    }
  }
  return last;
}

app.get("/api/audio/proxy", async (req, res) => {
  const src = String(req.query.src || "");
  let target;
  try {
    target = new URL(src);
  } catch {
    return res.status(400).json({ error: "非法地址" });
  }
  if (target.protocol !== "https:" || !AUDIO_PROXY_ALLOWED_HOST_RE.test(target.hostname)) {
    return res.status(403).json({ error: "不允许的地址" });
  }

  try {
    // 关键：把浏览器的 Range 请求头转发给 B 站，并透传 206 / Content-Range /
    // Accept-Ranges，否则浏览器认为音频流不可 seek，进度条拖不动、拖了也会弹回 0。
    const upHeaders = {
      "User-Agent": COMMON_HEADERS["User-Agent"],
      Referer: "https://www.bilibili.com/",
    };
    const range = req.headers.range;
    if (range) upHeaders["Range"] = range;

    const upstream = await fetchCdnWithFallback(target.toString(), upHeaders);
    if (!upstream.body) {
      return res.status(502).json({ error: "音频拉取失败" });
    }

    res.status(upstream.status);
    const passthrough = ["content-type", "content-length", "content-range", "accept-ranges"];
    for (const h of passthrough) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (!upstream.headers.get("accept-ranges")) res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "public, max-age=3600");

    const upstreamStream = Readable.fromWeb(upstream.body);
    upstreamStream.on("error", (e) => {
      // 上游 HTTP2 中途断流（NGHTTP2_PROTOCOL_ERROR 等）会在这里冒泡成 unhandled error 直接崩进程。
      console.warn("[音频代理] 上游流中断:", e.message);
      try { res.destroy(); } catch {}
    });
    upstreamStream.pipe(res);
    res.on("error", () => { try { upstreamStream.destroy(); } catch {} });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(502).json({ error: "音频代理失败" });
  }
});

app.get("/api/video/proxy", async (req, res) => {
  const src = String(req.query.src || "");
  let target;
  try { target = new URL(src); } catch { return res.status(400).json({ error: "非法地址" }); }
  if (target.protocol !== "https:" || !AUDIO_PROXY_ALLOWED_HOST_RE.test(target.hostname)) {
    return res.status(403).json({ error: "不允许的地址" });
  }
  try {
    const upHeaders = {
      "User-Agent": COMMON_HEADERS["User-Agent"],
      Referer: "https://www.bilibili.com/",
    };
    if (req.headers.range) upHeaders["Range"] = req.headers.range;
    const upstream = await fetchCdnWithFallback(target.toString(), upHeaders);
    if (!upstream.body) return res.status(502).json({ error: "视频拉取失败" });
    res.status(upstream.status);
    for (const h of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (!upstream.headers.get("accept-ranges")) res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "public, max-age=3600");
    const stream = Readable.fromWeb(upstream.body);
    stream.on("error", () => { try { res.destroy(); } catch {} });
    stream.pipe(res);
    res.on("error", () => { try { stream.destroy(); } catch {} });
  } catch (e) {
    if (!res.headersSent) res.status(502).json({ error: "视频代理失败" });
  }
});

app.get("/api/related", async (req, res) => {
  const bvid = String(req.query.bv || "").trim();
  const aid = parseInt(req.query.av || "", 10) || 0;
  if (!bvid && !aid) return res.status(400).json({ error: "缺少 bv 或 av 参数" });
  try {
    const session = getSession(req);
    const u = new URL("https://api.bilibili.com/x/web-interface/archive/related");
    if (bvid) u.searchParams.set("bvid", bvid);
    else u.searchParams.set("aid", String(aid));
    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "获取相关推荐失败" });
    res.json({ list: (j.data || []).map(normalizeVideo) });
  } catch (e) {
    res.status(500).json({ error: "获取相关推荐失败" });
  }
});

// ----------------------------- 点赞 / 投币 / 收藏 -----------------------------
// 参考 WristBilibili 的 likeVideo / coinVideo / favVideo。
async function resolveAid({ aid, bvid }, session) {
  if (aid) return parseInt(aid, 10);
  const data = await fetchView({ bvid }, session);
  if (!data) throw new Error("视频不存在");
  return data.aid;
}

// 获取当前登录用户对该视频的点赞/投币/收藏状态。未登录时返回全部为空状态。
app.get("/api/video/relation", async (req, res) => {
  const bvid = String(req.query.bv || "").trim();
  const aid = parseInt(req.query.av || "", 10) || 0;
  if (!bvid && !aid) return res.status(400).json({ error: "缺少 bv 或 av 参数" });

  const session = getSession(req);
  if (!session || !session.cookies.SESSDATA) {
    return res.json({ liked: false, coin: 0, favorite: false });
  }
  try {
    const u = new URL("https://api.bilibili.com/x/web-interface/archive/relation");
    if (bvid) u.searchParams.set("bvid", bvid);
    else u.searchParams.set("aid", String(aid));
    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code !== 0 || !j.data) return res.json({ liked: false, coin: 0, favorite: false });
    res.json({
      liked: !!j.data.like,
      coin: typeof j.data.coin === "number" ? j.data.coin : (j.data.coin ? 1 : 0),
      favorite: !!j.data.favorite,
    });
  } catch {
    res.json({ liked: false, coin: 0, favorite: false });
  }
});

function likeErrorText(code, fallback) {
  switch (code) {
    case -101: return "登录已失效，请重新扫码登录";
    case -111: return "CSRF 校验失败，请重新登录";
    case -403: return "账号异常，操作被风控拦截";
    case -352: return "操作过于频繁或设备指纹缺失，请稍后再试";
    case 65004: return "取消点赞失败（可能并未点赞）";
    case 65006: return "你已经赞过这个视频啦";
    default: return fallback || "点赞操作失败";
  }
}

function coinErrorText(code, fallback) {
  switch (code) {
    case -101: return "登录已失效，请重新扫码登录";
    case -111: return "CSRF 校验失败，请重新登录";
    case -400: return "请求参数错误（aid/bvid 不匹配）";
    case -403: return "账号异常，操作被风控拦截";
    case -352: return "操作过于频繁或设备指纹缺失，请稍后再试";
    case -104: return "硬币不足";
    case 34005: return "今日投币已达上限，明天再来吧";
    case 34006: return "不能给自己的稿件投币";
    case 65004: return "未点赞（select_like 只能配合已点赞的视频）";
    default: return fallback || "投币操作失败";
  }
}

app.post("/api/video/like", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const bvid = String(req.body.bvid || "").trim();
  const aid = parseInt(req.body.aid, 10) || 0;
  const like = req.body.like ? 1 : 2; // 1:点赞 2:取消赞
  if (!bvid && !aid) return res.status(400).json({ error: "缺少 bvid 或 aid" });

  if (!session.cookies.bili_jct) {
    return res.status(401).json({ code: -111, error: "缺少 CSRF 凭据，请重新登录" });
  }

  try {
    // 与 pilipawa 一致：点赞走老接口 x/web-interface/archive/like，只带 aid+like+csrf，
    // 靠完整的登录 Cookie + Origin/Referer 通过风控，不做 WBI 签名（wbi 后缀接口
    // 对设备指纹校验更严，缺 buvid 关联时反而更容易被拦）。
    const body = new URLSearchParams({
      aid: String(aid),
      like: String(like),
      csrf: session.cookies.bili_jct || "",
    });
    const j = await (await biliFetch("https://api.bilibili.com/x/web-interface/archive/like", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://www.bilibili.com",
        Referer: bvid
          ? `https://www.bilibili.com/video/${bvid}`
          : `https://www.bilibili.com/video/av${aid}`,
      },
      body,
    }, session)).json();
    if (j.code !== 0) {
      return res.status(502).json({ code: j.code, error: likeErrorText(j.code, j.message) });
    }
    res.json({ ok: true });
  } catch (e) {
    console.error("点赞异常:", e);
    res.status(500).json({ error: "点赞操作失败（网络异常）" });
  }
});

app.post("/api/video/coin", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const bvid = String(req.body.bvid || "").trim();
  const aid = parseInt(req.body.aid, 10) || 0;
  const multiply = Math.min(2, Math.max(1, parseInt(req.body.multiply, 10) || 1));
  const selectLike = req.body.select_like ? "1" : "0";
  if (!bvid && !aid) return res.status(400).json({ error: "缺少 bvid 或 aid" });

  if (!session.cookies.bili_jct) {
    return res.status(401).json({ code: -111, error: "缺少 CSRF 凭据，请重新登录" });
  }

  try {
    // 与 pilipawa 一致：投币走老接口 x/web-interface/coin/add，只带 aid+multiply+cross_domain+csrf，
    // 不做 WBI 签名（理由同点赞）。
    const body = new URLSearchParams({
      aid: String(aid),
      multiply: String(multiply),
      select_like: selectLike,
      cross_domain: "true",
      csrf: session.cookies.bili_jct || "",
    });
    const j = await (await biliFetch("https://api.bilibili.com/x/web-interface/coin/add", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://www.bilibili.com",
        Referer: bvid
          ? `https://www.bilibili.com/video/${bvid}`
          : `https://www.bilibili.com/video/av${aid}`,
      },
      body,
    }, session)).json();
    if (j.code !== 0) {
      return res.status(502).json({ code: j.code, error: coinErrorText(j.code, j.message) });
    }
    res.json({ ok: true, data: j.data });
  } catch (e) {
    console.error("投币异常:", e);
    res.status(500).json({ error: "投币操作失败（网络异常）" });
  }
});

// 一键三连错误码文案（与点赞/投币同源的常见错误）
function tripleErrorText(code, fallback) {
  switch (code) {
    case -101: return "登录已失效，请重新扫码登录";
    case -111: return "CSRF 校验失败，请重新登录";
    case -104: return "硬币不足，无法完成三连";
    case -400: return "请求参数错误";
    case -403: return "账号异常，操作被风控拦截";
    case -352: return "操作过于频繁或设备信息缺失，请稍后再试";
    case 10003: return "不存在该稿件";
    default: return fallback || "一键三连失败";
  }
}

// 一键三连：官方组合接口 x/web-interface/archive/like/triple，一次请求同时完成
// 点赞 + 投币（默认 2 枚）+ 收藏到默认收藏夹。无需 WBI 签名（同点赞/投币的老接口风格）。
// 返回 data: { like: bool, coin: bool, fav: bool, multiply: 实际投币枚数 }。
app.post("/api/video/triple", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const bvid = String(req.body.bvid || "").trim();
  const aid = parseInt(req.body.aid, 10) || 0;
  if (!bvid && !aid) return res.status(400).json({ error: "缺少 bvid 或 aid" });

  if (!session.cookies.bili_jct) {
    return res.status(401).json({ code: -111, error: "缺少 CSRF 凭据，请重新登录" });
  }

  try {
    const body = new URLSearchParams({ csrf: session.cookies.bili_jct || "" });
    if (bvid) body.set("bvid", bvid); else body.set("aid", String(aid));
    const j = await (await biliFetch("https://api.bilibili.com/x/web-interface/archive/like/triple", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://www.bilibili.com",
        Referer: bvid
          ? `https://www.bilibili.com/video/${bvid}`
          : `https://www.bilibili.com/video/av${aid}`,
      },
      body,
    }, session)).json();
    if (j.code !== 0) {
      return res.status(502).json({ code: j.code, error: tripleErrorText(j.code, j.message) });
    }
    res.json({ ok: true, data: j.data || {} });
  } catch (e) {
    console.error("三连异常:", e);
    res.status(500).json({ error: "一键三连失败（网络异常）" });
  }
});



// 收藏/取消收藏：统一收进登录用户的默认收藏夹(收藏夹列表中的第一个)。
app.post("/api/video/favorite", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const aid = parseInt(req.body.aid, 10) || 0;
  const action = req.body.action === "remove" ? "remove" : "add";
  if (!aid) return res.status(400).json({ error: "缺少 aid" });
  try {
    const listUrl = new URL("https://api.bilibili.com/x/v3/fav/folder/created/list-all");
    listUrl.searchParams.set("up_mid", String(session.user?.mid || session.cookies.DedeUserID || ""));
    listUrl.searchParams.set("type", "2");
    const listJson = await (await biliFetch(listUrl.toString(), {}, session)).json();
    const defaultFolder = listJson.data?.list?.[0];
    if (listJson.code !== 0 || !defaultFolder) {
      return res.status(502).json({ error: "未找到可用的收藏夹" });
    }

    // 2026 起 x/v3/fav/resource/deal 强制要求 WBI 签名（见接口清单“2026 年新增鉴权要点”）。
    const signedParams = await signWbi({
      rid: String(aid),
      type: "2",
      add_media_ids: action === "add" ? String(defaultFolder.id) : "",
      del_media_ids: action === "remove" ? String(defaultFolder.id) : "",
      csrf: session.cookies.bili_jct || "",
      platform: "web",
    }, session);
    const body = new URLSearchParams(signedParams);
    const j = await (await biliFetch("https://api.bilibili.com/x/v3/fav/resource/deal", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    }, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "收藏操作失败" });
    res.json({ ok: true, folder: defaultFolder.title });
  } catch {
    res.status(500).json({ error: "收藏操作失败" });
  }
});

// 列出当前用户的收藏夹（含当前视频是否已被收藏到各夹）
app.get("/api/video/fav/folders", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const aid = parseInt(req.query.aid, 10) || 0;
  try {
    const upMid = String(session.user?.mid || session.cookies.DedeUserID || "");
    const listUrl = new URL("https://api.bilibili.com/x/v3/fav/folder/created/list-all");
    listUrl.searchParams.set("up_mid", upMid);
    listUrl.searchParams.set("type", "2");
    if (aid) listUrl.searchParams.set("rid", String(aid));
    listUrl.searchParams.set("creator", upMid);
    const j = await (await biliFetch(listUrl.toString(), {}, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "获取收藏夹失败" });
    const list = (j.data?.list || []).map(f => ({
      id: f.id,
      title: f.title,
      count: f.media_count || 0,
      cover: f.cover || "",
      checked: !!(f.fav_state || f.faved || f.status === 1 || f.has_media),
    }));
    res.json({ list });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "获取收藏夹失败" });
  }
});

// 切换某个收藏夹的收藏状态
app.post("/api/video/fav/toggle", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const aid = parseInt(req.body.aid, 10) || 0;
  const folderId = parseInt(req.body.folder_id, 10) || 0;
  const checked = !!req.body.checked;
  if (!aid || !folderId) return res.status(400).json({ error: "缺少参数" });
  try {
    const signedParams = await signWbi({
      rid: String(aid),
      type: "2",
      add_media_ids: checked ? String(folderId) : "",
      del_media_ids: checked ? "" : String(folderId),
      csrf: session.cookies.bili_jct || "",
      platform: "web",
    }, session);
    const j = await (await biliFetch("https://api.bilibili.com/x/v3/fav/resource/deal", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(signedParams).toString(),
    }, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "操作失败" });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "操作失败" });
  }
});

// ----------------------------- 评论区 -----------------------------
// 评论区对象类型：1 视频；11 图文(相簿)；12 专栏；17 动态。其它一律按视频处理，避免被乱传。
function commentType(raw) {
  const t = String(raw == null ? "" : raw).trim();
  return ["1", "11", "12", "17"].includes(t) ? t : "1";
}
// oid 当字符串处理：动态/图文的 oid 是 18~19 位整数，parseInt 会丢精度
function commentOid(raw) {
  const s = String(raw == null ? "" : raw).trim();
  return /^\d{1,20}$/.test(s) ? s : "";
}

// 参考 WristBilibili 的 getReply/getReply(sub)，接口不强制要求 WBI 签名。
app.get("/api/comments", async (req, res) => {
  const rtype = commentType(req.query.type);
  const bvid = String(req.query.bv || "").trim();
  const aid = parseInt(req.query.av || "", 10) || 0;
  const rawOid = commentOid(req.query.oid);
  const next = parseInt(req.query.next, 10) || 0;
  const seekRpid = String(req.query.seek_rpid || "").trim();
  if (rtype === "1" ? (!bvid && !aid && !rawOid) : !rawOid) return res.status(400).json({ error: "缺少 bv / av / oid 参数" });

  try {
    const session = getSession(req);
    const resolvedAid = rtype === "1" && !rawOid ? await resolveAid({ aid, bvid }, session) : rawOid;
    await ensureCookie();

    const u = new URL("https://api.bilibili.com/x/v2/reply/main");
    u.searchParams.set("oid", String(resolvedAid));
    u.searchParams.set("type", rtype);
    u.searchParams.set("mode", "3");
    u.searchParams.set("next", String(next));
    u.searchParams.set("plat", "1");
    // 刚发完评论后拉第一页时带上 seek_rpid：把这条 0 赞新评论稳定置顶，
    // 否则"最热"排序下自己刚发的评论挤不进第一页，刷新就"消失"。
    if (seekRpid && next === 0) u.searchParams.set("seek_rpid", seekRpid);

    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "评论加载失败" });

    res.json({
      aid: resolvedAid,
      count: j.data?.cursor?.all_count ?? 0,
      isEnd: !!j.data?.cursor?.is_end,
      next: j.data?.cursor?.next ?? next + 1,
      list: (j.data?.replies || []).map(normalizeReply),
    });
  } catch (e) {
    res.status(500).json({ error: e.message || "评论加载失败" });
  }
});

// 展开某条评论的完整子回复列表。
app.get("/api/comments/replies", async (req, res) => {
  const rtype = commentType(req.query.type);
  const aid = commentOid(req.query.av ?? req.query.oid);
  const root = String(req.query.root || "").trim();
  const pn = Math.max(1, parseInt(req.query.pn, 10) || 1);
  if (!aid || !root) return res.status(400).json({ error: "缺少 av 或 root 参数" });

  try {
    const session = getSession(req);
    const u = new URL("https://api.bilibili.com/x/v2/reply/reply");
    u.searchParams.set("oid", String(aid));
    u.searchParams.set("type", rtype);
    u.searchParams.set("root", root);
    u.searchParams.set("ps", "10");
    u.searchParams.set("pn", String(pn));

    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "回复加载失败" });

    res.json({ list: (j.data?.replies || []).map(normalizeReply) });
  } catch (e) {
    res.status(500).json({ error: e.message || "回复加载失败" });
  }
});

// 点赞 / 取消点赞 一条评论（含楼中楼子回复）。
// 参考 WristBilibili 的 likeReply：x/v2/reply/action。
app.post("/api/comments/like", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const rtype = commentType(req.body.type);
  const aid = commentOid(req.body.aid ?? req.body.oid);
  const rpid = String(req.body.rpid || "").trim();
  const like = req.body.like ? 1 : 0; // 1:点赞 0:取消
  if (!aid || !rpid) return res.status(400).json({ error: "缺少 aid 或 rpid" });
  try {
    const body = new URLSearchParams({
      oid: String(aid),
      type: rtype,
      rpid,
      action: String(like),
      jsonp: "jsonp",
      csrf: session.cookies.bili_jct || "",
    });
    const j = await (await biliFetch("https://api.bilibili.com/x/v2/reply/action", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    }, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "评论点赞失败" });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "评论点赞失败" });
  }
});

// 发表评论 / 回复评论。
// 参考 WristBilibili 的 sendReply：x/v2/reply/add。root/parent 都传 rpid 表示回复某条主评论。
app.post("/api/comments/send", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const rtype = commentType(req.body.type);
  const aid = commentOid(req.body.aid ?? req.body.oid);
  const message = String(req.body.message || "").trim();
  const root = String(req.body.root || "").trim();
  const parent = String(req.body.parent || "").trim();
  // 附图：只收 B 站图床（*.hdslb.com）的 https 地址，最多 9 张
  const pictures = (Array.isArray(req.body.pictures) ? req.body.pictures : []).slice(0, 9).map((p) => {
    let host = "";
    try { const u = new URL(String(p && p.url || "")); host = u.protocol === "https:" ? u.hostname : ""; } catch {}
    if (!host || !(host === "hdslb.com" || host.endsWith(".hdslb.com"))) return null;
    return { img_src: String(p.url), img_width: Number(p.width) || 0, img_height: Number(p.height) || 0, img_size: Number(p.size) || 0 };
  }).filter(Boolean);
  if (!aid || (!message && !pictures.length)) return res.status(400).json({ error: "缺少 aid 或评论内容" });
  try {
    const body = new URLSearchParams({
      oid: String(aid),
      type: rtype,
      message,
      plat: "1",
      csrf: session.cookies.bili_jct || "",
    });
    if (pictures.length) body.set("pictures", JSON.stringify(pictures));
    if (root) {
      body.set("root", root);
      body.set("parent", parent || root);
    }
    const j = await (await biliFetch("https://api.bilibili.com/x/v2/reply/add", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    }, session)).json();
    if (j.code !== 0) {
      return res.status(502).json({ error: (j.message || "发送评论失败") + "（code=" + j.code + "）" });
    }
    // rpid 单独给一份：前端拿它当 seek_rpid 用，把这条评论顶到列表最前面
    const upReply = j.data?.reply;
    res.json({
      ok: true,
      rpid: j.data?.rpid ? String(j.data.rpid) : (upReply?.rpid ? String(upReply.rpid) : ""),
      reply: upReply ? normalizeReply(upReply) : null,
    });
  } catch {
    res.status(500).json({ error: "发送评论失败" });
  }
});

// 删除自己的评论 / 回复。x/v2/reply/del，仅能删自己发的。
app.post("/api/comments/delete", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const rtype = commentType(req.body.type);
  const aid = commentOid(req.body.aid ?? req.body.oid);
  const rpid = String(req.body.rpid || "").trim();
  if (!aid || !rpid) return res.status(400).json({ error: "缺少 aid 或 rpid" });
  try {
    const body = new URLSearchParams({
      oid: String(aid),
      type: rtype,
      rpid,
      csrf: session.cookies.bili_jct || "",
    });
    const j = await (await biliFetch("https://api.bilibili.com/x/v2/reply/del", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    }, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "删除评论失败" });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "删除评论失败" });
  }
});

// 表情面板：x/emote/user/panel/web?business=reply。
// 登录后返回默认表情 + 用户已购买 / 大会员专属表情。匿名也能拿到默认表情。
app.get("/api/emotes", async (req, res) => {
  const session = getSession(req);
  const business = req.query.business || "reply";
  try {
    const j = await (await biliFetch(
      `https://api.bilibili.com/x/emote/user/panel/web?business=${encodeURIComponent(business)}`,
      {},
      session
    )).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "表情加载失败" });

    const pkgs = j.data?.packages || [];
    const emoteMap = j.data?.emote || {};
    const list = pkgs
      .map((p) => {
        const id = p.package_id ?? p.id;
        const arr = emoteMap[String(id)] || p.emote || [];
        return {
          id,
          name: p.package_name || p.text || "",
          icon: normalizeImgUrl(p.package_url || ""),
          emojis: arr
            .map((e) => ({
              text: e.text || e.emoji_name || "",
              url: normalizeImgUrl(e.url || ""),
              size: e.meta?.size || 1,
            }))
            .filter((e) => e.text && e.url),
        };
      })
      .filter((p) => p.emojis.length);
    res.json({ list });
  } catch (e) {
    console.error("表情面板异常:", e && e.message);
    res.status(500).json({ error: "表情加载失败" });
  }
});

// 评论正文里的表情映射：把 [微笑] 这类占位符映射到表情图 URL。
// B 站 reply 返回里表情实际是 content.emote 对象（key 形如 "[doge]"）；
// 个别新结构可能是 content.emoji 数组，两种都兼容。
function normalizeReplyEmoji(content) {
  const out = {};
  for (const e of content?.emoji || []) {
    const rawName = e.emoji_name || e.text || "";
    const name = String(rawName).replace(/^\[|\]$/g, "");
    if (name && e.url) out[name] = normalizeImgUrl(e.url);
  }
  const emoteObj = content?.emote;
  if (emoteObj && typeof emoteObj === "object") {
    for (const [key, e] of Object.entries(emoteObj)) {
      const rawName = (e && (e.text || e.emoji_name)) || key;
      const name = String(rawName).replace(/^\[|\]$/g, "");
      const url = e && e.url;
      if (name && url && !out[name]) out[name] = normalizeImgUrl(url);
    }
  }
  return out;
}

// 评论附图：content.pictures 数组里的图片。
function normalizeReplyPictures(content) {
  return (content?.pictures || [])
    .map((p) => ({
      src: normalizeImgUrl(p.img_src || ""),
      width: p.img_width || 0,
      height: p.img_height || 0,
    }))
    .filter((p) => p.src);
}

function normalizeReply(item) {
  return {
    rpid: item.rpid,
    mid: item.member?.mid ?? 0,
    uname: item.member?.uname || "",
    avatar: normalizeImgUrl(item.member?.avatar || ""),
    message: item.content?.message || "",
    emoji: normalizeReplyEmoji(item.content),
    pictures: normalizeReplyPictures(item.content),
    like: item.like ?? 0,
    liked: item.action === 1, // action: 0=未操作 1=已点赞 2=已点踩
    rcount: item.rcount ?? (item.replies ? item.replies.length : 0),
    ctime: item.ctime || 0,
    replies: (item.replies || []).slice(0, 3).map((sub) => ({
      rpid: sub.rpid,
      mid: sub.member?.mid ?? 0,
      uname: sub.member?.uname || "",
      avatar: normalizeImgUrl(sub.member?.avatar || ""),
      message: sub.content?.message || "",
      emoji: normalizeReplyEmoji(sub.content),
      pictures: normalizeReplyPictures(sub.content),
      like: sub.like ?? 0,
      liked: sub.action === 1,
      ctime: sub.ctime || 0,
    })),
  };
}

// ----------------------------- 弹幕 -----------------------------
const DANMAKU_MODE_MAP = { 1: 0, 2: 0, 3: 0, 4: 2, 5: 1, 6: 0, 7: 0, 8: 0 };

function decodeXmlEntities(str) {
  return str.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}
function parseDanmakuXml(xml) {
  const list = [];
  const re = /<d p="([^"]+)">([\s\S]*?)<\/d>/g;
  let m;
  while ((m = re.exec(xml))) {
    const a = m[1].split(",");
    const text = decodeXmlEntities(m[2]).trim();
    if (!text) continue;
    const time = parseFloat(a[0]) || 0;
    const biliMode = parseInt(a[1], 10) || 1;
    const colorDec = parseInt(a[3], 10);
    list.push({
      text, time,
      color: "#" + (Number.isFinite(colorDec) ? colorDec : 0xffffff).toString(16).padStart(6, "0"),
      mode: DANMAKU_MODE_MAP[biliMode] ?? 0
    });
  }
  list.sort((a,b) => a.time - b.time);
  return list.length > 6000 ? list.filter((_, i) => i % Math.ceil(list.length / 6000) === 0) : list;
}

app.get("/api/danmaku", async (req, res) => {
  const cid = String(req.query.cid || "").trim();
  if (!cid) return res.status(400).json({ error: "缺少 cid 参数" });
  try {
    const session = getSession(req);
    const r = await biliFetch(`https://api.bilibili.com/x/v1/dm/list.so?oid=${encodeURIComponent(cid)}`, {}, session);
    const xml = await r.text();
    const list = parseDanmakuXml(xml);
    res.json({ total: list.length, list });
  } catch {
    res.status(500).json({ error: "获取弹幕失败" });
  }
});

// 发送视频弹幕。POST https://api.bilibili.com/x/v2/dm/post，需登录 cookie + csrf。
app.post("/api/danmaku/send", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const cid = parseInt(req.body.cid, 10) || 0;
  const msg = String(req.body.msg || "").trim().slice(0, 30);
  const progress = Number(req.body.progress) || 0; // 秒
  if (!cid || !msg) return res.status(400).json({ error: "缺少 cid 或弹幕内容" });
  try {
    const bodyParams = {
      type: "1",
      oid: String(cid),
      msg,
      bvid: String(req.body.bvid || ""),
      progress: String(Math.round(progress * 1000)),
      color: String(req.body.color || "16777215"),
      fontsize: "25",
      pool: "0",
      mode: String(req.body.mode || "1"),
      rnd: String(Math.floor(Date.now() / 1000)),
      csrf: session.cookies.bili_jct || "",
    };
    const signed = await signWbi(bodyParams, session);
    const upstream = await biliFetch("https://api.bilibili.com/x/v2/dm/post", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Referer": `https://www.bilibili.com/video/${req.body.bvid || ""}`,
      },
      body: new URLSearchParams(signed).toString(),
    }, session);
    const j = await upstream.json();
    if (j.code !== 0) {
      return res.status(502).json({ error: (j.message || "弹幕发送失败") + "（code=" + j.code + "）" });
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "弹幕发送失败" });
  }
});

// ----------------------------- 历史记录 -----------------------------
app.get("/api/history", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const ownMid = String(session.user?.mid || session.cookies.DedeUserID || "");
  const qMid = String(parseInt(req.query.mid, 10) || "");
  // 历史记录是私密数据，B 站没有查看他人历史的接口：明确拒绝，前端据此隐藏"历史记录"按钮。
  if (qMid && qMid !== ownMid) {
    return res.status(403).json({ error: "无法查看他人的历史记录" });
  }
  try {
    const ps = Math.min(Math.max(parseInt(req.query.ps, 10) || 30, 1), 30);

    // 新版游标接口（推荐）：支持视频 / 直播 / 专栏 / 番剧混合，翻页参数由上一页
    // 的 data.cursor 原样回传。旧版 x/v2/history 走 pn/ps 仍可用，但只能拿纯视频。
    // 见接口清单 HistoryApi.getHistory。
    const u = new URL("https://api.bilibili.com/x/web-interface/history/cursor");
    u.searchParams.set("ps", String(ps));
    u.searchParams.set("type", "archive"); // 只要视频稿件，直播/专栏/番剧不要（与 pilipawa 一致）
    const max = String(req.query.max || "").trim();
    const viewAt = String(req.query.view_at || "").trim();
    const business = String(req.query.business || "").trim();
    if (max) u.searchParams.set("max", max);
    if (viewAt) u.searchParams.set("view_at", viewAt);
    if (business) u.searchParams.set("business", business);

    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "历史记录获取失败" });

    const data = j.data || {};
    const cursor = data.cursor || {};
    res.json({
      mid: ownMid,
      list: (data.list || []).map(normalizeHistoryItem),
      cursor: {
        max: cursor.max ?? 0,
        view_at: cursor.view_at ?? 0,
        business: cursor.business ?? "",
      },
      hasMore: !!(cursor.max || cursor.view_at),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "历史记录获取失败" });
  }
});

app.post("/api/history/delete", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const aid = String(req.body.aid || "").trim();
  if (!aid) return res.status(400).json({ error: "缺少 aid" });
  try {
    const body = new URLSearchParams({
      kid: `archive_${aid}`,
      csrf: session.cookies.bili_jct || "",
    });
    const j = await (await biliFetch("https://api.bilibili.com/x/v2/history/delete", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    }, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "删除失败" });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "删除历史记录失败" });
  }
});

// 播放心跳：参考 WristBilibili 的 /x/report/web/heartbeat。
// B 站没有单独的"添加历史记录"接口，心跳就是写入点：第一次上报把视频写进历史列表，
// 之后每次上报更新 played_time（看到第几秒），换设备登录同一账号"继续播放"就能续上。
// 参数与 pilipawa 对齐：始终 play_type=1，按播放中心跳上报，是否看完由 played_time 逼近时长判定。
app.post("/api/history/heartbeat", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const aid = parseInt(req.body.aid, 10) || 0;
  const cid = parseInt(req.body.cid, 10) || 0;
  const playTime = Math.max(0, parseInt(req.body.played_time, 10) || 0);
  if (!aid || !cid) return res.status(400).json({ error: "缺少 aid/cid" });
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const body = new URLSearchParams({
      aid: String(aid),
      cid: String(cid),
      mid: String(session.user?.mid || session.cookies.DedeUserID || ""),
      csrf: session.cookies.bili_jct || "",
      played_time: String(playTime),
      realtime: String(playTime),
      start_ts: String(nowSec - playTime),
      type: "3",
      dt: "2",
      play_type: "1",
    });
    const j = await (await biliFetch("https://api.bilibili.com/x/report/web/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    }, session)).json();
    res.json({ code: j.code, message: j.message });
  } catch (e) {
    res.status(500).json({ error: "历史心跳提交失败" });
  }
});

// ----------------------------- 收藏夹 -----------------------------
app.get("/api/favorites", async (req, res) => {
  let session = getSession(req);
  const ownMid = String(session?.user?.mid || session?.cookies?.DedeUserID || "");
  const qMid = String(parseInt(req.query.mid, 10) || "");
  const viewingOther = !!qMid && qMid !== ownMid;
  // 看自己的收藏夹必须登录；看别人的只能拿到对方公开的收藏夹，登录与否都可以尝试。
  if (!viewingOther) {
    session = requireSession(req, res);
    if (!session) return;
  }
  const upMid = viewingOther ? qMid : ownMid;
  try {
    const u = new URL("https://api.bilibili.com/x/v3/fav/folder/created/list-all");
    u.searchParams.set("up_mid", upMid);
    u.searchParams.set("type", "2");
    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "收藏夹获取失败" });
    res.json({ mid: upMid, list: j.data?.list || [] });
  } catch {
    res.status(500).json({ error: "收藏夹获取失败" });
  }
});

app.get("/api/favorites/:mediaId", async (req, res) => {
  // 公开收藏夹无需登录即可读取；私密收藏夹由 B 站按登录态返回权限错误。
  const session = getSession(req);
  try {
    const u = new URL("https://api.bilibili.com/x/v3/fav/resource/list");
    u.searchParams.set("media_id", String(req.params.mediaId));
    u.searchParams.set("platform", "web");
    u.searchParams.set("ps", String(Math.min(parseInt(req.query.ps, 10) || 20, 20)));
    u.searchParams.set("pn", String(Math.max(1, parseInt(req.query.pn, 10) || 1)));
    u.searchParams.set("order", "mtime");
    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "收藏内容获取失败" });
    res.json({
      info: j.data?.info || null,
      list: (j.data?.medias || []).map(normalizeVideo),
      total: j.data?.info?.media_count ?? (j.data?.medias || []).length,
      hasMore: !!j.data?.has_more,
    });
  } catch {
    res.status(500).json({ error: "收藏内容获取失败" });
  }
});

app.post("/api/favorites/deal", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const aid = parseInt(req.body.aid, 10) || 0;
  const add = String(req.body.add_media_ids || "").trim();
  const del = String(req.body.del_media_ids || "").trim();
  if (!aid) return res.status(400).json({ error: "缺少 aid" });
  try {
    // 2026 起 x/v3/fav/resource/deal 强制要求 WBI 签名（见接口清单 FavorVideoApi /
    // VideoApi.favVideo：新库实测还需 WBI 签名）。不签名会被风控挡下并返回 -101/-403，
    // 容易误判成"未登录"。
    const signedParams = await signWbi({
      rid: String(aid),
      type: "2",
      add_media_ids: add,
      del_media_ids: del,
      csrf: session.cookies.bili_jct || "",
      platform: "web",
    }, session);
    const body = new URLSearchParams(signedParams);
    const j = await (await biliFetch("https://api.bilibili.com/x/v3/fav/resource/deal", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    }, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "收藏操作失败" });
    res.json({ ok: true, data: j.data });
  } catch {
    res.status(500).json({ error: "收藏操作失败" });
  }
});

// ----------------------------- 关注 / 用户空间 -----------------------------
// space 系列接口风控较严（-352），除 WBI 签名外再补一组 dm_img_* 参数。
const SPACE_DM_PARAMS = {
  dm_img_list: "[]",
  dm_img_str: "V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ",
  dm_cover_img_str: "QU5HTEUgKEludGVsLCBJbnRlbChSKSBVSEQgR3JhcGhpY3MgNjMwIERpcmVjdDNEMTEgdnNfNV8wIHBzXzVfMCwgRDNEMTEpR29vZ2xlIEluYy4gKEludGVsKQ",
  dm_img_inter: '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}',
};

async function biliSignedGet(url, params, session) {
  const signed = await signWbi(params, session);
  const u = new URL(url);
  for (const [k, v] of Object.entries(signed)) u.searchParams.set(k, String(v));
  const r = await biliFetch(u.toString(), {
    headers: { Referer: `https://space.bilibili.com/${params.mid || ""}/` },
  }, session);
  return r.json();
}

function spaceErrorText(code, fallback) {
  switch (code) {
    case -101: return "请先登录 B 站账号";
    case -352:
    case -799: return "B 站风控拦截了本次请求，请稍后重试";
    case -404: return "该用户不存在";
    default: return fallback || "获取用户信息失败";
  }
}

function followErrorText(code, fallback) {
  switch (code) {
    case -101: return "登录已失效，请重新扫码登录";
    case -111: return "CSRF 校验失败，请重新登录";
    case -352: return "操作过于频繁或设备指纹缺失，请稍后再试";
    case -403: return "账号异常，操作被风控拦截";
    case 22001: return "不能关注自己";
    case 22002: return "因对方隐私设置，你还不能关注 ta";
    case 22003: return "你已将对方拉黑，请先解除拉黑";
    case 22009: return "关注数量已达上限";
    case 22013: return "对方账号已注销";
    case 22015: return "账号异常，请稍后再试";
    default: return fallback || "关注操作失败";
  }
}

// 当前登录用户是否已关注 mid。未登录 / 查询失败时按"未关注"返回，不报错。
app.get("/api/relation", async (req, res) => {
  const mid = parseInt(req.query.mid, 10) || 0;
  if (!mid) return res.status(400).json({ error: "缺少 mid 参数" });
  const session = getSession(req);
  if (!session || !session.cookies.SESSDATA) return res.json({ loggedIn: false, following: false });
  try {
    const u = new URL("https://api.bilibili.com/x/relation");
    u.searchParams.set("fid", String(mid));
    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code !== 0 || !j.data) return res.json({ loggedIn: true, following: false, known: false });
    // attribute: 0 未关注 / 1 悄悄关注 / 2 已关注 / 6 已互粉 / 128 已拉黑
    const attr = j.data.attribute;
    res.json({ loggedIn: true, following: attr === 1 || attr === 2 || attr === 6, known: true });
  } catch {
    res.json({ loggedIn: true, following: false, known: false });
  }
});

// 关注 / 取消关注：POST { fid, act }，act=1 关注，act=2 取消关注。
app.post("/api/follow", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const fid = parseInt(req.body.fid, 10) || 0;
  const act = parseInt(req.body.act, 10) === 2 ? 2 : 1;
  if (!fid) return res.status(400).json({ error: "缺少 fid" });
  if (!session.cookies.bili_jct) {
    return res.status(401).json({ code: -111, error: "缺少 CSRF 凭据，请重新登录" });
  }
  try {
    const body = new URLSearchParams({
      fid: String(fid),
      act: String(act),
      re_src: "11",
      csrf: session.cookies.bili_jct,
    });
    const j = await (await biliFetch("https://api.bilibili.com/x/relation/modify", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: `https://space.bilibili.com/${fid}/`,
      },
      body,
    }, session)).json();
    // 22014：已经关注过了 —— 对前端来说目标状态已达成，按成功处理。
    if (j.code === 0 || (act === 1 && j.code === 22014)) return res.json({ ok: true, following: act === 1 });
    res.status(502).json({ code: j.code, error: followErrorText(j.code, j.message) });
  } catch (e) {
    console.error("关注异常:", e);
    res.status(500).json({ error: "关注操作失败（网络异常）" });
  }
});

// 用户资料：优先走 space/wbi/acc/info，被风控时回退到 web-interface/card。
async function fetchUserProfile(mid, session) {
  try {
    const j = await biliSignedGet("https://api.bilibili.com/x/space/wbi/acc/info", {
      mid: String(mid), platform: "web", web_location: "1550101", ...SPACE_DM_PARAMS,
    }, session);
    if (j.code === 0 && j.data) {
      const d = j.data;
      return {
        mid: d.mid || mid,
        uname: d.name || "",
        face: d.face || "",
        sign: d.sign || "",
        level: d.level ?? null,
        vipStatus: d.vip?.status === 1 ? 1 : 0,
        isFollowed: !!d.is_followed,
      };
    }
    if (j.code === -404) throw Object.assign(new Error(spaceErrorText(-404)), { code: -404 });
  } catch (e) {
    if (e.code === -404) throw e;
  }
  const u = new URL("https://api.bilibili.com/x/web-interface/card");
  u.searchParams.set("mid", String(mid));
  u.searchParams.set("photo", "false");
  const j = await (await biliFetch(u.toString(), {}, session)).json();
  if (j.code !== 0 || !j.data?.card) {
    throw Object.assign(new Error(spaceErrorText(j.code, j.message)), { code: j.code });
  }
  const c = j.data.card;
  return {
    mid: Number(c.mid) || mid,
    uname: c.name || "",
    face: c.face || "",
    sign: c.sign || "",
    level: c.level_info?.current_level ?? null,
    vipStatus: c.vip?.vipStatus === 1 || c.vip?.status === 1 ? 1 : 0,
    isFollowed: !!j.data.following,
  };
}

app.get("/api/user/:mid", async (req, res) => {
  const mid = parseInt(req.params.mid, 10) || 0;
  if (!mid) return res.status(400).json({ error: "无效的 mid" });
  const session = getSession(req);
  try {
    const [profile, rel] = await Promise.all([
      fetchUserProfile(mid, session),
      fetchRelationStat(mid, session),
    ]);
    res.json({ ...profile, follower: rel.follower, following: rel.following });
  } catch (e) {
    res.status(502).json({ code: e.code, error: e.message || "获取用户信息失败" });
  }
});

// 关注/粉丝列表
app.get("/api/relation/list", async (req, res) => {
  const session = getSession(req);
  const mid = parseInt(req.query.mid || "", 10);
  const type = String(req.query.type || "following"); // following | follower
  const pn = Math.max(1, parseInt(req.query.pn, 10) || 1);
  if (!mid) return res.status(400).json({ error: "缺少 mid" });
  try {
    const api = type === "follower" ? "x/relation/followers" : "x/relation/followings";
    const u = new URL(`https://api.bilibili.com/${api}`);
    u.searchParams.set("vmid", String(mid));
    u.searchParams.set("pn", String(pn));
    u.searchParams.set("ps", "20");
    u.searchParams.set("order", "desc");
    u.searchParams.set("platform", "web");
    const r = await biliFetch(u.toString(), {}, session);
    const j = await r.json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "获取失败" });
    const list = (j.data?.list || []).map(u => ({
      mid: u.mid || null,
      uname: u.uname || "",
      face: u.face || "",
      sign: u.sign || "",
      live: u.live_room_status === 1 || (u.live_room && u.live_room.liveStatus === 1),
    }));
    res.json({ list, total: j.data?.total ?? list.length, hasMore: list.length >= 20, pn, ps: 20 });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "获取列表失败" });
  }
});

function parseDurationText(v) {
  if (typeof v === "number") return v;
  return String(v || "")
    .split(":")
    .map((n) => parseInt(n, 10) || 0)
    .reduce((acc, n) => acc * 60 + n, 0);
}

function normalizeSpaceVideo(v) {
  const pic = v.pic || v.cover || "";
  return {
    bvid: v.bvid || "",
    aid: v.aid || null,
    title: sanitizeTitle(v.title || ""),
    author: v.author || "",
    pic: pic.startsWith("//") ? `https:${pic}` : pic,
    play: typeof v.play === "number" ? v.play : (v.stat?.view ?? null), // 部分稿件 play 为 "--"
    danmaku: v.video_review ?? v.stat?.danmaku ?? null,
    duration: parseDurationText(v.length ?? v.duration),
    pubdate: v.created || v.pubdate || v.ctime || 0,
    description: v.description || v.desc || "",
  };
}

// 某个用户的投稿视频。order: pubdate(最新发布) / click(最多播放) / stow(最多收藏)。
app.get("/api/user/:mid/videos", async (req, res) => {
  const mid = parseInt(req.params.mid, 10) || 0;
  if (!mid) return res.status(400).json({ error: "无效的 mid" });
  const pn = Math.max(1, parseInt(req.query.pn, 10) || 1);
  const ps = Math.min(Math.max(parseInt(req.query.ps, 10) || 30, 1), 40);
  const order = ["pubdate", "click", "stow"].includes(req.query.order) ? req.query.order : "pubdate";
  const session = getSession(req);

  let failed = null;
  try {
    const j = await biliSignedGet("https://api.bilibili.com/x/space/wbi/arc/search", {
      mid: String(mid), ps: String(ps), pn: String(pn), order, tid: "0", keyword: "",
      platform: "web", web_location: "1550101", order_avoided: "true", ...SPACE_DM_PARAMS,
    }, session);
    if (j.code === 0 && j.data?.list) {
      const list = (j.data.list.vlist || []).map(normalizeSpaceVideo);
      const count = j.data.page?.count ?? list.length;
      return res.json({ list, page: { pn, ps, count }, hasMore: pn * ps < count });
    }
    failed = { code: j.code, message: j.message };
  } catch (e) {
    failed = { code: -1, message: e.message };
  }

  // 回退：arc/search 被风控时，用 series/recArchivesByKeywords 拿最近一批投稿（不支持排序和翻页）。
  if (pn === 1) {
    try {
      const u = new URL("https://api.bilibili.com/x/series/recArchivesByKeywords");
      u.searchParams.set("mid", String(mid));
      u.searchParams.set("keywords", "");
      u.searchParams.set("ps", "50");
      const j = await (await biliFetch(u.toString(), {
        headers: { Referer: `https://space.bilibili.com/${mid}/` },
      }, session)).json();
      if (j.code === 0 && Array.isArray(j.data?.archives)) {
        const list = j.data.archives.map(normalizeSpaceVideo);
        return res.json({ list, page: { pn: 1, ps: list.length, count: list.length }, hasMore: false, fallback: true });
      }
    } catch {}
  }
  res.status(502).json({ code: failed?.code, error: spaceErrorText(failed?.code, failed?.message || "投稿视频获取失败") });
});

// ============================= 直播 =============================
// 数据来源（2026-09）：
//   - 房间信息：api.live.bilibili.com/room/v1/Room/get_info（匿名可用）
//   - 主播信息：api.live.bilibili.com/live_user/v1/Master/info（匿名可用）
//   - 批量直播状态：api.live.bilibili.com/room/v1/Room/get_status_info_by_uids（按 uid 批量查，匿名可用）
//   - 关注的正在直播的 UP：api.live.bilibili.com/relation/v1/feed/getList（需登录）
//   - 首页/分区推荐直播：api.live.bilibili.com/xlive/web-interface/v1/second/getList（匿名可用）
//   - 取流（HLS）：api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo（匿名可用，登录可获取更高清晰度）
// 这些接口不在原始接口清单里，是本次按 2026-09 实测/开源客户端资料补的，字段可能随官方调整变化。

function normalizeLiveRoom(r) {
  return {
    roomId: r.roomid ?? r.room_id ?? r.roomId ?? null,
    uid: r.uid ?? null,
    uname: sanitizeTitle(r.uname || r.owner_name || ""),
    face: normalizeImgUrl(r.face || r.uface || ""),
    title: sanitizeTitle(r.title || ""),
    cover: normalizeImgUrl(r.cover || r.system_cover || r.user_cover || ""),
    online: r.online ?? null,
    area: r.area_name || r.area_name_v2 || r.area_v2_name || "",
    parentArea: r.parent_name || r.parent_area_name || r.area_v2_parent_name || "",
  };
}

// 按 uid 批量查直播状态：{ [uid]: { liveStatus, roomId, title, cover, online, uname, face } }
async function fetchLiveStatusByUids(uids, session) {
  const list = Array.from(new Set((uids || []).map((n) => parseInt(n, 10)).filter(Boolean))).slice(0, 50);
  if (!list.length) return {};
  try {
    const body = new URLSearchParams();
    list.forEach((uid) => body.append("uids[]", String(uid)));
    const r = await biliFetch("https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    }, session);
    const j = await r.json();
    if (j.code !== 0 || !j.data) return {};
    const out = {};
    for (const [uid, d] of Object.entries(j.data)) {
      out[uid] = {
        liveStatus: d.live_status ?? 0,
        roomId: d.room_id ?? null,
        title: sanitizeTitle(d.title || ""),
        cover: normalizeImgUrl(d.cover_from_user || d.cover || ""),
        online: d.online ?? null,
        uname: sanitizeTitle(d.uname || ""),
        face: normalizeImgUrl(d.face || ""),
      };
    }
    return out;
  } catch {
    return {};
  }
}

// 批量查直播状态：GET ?uids=1,2,3（供 search.html 的 UP 卡片、account.html 头像角标使用）
app.get("/api/live/status", async (req, res) => {
  const uids = String(req.query.uids || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!uids.length) return res.json({});
  const session = getSession(req);
  res.json(await fetchLiveStatusByUids(uids, session));
});

// 关注的、正在直播的 UP 主（左栏）
// 原来用的 relation/v1/feed/getList 已失效（控制器里没这个方法）。
// 改用：关注列表 x/relation/followings 拿 mid，再批量查 get_status_info_by_uids 过滤开播的。
app.get("/api/live/followed", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  try {
    const selfMid = session.cookies && (session.cookies.DedeUserID || session.cookies.DedeUserID__ckMd5);
    if (!selfMid) return res.status(401).json({ error: "无法获取当前用户" });

    // 取关注列表前 50 个（按关注时间倒序，侧边栏够用）
    const fu = new URL("https://api.bilibili.com/x/relation/followings");
    fu.searchParams.set("vmid", String(selfMid));
    fu.searchParams.set("pn", "1");
    fu.searchParams.set("ps", "50");
    fu.searchParams.set("order", "desc");
    const fj = await (await biliFetch(fu.toString(), {}, session)).json();
    if (fj.code !== 0 || !fj.data) return res.status(502).json({ error: `获取关注列表失败: ${fj.message || fj.code}` });
    const mids = (fj.data.list || []).map((u) => u.mid).filter(Boolean);

    const status = await fetchLiveStatusByUids(mids, session);
    const list = Object.entries(status)
      .filter(([, s]) => s.liveStatus === 1 && s.roomId)
      .map(([uid, s]) => ({
        roomId: s.roomId,
        uid: Number(uid),
        uname: s.uname,
        face: s.face,
        title: s.title,
        cover: s.cover,
        online: s.online,
        area: "",
        parentArea: "",
      }));
    res.json({ list });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "获取关注直播失败" });
  }
});

// 推荐直播（右栏 / 未登录兜底）
app.get("/api/live/recommend", async (req, res) => {
  const session = getSession(req);
  try {
    // second/getList 现在对匿名请求一律 -352；改用直播首页 index/getList（匿名可用），
    // 它返回多个模块，其中"推荐直播"模块的 list 就是要展示的房间列表。
    const u = new URL("https://api.live.bilibili.com/xlive/web-interface/v1/index/getList");
    u.searchParams.set("platform", "web");
    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: `获取推荐直播失败: ${j.message || j.code}` });
    const modules = j.data?.room_list || [];
    let rooms = [];
    for (const m of modules) {
      if (m.module_info?.title === "推荐直播" && Array.isArray(m.list)) { rooms = m.list; break; }
    }
    if (!rooms.length) rooms = modules.flatMap((m) => m.list || []);
    const list = rooms.map(normalizeLiveRoom).filter((r) => r.roomId);
    res.json({ list });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "获取推荐直播失败" });
  }
});

// 直播间搜索
app.get("/api/live/search", async (req, res) => {
  const session = getSession(req);
  const keyword = String(req.query.keyword || "").trim();
  if (!keyword) return res.status(400).json({ error: "缺少关键词" });
  try {
    const signed = await signWbi({
      search_type: "live_room",
      keyword,
      page: 1,
      page_size: 30,
    }, session);
    const raw = await (await biliFetch("https://api.bilibili.com/x/web-interface/search/type?" + new URLSearchParams(signed).toString(), {
      headers: { Referer: "https://search.bilibili.com/" },
    }, session)).text();
    let j;
    try { j = JSON.parse(raw); }
    catch (e) {
      return res.status(502).json({ error: "搜索接口被风控，请稍后再试" });
    }
    if (j.code !== 0) return res.status(502).json({ error: `搜索失败: ${j.message || j.code}` });
    const rooms = j.data?.result || [];
    const list = rooms.map(r => ({
      roomId: r.roomid || r.short_id || null,
      uid: r.uid || null,
      uname: sanitizeTitle(r.uname || ""),
      face: normalizeImgUrl(r.uface || ""),
      title: sanitizeTitle(r.title || "").replace(/<[^>]+>/g, ""),
      cover: normalizeImgUrl(r.user_cover || r.cover || r.pic || ""),
      online: r.online ?? null,
      area: r.area || r.cate_name || "",
    })).filter(r => r.roomId);
    res.json({ list });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "搜索直播失败" });
  }
});

// 直播间信息（stream.html 顶部信息 / 关注按钮）
app.get("/api/live/room", async (req, res) => {
  const roomId = parseInt(req.query.room_id, 10) || 0;
  if (!roomId) return res.status(400).json({ error: "缺少 room_id" });
  const session = getSession(req);
  try {
    const u = new URL("https://api.live.bilibili.com/room/v1/Room/get_info");
    u.searchParams.set("room_id", String(roomId));
    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code !== 0 || !j.data) return res.status(502).json({ error: `直播间信息获取失败: ${j.message || j.code}` });
    const d = j.data;
    let master = {};
    try {
      const mu = new URL("https://api.live.bilibili.com/live_user/v1/Master/info");
      mu.searchParams.set("uid", String(d.uid));
      const mj = await (await biliFetch(mu.toString(), {}, session)).json();
      if (mj.code === 0 && mj.data) master = mj.data;
    } catch {}
    res.json({
      roomId: d.room_id,
      uid: d.uid,
      title: sanitizeTitle(d.title || ""),
      cover: normalizeImgUrl(d.user_cover || d.cover || ""),
      liveStatus: d.live_status ?? 0, // 0 未开播 1 直播中 2 轮播
      online: d.online ?? null,
      areaName: d.area_name || "",
      parentAreaName: d.parent_area_name || "",
      uname: sanitizeTitle(master.info?.uname || ""),
      face: normalizeImgUrl(master.info?.face || ""),
      follower: master.follower_num ?? null,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "获取直播间信息失败" });
  }
});

// 取流：优先 HLS（供 artplayer + hls.js 播放），带 flv 兜底地址
app.get("/api/live/play", async (req, res) => {
  const roomId = parseInt(req.query.room_id, 10) || 0;
  if (!roomId) return res.status(400).json({ error: "缺少 room_id" });
  const qn = parseInt(req.query.qn, 10) || 10000;
  const session = getSession(req);
  try {
    const u = new URL("https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo");
    u.searchParams.set("room_id", String(roomId));
    u.searchParams.set("protocol", "0,1");
    u.searchParams.set("format", "0,1,2");
    u.searchParams.set("codec", "0,1");
    u.searchParams.set("qn", String(qn));
    u.searchParams.set("platform", "web");
    u.searchParams.set("ptype", "8");
    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code !== 0 || !j.data) return res.status(502).json({ error: `取流失败: ${j.message || j.code}` });
    const d = j.data;
    if (d.live_status !== 1) return res.status(409).json({ error: "主播未开播", liveStatus: d.live_status ?? 0 });

    const playurl = d.playurl_info?.playurl || {};
    // 可用清晰度列表：优先用接口的 g_qn_desc，否则用 B 站标准 qn 映射表
    const QN_NAME = { 30000: "杜比", 20000: "4K", 10000: "原画", 400: "蓝光", 250: "超清", 150: "高清", 80: "流畅" };
    const acceptQn = playurl.accept_qn || [];
    let qnDesc = playurl.g_qn_desc || [];
    // 兜底：若接口没给 g_qn_desc，用映射表按 accept_qn 生成
    if ((!qnDesc || !qnDesc.length) && acceptQn.length) {
      qnDesc = acceptQn.map((qn) => ({ qn, desc: QN_NAME[qn] || String(qn) }));
    }
    const qualities = qnDesc
      .filter((q) => acceptQn.length === 0 || acceptQn.includes(q.qn))
      .map((q) => ({ qn: q.qn, desc: q.desc || QN_NAME[q.qn] || String(q.qn) }))
      .sort((a, b) => b.qn - a.qn);

    const streams = playurl.stream || [];
    let hlsUrl = "", flvUrl = "";
    for (const s of streams) {
      const isHls = s.protocol_name === "http_hls";
      for (const f of (s.format || [])) {
        for (const c of (f.codec || [])) {
          const info = (c.url_info || [])[0];
          if (!info) continue;
          const full = `${info.host}${c.base_url}${info.extra}`;
          if (isHls && !hlsUrl) hlsUrl = full;
          if (!isHls && !flvUrl) flvUrl = full;
        }
      }
    }
    if (!hlsUrl && !flvUrl) return res.status(502).json({ error: "未获取到可用的直播流地址" });
    res.json({ hlsUrl, flvUrl, liveStatus: d.live_status ?? 1, qualities, currentQn: qn });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "获取直播流失败" });
  }
});

// ============================= 消息中心 =============================
// 数据来源（bilibili-API-collect，message/ 目录，2026-09 复核仍可用）：
//   - 未读汇总：api.bilibili.com/x/msgfeed/unread
//   - 回复我的：api.bilibili.com/x/msgfeed/reply
//   - @我的：   api.bilibili.com/x/msgfeed/at
//   - 收到的赞：api.bilibili.com/x/msgfeed/like
//   - 私信会话列表 / 系统通知会话：api.vc.bilibili.com/session_svr/v1/session_svr/get_sessions
//     （session_type: 1 私聊 2 系统通知 3 应援团）
//   - 私信未读数：api.vc.bilibili.com/session_svr/v1/session_svr/single_unread
//   - 会话消息记录：api.vc.bilibili.com/svr_sync/v1/svr_sync/fetch_session_msgs
//   - 发送私信：   api.vc.bilibili.com/web_im/v1/web_im/send_msg
// 这些接口字段在社区文档里也标注"部分不明确"，前端做了容错渲染，取不到的字段直接跳过。

// 发送直播弹幕。POST https://api.live.bilibili.com/msg/send，需登录 cookie + csrf。
app.post("/api/live/send", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const roomid = parseInt(req.body.roomid, 10) || 0;
  const message = String(req.body.message || "").trim().slice(0, 30);
  if (!roomid || !message) return res.status(400).json({ error: "缺少房间号或弹幕内容" });
  try {
    const body = new URLSearchParams({
      color: "16777215",
      fontsize: "25",
      mode: "1",
      bubble: "0",
      msg: message,
      rnd: String(Math.floor(Date.now() / 1000)),
      roomid: String(roomid),
      csrf: session.cookies.bili_jct || "",
      csrf_token: session.cookies.bili_jct || "",
    });
    const j = await (await biliFetch("https://api.live.bilibili.com/msg/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: `https://live.bilibili.com/${roomid}`,
      },
      body,
    }, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: j.message || "弹幕发送失败" });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "弹幕发送失败" });
  }
});

app.get("/api/message/unread", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  try {
    const [feedJ, sessJ] = await Promise.all([
      (await biliFetch("https://api.bilibili.com/x/msgfeed/unread", {}, session)).json(),
      (await biliFetch("https://api.vc.bilibili.com/session_svr/v1/session_svr/single_unread", {}, session)).json(),
    ]);
    const feed = feedJ.code === 0 ? feedJ.data : {};
    const sess = sessJ.code === 0 ? sessJ.data : {};
    res.json({
      chat: (sess.follow_unread || 0) + (sess.unfollow_unread || 0),
      reply: feed.reply || 0,
      at: feed.at || 0,
      like: feed.like || 0,
      sysMsg: feed.sys_msg || 0,
    });
  } catch (e) {
    res.status(500).json({ error: "获取未读消息数失败" });
  }
});

function pickText(...vals) {
  for (const v of vals) { if (typeof v === "string" && v) return v; }
  return "";
}

// 回复我的 / @我的 / 收到的赞 —— 三个 feed 结构接近，统一归一化
function normalizeFeedItem(x) {
  const user = x.user || x.up_action_text_user || (x.users?.[0]) || {};
  const item = x.item || {};
  const pic = item.pictures?.[0]?.img_src || item.image || item.item_pic || item.cover || "";
  const userCount = x.users?.length || (user.nickname ? 1 : 0);
  return {
    id: x.id ?? null,
    actorName: sanitizeTitle(pickText(user.nickname, user.uname, x.nickname)),
    actorFace: normalizeImgUrl(user.avatar || user.face || ""),
    actorMid: Number(user.mid || user.uid || x.uid || 0),
    actionText: sanitizeTitle(pickText(item.title_prefix, x.reply_type_desc)) || (userCount > 1 ? `${userCount} 人赞了` : ""),
    content: sanitizeTitle(pickText(item.source_content, item.target_reply_content, item.content, item.item_name, item.title, x.item?.reply?.content?.message)),
    thumb: normalizeImgUrl(pic),
    time: x.reply_time || x.at_time || x.like_time || x.time || x.like_time || 0,
    uri: item.uri || "",
    bvid: item.bvid || item.uri?.match(/BV[0-9a-zA-Z]+/)?.[0] || "",
    aid: item.oid || item.business_id || 0,
    rpid: item.target_reply_id || x.id || 0,
  };
}

async function fetchFeedList(url, cursorId, session) {
  const params = { id: String(cursorId || 0), build: "0", mobi_app: "web" };
  const signed = await signWbi(params, session);
  const u = new URL(url);
  Object.entries(signed).forEach(([k, v]) => u.searchParams.set(k, String(v)));
  const j = await (await biliFetch(u.toString(), {}, session)).json();
  if (j.code !== 0) throw Object.assign(new Error(j.message || String(j.code)), { code: j.code });
  const items = (j.data?.items || j.data?.total?.items || j.data?.latest?.items || []).map(normalizeFeedItem);
  const cursor = j.data?.cursor || j.data?.total?.cursor || {};
  return { items, hasMore: !cursor.is_end, nextId: cursor.id || 0 };
}

app.get("/api/message/reply", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  try {
    res.json(await fetchFeedList("https://api.bilibili.com/x/msgfeed/reply", req.query.cursor, session));
  } catch (e) { res.status(502).json({ error: "获取回复消息失败: " + e.message }); }
});
app.get("/api/message/at", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  try {
    res.json(await fetchFeedList("https://api.bilibili.com/x/msgfeed/at", req.query.cursor, session));
  } catch (e) { res.status(502).json({ error: "获取 @ 消息失败: " + e.message }); }
});
app.get("/api/message/like", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  try {
    res.json(await fetchFeedList("https://api.bilibili.com/x/msgfeed/like", req.query.cursor, session));
  } catch (e) { res.status(502).json({ error: "获取点赞消息失败: " + e.message }); }
});

// 用户名片小缓存：私信会话列表按 talker_id 批量补头像/昵称，避免同一个人反复请求
const cardCache = new Map(); // mid -> { data, at }
const CARD_TTL_MS = 10 * 60 * 1000;
async function fetchCardCached(mid, session) {
  const hit = cardCache.get(mid);
  if (hit && Date.now() - hit.at < CARD_TTL_MS) return hit.data;
  try {
    const u = new URL("https://api.bilibili.com/x/web-interface/card");
    u.searchParams.set("mid", String(mid));
    u.searchParams.set("photo", "false");
    const j = await (await biliFetch(u.toString(), {}, session)).json();
    const data = j.code === 0 && j.data?.card
      ? { uname: sanitizeTitle(j.data.card.name || ""), face: normalizeImgUrl(j.data.card.face || "") }
      : { uname: `用户${mid}`, face: "" };
    cardCache.set(mid, { data, at: Date.now() });
    return data;
  } catch {
    return { uname: `用户${mid}`, face: "" };
  }
}

// 有限并发的 map，避免几十个会话同时打满出站请求
async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let i = 0;
  async function worker() {
    while (i < list.length) {
      const idx = i++;
      out[idx] = await fn(list[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  return out;
}

function parseMsgContent(msgType, content) {
  try {
    const j = JSON.parse(content);
    if (msgType === 1) return { type: "text", text: j.content || "" };
    if (msgType === 2) return { type: "image", url: normalizeImgUrl(j.url || ""), width: j.width, height: j.height };
    if (msgType === 5) return { type: "revoke" };
    return { type: "other", raw: j };
  } catch {
    return { type: "text", text: String(content || "") };
  }
}

// 会话列表：session_type 1=私聊（我的消息） 2=系统通知
app.get("/api/message/sessions", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const sessionType = req.query.type === "2" ? 2 : 1;
  try {
    const u = new URL("https://api.vc.bilibili.com/session_svr/v1/session_svr/get_sessions");
    u.searchParams.set("session_type", String(sessionType));
    u.searchParams.set("group_fold", "1");
    u.searchParams.set("unfollow_fold", "0");
    u.searchParams.set("sort_rule", "2");
    u.searchParams.set("build", "0");
    u.searchParams.set("mobi_app", "web");
    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: `获取会话列表失败: ${j.message || j.code}` });
    const rawList = j.data?.session_list || [];
    const list = await mapLimit(rawList, 6, async (s) => {
      const card = await fetchCardCached(s.talker_id, session);
      const lastMsg = s.last_msg || {};
      const parsed = parseMsgContent(lastMsg.msg_type, lastMsg.content);
      return {
        talkerId: s.talker_id,
        uname: card.uname,
        face: card.face,
        unreadCount: s.unread_count || 0,
        lastMsgPreview: parsed.type === "text" ? parsed.text : parsed.type === "image" ? "[图片]" : parsed.type === "revoke" ? "[消息已撤回]" : "",
        lastMsgTime: lastMsg.timestamp || 0,
      };
    });
    res.json({ list });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "获取会话列表失败" });
  }
});

// 某个会话的消息记录（默认取最近 30 条）
app.get("/api/message/history", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const talkerId = parseInt(req.query.talker_id, 10) || 0;
  const sessionType = req.query.type === "2" ? 2 : 1;
  if (!talkerId) return res.status(400).json({ error: "缺少 talker_id" });
  try {
    const u = new URL("https://api.vc.bilibili.com/svr_sync/v1/svr_sync/fetch_session_msgs");
    u.searchParams.set("talker_id", String(talkerId));
    u.searchParams.set("session_type", String(sessionType));
    u.searchParams.set("size", "30");
    if (req.query.begin_seqno) u.searchParams.set("begin_seqno", String(req.query.begin_seqno));
    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: `获取消息记录失败: ${j.message || j.code}` });
    const myMid = Number(session.cookies.DedeUserID || 0);
    const list = (j.data?.messages || []).map((m) => ({
      senderUid: m.sender_uid,
      isMine: Number(m.sender_uid) === myMid,
      seqno: m.msg_seqno,
      timestamp: m.timestamp,
      ...parseMsgContent(m.msg_type, m.content),
    })).reverse();
    res.json({ list });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "获取消息记录失败" });
  }
});

function randomDevId() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  }).toUpperCase();
}

// 表情面板：转发 B 站表情接口
app.get("/api/emote/panel", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  try {
    const j = await (await biliFetch("https://api.bilibili.com/x/emote/user/panel?web_location=1315875&business=1", {}, session)).json();
    res.json(j);
  } catch (e) {
    res.status(500).json({ error: "获取表情失败" });
  }
});

// 图片上传：转发到 B 站图片接口。私信和评论（发图）共用，请求体直接是图片文件的原始字节。
async function uploadImageHandler(req, res) {
  const session = requireSession(req, res);
  if (!session) return;
  try {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const buf = Buffer.concat(chunks);
      const fd = new FormData();
      fd.append("file_up", new Blob([buf], { type: "image/png" }), "image.png");
      fd.append("category", "daily");
      fd.append("csrf", session.cookies.bili_jct || "");
      // 风控优化：动态发布也是登录写操作，用该账号专属指纹 + 随机 UA
      let upCookies = { ...session.cookies };
      let upUA = COMMON_HEADERS["User-Agent"];
      try {
        const uid = session.cookies.DedeUserID;
        if (uid) {
          const device = await getAccountDevice(uid);
          if (device) {
            const { ua, ...dc } = device;
            upCookies = { ...upCookies, ...dc };
            if (ua) upUA = ua;
          }
        }
      } catch {}
      const upstream = await fetch("https://api.bilibili.com/x/dynamic/feed/draw/upload_bfs", {
        method: "POST",
        headers: {
          Cookie: cookieHeader(upCookies),
          "User-Agent": upUA,
          "Referer": "https://t.bilibili.com/",
          "Origin": "https://t.bilibili.com",
        },
        body: fd,
        signal: AbortSignal.timeout(15000),
      });
      const text = await upstream.text();
      let j;
      try { j = JSON.parse(text); } catch { return res.status(502).json({ error: "图片上传失败: 服务器返回异常" }); }
      if (j.code !== 0) {
        return res.status(502).json({ error: "图片上传失败: " + (j.message || j.msg || j.code) });
      }
      const url = j.data?.image_url || j.data?.url || j.data?.img_url || "";
      res.json({ url, width: j.data?.image_width || j.data?.width || 0, height: j.data?.image_height || j.data?.height || 0, size: Number(j.data?.img_size) || 0 });
    });
  } catch (e) {
    res.status(500).json({ error: "图片上传失败" });
  }
}
app.post("/api/message/upload-image", uploadImageHandler);
app.post("/api/comments/upload-image", uploadImageHandler);

app.post("/api/message/send", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  if (!session.cookies.bili_jct) return res.status(401).json({ code: -111, error: "缺少 CSRF 凭据，请重新登录" });
  const receiverId = parseInt(req.body.talker_id, 10) || 0;
  const text = String(req.body.content || "").trim();
  const imgUrl = String(req.body.image_url || "").trim();
  if (!receiverId || (!text && !imgUrl)) return res.status(400).json({ error: "缺少 talker_id 或 content" });
  const myMid = Number(session.cookies.DedeUserID || 0);
  if (!myMid) return res.status(401).json({ error: "登录态缺少 DedeUserID" });
  try {
    const isImage = !!imgUrl;
    const msgType = isImage ? "2" : "1";
    const contentObj = isImage
      ? { url: imgUrl, width: Number(req.body.image_width) || 0, height: Number(req.body.image_height) || 0 }
      : { content: text };
    const body = new URLSearchParams({
      "msg[sender_uid]": String(myMid),
      "msg[receiver_id]": String(receiverId),
      "msg[receiver_type]": "1",
      "msg[msg_type]": msgType,
      "msg[msg_status]": "0",
      "msg[dev_id]": randomDevId(),
      "msg[timestamp]": String(Math.floor(Date.now() / 1000)),
      "msg[content]": JSON.stringify(contentObj),
      csrf: session.cookies.bili_jct,
    });
    const j = await (await biliFetch("https://api.vc.bilibili.com/web_im/v1/web_im/send_msg", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    }, session)).json();
    if (j.code !== 0) return res.status(502).json({ error: `发送失败: ${j.msg || j.message || j.code}` });
    res.json({ ok: true, msgKey: j.data?.msg_key || null });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "发送失败（网络异常）" });
  }
});

// ============================= 动态 =============================
// 参考 pilipawa：新版动态流 web-dynamic/v1/feed/all 一个 item 里层级很深，这里压成前端能直接画的模型。
// 翻页用上游给的 offset（上一页最后一条的 id_str），没有页码。
// 上游文本不受控，所有会拼进 innerHTML 的字段都在服务端先转义。

const DYNAMIC_UPSTREAM = "https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/all";
const DYNAMIC_UPDATE_UPSTREAM = "https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/all/update";
const DYNAMIC_MAX_IMAGES = 9;

function dynEsc(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function dynSafeUrl(raw) {
  const url = normalizeImgUrl(raw || "");
  return /^https?:\/\//i.test(url) ? url : "";
}
function dynOneLine(raw) { return String(raw == null ? "" : raw).replace(/\s+/g, " ").trim(); }
function dynImage(src, w, h) {
  const url = normalizeImgUrl(src || "");
  if (!url) return null;
  return { url, width: Number(w) > 0 ? Number(w) : 0, height: Number(h) > 0 ? Number(h) : 0 };
}
function dynErrorText(code, fallback) {
  if (code === -101) return "请先登录 B 站账号";
  if (code === -352 || code === -799 || code === 412) return "加载失败，请稍后重试（上游风控）";
  return fallback || "加载失败，请稍后重试";
}

// 正文：富文本节点拼成 HTML（表情→<img>，@/话题/链接→<a>）；没有节点时整段转义
const DYN_LINK_NODE_TYPES = new Set(["RICH_TEXT_NODE_TYPE_AT", "RICH_TEXT_NODE_TYPE_TOPIC", "RICH_TEXT_NODE_TYPE_WEB"]);
function dynRichNodeHtml(node) {
  const type = node && node.type;
  const txt = dynEsc(node && (node.text != null ? node.text : node.orig_text));
  if (type === "RICH_TEXT_NODE_TYPE_EMOJI") {
    const e = node.emoji || {};
    const src = normalizeImgUrl(e.gif_url || e.icon_url || "");
    if (!src) return txt;
    return `<img class="dy-emote" src="${dynEsc(src)}" alt="${dynEsc(e.text || node.text || "表情")}" loading="lazy" referrerpolicy="no-referrer">`;
  }
  if (DYN_LINK_NODE_TYPES.has(type)) {
    const href = dynSafeUrl(node.jump_url);
    if (href) return `<a href="${dynEsc(href)}" target="_blank" rel="noreferrer noopener">${txt}</a>`;
  }
  return txt;
}
function dynRichText(desc) {
  if (!desc) return "";
  const nodes = Array.isArray(desc.rich_text_nodes) ? desc.rich_text_nodes : [];
  if (!nodes.length) return dynEsc(desc.text);
  return nodes.map(dynRichNodeHtml).join("");
}

// 主体卡片：视频/图文/专栏/直播等各自挑出要展示的字段；未识别类型返回 null，前端降级成"作者+文字"
function dynCard(major) {
  const type = major && major.type;
  if (!type) return null;

  if (type === "MAJOR_TYPE_ARCHIVE" || type === "MAJOR_TYPE_UGC_SEASON") {
    const v = major.archive || major.ugc_season || {};
    const bvid = v.bvid || "";
    const aid = parseInt(v.aid, 10) || 0;
    if (!bvid && !aid) return null;
    return {
      kind: "video", aid, bvid,
      title: dynEsc(v.title), desc: dynEsc(dynOneLine(v.desc)),
      cover: normalizeImgUrl(v.cover || ""),
      duration: v.duration_text || "", play: v.stat?.play || "", danmaku: v.stat?.danmaku || "",
      badge: dynEsc(v.badge?.text),
    };
  }
  if (type === "MAJOR_TYPE_DRAW") {
    const images = (major.draw?.items || []).map((it) => dynImage(it.src, it.width, it.height)).filter(Boolean);
    return images.length ? { kind: "draw", images } : null;
  }
  // 新版图文：正文/图片都在 opus 里
  if (type === "MAJOR_TYPE_OPUS") {
    const o = major.opus || {};
    const images = (o.pics || []).map((it) => dynImage(it.url || it.src, it.width, it.height)).filter(Boolean);
    return {
      kind: "opus",
      title: dynEsc(o.title),
      summary: dynRichText(o.summary),
      images,
      url: dynSafeUrl(o.jump_url),
    };
  }
  if (type === "MAJOR_TYPE_ARTICLE") {
    const a = major.article || {};
    return {
      kind: "article", title: dynEsc(a.title), cover: normalizeImgUrl((a.covers || [])[0] || ""),
      desc: dynEsc(a.desc), label: dynEsc(a.label),
      url: dynSafeUrl(a.jump_url) || (a.id ? `https://www.bilibili.com/read/cv${a.id}` : ""),
    };
  }
  if (type === "MAJOR_TYPE_LIVE") {
    const l = major.live || {};
    return {
      kind: "live", roomId: parseInt(l.id, 10) || 0, title: dynEsc(l.title), cover: normalizeImgUrl(l.cover || ""),
      desc: [l.desc_first, l.desc_second].filter(Boolean).join(" · "), liveState: l.live_state === 1 ? 1 : 0,
    };
  }
  if (type === "MAJOR_TYPE_LIVE_RCMD") {
    let info = {};
    try { info = JSON.parse(major.live_rcmd?.content || "{}").live_play_info || {}; } catch {}
    return {
      kind: "live", roomId: parseInt(info.room_id, 10) || 0, title: dynEsc(info.title),
      cover: normalizeImgUrl(info.cover || ""), desc: dynEsc(info.watched_show?.text_large || info.area_name || ""),
      liveState: info.live_status === 1 ? 1 : 0,
    };
  }
  if (type === "MAJOR_TYPE_NONE") return { kind: "none", tips: dynEsc(major.none?.tips) || "该动态已被删除" };

  // 剧集/课程/音频/一般类型：结构相似，只取标题/封面/描述 + 详情页链接
  const src = (type === "MAJOR_TYPE_PGC" && major.pgc) || (type === "MAJOR_TYPE_COURSES" && major.courses) ||
    (type === "MAJOR_TYPE_MUSIC" && major.music) || major.common || null;
  if (!src) return null;
  const url = dynSafeUrl(src.jump_url);
  if (!url && !src.title && !src.cover) return null;
  return {
    kind: "generic", title: dynEsc(src.title), cover: normalizeImgUrl(src.cover || ""),
    desc: dynEsc(src.desc || src.sub_title || src.label || ""), badge: dynEsc(src.badge?.text), url,
  };
}

// 评论区对象：图文/相簿动态的评论挂在 basic.comment_id_str + comment_type（11）上，其余动态是 动态id + 17
function dynCommentTarget(item) {
  const b = item.basic || {};
  const oid = String(b.comment_id_str || "");
  const type = Number(b.comment_type) || 0;
  if (/^\d{1,20}$/.test(oid) && [1, 11, 12, 17].includes(type)) return { oid, type };
  return { oid: String(item.id_str), type: 17 };
}

function dynMap(item) {
  if (!item || !item.id_str) return null;
  const modules = item.modules || {};
  const dyn = modules.module_dynamic || {};
  const card = dynCard(dyn.major || null);
  if (!card && !dyn.desc && !item.orig) return null;

  const a = modules.module_author || {};
  if (!a.mid && !a.name) return null;

  // 图片动态（draw / opus）的图合并成同一份 images，卡片里不再重复
  let images = [];
  let text = dynRichText(dyn.desc);
  let title = "";
  let outCard = card;
  if (card && card.kind === "draw") { images = card.images; outCard = null; }
  if (card && card.kind === "opus") {
    images = card.images; title = card.title;
    if (!text) text = card.summary;
    outCard = null;
  }
  const st = modules.module_stat || {};
  const mapped = {
    id: item.id_str,
    type: item.type || "",
    url: `https://t.bilibili.com/${item.id_str}`,
    pinned: !!modules.module_tag,
    visible: item.visible !== false,
    author: {
      mid: a.mid || 0, name: dynEsc(a.name), face: normalizeImgUrl(a.face || ""),
      time: a.pub_time || "", ts: Number(a.pub_ts) || 0, pubAction: dynEsc(a.pub_action),
    },
    title,
    text,
    images: images.slice(0, DYNAMIC_MAX_IMAGES),
    extraImageCount: Math.max(0, images.length - DYNAMIC_MAX_IMAGES),
    card: outCard,
    stat: {
      like: Number(st.like?.count) || 0, liked: !!st.like?.status,
      comment: Number(st.comment?.count) || 0, forward: Number(st.forward?.count) || 0,
      coin: Number(st.coin?.count) || 0, coined: !!st.coin?.status,
      fav: Number(st.favorite?.count) || 0, faved: !!st.favorite?.status,
    },
    comment: dynCommentTarget(item),
    foldStatement: dynEsc(modules.module_fold?.statement),
    dispute: modules.module_dispute?.title ? dynEsc(modules.module_dispute.title) : "",
  };
  if (item.type === "DYNAMIC_TYPE_FORWARD" && item.orig) mapped.forward = dynMap(item.orig);
  return mapped;
}

app.get("/api/dynamics", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const offset = String(req.query.offset || "").trim().slice(0, 40);
  const type = req.query.type === "video" ? "video" : "all";
  try {
    const u = new URL(DYNAMIC_UPSTREAM);
    u.searchParams.set("type", type);
    if (offset) u.searchParams.set("offset", offset);
    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code === -101) return res.status(401).json({ code: -101, error: dynErrorText(-101) });
    if (j.code !== 0) return res.status(502).json({ error: dynErrorText(j.code, "加载动态失败，请稍后重试") });
    const list = (j.data?.items || []).map(dynMap).filter(Boolean);
    const nextOffset = j.data?.offset || "";
    const rawBase = String(j.data?.update_baseline || "");
    res.json({
      list,
      baseline: /^\d{1,25}$/.test(rawBase) ? rawBase : String((list[0] && list[0].id) || ""),
      hasMore: !!j.data?.has_more && !!nextOffset && nextOffset !== offset,
      offset: nextOffset,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "加载动态失败（网络异常）" });
  }
});

// 有没有新动态：只回数量。上游要带"上次看到的第一条动态 id"（update_baseline）
app.get("/api/dynamics/update", async (req, res) => {
  const baseline = String(req.query.baseline || "").trim();
  if (baseline && !/^\d{1,25}$/.test(baseline)) return res.status(400).json({ error: "baseline 参数不合法" });
  const session = requireSession(req, res);
  if (!session) return;
  try {
    const u = new URL(DYNAMIC_UPDATE_UPSTREAM);
    u.searchParams.set("type", "all");
    if (baseline) u.searchParams.set("update_baseline", baseline);
    const j = await (await biliFetch(u.toString(), {}, session)).json();
    if (j.code === -101) return res.status(401).json({ code: -101, error: dynErrorText(-101) });
    if (j.code !== 0) return res.status(502).json({ error: dynErrorText(j.code, "检查新动态失败") });
    res.json({ updateNum: Number(j.data?.update_num) || 0 });
  } catch (e) {
    res.status(500).json({ error: "检查新动态失败（网络异常）" });
  }
});

// 动态点赞：x/dynamic/feed/dyn/thumb，参数走 json 正文，csrf 在 URL 上；up=1 点赞 / 2 取消
app.post("/api/dynamics/like", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const dynId = String(req.body.dynId || "").trim();
  const like = !!req.body.like;
  if (!/^\d{15,20}$/.test(dynId)) return res.status(400).json({ error: "缺少动态 id" });
  try {
    const u = new URL("https://api.bilibili.com/x/dynamic/feed/dyn/thumb");
    u.searchParams.set("csrf", session.cookies.bili_jct || "");
    const j = await (await biliFetch(u.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://t.bilibili.com", Referer: "https://t.bilibili.com/" },
      body: JSON.stringify({ dyn_id_str: dynId, up: like ? 1 : 2 }),
    }, session)).json();
    if (j.code === -101) return res.status(401).json({ code: -101, error: dynErrorText(-101) });
    if (j.code !== 0) return res.status(502).json({ code: j.code, error: j.message || (like ? "点赞失败" : "取消点赞失败") });
    res.json({ ok: true, liked: like });
  } catch (e) {
    res.status(500).json({ error: "点赞失败（网络异常）" });
  }
});


// 转发：先只保留接口（前端按钮已经接上这个地址）。
// 以后要做的话上游是 POST x/dynamic/feed/create/dyn?csrf=...（scene=4 表示转发，带 dyn_req.content 与 rid=原动态 id）。
app.post("/api/dynamics/forward", (req, res) => {
  res.status(501).json({ error: "转发功能暂未开放" });
});

// ---- 图文（opus）----
function dynParaNodes(nodes) {
  return (nodes || []).map((n) => {
    if (n && n.type === "TEXT_NODE_TYPE_WORD") {
      let t = dynEsc(n.word?.words);
      if (n.word?.style?.bold) t = `<b>${t}</b>`;
      return t;
    }
    if (n && n.type === "TEXT_NODE_TYPE_RICH" && n.rich) return dynRichNodeHtml(n.rich);
    return "";
  }).join("");
}

function dynOpusBlocks(paragraphs) {
  const blocks = [];
  for (const p of paragraphs || []) {
    const t = p.para_type;
    // 按 payload 识别段落而不是死抠 para_type：B 站还在新增段落类型（heading 等），
    // 只要带 text/pic/list 就渲染，未知类型顶多被跳过，不再整段丢失。
    if (p.text && Array.isArray(p.text.nodes)) {
      const html = dynParaNodes(p.text.nodes);
      if (html) blocks.push({ type: t === 4 ? "quote" : "text", html });
    } else if (p.pic && Array.isArray(p.pic.pics) && p.pic.pics.length) {
      const images = p.pic.pics.map((x) => dynImage(x.url, x.width, x.height)).filter(Boolean);
      if (images.length) blocks.push({ type: "images", images });
    } else if (t === 3) {
      blocks.push({ type: "line" });
    } else if (p.list && Array.isArray(p.list.items)) {
      const items = p.list.items.map((it) => dynParaNodes(it.nodes)).filter(Boolean);
      if (items.length) blocks.push({ type: "list", items });
    } else if (p.blockquote && Array.isArray(p.blockquote.paragraphs)) {
      const html = dynOpusBlocks(p.blockquote.paragraphs).map((b) => (b.html || "")).join("");
      if (html) blocks.push({ type: "quote", html });
    }
  }
  return blocks;
}

// 主页"图文"标签用的列表项
function dynOpusListItem(it) {
  const id = String(it.opus_id || it.id_str || "");
  if (!id) return null;
  const cov = it.cover;
  const cover = normalizeImgUrl((cov && typeof cov === "object" ? cov.url : cov) || "");
  return {
    id,
    title: dynEsc(it.title),
    text: dynEsc(dynOneLine(it.content || it.summary?.text || "")),
    cover,
    like: it.stat?.like ?? "",
    view: it.stat?.view ?? "",
    url: `/opus?id=${id}`,
  };
}

// 浏览数批量补齐：x/article/cards 按 cv id 批量查（一次请求覆盖整页），返回
// stats.view/reply + publish_time。匿名实测可用；失败则静默，卡片只少显示浏览数。
async function opusListBatchViews(list, mid, session) {
  const cv = list.filter((x) => x.cvid).map((x) => "cv" + x.cvid);
  if (!cv.length) return;
  try {
    const u = new URL("https://api.bilibili.com/x/article/cards");
    u.searchParams.set("ids", cv.join(","));
    const j = await (await biliFetch(u.toString(), {
      headers: { Referer: `https://space.bilibili.com/${mid}/opus` },
    }, session)).json();
    if (j.code !== 0 || !j.data) return;
    for (const x of list) {
      const c = j.data["cv" + x.cvid] || j.data[x.cvid];
      if (!c) continue;
      x.view = Number(c.stats?.view) || 0;
      if (!x.comment) x.comment = Number(c.stats?.reply) || 0;
      if (!x.ts) x.ts = Number(c.publish_time) || 0;
    }
  } catch (e) { /* 静默 */ }
}

app.get("/api/user/:mid/opus", async (req, res) => {
  const mid = parseInt(req.params.mid, 10) || 0;
  if (!mid) return res.status(400).json({ error: "无效的 mid" });
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const offset = String(req.query.offset || "").trim().slice(0, 40);
  const session = getSession(req);

  let failed = null;
  // 首选：空间动态流过滤出图文（MAJOR_TYPE_OPUS）。一条动态能同时拿到
  // 专栏 id（=basic.comment_id_str）、评论数、发布时间，再用 cards 批量补浏览数。
  // 每次最多向后翻 3 页动态，攒够 12 条图文就收手，offset 交给前端续翻。
  try {
    let list = [], off = offset, hasMore = false, done = false;
    for (let i = 0; i < 3 && list.length < 12 && !done; i++) {
      const j = await biliSignedGet("https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space", {
        host_mid: String(mid), offset: off, timezone_offset: "-480", platform: "web",
        features: "itemOpusStyle,listOnlyfans,opusBigCover,onlyfansVote", web_location: "333.999", ...SPACE_DM_PARAMS,
      }, session);
      if (j.code !== 0 || !Array.isArray(j.data?.items)) { failed = { code: j.code, message: j.message }; break; }
      for (const it of j.data.items) {
        const modules = it.modules || {};
        const major = modules.module_dynamic?.major;
        if (!major || major.type !== "MAJOR_TYPE_OPUS" || !major.opus) continue;
        const o = major.opus;
        const om = String(o.jump_url || "").match(/opus\/(\d+)/);
        const opusId = om ? om[1] : it.id_str;
        const cvid = String(it.basic?.comment_id_str || "");
        list.push({
          id: opusId,
          title: dynEsc(o.title || ""),
          text: dynEsc(dynOneLine(o.summary?.text || "")),
          cover: normalizeImgUrl((o.pics || [])[0]?.url || ""),
          like: Number(modules.module_stat?.like?.count) || 0,
          comment: Number(modules.module_stat?.comment?.count) || 0,
          ts: Number(modules.module_author?.pub_ts) || 0,
          cvid: /^\d{1,20}$/.test(cvid) ? cvid : "",
          view: 0,
          url: `/opus?id=${opusId}`,
        });
      }
      hasMore = !!j.data.has_more;
      off = j.data.offset || "";
      if (!hasMore) done = true;
    }
    if (list.length || done || !failed) {
      await opusListBatchViews(list, mid, session);
      return res.json({ list, hasMore, offset: off, page });
    }
  } catch (e) { failed = { code: -1, message: e.message }; }

  // 兜底1：空间页"图文"标签用的 opus/feed/space（拿不到浏览/评论/日期，但保住列表）
  try {
    const j = await biliSignedGet("https://api.bilibili.com/x/polymer/web-dynamic/v1/opus/feed/space", {
      host_mid: String(mid), page: String(page), offset, type: "article", web_location: "333.1387", ...SPACE_DM_PARAMS,
    }, session);
    if (j.code === 0 && Array.isArray(j.data?.items)) {
      const list = j.data.items.map(dynOpusListItem).filter(Boolean);
      return res.json({ list, hasMore: !!j.data.has_more, offset: j.data.offset || "", page });
    }
    failed = { code: j.code, message: j.message };
  } catch (e) { failed = { code: -1, message: e.message }; }

  // 兜底2：老的空间动态流映射（评论数/日期有，浏览数没有）
  try {
    const j = await biliSignedGet("https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space", {
      host_mid: String(mid), offset, timezone_offset: "-480", platform: "web",
      features: "itemOpusStyle,listOnlyfans,opusBigCover,onlyfansVote", web_location: "333.999", ...SPACE_DM_PARAMS,
    }, session);
    if (j.code === 0 && Array.isArray(j.data?.items)) {
      const list = j.data.items.map(dynMap).filter((d) => d && !d.forward && d.images.length)
        .map((d) => ({ id: d.id, title: d.title, text: d.text.replace(/<[^>]+>/g, ""), cover: d.images[0].url, like: d.stat.like, comment: d.stat.comment, view: "", ts: Number(d.author?.ts) || 0, url: `/opus?id=${d.id}` }));
      return res.json({ list, hasMore: !!j.data.has_more, offset: j.data.offset || "", page, fallback: true });
    }
    failed = { code: j.code, message: j.message };
  } catch (e) { failed = { code: -1, message: e.message }; }
  res.status(502).json({ code: failed?.code, error: spaceErrorText(failed?.code, failed?.message || "图文获取失败") });
});

// 图文浏览数：opus/detail 的 module_stat 没有阅读量；专栏型图文（comment_type=12）
// 再查一发 x/article/view 拿 stats.view。失败返回 0，不影响页面主体。
async function opusArticleView(oid, session) {
  if (!/^\d{1,20}$/.test(String(oid || ""))) return 0;
  try {
    const u = new URL("https://api.bilibili.com/x/article/view");
    u.searchParams.set("id", String(oid));
    const j = await (await biliFetch(u.toString(), {
      headers: { Referer: `https://www.bilibili.com/read/cv${oid}` },
    }, session)).json();
    if (j.code === 0 && j.data) return Number(j.data.stats?.view) || 0;
  } catch (e) { /* 静默：浏览数拿不到就显示 0 */ }
  return 0;
}

// 图文详情：先走 opus/detail（段落结构完整），失败再用动态详情兜底（只有正文+图片）
app.get("/api/opus", async (req, res) => {
  const id = String(req.query.id || "").trim();
  if (!/^\d{1,20}$/.test(id)) return res.status(400).json({ error: "缺少或无效的图文 id" });
  const session = getSession(req);
  try {
    const u = new URL("https://api.bilibili.com/x/polymer/web-dynamic/v1/opus/detail");
    u.searchParams.set("id", id);
    u.searchParams.set("timezone_offset", "-480");
    u.searchParams.set("features", "onlyfansVote,onlyfansAssetsV2,decorationCard,htmlNewStyle,ugcDelete,editable,opusPrivateVisible");
    const j = await (await biliFetch(u.toString(), {}, session)).json();
    const item = j.code === 0 ? j.data?.item : null;
    if (item) {
      // modules 可能是数组（[{module_type, module_xxx}]）也可能是对象，统一成对象
      let mods = item.modules || {};
      if (Array.isArray(mods)) {
        // 数组形态：每个元素都带全套 module_* key（其余为 null），只挑非空的收进来，
        // 否则后一个模块的 null 会把前面已收到的有效模块覆盖掉（曾导致 module_content 被清空、
        // 图文详情退化为动态摘要兜底 → 正文截断 / 图片只剩 [图片] 占位）。
        const o = {};
        for (const m of mods) {
          if (!m) continue;
          for (const k of Object.keys(m)) {
            if (k.startsWith("module_") && k !== "module_type" && m[k] != null) o[k] = m[k];
          }
        }
        mods = o;
      }
      const a = mods.module_author || {};
      const content = mods.module_content || {};
      const blocks = dynOpusBlocks(content.paragraphs);
      const st = mods.module_stat || {};
      const ct = dynCommentTarget(item);
      if (blocks.length) {
        // 浏览数补查：见 opusArticleView
        const view = ct.type === 12 ? await opusArticleView(ct.oid, session) : 0;
        return res.json({
          id, url: `https://www.bilibili.com/opus/${id}`,
          title: dynEsc(mods.module_title?.text || ""),
          author: { mid: a.mid || 0, name: dynEsc(a.name), face: normalizeImgUrl(a.face || ""), time: a.pub_time || "", ts: Number(a.pub_ts) || 0 },
          blocks,
          stat: {
            like: Number(st.like?.count) || 0, liked: !!st.like?.status,
            comment: Number(st.comment?.count) || 0, forward: Number(st.forward?.count) || 0,
            coin: Number(st.coin?.count) || 0, coined: !!st.coin?.status,
            fav: Number(st.favorite?.count) || 0, faved: !!st.favorite?.status,
            view,
          },
          comment: ct,
        });
      }
    }
    // 兜底：动态详情
    const du = new URL("https://api.bilibili.com/x/polymer/web-dynamic/v1/detail");
    du.searchParams.set("id", id);
    du.searchParams.set("timezone_offset", "-480");
    du.searchParams.set("features", "itemOpusStyle");
    const dj = await (await biliFetch(du.toString(), {}, session)).json();
    if (dj.code !== 0 || !dj.data?.item) return res.status(502).json({ error: dynErrorText(dj.code, "图文加载失败，可能已被删除") });
    const d = dynMap(dj.data.item);
    if (!d) return res.status(404).json({ error: "没有找到这篇图文" });
    const blocks = [];
    if (d.text) blocks.push({ type: "text", html: d.text });
    if (d.images.length) blocks.push({ type: "images", images: d.images });
    d.stat.view = d.comment?.type === 12 ? await opusArticleView(d.comment.oid, session) : 0;
    res.json({ id, url: d.url, title: d.title, author: d.author, blocks, stat: d.stat, comment: d.comment, fallback: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "图文加载失败（网络异常）" });
  }
});

// 图文投币：图文（专栏型 opus，comment_type=12）投币走老接口 x/web-interface/coin/add，
// avtype=2 表示专栏/图文，aid=专栏 id（即 comment_id_str），与视频投币同源（见接口清单 coinArticle）。
app.post("/api/opus/coin", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const oid = String(req.body.oid || "").trim();
  const upid = parseInt(req.body.upid, 10) || 0;
  const multiply = Math.min(2, Math.max(1, parseInt(req.body.multiply, 10) || 1));
  const selectLike = req.body.select_like ? "1" : "0";
  if (!/^\d{1,20}$/.test(oid)) return res.status(400).json({ error: "缺少图文 id" });
  if (!session.cookies.bili_jct) return res.status(401).json({ code: -111, error: "缺少 CSRF 凭据，请重新登录" });
  try {
    const body = new URLSearchParams({
      aid: oid, multiply: String(multiply),
      avtype: "2", select_like: selectLike, cross_domain: "true",
      csrf: session.cookies.bili_jct || "",
    });
    if (upid) body.set("upid", String(upid));
    const j = await (await biliFetch("https://api.bilibili.com/x/web-interface/coin/add", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://www.bilibili.com",
        Referer: `https://www.bilibili.com/opus/${oid}`,
      },
      body,
    }, session)).json();
    if (j.code !== 0) return res.status(502).json({ code: j.code, error: coinErrorText(j.code, j.message) });
    res.json({ ok: true, multiply });
  } catch (e) {
    console.error("图文投币异常:", e);
    res.status(500).json({ error: "投币操作失败（网络异常）" });
  }
});

// 图文收藏/取消收藏：专栏型 opus 走专栏独立接口 x/article/favorites/add|del（未并入 v3/fav 体系）
app.post("/api/opus/fav", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const oid = String(req.body.oid || "").trim();
  const on = !!req.body.on;
  if (!/^\d{1,20}$/.test(oid)) return res.status(400).json({ error: "缺少图文 id" });
  if (!session.cookies.bili_jct) return res.status(401).json({ code: -111, error: "缺少 CSRF 凭据，请重新登录" });
  try {
    const body = new URLSearchParams({ id: oid, csrf: session.cookies.bili_jct || "" });
    const j = await (await biliFetch(`https://api.bilibili.com/x/article/favorites/${on ? "add" : "del"}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://www.bilibili.com",
        Referer: `https://www.bilibili.com/opus/${oid}`,
      },
      body,
    }, session)).json();
    if (j.code !== 0) return res.status(502).json({ code: j.code, error: j.message || (on ? "收藏失败" : "取消收藏失败") });
    res.json({ ok: true, on });
  } catch (e) {
    console.error("图文收藏异常:", e);
    res.status(500).json({ error: "收藏操作失败（网络异常）" });
  }
});

// ----------------------------- 环境诊断（排查平板/WebView 登录问题） -----------------------------
app.get("/api/diag/set-cookie", (req, res) => {
  res.cookie("diag_cookie", "ok", { httpOnly: true, path: "/", maxAge: 60000, sameSite: "lax" });
  res.json({ ok: true });
});
app.get("/api/diag/whoami", (req, res) => {
  const cookies = String(req.headers.cookie || "");
  res.json({
    cookie_received: cookies.split(";").some(p => p.trim().startsWith("diag_cookie=")),
    token_received: !!req.headers["x-bili-session"],
  });
});
app.get("/diag", (req, res) => res.sendFile(path.join(__dirname, "public", "diag.html")));

// ----------------------------- 静态页面 -----------------------------
app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => res.redirect("/search"));
app.get("/search", (req, res) => res.sendFile(path.join(__dirname, "public", "search.html")));
app.get("/player", (req, res) => res.sendFile(path.join(__dirname, "public", "player.html")));
app.get("/account", (req, res) => res.sendFile(path.join(__dirname, "public", "account.html")));
app.get("/live", (req, res) => res.sendFile(path.join(__dirname, "public", "live.html")));
app.get("/stream", (req, res) => res.sendFile(path.join(__dirname, "public", "stream.html")));
app.get("/message", (req, res) => res.sendFile(path.join(__dirname, "public", "message.html")));
app.get("/settings", (req, res) => res.sendFile(path.join(__dirname, "public", "settings.html")));
app.get("/dynamic", (req, res) => res.sendFile(path.join(__dirname, "public", "dynamic.html")));
app.get("/opus", (req, res) => res.sendFile(path.join(__dirname, "public", "opus.html")));

// ----------------------------- 直播弹幕转发（WebSocket） -----------------------------
// 浏览器不方便直接连 B 站直播弹幕协议（二进制帧），所以由服务端先调 getDanmuInfo
// 拿到弹幕服务器地址 + token，再带 token 建立 WebSocket，解析后转发给前端。
// 老版 bilibili-live-ws 写死连 broadcastlv.chat.bilibili.com 且 join 不带 token，
// 现在一连上就被 B 站断开（OPEN→CLOSE），所以这里自己按官方流程连，只复用它的编解码。
const httpServer = require("http").createServer(app);
let LiveBuffer = null;
try {
  LiveBuffer = require("bilibili-live-ws/src/buffer");
} catch {
  console.warn("[直播弹幕] 未找到 bilibili-live-ws 依赖，请先 npm install 后重启");
}

async function fetchDanmuEndpoint(roomId, session) {
  if (!cachedCookie) { try { await ensureCookie(); } catch {} }
  const params = { id: String(roomId), type: "0" };
  const signed = await signWbi(params, session);
  const u = new URL("https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo");
  for (const [k, v] of Object.entries(signed)) u.searchParams.set(k, String(v));
  const headers = { Referer: `https://live.bilibili.com/${roomId}` };
  let j = await (await biliFetch(u.toString(), { headers }, session)).json();
  // 偶发 -352 风控：清掉旧 buvid3 重新取一次再试
  if (j.code === -352) {
    cachedCookie = ""; cookieFetchedAt = 0;
    try { await ensureCookie(); } catch {}
    j = await (await biliFetch(u.toString(), { headers }, session)).json();
  }
  if (j.code !== 0 || !j.data) throw new Error(j.message || "getDanmuInfo 失败");
  // join 包必须用真实 room_id（短号会被服务器立刻断开 1006），用 room_init 解析。
  let realRoomId = roomId;
  try {
    const ri = await (await biliFetch(`https://api.live.bilibili.com/room/v1/Room/room_init?id=${roomId}`, { headers }, session)).json();
    if (ri.code === 0 && ri.data && ri.data.room_id) realRoomId = ri.data.room_id;
  } catch {}
  return { ...j.data, realRoomId }; // { token, host_list, realRoomId }
}

try {
  const { WebSocketServer, WebSocket } = require("ws");
  const wss = new WebSocketServer({ server: httpServer, path: "/ws/live" });
  wss.on("connection", async (ws, req) => {
    const urlp = new URL(req.url, "http://x");
    let roomId = 0;
    try { roomId = parseInt(urlp.searchParams.get("room_id"), 10) || 0; } catch {}
    if (!roomId || !LiveBuffer) {
      try { ws.send(JSON.stringify({ cmd: "__error", message: "弹幕转发服务不可用" })); } catch {}
      return ws.close();
    }
    // 浏览器不能给 WebSocket 自定义 header：新版前端先调 /api/session/keep 存 cookie，
    // WS 只带 did（+公网口令 tk）；旧版前端直接带 cookie 参数，这里兼容两种情况。
    let session = null;
    try {
      // 公网访问口令：启用了 ACCESS_TOKEN 时 WS 也必须带对 tk
      if (ACCESS_TOKEN && urlp.searchParams.get("tk") !== ACCESS_TOKEN) {
        try { ws.send(JSON.stringify({ cmd: "__error", message: "访问口令错误" })); } catch {}
        return ws.close();
      }
      const deviceId = urlp.searchParams.get("did") || "";
      const rawCookie = urlp.searchParams.get("cookie") || "";
      const finalCookie = rawCookie || getCachedWssCookie(deviceId);
      if (finalCookie) {
        const cookies = parseCookieString(finalCookie);
        if (cookies.SESSDATA) session = { cookies, user: null, createdAt: 0, lastSeen: 0 };
      }
    } catch {}

    let info;
    try {
      info = await fetchDanmuEndpoint(roomId, session);
    } catch (e) {
      try { ws.send(JSON.stringify({ cmd: "__error", message: "获取弹幕服务器失败: " + (e.message || "") })); } catch {}
      return ws.close();
    }

    // WS 握手要带 cookie（浏览器会自动带，Node 不会），否则风控直接断 1006
    const wsCookie = [cachedCookie, session ? Object.entries(session.cookies).map(([k, v]) => `${k}=${v}`).join("; ") : ""].filter(Boolean).join("; ");

    let sock = null;
    let heartbeatTimer = null;
    let closed = false;
    let reconnectTimer = null;
    const stopHeartbeat = () => { if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; } };

    async function connectUpstream() {
      if (closed) return;
      let tok;
      try { tok = await fetchDanmuEndpoint(roomId, session); }
      catch (e) { if (!closed) reconnectTimer = setTimeout(connectUpstream, 5000); return; }
      const host = (tok.host_list && tok.host_list[0] && tok.host_list[0].host) || "broadcastlv.chat.bilibili.com";
      const wssPort = (tok.host_list && tok.host_list[0] && tok.host_list[0].wss_port) || 443;
      try {
        sock = new WebSocket(`wss://${host}:${wssPort}/sub`, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
            Origin: "https://live.bilibili.com",
            Cookie: wsCookie,
          },
        });
      } catch (e) { if (!closed) reconnectTimer = setTimeout(connectUpstream, 5000); return; }

      sock.on("open", () => {
        const ck = parseCookieString(cachedCookie);
        const buvid = ck.buvid3 || "";
        const uid = Number(session?.cookies?.DedeUserID) || 0;
        sock.send(LiveBuffer.encoder({
          type: "join",
          body: { uid, roomid: tok.realRoomId || roomId, protover: 2, buvid, platform: "web", type: 2, key: tok.token },
        }));
        stopHeartbeat();
        heartbeatTimer = setInterval(() => { try { sock.send(LiveBuffer.encoder({ type: "heartbeat" })); } catch {} }, 30000);
      });

      sock.on("message", async (buffer) => {
        let packs;
        try { packs = await LiveBuffer.decoder(buffer); } catch (e) { return; }
        for (const pack of packs) {
          if (pack.type !== "message" || !pack.data) continue;
          const data = pack.data;
          const cmd = data.cmd || (data.msg && data.msg.cmd);
          if (!cmd) continue;
          if (ws.readyState !== ws.OPEN) continue;
          try { ws.send(JSON.stringify({ cmd, data })); } catch {}
        }
      });

      sock.on("close", (code) => {
        stopHeartbeat();
        if (closed) return;
        reconnectTimer = setTimeout(connectUpstream, 5000);
      });
      sock.on("error", () => { stopHeartbeat(); try { sock.close(); } catch {} });
    }

    ws.on("close", () => { closed = true; stopHeartbeat(); clearTimeout(reconnectTimer); try { sock && sock.close(); } catch {} });
    ws.on("error", () => { closed = true; stopHeartbeat(); clearTimeout(reconnectTimer); try { sock && sock.close(); } catch {} });

    connectUpstream();
  });
} catch {
  console.warn("[直播弹幕] 未找到 ws 依赖，请先 npm install 后重启");
}

httpServer.listen(PORT, () => {
  console.log(`服务已启动: http://localhost:${PORT}`);
  console.log(`  搜索页: http://localhost:${PORT}/search`);
  console.log(`  播放页: http://localhost:${PORT}/player`);
  console.log(`  我的:   http://localhost:${PORT}/account`);
  console.log(`  直播:   http://localhost:${PORT}/live`);
  console.log(`  消息:   http://localhost:${PORT}/message`);
});

// 凭证完全在前端 localStorage，服务端无状态，退出无需写盘。
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
// 任何未捕获的异步错误 / 未处理 Promise 拒绝都只记录、不崩进程（Termux 长跑必须）。
process.on("unhandledRejection", (e) => console.warn("[未处理 Promise]", e && e.message || e));
process.on("uncaughtException", (e) => console.warn("[未捕获异常]", e && e.message || e));
//（注：内容由AI生成）
