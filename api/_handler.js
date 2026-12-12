// 阿里云 ESA 边缘函数 - 每日新闻与天气聚合仪表盘
// 含 API 缓存 + SEO 优化 + 结构化数据 + 城市记忆 + 百度统计
// 站点级配置集中管理，便于多环境部署与审计
const SITE = {
  ORIGIN: 'https://60s.quanxin365.cn',
  NAME: '每日读报',
  BAIDU_VERIFY: 'codeva-XOdjOElgQk',
  BAIDU_HM: 'b95a12cfceefa902111b4be17e209f88',
  CONTACT: 'https://jiaquan.top'
};
const CONFIG = {
  NEWS_API: 'https://60s-api.itboy.top/v2/60s',
  WEATHER_API: 'https://60s-api.itboy.top/v2/weather',
  CACHE_TTL: 600,
  TIMEOUT: 10000,
  DEFAULT_CITY: '北京'
};

// ==================== EO KV 二级缓存（跨实例共享） ====================
// EdgeOne Pages 通过 env.NEWS_KV 访问绑定的 KV 命名空间；未绑定时自动降级为纯内存缓存
const KV_BINDING = 'NEWS_KV';
function hasKV(env) { return !!(env && env[KV_BINDING]); }
async function kvGet(key, env) {
  if (!hasKV(env)) return null;
  try {
    const raw = await env[KV_BINDING].get(key, { type: 'json' });
    return (raw && typeof raw === 'object' && typeof raw.t === 'number') ? raw : null;
  } catch (e) {
    console.warn('[KV] get 失败，降级内存缓存:', e && e.message);
    return null;
  }
}
async function kvSet(key, data, env) {
  if (!hasKV(env)) return;
  try {
    // KV 无 TTL 参数：写入时自带时间戳，读取方按 CONFIG.CACHE_TTL 判新鲜度
    await env[KV_BINDING].put(key, JSON.stringify({ t: Date.now(), d: data }));
  } catch (e) {
    console.warn('[KV] put 失败，降级内存缓存:', e && e.message);
  }
}
// KV key 仅允许字母/数字/-/_，中文城市名按 Unicode 码点转十六进制，保证唯一且合法
function cityToKVKey(city) {
  return 'w_' + Array.from(String(city)).map(c => c.codePointAt(0).toString(16)).join('_');
}

// ==================== API 内存缓存 ====================
const newsCache = { data: null, timestamp: 0 };
const weatherCache = { data: {} };
// 天气缓存条目上限：防止恶意枚举城市名撑爆边缘实例内存（超出后淘汰最早写入项）
const MAX_WEATHER_CACHE = 50;

// 热门 10 城
const POPULAR_CITIES = [
  { city: '北京', province: '北京' },
  { city: '上海', province: '上海' },
  { city: '广州', province: '广东' },
  { city: '深圳', province: '广东' },
  { city: '杭州', province: '浙江' },
  { city: '成都', province: '四川' },
  { city: '重庆', province: '重庆' },
  { city: '天津', province: '天津' },
  { city: '南京', province: '江苏' },
  { city: '武汉', province: '湖北' }
];

// ==================== XSS 防护工具函数 ====================
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 生成社交分享（Open Graph / Twitter Card）与主题色 meta
function buildSocialMeta({ title, description, url }) {
  const t = escapeHtml(title);
  const d = escapeHtml(description);
  const u = escapeHtml(url);
  return `  <meta name="theme-color" content="#3b82f6" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="${SITE.NAME}" />
  <meta property="og:title" content="${t}" />
  <meta property="og:description" content="${d}" />
  <meta property="og:url" content="${u}" />
  <meta property="og:locale" content="zh_CN" />
  <meta name="twitter:card" content="summary" />
  <meta name="twitter:title" content="${t}" />
  <meta name="twitter:description" content="${d}" />`;
}

// 统一安全响应头（含 CSP；已移除废弃的 X-XSS-Protection）
function securityHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' https://hm.baidu.com; style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; font-src 'self' https://cdnjs.cloudflare.com data:; img-src 'self' data: https:; connect-src 'self' https://60s-api.itboy.top; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
    ...extra
  };
}

// ==================== 天气图标与空气质量颜色映射 ====================
const WEATHER_ICON_MAP = {
  '晴': 'fas fa-sun',
  '多云': 'fas fa-cloud-sun',
  '阴': 'fas fa-cloud',
  '小雨': 'fas fa-cloud-rain',
  '中雨': 'fas fa-cloud-rain',
  '大雨': 'fas fa-cloud-showers-heavy',
  '暴雨': 'fas fa-cloud-showers-heavy',
  '雷阵雨': 'fas fa-bolt',
  '阵雨': 'fas fa-cloud-rain',
  '小雪': 'fas fa-snowflake',
  '中雪': 'fas fa-snowflake',
  '大雪': 'fas fa-snowman',
  '暴雪': 'fas fa-snowman',
  '雾': 'fas fa-smog',
  '霾': 'fas fa-smog',
  '浮尘': 'fas fa-smog',
  '扬沙': 'fas fa-smog',
  '沙尘暴': 'fas fa-smog',
  '冻雨': 'fas fa-icicles',
  '雨夹雪': 'fas fa-cloud-meatball',
  'default': 'fas fa-cloud-sun'
};

const AIR_QUALITY_COLOR = {
  '优': '#10b981',
  '良': '#f59e0b',
  '轻度污染': '#f97316',
  '中度污染': '#ef4444',
  '重度污染': '#991b1b',
  '严重污染': '#450a0a',
  '未知': '#64748b'
};

