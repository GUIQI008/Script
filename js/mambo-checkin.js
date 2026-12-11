// Mambo (mambo-hachimi.biliblili.uk) 自动签到 for Surge
// 流程: 查状态 -> 已签到结束 -> 2Captcha 解 Turnstile -> 签到; 登录态过期则先 2Captcha 解题重新登录
// 参数由模块面板传入 ($argument 为 & 分隔字符串)

const STORE_KEY = "mambo_checkin_store_v1";
const BASE = "https://mambo-hachimi.biliblili.uk";
const FALLBACK_SITEKEY = "0x4AAAAAAB5_0tUcL7Homqv5";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0.1 Mobile/15E148 Safari/604.1";

// 2Captcha: 建任务后需轮询取结果, 单次解题最长等 60 秒 (模块 cron 超时 180 秒, 重试一次仍在限内)
const CAPTCHA_API = "https://api.2captcha.com";
const POLL_FIRST_MS = 5000;
const POLL_INTERVAL_MS = 3000;
const POLL_MAX_MS = 60000;

// ---------- 参数解析 ----------
function parseArgs(str) {
  const out = {};
  if (!str) return out;
  str.split("&").forEach(function (pair) {
    const i = pair.indexOf("=");
    if (i > 0) out[pair.slice(0, i)] = decodeURIComponent(pair.slice(i + 1) || "");
  });
  return out;
}
const args = parseArgs(typeof $argument !== "undefined" ? $argument : "");
function val(x) {
  const s = (x || "").trim();
  return s === "none" ? "" : s; // 面板里 none 表示留空 (Surge 参数声明不允许空默认值)
}
const CFG = {
  username: val(args.username),
  password: val(args.password),
  captchaKey: val(args.captcha_key),
  captchaTaskType: val(args.captcha_task_type) || "TurnstileTaskProxyless",
  captchaProxy: val(args.captcha_proxy),
  extraCookie: val(args.extra_cookie),
  notifyMode: val(args.notify_mode) || "all", // all = 成功也通知, fail = 仅失败通知
};