// ==================== 地图与爬虫协议生成 ====================
function generateSitemapXML() {
  const today = new Date().toISOString().split('T')[0];
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${SITE.ORIGIN}/</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>`;
}

function generateRobotsTxt() {
  return `# ==========================================
# iTboy 每日新闻与天气聚合 (60s.quanxin365.cn)
# 策略：全量放行搜索引擎，禁止纯AI训练，允许AI搜索
# ==========================================

# 1. 默认放行所有爬虫
User-agent: *
Allow: /

# 2. 国内主流搜索引擎
User-agent: Baiduspider
Allow: /
User-agent: Sogou web spider
Allow: /
User-agent: 360Spider
Allow: /
User-agent: YisouSpider
Allow: /
User-agent: Bytespider
Allow: /
User-agent: Sosospider
Allow: /

# 3. 国际主流搜索引擎
User-agent: Googlebot
Allow: /
User-agent: Bingbot
Allow: /
User-agent: Slurp
Allow: /
User-agent: DuckDuckBot
Allow: /
User-agent: Applebot
Allow: /

# 4. 禁止纯模型训练爬虫
User-agent: GPTBot
Disallow: /
User-agent: ClaudeBot
Disallow: /
User-agent: CCBot
Disallow: /
User-agent: Google-Extended
Disallow: /
User-agent: Applebot-Extended
Disallow: /
User-agent: Meta-ExternalAgent
Disallow: /

# 5. 允许带链接导流的 AI 搜索爬虫
User-agent: OAI-SearchBot
Allow: /
User-agent: PerplexityBot
Allow: /

Sitemap: ${SITE.ORIGIN}/sitemap.xml
`;
}

// ==================== 主处理函数 ====================
async function handleRequest(request, env) {
  try {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // ---------- 路由拦截：Sitemap ----------
    if (pathname === '/sitemap.xml') {
      return new Response(generateSitemapXML(), {
        status: 200,
        headers: securityHeaders({ 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=600' })
      });
    }

    // ---------- 路由拦截：Robots ----------
    if (pathname === '/robots.txt') {
      return new Response(generateRobotsTxt(), {
        status: 200,
        headers: securityHeaders({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' })
      });
    }

    // ---------- 路由拦截：llms.txt → 标准404 ----------
    if (pathname === '/llms.txt') {
      return new Response('# llms.txt\n\n本站点未提供 LLM 训练数据索引。\n', {
        status: 404,
        headers: securityHeaders({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' })
      });
    }

    // 正常页面处理逻辑
    let cityToQuery = CONFIG.DEFAULT_CITY;
    let isSearchMode = false;

    const userSelectedCity = url.searchParams.get('city');
    const userSearchedCity = url.searchParams.get('search');
    const cookieHeader = request.headers.get('cookie') || '';
    const cookieMatch = cookieHeader.match(/(?:^|;\s*)preferredCity=([^;]+)/);
    const cookieCity = cookieMatch ? decodeURIComponent(cookieMatch[1]) : '';

    cityToQuery = userSearchedCity || userSelectedCity || cookieCity || CONFIG.DEFAULT_CITY;
    isSearchMode = !!userSearchedCity;

    cityToQuery = cityToQuery.replace(/[<>]/g, '').trim().substring(0, 20);
    if (!cityToQuery) cityToQuery = CONFIG.DEFAULT_CITY;

    const now = Date.now();

    // ---------- 1. 新闻获取（封装为函数以便与天气并行） ----------
    async function loadNews() {
      // L1 内存缓存
      if (newsCache.data && (now - newsCache.timestamp) < CONFIG.CACHE_TTL * 1000) {
        return newsCache.data;
      }
      // L2 KV 缓存：跨实例/跨节点共享，实例回收后仍能命中
      const kvHit = await kvGet('news_latest', env);
      if (kvHit && (now - kvHit.t) < CONFIG.CACHE_TTL * 1000) {
        newsCache.data = kvHit.d;
        newsCache.timestamp = kvHit.t;
        return kvHit.d;
      }
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), CONFIG.TIMEOUT);
      try {
        const response = await fetch(`${CONFIG.NEWS_API}?encoding=json`, {
          signal: controller.signal,
          headers: {
            'Accept': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
          }
        });
        if (response.ok) {
          const json = await response.json();
          if (json.code === 200) {
            const newsArray = json.data?.news || [];
            const tip = json.data?.tip || '';
            const date = json.data?.date || new Date().toISOString().split('T')[0];
            const dayOfWeek = json.data?.day_of_week ||
              ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][new Date().getDay()];
            const result = {
              data: {
                news: newsArray.map(item => typeof item === 'string' ? item : String(item)),
                tip,
                date,
                day_of_week: dayOfWeek
              }
            };
            newsCache.data = result;
            newsCache.timestamp = now;
            // 回写 KV（await 确保边缘实例返回前落盘），失败已在 kvSet 内静默降级
            await kvSet('news_latest', result, env);
            return result;
          }
          throw new Error(`业务错误: ${json.message}`);
        }
        throw new Error(`HTTP ${response.status}`);
      } catch (e) {
        console.warn('新闻获取失败:', e.message);
        return newsCache.data || {
          data: {
            news: [],
            tip: '',
            date: new Date().toISOString().split('T')[0],
            day_of_week: ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][new Date().getDay()]
          }
        };
      } finally {
        clearTimeout(timeoutId);
      }
    }

    // ---------- 2. 天气获取（封装为函数以便与新闻并行） ----------
    async function loadWeather() {
      // 缓存键归一化：去首尾空白、压缩内部空格，避免「北京」「北京市 」「北京　」存成不同键
      const cityKey = cityToQuery.trim().replace(/\s+/g, ' ');
      // L1 内存缓存
      if (weatherCache.data[cityKey] && (now - weatherCache.data[cityKey].timestamp) < CONFIG.CACHE_TTL * 1000) {
        return weatherCache.data[cityKey].data;
      }
      // L2 KV 缓存：key 需合法化（中文→十六进制），跨实例共享城市天气
      const kvKey = cityToKVKey(cityKey);
      const kvHit = await kvGet(kvKey, env);
      if (kvHit && (now - kvHit.t) < CONFIG.CACHE_TTL * 1000) {
        weatherCache.data[cityKey] = { data: kvHit.d, timestamp: kvHit.t };
        return kvHit.d;
      }
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), CONFIG.TIMEOUT);
      try {
        const response = await fetch(`${CONFIG.WEATHER_API}?query=${encodeURIComponent(cityToQuery)}&encoding=json`, {
          signal: controller.signal,
          headers: {
            'Accept': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
          }
        });
        if (response.ok) {
          const json = await response.json();
          const result = {
            data: json?.data || {},
            _requestSuccess: !!(json?.data?.weather?.temperature !== undefined),
            _requestedCity: cityToQuery,
            _isSearchMode: isSearchMode,
            _timestamp: new Date().toISOString()
          };
          if (!weatherCache.data) weatherCache.data = {};
          weatherCache.data[cityKey] = { data: result, timestamp: now };
          // 回写 KV（合法化 key，await 确保落盘），失败已在 kvSet 内静默降级
          await kvSet(kvKey, result, env);
          // 容量上限：超出 MAX_WEATHER_CACHE 时淘汰最早写入的条目，防止恶意枚举城市撑爆内存
          const keys = Object.keys(weatherCache.data);
          if (keys.length > MAX_WEATHER_CACHE) {
            const oldest = keys.sort((a, b) => weatherCache.data[a].timestamp - weatherCache.data[b].timestamp)[0];
            delete weatherCache.data[oldest];
          }
          return result;
        }
        throw new Error(`HTTP ${response.status}`);
      } catch (e) {
        console.warn('天气获取失败:', e.message);
        return (weatherCache.data[cityKey] && weatherCache.data[cityKey].data) || {
          data: {},
          _requestSuccess: false,
          _requestedCity: cityToQuery,
          _isSearchMode: isSearchMode,
          _timestamp: new Date().toISOString()
        };
      } finally {
        clearTimeout(timeoutId);
      }
    }

    // 新闻与天气无依赖关系，并行拉取以缩短冷路径延迟（最坏从 2×TIMEOUT 降为 1×TIMEOUT）
    const [newsData, weatherResult] = await Promise.all([loadNews(), loadWeather()]);

    // 动态 canonical：默认城市用根路径，指定城市用 ?city=，搜索用 ?search=，避免城市页被判重复内容
    const canonicalUrl = (cityToQuery === CONFIG.DEFAULT_CITY && !isSearchMode)
      ? SITE.ORIGIN + '/'
      : `${SITE.ORIGIN}/?${isSearchMode ? 'search' : 'city'}=${encodeURIComponent(cityToQuery)}`;
    const htmlContent = generateDashboardHTML({
      news: newsData,
      weather: weatherResult,
      popularCities: POPULAR_CITIES,
      requestedCity: cityToQuery,
      isSearchMode,
      canonicalUrl
    });

    return new Response(htmlContent, {
      status: 200,
      headers: securityHeaders({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': `public, max-age=${CONFIG.CACHE_TTL}` })
    });
  } catch (err) {
    console.error('[news-hub] 全局异常:', err);
    // 降级时也返回带安全头的最小页面，避免裸文本
    return new Response('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>数据加载异常</title></head><body><h1>数据加载异常，请稍后重试</h1></body></html>', {
      status: 503,
      headers: securityHeaders({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=60' })
    });
  }
}

// ==================== 样式生成 ====================
function generateDashboardCSS(airQualityColor) {
  return `
    :root {
      --bg-primary: #f8fafc;
      --bg-card: #ffffff;
      --text-primary: #1e293b;
      --text-secondary: #64748b;
      --border-color: #e2e8f0;
      --accent-blue: #3b82f6;
      --accent-blue-light: #dbeafe;
      --accent-red: #ef4444;
      --accent-green: #10b981;
      --shadow-sm: 0 1px 3px rgba(0, 0, 0, .08);
      --shadow-md: 0 4px 12px rgba(0, 0, 0, .05);
      --shadow-lg: 0 10px 25px rgba(0, 0, 0, .1);
      --radius-sm: 8px;
      --radius-md: 12px;
      --radius-lg: 16px;
      --transition: all .25s cubic-bezier(.4, 0, .2, 1);
      --font-size-base: 14px;
      --font-size-lg: 16px;
      --font-size-xl: 18px;
      --spacing-xs: 8px;
      --spacing-sm: 12px;
      --spacing-md: 16px;
      --spacing-lg: 20px;
      --spacing-xl: 24px;
    }

    .dark-mode {
      --bg-primary: #0f172a;
      --bg-card: #1e293b;
      --text-primary: #f1f5f9;
      --text-secondary: #94a3b8;
      --border-color: #334155;
      --accent-blue: #60a5fa;
      --accent-blue-light: #1e3a8a;
      --accent-red: #f87171;
      --accent-green: #34d399;
      --shadow-sm: 0 1px 3px rgba(0, 0, 0, .3);
      --shadow-md: 0 4px 12px rgba(0, 0, 0, .2);
      --shadow-lg: 0 10px 25px rgba(0, 0, 0, .4);
    }

    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }

    html {
      scroll-behavior: smooth;
      font-size: var(--font-size-base);
    }

    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--bg-primary);
      color: var(--text-primary);
      line-height: 1.6;
      min-height: 100vh;
      transition: background-color .3s;
    }

    .container {
      max-width: 1200px;
      margin: 0 auto;
      padding-left: var(--spacing-md);
      padding-right: var(--spacing-md);
    }

    .header {
      display: flex;
      justify-content: center;
      align-items: center;
      position: relative;
      margin-bottom: var(--spacing-xl);
      padding-top: var(--spacing-lg);
      padding-bottom: var(--spacing-md);
      border-bottom: 1px solid var(--border-color);
    }

    .header::after {
      content: "";
      position: absolute;
      bottom: -1px;
      left: calc(var(--spacing-md) * -1);
      right: calc(var(--spacing-md) * -1);
      height: 1px;
      background-color: var(--border-color);
    }

    .brand {
      text-align: center;
      width: 100%;
      padding: 0 140px;
      box-sizing: border-box;
    }

    .brand h1 {
      font-size: 22px;
      font-weight: 700;
      background: linear-gradient(135deg, var(--accent-blue), var(--accent-green));
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      background-clip: text;
      margin-bottom: 0px;
      display: inline-block;
    }

    .date-info {
      display: flex;
      justify-content: center;
      align-items: center;
      gap: 6px;
      font-weight: 500;
      color: var(--text-secondary);
      margin-top: 10px;
      font-size: .85rem;
    }

    .controls {
      position: absolute;
      right: 0;
      top: 50%;
      transform: translateY(-50%);
      display: flex;
      align-items: center;
      justify-content: flex-end;
      width: 120px;
      padding-right: 8px;
      flex-shrink: 0;
    }

    @media (max-width: 768px) {
      .brand {
        padding: 0;
      }

      .controls {
        position: static;
        transform: none;
        width: 100%;
        justify-content: center;
        margin-top: 12px;
        padding-right: 0;
      }

      .header {
        flex-direction: column;
        align-items: center;
      }

      .brand h1 {
        font-size: 18px;
      }
    }

    .theme-toggle {
      background: var(--bg-card);
      border: 1px solid var(--border-color);
      border-radius: 50px;
      padding: 8px 16px;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 500;
      color: var(--text-primary);
      transition: var(--transition);
      box-shadow: var(--shadow-sm);
      font-size: .85rem;
      outline: none;
      white-space: nowrap;
    }

    .theme-toggle:hover {
      transform: translateY(-2px);
      box-shadow: var(--shadow-md);
      border-color: var(--accent-blue);
    }

    .dashboard {
      display: grid;
      grid-template-columns: 1fr 340px;
      gap: var(--spacing-xl);
    }

    @media (max-width: 1024px) {
      .dashboard {
        grid-template-columns: 1fr;
        gap: var(--spacing-md);
      }
    }

    .main-card,
    .sidebar-widget {
      background: var(--bg-card);
      border-radius: var(--radius-md);
      padding: var(--spacing-lg);
      box-shadow: var(--shadow-md);
      transition: var(--transition);
      margin-bottom: var(--spacing-md);
      overflow: hidden;
      border: 1px solid var(--border-color);
    }

    .section-title {
      font-size: 20px;
      font-weight: 600;
      margin-bottom: var(--spacing-md);
      padding-bottom: var(--spacing-sm);
      border-bottom: 2px solid var(--accent-blue);
      display: flex;
      align-items: center;
      gap: 8px;
      position: relative;
    }

    .section-title::after {
      content: "";
      position: absolute;
      bottom: 0;
      left: calc(var(--spacing-lg) * -1);
      right: calc(var(--spacing-lg) * -1);
      height: 2px;
      background-color: var(--accent-blue);
    }

    .news-list {
      margin-top: var(--spacing-sm);
    }

    .news-item {
      display: flex;
      align-items: flex-start;
      padding: var(--spacing-sm) var(--spacing-md);
      margin-bottom: var(--spacing-sm);
      border-radius: var(--radius-sm);
      border-left: 4px solid var(--accent-blue);
      background: rgba(59, 130, 246, .03);
      transition: var(--transition);
      cursor: default;
      font-size: var(--font-size-base);
    }

    .news-item:hover {
      background: rgba(59, 130, 246, .08);
    }

    .news-index {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: var(--accent-blue);
      color: white;
      width: 24px;
      height: 24px;
      border-radius: var(--radius-sm);
      margin-right: 10px;
      font-weight: 700;
      font-size: .8rem;
      flex-shrink: 0;
    }

    .news-text {
      flex: 1;
      word-break: break-word;
      overflow-wrap: break-word;
      padding-left: 34px;
      text-indent: -34px;
    }

    .tip-card {
      margin-top: 0;
      margin-bottom: var(--spacing-md);
      padding: var(--spacing-md);
      border-radius: var(--radius-sm);
      background: linear-gradient(135deg, rgba(16, 185, 129, .1), rgba(59, 130, 246, .1));
      border: 1px solid rgba(16, 185, 129, .2);
    }

    .weather-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      margin-bottom: var(--spacing-sm);
      padding: 0 var(--spacing-md);
    }

    .weather-city {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .weather-city-name {
      font-size: var(--font-size-lg);
      font-weight: 600;
      color: var(--text-primary);
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .weather-province {
      font-size: .8rem;
      color: var(--text-secondary);
    }

    .weather-icon-large {
      font-size: 2.8rem;
      color: #fbbf24;
      line-height: 1;
    }

    @media (max-width: 768px) {
      .weather-icon-large {
        font-size: 2.4rem;
      }
    }

    .weather-temp {
      margin: var(--spacing-md) 0;
      padding: 0 var(--spacing-md);
    }

    .temp-value {
      font-size: 3rem;
      font-weight: 800;
      line-height: 1;
      letter-spacing: -1px;
      background: linear-gradient(135deg, var(--accent-blue), var(--accent-green));
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      background-clip: text;
    }

    @media (max-width: 768px) {
      .temp-value {
        font-size: 2.4rem;
      }
    }

    .weather-details {
      margin-top: var(--spacing-md);
      padding: 0 var(--spacing-md);
    }

    .weather-detail-item {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 10px 0;
      border-bottom: 1px solid var(--border-color);
    }

    .weather-detail-item:last-child {
      border-bottom: none;
    }

    .detail-label {
      color: var(--text-secondary);
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: .9rem;
    }

    .detail-value {
      font-weight: 500;
      font-size: .95rem;
    }

    .air-quality-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 3px 8px;
      border-radius: 20px;
      font-size: .8rem;
      font-weight: 500;
      background: ${airQualityColor}20;
      color: ${airQualityColor};
      border: 1px solid ${airQualityColor}40;
      min-width: 60px;
    }

    .weather-error {
      margin-top: var(--spacing-md);
      padding: var(--spacing-md);
      border-radius: var(--radius-sm);
      background: rgba(239, 68, 68, .08);
      border: 1px solid rgba(239, 68, 68, .3);
      color: var(--accent-red);
      text-align: center;
    }

    .weather-error i {
      font-size: 1.8rem;
      margin-bottom: 8px;
      display: block;
    }

    .desktop-city-controls {
      display: flex;
      gap: var(--spacing-sm);
      margin-top: var(--spacing-md);
      padding: 0 var(--spacing-md);
    }

    .desktop-city-controls input {
      flex: 1;
      padding: 10px 12px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-color);
      background: var(--bg-card);
      color: var(--text-primary);
      font-size: .9rem;
      transition: var(--transition);
      outline: none;
      min-width: 0;
    }

    .desktop-city-controls input:focus {
      border-color: var(--accent-blue);
    }

    .desktop-city-controls button {
      padding: 10px 16px;
      border-radius: var(--radius-sm);
      border: none;
      background: var(--accent-blue);
      color: white;
      font-weight: 600;
      cursor: pointer;
      transition: var(--transition);
      min-width: 80px;
      outline: none;
    }

    .desktop-city-controls button:hover {
      background: #2563eb;
    }

    .weather-controls-separator {
      display: none;
    }

    @media (max-width: 768px) {
      .weather-controls-separator {
        display: block;
        margin-top: var(--spacing-md);
        margin-bottom: var(--spacing-sm);
        text-align: center;
        font-size: .9rem;
        color: var(--text-secondary);
        position: relative;
      }

      .weather-controls-separator::before {
        content: "";
        position: absolute;
        left: 0;
        top: 50%;
        width: calc(50% - 40px);
        height: 1px;
        background-color: var(--border-color);
      }

      .weather-controls-separator::after {
        content: "";
        position: absolute;
        right: 0;
        top: 50%;
        width: calc(50% - 40px);
        height: 1px;
        background-color: var(--border-color);
      }

      .desktop-city-controls {
        display: flex;
        flex-direction: column;
        gap: var(--spacing-sm);
        margin-top: var(--spacing-md);
        padding-top: var(--spacing-md);
        border-top: 1px solid var(--border-color);
      }

      .desktop-city-controls input,
      .desktop-city-controls button {
        width: 100%;
      }
    }

    .city-modal {
      display: none;
      position: fixed;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      background: rgba(15, 23, 42, .85);
      z-index: 1000;
      justify-content: center;
      align-items: center;
    }

    .city-modal-content {
      background: var(--bg-card);
      width: 90%;
      max-width: 420px;
      border-radius: var(--radius-md);
      padding: var(--spacing-lg);
      box-shadow: var(--shadow-lg);
      max-height: 85vh;
      overflow-y: auto;
    }

    .city-modal-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: var(--spacing-md);
    }

    .city-modal-header h3 {
      font-size: var(--font-size-lg);
      color: var(--text-primary);
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .city-modal-close {
      background: none;
      border: none;
      font-size: 1.5rem;
      color: var(--text-secondary);
      cursor: pointer;
      line-height: 1;
      padding: 4px;
      transition: var(--transition);
      outline: none;
    }

    .city-modal-close:hover {
      color: var(--accent-red);
    }

    .popular-cities-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: var(--spacing-sm);
      margin-bottom: var(--spacing-md);
    }

    @media (max-width: 480px) {
      .popular-cities-grid {
        grid-template-columns: repeat(2, 1fr);
      }
    }

    .popular-city {
      padding: 10px 8px;
      border: 1px solid var(--border-color);
      background: var(--bg-card);
      color: var(--text-primary);
      border-radius: var(--radius-sm);
      font-size: .9rem;
      font-weight: 500;
      cursor: pointer;
      transition: var(--transition);
      outline: none;
      text-align: center;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .popular-city:hover {
      background: var(--accent-blue-light);
      border-color: var(--accent-blue);
    }

    .popular-city-active {
      background: var(--accent-blue);
      color: white;
      border-color: var(--accent-blue);
    }

    .mobile-search-section {
      margin-top: var(--spacing-md);
    }

    .mobile-search-input {
      width: 100%;
      padding: 12px 14px;
      margin-bottom: var(--spacing-sm);
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-color);
      background: var(--bg-card);
      color: var(--text-primary);
      font-size: .9rem;
      transition: var(--transition);
      outline: none;
    }

    .mobile-search-input:focus {
      border-color: var(--accent-blue);
    }

    .mobile-search-button {
      width: 100%;
      padding: 12px;
      border-radius: var(--radius-sm);
      border: none;
      background: var(--accent-blue);
      color: white;
      font-weight: 600;
      font-size: .9rem;
      cursor: pointer;
      transition: var(--transition);
      outline: none;
    }

    .mobile-search-button:hover {
      background: #2563eb;
    }

    .empty-hot {
      text-align: center;
      padding: 30px 20px;
      color: var(--text-secondary);
      font-style: italic;
    }

    .footer {
      position: relative;
      text-align: center;
      margin-top: 40px;
      padding-top: var(--spacing-lg);
      color: var(--text-primary);
      font-size: .9rem;
      border-top: 1px solid var(--border-color);
      line-height: 1.6;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      width: 100%;
      box-sizing: border-box;
    }

    .footer::before {
      content: "";
      position: absolute;
      top: -1px;
      left: calc(var(--spacing-md) * -1);
      right: calc(var(--spacing-md) * -1);
      height: 1px;
      background-color: var(--border-color);
    }

    .copyright-info {
      margin-bottom: 25px;
      color: var(--text-primary);
      font-size: .9rem;
      width: 100%;
      text-align: center;
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
    }

    .footer-contact {
      margin-bottom: 12px;
      text-align: center;
      display: flex;
      justify-content: center;
    }

    .contact-link {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 1rem;
      font-weight: 600;
      color: var(--accent-blue);
      text-decoration: none;
      padding: 6px 16px;
      border-radius: 6px;
      transition: var(--transition);
    }

    .contact-link:hover {
      color: #2563eb;
      text-decoration: underline;
      background: rgba(59, 130, 246, .05);
    }

    .dark-mode .contact-link:hover {
      color: var(--accent-blue);
      background: rgba(96, 165, 250, .1);
    }

    .loading-overlay {
      position: fixed;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      background: rgba(15, 23, 42, .85);
      z-index: 2000;
      display: flex;
      justify-content: center;
      align-items: center;
    }

    .loading-overlay.hidden {
      display: none;
    }

    .loading-overlay .loading-spinner {
      width: 40px;
      height: 40px;
      border: 4px solid rgba(255, 255, 255, .3);
      border-top-color: white;
      border-radius: 50%;
      animation: spin 1s linear infinite;
    }
  `;
}

// ==================== 前端脚本 ====================
const CLIENT_SCRIPT = `
(function () {
  'use strict';

  const state = {
    theme: localStorage.getItem('theme') || 'auto',
    isLoading: false
  };

  const el = {
    themeToggle: document.getElementById('themeToggle'),
    desktopCitySearch: document.getElementById('desktopCitySearch'),
    desktopSearchBtn: document.getElementById('desktopSearchBtn'),
    mobileCitySearch: document.getElementById('mobileCitySearch'),
    mobileSearchBtn: document.getElementById('mobileSearchBtn'),
    cityModal: document.getElementById('cityModal'),
    modalCloseBtn: document.getElementById('modalCloseBtn'),
    loadingOverlay: document.getElementById('loadingOverlay'),
    mobileWeatherToggle: document.getElementById('mobileWeatherToggle'),
    clearCityBtn: document.getElementById('clearCityBtn')
  };

  const utils = {
    showLoading() {
      state.isLoading = true;
      el.loadingOverlay.classList.remove('hidden');
    },
    hideLoading() {
      state.isLoading = false;
      setTimeout(() => el.loadingOverlay.classList.add('hidden'), 300);
    },
    navCity(city, isSearch = false) {
      if (!city || !city.trim()) {
        alert('请输入有效的城市名称');
        return;
      }
      utils.showLoading();
      document.cookie = 'preferredCity=' + encodeURIComponent(city.trim()) +
        '; max-age=' + (60 * 60 * 24 * 365) + '; path=/; SameSite=Lax';
      const url = new URL(location.href);
      url.searchParams.delete('city');
      url.searchParams.delete('search');
      url.searchParams.set(isSearch ? 'search' : 'city', city.trim());
      url.searchParams.set('_t', Date.now());
      setTimeout(() => location.href = url.toString(), 200);
    }
  };

  function initTheme() {
    const apply = () => {
      const dark = state.theme === 'dark' ||
        (state.theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
      document.documentElement.classList.toggle('dark-mode', dark);
      const icon = el.themeToggle.querySelector('i');
      const label = el.themeToggle.querySelector('span');
      if (dark) {
        icon.className = 'fas fa-sun';
        label.textContent = '浅色模式';
        el.themeToggle.setAttribute('aria-label', '切换到浅色模式');
      } else {
        icon.className = 'fas fa-moon';
        label.textContent = '深色模式';
        el.themeToggle.setAttribute('aria-label', '切换到深色模式');
      }
    };

    apply();

    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (state.theme === 'auto') apply();
    });

    el.themeToggle.addEventListener('click', () => {
      const isDark = document.documentElement.classList.contains('dark-mode');
      const newTheme = isDark ? 'light' : 'dark';
      state.theme = newTheme;
      localStorage.setItem('theme', newTheme);
      apply();
    });
  }

  function initCity() {
    document.querySelector('#weatherWidget .popular-cities-grid').addEventListener('click', function (e) {
      const btn = e.target.closest('.popular-city');
      if (!btn) return;
      utils.navCity(btn.dataset.city, false);
    });

    document.getElementById('popularCitiesGrid').addEventListener('click', function (e) {
      const btn = e.target.closest('.popular-city');
      if (!btn) return;
      el.cityModal.style.display = 'none';
      utils.navCity(btn.dataset.city, false);
    });

    if (el.desktopSearchBtn) {
      const search = () => utils.navCity(el.desktopCitySearch.value.trim(), true);
      el.desktopSearchBtn.addEventListener('click', search);
      el.desktopCitySearch.addEventListener('keypress', e => {
        if (e.key === 'Enter') search();
      });
    }

    if (el.modalCloseBtn) {
      el.modalCloseBtn.addEventListener('click', () => el.cityModal.style.display = 'none');
    }

    el.cityModal.addEventListener('click', e => {
      if (e.target === el.cityModal) el.cityModal.style.display = 'none';
    });

    if (el.mobileSearchBtn) {
      const search = () => {
        el.cityModal.style.display = 'none';
        utils.navCity(el.mobileCitySearch.value.trim(), true);
      };
      el.mobileSearchBtn.addEventListener('click', search);
      el.mobileCitySearch.addEventListener('keypress', e => {
        if (e.key === 'Enter') search();
      });
    }

    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && el.cityModal.style.display === 'flex') {
        el.cityModal.style.display = 'none';
      }
    });

    if (el.mobileWeatherToggle) {
      el.mobileWeatherToggle.addEventListener('click', () => el.cityModal.style.display = 'flex');
    }
  }

  function initClearCity() {
    if (!el.clearCityBtn) return;
    el.clearCityBtn.addEventListener('click', () => {
      document.cookie = 'preferredCity=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/;';
      localStorage.removeItem('preferredCity');
      utils.showLoading();
      setTimeout(() => location.href = '/', 200);
    });
  }

  function init() {
    utils.hideLoading();
    initTheme();
    initCity();
    initClearCity();
    document.querySelectorAll('.news-item').forEach(item => {
      item.addEventListener('click', function () {
        this.style.background = 'rgba(59,130,246,.1)';
        setTimeout(() => this.style.background = '', 300);
      });
    });
  }

  window.addEventListener('beforeunload', () => utils.showLoading());

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
`;

// ==================== 生成 HTML 函数 ====================
function generateDashboardHTML(data) {
  const { news, weather, popularCities, requestedCity, isSearchMode, canonicalUrl } = data;
  const newsData = news.data;
  const newsItems = newsData.news || [];
  const newsTip = newsData.tip || '';
  const newsDate = newsData.date || new Date().toISOString().split('T')[0];
  const newsWeekday = newsData.day_of_week ||
    new Date().toLocaleDateString('zh-CN', { weekday: 'long' });

  const weatherData = weather.data || {};
  const hasWeather = weather._requestSuccess;
  const temperature = weatherData.weather?.temperature ?? '--';
  const condition = weatherData.weather?.condition || '未知';
  const humidity = weatherData.weather?.humidity ?? '--';
  const windPower = weatherData.weather?.wind_power || '--';
  const airQuality = weatherData.air_quality?.quality || '未知';
  const locationProvince = weatherData.location?.province || '';

  const safeCity = escapeHtml(requestedCity);
  const safeProvince = escapeHtml(locationProvince);
  const safeCondition = escapeHtml(condition);
  const safeAirQuality = escapeHtml(airQuality);
  const safeDate = escapeHtml(newsDate);
  const safeWeekday = escapeHtml(newsWeekday);
  const safeTip = escapeHtml(newsTip);
  const safeSearchValue = escapeHtml(isSearchMode ? requestedCity : '');
  const safeTemperature = escapeHtml(String(temperature));

  const hasWeatherInfo = hasWeather && condition !== '未知' && temperature !== '--';
  const weatherDesc = hasWeatherInfo ? `${safeCondition} ${safeTemperature}°C` : '天气数据';
  const pageTitle = `${safeCity}${hasWeatherInfo ? ' ' + weatherDesc : ''} | 每日读报 · ${safeDate} ${safeWeekday}`;
  const metaDescription = `${safeDate} ${safeWeekday}，${safeCity}${hasWeatherInfo ? '今日天气' + weatherDesc + '，空气质量' + safeAirQuality + '。' : '天气详情。'}60秒速览全球要闻，每日微语相伴。`;

  let newsJsonLd = '';
  if (newsItems.length > 0) {
    const articlesJson = newsItems.map((item, index) => ({
      "@type": "Article",
      "headline": item.substring(0, 110),
      "url": `${SITE.ORIGIN}/#news-${index}`,
      "datePublished": newsDate,
      "position": index + 1
    }));
    newsJsonLd = `<script type="application/ld+json">{"@context": "https://schema.org","@type": "ItemList","itemListElement": ${JSON.stringify(articlesJson.map((a, i) => ({ "@type": "ListItem", "position": i + 1, "item": a })))}}</script>`;
  }

  let weatherJsonLd = '';
  if (hasWeather) {
    weatherJsonLd = `<script type="application/ld+json">{"@context": "https://schema.org","@type": "WeatherForecast","name": "${safeCity}天气预报","temperature": {"@type": "Temperature","value": "${safeTemperature}","unitText": "°C"},"weatherCondition": "${safeCondition}","dateIssued": "${new Date().toISOString()}","location": {"@type": "Place","name": "${safeCity}${safeProvince ? ', ' + safeProvince : ''}","address": {"@type": "PostalAddress","addressLocality": "${safeCity}"}}}</script>`;
  }

  const breadcrumbJsonLd = `<script type="application/ld+json">{"@context": "https://schema.org","@type": "BreadcrumbList","itemListElement": [{"@type":"ListItem","position":1,"name":"首页","item":"${SITE.ORIGIN}/"},{"@type":"ListItem","position":2,"name":"${safeCity}天气","item":"${SITE.ORIGIN}/?city=${encodeURIComponent(requestedCity)}"}]}</script>`;

  const weatherIconClass = WEATHER_ICON_MAP[condition] || WEATHER_ICON_MAP.default;
  const airQualityColor = AIR_QUALITY_COLOR[airQuality] || AIR_QUALITY_COLOR.未知;

  const popularCitiesHTML = popularCities.map(({ city, province }) => {
    const active = city === requestedCity && !isSearchMode ? ' popular-city-active' : '';
    return '<button class="popular-city' + active + '" data-city="' + city + '" title="' + city + ' (' + province + ')">' + city + '</button>';
  }).join('');

  const newsListContent = newsItems.length
    ? newsItems.map((it, i) => '<div class="news-item" role="article"><span class="news-index">' + (i + 1) + '</span><span class="news-text">' + escapeHtml(it) + '</span></div>').join('')
    : '<div class="empty-hot"><p style="margin-bottom:12px;color:var(--text-secondary)">今日新闻数据暂时无法获取</p><button class="retry-news-btn" style="padding:8px 16px;background:var(--accent-blue);color:white;border:none;border-radius:var(--radius-sm);cursor:pointer;font-size:0.9rem;transition:var(--transition)" onmouseover="this.style.background=\'#2563eb\'" onmouseout="this.style.background=\'var(--accent-blue)\'" onclick="window.location.reload()">刷新重试</button></div>';

  const tipCardContent = safeTip !== ''
    ? '<div class="tip-card" style="margin-top: 0; margin-bottom: var(--spacing-md);"><p><i class="fas fa-quote-left"></i> <strong>每日微语：</strong>' + safeTip + '</p></div>'
    : '';

  const weatherContent = hasWeather
    ? '<div class="weather-temp"><div class="temp-value">' + safeTemperature + '°C</div></div><div class="weather-details"><div class="weather-detail-item"><span class="detail-label"><i class="fas fa-cloud"></i> 天气状况</span><span class="detail-value">' + safeCondition + '</span></div><div class="weather-detail-item"><span class="detail-label"><i class="fas fa-wind"></i> 空气质量</span><span class="detail-value"><span class="air-quality-badge">' + safeAirQuality + '</span></span></div><div class="weather-detail-item"><span class="detail-label"><i class="fas fa-tint"></i> 湿度</span><span class="detail-value">' + humidity + '%</span></div><div class="weather-detail-item"><span class="detail-label"><i class="fas fa-fan"></i> 风力</span><span class="detail-value">' + windPower + '</span></div></div>'
    : '<div class="weather-error"><i class="fas fa-exclamation-triangle"></i><p style="margin-bottom:8px">无法获取"' + safeCity + '"的天气数据</p><p style="font-size:.9rem;opacity:.9">若拼写无误，可能暂不支持该城市，请换附近城市试试</p></div>';

  const dashboardCSS = generateDashboardCSS(airQualityColor);

  return `<!DOCTYPE html>
<html lang="zh-CN" class="light-mode">
<head>
  <meta charset="UTF-8">
  <meta name="baidu-site-verification" content="${SITE.BAIDU_VERIFY}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=5.0, user-scalable=yes">
  <meta name="description" content="${escapeHtml(metaDescription)}">
  <link rel="canonical" href="${escapeHtml(canonicalUrl || SITE.ORIGIN + '/')}">
  ${buildSocialMeta({ title: pageTitle, description: metaDescription, url: canonicalUrl || SITE.ORIGIN + '/' })}
  <title>${escapeHtml(pageTitle)}</title>
  ${newsJsonLd}
  ${weatherJsonLd}
  ${breadcrumbJsonLd}
  <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css">
  <script>
    var _hmt = _hmt || [];
    (function () {
      var hm = document.createElement("script");
      hm.src = "https://hm.baidu.com/hm.js?${SITE.BAIDU_HM}";
      var s = document.getElementsByTagName("script")[0];
      s.parentNode.insertBefore(hm, s);
    })();
  </script>
  <style>${dashboardCSS}</style>
</head>
<body>
  <div class="container">
    <header class="header" role="banner">
      <div class="brand">
        <h1>每日读报 · 今日新闻与${safeCity}天气</h1>
        <div class="date-info"><span style="font-size:1.1em; line-height:1;">📅</span> 更新于 ${safeDate} ${safeWeekday}</div>
      </div>
      <div class="controls">
        <button class="theme-toggle" id="themeToggle" aria-label="切换主题"><i class="fas fa-moon"></i><span>深色模式</span></button>
      </div>
    </header>
    <div class="dashboard">
      <main role="main">
        <div class="main-card">
          <h2 class="section-title"><i class="fas fa-bolt"></i> 60秒读懂世界</h2>
          ${tipCardContent}
          <div class="news-list">${newsListContent}</div>
        </div>
      </main>
      <aside class="sidebar" role="complementary">
        <div class="sidebar-widget" id="weatherWidget">
          <div class="weather-header" id="mobileWeatherToggle">
            <div class="weather-city"><div class="weather-city-name"><i class="fas fa-city"></i>${safeCity}${safeProvince ? '<span class="weather-province">(' + safeProvince + ')</span>' : ''}</div></div>
            <div class="weather-icon-large"><i class="${weatherIconClass}"></i></div>
          </div>
          ${weatherContent}
          <div class="weather-controls-separator">切换城市</div>
          <div class="popular-cities-grid" style="margin-bottom:12px">${popularCitiesHTML}</div>
          <div class="desktop-city-controls">
            <input type="text" id="desktopCitySearch" placeholder="输入城市，如：青岛、厦门、长沙…" value="${safeSearchValue}" aria-label="搜索城市">
            <button id="desktopSearchBtn">查询</button>
          </div>
        </div>
      </aside>
    </div>
    <footer class="footer" role="contentinfo">
      <div class="footer-contact">
        <a href="${SITE.CONTACT}" target="_blank" rel="noopener noreferrer" class="contact-link">联系我们</a>
      </div>
      <div class="clear-city-wrapper" style="display:flex;justify-content:center;margin-bottom:18px;">
        <span class="clear-city-btn" id="clearCityBtn" style="cursor:pointer;color:var(--accent-blue);font-size:0.95rem;font-weight:600;letter-spacing:0.03em;text-decoration:underline;padding:6px 14px;display:inline-block;border-radius:6px;transition:all 0.2s;">清除城市记忆</span>
      </div>
      <div class="copyright-info"><p>© 2026 ITBoy - 数据来源于互联网</p></div>
    </footer>
  </div>
  <div class="city-modal" id="cityModal" role="dialog" aria-labelledby="modalTitle" aria-modal="true">
    <div class="city-modal-content">
      <div class="city-modal-header"><h3 id="modalTitle"><i class="fas fa-city"></i> 选择城市</h3><button class="city-modal-close" id="modalCloseBtn" aria-label="关闭">&times;</button></div>
      <div style="margin-bottom:var(--spacing-md)">
        <h4 style="font-size:.9rem;margin-bottom:var(--spacing-sm);color:var(--text-secondary)"><i class="fas fa-fire"></i> 热门城市</h4>
        <div class="popular-cities-grid" id="popularCitiesGrid">${popularCitiesHTML}</div>
      </div>
      <div style="margin-top:var(--spacing-md);padding-top:var(--spacing-md);border-top:1px solid var(--border-color)">
        <h4 style="font-size:.9rem;margin-bottom:var(--spacing-sm);color:var(--text-secondary)"><i class="fas fa-search"></i> 搜索城市</h4>
        <input type="text" class="mobile-search-input" id="mobileCitySearch" placeholder="输入城市，如：青岛、厦门、长沙…" value="${safeSearchValue}" aria-label="搜索城市">
        <button class="mobile-search-button" id="mobileSearchBtn">搜索查询</button>
      </div>
    </div>
  </div>
  <div class="loading-overlay hidden" id="loadingOverlay"><div class="loading-spinner" aria-label="加载中"></div></div>
  <script>${CLIENT_SCRIPT}</script>
</body>
</html>`;
}

// EdgeOne Pages Edge Function 入口：context 携带 request 与 env（含绑定的 KV 命名空间）
export async function onRequest(context) {
  return handleRequest(context.request, context.env);
}