// ---------- 存储 ----------
function loadStore() {
  try {
    const raw = $persistentStore.read(STORE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    return {};
  }
}
function saveStore(obj) {
  $persistentStore.write(JSON.stringify(obj), STORE_KEY);
}

// ---------- HTTP (Promise 包装 $httpClient) ----------
function http(options) {
  return new Promise(function (resolve, reject) {
    const method = (options.method || "GET").toLowerCase();
    const fn = $httpClient[method] || $httpClient.get;
    fn(options, function (error, response, data) {
      if (error) return reject(new Error(String(error)));
      let body = data;
      try { body = JSON.parse(data); } catch (e) { /* 非 JSON 保持原文 */ }
      resolve({ status: response && response.status, headers: (response && response.headers) || {}, body: body, raw: data });
    });
  });
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function siteHeaders(extra) {
  const h = {
    "User-Agent": UA,
    "Accept": "*/*",
    "Content-Type": "application/json",
    "Origin": BASE,
    "Referer": BASE + "/dashboard",
    "Accept-Language": "zh-CN,zh-Hans;q=0.9",
  };
  if (CFG.extraCookie) h["Cookie"] = CFG.extraCookie;
  return Object.assign(h, extra || {});
}

// ---------- JWT 过期判断 (纯 JS base64url 解码 payload) ----------
function b64urlDecode(str) {
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "====".slice(b64.length % 4);
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  let bits = 0, val = 0;
  const s = (b64 + pad).replace(/=+$/, "");
  for (let i = 0; i < s.length; i++) {
    const idx = chars.indexOf(s[i]);
    if (idx < 0) continue;
    val = (val << 6) | idx; bits += 6;
    if (bits >= 8) { bits -= 8; out += String.fromCharCode((val >> bits) & 0xff); }
  }
  return out;
}
function jwtValid(token) {
  if (!token) return false;
  try {
    const parts = token.split(".");
    const payload = JSON.parse(b64urlDecode(parts[1]));
    // 提前 1 小时视为过期, 留出重新登录余量
    return payload.exp && payload.exp * 1000 - Date.now() > 3600 * 1000;
  } catch (e) {
    return false;
  }
}

// ---------- 2Captcha 解题 ----------
// 代理格式与原来一致: protocol://user:pass@host:port (protocol 为 http/https/socks4/socks5)
function parseProxy(str) {
  const m = str.match(/^(https?|socks[45])?:\/\/(?:([^:@\/]+)(?::([^@\/]*))?@)?([^:\/]+):(\d+)$/i);
  if (!m) throw new Error("代理格式不对, 应为 protocol://user:pass@host:port");
  const out = { proxyType: (m[1] || "http").toLowerCase(), proxyAddress: m[4], proxyPort: parseInt(m[5], 10) };
  if (m[2]) out.proxyLogin = m[2];
  if (m[3]) out.proxyPassword = m[3];
  return out;
}

async function captchaPost(path, body) {
  const res = await http({
    method: "POST",
    url: CAPTCHA_API + path,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    timeout: 30,
  });
  return res.body || {};
}

// 只记日志, 失败不影响签到 (顺便确认余额到账)
async function logBalance() {
  try {
    const res = await captchaPost("/getBalance", { clientKey: CFG.captchaKey });
    if (res.errorId === 0) console.log("2Captcha 余额: $" + res.balance);
    else console.log("查 2Captcha 余额失败 [" + res.errorCode + "]: " + (res.errorDescription || ""));
  } catch (e) {
    console.log("查 2Captcha 余额失败: " + e.message);
  }
}

async function solveTurnstile(pageUrl, sitekey) {
  const task = {
    type: CFG.captchaTaskType,
    websiteURL: pageUrl,
    websiteKey: sitekey,
    userAgent: UA,
  };
  if (CFG.captchaProxy) Object.assign(task, parseProxy(CFG.captchaProxy));

  const created = await captchaPost("/createTask", { clientKey: CFG.captchaKey, task: task });
  if (created.errorId !== 0 || !created.taskId) {
    throw new Error("2Captcha 解题失败 [" + (created.errorCode || "unknown") + "]: " + (created.errorDescription || "建任务失败"));
  }
  const taskId = created.taskId;

  await sleep(POLL_FIRST_MS);
  const deadline = Date.now() + POLL_MAX_MS;
  while (Date.now() < deadline) {
    const result = await captchaPost("/getTaskResult", { clientKey: CFG.captchaKey, taskId: taskId });
    if (result.errorId !== 0) {
      throw new Error("2Captcha 解题失败 [" + (result.errorCode || "unknown") + "]: " + (result.errorDescription || "查任务结果失败"));
    }
    if (result.status === "ready") {
      if (result.solution && result.solution.token) return result.solution.token;
      throw new Error("2Captcha 解题失败 [no_token]: 任务已完成但未返回 token");
    }
    // status 为 processing 时继续等
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error("2Captcha 解题失败 [timeout]: 60 秒内未出结果");
}
async function solveWithRetry(pageUrl, sitekey) {
  try {
    return await solveTurnstile(pageUrl, sitekey);
  } catch (e) {
    console.log("2Captcha 首次失败, 重试一次: " + e.message);
    return await solveTurnstile(pageUrl, sitekey);
  }
}

// ---------- 站点接口 ----------
// 登录和签到可能用不同的 Turnstile sitekey, 分开取, 各自 fallback 到内置 key
async function getSitekeys() {
  const keys = { login: FALLBACK_SITEKEY, checkin: FALLBACK_SITEKEY };
  try {
    const res = await http({ method: "GET", url: BASE + "/api/settings/verification/public", headers: siteHeaders(), timeout: 30 });
    if (res.body && res.body.login && res.body.login.siteKey) keys.login = res.body.login.siteKey;
    if (res.body && res.body.checkin && res.body.checkin.siteKey) keys.checkin = res.body.checkin.siteKey;
  } catch (e) {
    console.log("读取验证配置失败, 用内置 sitekey: " + e.message);
  }
  console.log("验证 sitekey: 登录=" + keys.login.slice(0, 12) + "..., 签到=" + keys.checkin.slice(0, 12) + "...");
  return keys;
}

async function login(sitekey) {
  // 只记在手机本地日志里: 看一眼实际发出去的账号和密码长度、首尾
  console.log("登录账号: " + CFG.username + ", 密码长度: " + (CFG.password ? CFG.password.length : 0) + ", 密码首尾: " + (CFG.password ? CFG.password.slice(0, 2) + "****" + CFG.password.slice(-2) : ""));

  // 空 token 探一次 (不花余额): 如果报错变成验证码相关, 说明账号密码其实是对的, 问题在 token;
  // 如果还是同一个 401, 说明 token 不是关键
  try {
    const probe = await http({
      method: "POST",
      url: BASE + "/api/auth/login",
      headers: Object.assign(siteHeaders(), { Referer: BASE + "/login" }),
      body: JSON.stringify({ userName: CFG.username, password: CFG.password, verificationToken: "" }),
      timeout: 30,
    });
    console.log("空 token 试登录: HTTP " + probe.status + " " + (typeof probe.body === "string" ? probe.body : JSON.stringify(probe.body || {})));
    if (probe.body && probe.body.token) {
      const store = loadStore();
      store.jwt = probe.body.token;
      store.lastLogin = Date.now();
      saveStore(store);
      return probe.body.token;
    }
  } catch (e) {
    console.log("空 token 试登录异常: " + e.message);
  }

  // 浏览器登录时会先打开登录页拿到后端发的 session cookie 再提交, 脚本之前没带它
  let sessionCookie = "";
  try {
    const page = await http({ method: "GET", url: BASE + "/login", headers: siteHeaders(), timeout: 30 });
    const raw = (page.headers && (page.headers["set-cookie"] || page.headers["Set-Cookie"])) || "";
    const list = Array.isArray(raw) ? raw : [raw];
    const parts = [];
    list.forEach(function (c) {
      if (!c) return;
      const m = String(c).match(/^(server_name_session=[^;]+)/i);
      if (m) parts.push(m[1]);
    });
    sessionCookie = parts.join("; ");
    console.log("登录页 session cookie: " + (sessionCookie ? "已拿到" : "没拿到, 直接登录"));
  } catch (e) {
    console.log("取登录页失败, 直接登录: " + e.message);
  }

  const token = await solveWithRetry(BASE + "/login", sitekey);
  console.log("验证码 token: " + token.slice(0, 12) + "..., 长度 " + token.length);
  const headers = siteHeaders();
  headers["Referer"] = BASE + "/login";
  const cookies = [];
  if (sessionCookie) cookies.push(sessionCookie);
  if (CFG.extraCookie) cookies.push(CFG.extraCookie);
  if (cookies.length) headers["Cookie"] = cookies.join("; ");
  const res = await http({
    method: "POST",
    url: BASE + "/api/auth/login",
    headers: headers,
    body: JSON.stringify({ userName: CFG.username, password: CFG.password, verificationToken: token }),
    timeout: 30,
  });
  if (res.body && res.body.token) {
    const store = loadStore();
    store.jwt = res.body.token;
    store.lastLogin = Date.now();
    saveStore(store);
    return res.body.token;
  }
  console.log("登录接口返回: HTTP " + res.status + " " + (typeof res.body === "string" ? res.body : JSON.stringify(res.body || {})));
  throw new Error("登录失败: " + (res.body && res.body.message ? res.body.message : "HTTP " + res.status) + (res.body && res.body.code ? " [" + res.body.code + "]" : ""));
}

async function getStatus(jwt) {
  const res = await http({
    method: "GET",
    url: BASE + "/api/checkin/status",
    headers: siteHeaders({ Authorization: "Bearer " + jwt }),
    timeout: 30,
  });
  if (res.status === 401) return { unauthorized: true };
  if (res.body && res.body.success) return res.body;
  throw new Error("查签到状态失败: HTTP " + res.status);
}

async function doCheckin(jwt, sitekey) {
  const token = await solveWithRetry(BASE + "/dashboard", sitekey);
  const res = await http({
    method: "POST",
    url: BASE + "/api/checkin",
    headers: siteHeaders({ Authorization: "Bearer " + jwt }),
    body: JSON.stringify({ verificationToken: token }),
    timeout: 30,
  });
  if (res.status === 401) return { unauthorized: true };
  if (res.body && res.body.success) return res.body;
  throw new Error("签到失败: " + (res.body && res.body.message ? res.body.message : "HTTP " + res.status));
}

// ---------- 通知 ----------
function notify(title, body, force) {
  if (CFG.notifyMode === "fail" && !force) {
    console.log(title + " - " + body);
    return;
  }
  $notification.post(title, "", body);
}

// ---------- 主流程 ----------
(async function main() {
  try {
    if (!CFG.username || !CFG.password) throw new Error("面板里还没填账号或密码");
    if (!CFG.captchaKey) throw new Error("面板里还没填 2Captcha API Key");

    await logBalance();

    const sitekeys = await getSitekeys();
    let store = loadStore();
    let jwt = jwtValid(store.jwt) ? store.jwt : null;

    if (!jwt) {
      jwt = await login(sitekeys.login);
      console.log("重新登录成功");
    }

    let status = await getStatus(jwt);
    if (status.unauthorized) {
      jwt = await login(sitekeys.login);
      status = await getStatus(jwt);
      if (status.unauthorized) throw new Error("重新登录后仍无权限, 请检查账号密码");
    }
    if (status.hasCheckedInToday) {
      store = loadStore(); store.lastResult = "already"; store.lastRun = Date.now(); saveStore(store);
      notify("Mambo 签到", "今天已经签到过了", false);
      return;
    }

    let result = await doCheckin(jwt, sitekeys.checkin);
    if (result.unauthorized) {
      jwt = await login(sitekeys.login);
      result = await doCheckin(jwt, sitekeys.checkin);
      if (result.unauthorized) throw new Error("签到时登录态失效且重登失败");
    }

    store = loadStore();
    store.lastResult = "success";
    store.lastRun = Date.now();
    store.lastAmount = result.amount;
    store.lastBalance = result.balance;
    saveStore(store);
    notify("Mambo 签到成功", "+" + result.amount + " " + (result.currencyUnit || "") + ", 余额 " + result.balance, false);
  } catch (e) {
    console.log("签到出错: " + e.message);
    const store = loadStore(); store.lastResult = "fail: " + e.message; store.lastRun = Date.now(); saveStore(store);
    notify("Mambo 签到失败", e.message, true);
  } finally {
    $done();
  }
})();
