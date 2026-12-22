/* Huixin（彗心）· 统一插件中心与精选市场（插件 / 应用生态 / 发现市场 / MCP / 技能）。
   支持开放式插件插拔（自定义插件、本地目录/清单导入、自定义桌面软件与 Web 应用）、精选开源市场一键安装，
   内容分组和可用性以后端登记为准；默认写入 ~/.huixin 目录并向后兼容旧 .mh，不改各 Agent 原文件。
   打开页面或手动刷新 POST /api/library/sync；窗口切回自动增量感知；任务只读取已登记清单。 */
(function () {
  const MH = window.MH, esc = MH.esc, A = MH.actions, enc = encodeURIComponent;
  const kit = () => MH.stKit || {};
  const TABS = ['plugins', 'apps', 'market', 'mcp', 'skills'];
  const D = {
    skills: { groups: [], roots: [], summary: {}, imported: [] },
    mcp: { groups: [], sources: [], summary: {}, imported: [] },
    customPlugins: { items: [], summary: { total: 0, enabled: 0, missing: 0 } },
    customApps: { items: [], summary: { total: 0, enabled: 0, missing: 0 } },
    diagnostics: null,
    status: 'idle', error: '', scannedAt: null, partial: false, syncProgress: null
  };
  const MKT = {
    status: 'idle',
    refreshing: false,
    source: 'builtin',
    manifestUrl: '',
    updatedAt: null,
    offlineReason: '',
    error: '',
    items: [],
    loadedAt: 0
  };
  const MARKET_CATEGORIES = [
    { id: 'all', label: '全部' },
    { id: 'skill', label: 'Skill 技能', matchKind: 'skill' },
    { id: 'mcp', label: 'MCP 服务', matchKind: 'mcp' },
    { id: 'dev', label: '开发与工程', matchCat: 'dev' },
    { id: 'office', label: '办公与效率', matchCat: 'office' },
    { id: 'design', label: '设计与工具', matchCat: 'design' },
    { id: 'web-ext', label: '侧栏网页', matchKind: 'web-ext' }
  ];
  const UI = {
    tab: 'plugins', catalog: false, cat: 'all', marketCat: 'all', q: '', filterOpen: false, appScope: null,
    pluginFilter: '', appFilter: '',
    diagOpen: false, diagDismissed: '',
    engine: { skills: null, mcp: null },
    src: { skills: null, mcp: null },
    state: { skills: '', mcp: '' },
    open: {},
    page: { plugins: 1, apps: 1, market: 1, skills: 1, mcp: 1 },
    sig: { plugins: '', apps: '', market: '', skills: '', mcp: '' },
    size: 20
  };
  try {
    const n = +localStorage.getItem('mh.ig.size');
    if ([20, 50, 100].includes(n)) UI.size = n;
    const p = JSON.parse(sessionStorage.getItem('mh.ig.page') || '{}');
    TABS.forEach(t => { if (p[t] > 0) UI.page[t] = p[t]; });
  } catch (_) { /* 本地偏好可选 */ }

  let ctx = null, paint = null, sched = null, seed = null, loading = null, lastSyncAt = 0;
  let customPluginsGen = 0, customAppsGen = 0;
  const pending = new Set();
  const clean = s => String(s == null ? '' : s).trim().replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
  function cleanDesc(s) { return clean(s).replace(/\\(["'\\])/g, '$1').replace(/\s+/g, ' '); }
  function run() { if (sched) sched.run(); }
  function changed() { MH.emit('integrations'); MH.emit('integrations:changed'); }
  function igApi() { return (MH.api && MH.api.integrations) || null; }

  const PLUGIN_CATEGORIES = [
    { id: 'workflow', label: '工作流' },
    { id: 'dev', label: '开发与工程' },
    { id: 'office', label: '办公与效率' },
    { id: 'design', label: '设计与创意' },
    { id: 'automation', label: '自动化与代理' },
    { id: 'media', label: '媒体与内容' },
    { id: 'tool', label: '工具增强' },
    { id: 'custom', label: '自定义' }
  ];
  const APP_TYPE_CATEGORIES = [
    { id: 'dev', label: '开发工具' },
    { id: 'design', label: '设计与画布' },
    { id: 'office', label: '办公与协作' },
    { id: 'media', label: '媒体与创作' },
    { id: 'tool', label: '系统与工具' },
    { id: 'custom', label: '自定义' }
  ];
  const PLUGIN_EMOJIS = ['🧩', '⚡', '🛠️', '🤖', '🔍', '📊', '🎨', '🚀', '📦', '🔐', '🌐', '📝'];
  const DESKTOP_EMOJIS = ['💻', '🖥️', '🎨', '🎬', '⚙️', '🧪', '📁', '🚀', '🔧', '📊', '📐', '📱'];
  const WEB_EMOJIS = ['🌐', '🔗', '📊', '🤖', '☁️', '📝', '🎨', '⚡', '🛠️', '📡', '📦', '🔍'];

  function pluginCatLabel(id) {
    const hit = PLUGIN_CATEGORIES.find(c => c.id === id);
    return hit ? hit.label : (id || '自定义');
  }
  function appCatLabel(id) {
    const hit = APP_TYPE_CATEGORIES.find(c => c.id === id) || APP_CATEGORIES.find(c => c.id === id);
    return hit ? hit.label : (id || '自定义');
  }
  function computeCustomSummary(items) {
    const arr = Array.isArray(items) ? items : [];
    return {
      total: arr.length,
      enabled: arr.filter(x => x.enabled !== false && x.available !== false).length,
      missing: arr.filter(x => x.available === false).length
    };
  }

  /* ================= 精选官方与热门应用生态目录 ================= */
  const APP_CATEGORIES = [
    { id: 'all', label: '全部' },
    { id: 'office', label: '邮件与办公' },
    { id: 'dev', label: '开发与云部署' },
    { id: 'design', label: '设计与画布' },
    { id: 'core', label: '内置核心' }
  ];

  const BRAND_ICONS = {
    gmail: { bg: '#ffffff', fg: '#ea4335', svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M4 7.5V17a1.5 1.5 0 001.5 1.5H7V11l5 3.8L17 11v7.5h1.5A1.5 1.5 0 0020 17V7.5L12 13.5 4 7.5z" fill="#ea4335"/><path d="M4 7.5A1.5 1.5 0 015.5 6H7l5 3.8L17 6h1.5A1.5 1.5 0 0120 7.5l-8 6-8-6z" fill="#c5221f"/><path d="M4 7.5V17a1.5 1.5 0 001.5 1.5H7V11L4 8.7V7.5z" fill="#4285f4"/><path d="M20 7.5V17a1.5 1.5 0 01-1.5 1.5H17V11l3-2.3V7.5z" fill="#34a853"/></svg>' },
    'google-calendar': { bg: '#ffffff', fg: '#1a73e8', svg: '<svg viewBox="0 0 24 24" fill="none"><rect x="3.5" y="4" width="17" height="16.5" rx="3" fill="#4285f4"/><rect x="6" y="7" width="12" height="11" rx="1.5" fill="#fff"/><text x="12" y="15.4" text-anchor="middle" font-size="8.2" font-weight="700" font-family="system-ui,sans-serif" fill="#1a73e8">31</text></svg>' },
    'google-contacts': { bg: '#1a73e8', fg: '#ffffff', svg: '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="9" r="3.4" fill="#fff"/><path d="M6.2 18.2c.6-2.9 2.9-4.5 5.8-4.5s5.2 1.6 5.8 4.5" fill="#fff" opacity=".92"/></svg>' },
    'google-drive': { bg: '#ffffff', fg: '#0f9d58', svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M9.1 4.5h5.8l5.6 9.6-2.9 5H6.4l-2.9-5 5.6-9.6z" fill="#fbbc04"/><path d="M9.1 4.5l-5.6 9.6 2.9 5 5.6-9.6-2.9-5z" fill="#0f9d58"/><path d="M6.4 19.1h11.2l2.9-5H9.3l-2.9 5z" fill="#4285f4"/></svg>' },
    'google-docs': { bg: '#2b7de9', fg: '#ffffff', svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M7 4h7l4 4v11.5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 016 19.5v-14A1.5 1.5 0 017 4z" fill="#fff" opacity=".95"/><path d="M8.5 11.5h7M8.5 14.5h7M8.5 17.5h4.5" stroke="#2b7de9" stroke-width="1.6" stroke-linecap="round"/></svg>' },
    github: { bg: '#18181b', fg: '#ffffff', svg: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.5A9.5 9.5 0 009 21c.48.09.65-.21.65-.46v-1.62c-2.64.57-3.2-1.27-3.2-1.27-.43-1.1-1.06-1.39-1.06-1.39-.87-.59.07-.58.07-.58.96.07 1.46.98 1.46.98.85 1.46 2.24 1.04 2.78.79.09-.62.33-1.04.61-1.28-2.11-.24-4.33-1.06-4.33-4.7 0-1.04.37-1.89.98-2.55-.1-.24-.42-1.21.09-2.52 0 0 .8-.26 2.62.97a9.1 9.1 0 014.76 0c1.82-1.23 2.62-.97 2.62-.97.51 1.31.19 2.28.09 2.52.61.66.98 1.51.98 2.55 0 3.65-2.22 4.46-4.34 4.69.34.3.65.88.65 1.77v2.62c0 .25.17.55.66.46A9.5 9.5 0 0012 2.5z"/></svg>' },
    figma: { bg: '#1e1e22', fg: '#ffffff', svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M9 3.5h3v5.5H9a2.75 2.75 0 010-5.5z" fill="#f24e1e"/><path d="M12 3.5h3a2.75 2.75 0 010 5.5h-3V3.5z" fill="#ff7262"/><path d="M9 9h3v5.5H9A2.75 2.75 0 019 9z" fill="#a259ff"/><circle cx="14.75" cy="11.75" r="2.75" fill="#1abcfe"/><path d="M9 14.5h3v2.75a2.75 2.75 0 11-2.75-2.75H9z" fill="#0acf83"/></svg>' },
    cloudflare: { bg: '#f6821f', fg: '#ffffff', svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M16.8 16.5H6.4a2.8 2.8 0 01-.4-5.57A4.6 4.6 0 0114.9 9.5a3.5 3.5 0 011.9 7z" fill="#fff"/><path d="M17.6 11.2a2.6 2.6 0 012.8 2.6c0 1.4-1.1 2.7-2.6 2.7h-1.6" stroke="#fff" stroke-width="1.5" stroke-linecap="round"/></svg>' },
    canvas: { bg: '#262523', fg: '#ffffff', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4" width="17" height="14" rx="2.5"/><path d="M8 20h8M12 18v2M7.5 13l2.8-3 2.5 2.2 3.7-4.2"/></svg>' },
    notion: { bg: '#ffffff', fg: '#191919', svg: '<svg viewBox="0 0 24 24" fill="none"><rect x="4" y="4" width="16" height="16" rx="2.5" stroke="#191919" stroke-width="1.8"/><path d="M8.5 16V8.5l6.8 7.5V8.5" stroke="#191919" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>' },
    linear: { bg: '#3f4756', fg: '#ffffff', svg: '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8" stroke="#fff" stroke-width="1.8"/><path d="M6.8 14.8l8-8M9.5 17.5l8-8" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg>' },
    slack: { bg: '#4a154b', fg: '#ffffff', svg: '<svg viewBox="0 0 24 24" fill="none"><rect x="6" y="10.2" width="4.2" height="2" rx="1" fill="#36c5f0"/><rect x="10.2" y="6" width="2" height="4.2" rx="1" fill="#2eb67d"/><rect x="13.8" y="11.8" width="4.2" height="2" rx="1" fill="#ecb22e"/><rect x="11.8" y="13.8" width="2" height="4.2" rx="1" fill="#e01e5a"/><circle cx="8" cy="8" r="1.1" fill="#36c5f0"/><circle cx="16" cy="8" r="1.1" fill="#2eb67d"/><circle cx="16" cy="16" r="1.1" fill="#ecb22e"/><circle cx="8" cy="16" r="1.1" fill="#e01e5a"/></svg>' },
    remotion: { bg: '#0b84f3', fg: '#ffffff', svg: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7.5 5.8a1.2 1.2 0 011.85-1l9.2 6.2a1.2 1.2 0 010 2l-9.2 6.2a1.2 1.2 0 01-1.85-1V5.8z"/></svg>' },
    'product-design': { bg: '#b85a32', fg: '#ffffff', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="6" height="6" rx="1.5"/><rect x="14" y="4" width="6" height="6" rx="1.5"/><rect x="9" y="14" width="6" height="6" rx="1.5"/><path d="M10 7h4M12 10v4"/></svg>' },
    'creative-production': { bg: '#3f4b56', fg: '#ffffff', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5a8.5 8.5 0 100 17c1.4 0 2.2-.8 2.2-1.8 0-.5-.2-1-.5-1.4-.3-.4-.1-1 .4-1h1.6a4.8 4.8 0 004.8-4.8C20.5 6.8 16.7 3.5 12 3.5z"/><circle cx="8" cy="10" r="1" fill="currentColor"/><circle cx="11.5" cy="7.5" r="1" fill="currentColor"/><circle cx="15.5" cy="9.5" r="1" fill="currentColor"/></svg>' },
    supabase: { bg: '#1c1c1c', fg: '#3ecf8e', svg: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M13.5 3.5L5.2 13.8h6.3l-1 6.7 8.3-10.3h-6.3l1-6.7z"/></svg>' },
    sentry: { bg: '#362d59', fg: '#ffffff', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4.5l8 14h-4.5a5.5 5.5 0 00-5.5-5.5M4 18.5h4.2a2.5 2.5 0 00-2.5-2.5"/></svg>' },
    playwright: { bg: '#2ead33', fg: '#ffffff', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="14" rx="2.5"/><path d="M3.5 9.5h17M9.5 14l2 2 3.5-3.5"/></svg>' },
    mh_browser: { bg: 'linear-gradient(135deg,#ea6e36,#f59e0b)', fg: '#ffffff', svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="M3.5 9.5h17M7 7h.01M10 7h.01"/></svg>' }
  };

  const ECOSYSTEM_APPS = [
    {
      id: 'gmail', name: 'Gmail', category: 'office', publisher: '第三方 MCP 模板',
      desc: '让 AI 检索收件箱、总结长邮件、起草与发送邮件（支持本地插件或 MCP 接入）',
      matchSkills: ['gmail'], matchMcp: ['gmail', 'google-mail'],
      capabilities: ['读取与搜索邮件', '创建草稿与回复', '标签与附件管理'],
      setupHint: '预填第三方 Gmail MCP 的启动命令。首次运行可能下载安装软件，请先核实来源、版本和邮件访问范围。',
      mcpPreset: { name: 'gmail', transport: 'stdio', command: 'npx', args: ['-y', '@gongrzhe/server-gmail-autoauth-mcp'], envRefs: {} }
    },
    {
      id: 'google-calendar', name: 'Google Calendar', category: 'office', publisher: '第三方 MCP 模板',
      desc: '查询日历安排、查找空闲时段并创建或更新会议邀请',
      matchSkills: ['gcalendar', 'google-calendar'], matchMcp: ['google-calendar', 'gcalendar'],
      capabilities: ['读取日程与忙闲', '创建会议事件', '日程提醒管理'],
      setupHint: '第三方日历连接器首次运行可能下载安装软件，请核实来源和版本。凭据路径通过环境变量提供。',
      mcpPreset: { name: 'google_calendar', transport: 'stdio', command: 'npx', args: ['-y', '@cocal/google-calendar-mcp'], envRefs: { GOOGLE_OAUTH_CREDENTIALS: 'GOOGLE_OAUTH_CREDENTIALS' } }
    },
    {
      id: 'google-drive', name: 'Google Drive', category: 'office', publisher: '社区 MCP 模板',
      desc: '浏览、检索云端硬盘文件与文件夹，导出 PDF/Markdown 并查看批注',
      matchSkills: ['gdrive', 'google-drive'], matchMcp: ['google-drive', 'gdrive'],
      capabilities: ['云盘文件检索', '文件夹浏览', '文档导出与分享检查'],
      setupHint: '社区版连接器首次运行可能下载安装软件，请核实来源、版本及 GDRIVE_CREDENTIALS_PATH 指向的凭据。',
      mcpPreset: { name: 'google_drive', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-gdrive'], envRefs: { GDRIVE_CREDENTIALS_PATH: 'GDRIVE_CREDENTIALS_PATH' } }
    },
    {
      id: 'google-docs', name: 'Google Docs & Sheets', category: 'office', publisher: '自定义 MCP',
      desc: '读取、撰写与同步 Google 文档和电子表格数据',
      matchSkills: ['gdocs', 'gsheets'], matchMcp: ['google-docs', 'gdocs', 'gsheets'],
      capabilities: ['在线文档读写与批注', '电子表格读写与汇总', 'Markdown 双向同步'],
      setupHint: '填写你信任的文档 MCP 服务地址和授权头引用，也可通过本机 gdocs 或 gsheets 技能使用。',
      mcpPreset: { name: 'google_docs', transport: 'http', url: '', headerRefs: {} }
    },
    {
      id: 'google-contacts', name: 'Google Contacts', category: 'office', publisher: '自定义 MCP',
      desc: '检索并引用已保存的联系人邮箱、电话与组织信息',
      matchSkills: ['google-contacts', 'gcontacts'], matchMcp: ['google-contacts', 'gcontacts'],
      capabilities: ['联系人快速检索', '邮件收件人自动补全'],
      setupHint: '填写你信任的联系人 MCP 服务地址，核对服务端权限后再配置授权头引用。',
      mcpPreset: { name: 'google_contacts', transport: 'http', url: '', headerRefs: {} }
    },
    {
      id: 'github', name: 'GitHub', category: 'dev', publisher: 'GitHub 官方 MCP',
      desc: '处理 PR、Issue、CI 流水线、代码检索与版本发布流程',
      matchSkills: ['github'], matchMcp: ['github', 'github-mcp'],
      capabilities: ['PR 审查与合并', 'Issue 分诊与回复', 'Actions 日志排障'],
      setupHint: '推荐使用 GitHub 官方远程 HTTP MCP，并在启动环境中配置 GITHUB_MCP_AUTH（形如 Bearer ghp_xxx）。',
      mcpPreset: { name: 'github', transport: 'http', url: 'https://api.githubcopilot.com/mcp/', headerRefs: { Authorization: 'GITHUB_MCP_AUTH' } }
    },
    {
      id: 'cloudflare', name: 'Cloudflare', category: 'dev', publisher: 'Cloudflare 官方 MCP',
      desc: '查询 Cloudflare 开发文档，了解 Workers、Pages、KV 与 D1 的用法',
      matchSkills: ['cloudflare'], matchMcp: ['cloudflare', 'cloudflare-docs', 'cloudflare-workers'],
      capabilities: ['开发文档检索', '产品使用指南', '排障参考'],
      setupHint: '预填 Cloudflare 文档查询服务。管理资源或部署需要另行配置相应的服务与权限。',
      mcpPreset: { name: 'cloudflare', transport: 'http', url: 'https://docs.mcp.cloudflare.com/mcp', headerRefs: {} }
    },
    {
      id: 'figma', name: 'Figma', category: 'design', publisher: 'Figma 官方 MCP',
      desc: '读取设计稿画板、Design Tokens 与组件结构，直接交付前端代码',
      matchSkills: ['figma'], matchMcp: ['figma', 'figma-mcp'],
      capabilities: ['读取画板与图层树', '提取设计变量与间距', '设计稿到代码还原'],
      setupHint: '支持连接 Figma 官方远程 MCP 或本地 Figma Desktop Dev Mode MCP。',
      mcpPreset: { name: 'figma', transport: 'http', url: 'https://mcp.figma.com/mcp', headerRefs: { Authorization: 'FIGMA_MCP_AUTH' } }
    },
    {
      id: 'canvas', name: 'Canvas 实时画布', category: 'design', publisher: '彗心 / 共享技能生态',
      desc: '在对话旁创建可交互 React 实时画布，适合架构图、账单、审计与时间线',
      matchSkills: ['canvas'], matchMcp: ['canvas'],
      capabilities: ['对话旁实时 React 画布', '交互式图表与审计面板', '架构图与时间线可视化'],
      setupHint: '优先绑定本机已发现的 canvas 技能，启用后在对话中输入 /canvas 即可调用。',
      mcpPreset: null
    },
    {
      id: 'notion', name: 'Notion', category: 'office', publisher: '本地 MCP 模板',
      desc: '搜索团队知识库、读写文档页面与结构化数据库条目',
      matchSkills: ['notion'], matchMcp: ['notion', 'notion-mcp'],
      capabilities: ['知识库全文检索', '页面创建与更新', 'Database 属性查询'],
      setupHint: '首次运行可能下载安装软件，请核实来源和版本。通过环境变量 NOTION_MCP_HEADERS 传入授权头。',
      mcpPreset: { name: 'notion', transport: 'stdio', command: 'npx', args: ['-y', '@notionhq/notion-mcp-server'], envRefs: { OPENAPI_MCP_HEADERS: 'NOTION_MCP_HEADERS' } }
    },
    {
      id: 'linear', name: 'Linear', category: 'dev', publisher: 'Linear 官方 MCP',
      desc: '查询需求排期、创建缺陷单并同步研发迭代状态',
      matchSkills: ['linear'], matchMcp: ['linear', 'linear-mcp'],
      capabilities: ['Issue 检索与创建', '项目迭代追踪', '状态同步'],
      setupHint: '连接 Linear 官方远程 MCP（支持 HTTP/SSE）并使用环境变量注入授权头。',
      mcpPreset: { name: 'linear', transport: 'http', url: 'https://mcp.linear.app/mcp', headerRefs: { Authorization: 'LINEAR_MCP_AUTH' } }
    },
    {
      id: 'slack', name: 'Slack', category: 'office', publisher: '社区 MCP 模板',
      desc: '读取频道历史消息、总结讨论要点并发送进度更新',
      matchSkills: ['slack'], matchMcp: ['slack', 'slack-mcp'],
      capabilities: ['频道消息读取', '话题总结', '受控消息发送'],
      setupHint: '首次运行可能下载安装软件，请核实来源和版本。配置 SLACK_BOT_TOKEN 与 SLACK_TEAM_ID 环境变量引用。',
      mcpPreset: { name: 'slack', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-slack'], envRefs: { SLACK_BOT_TOKEN: 'SLACK_BOT_TOKEN', SLACK_TEAM_ID: 'SLACK_TEAM_ID' } }
    },
    {
      id: 'remotion', name: 'Remotion 视频制作', category: 'design', publisher: '视觉与视频工作流',
      desc: '将口播、脚本与数据编排为 Remotion 场景与高清成片',
      matchSkills: ['remotion', 'remotion-best-practices'], matchMcp: ['remotion'],
      capabilities: ['Remotion 场景编排', '彩色字幕与时间轴对齐', '多风格视频样片生成'],
      setupHint: '可在插件页查看本机的 Remotion 技能包和可用技能。',
      mcpPreset: null
    },
    {
      id: 'product-design', name: 'Product Design', category: 'design', publisher: '产品与交互工作流',
      desc: '探索产品方案、追问需求边界并输出高保真交互原型',
      matchSkills: ['product-design'], matchMcp: [],
      capabilities: ['方案压力测试与拷问', '交互流程梳理', '快速原型验证'],
      setupHint: '可在插件页查看本机的 Product Design 技能包。',
      mcpPreset: null
    },
    {
      id: 'supabase', name: 'Supabase', category: 'dev', publisher: '本地 MCP 模板',
      desc: '查询 Postgres 表结构、执行只读分析并查看 Edge Functions 日志',
      matchSkills: ['supabase'], matchMcp: ['supabase', 'supabase-mcp'],
      capabilities: ['Schema 与 SQL 诊断', '项目日志检查', '迁移脚本辅助'],
      setupHint: '首次运行可能下载安装软件，请核实来源和版本。通过环境变量 SUPABASE_ACCESS_TOKEN 提供访问令牌。',
      mcpPreset: { name: 'supabase', transport: 'stdio', command: 'npx', args: ['-y', '@supabase/mcp-server-supabase@latest'], envRefs: { SUPABASE_ACCESS_TOKEN: 'SUPABASE_ACCESS_TOKEN' } }
    },
    {
      id: 'sentry', name: 'Sentry', category: 'dev', publisher: 'Sentry 官方 MCP',
      desc: '拉取线上异常堆栈与性能追踪，辅助 Agent 一键定位回归根因',
      matchSkills: ['sentry'], matchMcp: ['sentry', 'sentry-mcp'],
      capabilities: ['线上报错聚合查询', '堆栈源码关联', '发布版本回归定位'],
      setupHint: '连接 Sentry 官方远程 HTTP MCP 并配置 SENTRY_MCP_AUTH 环境变量。',
      mcpPreset: { name: 'sentry', transport: 'http', url: 'https://mcp.sentry.dev/mcp', headerRefs: { Authorization: 'SENTRY_MCP_AUTH' } }
    },
    {
      id: 'playwright', name: 'Playwright 自动化', category: 'dev', publisher: '本地 MCP 模板',
      desc: '驱动无头或受控浏览器执行页面测试、截图验收与自动化采集',
      matchSkills: ['playwright'], matchMcp: ['playwright', 'playwright-mcp'],
      capabilities: ['页面快照与定位', '表单交互自动化', '端到端验收截图'],
      setupHint: '预填 @playwright/mcp 启动命令，首次运行可能下载安装软件，请核实包来源和版本。',
      mcpPreset: { name: 'playwright', transport: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@latest'], envRefs: {} }
    },
    {
      id: 'mh_browser', name: '彗心内置浏览器', category: 'core', publisher: '彗心（Huixin）内置',
      desc: '与对话右栏无缝联动的受管浏览器，支持实时画面预览、点选与截图发给 Agent',
      matchSkills: [], matchMcp: ['mh_browser', 'huixin_browser'],
      capabilities: ['右栏实时画面同步', '页面快照与精准点击', '独立隔离浏览环境'],
      setupHint: '彗心核心内置插件，启用后即可在对话右栏或插件菜单中一键连接。',
      mcpPreset: null
    }
  ];

  const mcpApps = new Map(), skillApps = new Map();
  for (const app of ECOSYSTEM_APPS) {
    for (const alias of app.matchMcp) mcpApps.set(alias, app);
    if (app.mcpPreset) mcpApps.set(app.mcpPreset.name, app);
    for (const alias of app.matchSkills) skillApps.set(alias, app);
  }
  function brandIconHtml(id, fallbackKind, sizeCls, customIcon) {
    const sz = sizeCls ? ' ' + sizeCls : '';
    const ci = String(customIcon || '').trim();
    if (ci) {
      if (MH.icons && Object.hasOwn(MH.icons, ci)) {
        const cls = fallbackKind === 'app-desktop' ? 'is-app-desktop' : fallbackKind === 'app-web' ? 'is-app-web' : 'is-custom-ic';
        return '<span class="plg-icon ' + cls + sz + '" aria-hidden="true">' + MH.icon(ci) + '</span>';
      }
      const cls = fallbackKind === 'app-desktop' ? 'is-app-desktop' : fallbackKind === 'app-web' ? 'is-app-web' : 'is-custom-ic';
      return '<span class="plg-icon ' + cls + sz + '" aria-hidden="true"><i class="plg-icon-emoji">' + esc(ci.slice(0, 4)) + '</i></span>';
    }
    const key = String(id || '').toLowerCase();
    const app = mcpApps.get(key) || skillApps.get(key);
    const icon = app ? app.id : key;
    const hit = Object.hasOwn(BRAND_ICONS, icon) && BRAND_ICONS[icon];
    if (hit) {
      return '<span class="plg-icon' + sz + '" style="--plg-ic-bg:' + hit.bg + ';--plg-ic-fg:' + hit.fg + '" aria-hidden="true">' + hit.svg + '</span>';
    }
    if (fallbackKind === 'app-desktop') return '<span class="plg-icon is-app-desktop' + sz + '" aria-hidden="true">' + MH.icon('monitor') + '</span>';
    if (fallbackKind === 'app-web') return '<span class="plg-icon is-app-web' + sz + '" aria-hidden="true">' + MH.icon('globe') + '</span>';
    if (fallbackKind === 'custom-plugin') return '<span class="plg-icon is-custom-ic' + sz + '" aria-hidden="true">' + MH.icon('layers') + '</span>';
    const cls = fallbackKind === 'mcp' ? 'is-mcp-ic' : fallbackKind === 'skill' ? 'is-skill-ic' : 'is-plugin-ic';
    const ic = fallbackKind === 'mcp' ? 'plug' : fallbackKind === 'skill' ? 'sparkles' : 'layers';
    return '<span class="plg-icon ' + cls + sz + '" aria-hidden="true">' + MH.icon(ic) + '</span>';
  }

  /* ================= 数据加载与同步 ================= */
  function accept(result, snap) {
    if (!result || !result.skills || !Array.isArray(result.skills.groups) || !result.mcp || !Array.isArray(result.mcp.groups)) {
      throw new Error('插件库返回格式不完整');
    }
    ['skills', 'mcp'].forEach(t => {
      D[t] = Object.assign({}, result[t], {
        imported: t === 'mcp' ? result[t].groups.filter(g => g.builtin || isManualManagedMcp(g)) : []
      });
    });
    if (result.customPlugins && Array.isArray(result.customPlugins.items) && (!snap || snap.plgGen === customPluginsGen)) {
      D.customPlugins = {
        items: result.customPlugins.items,
        summary: result.customPlugins.summary || computeCustomSummary(result.customPlugins.items)
      };
    }
    if (result.customApps && Array.isArray(result.customApps.items) && (!snap || snap.appGen === customAppsGen)) {
      D.customApps = {
        items: result.customApps.items,
        summary: result.customApps.summary || computeCustomSummary(result.customApps.items)
      };
    }
    D.diagnostics = result.diagnostics && typeof result.diagnostics === 'object' ? result.diagnostics : null;
    D.scannedAt = result.scannedAt || null;
    D.partial = !!result.partial;
    D.syncProgress = result.syncProgress || null;
  }

  function acceptCustomPlugins(res) {
    if (res && Array.isArray(res.plugins)) {
      customPluginsGen++;
      D.customPlugins = { items: res.plugins, summary: res.summary || computeCustomSummary(res.plugins) };
    }
  }
  function acceptCustomApps(res) {
    if (res && Array.isArray(res.apps)) {
      customAppsGen++;
      D.customApps = { items: res.apps, summary: res.summary || computeCustomSummary(res.apps) };
    }
  }

  let syncing = false;
  function loadLibrary(sync, opts) {
    opts = opts || {};
    const silent = Boolean(opts.silent);
    if (loading) return sync && !syncing ? loading.then(() => loadLibrary(true)) : loading;
    syncing = sync;
    if (!silent) { D.status = 'loading'; D.error = ''; run(); }
    loading = (async () => {
      let snap = { plgGen: customPluginsGen, appGen: customAppsGen };
      let result = sync ? await MH.api.post('/api/library/sync', {}) : await MH.api.get('/api/library');
      accept(result, snap);
      let rounds = 1, stalled = 0;
      while (sync && D.syncProgress && D.syncProgress.pending) {
        const previous = D.syncProgress;
        if (!previous.scanId || !Number.isSafeInteger(previous.completed) || !Number.isSafeInteger(previous.batches) || ++rounds > 4096) {
          throw new Error('插件库同步进度异常，请刷新重试');
        }
        run();
        snap = { plgGen: customPluginsGen, appGen: customAppsGen };
        result = await MH.api.post('/api/library/sync', {});
        const next = result && result.syncProgress;
        if (!next || next.scanId !== previous.scanId || !Number.isSafeInteger(next.completed) || next.completed < previous.completed || !Number.isSafeInteger(next.batches) || next.batches <= previous.batches) {
          throw new Error('插件库扫描已重新开始或进度变化，请刷新重试');
        }
        stalled = next.completed === previous.completed ? stalled + 1 : 0;
        if (stalled > 1 && next.pending) throw new Error('插件库同步没有继续推进，请刷新重试');
        accept(result, snap);
      }
      if (sync) { lastSyncAt = Date.now(); UI.diagDismissed = ''; }
      D.syncProgress = null;
      D.status = 'ready';
      if (silent) MH.emit('integrations');
      else changed();
    })().catch(e => {
      D.syncProgress = null;
      if (!silent) {
        D.status = 'error';
        D.error = (e && e.message) || '读取插件库失败';
      }
    }).finally(() => {
      loading = null;
      syncing = false;
      run();
    });
    return loading;
  }
  // An in-flight sync or GET may hold a snapshot taken before this mutation.
  async function loadMcp(opts) {
    if (loading) await loading;
    return loadLibrary(false, opts);
  }

  /* ================= 精选开源市场数据加载 ================= */
  let marketLoading = null;
  function loadMarketCatalog(refresh, opts) {
    opts = opts || {};
    const silent = Boolean(opts.silent);
    if (marketLoading && !refresh) return marketLoading;
    if (refresh) MKT.refreshing = true;
    else if (!silent && MKT.status !== 'ready') MKT.status = 'loading';
    MKT.error = '';
    if (!silent) run();
    const api = igApi();
    const req = api && typeof api.marketCatalog === 'function'
      ? api.marketCatalog({ refresh: Boolean(refresh) })
      : MH.api.get('/api/market/catalog' + (refresh ? '?refresh=1' : ''));
    const p = Promise.resolve(req)
      .then((res) => {
        if (!res || !Array.isArray(res.items)) throw new Error('精选市场目录格式不完整');
        const items = res.items.filter(it =>
          it && ['skill', 'mcp', 'web-ext'].includes(it.kind) &&
          !/intelligent[-_\s]?ui/i.test(String(it.id || '') + ' ' + String(it.category || '') + ' ' + String(it.kind || ''))
        );
        MKT.items = items;
        MKT.source = res.source === 'remote' ? 'remote' : 'builtin';
        MKT.manifestUrl = res.manifestUrl || '';
        MKT.updatedAt = res.updatedAt || null;
        MKT.offlineReason = res.offlineReason || '';
        MKT.status = 'ready';
        MKT.error = '';
        MKT.loadedAt = Date.now();
      })
      .catch((e) => {
        if (MKT.items.length) {
          MKT.offlineReason = (e && e.message) || '在线清单暂不可达，已继续展示内置精选目录';
          MKT.status = 'ready';
        } else {
          MKT.status = 'error';
          MKT.error = (e && e.message) || '读取精选市场目录失败';
        }
      })
      .finally(() => {
        if (marketLoading === p) marketLoading = null;
        MKT.refreshing = false;
        run();
      });
    marketLoading = p;
    return p;
  }

  // 每个后端 group 已由内容指纹分组。同名异内容保留独立 id/name。
  function skillGroups() { return D.skills.groups || []; }
  function serverGroups() { return D.mcp.groups || []; }
  function customPlugins() { return (D.customPlugins && D.customPlugins.items) || []; }
  function customApps() { return (D.customApps && D.customApps.items) || []; }
  function copies(g) { return Array.isArray(g.sources) ? g.sources : []; }
  function stateOf(g) { return g.available === false ? 'missing' : g.runtimeBlocked ? 'blocked' : g.enabled === false ? 'disabled' : 'enabled'; }
  function usable(g) { return g.available !== false && !g.runtimeBlocked; }
  function isActiveConflict(g) { return !!g && (g.activeConflict !== undefined ? !!g.activeConflict : !!g.conflict); }
  function isLegacyMhSource(src, pathStr) {
    const s = String(src || '').toLowerCase();
    if (s === 'mh' || s === 'mh-project') return true;
    const p = String(pathStr || '').replace(/\\/g, '/').toLowerCase();
    return /(?:^|\/)\.mh(?:\/|$)/.test(p);
  }
  function sourceDisplayLabel(source, sourceLabel) {
    if (sourceLabel) return sourceLabel;
    const s = String(source || '').toLowerCase();
    if (s === 'huixin') return '彗心用户技能（~/.huixin）';
    if (s === 'huixin-project') return '彗心项目技能（.huixin）';
    if (s === 'mh') return '彗心用户技能（旧 .mh 兼容）';
    if (s === 'mh-project') return '彗心项目技能（旧 .mh 兼容）';
    return kit().srcName ? kit().srcName(source) : (source || '未知来源');
  }
  function sourceTileHtml(source, size) {
    const s = String(source || '').toLowerCase();
    const mapped = (s === 'huixin' || s.startsWith('huixin-')) ? 'mh' : source;
    return kit().srcTile ? kit().srcTile(mapped, size) : '';
  }
  function isManualManagedMcp(g) { return !!g && !g.builtin && (!!g.revision || (g.manual && !g.managed) || ((g.source === 'huixin' || g.source === 'mh') && !g.managed)); }
  function editableMcp(g) { return isManualManagedMcp(g); }
  function isCustomSourceItem(g) {
    if (!g) return false;
    const gs = String(g.source || '');
    if (g.manual || gs === 'huixin' || gs === 'huixin-project' || gs.startsWith('huixin-custom-') || gs === 'mh' || gs === 'mh-project' || gs.startsWith('mh-custom-')) return true;
    return copies(g).some(c => {
      const cs = String(c.source || '');
      return cs === 'huixin' || cs === 'huixin-project' || cs.startsWith('huixin-custom-') || cs === 'mh' || cs === 'mh-project' || cs.startsWith('mh-custom-');
    });
  }
  function anyPending(mcp, skills) {
    return mcp ? pending.has('mcp:' + mcp.id) : skills.some(g => pending.has('skills:' + g.id));
  }
  const states = { enabled: '已启用 · 按任务选择', disabled: '已停用', missing: '来源已缺失', blocked: '待配置' };
  function matches(text, q) { return !q || String(text || '').toLowerCase().includes(q); }

  const ENGINE_ORDER = ['antigravity', 'codex', 'claude', 'grok', 'gemini', 'kimi', 'qwen', 'dsh', 'copilot', 'opencode', 'pi'];
  function matchesEngineScope(source, engine) {
    const s = String(source || '').toLowerCase();
    if (!engine) return true;
    if (engine === 'shared') return s === 'agents' || s === 'huixin' || s.startsWith('huixin-') || s === 'mh' || s.startsWith('mh-') || s.includes('-project');
    return s === engine || s.startsWith(engine + '-') || s === 'agents' || s === 'huixin' || s.startsWith('huixin-custom-') || s === 'mh' || s.startsWith('mh-custom-') || s.includes('-project');
  }
  function engineDisplayName(id) {
    if (id === 'shared') return '共享与彗心';
    return typeof MH.engineName === 'function' ? MH.engineName(id) : id;
  }
  function friendlyMcpName(g) {
    if (!g) return '';
    if (g.builtin && (g.name === 'mh_browser' || g.name === 'huixin_browser')) return '彗心浏览器';
    return g.displayName || g.name;
  }

  /* ================= 生态应用状态解析与插件聚合 ================= */
  const registryName = g => String(g.originalName || g.name || '').toLowerCase();
  function appForMcp(g) {
    const app = mcpApps.get(registryName(g));
    return app?.id === 'mh_browser' && !g.builtin ? null : app;
  }
  function skillState(skills) {
    const liveSkills = skills.filter(g => g.available !== false);
    if (!liveSkills.length) {
      return { enabled: false, status: 'missing', conflict: false, available: false, blocked: false };
    }
    const activeSkills = liveSkills.filter(g => stateOf(g) === 'enabled');
    const sameNameDup = new Set(liveSkills.map(registryName)).size !== liveSkills.length;
    const conflict = liveSkills.some(isActiveConflict) || (sameNameDup && activeSkills.length !== 1);
    const enabled = !conflict && activeSkills.length > 0;
    const blocked = liveSkills.some(g => g.runtimeBlocked);
    const status = conflict ? 'conflict' : blocked ? 'blocked' : enabled ? 'enabled' : 'disabled';
    return { enabled, status, conflict, available: true, blocked };
  }
  function resolveAppState(app) {
    // Match only known aliases, never display text or a substring. The library
    // retains distinct group IDs when several sources use the same name.
    const servers = serverGroups().filter(g => appForMcp(g) === app);
    if (servers.length) {
      const liveServers = servers.filter(g => g.available !== false);
      if (!liveServers.length) {
        const matchedMcp = servers.length === 1 ? servers[0] : null;
        return { status: 'missing', enabled: false, installed: true, via: 'mcp',
          badge: matchedMcp?.builtin ? '彗心内置' : '已登记 MCP', matchedMcp, matchedSkills: [] };
      }
      const enabledServers = liveServers.filter(g => stateOf(g) === 'enabled');
      const conflict = liveServers.some(isActiveConflict) || (liveServers.length > 1 && enabledServers.length !== 1);
      const matchedMcp = conflict ? null : (enabledServers.length === 1 ? enabledServers[0] : liveServers[0]);
      const status = conflict ? 'conflict' : stateOf(matchedMcp);
      return { status, enabled: status === 'enabled', installed: true, via: 'mcp',
        badge: matchedMcp?.builtin ? '彗心内置' : '已登记 MCP', matchedMcp, matchedSkills: [] };
    }
    const matchedSkills = skillGroups().filter(g => skillApps.get(registryName(g)) === app);
    if (matchedSkills.length) {
      return { ...skillState(matchedSkills), installed: true, via: 'skill',
        badge: '本机技能', matchedMcp: null, matchedSkills };
    }
    return {
      status: 'uninstalled',
      enabled: false,
      installed: false,
      via: app.mcpPreset ? 'preset' : 'guide',
      badge: app.mcpPreset ? '可配置' : '需安装技能',
      matchedMcp: null,
      matchedSkills: []
    };
  }

  function extractPluginPackage(source) {
    const src = String(source && source.source || '').toLowerCase();
    if (!src.endsWith('-plugin')) return null;
    const label = String(source.sourceLabel || '');
    const parts = label.split('·').map(x => x.trim()).filter(Boolean);
    const p = String(source.path || '').replace(/\\/g, '/');
    const m = p.match(/\/plugins\/((?:cache\/[^/]+\/)?([^/]+)(?:\/[^/]+)?)\/skills\//i);
    const pkg = m ? m[2] : parts.length >= 2 && parts.slice(1).join(' · ');
    if (!pkg) return null;
    // Installed versions and registries can contain identically named packages.
    return { pkg, key: src + ':' + (m ? m[1] : pkg), origin: src, originLabel: parts[0] || src };
  }

  function installedPlugins() {
    const items = [];
    const seenIds = new Set();

    // 0. 用户自定义 / 本地导入的开放式插拔插件
    customPlugins().forEach(cp => {
      const avail = cp.available !== false;
      const on = cp.enabled !== false && avail;
      const parts = [pluginCatLabel(cp.category)];
      if (cp.commands && cp.commands.length) parts.push(cp.commands.length + ' 条命令');
      if (cp.mcpServerNames && cp.mcpServerNames.length) parts.push(cp.mcpServerNames.length + ' 个 MCP');
      if (cp.localDir) parts.push('本地目录');
      items.push({
        id: 'custom:' + cp.id,
        iconKey: cp.name || cp.id,
        customIcon: cp.icon || '',
        name: cp.displayName || cp.name,
        tag: pluginCatLabel(cp.category),
        desc: cleanDesc(cp.description) || (cp.instructions ? cleanDesc(cp.instructions).slice(0, 100) : '自定义即插即用插件'),
        kind: 'custom-plugin',
        isCustom: true,
        customPlugin: cp,
        enabled: on,
        available: avail,
        blocked: false,
        conflict: false,
        skills: [],
        mcp: null,
        subtitle: parts.join(' · ')
      });
    });

    // 1. 聚合已安装的引擎插件包（antigravity-plugin / codex-plugin / claude-plugin）
    const pkgMap = new Map();
    skillGroups().forEach(g => {
      copies(g).forEach(c => {
        const info = extractPluginPackage(c);
        if (!info) return;
        const key = info.key;
        const cur = pkgMap.get(key) || {
          id: 'pkg:' + key,
          iconKey: info.pkg,
          name: info.pkg,
          tag: info.origin,
          originLabel: info.originLabel,
          desc: '',
          kind: 'plugin-pkg',
          skills: [],
          mcp: null
        };
        if (!cur.skills.some(x => x.id === g.id)) cur.skills.push(g);
        if (!cur.desc && g.description) cur.desc = cleanDesc(g.description);
        pkgMap.set(key, cur);
      });
    });
    const PKG_ALIAS_NAMES = { gdocs: 'Google Docs', gsheets: 'Google Sheets' };
    const pkgEntries = Array.from(pkgMap.values()).map(pkg => ({ pkg, st: skillState(pkg.skills) }));
    const livePkgFamilies = new Set(
      pkgEntries
        .filter(({ st }) => st.available)
        .map(({ pkg }) => (pkg.tag + ':' + pkg.name).toLowerCase())
    );
    for (const { pkg, st } of pkgEntries) {
      const familyKey = (pkg.tag + ':' + pkg.name).toLowerCase();
      // Hide completely dead old-version packages when a live version exists for the same (origin, pkg).
      if (!st.available && livePkgFamilies.has(familyKey)) continue;
      const liveSkills = pkg.skills.filter(g => g.available !== false);
      const shownSkills = liveSkills.length ? liveSkills : pkg.skills;
      const lowerPkg = pkg.name.toLowerCase();
      const appMatch = ECOSYSTEM_APPS.find(a => a.id !== 'mh_browser' && (a.id === lowerPkg || a.matchSkills.includes(lowerPkg)));
      const aliasName = Object.hasOwn(PKG_ALIAS_NAMES, lowerPkg) ? PKG_ALIAS_NAMES[lowerPkg] : '';
      const displayName = aliasName
        || (appMatch
          ? (appMatch.matchSkills.length > 1 && lowerPkg !== appMatch.id ? appMatch.name + ' · ' + pkg.name : appMatch.name)
          : pkg.name);
      items.push({
        id: pkg.id,
        iconKey: appMatch ? appMatch.id : pkg.iconKey,
        name: displayName,
        tag: pkg.tag,
        desc: (aliasName && pkg.desc) || (appMatch && appMatch.desc) || pkg.desc || ('包含 ' + shownSkills.length + ' 项技能'),
        kind: 'plugin-pkg',
        ...st,
        skills: shownSkills,
        mcp: null,
        subtitle: pkg.originLabel + ' · ' + shownSkills.length + ' 项技能'
      });
      seenIds.add(lowerPkg);
      if (appMatch) seenIds.add(appMatch.id);
    }

    // 2. 已登记的 MCP 服务器作为即插即用插件呈现
    serverGroups().forEach(g => {
      const st = stateOf(g);
      const appMatch = appForMcp(g);
      const dispName = appMatch && !isActiveConflict(g) ? appMatch.name : friendlyMcpName(g);
      items.push({
        id: 'mcp:' + g.id,
        iconKey: appMatch ? appMatch.id : g.name,
        name: dispName,
        tag: g.builtin ? '彗心内置' : (editableMcp(g) ? '手动配置' : (g.transport || 'mcp')),
        desc: cleanDesc(g.description) || (g.builtin && appMatch?.desc) || [g.name, g.url || g.command].filter(Boolean).join(' · '),
        kind: 'mcp',
        enabled: st === 'enabled',
        available: g.available !== false,
        blocked: !!g.runtimeBlocked,
        conflict: isActiveConflict(g),
        skills: [],
        mcp: g,
        subtitle: g.builtin ? '彗心内置插件' : ((g.transport || 'mcp').toUpperCase() + ' · ' + (copies(g).map(s => s.sourceLabel || s.source).filter(Boolean).join('、') || '手动配置'))
      });
      seenIds.add(String(g.name || '').toLowerCase());
      if (appMatch) seenIds.add(appMatch.id);
    });

    // 3. 已发现为本地技能的精选生态（如 Canvas / Remotion / Product Design）
    ECOSYSTEM_APPS.forEach(app => {
      if (seenIds.has(app.id)) return;
      const st = resolveAppState(app);
      if (st.via !== 'skill') return;
      const liveSkills = st.matchedSkills.filter(g => g.available !== false);
      const shownSkills = liveSkills.length ? liveSkills : st.matchedSkills;
      items.push({
        id: 'eco:' + app.id,
        iconKey: app.id,
        name: app.name,
        tag: '本机技能',
        desc: app.desc,
        kind: 'plugin-pkg',
        enabled: st.enabled,
        available: st.available,
        blocked: st.blocked,
        conflict: st.conflict,
        skills: shownSkills,
        mcp: st.matchedMcp,
        subtitle: shownSkills.length + ' 项本机技能'
      });
    });

    return items;
  }

  function conflictCandidatesForPlugin(p) {
    if (!p) return [];
    if (p.mcp) {
      const targetName = registryName(p.mcp);
      const siblings = serverGroups().filter(g => registryName(g) === targetName || g.id === p.mcp.id);
      return siblings.map(g => ({ kind: 'mcp', group: g }));
    }
    const seen = new Set();
    const out = [];
    const names = new Set((p.skills || []).map(registryName));
    (p.skills || []).forEach(g => {
      if (!seen.has(g.id)) { seen.add(g.id); out.push({ kind: 'skills', group: g }); }
    });
    skillGroups().forEach(g => {
      if (names.has(registryName(g)) && !seen.has(g.id)) {
        seen.add(g.id);
        out.push({ kind: 'skills', group: g });
      }
    });
    return out;
  }

  /* ================= 筛选与分页 ================= */
  function filtered(tab) {
    const q = UI.q.trim().toLowerCase();
    if (tab === 'plugins') {
      return installedPlugins().filter(p => {
        if (UI.pluginFilter === 'enabled' && !p.enabled) return false;
        if (UI.pluginFilter === 'custom' && !p.isCustom && !(p.mcp && editableMcp(p.mcp))) return false;
        if (UI.pluginFilter === 'issue' && !(p.conflict || p.blocked || !p.available)) return false;
        const extra = p.customPlugin ? [p.customPlugin.name, p.customPlugin.instructions, (p.customPlugin.tags || []).join(' ')] : [];
        return [p.name, p.tag, p.desc, p.subtitle].concat(extra).some(v => matches(v, q));
      });
    }
    if (tab === 'apps') {
      const cApps = customApps().map(a => ({ ...a, _customApp: true }));
      const combined = cApps.concat(ECOSYSTEM_APPS);
      return combined.filter(a => {
        if (UI.appFilter === 'custom' && !a._customApp) return false;
        if (UI.appFilter === 'desktop' && !(a._customApp && a.appType === 'desktop')) return false;
        if (UI.appFilter === 'web' && !(a._customApp && a.appType === 'web')) return false;
        if (UI.appFilter === 'installed') {
          if (a._customApp) { if (a.enabled === false || a.available === false) return false; }
          else if (!resolveAppState(a).installed) return false;
        }
        const hay = a._customApp
          ? [a.name, a.id, a.description, a.command, a.url, a.aiHint, a.category].concat(a.capabilities || [], a.tags || [])
          : [a.name, a.id, a.publisher, a.desc].concat(a.capabilities || []);
        return hay.some(v => matches(v, q));
      });
    }
    const eng = UI.engine[tab], src = UI.src[tab], status = UI.state[tab];
    return D[tab].groups.filter(g =>
      (!UI.appScope || (tab === 'mcp' ? appForMcp(g) : skillApps.get(registryName(g))) === UI.appScope) &&
      (!eng || copies(g).some(c => matchesEngineScope(c.source, eng))) &&
      (!src || copies(g).some(c => c.source === src)) &&
      (!status || (
        status === 'conflict' ? isActiveConflict(g)
          : status === 'duplicates' ? copies(g).length > 1
          : status === 'custom' ? isCustomSourceItem(g)
          : stateOf(g) === status
      )) &&
      [g.name, g.displayName, g.description].concat(copies(g).map(c => [c.sourceLabel, c.source, c.path, c.file].join(' '))).some(v => matches(v, q))
    );
  }

  function pageOf(list, tab) {
    const extraSig = tab === 'plugins' ? UI.pluginFilter : tab === 'apps' ? UI.appFilter : '';
    const sig = UI.q.trim().toLowerCase() + '|' + extraSig + '|' + (UI.engine[tab] || '') + '|' + (UI.src[tab] || '') + '|' + (UI.state[tab] || '');
    if (UI.sig[tab] && UI.sig[tab] !== sig) UI.page[tab] = 1;
    UI.sig[tab] = sig;
    const pages = Math.max(1, Math.ceil(list.length / UI.size));
    const p = Math.min(Math.max(1, UI.page[tab] || 1), pages);
    UI.page[tab] = p;
    try { sessionStorage.setItem('mh.ig.page', JSON.stringify(UI.page)); } catch (_) { /* 本地偏好可选 */ }
    return { items: list.slice((p - 1) * UI.size, p * UI.size), p, pages, total: list.length };
  }

  function pagerHtml(pg) {
    if (pg.total <= 20) return '';
    const nums = [];
    for (let i = 1; i <= pg.pages; i++) {
      if (i === 1 || i === pg.pages || Math.abs(i - pg.p) <= 1) nums.push(i);
      else if (nums[nums.length - 1] !== '…') nums.push('…');
    }
    const btn = (p, label, dis, cur) =>
      '<button class="ig-pg-btn' + (cur ? ' is-on' : '') + '" type="button" data-action="ig-page" data-p="' + p + '"' +
      (dis ? ' disabled' : '') + (cur ? ' aria-current="page"' : '') +
      ' aria-label="' + (typeof label === 'number' ? '第 ' + label + ' 页' : label) + '">' +
      (label === '上一页' ? MH.icon('chevron-left') : label === '下一页' ? MH.icon('chevron-right') : label) + '</button>';
    return '<nav class="ig-pager" aria-label="分页"><span class="ig-pg-info">共 ' + pg.total + ' 项 · 第 ' + pg.p + '/' + pg.pages + ' 页</span>' +
      '<span class="ig-pg-size" role="group" aria-label="每页条数">' +
      [20, 50, 100].map(n => '<button type="button" class="ig-pg-sz' + (UI.size === n ? ' is-on' : '') + '" data-action="ig-size" data-n="' + n + '" aria-pressed="' + (UI.size === n) + '">' + n + '</button>').join('') +
      '<span class="ig-pg-unit">条/页</span></span><span class="ig-pg-nums">' +
      btn(pg.p - 1, '上一页', pg.p <= 1) +
      nums.map(n => n === '…' ? '<span class="ig-pg-gap">…</span>' : btn(n, n, false, n === pg.p)).join('') +
      btn(pg.p + 1, '下一页', pg.p >= pg.pages) + '</span></nav>';
  }

  function pageTop() { const sc = ctx && ctx.host.querySelector('.page-scroll'); if (sc) sc.scrollTop = 0; }

  /* ================= 智能诊断条（仅在存在真实来源错误时展示） ================= */
  function diagnosticsInfo() {
    const diag = D.diagnostics;
    if (diag) {
      const partialSources = Array.isArray(diag.partialSources) ? diag.partialSources : [];
      const unreadableItems = Array.isArray(diag.unreadableItems) ? diag.unreadableItems : [];
      const hasErrors = !!(diag.hasErrors || partialSources.length || unreadableItems.length);
      if (!hasErrors) return null;
      const items = partialSources.map(s => ({
        label: s.label || s.source || '未知来源',
        reason: s.reason || '目录或配置读取失败',
        path: s.path || ''
      })).concat(unreadableItems.map(u => ({
        label: (u.sourceLabel || u.source || '') + (u.name ? ' · ' + u.name : ''),
        reason: u.reason || '条目读取失败',
        path: u.path || ''
      })));
      const sig = items.map(x => x.label + '|' + x.reason).join(';;') || 'partial';
      return { items, sig };
    }
    if (D.partial) {
      return {
        items: [{ label: '部分来源', reason: '上次扫描有部分来源读取未完成，已保留历史登记。', path: '' }],
        sig: 'legacy-partial'
      };
    }
    return null;
  }

  function diagnosticsGroup() {
    const info = diagnosticsInfo();
    if (!info || UI.diagDismissed === info.sig) return null;
    const names = Array.from(new Set(info.items.map(x => x.label).filter(Boolean)));
    const summary = info.items.length === 1 && names[0]
      ? names[0] + ' 读取受限：' + info.items[0].reason
      : info.items.length + ' 项来源读取异常' + (names.length ? '（' + names.slice(0, 2).join('、') + (names.length > 2 ? ' 等' : '') + '）' : '');
    const busy = D.status === 'loading';
    const listHtml = UI.diagOpen
      ? '<div class="plg-diag-list">' + info.items.map(it =>
          '<div class="plg-diag-item"><span class="plg-diag-src">' + esc(it.label) + '</span>' +
          '<span class="plg-diag-reason">' + esc(it.reason) + '</span>' +
          (it.path ? '<span class="plg-diag-path">' + esc(it.path) + '</span>' : '') +
          '</div>'
        ).join('') + '</div>'
      : '';
    return {
      key: 'diag',
      html: '<div class="plg-diag" data-g="diag" role="status"><div class="plg-diag-bar">' +
        '<div class="plg-diag-lead">' + MH.icon('alert-triangle', 'plg-diag-ic') + '<span class="plg-diag-summary">' + esc(summary) + '</span></div>' +
        '<div class="plg-diag-acts">' +
          '<button class="plg-diag-btn" type="button" data-action="ig-diag-toggle" aria-expanded="' + UI.diagOpen + '">' + (UI.diagOpen ? '收起详情' : '查看详情') + '</button>' +
          '<button class="plg-diag-btn" type="button" data-action="ig-rescan"' + (busy ? ' disabled' : '') + '>' + MH.icon('refresh') + '重试同步</button>' +
          '<button class="plg-diag-x" type="button" data-action="ig-diag-dismiss" aria-label="忽略提示">' + MH.icon('x') + '</button>' +
        '</div></div>' + listHtml + '</div>'
    };
  }

  /* ================= 视图片段渲染 ================= */
  function head() {
    const inCatalog = UI.catalog;
    const title = inCatalog ? '插件市场' : '插件';
    const sub = inCatalog
      ? '浏览开放插件、本地软件接入、MCP 模板与工作流'
      : '自由插拔自定义插件、精选市场、桌面软件、MCP 与技能（~/.huixin）';
    const extBtn = '<button class="plg-btn-ext" type="button" data-action="ig-open-extensions">' + MH.icon('panel-right') + '<span>侧栏扩展管理</span></button>';
    const leftBtn = inCatalog
      ? '<button class="plg-btn-catalog is-active" type="button" data-action="ig-market-toggle">' + MH.icon('arrow-left') + '<span>返回插件</span></button>'
      : '<button class="plg-btn-catalog" type="button" data-action="ig-market-toggle">' + MH.icon('layers') + '<span>浏览目录</span></button>';
    const addBtn = '<button class="plg-btn-add" type="button" data-action="ig-add-menu" aria-haspopup="menu" aria-expanded="false">' + MH.icon('plus') + '<span>添加</span>' + MH.icon('chevron-down') + '</button>';
    const iconName = inCatalog ? 'layers' : 'plug';
    const tileHtml = typeof MH.sym === 'function'
      ? MH.sym('mod-integrations', 36, iconName)
      : '<span class="sym is-mod-integrations" aria-hidden="true">' + MH.icon(iconName) + '</span>';
    return {
      key: 'head',
      html: '<header class="plg-head" data-g="head"><div class="plg-head-lead">' + tileHtml + '<div class="plg-head-main"><div class="plg-head-title-row"><h1 class="plg-h1">' + esc(title) + '</h1></div><p class="plg-sub">' + esc(sub) + '</p></div></div><div class="plg-head-acts">' + extBtn + leftBtn + addBtn + '</div></header>'
    };
  }

  function bar() {
    if (UI.catalog) {
      return {
        key: 'bar',
        html: '<div class="plg-market-bar" data-g="bar">' +
          '<div class="plg-cats" role="group" aria-label="插件分类" data-glide="pill" data-glide-key="plg-cats">' +
          APP_CATEGORIES.map(c => '<button class="plg-cat" type="button" data-action="ig-cat" data-cat="' + c.id + '" aria-pressed="' + (UI.cat === c.id) + '">' + esc(c.label) + '</button>').join('') +
          '</div>' +
          '<div class="search-field plg-search">' + MH.icon('search') +
          '<input class="input" type="text" placeholder="搜索应用、MCP 或工作流" aria-label="搜索插件市场" value="' + esc(UI.q) + '" data-k="q" data-ig-q spellcheck="false" autocomplete="off" style="padding-right:30px">' +
          '<button class="icon-btn icon-btn-xs pmt-search-x ig-search-x" type="button" data-action="ig-clear-q" aria-label="清除搜索"' + (UI.q ? '' : ' hidden') + '>' + MH.icon('x', 'ic-sm') + '</button>' +
          '</div></div>'
      };
    }
    const counts = {
      plugins: installedPlugins().length,
      apps: customApps().length + ECOSYSTEM_APPS.length,
      market: MKT.items.length,
      mcp: D.mcp.groups.length,
      skills: D.skills.groups.length
    };
    const labels = { plugins: '插件', apps: '应用', market: '发现市场', mcp: 'MCP', skills: '技能' };
    const placeholders = {
      plugins: '搜索插件或自定义指令',
      apps: '搜索软件、Web 应用或生态模板',
      market: '搜索 Skill、MCP 或侧栏工具',
      mcp: '搜索 MCP 服务器',
      skills: '搜索技能名称或来源'
    };
    const tabBtn = (id) => {
      if (id === 'market') {
        const badge = counts.market > 0 ? '<span class="plg-tab-count">' + counts.market + '</span>' : '';
        return '<button class="plg-tab-discover" type="button" role="tab" id="ig-tab-market" aria-controls="ig-panel" aria-selected="' + (UI.tab === 'market') + '" tabindex="' + (UI.tab === 'market' ? 0 : -1) + '" data-action="ig-tab" data-tab="market" data-k="tab-market">' +
          MH.icon('sparkles', 'ic-xs') + '<span>' + labels.market + '</span>' + badge + '</button>';
      }
      return '<button class="plg-tab" type="button" role="tab" id="ig-tab-' + id + '" aria-controls="ig-panel" aria-selected="' + (UI.tab === id) + '" tabindex="' + (UI.tab === id ? 0 : -1) + '" data-action="ig-tab" data-tab="' + id + '" data-k="tab-' + id + '">' +
        '<span>' + labels[id] + '</span><span class="plg-tab-count">' + counts[id] + '</span></button>';
    };
    return {
      key: 'bar',
      html: '<div class="plg-toolbar" data-g="bar"><div class="plg-tabs ig-tabs" role="tablist" aria-label="插件分类" data-glide="pill" data-glide-key="plg-tabs">' +
        TABS.map(tabBtn).join('') +
        '</div><div class="search-field plg-search">' + MH.icon('search') +
        '<input class="input" type="text" placeholder="' + esc(placeholders[UI.tab] || '搜索插件') + '" aria-label="搜索插件" value="' + esc(UI.q) + '" data-k="q" data-ig-q spellcheck="false" autocomplete="off" style="padding-right:30px">' +
        '<button class="icon-btn icon-btn-xs pmt-search-x ig-search-x" type="button" data-action="ig-clear-q" aria-label="清除搜索"' + (UI.q ? '' : ' hidden') + '>' + MH.icon('x', 'ic-sm') + '</button>' +
        '</div></div>'
    };
  }

  function filterAndStatusGroup() {
    if (UI.catalog || UI.tab === 'market') return null;
    const tab = UI.tab;
    const isLibTab = tab === 'skills' || tab === 'mcp';
    const busy = D.status === 'loading';
    const progress = busy && D.syncProgress && D.syncProgress.pending ? ' · 已扫描 ' + esc(D.syncProgress.completed) : '';
    const syncBtn = '<button class="plg-status-sync" type="button" data-action="ig-rescan" data-k="rescan"' + (busy ? ' disabled' : '') + '>' +
      (busy ? '<span class="spinner spinner-sm"></span>同步中' + progress : MH.icon('refresh') + (D.scannedAt ? esc(MH.clockTime(D.scannedAt)) + ' 同步' : '刷新同步')) + '</button>';
    const syncBar = busy ? '<div class="plg-sync-bar" aria-hidden="true"></div>' : '';

    if (tab === 'plugins') {
      const all = installedPlugins();
      const enabledN = all.filter(p => p.enabled).length;
      const customN = all.filter(p => p.isCustom || (p.mcp && editableMcp(p.mcp))).length;
      const issueN = all.filter(p => p.conflict || p.blocked || !p.available).length;
      const qchip = (val, label, n, tone) =>
        '<button class="plg-qchip' + (tone ? ' is-' + tone : '') + '" type="button" data-action="ig-plugin-filter" data-val="' + val + '" aria-pressed="' + (UI.pluginFilter === val) + '">' +
        '<span>' + esc(label) + '</span>' + (n != null ? '<span class="plg-qchip-n">' + n + '</span>' : '') + '</button>';
      return {
        key: 'src',
        html: '<div data-g="src">' + syncBar + '<div class="plg-quick-bar">' +
          '<div class="plg-quick-filters" role="group" aria-label="快捷筛选插件" data-glide="pill" data-glide-key="plg-qf-plugins">' +
            qchip('', '全部', all.length) +
            qchip('enabled', '已启用', enabledN) +
            qchip('custom', '自定义', customN) +
            (issueN > 0 ? qchip('issue', '待处理', issueN, 'warn') : '') +
          '</div>' +
          '<div class="plg-quick-acts">' +
            syncBtn +
          '</div></div></div>'
      };
    }

    if (tab === 'apps') {
      const cApps = customApps();
      const desktopN = cApps.filter(a => a.appType === 'desktop').length;
      const webN = cApps.filter(a => a.appType === 'web').length;
      const qchip = (val, label, n) =>
        '<button class="plg-qchip" type="button" data-action="ig-app-filter" data-val="' + val + '" aria-pressed="' + (UI.appFilter === val) + '">' +
        '<span>' + esc(label) + '</span>' + (n != null ? '<span class="plg-qchip-n">' + n + '</span>' : '') + '</button>';
      return {
        key: 'src',
        html: '<div data-g="src">' + syncBar + '<div class="plg-quick-bar">' +
          '<div class="plg-quick-filters" role="group" aria-label="快捷筛选应用" data-glide="pill" data-glide-key="plg-qf-apps">' +
            qchip('', '全部', cApps.length + ECOSYSTEM_APPS.length) +
            qchip('custom', '我的应用', cApps.length) +
            (desktopN > 0 ? qchip('desktop', '桌面软件', desktopN) : '') +
            (webN > 0 ? qchip('web', 'Web 应用', webN) : '') +
          '</div>' +
          '<div class="plg-quick-acts">' +
            '<button class="plg-quick-btn" type="button" data-action="ig-app-detect">' + MH.icon('sparkles') + '<span>扫描本机软件</span></button>' +
            syncBtn +
          '</div></div></div>'
      };
    }

    // skills / mcp tabs
    const eng = UI.engine[tab], cur = UI.src[tab], st = UI.state[tab];
    const activeAdvFilters = (eng ? 1 : 0) + (cur ? 1 : 0);
    const groups = D[tab].groups;
    const s = D[tab].summary || {};
    const totalN = s.total == null ? groups.length : s.total;
    const enabledN = s.enabled == null ? groups.filter(g => stateOf(g) === 'enabled').length : s.enabled;
    const conflictN = groups.filter(isActiveConflict).length;
    const missingN = groups.filter(g => g.available === false).length;
    const blockedN = tab === 'mcp' ? groups.filter(g => g.runtimeBlocked).length : 0;
    const customN = groups.filter(isCustomSourceItem).length;

    const qchip = (value, label, n, tone) =>
      '<button class="plg-qchip' + (tone ? ' is-' + tone : '') + '" type="button" data-action="ig-state" data-state="' + value + '" aria-pressed="' + (st === value) + '">' +
      '<span>' + esc(label) + '</span>' + (n != null ? '<span class="plg-qchip-n">' + n + '</span>' : '') + '</button>';

    let drawerHtml = '';
    if (UI.filterOpen || activeAdvFilters > 0) {
      const presentEngines = new Set();
      groups.forEach(g => copies(g).forEach(c => {
        const head = String(c.source || '').toLowerCase().split('-')[0];
        if (ENGINE_ORDER.includes(head)) presentEngines.add(head);
      }));
      const scopedGroups = eng ? groups.filter(g => copies(g).some(c => matchesEngineScope(c.source, eng))) : groups;
      const counts = new Map();
      scopedGroups.forEach(g => {
        const seen = new Set();
        copies(g).forEach(c => {
          if (eng && !matchesEngineScope(c.source, eng)) return;
          if (seen.has(c.source)) return;
          seen.add(c.source);
          const r = counts.get(c.source) || { source: c.source, label: c.sourceLabel, n: 0 };
          r.n++;
          counts.set(c.source, r);
        });
      });
      const scopeBtn = (id, label, n, iconHtml) =>
        '<button class="ig-scope' + (eng === id ? ' is-on' : '') + '" type="button" data-action="ig-engine" data-engine="' + esc(id || '') + '" aria-pressed="' + (eng === id) + '">' +
        (iconHtml || '') + '<span>' + esc(label) + '</span><span class="ig-scope-n">' + n + '</span></button>';
      const engineIds = ENGINE_ORDER.filter(id => presentEngines.has(id));
      const sharedCount = groups.filter(g => copies(g).some(c => matchesEngineScope(c.source, 'shared'))).length;
      const scopeBar = engineIds.length > 0
        ? '<div class="ig-scopes" role="group" aria-label="按智能体原生视角查看"><span class="ig-scopes-lbl">智能体视角</span>' +
          scopeBtn(null, '全部', groups.length, '') +
          engineIds.map(id => {
            const n = groups.filter(g => copies(g).some(c => matchesEngineScope(c.source, id))).length;
            const tile = typeof MH.tile === 'function' ? MH.tile(id, 16) : '';
            return scopeBtn(id, engineDisplayName(id), n, tile);
          }).join('') +
          (sharedCount > 0 ? scopeBtn('shared', '共享与彗心', sharedCount, kit().srcTile ? kit().srcTile('mh', 16) : '') : '') +
          '</div>'
        : '';
      const chip = (id, label, n) =>
        '<button class="ig-src' + (cur === id ? ' is-on' : '') + (!id ? ' is-all' : '') + '" type="button" data-action="' + (id ? 'ig-src' : 'ig-src-clear') + '" data-src="' + esc(id || '') + '" data-k="src-' + esc(id || 'all') + '" aria-pressed="' + (cur === id) + '">' +
        (id ? sourceTileHtml(id, 18) : '') + '<span>' + esc(label) + '</span><span class="ig-src-n">' + n + '</span></button>';
      const extraFilters = [['disabled', '已停用'], ['duplicates', '多处镜像']];
      drawerHtml = '<div class="plg-filter-drawer">' + scopeBar +
        '<div class="ig-srcs" role="group" aria-label="按来源筛选">' +
        chip(null, eng ? engineDisplayName(eng) + ' 全部来源' : '全部来源', scopedGroups.length) +
        Array.from(counts.values()).map(r => chip(r.source, sourceDisplayLabel(r.source, r.label), r.n)).join('') +
        '</div><div class="ig-library-filters" role="group" aria-label="更多状态筛选">' +
        extraFilters.map(([value, label]) => '<button class="btn btn-plain btn-sm" type="button" data-action="ig-state" data-state="' + value + '" aria-pressed="' + (st === value) + '">' + label + '</button>').join('') +
        ((activeAdvFilters || st) ? '<button class="btn btn-ghost btn-sm" type="button" data-action="ig-clear">重置筛选</button>' : '') +
        '</div></div>';
    }

    return {
      key: 'src',
      html: '<div data-g="src">' + syncBar + '<div class="plg-quick-bar">' +
        '<div class="plg-quick-filters" role="group" aria-label="按状态快捷筛选" data-glide="pill" data-glide-key="plg-qf-' + tab + '">' +
          qchip('', '全部', totalN) +
          qchip('enabled', '已启用', enabledN) +
          (conflictN > 0 ? qchip('conflict', '有冲突', conflictN, 'warn') : '') +
          (missingN > 0 ? qchip('missing', '缺失', missingN, 'err') : '') +
          (blockedN > 0 ? qchip('blocked', '待配置', blockedN, 'warn') : '') +
          qchip('custom', '自定义', customN) +
          (UI.appScope ? '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-clear" aria-label="清除应用筛选">' + esc(UI.appScope.name) + MH.icon('x', 'ic-xs') + '</button>' : '') +
        '</div>' +
        '<div class="plg-quick-acts">' +
          (missingN > 0 ? '<button class="plg-quick-btn is-danger" type="button" data-action="ig-prune-missing" data-kind="' + tab + '">' + MH.icon('trash') + '<span>清理失效项（' + missingN + '）</span></button>' : '') +
          '<button class="plg-filter-toggle' + (UI.filterOpen || activeAdvFilters > 0 ? ' is-active' : '') + '" type="button" data-action="ig-filter-toggle" aria-expanded="' + (UI.filterOpen || activeAdvFilters > 0) + '">' +
          MH.icon('filter') + '<span>来源筛选' + (activeAdvFilters ? ' · ' + activeAdvFilters : '') + '</span></button>' +
          syncBtn +
        '</div></div>' + drawerHtml + '</div>'
    };
  }

  function copyRow(s) {
    const k = kit(), path = s.path || s.file || '';
    const srcTile = sourceTileHtml(s.source, 24);
    const srcName = sourceDisplayLabel(s.source, s.sourceLabel);
    const tilde = k.tilde ? k.tilde(path) : path;
    const copyBtn = path && k.copyBtn ? k.copyBtn(path, '复制路径') : '';
    const legacyTag = isLegacyMhSource(s.source, path) && !String(srcName).includes('旧 .mh')
      ? ' <span class="plg-row-pill is-subtle">旧 .mh 兼容</span>'
      : '';
    return '<div class="ig-copy">' + srcTile + '<span class="ig-copy-main"><span class="ig-copy-name">' + esc(srcName) + legacyTag + '</span><span class="ig-copy-path">' + esc(tilde || '未提供路径') + '</span></span><span class="ig-copy-acts">' + copyBtn + '</span></div>';
  }

  /* ---------- 行渲染：MCP 与 技能（精简徽标降噪 + 一键配置/解冲突/清失效） ---------- */
  function libraryItem(g, i) {
    const tab = (UI.tab === 'mcp' || UI.tab === 'skills') ? UI.tab : (g.transport ? 'mcp' : 'skills');
    const key = tab + ':' + g.id;
    const open = !!UI.open[key];
    const state = stateOf(g);
    const cs = copies(g);
    const bid = 'ig-b-' + tab + '-' + i;
    const sourceNames = Array.from(new Set(cs.map(s => sourceDisplayLabel(s.source, s.sourceLabel))));
    const title = tab === 'mcp' ? friendlyMcpName(g) : (g.displayName || g.name);
    const details = g.description
      ? cleanDesc(g.description)
      : tab === 'mcp'
        ? ((g.transport || 'MCP').toUpperCase() + (sourceNames.length ? ' · ' + sourceNames.join('、') : ''))
        : (sourceNames.length ? '来源：' + sourceNames.join('、') : '没有说明');
    const isOn = g.enabled !== false && g.available !== false && !g.runtimeBlocked;
    const isBusy = pending.has(key);
    const switchDisabled = isBusy || !usable(g);
    // 折叠行保持干净：相同内容的镜像副本收敛到来源标签计数，不再满屏挂冲突/副本胶囊
    const pills = [
      state === 'blocked' ? '<span class="plg-row-pill is-wait">待配置</span>' : '',
      state === 'missing' ? '<span class="plg-row-pill is-err">来源已缺失</span>' : '',
      isActiveConflict(g) ? '<span class="plg-row-pill is-wait">同名不同内容</span>' : '',
      tab === 'mcp' && g.transport ? '<span class="plg-row-pill is-mono">' + esc(g.transport) + '</span>' : '',
      tab === 'mcp' && g.sourceDisabled ? '<span class="plg-row-pill is-subtle">原生已停用</span>' : '',
      isCustomSourceItem(g) && !g.builtin ? '<span class="plg-row-pill is-custom">自定义</span>' : ''
    ].filter(Boolean).join('');
    const srcSummary = sourceNames[0]
      ? sourceNames[0] + (cs.length > 1 ? ' · ' + cs.length + ' 处' : '')
      : '';
    const tag = srcSummary ? '<span class="plg-row-tag">' + esc(srcSummary) + '</span>' : '';
    const canEditMcp = tab === 'mcp' && editableMcp(g);
    const canQuickConfig = tab === 'mcp' && !g.builtin && !canEditMcp && (state === 'blocked' || g.configurable);
    const detectedEnv = Array.isArray(g.detectedEnvKeys) ? g.detectedEnvKeys : [];
    const detectedHeaders = Array.isArray(g.detectedHeaderKeys) ? g.detectedHeaderKeys : [];
    const detectedKeys = []
      .concat(detectedEnv.map(x => 'ENV: ' + x))
      .concat(detectedHeaders.map(x => 'Header: ' + x));

    return '<div class="plg-row ig-item' + (open ? ' is-open' : '') + '" data-item-key="' + esc(key) + '">' +
      '<div class="plg-row-main">' +
        '<button class="plg-row-trigger" type="button" data-action="ig-toggle" data-key="' + esc(key) + '" data-k="it-' + esc(key) + '" aria-expanded="' + open + '"' + (open ? ' aria-controls="' + bid + '"' : '') + '>' +
          brandIconHtml(g.name, tab === 'mcp' ? 'mcp' : 'skill') +
          '<span class="plg-row-copy">' +
            '<span class="plg-row-title-line"><span class="plg-row-title">' + esc(title) + '</span>' + tag + pills + '</span>' +
            '<span class="plg-row-desc">' + esc(details) + '</span>' +
          '</span>' +
        '</button>' +
        '<div class="plg-row-ctrl">' +
          (state === 'blocked' && tab === 'mcp' && !g.builtin
            ? (canEditMcp
                ? '<button class="plg-row-act-btn is-warn" type="button" data-action="ig-mcp-edit" data-id="' + esc(g.id) + '" data-name="' + esc(g.name) + '">重新配置</button>'
                : '<button class="plg-row-act-btn is-warn" type="button" data-action="ig-mcp-quick-config" data-id="' + esc(g.id) + '">快速配置</button>')
            : '') +
          '<button class="switch plg-switch' + (isBusy ? ' is-busy' : '') + '" type="button" role="switch" aria-checked="' + isOn + '" aria-label="' + esc((isOn ? '停用 ' : '启用 ') + title) + '" data-action="ig-enabled" data-kind="' + tab + '" data-id="' + esc(g.id) + '"' + (switchDisabled ? ' disabled' : '') + '></button>' +
          '<button class="plg-chev-btn" type="button" data-action="ig-toggle" data-key="' + esc(key) + '" aria-label="展开详情" aria-expanded="' + open + '">' + MH.icon('chevron-right') + '</button>' +
        '</div>' +
      '</div>' +
      (open ? '<div class="plg-detail ig-item-body" id="' + bid + '">' +
        '<div class="plg-detail-meta"><span>选择标识：<code>' + esc(tab === 'mcp' && g.builtin && g.name === 'mh_browser' ? 'huixin_browser' : g.name) + '</code></span><span>状态：' + esc(states[state]) + '</span>' +
        (tab === 'mcp' && g.url ? '<span>地址：<code>' + esc(g.url) + '</code></span>' : '') +
        (tab === 'mcp' && g.command ? '<span>命令：<code>' + esc(g.command + (Array.isArray(g.args) && g.args.length ? ' ' + g.args.join(' ') : '')) + '</code></span>' : '') +
        '</div>' +
        (isActiveConflict(g) ? '<p class="plg-detail-note">同名内容存在差异，分别登记；可点击下方「仅保留此来源」快速解决冲突，或按来源分别启停。</p>' : '') +
        (g.reason ? '<p class="plg-detail-note">' + esc(g.reason) + '</p>' : '') +
        (g.runtimeBlocked ? '<p class="plg-detail-note">认证或高级配置尚未接通，此项暂不能传入任务。' +
          (canEditMcp ? '请点击下方「编辑配置」核对版本并补全环境变量引用后保存。' : '请点击下方「一键配置」核对启动参数与环境变量引用后保存。') + '</p>' : '') +
        (detectedKeys.length ? '<p class="plg-detail-note">待核对的引用名（仅展示键名，需确认配置后才可用）：</p><div class="plg-detail-caps">' + detectedKeys.map(kName => '<span class="plg-cap-chip">' + MH.icon('key', 'ic-xs') + esc(kName) + '</span>').join('') + '</div>' : '') +
        '<div class="ig-copies-label">来源副本 · ' + cs.length + ' 个位置' + (cs.length > 1 ? '（相同内容 · ' + cs.length + ' 份）' : '') + '</div>' +
        '<div class="ig-copies">' + cs.map(copyRow).join('') + '</div>' +
        '<div class="plg-detail-foot"><span>' + (g.available === false ? '来源文件当前缺失，可恢复目录后同步或移除失效登记' : '只改变彗心的可选状态，不修改各 Agent 原文件') + '</span>' +
        '<div class="plg-detail-acts">' +
          (isActiveConflict(g) && g.available !== false ? '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-resolve-conflict" data-kind="' + tab + '" data-id="' + esc(g.id) + '">仅保留此来源（解决冲突）</button>' : '') +
          (g.available === false ? '<button class="btn btn-plain btn-sm" type="button" data-action="ig-prune-one" data-kind="' + tab + '" data-id="' + esc(g.id) + '">移除失效登记</button>' : '') +
          (canQuickConfig ? '<button class="btn btn-primary btn-sm" type="button" data-action="ig-mcp-quick-config" data-id="' + esc(g.id) + '">一键配置</button>' : '') +
          (canEditMcp ? '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-mcp-edit" data-id="' + esc(g.id) + '" data-name="' + esc(g.name) + '">编辑配置</button>' : '') +
          (canEditMcp ? managedActions(g) : '') +
          (usable(g) || g.enabled !== false ? '<button class="btn btn-plain btn-sm" type="button" data-action="ig-enabled" data-kind="' + tab + '" data-id="' + esc(g.id) + '"' + (isBusy ? ' disabled' : '') + '>' + (g.enabled === false ? '启用' : '停用') + '</button>' : '') +
        '</div></div></div>' : '') +
    '</div>';
  }

  /* ---------- 行渲染：已安装与自定义插件（插件页签） ---------- */
  function renderCustomPluginRow(p, i) {
    const cp = p.customPlugin;
    const key = 'plg:' + p.id;
    const open = !!UI.open[key];
    const bid = 'plg-b-' + i;
    const isBusy = pending.has('cplug:' + cp.id);
    const cmds = Array.isArray(cp.commands) ? cp.commands : [];
    const tags = Array.isArray(cp.tags) ? cp.tags : [];
    const mcps = Array.isArray(cp.mcpServerNames) ? cp.mcpServerNames : [];
    const k = kit();
    return '<div class="plg-row' + (open ? ' is-open' : '') + '" data-item-key="' + esc(key) + '" data-custom-plugin-id="' + esc(cp.id) + '">' +
      '<div class="plg-row-main">' +
        '<button class="plg-row-trigger" type="button" data-action="ig-toggle" data-key="' + esc(key) + '" aria-expanded="' + open + '"' + (open ? ' aria-controls="' + bid + '"' : '') + '>' +
          brandIconHtml(p.iconKey, 'custom-plugin', '', cp.icon) +
          '<span class="plg-row-copy">' +
            '<span class="plg-row-title-line"><span class="plg-row-title">' + esc(p.name) + '</span>' +
            '<span class="plg-row-pill is-custom">自定义</span>' +
            (p.available ? (p.enabled ? '<span class="plg-row-pill is-plugged">已插拔</span>' : '<span class="plg-row-pill is-unplugged">已拔出</span>') : '<span class="plg-row-pill is-err">来源缺失</span>') +
            (cp.category && cp.category !== 'custom' && p.tag && p.tag !== '自定义' ? '<span class="plg-row-tag">' + esc(p.tag) + '</span>' : '') +
            '</span>' +
            '<span class="plg-row-desc">' + esc(p.desc) + '</span>' +
          '</span>' +
        '</button>' +
        '<div class="plg-row-ctrl">' +
          '<button class="switch plg-switch' + (isBusy ? ' is-busy' : '') + '" type="button" role="switch" aria-checked="' + p.enabled + '" aria-label="' + esc((p.enabled ? '停用 ' : '启用 ') + p.name) + '" data-action="ig-custom-plugin-toggle" data-id="' + esc(cp.id) + '"' + (isBusy || !p.available ? ' disabled' : '') + '></button>' +
          '<button class="plg-chev-btn" type="button" data-action="ig-toggle" data-key="' + esc(key) + '" aria-label="查看插件详情" aria-expanded="' + open + '">' + MH.icon('chevron-right') + '</button>' +
        '</div>' +
      '</div>' +
      (open ? '<div class="plg-detail" id="' + bid + '">' +
        '<div class="plg-detail-meta"><span>标识：<code>' + esc(cp.name) + '</code></span><span>分类：' + esc(pluginCatLabel(cp.category)) + '</span>' +
        (cp.version ? '<span>版本：<code>' + esc(cp.version) + '</code></span>' : '') +
        (cp.author ? '<span>作者：' + esc(cp.author) + '</span>' : '') +
        '<span>状态：' + (p.available ? (p.enabled ? '已插入 · 对话与任务可选' : '已拔出 · 暂不参与任务') : '本地目录不可访问') + '</span></div>' +
        (cp.instructions ? '<pre class="plg-detail-pre">' + esc(cp.instructions) + '</pre>' : '') +
        (cmds.length ? '<div class="plg-detail-caps">' + cmds.map(c => '<span class="plg-cap-chip">' + MH.icon('slash', 'ic-xs') + esc(c.name) + (c.description ? ' · ' + esc(c.description) : '') + '</span>').join('') + '</div>' : '') +
        (mcps.length ? '<div class="plg-detail-caps">' + mcps.map(m => '<span class="plg-cap-chip">' + MH.icon('plug', 'ic-xs') + esc(m) + '</span>').join('') + '</div>' : '') +
        (tags.length ? '<div class="plg-detail-caps">' + tags.map(t => '<span class="plg-cap-chip">#' + esc(t) + '</span>').join('') + '</div>' : '') +
        (cp.localDir ? '<p class="plg-detail-note">本地目录：<code>' + esc(cp.localDir) + '</code> ' + (k.copyBtn ? k.copyBtn(cp.localDir, '复制目录') : '') + '</p>' : '') +
        (cp.reason && !p.available ? '<p class="plg-detail-note" style="color:var(--err-text)">' + esc(cp.reason) + '</p>' : '') +
        '<div class="plg-detail-foot"><span>支持热插拔启停，实时同步到任务能力清单</span><div class="plg-detail-acts">' +
          '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-custom-plugin-edit" data-id="' + esc(cp.id) + '">' + MH.icon('pencil') + '编辑</button>' +
          '<button class="btn btn-plain btn-sm" type="button" data-action="ig-custom-plugin-export" data-id="' + esc(cp.id) + '">' + MH.icon('export') + '导出 JSON</button>' +
          '<button class="btn btn-danger btn-sm" type="button" data-action="ig-custom-plugin-delete" data-id="' + esc(cp.id) + '">' + MH.icon('trash') + '卸载</button>' +
        '</div></div></div>' : '') +
    '</div>';
  }

  function pluginRow(p, i) {
    if (p.kind === 'custom-plugin' && p.customPlugin) return renderCustomPluginRow(p, i);
    const key = 'plg:' + p.id;
    const open = !!UI.open[key];
    const bid = 'plg-b-' + i;
    const isBusy = anyPending(p.mcp, p.skills);
    const disabled = p.conflict || isBusy || (!p.enabled && (!p.available || p.blocked));
    const canEdit = editableMcp(p.mcp);
    const conflictCandidates = open && p.conflict ? conflictCandidatesForPlugin(p) : [];

    let inlineAction = '';
    if (p.conflict) {
      inlineAction = '<button class="plg-row-act-btn is-warn" type="button" data-action="ig-plugin-pick-source" data-plugin-id="' + esc(p.id) + '">选择来源</button>';
    } else if (!p.available) {
      inlineAction = '<button class="plg-row-act-btn is-warn" type="button" data-action="ig-plugin-repair" data-plugin-id="' + esc(p.id) + '">修复/移除</button>';
    } else if (p.blocked && p.mcp && !p.mcp.builtin) {
      inlineAction = canEdit
        ? '<button class="plg-row-act-btn is-warn" type="button" data-action="ig-mcp-edit" data-id="' + esc(p.mcp.id) + '" data-name="' + esc(p.mcp.name) + '">重新配置</button>'
        : '<button class="plg-row-act-btn is-warn" type="button" data-action="ig-mcp-quick-config" data-id="' + esc(p.mcp.id) + '">快速配置</button>';
    }

    const conflictBlock = conflictCandidates.length
      ? '<div class="plg-conflict-list">' + conflictCandidates.map(({ kind, group }) => {
          const cs = copies(group);
          const srcLabel = cs.map(s => s.sourceLabel || s.source).filter(Boolean).join('、') || group.name;
          const firstPath = (cs[0] && (cs[0].path || cs[0].file)) || '';
          const avail = group.available !== false;
          const on = avail && !group.runtimeBlocked && group.enabled !== false;
          return '<div class="plg-conflict-opt' + (on ? ' is-enabled' : '') + '">' +
            '<div class="plg-conflict-opt-main">' +
              '<div class="plg-conflict-opt-title"><span>' + esc(srcLabel) + '</span>' +
              (avail ? (on ? '<span class="plg-row-pill is-ok">当前启用</span>' : '<span class="plg-row-pill">未启用</span>') : '<span class="plg-row-pill is-err">来源缺失</span>') +
              '</div>' +
              (firstPath ? '<span class="plg-conflict-opt-path">' + esc(firstPath) + '</span>' : '') +
            '</div>' +
            '<div class="plg-detail-acts">' +
              (avail && !group.runtimeBlocked
                ? '<button class="btn btn-primary btn-sm" type="button" data-action="ig-resolve-conflict" data-kind="' + kind + '" data-id="' + esc(group.id) + '">选定此来源</button>'
                : '<button class="btn btn-plain btn-sm" type="button" data-action="ig-prune-one" data-kind="' + kind + '" data-id="' + esc(group.id) + '">移除失效</button>') +
            '</div></div>';
        }).join('') + '</div>'
      : '';

    return '<div class="plg-row' + (open ? ' is-open' : '') + '" data-item-key="' + esc(key) + '">' +
      '<div class="plg-row-main">' +
        '<button class="plg-row-trigger" type="button" data-action="ig-toggle" data-key="' + esc(key) + '" aria-expanded="' + open + '"' + (open ? ' aria-controls="' + bid + '"' : '') + '>' +
          brandIconHtml(p.iconKey, p.kind === 'mcp' ? 'mcp' : 'plugin') +
          '<span class="plg-row-copy">' +
            '<span class="plg-row-title-line"><span class="plg-row-title">' + esc(p.name) + '</span>' +
            '<span class="plg-row-tag">' + esc(p.tag) + '</span>' +
            (p.conflict ? '<span class="plg-row-pill is-wait">请按来源选择</span>' : '') +
            (p.blocked ? '<span class="plg-row-pill is-wait">待配置</span>' : '') +
            (!p.available ? '<span class="plg-row-pill is-err">来源缺失</span>' : '') +
            '</span>' +
            '<span class="plg-row-desc">' + esc(p.desc) + '</span>' +
          '</span>' +
        '</button>' +
        '<div class="plg-row-ctrl">' +
          inlineAction +
          '<button class="switch plg-switch' + (isBusy ? ' is-busy' : '') + '" type="button" role="switch" aria-checked="' + p.enabled + '" aria-label="' + esc((p.enabled ? '停用 ' : '启用 ') + p.name) + '" data-action="ig-plugin-toggle" data-plugin-id="' + esc(p.id) + '"' + (disabled ? ' disabled' : '') + '></button>' +
          '<button class="plg-chev-btn" type="button" data-action="ig-toggle" data-key="' + esc(key) + '" aria-label="查看插件详情" aria-expanded="' + open + '">' + MH.icon('chevron-right') + '</button>' +
        '</div>' +
      '</div>' +
      (open ? '<div class="plg-detail" id="' + bid + '">' +
        '<div class="plg-detail-meta"><span>来源：' + esc(p.subtitle) + '</span><span>状态：' + (p.conflict ? '检测到多个同名来源，请在下方选定优先来源' : !p.available ? '来源缺失，可修复目录或移除失效登记' : p.blocked ? '待配置' : p.enabled ? '已启用 · 对话中可选' : '已停用') + '</span></div>' +
        conflictBlock +
        (p.skills.length && !conflictBlock ? '<div class="plg-detail-caps">' + p.skills.map(s => '<span class="plg-cap-chip">' + MH.icon('sparkles', 'ic-xs') + esc(s.displayName || s.name) + '</span>').join('') + '</div>' : '') +
        (p.mcp && p.mcp.url ? '<p class="plg-detail-note">远程端点：<code>' + esc(p.mcp.url) + '</code></p>' : '') +
        (p.mcp && p.mcp.command ? '<p class="plg-detail-note">启动命令：<code>' + esc(p.mcp.command + ' ' + (p.mcp.args || []).join(' ')) + '</code></p>' : '') +
        '<div class="plg-detail-foot"><span>启用后，在对话输入框输入 <code>/</code> 即可按需调用</span><div class="plg-detail-acts">' +
          (!p.available ? '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-plugin-repair" data-plugin-id="' + esc(p.id) + '">修复路径</button>' +
            '<button class="btn btn-plain btn-sm" type="button" data-action="ig-prune-plugin-missing" data-plugin-id="' + esc(p.id) + '">移除失效登记</button>' : '') +
          (p.blocked && p.mcp && !p.mcp.builtin && !canEdit ? '<button class="btn btn-primary btn-sm" type="button" data-action="ig-mcp-quick-config" data-id="' + esc(p.mcp.id) + '">一键配置</button>' : '') +
          (canEdit ? '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-mcp-edit" data-id="' + esc(p.mcp.id) + '" data-name="' + esc(p.mcp.name) + '">编辑配置</button>' : '') +
          (canEdit ? managedActions(p.mcp) : '') +
          (!p.conflict ? '<button class="btn btn-plain btn-sm" type="button" data-action="ig-plugin-toggle" data-plugin-id="' + esc(p.id) + '"' + (disabled ? ' disabled' : '') + '>' + (p.enabled ? '停用插件' : '启用插件') + '</button>' : '') +
        '</div></div></div>' : '') +
    '</div>';
  }

  /* ---------- 行渲染：自定义应用软件 + 生态应用（应用页签） ---------- */
  function customAppRow(app, i) {
    const key = 'capp:' + app.id;
    const open = !!UI.open[key];
    const bid = 'capp-b-' + i;
    const isDesktop = app.appType === 'desktop';
    const avail = app.available !== false;
    const isOn = app.enabled !== false && avail;
    const isBusy = pending.has('capp:' + app.id);
    const launching = pending.has('launch:' + app.id);
    const canLaunch = isOn && !launching;
    const launchTip = !avail ? '路径不可用，请先编辑修复' : app.enabled === false ? '启用后可启动' : '';
    const launchTipAttr = launchTip ? ' data-tip="' + esc(launchTip) + '" title="' + esc(launchTip) + '"' : '';
    const targetText = isDesktop
      ? [app.command].concat(Array.isArray(app.args) ? app.args : []).filter(Boolean).join(' ')
      : (app.url || '');
    const k = kit();
    return '<div class="plg-row' + (open ? ' is-open' : '') + '" data-item-key="' + esc(key) + '" data-custom-app-id="' + esc(app.id) + '">' +
      '<div class="plg-row-main">' +
        '<button class="plg-row-trigger" type="button" data-action="ig-toggle" data-key="' + esc(key) + '" aria-expanded="' + open + '"' + (open ? ' aria-controls="' + bid + '"' : '') + '>' +
          brandIconHtml(app.id, isDesktop ? 'app-desktop' : 'app-web', '', app.icon) +
          '<span class="plg-row-copy">' +
            '<span class="plg-row-title-line"><span class="plg-row-title">' + esc(app.name) + '</span>' +
            '<span class="plg-row-pill is-custom">自定义</span>' +
            '<span class="plg-row-pill">' + (isDesktop ? '桌面软件' : 'Web 应用') + '</span>' +
            (!avail ? '<span class="plg-row-pill is-err">路径不可用</span>' : isOn ? '<span class="plg-row-pill is-plugged">已插拔</span>' : '<span class="plg-row-pill is-unplugged">已停用</span>') +
            (app.category && app.category !== 'custom' && appCatLabel(app.category) !== '自定义' ? '<span class="plg-row-tag">' + esc(appCatLabel(app.category)) + '</span>' : '') +
            '</span>' +
            '<span class="plg-row-desc">' + esc(cleanDesc(app.description) || targetText || (isDesktop ? '本地桌面应用软件' : '网页 / 本地服务应用')) + '</span>' +
          '</span>' +
        '</button>' +
        '<div class="plg-row-ctrl">' +
          '<button class="plg-row-act-btn is-accent" type="button" data-action="ig-custom-app-launch" data-id="' + esc(app.id) + '"' + launchTipAttr + (!canLaunch ? ' disabled' : '') + '>' +
            (launching ? '<span class="spinner spinner-sm"></span>' : MH.icon(isDesktop ? 'play' : 'external')) +
            '<span>' + (isDesktop ? '启动' : '打开') + '</span></button>' +
          '<button class="switch plg-switch' + (isBusy ? ' is-busy' : '') + '" type="button" role="switch" aria-checked="' + isOn + '" aria-label="' + esc((isOn ? '停用 ' : '启用 ') + app.name) + '" data-action="ig-custom-app-toggle" data-id="' + esc(app.id) + '"' + (isBusy || !avail ? ' disabled' : '') + '></button>' +
          '<button class="plg-chev-btn" type="button" data-action="ig-toggle" data-key="' + esc(key) + '" aria-label="查看应用详情" aria-expanded="' + open + '">' + MH.icon('chevron-right') + '</button>' +
        '</div>' +
      '</div>' +
      (open ? '<div class="plg-detail" id="' + bid + '">' +
        '<div class="plg-detail-meta"><span>类型：' + (isDesktop ? '本地桌面软件' : 'Web 应用 / 本地服务') + '</span>' +
        '<span>分类：' + esc(appCatLabel(app.category)) + '</span>' +
        (app.launchMode ? '<span>打开方式：' + esc({ external: '外部启动', embedded: '内嵌偏好', background: '后台运行' }[app.launchMode] || app.launchMode) + '</span>' : '') +
        (app.mcpServerName ? '<span>关联 MCP：<code>' + esc(app.mcpServerName) + '</code></span>' : '') +
        '</div>' +
        (targetText ? '<p class="plg-detail-note">' + (isDesktop ? '启动命令：' : '访问地址：') + '<code>' + esc(targetText) + '</code> ' + (k.copyBtn ? k.copyBtn(targetText, '复制') : '') + '</p>' : '') +
        (isDesktop && app.cwd ? '<p class="plg-detail-note">工作目录：<code>' + esc(app.cwd) + '</code></p>' : '') +
        (app.aiHint ? '<p class="plg-detail-note">AI 使用提示：' + esc(app.aiHint) + '</p>' : '') +
        (!avail && app.reason ? '<p class="plg-detail-note" style="color:var(--err-text)">' + esc(app.reason) + '</p>' : '') +
        ((app.capabilities && app.capabilities.length) || (app.tags && app.tags.length)
          ? '<div class="plg-detail-caps">' +
              (app.capabilities || []).map(c => '<span class="plg-cap-chip">' + esc(c) + '</span>').join('') +
              (app.tags || []).map(t => '<span class="plg-cap-chip">#' + esc(t) + '</span>').join('') +
            '</div>'
          : '') +
        '<div class="plg-detail-foot"><span>' + (app.enabled === false ? '应用已停用 · 启用后可一键启动并进入 AI 能力目录' : '启用后 AI 能力目录将感知此应用，也可随时一键启动') + '</span><div class="plg-detail-acts">' +
          '<button class="btn btn-primary btn-sm" type="button" data-action="ig-custom-app-launch" data-id="' + esc(app.id) + '"' + launchTipAttr + (!canLaunch ? ' disabled' : '') + '>' + MH.icon(isDesktop ? 'play' : 'external') + (isDesktop ? '测试启动' : '打开应用') + '</button>' +
          '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-custom-app-edit" data-id="' + esc(app.id) + '">' + MH.icon('pencil') + '编辑</button>' +
          '<button class="btn btn-plain btn-sm" type="button" data-action="ig-custom-app-export" data-id="' + esc(app.id) + '">' + MH.icon('export') + '导出 JSON</button>' +
          '<button class="btn btn-danger btn-sm" type="button" data-action="ig-custom-app-delete" data-id="' + esc(app.id) + '">' + MH.icon('trash') + '卸载</button>' +
        '</div></div></div>' : '') +
    '</div>';
  }

  function appPill(st) {
    const cls = st.status === 'enabled' ? 'is-ok' : st.status === 'missing' ? 'is-err' : ['blocked', 'conflict'].includes(st.status) ? 'is-wait' : '';
    const label = { conflict: '请按来源选择', blocked: '待配置', missing: '来源缺失', disabled: '已停用' }[st.status] || st.badge;
    return '<span class="plg-row-pill ' + cls + '">' + esc(label) + '</span>';
  }
  function appSource(app, st) {
    if (!st.installed) return app.publisher;
    if (st.via === 'skill') return '本机技能';
    if (st.matchedMcp?.builtin) return '彗心内置';
    return st.matchedMcp?.name || '多个 MCP 配置';
  }
  function appActions(app, st, catalog) {
    const busy = anyPending(st.matchedMcp, st.matchedSkills) || D.status !== 'ready';
    const btn = (action, label, style) => '<button class="btn btn-' + style + ' btn-sm" type="button" data-action="' + action + '" data-app-id="' + esc(app.id) + '"' + (busy ? ' disabled' : '') + '>' + label + '</button>';
    if (catalog && st.status === 'disabled') return btn('ig-app-toggle', '启用', 'primary');
    if (st.status === 'conflict' || st.status === 'missing' || (st.matchedMcp && !editableMcp(st.matchedMcp))) {
      return btn('ig-app-sources', st.via === 'mcp' ? '查看 MCP' : '查看技能', 'secondary');
    }
    if (st.matchedMcp) return btn('ig-app-install', '编辑配置', 'secondary');
    if (app.id === 'mh_browser') return btn('ig-rescan', '重新同步', 'secondary');
    if (st.installed && (catalog || !app.mcpPreset)) return btn('ig-app-sources', '查看技能', 'secondary');
    return app.mcpPreset ? btn('ig-app-install', '配置 MCP', 'primary') : btn('ig-resources', '新建本地技能', 'secondary');
  }
  function appRow(app, i) {
    if (app && app._customApp) return customAppRow(app, i);
    const key = 'app:' + app.id;
    const open = !!UI.open[key];
    const bid = 'app-b-' + i;
    const st = resolveAppState(app);
    const disabled = !['enabled', 'disabled'].includes(st.status) || anyPending(st.matchedMcp, st.matchedSkills);
    const liveSkillCount = st.matchedSkills.filter(g => g.available !== false).length;
    const hint = st.status === 'conflict' ? '匹配到多个配置，请按来源分别管理'
      : st.matchedMcp ? '当前配置 · ' + (st.matchedMcp.builtin ? '彗心内置' : st.matchedMcp.name) + '（启用状态仅代表本机偏好）'
      : st.installed ? '已发现 ' + (liveSkillCount || st.matchedSkills.length) + ' 项本机技能' : app.mcpPreset ? '保存前请核对地址、命令和凭据引用' : '请先添加本机技能';
    return '<div class="plg-row' + (open ? ' is-open' : '') + '" data-item-key="' + esc(key) + '">' +
      '<div class="plg-row-main">' +
        '<button class="plg-row-trigger" type="button" data-action="ig-toggle" data-key="' + esc(key) + '" aria-expanded="' + open + '"' + (open ? ' aria-controls="' + bid + '"' : '') + '>' +
          brandIconHtml(app.id, 'plugin') +
          '<span class="plg-row-copy">' +
            '<span class="plg-row-title-line"><span class="plg-row-title">' + esc(app.name) + '</span>' +
            '<span class="plg-row-tag">' + esc(appSource(app, st)) + '</span>' +
            appPill(st) + '</span>' +
            '<span class="plg-row-desc">' + esc(app.desc) + '</span>' +
          '</span>' +
        '</button>' +
        '<div class="plg-row-ctrl">' +
          (st.installed ? '<button class="switch plg-switch" type="button" role="switch" aria-checked="' + st.enabled + '" aria-label="' + esc((st.enabled ? '停用 ' : '启用 ') + app.name) + '" data-action="ig-app-toggle" data-app-id="' + esc(app.id) + '"' + (disabled ? ' disabled' : '') + '></button>' : appActions(app, st)) +
          '<button class="plg-chev-btn" type="button" data-action="ig-toggle" data-key="' + esc(key) + '" aria-label="查看应用详情" aria-expanded="' + open + '">' + MH.icon('chevron-right') + '</button>' +
        '</div>' +
      '</div>' +
      (open ? '<div class="plg-detail" id="' + bid + '">' +
        '<div class="plg-detail-caps">' + (app.capabilities || []).map(c => '<span class="plg-cap-chip">' + esc(c) + '</span>').join('') + '</div>' +
        '<p class="plg-detail-note">' + esc(st.matchedMcp && !st.matchedMcp.builtin ? st.matchedMcp.url || st.matchedMcp.command || '请核对来源和可用工具' : app.setupHint) + '</p>' +
        '<div class="plg-detail-foot"><span>' + esc(hint) + '</span>' +
        '<div class="plg-detail-acts">' + (st.installed ? appActions(app, st) : '') +
        '</div></div></div>' : '') +
    '</div>';
  }

  /* ---------- 插件市场卡片视图（浏览目录） ---------- */
  function catalogView() {
    const q = UI.q.trim().toLowerCase();
    const list = ECOSYSTEM_APPS.filter(a =>
      (UI.cat === 'all' || a.category === UI.cat) &&
      [a.name, a.id, a.publisher, a.desc].concat(a.capabilities || []).some(v => matches(v, q))
    );
    const banner = '<div class="plg-market-banner">' +
      '<div class="plg-market-banner-text"><b>开放式插件与应用中心</b>' +
      '<span>自由新增自定义插件、导入本地插件包，或接入本机桌面软件、Web 应用与任意 MCP 服务。</span></div>' +
      '<div class="plg-detail-acts">' +
      '<button class="btn btn-primary btn-sm" type="button" data-action="ig-plugin-new">新增自定义插件</button>' +
      '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-app-new">新增应用软件</button>' +
      '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-mcp-json">粘贴 JSON 导入</button>' +
      '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-mcp-new">自定义 MCP</button></div></div>';

    if (!list.length) {
      return { key: 'list', html: '<div data-g="list">' + banner + (kit().empty ? kit().empty('search', '目录中没有匹配的应用', '试试更换分类或清除搜索词，或点击上方直接新增自定义插件与应用。', '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-clear">重置搜索</button>', { compact: true }) : '') + '</div>' };
    }
    const cards = list.map(app => {
      const st = resolveAppState(app);
      const actBtn = appActions(app, st, true);
      return '<article class="plg-card">' +
        '<div class="plg-card-top">' + brandIconHtml(app.id, 'plugin') +
          '<div class="plg-card-info"><div class="plg-card-name-row"><span class="plg-card-name">' + esc(app.name) + '</span>' + appPill(st) + '</div>' +
          '<span class="plg-card-pub">' + esc(appSource(app, st)) + '</span></div></div>' +
        '<p class="plg-card-desc">' + esc(app.desc) + '</p>' +
        '<div class="plg-detail-caps">' + (app.capabilities || []).slice(0, 3).map(c => '<span class="plg-cap-chip">' + esc(c) + '</span>').join('') + '</div>' +
        '<div class="plg-card-foot"><div class="plg-card-meta">' +
          '<span class="plg-row-pill is-mono">' + esc(st.matchedMcp?.transport || (st.installed ? (st.via === 'mcp' ? 'MCP' : '技能') : app.mcpPreset?.transport || '技能')) + '</span>' +
        '</div>' + actBtn + '</div></article>';
    }).join('');
    return { key: 'list', html: '<div data-g="list">' + banner + '<div class="plg-grid">' + cards + '</div></div>' };
  }

  /* ---------- 精选开源市场视图（发现市场 tab: 'market'） ---------- */
  function safeHttpsUrl(raw) {
    const s = String(raw || '').trim();
    if (!/^https:\/\//i.test(s)) return '';
    try {
      const u = new URL(s);
      return u.protocol === 'https:' ? u.href : '';
    } catch (_) {
      return '';
    }
  }

  function marketIconHtml(item) {
    const id = String((item && item.id) || '').toLowerCase();
    const kind = String((item && item.kind) || 'skill');
    const brandKeys = ['github', 'cloudflare', 'figma', 'playwright', 'notion', 'linear', 'slack', 'supabase', 'sentry', 'remotion'];
    for (let i = 0; i < brandKeys.length; i++) {
      const bk = brandKeys[i];
      if (id === bk || id.startsWith(bk + '-') || id.startsWith(bk + '_')) {
        const hit = BRAND_ICONS[bk];
        if (hit) {
          return '<span class="plg-mkt-ic is-brand" style="--plg-ic-bg:' + hit.bg + ';--plg-ic-fg:' + hit.fg + '" aria-hidden="true">' + hit.svg + '</span>';
        }
      }
    }
    let ic = 'layers';
    let tone = 'is-kind-skill';
    if (kind === 'mcp') {
      tone = 'is-kind-mcp';
      if (/file|fs|dir/.test(id)) ic = 'folder';
      else if (/fetch|web|http/.test(id)) ic = 'globe';
      else if (/context|doc|lib/.test(id)) ic = 'library';
      else if (/think|reason|seq/.test(id)) ic = 'bulb';
      else if (/sql|db|postgres|sqlite/.test(id)) ic = 'database';
      else ic = 'plug';
    } else if (kind === 'web-ext') {
      tone = 'is-kind-web';
      if (/draw|board|canvas|excali/.test(id)) ic = 'pencil';
      else if (/mdn|doc|devdoc/.test(id)) ic = 'file-code';
      else if (/json|regex|tool/.test(id)) ic = 'code';
      else ic = 'panel-right';
    } else {
      tone = 'is-kind-skill';
      if (/review|diff|pr/.test(id)) ic = 'git-diff';
      else if (/git|release|branch/.test(id)) ic = 'branch';
      else if (/sql|query|db/.test(id)) ic = 'database';
      else if (/api|contract|arch/.test(id)) ic = 'layers';
      else if (/debug|bug|root|cause/.test(id)) ic = 'bug';
      else if (/doc|readme|write/.test(id)) ic = 'file-text';
      else ic = 'sparkles';
    }
    return '<span class="plg-mkt-ic ' + tone + '" aria-hidden="true">' + MH.icon(ic) + '</span>';
  }

  function marketCategoryMatches(item, catId) {
    if (!catId || catId === 'all') return true;
    const cat = MARKET_CATEGORIES.find(c => c.id === catId);
    if (!cat) return true;
    if (cat.matchKind) return item.kind === cat.matchKind;
    if (cat.matchCat) return String(item.category || '').toLowerCase() === cat.matchCat;
    return true;
  }

  function marketFilteredItems(catId, query) {
    const q = String(query || '').trim().toLowerCase();
    return MKT.items.filter(it => {
      if (!marketCategoryMatches(it, catId)) return false;
      if (!q) return true;
      const hay = [
        it.name, it.id, it.publisher, it.category, it.kind,
        it.summary, it.description, it.installTarget
      ].concat(Array.isArray(it.tags) ? it.tags : [], Array.isArray(it.permissions) ? it.permissions : [it.permissions]);
      return hay.some(v => matches(v, q));
    });
  }

  function marketDefaultTarget(item) {
    if (item && item.installTarget) return item.installTarget;
    if (item && item.kind === 'mcp') return '~/.huixin/mcp.json';
    if (item && item.kind === 'web-ext') return '右侧拓展插件栏';
    return '~/.huixin/skills/' + ((item && item.id) || '');
  }

  function marketPermissionsText(item) {
    const perms = item && item.permissions;
    if (Array.isArray(perms) && perms.length) return perms.filter(Boolean).join(' · ');
    if (typeof perms === 'string' && perms.trim()) return perms.trim();
    if (item && item.kind === 'mcp') return '按任务显式启用，凭据通过环境变量引用读取';
    if (item && item.kind === 'web-ext') return '独立沙箱 iframe 加载公开 HTTPS 网页工具';
    return '仅写入本地 SKILL.md 提示词规范，不自动执行命令';
  }

  function marketKindLabel(kind) {
    if (kind === 'mcp') return 'MCP';
    if (kind === 'web-ext') return '侧栏工具';
    return 'Skill';
  }

  function marketCardHtml(item) {
    const busy = pending.has('mkt:' + item.id);
    const installed = item.installed === true;
    const isOfficial = item.trust === 'official';
    const target = marketDefaultTarget(item);
    const targetIcon = item.kind === 'mcp' ? 'plug' : item.kind === 'web-ext' ? 'panel-right' : 'folder';
    const permText = marketPermissionsText(item);
    const homeHref = safeHttpsUrl(item.homepage);
    const legacyInstalled = installed && isLegacyMhSource(item.installedSource, target);
    const verRaw = String(item.version || '').trim();
    const verLabel = verRaw && verRaw.toLowerCase() !== 'web'
      ? (/^v?\d/i.test(verRaw) ? 'v' + verRaw.replace(/^v/i, '') : verRaw)
      : '';
    const maxTags = installed && item.kind === 'web-ext' ? 1 : 2;
    const tags = Array.isArray(item.tags) ? item.tags.filter(Boolean).slice(0, maxTags) : [];

    let actHtml = '';
    if (installed) {
      const openBtn = item.kind === 'web-ext'
        ? '<button class="btn btn-secondary btn-sm plg-mkt-open" type="button" data-action="ig-mkt-open-ext" data-id="' + esc(item.id) + '"' + (busy ? ' disabled' : '') + '>' + MH.icon('external', 'ic-xs') + '<span>立即打开</span></button>'
        : '';
      const uninstBtn = '<button class="btn btn-plain btn-sm plg-mkt-uninst" type="button" data-action="ig-mkt-uninstall" data-id="' + esc(item.id) + '"' + (busy ? ' disabled' : '') + '>' +
        (busy ? '<span class="spinner spinner-sm"></span><span>卸载中…</span>' : '<span>卸载</span>') + '</button>';
      actHtml = openBtn + uninstBtn;
    } else if (item.kind === 'mcp') {
      actHtml = '<button class="btn btn-primary btn-sm plg-mkt-act" type="button" data-action="ig-mkt-mcp-preview" data-id="' + esc(item.id) + '"' + (busy ? ' disabled' : '') + '>' +
        (busy ? '<span class="spinner spinner-sm"></span><span>安装中…</span>' : MH.icon('sliders', 'ic-xs') + '<span>查看配置并安装</span>') + '</button>';
    } else {
      actHtml = '<button class="btn btn-primary btn-sm plg-mkt-act" type="button" data-action="ig-mkt-install" data-id="' + esc(item.id) + '"' + (busy ? ' disabled' : '') + '>' +
        (busy ? '<span class="spinner spinner-sm"></span><span>安装中…</span>' : MH.icon('download', 'ic-xs') + '<span>一键安装</span>') + '</button>';
    }

    return '<article class="plg-mkt-card' + (installed ? ' is-installed' : '') + '" data-mkt-id="' + esc(item.id) + '" data-mkt-kind="' + esc(item.kind) + '">' +
      '<div class="plg-mkt-card-top">' +
        marketIconHtml(item) +
        '<div class="plg-mkt-card-head">' +
          '<div class="plg-mkt-name-row">' +
            '<h3 class="plg-mkt-name">' + esc(item.name) + '</h3>' +
            (verLabel ? '<span class="plg-mkt-ver">' + esc(verLabel) + '</span>' : '') +
            (installed ? '<span class="plg-mkt-installed-pill">' + MH.icon('check-circle', 'ic-xs') + '<span>已安装</span></span>' : '') +
          '</div>' +
          '<div class="plg-mkt-pub-row">' +
            '<span class="plg-mkt-pub">' + esc(item.publisher || '开源社区') + '</span>' +
            '<span class="plg-mkt-badge ' + (isOfficial ? 'is-official' : 'is-curated') + '">' +
              MH.icon(isOfficial ? 'badge-check' : 'shield-check', 'ic-xs') +
              '<span>' + (isOfficial ? '官方' : '精选开源') + '</span>' +
            '</span>' +
            '<span class="plg-mkt-badge is-kind is-kind-' + esc(item.kind) + '">' + esc(marketKindLabel(item.kind)) + '</span>' +
            (legacyInstalled ? '<span class="plg-mkt-badge is-legacy">旧 .mh 兼容</span>' : '') +
          '</div>' +
        '</div>' +
      '</div>' +
      '<p class="plg-mkt-desc">' + esc(item.summary || item.description || '') + '</p>' +
      '<div class="plg-mkt-meta-box">' +
        '<div class="plg-mkt-meta-row">' +
          MH.icon(targetIcon, 'ic-xs') +
          '<span class="plg-mkt-meta-k">安装目标</span>' +
          '<code class="plg-mkt-meta-code" title="' + esc(target) + '">' + esc(target) + '</code>' +
        '</div>' +
        '<div class="plg-mkt-meta-row">' +
          MH.icon('shield', 'ic-xs') +
          '<span class="plg-mkt-meta-k">权限说明</span>' +
          '<span class="plg-mkt-meta-v" title="' + esc(permText) + '">' + esc(permText) + '</span>' +
        '</div>' +
      '</div>' +
      '<div class="plg-mkt-foot">' +
        '<div class="plg-mkt-foot-left">' +
          tags.map(t => '<span class="plg-mkt-tag">' + esc(t) + '</span>').join('') +
          (homeHref ? '<a class="plg-mkt-home" href="' + esc(homeHref) + '" target="_blank" rel="noopener noreferrer" title="打开项目主页"><span>主页</span>' + MH.icon('external', 'ic-xs') + '</a>' : '') +
        '</div>' +
        '<div class="plg-mkt-acts">' + actHtml + '</div>' +
      '</div>' +
    '</article>';
  }

  function marketTabView() {
    const busy = MKT.status === 'loading' || MKT.refreshing;
    const isRemote = MKT.source === 'remote';
    const sourceBadge = isRemote
      ? '<span class="plg-mkt-source is-remote" title="' + esc(MKT.manifestUrl || '远端精选清单') + '">' + MH.icon('globe', 'ic-xs') + '<span>在线清单已同步</span></span>'
      : '<span class="plg-mkt-source is-builtin">' + MH.icon('layers', 'ic-xs') + '<span>内置精选目录</span></span>';
    const updatedHtml = MKT.updatedAt && typeof MH.clockTime === 'function'
      ? '<span class="plg-mkt-updated">更新于 ' + esc(MH.clockTime(MKT.updatedAt)) + '</span>'
      : '';
    const offlineNotice = !isRemote && MKT.offlineReason
      ? '<div class="plg-mkt-offline" role="status">' + MH.icon('info', 'ic-xs') + '<span>离线或未启用远端清单，已温和回退至内置精选目录（' + esc(MKT.offlineReason) + '）</span></div>'
      : '';

    const headHtml = '<div class="plg-mkt-head">' +
      '<div class="plg-mkt-head-main">' +
        '<div class="plg-mkt-title-row"><h2 class="plg-mkt-title">精选开源市场</h2>' + sourceBadge + updatedHtml + '</div>' +
        '<p class="plg-mkt-sub">一键安装精选 Skill 到 <code>~/.huixin/skills</code>、透明预览配置接入 MCP，或即刻添加侧栏网页工具</p>' +
        offlineNotice +
      '</div>' +
      '<div class="plg-mkt-head-acts">' +
        '<button class="btn btn-secondary btn-sm plg-mkt-refresh" type="button" data-action="ig-market-refresh"' + (busy ? ' disabled' : '') + '>' +
          (busy ? '<span class="spinner spinner-sm"></span><span>同步中…</span>' : MH.icon('refresh', 'ic-xs') + '<span>刷新清单</span>') +
        '</button>' +
      '</div>' +
    '</div>';

    const catsHtml = '<div class="plg-mkt-cats" role="group" aria-label="精选市场分类" data-glide="pill" data-glide-key="plg-mkt-cats">' +
      MARKET_CATEGORIES.map(c => {
        const count = marketFilteredItems(c.id, '').length;
        return '<button class="plg-mkt-cat" type="button" data-action="ig-mkt-cat" data-cat="' + c.id + '" aria-pressed="' + (UI.marketCat === c.id) + '">' +
          '<span>' + esc(c.label) + '</span><span class="plg-mkt-cat-n">' + count + '</span></button>';
      }).join('') +
    '</div>';

    let contentHtml = '';
    if (MKT.status === 'loading' && !MKT.items.length) {
      contentHtml = '<div class="plg-mkt-grid">' + Array.from({ length: 6 }, () =>
        '<div class="plg-mkt-card is-skeleton" aria-hidden="true"><div class="plg-mkt-skel-hd"></div><div class="plg-mkt-skel-line"></div><div class="plg-mkt-skel-line is-short"></div><div class="plg-mkt-skel-ft"></div></div>'
      ).join('') + '</div>';
    } else if (MKT.status === 'error' && !MKT.items.length) {
      contentHtml = '<div class="plg-list-card">' + (kit().empty
        ? kit().empty('alert-circle', '未能读取精选市场目录', MKT.error || '请确认彗心本机服务正常运行后重试。',
            '<button class="btn btn-primary btn-sm" type="button" data-action="ig-market-refresh">重新加载</button>', { compact: true })
        : '<p role="alert">' + esc(MKT.error) + '</p>') + '</div>';
    } else {
      const list = marketFilteredItems(UI.marketCat, UI.q);
      if (!list.length) {
        contentHtml = '<div class="plg-list-card">' + (kit().empty
          ? kit().empty('search', '没有匹配的精选条目', '尝试切换分类或清空搜索关键词。',
              '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-mkt-clear">查看全部精选</button>', { compact: true })
          : '<p>没有匹配的精选条目</p>') + '</div>';
      } else {
        contentHtml = '<div class="plg-mkt-grid">' + list.map(marketCardHtml).join('') + '</div>';
      }
    }

    const syncBar = busy ? '<div class="plg-sync-bar" aria-hidden="true"></div>' : '';
    return '<div class="plg-mkt-wrap">' + syncBar + headHtml + catsHtml + contentHtml + '</div>';
  }

  function importedServers() {
    const list = D.mcp.imported || [];
    if (!list.length) return null;
    return kit().group ? kit().group('manual', {
      title: '手动与内置 MCP 配置',
      body: '<div class="ig-imps">' + list.map(s =>
        '<div class="ig-imp"><span class="ig-imp-main"><span class="ig-imp-name">' + esc(friendlyMcpName(s)) + '</span><span class="ig-imp-sub">' + esc(states[stateOf(s)]) + '</span></span>' +
        (s.builtin ? '<span class="ig-imp-sub">彗心内置</span>' : '<button class="btn btn-plain ig-act" type="button" data-action="ig-mcp-edit" data-id="' + esc(s.id) + '" data-name="' + esc(s.name) + '">配置</button>') +
        '</div>'
      ).join('') + '</div>'
    }) : null;
  }

  function renderSegmentedRows(items, tab) {
    if (tab === 'plugins') {
      const custom = items.filter(p => p.isCustom);
      const discovered = items.filter(p => !p.isCustom);
      if (custom.length && discovered.length) {
        return '<div class="plg-section-hd"><span>自定义插件（热插拔）</span><span class="plg-section-hd-count">' + custom.length + '</span></div>' +
          custom.map((p, idx) => pluginRow(p, idx)).join('') +
          '<div class="plg-section-hd"><span>本机发现与内置插件</span><span class="plg-section-hd-count">' + discovered.length + '</span></div>' +
          discovered.map((p, idx) => pluginRow(p, custom.length + idx)).join('');
      }
      return items.map(pluginRow).join('');
    }
    if (tab === 'apps') {
      const custom = items.filter(a => a._customApp);
      const eco = items.filter(a => !a._customApp);
      if (custom.length && eco.length) {
        return '<div class="plg-section-hd"><span>我的自定义应用与软件</span><span class="plg-section-hd-count">' + custom.length + '</span></div>' +
          custom.map((a, idx) => appRow(a, idx)).join('') +
          '<div class="plg-section-hd"><span>生态应用模板</span><span class="plg-section-hd-count">' + eco.length + '</span></div>' +
          eco.map((a, idx) => appRow(a, custom.length + idx)).join('');
      }
      return items.map(appRow).join('');
    }
    return items.map(libraryItem).join('');
  }

  function groups() {
    const gs = [head(), bar()];
    const flt = filterAndStatusGroup();
    if (flt) gs.push(flt);
    if (D.error && kit().errorBlock) {
      gs.push(kit().group('refresh-error', { body: kit().errorBlock('插件库未能刷新', D.error, 'ig-retry') }));
    }
    const diag = diagnosticsGroup();
    if (diag) gs.push(diag);
    if (UI.catalog) {
      gs.push(catalogView());
      return gs;
    }
    const tab = UI.tab;
    if (tab === 'market') {
      gs.push({ key: 'list', html: '<div class="ig-panel" id="ig-panel" role="tabpanel" aria-labelledby="ig-tab-market" data-g="list">' + marketTabView() + '</div>' });
      return gs;
    }
    const list = filtered(tab);
    const pg = pageOf(list, tab);
    let bodyHtml;
    if (D.status === 'loading' && !D.scannedAt && (tab === 'skills' || tab === 'mcp' || tab === 'plugins')) {
      bodyHtml = kit().skeletonRows ? kit().skeletonRows(5, 'is-item') : '<p>正在加载…</p>';
    } else if (list.length) {
      const rows = renderSegmentedRows(pg.items, tab);
      bodyHtml = '<div class="plg-list-card"><div class="plg-list">' + rows + '</div>' + pagerHtml(pg) + '</div>';
    } else {
      let emptyBtn;
      if (UI.q || UI.pluginFilter || UI.appFilter || (UI.state[tab]) || UI.src[tab] || UI.engine[tab] || UI.appScope) {
        emptyBtn = '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-clear">清除筛选</button>';
        if (tab === 'plugins' && UI.pluginFilter === 'custom') {
          emptyBtn = '<button class="btn btn-primary btn-sm" type="button" data-action="ig-plugin-new">新增自定义插件</button>' +
            '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-plugin-import">导入本地插件</button>' + emptyBtn;
        } else if (tab === 'apps' && ['custom', 'desktop', 'web'].includes(UI.appFilter)) {
          emptyBtn = '<button class="btn btn-primary btn-sm" type="button" data-action="ig-app-new">新增应用软件</button>' +
            '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-app-detect">扫描本机软件</button>' + emptyBtn;
        }
      } else if (tab === 'plugins') {
        emptyBtn = '<button class="btn btn-primary btn-sm" type="button" data-action="ig-plugin-new">新增自定义插件</button>' +
          '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-plugin-import">导入本地插件</button>' +
          '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-market-toggle">浏览插件目录</button>';
      } else if (tab === 'apps') {
        emptyBtn = '<button class="btn btn-primary btn-sm" type="button" data-action="ig-app-new">新增应用软件</button>' +
          '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-app-detect">扫描本机软件</button>';
      } else {
        emptyBtn = '<button class="btn btn-secondary btn-sm" type="button" data-action="ig-clear">清除筛选</button>';
      }
      const emptyDesc = tab === 'plugins'
        ? '可新建自定义插件、导入本地插件目录，或从插件市场配置常用生态。'
        : tab === 'apps'
          ? '添加本机桌面软件 (.exe) 或 Web 应用，支持一键启动与 AI 协作。'
          : '尝试刷新插件库或清除筛选。';
      bodyHtml = '<div class="plg-list-card">' + (kit().empty ? kit().empty('search', '没有符合条件的条目', emptyDesc, emptyBtn, { compact: true }) : '') + '</div>';
    }
    gs.push({ key: 'list', html: '<div class="ig-panel" id="ig-panel" role="tabpanel" aria-labelledby="ig-tab-' + tab + '" data-g="list">' + bodyHtml + '</div>' });
    if (tab === 'mcp' && !UI.appScope) {
      const manual = importedServers();
      if (manual) gs.push(manual);
    }
    return gs;
  }

  function repaint() {
    if (!ctx || !ctx.alive) return;
    if (kit().menuInside && kit().menuInside(ctx.host)) {
      clearTimeout(ctx.menuTimer);
      ctx.menuTimer = setTimeout(run, 400);
      return;
    }
    paint.paint(ctx.host.querySelector('.ig-page'), groups());
    if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(ctx.host);
  }
  function paintNow() { if (!ctx || !ctx.alive) return false; sched.cancel(); repaint(); return true; }
  function swapIntegrationsList(dir) {
    if (!ctx || !ctx.host || !MH.motion || typeof MH.motion.swapPane !== 'function') return;
    const listEl = ctx.host.querySelector('[data-g="list"]');
    if (listEl) MH.motion.swapPane(listEl, dir || 0);
  }
  function switchTab(tab, focus) {
    if (!TABS.includes(tab)) return;
    const wasCatalog = UI.catalog;
    UI.catalog = false;
    if (UI.tab === tab && !wasCatalog && !UI.appScope) return;
    const prevIdx = TABS.indexOf(UI.tab);
    const nextIdx = TABS.indexOf(tab);
    const dir = !wasCatalog && prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx ? (nextIdx > prevIdx ? 1 : -1) : 0;
    const tabsBar = ctx && ctx.host && ctx.host.querySelector('.plg-tabs');
    if (tabsBar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(tabsBar);
    UI.appScope = null;
    UI.tab = tab; UI.q = '';
    if (tab === 'market' && (MKT.status === 'idle' || Date.now() - MKT.loadedAt > 60000)) {
      loadMarketCatalog(false);
    }
    if (!paintNow()) return;
    swapIntegrationsList(dir);
    if (focus) {
      const node = ctx.host.querySelector('#ig-tab-' + tab);
      if (node) node.focus();
    }
  }

  MH.views.integrations = {
    title: () => (UI.catalog ? '插件市场' : UI.tab === 'market' ? '发现市场' : '插件'),
    canUpdate() {
      return Boolean(ctx && ctx.alive && ctx.host && ctx.host.isConnected);
    },
    render(params) {
      if (params && params.id === 'catalog') UI.catalog = true;
      else if (params && TABS.includes(params.id)) { UI.catalog = false; UI.appScope = null; UI.tab = params.id; }
      seed = groups();
      return '<div class="page-scroll"><div class="page-wrap ig-page plg-page">' + seed.map(g => g.html).join('') + '</div></div>';
    },
    mount(host) {
      paint = kit().painter(); sched = kit().scheduler(repaint); paint.seed(seed);
      ctx = { host, alive: true, offs: [], menuTimer: null };
      let qTimer, lastAutoSyncAt = 0;
      const onExternalLibraryChanged = () => {
        if (!ctx || !ctx.alive) return;
        const now = Date.now();
        if (now - lastAutoSyncAt < 1500) return;
        lastAutoSyncAt = now;
        loadLibrary(false, { silent: true }).then(() => {
          if (MKT.status === 'ready' || UI.tab === 'market') {
            loadMarketCatalog(false, { silent: true });
          }
          if (ctx && ctx.alive && MH.toast) {
            MH.toast('已自动同步本机新增的技能与 MCP', { icon: 'check-circle', duration: 2400 });
          }
        });
      };
      const onInput = e => {
        if (!e.target.matches('[data-ig-q]')) return;
        UI.q = e.target.value;
        const x = host.querySelector('[data-action="ig-clear-q"]');
        if (x) x.hidden = !UI.q;
        clearTimeout(qTimer);
        qTimer = setTimeout(run, 120);
      };
      const onKey = e => {
        if (e.target.matches('[data-ig-q]') && e.key === 'Escape' && UI.q) {
          e.preventDefault();
          e.target.value = '';
          UI.q = '';
          const x = host.querySelector('[data-action="ig-clear-q"]');
          if (x) x.hidden = true;
          run();
          return;
        }
        if (e.target.closest('.ig-tabs [role="tab"]') && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
          e.preventDefault();
          const idx = TABS.indexOf(UI.tab);
          const next = e.key === 'Home' ? TABS[0]
            : e.key === 'End' ? TABS[TABS.length - 1]
            : e.key === 'ArrowLeft' ? TABS[(idx - 1 + TABS.length) % TABS.length]
            : TABS[(idx + 1) % TABS.length];
          switchTab(next, true);
        }
      };
      const onOut = () => { if (paint.pending) run(); };
      host.addEventListener('input', onInput);
      host.addEventListener('keydown', onKey);
      host.addEventListener('focusout', onOut);
      ctx.offs.push(
        () => {
          clearTimeout(qTimer);
          host.removeEventListener('input', onInput);
          host.removeEventListener('keydown', onKey);
          host.removeEventListener('focusout', onOut);
        },
        MH.on('theme', run),
        MH.on('resourceFilesChanged', () => loadLibrary(true)),
        MH.on('library:changed', onExternalLibraryChanged),
        MH.on('integrations:changed', (detail) => {
          if (detail && detail.external) onExternalLibraryChanged(detail);
        })
      );
      if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(host, { instant: true });
      if (!D.scannedAt || Date.now() - lastSyncAt > 60000) loadLibrary(true);
      if (UI.tab === 'market' && (MKT.status === 'idle' || Date.now() - MKT.loadedAt > 60000)) {
        loadMarketCatalog(false);
      }
    },
    unmount() {
      if (!ctx) return;
      ctx.alive = false;
      clearTimeout(ctx.menuTimer);
      ctx.offs.forEach(f => f());
      if (sched) sched.cancel();
      ctx = null;
    },
    update(params) {
      if (params && params.id === 'catalog') { UI.catalog = true; run(); }
      else if (params && TABS.includes(params.id)) switchTab(params.id);
      else run();
    }
  };

  /* ================= 通用工具：参数解析 / JSON 导出 / 文件选择 ================= */
  function parseArgsInput(raw) {
    const s = String(raw || '').trim();
    if (!s) return [];
    if (s.startsWith('[')) {
      let arr;
      try { arr = JSON.parse(s); } catch (_) { throw new Error('启动参数 JSON 格式无效'); }
      if (!Array.isArray(arr) || arr.some(x => typeof x !== 'string')) throw new Error('启动参数必须是字符串数组');
      return arr;
    }
    const out = [];
    const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
    let m;
    while ((m = re.exec(s)) !== null) {
      out.push(m[1] != null ? m[1].replace(/\\"/g, '"') : m[2] != null ? m[2] : m[3]);
    }
    return out;
  }

  function parseCsvList(raw) {
    return String(raw || '')
      .split(/[,，\n]/)
      .map(x => x.trim())
      .filter(Boolean);
  }

  function slugifyPluginName(label) {
    const raw = String(label || '').trim().toLowerCase();
    const ascii = raw.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
    if (ascii && /^[a-z0-9]/.test(ascii)) return ascii;
    return 'plugin-' + Math.random().toString(36).slice(2, 8);
  }

  function downloadJsonFile(filename, data) {
    const json = JSON.stringify(data, null, 2);
    let downloaded = false;
    try {
      if (typeof document !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && URL.createObjectURL) {
        const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
        downloaded = true;
      }
    } catch (_) { downloaded = false; }
    if (MH.toast) {
      MH.toast(downloaded ? '已导出 ' + filename : '已生成导出配置', {
        icon: 'check-circle',
        action: kit().copy ? { label: '复制 JSON', run: () => kit().copy(json).then(() => MH.toast('已复制 JSON 到剪贴板')) } : undefined
      });
    }
  }

  async function browseFolderPath(title) {
    const api = igApi();
    const payload = { title: title || '选择目录' };
    const res = window.mhDesktop?.platform === 'darwin' && typeof MH.model?.browseFolder === 'function'
      ? await MH.model.browseFolder(payload)
      : api ? await api.browseFolder(payload) : await MH.api.post('/api/system/browse-folder', payload);
    if (res && res.error) throw new Error(res.error);
    return (res && res.path) || null;
  }

  async function browseFilePath(title, filters) {
    const safeFilters = ['exe', 'json', 'all'].includes(filters) ? filters : 'all';
    const cleanTitle = typeof title === 'string' ? title.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 128) : '';
    const payload = cleanTitle ? { title: cleanTitle, filters: safeFilters } : { filters: safeFilters };
    const api = igApi();
    const res = api ? await api.browseFile(payload) : await MH.api.post('/api/system/browse-file', payload);
    if (res && res.error) throw new Error(res.error);
    return (res && res.path) || null;
  }

  /* ================= 交互动作 ================= */
  A['ig-tab'] = el => switchTab(el.dataset.tab);
  A['ig-open-extensions'] = () => {
    if (MH.extensions && typeof MH.extensions.openManager === 'function') {
      MH.extensions.openManager();
    } else if (MH.toast) {
      MH.toast('侧栏扩展管理仅在完整工作台窗口中可用');
    }
  };
  A['ig-market-toggle'] = () => { UI.catalog = !UI.catalog; UI.q = ''; if (paintNow()) swapIntegrationsList(UI.catalog ? 1 : -1); pageTop(); };
  A['ig-market-refresh'] = () => loadMarketCatalog(true);
  A['ig-mkt-cat'] = el => {
    const next = el.dataset.cat || 'all';
    if (UI.marketCat === next) return;
    const ids = MARKET_CATEGORIES.map(c => c.id);
    const dir = ids.indexOf(next) > ids.indexOf(UI.marketCat) ? 1 : -1;
    if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(el);
    UI.marketCat = next;
    if (paintNow()) swapIntegrationsList(dir);
  };
  A['ig-mkt-clear'] = () => {
    UI.marketCat = 'all';
    UI.q = '';
    const inp = ctx && ctx.host && ctx.host.querySelector('[data-ig-q]');
    if (inp) inp.value = '';
    const x = ctx && ctx.host && ctx.host.querySelector('[data-action="ig-clear-q"]');
    if (x) x.hidden = true;
    run();
  };

  async function installMarketItem(item, opts) {
    if (!item || !item.id) return false;
    const key = 'mkt:' + item.id;
    if (pending.has(key)) return false;
    pending.add(key);
    run();
    try {
      const api = igApi();
      const body = { id: item.id, confirm: true };
      const res = api && typeof api.marketInstall === 'function'
        ? await api.marketInstall(body)
        : await MH.api.post('/api/market/install', body);
      item.installed = true;
      if (res && res.item && typeof res.item === 'object') {
        Object.assign(item, res.item, { installed: true });
      }
      if (item.kind === 'web-ext' && MH.extensions && typeof MH.extensions.refresh === 'function') {
        await MH.extensions.refresh().catch(() => {});
      }
      await Promise.all([
        loadMcp({ silent: true }),
        loadMarketCatalog(false, { silent: true })
      ]);
      changed();
      if (MH.toast) {
        const dest = res && res.installedPath ? '（' + res.installedPath + '）' : '';
        const msg = item.kind === 'web-ext'
          ? '已添加侧栏网页工具「' + item.name + '」'
          : item.kind === 'mcp'
            ? '已安装 MCP 服务「' + item.name + '」'
            : '已安装技能「' + item.name + '」' + dest;
        MH.toast(msg, { icon: 'check-circle' });
      }
      return true;
    } catch (e) {
      if (opts && opts.rethrow) throw e;
      if (MH.toast) MH.toast((e && e.message) || '安装「' + item.name + '」失败');
      return false;
    } finally {
      pending.delete(key);
      run();
    }
  }

  function openMarketMcpPreviewModal(item) {
    if (!item) return;
    const preview = (item.mcpPreview && typeof item.mcpPreview === 'object') ? item.mcpPreview : {};
    const transport = preview.transport || (preview.url ? 'http' : 'stdio');
    const isRemote = transport === 'http' || transport === 'sse';
    const cmdLine = [preview.command].concat(Array.isArray(preview.args) ? preview.args : []).filter(Boolean).join(' ');
    const envRefs = preview.envRefs && typeof preview.envRefs === 'object' ? Object.entries(preview.envRefs) : [];
    const headerRefs = preview.headerRefs && typeof preview.headerRefs === 'object' ? Object.entries(preview.headerRefs) : [];
    const refs = isRemote ? headerRefs : envRefs;
    const refTitle = isRemote ? '请求头环境变量引用（headerRefs）' : '环境变量引用（envRefs）';
    const permText = marketPermissionsText(item);
    const target = marketDefaultTarget(item);
    const isOfficial = item.trust === 'official';
    const homeHref = safeHttpsUrl(item.homepage);

    const refsHtml = refs.length
      ? '<div class="plg-mkt-ref-list">' + refs.map(([k, v]) =>
          '<span class="plg-mkt-ref-chip"><code>' + esc(k) + '</code><span class="plg-mkt-ref-arrow" aria-hidden="true">' + MH.icon('arrow-right', 'ic-xs') + '</span><code>' + esc(v) + '</code></span>'
        ).join('') + '</div>'
      : '<span class="plg-mkt-pv-muted">无需额外密钥或环境变量引用</span>';

    MH.modal({
      title: '查看配置并安装 · ' + item.name,
      width: 600,
      desc: '请核对下方连接配置与权限说明；认证仅使用环境变量名引用，绝不写入明文密钥。',
      body:
        '<div class="plg-mkt-pv">' +
          '<div class="plg-mkt-pv-head">' +
            marketIconHtml(item) +
            '<div class="plg-mkt-pv-head-info">' +
              '<div class="plg-mkt-name-row"><strong>' + esc(item.name) + '</strong>' +
                (item.version && String(item.version).trim().toLowerCase() !== 'web'
                  ? '<span class="plg-mkt-ver">' + esc(/^v?\d/i.test(String(item.version).trim()) ? 'v' + String(item.version).trim().replace(/^v/i, '') : String(item.version).trim()) + '</span>'
                  : '') +
                '<span class="plg-mkt-badge ' + (isOfficial ? 'is-official' : 'is-curated') + '">' +
                  MH.icon(isOfficial ? 'badge-check' : 'shield-check', 'ic-xs') + '<span>' + (isOfficial ? '官方' : '精选开源') + '</span></span>' +
              '</div>' +
              '<span class="plg-mkt-pub">' + esc(item.publisher || '开源社区') +
                (homeHref ? ' · <a class="plg-mkt-home-inline" href="' + esc(homeHref) + '" target="_blank" rel="noopener noreferrer">项目主页</a>' : '') +
              '</span>' +
            '</div>' +
          '</div>' +
          '<div class="plg-mkt-pv-grid">' +
            '<div class="plg-mkt-pv-row"><span class="plg-mkt-pv-k">传输方式</span><code class="plg-mkt-pv-v">' + esc(transport.toUpperCase()) + '</code></div>' +
            '<div class="plg-mkt-pv-row"><span class="plg-mkt-pv-k">' + (isRemote ? '服务地址（URL）' : '启动命令（Command）') + '</span><code class="plg-mkt-pv-v is-block">' + esc(isRemote ? (preview.url || '未提供地址') : (cmdLine || '未提供命令')) + '</code></div>' +
            '<div class="plg-mkt-pv-row"><span class="plg-mkt-pv-k">' + refTitle + '</span><div class="plg-mkt-pv-v">' + refsHtml + '</div></div>' +
            '<div class="plg-mkt-pv-row"><span class="plg-mkt-pv-k">安装目标</span><code class="plg-mkt-pv-v">' + esc(target) + '</code></div>' +
            '<div class="plg-mkt-pv-row"><span class="plg-mkt-pv-k">权限说明</span><span class="plg-mkt-pv-v">' + esc(permText) + '</span></div>' +
          '</div>' +
          '<p class="field-error" role="alert" data-mkt-mcp-err hidden></p>' +
        '</div>',
      foot:
        '<button class="btn btn-secondary" type="button" data-close>取消</button>' +
        '<button class="btn btn-primary" type="button" data-mkt-mcp-confirm>' + MH.icon('download', 'ic-xs') + '<span>确认并安装</span></button>',
      onMount: (dlg, close) => {
        const confirmBtn = dlg.querySelector('[data-mkt-mcp-confirm]');
        const errEl = dlg.querySelector('[data-mkt-mcp-err]');
        let busy = false;
        confirmBtn.addEventListener('click', async () => {
          if (busy) return;
          busy = true;
          errEl.hidden = true;
          confirmBtn.disabled = true;
          confirmBtn.innerHTML = '<span class="spinner spinner-sm"></span><span>安装中…</span>';
          try {
            await installMarketItem(item, { rethrow: true });
            close();
          } catch (e) {
            errEl.textContent = (e && e.message) || '安装 MCP 服务失败';
            errEl.hidden = false;
            confirmBtn.disabled = false;
            confirmBtn.innerHTML = MH.icon('download', 'ic-xs') + '<span>确认并安装</span>';
          } finally {
            busy = false;
          }
        });
      }
    });
  }

  A['ig-mkt-install'] = el => {
    const item = MKT.items.find(x => x.id === el.dataset.id);
    if (!item || item.installed) return;
    if (item.kind === 'mcp') { openMarketMcpPreviewModal(item); return; }
    installMarketItem(item);
  };

  A['ig-mkt-mcp-preview'] = el => {
    const item = MKT.items.find(x => x.id === el.dataset.id);
    if (!item || item.installed) return;
    openMarketMcpPreviewModal(item);
  };

  A['ig-mkt-open-ext'] = async el => {
    const id = el.dataset.id;
    if (!id) return;
    if (MH.extensions && typeof MH.extensions.open === 'function') {
      if (typeof MH.extensions.refresh === 'function') await MH.extensions.refresh().catch(() => {});
      MH.extensions.open(id);
    } else if (MH.toast) {
      MH.toast('侧栏扩展栏仅在完整工作台窗口中可用');
    }
  };

  A['ig-mkt-uninstall'] = el => {
    const item = MKT.items.find(x => x.id === el.dataset.id);
    if (!item || !item.installed) return;
    const key = 'mkt:' + item.id;
    if (pending.has(key)) return;
    const target = marketDefaultTarget(item);
    const desc = item.kind === 'skill'
      ? '将安全删除 ' + target + ' 并自动刷新技能列表，不影响其他 Agent 原文件。'
      : item.kind === 'mcp'
        ? '将从彗心 MCP 配置移除该服务登记并同步能力目录。'
        : '将从右侧拓展插件栏移除该侧栏网页工具。';
    MH.confirm({
      title: '卸载「' + item.name + '」？',
      desc,
      ok: '确认卸载',
      danger: true,
      onOk: async () => {
        if (pending.has(key)) return;
        pending.add(key);
        run();
        try {
          const api = igApi();
          if (api && typeof api.marketUninstall === 'function') await api.marketUninstall({ id: item.id });
          else await MH.api.post('/api/market/uninstall', { id: item.id });
          item.installed = false;
          item.installedSource = null;
          if (item.kind === 'web-ext' && MH.extensions && typeof MH.extensions.refresh === 'function') {
            await MH.extensions.refresh().catch(() => {});
          }
          await Promise.all([
            loadMcp({ silent: true }),
            loadMarketCatalog(false, { silent: true })
          ]);
          changed();
          if (MH.toast) MH.toast('已卸载「' + item.name + '」', { icon: 'check-circle' });
        } catch (e) {
          if (MH.toast) MH.toast((e && e.message) || '卸载失败');
        } finally {
          pending.delete(key);
          run();
        }
      }
    });
  };
  A['ig-cat'] = el => {
    const next = el.dataset.cat || 'all';
    if (UI.cat === next) return;
    const ids = APP_CATEGORIES.map(c => c.id);
    const dir = ids.indexOf(next) > ids.indexOf(UI.cat) ? 1 : -1;
    if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(el);
    UI.cat = next;
    if (paintNow()) swapIntegrationsList(dir);
  };
  A['ig-filter-toggle'] = () => { UI.filterOpen = !UI.filterOpen; paintNow(); };
  A['ig-plugin-filter'] = el => {
    const next = el.dataset.val || '';
    if (UI.pluginFilter === next) return;
    const order = ['', 'enabled', 'custom', 'issue'];
    const dir = order.indexOf(next) > order.indexOf(UI.pluginFilter) ? 1 : -1;
    if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(el);
    UI.pluginFilter = next; UI.page.plugins = 1;
    if (paintNow()) swapIntegrationsList(dir);
  };
  A['ig-app-filter'] = el => {
    const next = el.dataset.val || '';
    if (UI.appFilter === next) return;
    const order = ['', 'desktop', 'web', 'ecosystem'];
    const dir = order.indexOf(next) > order.indexOf(UI.appFilter) ? 1 : -1;
    if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(el);
    UI.appFilter = next; UI.page.apps = 1;
    if (paintNow()) swapIntegrationsList(dir);
  };
  A['ig-diag-toggle'] = () => { UI.diagOpen = !UI.diagOpen; paintNow(); };
  A['ig-diag-dismiss'] = () => { const info = diagnosticsInfo(); UI.diagDismissed = info ? info.sig : 'dismissed'; UI.diagOpen = false; paintNow(); };
  A['ig-page'] = el => { if (!el.disabled) { UI.page[UI.tab] = +el.dataset.p; run(); pageTop(); } };
  A['ig-size'] = el => {
    const n = +el.dataset.n;
    if (![20, 50, 100].includes(n)) return;
    UI.size = n; UI.page[UI.tab] = 1;
    try { localStorage.setItem('mh.ig.size', String(n)); } catch (_) {}
    run(); pageTop();
  };
  A['ig-engine'] = el => { const next = el.dataset.engine || null; UI.engine[UI.tab] = UI.engine[UI.tab] === next ? null : next; UI.src[UI.tab] = null; run(); };
  A['ig-src'] = el => { UI.src[UI.tab] = UI.src[UI.tab] === el.dataset.src ? null : el.dataset.src; run(); };
  A['ig-src-clear'] = () => { UI.src[UI.tab] = null; run(); };
  A['ig-state'] = el => {
    const next = el.dataset.state || '';
    if (UI.state[UI.tab] === next) return;
    const order = ['', 'enabled', 'conflict', 'missing', 'blocked', 'custom'];
    const dir = order.indexOf(next) > order.indexOf(UI.state[UI.tab] || '') ? 1 : -1;
    if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(el);
    UI.state[UI.tab] = next;
    if (paintNow()) swapIntegrationsList(dir);
  };
  A['ig-clear'] = () => {
    if (UI.tab === 'skills' || UI.tab === 'mcp') {
      UI.engine[UI.tab] = null; UI.src[UI.tab] = null; UI.state[UI.tab] = '';
    }
    UI.pluginFilter = ''; UI.appFilter = '';
    UI.appScope = null; UI.cat = 'all'; UI.q = '';
    run();
  };
  A['ig-clear-q'] = () => {
    UI.q = '';
    const inp = ctx && ctx.host && ctx.host.querySelector('[data-ig-q]');
    if (inp) { inp.value = ''; inp.focus(); }
    const x = ctx && ctx.host && ctx.host.querySelector('[data-action="ig-clear-q"]');
    if (x) x.hidden = true;
    run();
  };
  A['ig-add-menu'] = el => {
    if (!MH.menu || typeof MH.menu.open !== 'function') { openPluginEditor(null); return; }
    MH.menu.open(el, {
      align: 'end',
      width: 328,
      label: '自由新增插件、应用或能力',
      items: [
        { title: '新增自定义插件', desc: '编写指令、绑定快捷命令与 MCP，随时热插拔', icon: MH.icon('layers'), run: () => openPluginEditor(null) },
        { title: '导入本地插件 / 清单', desc: '选择本地插件文件夹或导入 plugin.json / manifest.json', icon: MH.icon('folder-plus'), run: () => openPluginImportModal() },
        { title: '新增应用软件 / Web 应用', desc: '接入本机桌面软件 (.exe) 或网页 / 本地服务', icon: MH.icon('monitor'), run: () => openAppEditor(null) },
        { title: '自动扫描本机常用软件', desc: '发现已安装的桌面应用并一键加入', icon: MH.icon('sparkles'), run: () => openAppDetectModal() },
        { type: 'sep' },
        { title: '添加 MCP 服务器', desc: '手动填写 stdio 命令或 HTTP/SSE 端点', icon: MH.icon('plug'), run: () => editServer(null) },
        { title: '粘贴 JSON 快速导入 MCP', desc: '兼容 Claude / Codex / Cursor 的 mcpServers 配置', icon: MH.icon('code'), run: () => openJsonImportModal() },
        { title: '新建本地技能 / 彗心资源', desc: '在 ~/.huixin/skills 或项目 .huixin/skills 创建 SKILL.md', icon: MH.icon('file-plus'), run: () => A['ig-resources']() },
        { title: '管理技能来源目录', desc: '添加或移除自定义本地技能扫描目录', icon: MH.icon('folder'), run: () => A['mh-skill-folders'] && A['mh-skill-folders']() },
        { type: 'sep' },
        { title: '刷新插件与能力库', desc: '重新扫描本机各智能体插件、MCP 与技能', icon: MH.icon('refresh'), run: () => loadLibrary(true) },
        { title: '查看会话原生接入', desc: '检查指定任务实际加载的原生能力清单', icon: MH.icon('eye'), run: () => A['ig-runtime']() }
      ],
      onSelect: (it) => { if (it && typeof it.run === 'function') it.run(); }
    });
  };

  function isReduced() { return !!(MH.motion && typeof MH.motion.reduced === 'function' && MH.motion.reduced()); }
  function revealToggle(el, show, animate) {
    if (!el) return;
    if (animate !== false && MH.motion && typeof MH.motion.toggleSlide === 'function') MH.motion.toggleSlide(el, !show);
    else el.hidden = !show;
  }

  A['ig-toggle'] = el => {
    const key = el.dataset.key;
    UI.open[key] = !UI.open[key];
    paintNow();
  };
  A['ig-rescan'] = A['ig-retry'] = () => loadLibrary(true);

  async function setEnabled(kind, entries, enabled) {
    if (!entries.length || (enabled && !entries.every(usable))) return;
    // All four views reference the same library IDs. Hold them until the
    // post-write read completes, including after an ambiguous network error.
    const ids = entries.map(g => g.id);
    const keys = ids.map(id => kind + ':' + id);
    if (keys.some(k => pending.has(k))) return;
    keys.forEach(k => pending.add(k)); run();
    try {
      try {
        if (kind === 'skills' && ids.length > 1) await MH.api.patch('/api/library/skills', { ids, enabled });
        else await MH.api.patch('/api/library/' + kind + '/' + enc(ids[0]), { enabled });
      } catch (e) {
        MH.toast((e && e.message) || '修改启用状态失败');
      }
      await loadMcp();
    } finally {
      keys.forEach(k => pending.delete(k)); run();
    }
  }

  A['ig-enabled'] = el => {
    const { kind, id } = el.dataset;
    if (!['skills', 'mcp'].includes(kind)) return;
    const g = D[kind].groups.find(x => x.id === id);
    if (g) return setEnabled(kind, [g], g.enabled === false);
  };

  A['ig-plugin-toggle'] = el => {
    const p = installedPlugins().find(x => x.id === el.dataset.pluginId);
    if (!p || p.conflict) return;
    if (p.kind === 'custom-plugin' && p.customPlugin) {
      return toggleCustomPlugin(p.customPlugin.id);
    }
    if (p.mcp) return setEnabled('mcp', [p.mcp], !p.enabled);
    const liveSkills = (p.skills || []).filter(g => g.available !== false);
    return setEnabled('skills', liveSkills, !p.enabled);
  };

  A['ig-plugin-pick-source'] = el => {
    const key = 'plg:' + el.dataset.pluginId;
    UI.open[key] = true;
    paintNow();
  };

  A['ig-app-toggle'] = el => {
    const app = ECOSYSTEM_APPS.find(a => a.id === el.dataset.appId);
    if (!app) return;
    const st = resolveAppState(app);
    if (!['enabled', 'disabled'].includes(st.status)) return;
    if (st.matchedMcp) return setEnabled('mcp', [st.matchedMcp], !st.enabled);
    const liveSkills = st.matchedSkills.filter(g => g.available !== false);
    return setEnabled('skills', liveSkills, !st.enabled);
  };

  A['ig-app-sources'] = el => {
    const app = ECOSYSTEM_APPS.find(a => a.id === el.dataset.appId);
    if (!app) return;
    const tab = resolveAppState(app).via === 'mcp' ? 'mcp' : 'skills';
    UI.catalog = false; UI.tab = tab; UI.q = ''; UI.appScope = app;
    UI.engine[tab] = null; UI.src[tab] = null; UI.state[tab] = ''; UI.page[tab] = 1;
    paintNow(); pageTop();
  };

  A['ig-app-install'] = el => {
    const app = ECOSYSTEM_APPS.find(a => a.id === el.dataset.appId);
    if (!app || D.status !== 'ready') return;
    const st = resolveAppState(app);
    if (anyPending(st.matchedMcp, st.matchedSkills)) return;
    if (st.status === 'conflict' || st.status === 'missing' || (st.matchedMcp && !editableMcp(st.matchedMcp))) {
      A['ig-app-sources'](el);
    } else if (st.matchedMcp) {
      editServer(st.matchedMcp);
    } else if (app.mcpPreset) {
      editServer(app.mcpPreset, { isPreset: true, app });
    } else {
      A['ig-app-sources'](el);
    }
  };

  /* ================= 冲突解决、缺失项清理与插件修复 ================= */
  async function runPruneMissing(kind, ids, label) {
    const body = ids && ids.length ? { kind, ids } : { kind: kind || 'all' };
    try {
      const api = igApi();
      const res = api ? await api.pruneMissing(body) : await MH.api.post('/api/library/prune-missing', body);
      if (res && res.library) { accept(res.library); changed(); run(); }
      else await loadMcp();
      const removed = res && Number.isFinite(res.removedCount) ? res.removedCount : (ids ? ids.length : 0);
      if (MH.toast) MH.toast(removed > 0 ? '已清理 ' + removed + ' 条失效登记' : (label || '没有可清理的失效登记'), { icon: 'check-circle' });
    } catch (e) {
      if (MH.toast) MH.toast((e && e.message) || '清理失效登记失败');
    }
  }

  A['ig-prune-missing'] = el => {
    const kind = el.dataset.kind || UI.tab || 'all';
    const label = kind === 'skills' ? '技能' : kind === 'mcp' ? 'MCP' : '全部';
    const count = kind === 'skills' || kind === 'mcp'
      ? D[kind].groups.filter(g => g.available === false).length
      : D.skills.groups.filter(g => g.available === false).length + D.mcp.groups.filter(g => g.available === false).length;
    if (!count) { MH.toast && MH.toast('当前没有缺失登记'); return; }
    MH.confirm({
      title: '清理 ' + count + ' 条失效的' + label + '登记？',
      desc: '仅从彗心登记清单中移除来源文件已不存在的条目，不会删除磁盘上的任何文件。',
      ok: '清理失效项',
      danger: true,
      onOk: () => runPruneMissing(kind)
    });
  };

  A['ig-prune-one'] = el => {
    const { kind, id } = el.dataset;
    if (!kind || !id) return;
    runPruneMissing(kind, [id]);
  };

  A['ig-prune-plugin-missing'] = el => {
    const p = installedPlugins().find(x => x.id === el.dataset.pluginId);
    if (!p) return;
    if (p.kind === 'custom-plugin' && p.customPlugin) {
      A['ig-custom-plugin-delete']({ dataset: { id: p.customPlugin.id } });
      return;
    }
    const missingSkills = (p.skills || []).filter(g => g.available === false).map(g => g.id);
    const missingMcp = p.mcp && p.mcp.available === false ? [p.mcp.id] : [];
    MH.confirm({
      title: '移除「' + p.name + '」的失效登记？',
      desc: '将从彗心插件库中移除来源已缺失的登记条目，不影响本机文件。',
      ok: '移除失效登记',
      danger: true,
      onOk: async () => {
        if (missingSkills.length) await runPruneMissing('skills', missingSkills);
        if (missingMcp.length) await runPruneMissing('mcp', missingMcp);
      }
    });
  };

  A['ig-plugin-repair'] = el => {
    const p = installedPlugins().find(x => x.id === el.dataset.pluginId);
    if (!p) return;
    if (p.kind === 'custom-plugin' && p.customPlugin) {
      openPluginEditor(p.customPlugin, { focusField: 'localDir' });
      return;
    }
    const missingPaths = [];
    (p.skills || []).forEach(g => {
      if (g.available === false) copies(g).forEach(c => { if (c.path) missingPaths.push(c.path); });
    });
    if (p.mcp && p.mcp.available === false) {
      copies(p.mcp).forEach(c => { if (c.path || c.file) missingPaths.push(c.path || c.file); });
    }
    MH.modal({
      title: '修复缺失来源 · ' + p.name,
      width: 540,
      desc: '以下登记路径当前不可访问。你可以重新扫描同步、检查技能来源目录，或直接移除失效登记。',
      body: (missingPaths.length
        ? '<pre class="plg-detail-pre">' + esc(missingPaths.join('\n')) + '</pre>'
        : '<p class="plg-detail-note">该插件关联的技能或配置文件当前无法读取。</p>'),
      foot: '<button class="btn btn-secondary" type="button" data-close>关闭</button>' +
        '<button class="btn btn-secondary" type="button" data-repair-folders>管理来源目录</button>' +
        '<button class="btn btn-danger" type="button" data-repair-remove>移除失效登记</button>' +
        '<button class="btn btn-primary" type="button" data-repair-rescan>重新扫描</button>',
      onMount: (dlg, close) => {
        dlg.querySelector('[data-repair-folders]').addEventListener('click', () => {
          close();
          if (A['mh-skill-folders']) A['mh-skill-folders']();
        });
        dlg.querySelector('[data-repair-rescan]').addEventListener('click', () => {
          close();
          loadLibrary(true);
        });
        dlg.querySelector('[data-repair-remove]').addEventListener('click', async () => {
          close();
          const missingSkills = (p.skills || []).filter(g => g.available === false).map(g => g.id);
          const missingMcp = p.mcp && p.mcp.available === false ? [p.mcp.id] : [];
          if (missingSkills.length) await runPruneMissing('skills', missingSkills);
          if (missingMcp.length) await runPruneMissing('mcp', missingMcp);
        });
      }
    });
  };

  A['ig-resolve-conflict'] = async el => {
    const { kind, id } = el.dataset;
    if (!['skills', 'mcp'].includes(kind) || !id) return;
    const lockKey = kind + ':' + id;
    if (pending.has(lockKey)) return;
    pending.add(lockKey); run();
    try {
      const api = igApi();
      const body = { kind, keepId: id, mode: 'disable-others' };
      const res = api ? await api.resolveConflict(body) : await MH.api.post('/api/library/resolve-conflict', body);
      if (res && res.library) { accept(res.library); changed(); }
      else await loadMcp();
      if (MH.toast) MH.toast('已选定此来源并停用其他同名冲突项', { icon: 'check-circle' });
    } catch (e) {
      if (MH.toast) MH.toast((e && e.message) || '解决冲突失败');
    } finally {
      pending.delete(lockKey); run();
    }
  };

  /* ================= 自定义插件 CRUD / 热插拔 / 导入导出 ================= */
  async function toggleCustomPlugin(id) {
    const cp = customPlugins().find(x => x.id === id);
    if (!cp || cp.available === false) return;
    const key = 'cplug:' + id;
    if (pending.has(key)) return;
    pending.add(key); run();
    const nextEnabled = cp.enabled === false;
    try {
      const api = igApi();
      const res = api
        ? await api.updateCustomPlugin(id, { enabled: nextEnabled })
        : await MH.api.patch('/api/custom-plugins/' + enc(id), { enabled: nextEnabled });
      acceptCustomPlugins(res);
      changed();
      if (MH.toast) MH.toast((nextEnabled ? '已插入启用插件「' : '已拔出停用插件「') + (cp.displayName || cp.name) + '」', { icon: 'check-circle' });
    } catch (e) {
      if (MH.toast) MH.toast((e && e.message) || '切换插件状态失败');
    } finally {
      pending.delete(key); run();
    }
  }

  A['ig-custom-plugin-toggle'] = el => toggleCustomPlugin(el.dataset.id);
  A['ig-plugin-new'] = () => openPluginEditor(null);
  A['ig-plugin-import'] = () => openPluginImportModal();
  A['ig-custom-plugin-edit'] = el => {
    const cp = customPlugins().find(x => x.id === el.dataset.id);
    if (cp) openPluginEditor(cp);
  };
  A['ig-custom-plugin-export'] = async el => {
    const id = el.dataset.id;
    const cp = customPlugins().find(x => x.id === id);
    if (!cp) return;
    try {
      const api = igApi();
      const res = api ? await api.exportCustomPlugin(id) : await MH.api.get('/api/custom-plugins/' + enc(id) + '/export');
      downloadJsonFile((cp.name || 'custom-plugin') + '.plugin.json', res);
    } catch (e) {
      if (MH.toast) MH.toast((e && e.message) || '导出插件失败');
    }
  };
  A['ig-custom-plugin-delete'] = el => {
    const cp = customPlugins().find(x => x.id === el.dataset.id);
    if (!cp) return;
    MH.confirm({
      title: '卸载自定义插件「' + (cp.displayName || cp.name) + '」？',
      desc: '将从彗心插件库移除该自定义插件配置；若关联了本地文件夹，磁盘原文件会完整保留。',
      ok: '卸载插件',
      danger: true,
      onOk: async () => {
        const key = 'cplug:' + cp.id;
        if (pending.has(key)) return;
        pending.add(key); run();
        try {
          const api = igApi();
          const res = api ? await api.deleteCustomPlugin(cp.id) : await MH.api.del('/api/custom-plugins/' + enc(cp.id));
          acceptCustomPlugins(res);
          changed();
          if (MH.toast) MH.toast('已卸载插件「' + (cp.displayName || cp.name) + '」', { icon: 'check-circle' });
        } catch (e) {
          if (MH.toast) MH.toast((e && e.message) || '卸载插件失败');
        } finally {
          pending.delete(key); run();
        }
      }
    });
  };

  function openPluginEditor(plugin, opts) {
    opts = opts || {};
    const isEdit = !!(plugin && plugin.id);
    const p = plugin || {};
    const initialIcon = p.icon || '🧩';
    const initialCmds = Array.isArray(p.commands) ? p.commands : [];
    const selectedMcps = new Set(Array.isArray(p.mcpServerNames) ? p.mcpServerNames : []);
    const availableMcps = serverGroups().filter(g => g.available !== false);

    const modeTabs = !isEdit
      ? '<div class="plg-mode-tabs" role="tablist" data-glide="pill" data-glide-key="plg-mode-editor">' +
          '<button class="plg-mode-tab" type="button" role="tab" aria-selected="true" data-pm-tab="form">' + MH.icon('layers') + '<span>表单创建</span></button>' +
          '<button class="plg-mode-tab" type="button" role="tab" aria-selected="false" data-pm-tab="import">' + MH.icon('folder-plus') + '<span>导入目录 / 清单</span></button>' +
        '</div>'
      : '';

    const mcpPickerHtml = availableMcps.length
      ? '<div class="field"><span class="field-label">关联已有 MCP 能力（可选，点击多选）</span>' +
        '<div class="plg-mcp-picker" data-plg-mcps>' +
        availableMcps.slice(0, 24).map(g => {
          const on = selectedMcps.has(g.name);
          return '<button class="plg-mcp-chip" type="button" data-mcp-name="' + esc(g.name) + '" aria-pressed="' + on + '">' +
            MH.icon('plug', 'ic-xs') + '<span>' + esc(friendlyMcpName(g)) + '</span></button>';
        }).join('') +
        '</div></div>'
      : '';

    MH.modal({
      title: isEdit ? '编辑插件 · ' + (p.displayName || p.name) : '新增自定义插件',
      width: 660,
      desc: isEdit ? '修改后立即生效，无需重启服务。' : '自由创建开放式插拔插件，支持自定义 AI 指令、快捷命令、绑定 MCP 或挂载本地目录。',
      body: modeTabs +
        '<form class="plg-modal-form" data-plg-form>' +
          '<div class="plg-form-grid is-icon-row">' +
            '<div class="field"><label class="field-label" for="plg-f-display">插件名称 *</label>' +
              '<input class="input" id="plg-f-display" data-pf="displayName" placeholder="例如：代码安全审计、周报助手" value="' + esc(p.displayName || p.name || '') + '" required></div>' +
            '<div class="field"><label class="field-label" for="plg-f-cat">分类</label>' +
              '<select class="select" id="plg-f-cat" data-pf="category">' +
              PLUGIN_CATEGORIES.map(c => '<option value="' + c.id + '"' + ((p.category || 'custom') === c.id ? ' selected' : '') + '>' + esc(c.label) + '</option>').join('') +
              '</select></div>' +
          '</div>' +
          '<div class="plg-form-grid">' +
            '<div class="field"><label class="field-label" for="plg-f-name">插件标识（英文/slug）</label>' +
              '<input class="input input-mono" id="plg-f-name" data-pf="name" placeholder="留空将根据名称自动生成" value="' + esc(p.name || '') + '" spellcheck="false"></div>' +
            '<div class="field"><label class="field-label" for="plg-f-tags">标签（逗号分隔）</label>' +
              '<input class="input" id="plg-f-tags" data-pf="tags" placeholder="例如：安全, 审计, 团队规范" value="' + esc((p.tags || []).join(', ')) + '"></div>' +
          '</div>' +
          '<div class="field"><label class="field-label" for="plg-f-icon">图标 / Emoji</label>' +
            '<div class="plg-input-with-btn"><input class="input" id="plg-f-icon" data-pf="icon" value="' + esc(initialIcon) + '" style="max-width:92px;text-align:center" maxlength="8">' +
            '<div class="plg-emoji-bar" data-plg-emojis>' +
            PLUGIN_EMOJIS.map(em => '<button class="plg-emoji-btn' + (em === initialIcon ? ' is-on' : '') + '" type="button" data-emoji="' + esc(em) + '" aria-label="图标 ' + esc(em) + '">' + esc(em) + '</button>').join('') +
            '</div></div></div>' +
          '<div class="field"><label class="field-label" for="plg-f-desc">插件描述</label>' +
            '<input class="input" id="plg-f-desc" data-pf="description" placeholder="一句话说明这个插件提供什么能力" value="' + esc(p.description || '') + '"></div>' +
          '<div class="field"><label class="field-label" for="plg-f-inst">指令 / 提示词（Prompt / Instructions）</label>' +
            '<textarea class="textarea" id="plg-f-inst" data-pf="instructions" rows="4" placeholder="写下该插件启用后希望 AI 遵循的规则、工作流步骤或专业上下文…">' + esc(p.instructions || '') + '</textarea></div>' +
          '<div class="field"><label class="field-label" for="plg-f-dir">本地插件目录（可选）</label>' +
            '<div class="plg-input-with-btn"><input class="input input-mono" id="plg-f-dir" data-pf="localDir" placeholder="例如：D:\\Plugins\\my-plugin（可包含 SKILL.md 或脚本）" value="' + esc(p.localDir || '') + '" spellcheck="false">' +
            '<button class="btn btn-secondary btn-sm" type="button" data-plg-browse-dir>' + MH.icon('folder') + '浏览目录</button></div></div>' +
          '<div class="field"><div class="row" style="justify-content:space-between;align-items:center">' +
            '<span class="field-label">快捷命令（可选）</span>' +
            '<button class="btn btn-plain btn-xs" type="button" data-plg-add-cmd>' + MH.icon('plus') + '添加命令</button></div>' +
            '<div class="plg-cmd-builder" data-plg-cmds></div></div>' +
          mcpPickerHtml +
          '<div class="plg-switch-field"><div class="plg-switch-field-copy">' +
            '<span class="plg-switch-field-title">保存后立即插入启用</span>' +
            '<span class="plg-switch-field-desc">启用后立即进入任务能力目录，可在列表随时热插拔开关</span></div>' +
            '<button class="switch plg-switch" type="button" role="switch" data-pf-enabled aria-checked="' + (p.enabled !== false) + '" aria-label="保存后立即启用"></button></div>' +
          '<p class="field-error" role="alert" data-plg-err hidden></p>' +
        '</form>',
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button>' +
        '<button class="btn btn-primary" type="button" data-plg-save>' + (isEdit ? '保存修改' : '立即插入插件') + '</button>',
      onMount: (dlg, close) => {
        const get = k => dlg.querySelector('[data-pf="' + k + '"]');
        const form = dlg.querySelector('[data-plg-form]');
        const saveBtn = dlg.querySelector('[data-plg-save]');
        const errEl = dlg.querySelector('[data-plg-err]');
        const enabledBtn = dlg.querySelector('[data-pf-enabled]');
        const cmdsBox = dlg.querySelector('[data-plg-cmds]');

        const importTab = dlg.querySelector('[data-pm-tab="import"]');
        if (importTab) {
          importTab.addEventListener('click', () => { close(); openPluginImportModal(); });
        }
        if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(dlg, { instant: true });

        // Emoji picker
        const iconInput = get('icon');
        dlg.querySelectorAll('[data-emoji]').forEach(btn => {
          btn.addEventListener('click', () => {
            iconInput.value = btn.dataset.emoji;
            dlg.querySelectorAll('[data-emoji]').forEach(b => b.classList.toggle('is-on', b === btn));
          });
        });

        // Enabled switch
        enabledBtn.addEventListener('click', () => {
          enabledBtn.setAttribute('aria-checked', String(enabledBtn.getAttribute('aria-checked') !== 'true'));
        });

        // MCP multi-select
        dlg.querySelectorAll('[data-mcp-name]').forEach(chip => {
          chip.addEventListener('click', () => {
            const name = chip.dataset.mcpName;
            if (selectedMcps.has(name)) selectedMcps.delete(name);
            else selectedMcps.add(name);
            chip.setAttribute('aria-pressed', String(selectedMcps.has(name)));
          });
        });

        // Commands builder
        function appendCmdRow(cmd) {
          const row = document.createElement('div');
          row.className = 'plg-cmd-row';
          row.innerHTML =
            '<input class="input input-mono" data-c-name placeholder="命令名 如 audit" value="' + esc((cmd && cmd.name) || '') + '" spellcheck="false">' +
            '<input class="input" data-c-desc placeholder="一句话说明" value="' + esc((cmd && cmd.description) || '') + '">' +
            '<button class="icon-btn icon-btn-sm" type="button" data-c-del aria-label="删除命令">' + MH.icon('x') + '</button>' +
            '<input class="input plg-cmd-prompt" data-c-prompt placeholder="命令提示词（可选）" value="' + esc((cmd && cmd.prompt) || '') + '">';
          row.querySelector('[data-c-del]').addEventListener('click', () => row.remove());
          cmdsBox.appendChild(row);
        }
        initialCmds.forEach(appendCmdRow);
        dlg.querySelector('[data-plg-add-cmd]').addEventListener('click', () => appendCmdRow(null));

        // Browse local directory
        const browseBtn = dlg.querySelector('[data-plg-browse-dir]');
        browseBtn.addEventListener('click', async () => {
          browseBtn.disabled = true;
          try {
            const picked = await browseFolderPath('选择本地插件目录');
            if (picked) get('localDir').value = picked;
          } catch (e) {
            errEl.textContent = (e && e.message) || '打开目录选择器失败';
            errEl.hidden = false;
          } finally { browseBtn.disabled = false; }
        });

        let busy = false;
        const submit = async (ev) => {
          if (ev) ev.preventDefault();
          if (busy) return;
          errEl.hidden = true;
          const displayName = get('displayName').value.trim();
          if (!displayName) {
            errEl.textContent = '请填写插件名称';
            errEl.hidden = false;
            get('displayName').focus();
            return;
          }
          const rawName = get('name').value.trim();
          const name = rawName || (isEdit ? p.name : slugifyPluginName(displayName));
          const commands = [];
          cmdsBox.querySelectorAll('.plg-cmd-row').forEach(r => {
            const cn = r.querySelector('[data-c-name]').value.trim();
            if (!cn) return;
            commands.push({
              name: cn,
              description: r.querySelector('[data-c-desc]').value.trim(),
              prompt: r.querySelector('[data-c-prompt]').value.trim()
            });
          });
          const payload = {
            name,
            displayName,
            category: get('category').value || 'custom',
            icon: get('icon').value.trim() || '🧩',
            description: get('description').value.trim(),
            instructions: get('instructions').value.trim(),
            localDir: get('localDir').value.trim(),
            tags: parseCsvList(get('tags').value),
            commands,
            mcpServerNames: Array.from(selectedMcps),
            enabled: enabledBtn.getAttribute('aria-checked') === 'true'
          };
          busy = true; saveBtn.disabled = true;
          try {
            const api = igApi();
            const res = isEdit
              ? (api ? await api.updateCustomPlugin(p.id, payload) : await MH.api.patch('/api/custom-plugins/' + enc(p.id), payload))
              : (api ? await api.createCustomPlugin(payload) : await MH.api.post('/api/custom-plugins', payload));
            acceptCustomPlugins(res);
            close();
            if (!isEdit) { UI.catalog = false; UI.tab = 'plugins'; UI.pluginFilter = ''; }
            changed();
            run();
            if (MH.toast) MH.toast((isEdit ? '已更新插件「' : '已插入插件「') + displayName + '」', { icon: 'check-circle' });
          } catch (e) {
            errEl.textContent = (e && e.message) || '保存插件失败';
            errEl.hidden = false;
          } finally { busy = false; saveBtn.disabled = false; }
        };
        saveBtn.addEventListener('click', submit);
        form.addEventListener('submit', submit);
        if (opts.focusField && get(opts.focusField) && typeof get(opts.focusField).focus === 'function') {
          get(opts.focusField).focus();
        }
        dlg.addEventListener('keydown', ev => {
          if ((ev.ctrlKey || ev.metaKey) && (ev.key === 'Enter' || ev.key.toLowerCase() === 's')) { ev.preventDefault(); submit(); }
        });
      }
    });
  }

  function openPluginImportModal() {
    MH.modal({
      title: '导入本地插件 / JSON 清单',
      width: 640,
      desc: '直接挂载本地插件文件夹（自动识别 plugin.json、manifest.json、package.json、SKILL.md 与 skills/），或导入 JSON 清单文件。',
      body:
        '<div class="plg-mode-tabs" role="tablist" data-glide="pill" data-glide-key="plg-mode-import">' +
          '<button class="plg-mode-tab" type="button" role="tab" aria-selected="true" data-imp-mode="dir">' + MH.icon('folder') + '<span>本地插件目录</span></button>' +
          '<button class="plg-mode-tab" type="button" role="tab" aria-selected="false" data-imp-mode="manifest">' + MH.icon('code') + '<span>JSON 清单导入</span></button>' +
        '</div>' +
        '<form class="plg-modal-form" data-imp-form>' +
          '<div data-imp-pane="dir">' +
            '<div class="field"><label class="field-label" for="plg-imp-dir">本地插件文件夹路径 *</label>' +
              '<div class="plg-input-with-btn"><input class="input input-mono" id="plg-imp-dir" data-imp-dir placeholder="例如：D:\\Plugins\\my-awesome-plugin" spellcheck="false">' +
              '<button class="btn btn-secondary btn-sm" type="button" data-imp-browse-dir>' + MH.icon('folder') + '选择目录</button></div>' +
              '<span class="field-hint">自动读取目录内的 plugin.json / manifest.json / package.json / SKILL.md（不支持软链接；清单 ≤ 512 KiB，SKILL.md ≤ 128 KiB），不修改原文件。</span></div>' +
          '</div>' +
          '<div data-imp-pane="manifest" hidden>' +
            '<div class="field"><div class="row" style="justify-content:space-between;align-items:center">' +
              '<label class="field-label" for="plg-imp-json">插件清单 JSON（plugin.json / manifest.json / 导出文件）*</label>' +
              '<button class="btn btn-plain btn-xs" type="button" data-imp-pick-file>' + MH.icon('file-code') + '选择 .json 文件</button>' +
              '<input type="file" accept=".json,application/json" data-imp-file hidden></div>' +
              '<textarea class="textarea mono" id="plg-imp-json" data-imp-json rows="7" spellcheck="false" placeholder=\'{\n  "name": "my-plugin",\n  "displayName": "我的插件",\n  "description": "插件简介",\n  "instructions": "请按以下规范执行..."\n}\'></textarea>' +
              '<span class="field-hint">纯 JSON 导入不会自动挂载清单中的本地目录，可在创建后点击「编辑」另选；清单上限 512 KiB。</span></div>' +
            '<div class="plg-preview-box" data-imp-preview hidden></div>' +
          '</div>' +
          '<div class="field"><label class="field-label" for="plg-imp-alias">自定义显示名称（可选，留空沿用清单名称）</label>' +
            '<input class="input" id="plg-imp-alias" data-imp-alias placeholder="留空自动读取清单中的名称"></div>' +
          '<div class="plg-switch-field"><div class="plg-switch-field-copy">' +
            '<span class="plg-switch-field-title">导入后立即插入启用</span>' +
            '<span class="plg-switch-field-desc">导入完成即可在任务中使用</span></div>' +
            '<button class="switch plg-switch" type="button" role="switch" data-imp-enabled aria-checked="true" aria-label="导入后立即启用"></button></div>' +
          '<p class="field-error" role="alert" data-imp-err hidden></p>' +
        '</form>',
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button>' +
        '<button class="btn btn-primary" type="button" data-imp-submit>确认导入</button>',
      onMount: (dlg, close) => {
        let mode = 'dir';
        const dirInput = dlg.querySelector('[data-imp-dir]');
        const jsonInput = dlg.querySelector('[data-imp-json]');
        const aliasInput = dlg.querySelector('[data-imp-alias]');
        const fileInput = dlg.querySelector('[data-imp-file]');
        const preview = dlg.querySelector('[data-imp-preview]');
        const errEl = dlg.querySelector('[data-imp-err]');
        const submitBtn = dlg.querySelector('[data-imp-submit]');
        const enabledBtn = dlg.querySelector('[data-imp-enabled]');

        const setMode = (next) => {
          if (mode === next) return;
          const dir = next === 'manifest' ? 1 : -1;
          const bar = dlg.querySelector('.plg-mode-tabs');
          if (bar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(bar);
          mode = next;
          errEl.hidden = true;
          dlg.querySelectorAll('[data-imp-mode]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.impMode === next)));
          const dirPane = dlg.querySelector('[data-imp-pane="dir"]');
          const manifestPane = dlg.querySelector('[data-imp-pane="manifest"]');
          if (dirPane) dirPane.hidden = next !== 'dir';
          if (manifestPane) manifestPane.hidden = next !== 'manifest';
          if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(dlg);
          const nextPane = next === 'dir' ? dirPane : manifestPane;
          if (nextPane && MH.motion && typeof MH.motion.swapPane === 'function') MH.motion.swapPane(nextPane, dir);
          (next === 'dir' ? dirInput : jsonInput).focus();
        };
        dlg.querySelectorAll('[data-imp-mode]').forEach(b => b.addEventListener('click', () => setMode(b.dataset.impMode)));
        if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(dlg, { instant: true });
        enabledBtn.addEventListener('click', () => {
          enabledBtn.setAttribute('aria-checked', String(enabledBtn.getAttribute('aria-checked') !== 'true'));
        });

        const browseBtn = dlg.querySelector('[data-imp-browse-dir]');
        browseBtn.addEventListener('click', async () => {
          browseBtn.disabled = true;
          try {
            const picked = await browseFolderPath('选择包含插件清单或技能的文件夹');
            if (picked) dirInput.value = picked;
          } catch (e) {
            errEl.textContent = (e && e.message) || '打开目录选择器失败';
            errEl.hidden = false;
          } finally { browseBtn.disabled = false; }
        });

        dlg.querySelector('[data-imp-pick-file]').addEventListener('click', () => fileInput.click());
        const refreshPreview = () => {
          const raw = jsonInput.value.trim();
          if (!raw) { preview.hidden = true; return; }
          const byteLen = typeof Blob !== 'undefined' ? new Blob([raw]).size : raw.length;
          if (byteLen > 512 * 1024) {
            preview.className = 'plg-preview-box';
            preview.textContent = '清单体积超过 512 KiB 上限，请精简后再导入';
            preview.hidden = false;
            return;
          }
          try {
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
            const obj = parsed.format === 'huixin-plugin-v1' && parsed.plugin ? parsed.plugin : parsed;
            const title = (obj && (obj.displayName || obj.name)) || '未命名插件';
            const desc = (obj && obj.description) || '';
            const hasLocalDir = !!(obj && typeof obj.localDir === 'string' && obj.localDir.trim());
            preview.className = 'plg-preview-box is-ok';
            preview.innerHTML = '<b>已识别清单：' + esc(title) + '</b>' +
              (desc ? '<span>' + esc(desc) + '</span>' : '') +
              (hasLocalDir ? '<span style="color:var(--wait-text)">提示：纯 JSON 导入不会自动挂载清单中的 localDir，可在导入后点「编辑」另选本地目录。</span>' : '');
            preview.hidden = false;
          } catch (_) {
            preview.className = 'plg-preview-box';
            preview.textContent = 'JSON 格式尚未完整或清单损坏，请检查语法';
            preview.hidden = false;
          }
        };
        jsonInput.addEventListener('input', refreshPreview);
        fileInput.addEventListener('change', () => {
          const file = fileInput.files && fileInput.files[0];
          if (!file || typeof FileReader === 'undefined') return;
          const r = new FileReader();
          r.onload = () => { jsonInput.value = String(r.result || ''); refreshPreview(); };
          r.readAsText(file, 'utf-8');
        });

        let busy = false;
        const submit = async (ev) => {
          if (ev) ev.preventDefault();
          if (busy) return;
          errEl.hidden = true;
          const body = { enabled: enabledBtn.getAttribute('aria-checked') === 'true' };
          if (aliasInput.value.trim()) body.displayName = aliasInput.value.trim();
          if (mode === 'dir') {
            const dir = dirInput.value.trim();
            if (!dir) { errEl.textContent = '请选择或填写本地插件目录路径'; errEl.hidden = false; dirInput.focus(); return; }
            body.dir = dir;
          } else {
            const raw = jsonInput.value.trim();
            if (!raw) { errEl.textContent = '请粘贴或选择 JSON 清单'; errEl.hidden = false; jsonInput.focus(); return; }
            const byteLen = typeof Blob !== 'undefined' ? new Blob([raw]).size : raw.length;
            if (byteLen > 512 * 1024) { errEl.textContent = '插件清单超过 512 KiB 限制，请精简后再导入'; errEl.hidden = false; return; }
            let parsed;
            try { parsed = JSON.parse(raw); } catch (_) { errEl.textContent = 'JSON 清单格式损坏或无效，请核对后重试'; errEl.hidden = false; return; }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { errEl.textContent = '插件清单必须是有效的 JSON 对象'; errEl.hidden = false; return; }
            body.manifest = parsed.format === 'huixin-plugin-v1' && parsed.plugin ? parsed.plugin : parsed;
          }
          busy = true; submitBtn.disabled = true;
          try {
            const api = igApi();
            const res = api ? await api.importCustomPlugin(body) : await MH.api.post('/api/custom-plugins/import', body);
            acceptCustomPlugins(res);
            close();
            UI.catalog = false; UI.tab = 'plugins'; UI.pluginFilter = '';
            changed();
            run();
            const name = (res && res.plugin && (res.plugin.displayName || res.plugin.name)) || '自定义插件';
            if (MH.toast) MH.toast('已导入插件「' + name + '」', { icon: 'check-circle' });
          } catch (e) {
            errEl.textContent = (e && e.message) || '导入插件失败';
            errEl.hidden = false;
          } finally { busy = false; submitBtn.disabled = false; }
        };
        submitBtn.addEventListener('click', submit);
        dlg.querySelector('[data-imp-form]').addEventListener('submit', submit);
        dlg.addEventListener('keydown', ev => {
          if ((ev.ctrlKey || ev.metaKey) && (ev.key === 'Enter' || ev.key.toLowerCase() === 's')) { ev.preventDefault(); submit(); }
        });
      }
    });
  }

  /* ================= 自定义应用软件（桌面软件 + Web 应用）CRUD / 启动 / 扫描 ================= */
  async function toggleCustomApp(id) {
    const app = customApps().find(x => x.id === id);
    if (!app || app.available === false) return;
    const key = 'capp:' + id;
    if (pending.has(key)) return;
    pending.add(key); run();
    const nextEnabled = app.enabled === false;
    try {
      const api = igApi();
      const res = api
        ? await api.updateCustomApp(id, { enabled: nextEnabled })
        : await MH.api.patch('/api/custom-apps/' + enc(id), { enabled: nextEnabled });
      acceptCustomApps(res);
      changed();
      if (MH.toast) MH.toast((nextEnabled ? '已启用应用「' : '已停用应用「') + app.name + '」', { icon: 'check-circle' });
    } catch (e) {
      if (MH.toast) MH.toast((e && e.message) || '切换应用状态失败');
    } finally {
      pending.delete(key); run();
    }
  }

  async function launchCustomApp(id) {
    const app = customApps().find(x => x.id === id);
    if (!app) return;
    if (app.available === false) {
      if (MH.toast) MH.toast('应用路径不可用，请先编辑修复', { icon: 'alert-circle' });
      return;
    }
    if (app.enabled === false) {
      if (MH.toast) MH.toast('应用已停用，启用后可启动', { icon: 'alert-triangle' });
      return;
    }
    const key = 'launch:' + id;
    if (pending.has(key)) return;
    pending.add(key); run();
    try {
      const api = igApi();
      // Web 应用只接受空对象 {} 作为启动体，桌面应用按默认登记参数启动
      const launchBody = {};
      const res = api ? await api.launchCustomApp(id, launchBody) : await MH.api.post('/api/custom-apps/' + enc(id) + '/launch', launchBody);
      if (MH.toast) MH.toast((app.appType === 'desktop' ? '已启动软件「' : '已打开应用「') + app.name + '」' + (res && res.pid ? '（PID ' + res.pid + '）' : ''), { icon: 'check-circle' });
    } catch (e) {
      if (e && e.status === 409) {
        if (MH.toast) MH.toast((e.message || '自定义应用已停用，请先启用后再启动'), { icon: 'alert-triangle' });
        await loadMcp();
      } else {
        if (MH.toast) MH.toast((e && e.message) || '启动应用失败，请检查程序路径、参数或网址');
      }
    } finally {
      pending.delete(key); run();
    }
  }

  A['ig-app-new'] = () => openAppEditor(null);
  A['ig-app-detect'] = () => openAppDetectModal();
  A['ig-custom-app-toggle'] = el => toggleCustomApp(el.dataset.id);
  A['ig-custom-app-launch'] = el => launchCustomApp(el.dataset.id);
  A['ig-custom-app-edit'] = el => {
    const app = customApps().find(x => x.id === el.dataset.id);
    if (app) openAppEditor(app);
  };
  A['ig-custom-app-export'] = async el => {
    const id = el.dataset.id;
    const app = customApps().find(x => x.id === id);
    if (!app) return;
    try {
      const api = igApi();
      const res = api ? await api.exportCustomApp(id) : await MH.api.get('/api/custom-apps/' + enc(id) + '/export');
      downloadJsonFile(slugifyPluginName(app.name) + '.app.json', res);
    } catch (e) {
      if (MH.toast) MH.toast((e && e.message) || '导出应用失败');
    }
  };
  A['ig-custom-app-delete'] = el => {
    const app = customApps().find(x => x.id === el.dataset.id);
    if (!app) return;
    MH.confirm({
      title: '卸载应用「' + app.name + '」？',
      desc: '仅从彗心应用列表移除登记，不会卸载或删除本机已安装的软件程序。',
      ok: '移除应用',
      danger: true,
      onOk: async () => {
        const key = 'capp:' + app.id;
        if (pending.has(key)) return;
        pending.add(key); run();
        try {
          const api = igApi();
          const res = api ? await api.deleteCustomApp(app.id) : await MH.api.del('/api/custom-apps/' + enc(app.id));
          acceptCustomApps(res);
          changed();
          if (MH.toast) MH.toast('已移除应用「' + app.name + '」', { icon: 'check-circle' });
        } catch (e) {
          if (MH.toast) MH.toast((e && e.message) || '移除应用失败');
        } finally {
          pending.delete(key); run();
        }
      }
    });
  };

  function openAppEditor(app, preset) {
    const isEdit = !!(app && app.id);
    const a = app || preset || {};
    const initType = a.appType === 'web' ? 'web' : 'desktop';
    const initIcon = a.icon || (initType === 'desktop' ? '💻' : '🌐');
    const availableMcps = serverGroups().filter(g => g.available !== false);
    const argsStr = Array.isArray(a.args) && a.args.length ? a.args.map(x => /\s/.test(x) ? JSON.stringify(x) : x).join(' ') : '';

    MH.modal({
      title: isEdit ? '编辑应用 · ' + a.name : '新增应用软件 / Web 应用',
      width: 650,
      desc: '添加本机桌面软件（.exe / 脚本）或 Web 应用 / 本地服务，支持在彗心内一键启动并供 AI 感知调用。',
      body:
        '<div class="row" style="justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">' +
          '<div class="plg-mode-tabs" role="tablist" data-glide="pill" data-glide-key="plg-mode-app">' +
            '<button class="plg-mode-tab" type="button" role="tab" aria-selected="' + (initType === 'desktop') + '" data-app-type="desktop">' + MH.icon('monitor') + '<span>本地桌面软件</span></button>' +
            '<button class="plg-mode-tab" type="button" role="tab" aria-selected="' + (initType === 'web') + '" data-app-type="web">' + MH.icon('globe') + '<span>Web 应用 / 本地服务</span></button>' +
          '</div>' +
          (!isEdit ? '<button class="btn btn-plain btn-xs" type="button" data-app-open-detect>' + MH.icon('sparkles') + '自动扫描本机软件</button>' : '') +
        '</div>' +
        '<form class="plg-modal-form" data-app-form>' +
          '<div class="plg-form-grid is-icon-row">' +
            '<div class="field"><label class="field-label" for="app-f-name">应用名称 *</label>' +
              '<input class="input" id="app-f-name" data-af="name" placeholder="例如：VS Code、Blender、本地 ComfyUI" value="' + esc(a.name || '') + '" required></div>' +
            '<div class="field"><label class="field-label" for="app-f-cat">分类</label>' +
              '<select class="select" id="app-f-cat" data-af="category">' +
              APP_TYPE_CATEGORIES.map(c => '<option value="' + c.id + '"' + ((a.category || 'custom') === c.id ? ' selected' : '') + '>' + esc(c.label) + '</option>').join('') +
              '</select></div>' +
          '</div>' +
          '<div class="field"><label class="field-label" for="app-f-icon">图标 / Emoji</label>' +
            '<div class="plg-input-with-btn"><input class="input" id="app-f-icon" data-af="icon" value="' + esc(initIcon) + '" style="max-width:92px;text-align:center" maxlength="8">' +
            '<div class="plg-emoji-bar" data-app-emojis></div></div></div>' +
          '<div class="field"><label class="field-label" for="app-f-desc">应用说明</label>' +
            '<input class="input" id="app-f-desc" data-af="description" placeholder="一句话说明这个软件或服务的用途" value="' + esc(a.description || '') + '"></div>' +
          '<div data-app-pane="desktop"' + (initType !== 'desktop' ? ' hidden' : '') + '>' +
            '<div class="field" style="margin-bottom:12px"><label class="field-label" for="app-f-cmd">可执行文件路径或命令（.exe / .cmd / 命令名）*</label>' +
              '<div class="plg-input-with-btn"><input class="input input-mono" id="app-f-cmd" data-af="command" placeholder="例如：C:\\Program Files\\...\\app.exe 或 code" value="' + esc(a.command || '') + '" spellcheck="false">' +
              '<button class="btn btn-secondary btn-sm" type="button" data-app-browse-exe>' + MH.icon('folder') + '浏览文件</button></div></div>' +
            '<div class="plg-form-grid">' +
              '<div class="field"><label class="field-label" for="app-f-args">启动参数（可选）</label>' +
                '<input class="input input-mono" id="app-f-args" data-af="args" placeholder=\'例如：--new-window 或 ["--port","3000"]\' value="' + esc(argsStr) + '" spellcheck="false"></div>' +
              '<div class="field"><label class="field-label" for="app-f-cwd">工作目录（可选）</label>' +
                '<div class="plg-input-with-btn"><input class="input input-mono" id="app-f-cwd" data-af="cwd" placeholder="留空使用默认目录" value="' + esc(a.cwd || '') + '" spellcheck="false">' +
                '<button class="btn btn-secondary btn-sm" type="button" data-app-browse-cwd>浏览</button></div></div>' +
            '</div>' +
          '</div>' +
          '<div data-app-pane="web"' + (initType !== 'web' ? ' hidden' : '') + '>' +
            '<div class="field"><label class="field-label" for="app-f-url">Web 应用 / 本地服务地址 (HTTP / HTTPS) *</label>' +
              '<input class="input input-mono" id="app-f-url" data-af="url" placeholder="例如：http://127.0.0.1:8188 或 https://app.example.com" value="' + esc(a.url || '') + '" spellcheck="false"></div>' +
          '</div>' +
          '<div class="plg-form-grid">' +
            '<div class="field"><label class="field-label" for="app-f-mode">启动方式</label>' +
              '<select class="select" id="app-f-mode" data-af="launchMode">' +
                '<option value="external"' + ((a.launchMode || 'external') === 'external' ? ' selected' : '') + '>独立窗口 / 默认浏览器打开</option>' +
                '<option value="background"' + (a.launchMode === 'background' ? ' selected' : '') + '>后台运行（桌面工具）</option>' +
                '<option value="embedded"' + (a.launchMode === 'embedded' ? ' selected' : '') + '>内嵌偏好（Web 应用）</option>' +
              '</select></div>' +
            '<div class="field"><label class="field-label" for="app-f-mcp">关联 MCP（可选）</label>' +
              '<select class="select" id="app-f-mcp" data-af="mcpServerName"><option value="">不关联</option>' +
              availableMcps.map(g => '<option value="' + esc(g.name) + '"' + (a.mcpServerName === g.name ? ' selected' : '') + '>' + esc(friendlyMcpName(g)) + '</option>').join('') +
              '</select></div>' +
          '</div>' +
          '<div class="field"><label class="field-label" for="app-f-hint">AI 协作提示（告诉 AI 何时推荐使用或联动该应用）</label>' +
            '<textarea class="textarea" id="app-f-hint" data-af="aiHint" rows="2" placeholder="例如：需要查看 3D 渲染、编辑设计稿或打开本地监控面板时可调用此应用">' + esc(a.aiHint || '') + '</textarea></div>' +
          '<div class="field"><label class="field-label" for="app-f-caps">能力关键词 / 标签（逗号分隔，可选）</label>' +
            '<input class="input" id="app-f-caps" data-af="capabilities" placeholder="例如：代码编辑, 调试, 终端" value="' + esc((a.capabilities || []).join(', ')) + '"></div>' +
          '<div class="plg-switch-field"><div class="plg-switch-field-copy">' +
            '<span class="plg-switch-field-title">保存后立即启用</span>' +
            '<span class="plg-switch-field-desc">启用后立即进入应用列表与 AI 能力摘要，随时可热插拔</span></div>' +
            '<button class="switch plg-switch" type="button" role="switch" data-af-enabled aria-checked="' + (a.enabled !== false) + '" aria-label="保存后立即启用"></button></div>' +
          '<p class="field-error" role="alert" data-app-err hidden></p>' +
        '</form>',
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button>' +
        '<button class="btn btn-primary" type="button" data-app-save>' + (isEdit ? '保存应用' : '添加应用') + '</button>',
      onMount: (dlg, close) => {
        let appType = initType;
        const get = k => dlg.querySelector('[data-af="' + k + '"]');
        const form = dlg.querySelector('[data-app-form]');
        const errEl = dlg.querySelector('[data-app-err]');
        const saveBtn = dlg.querySelector('[data-app-save]');
        const enabledBtn = dlg.querySelector('[data-af-enabled]');
        const emojiBar = dlg.querySelector('[data-app-emojis]');
        const iconInput = get('icon');

        const renderEmojis = () => {
          const list = appType === 'desktop' ? DESKTOP_EMOJIS : WEB_EMOJIS;
          const cur = iconInput.value.trim();
          emojiBar.innerHTML = list.map(em =>
            '<button class="plg-emoji-btn' + (em === cur ? ' is-on' : '') + '" type="button" data-app-emoji="' + esc(em) + '" aria-label="图标 ' + esc(em) + '">' + esc(em) + '</button>'
          ).join('');
          emojiBar.querySelectorAll('[data-app-emoji]').forEach(btn => {
            btn.addEventListener('click', () => {
              iconInput.value = btn.dataset.appEmoji;
              emojiBar.querySelectorAll('[data-app-emoji]').forEach(b => b.classList.toggle('is-on', b === btn));
            });
          });
        };
        renderEmojis();

        const switchType = (next) => {
          if (appType === next) return;
          const dir = next === 'web' ? 1 : -1;
          const bar = dlg.querySelector('.plg-mode-tabs');
          if (bar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(bar);
          appType = next;
          errEl.hidden = true;
          dlg.querySelectorAll('[data-app-type]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.appType === next)));
          const desktopPane = dlg.querySelector('[data-app-pane="desktop"]');
          const webPane = dlg.querySelector('[data-app-pane="web"]');
          if (desktopPane) desktopPane.hidden = next !== 'desktop';
          if (webPane) webPane.hidden = next !== 'web';
          if (iconInput.value === '💻' && next === 'web') iconInput.value = '🌐';
          else if (iconInput.value === '🌐' && next === 'desktop') iconInput.value = '💻';
          renderEmojis();
          if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(dlg);
          const nextPane = next === 'web' ? webPane : desktopPane;
          if (nextPane && MH.motion && typeof MH.motion.swapPane === 'function') MH.motion.swapPane(nextPane, dir);
        };
        dlg.querySelectorAll('[data-app-type]').forEach(b => b.addEventListener('click', () => switchType(b.dataset.appType)));
        if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(dlg, { instant: true });

        const detectLink = dlg.querySelector('[data-app-open-detect]');
        if (detectLink) detectLink.addEventListener('click', () => { close(); openAppDetectModal(); });

        enabledBtn.addEventListener('click', () => {
          enabledBtn.setAttribute('aria-checked', String(enabledBtn.getAttribute('aria-checked') !== 'true'));
        });

        const browseExe = dlg.querySelector('[data-app-browse-exe]');
        browseExe.addEventListener('click', async () => {
          browseExe.disabled = true;
          try {
            const picked = await browseFilePath('选择桌面应用可执行文件', 'exe');
            if (picked) {
              get('command').value = picked;
              if (!get('name').value.trim()) {
                const base = picked.replace(/\\/g, '/').split('/').pop().replace(/\.[^.]+$/, '');
                if (base) get('name').value = base;
              }
            }
          } catch (e) {
            errEl.textContent = (e && e.message) || '打开文件选择器失败';
            errEl.hidden = false;
          } finally { browseExe.disabled = false; }
        });

        const browseCwd = dlg.querySelector('[data-app-browse-cwd]');
        browseCwd.addEventListener('click', async () => {
          browseCwd.disabled = true;
          try {
            const picked = await browseFolderPath('选择应用工作目录');
            if (picked) get('cwd').value = picked;
          } catch (e) {
            errEl.textContent = (e && e.message) || '打开目录选择器失败';
            errEl.hidden = false;
          } finally { browseCwd.disabled = false; }
        });

        let busy = false;
        const submit = async (ev) => {
          if (ev) ev.preventDefault();
          if (busy) return;
          errEl.hidden = true;
          const name = get('name').value.trim();
          if (!name) { errEl.textContent = '请填写应用名称'; errEl.hidden = false; get('name').focus(); return; }
          const payload = {
            name,
            appType,
            category: get('category').value || 'custom',
            icon: iconInput.value.trim() || (appType === 'desktop' ? '💻' : '🌐'),
            description: get('description').value.trim(),
            launchMode: get('launchMode').value || 'external',
            mcpServerName: get('mcpServerName').value || '',
            aiHint: get('aiHint').value.trim(),
            capabilities: parseCsvList(get('capabilities').value),
            enabled: enabledBtn.getAttribute('aria-checked') === 'true'
          };
          if (appType === 'desktop') {
            const cmd = get('command').value.trim();
            if (!cmd) { errEl.textContent = '请填写桌面软件的可执行文件路径或命令'; errEl.hidden = false; get('command').focus(); return; }
            try { payload.args = parseArgsInput(get('args').value); }
            catch (e) { errEl.textContent = e.message; errEl.hidden = false; return; }
            payload.command = cmd;
            payload.cwd = get('cwd').value.trim();
          } else {
            const urlVal = get('url').value.trim();
            let parsedUrl;
            try { parsedUrl = new URL(urlVal); } catch (_) { errEl.textContent = '请填写有效的 HTTP 或 HTTPS 网址'; errEl.hidden = false; get('url').focus(); return; }
            if (!['http:', 'https:'].includes(parsedUrl.protocol)) { errEl.textContent = '仅支持 http:// 或 https:// 地址'; errEl.hidden = false; return; }
            payload.url = urlVal;
          }
          busy = true; saveBtn.disabled = true;
          try {
            const api = igApi();
            const res = isEdit
              ? (api ? await api.updateCustomApp(a.id, payload) : await MH.api.patch('/api/custom-apps/' + enc(a.id), payload))
              : (api ? await api.createCustomApp(payload) : await MH.api.post('/api/custom-apps', payload));
            acceptCustomApps(res);
            close();
            if (!isEdit) { UI.catalog = false; UI.tab = 'apps'; UI.appFilter = ''; }
            changed();
            run();
            if (MH.toast) MH.toast((isEdit ? '已更新应用「' : '已添加应用「') + name + '」', { icon: 'check-circle' });
          } catch (e) {
            errEl.textContent = (e && e.message) || '保存应用失败';
            errEl.hidden = false;
          } finally { busy = false; saveBtn.disabled = false; }
        };
        saveBtn.addEventListener('click', submit);
        form.addEventListener('submit', submit);
        dlg.addEventListener('keydown', ev => {
          if ((ev.ctrlKey || ev.metaKey) && (ev.key === 'Enter' || ev.key.toLowerCase() === 's')) { ev.preventDefault(); submit(); }
        });
      }
    });
  }

  function openAppDetectModal() {
    MH.modal({
      title: '自动发现本机常用软件',
      width: 640,
      desc: '扫描常见 Windows 安装目录中的桌面工具，可一键添加到应用列表或编辑后添加。',
      body: '<div class="plg-detect-list" data-det-list aria-live="polite"><p class="plg-detail-note"><span class="spinner spinner-sm"></span> 正在扫描本机常用软件…</p></div>' +
        '<p class="field-error" role="alert" data-det-err hidden></p>',
      foot: '<button class="btn btn-secondary" type="button" data-det-manual>手动添加其他软件</button>' +
        '<button class="btn btn-primary" type="button" data-close>完成</button>',
      onMount: (dlg, close) => {
        const listEl = dlg.querySelector('[data-det-list]');
        const errEl = dlg.querySelector('[data-det-err]');
        dlg.querySelector('[data-det-manual]').addEventListener('click', () => { close(); openAppEditor(null); });
        let items = [];

        function renderDetected() {
          if (!items.length) {
            listEl.innerHTML = '<p class="plg-detail-note">未自动检测到常见桌面软件，你可以点击左下角「手动添加其他软件」浏览任意 .exe 程序。</p>';
            return;
          }
          listEl.innerHTML = items.map((it, idx) =>
            '<div class="plg-detect-card">' +
              brandIconHtml(it.name, 'app-desktop', 'is-sm', it.icon) +
              '<div class="plg-detect-main">' +
                '<div class="plg-detect-name">' + esc(it.name) + '</div>' +
                '<div class="plg-detect-path">' + esc(it.command) + '</div>' +
              '</div>' +
              '<div class="plg-detect-acts">' +
                (it.alreadyAdded
                  ? '<span class="plg-row-pill is-ok">已添加</span>'
                  : '<button class="btn btn-plain btn-xs" type="button" data-det-edit="' + idx + '">编辑</button>' +
                    '<button class="btn btn-primary btn-xs" type="button" data-det-add="' + idx + '">一键添加</button>') +
              '</div></div>'
          ).join('');
        }

        listEl.addEventListener('click', async ev => {
          const editBtn = ev.target.closest('[data-det-edit]');
          if (editBtn) {
            const it = items[+editBtn.dataset.detEdit];
            if (it) { close(); openAppEditor(null, it); }
            return;
          }
          const addBtn = ev.target.closest('[data-det-add]');
          if (!addBtn || addBtn.disabled) return;
          const idx = +addBtn.dataset.detAdd;
          const it = items[idx];
          if (!it) return;
          addBtn.disabled = true;
          errEl.hidden = true;
          try {
            const api = igApi();
            const payload = {
              name: it.name,
              description: it.description || '',
              category: it.category || 'dev',
              icon: it.icon || '💻',
              appType: 'desktop',
              command: it.command,
              args: it.args || [],
              enabled: true
            };
            const res = api ? await api.createCustomApp(payload) : await MH.api.post('/api/custom-apps', payload);
            acceptCustomApps(res);
            it.alreadyAdded = true;
            renderDetected();
            changed();
            run();
            if (MH.toast) MH.toast('已添加应用「' + it.name + '」', { icon: 'check-circle' });
          } catch (e) {
            errEl.textContent = (e && e.message) || '添加应用失败';
            errEl.hidden = false;
            addBtn.disabled = false;
          }
        });

        (async () => {
          try {
            const api = igApi();
            const res = api ? await api.detectCustomApps() : await MH.api.post('/api/custom-apps/detect', {});
            if (!dlg.isConnected) return;
            items = Array.isArray(res && res.detected) ? res.detected : [];
            renderDetected();
          } catch (e) {
            if (!dlg.isConnected) return;
            listEl.innerHTML = '';
            errEl.textContent = (e && e.message) || '扫描本机软件失败';
            errEl.hidden = false;
          }
        })();
      }
    });
  }

  /* ================= MCP 配置表单、快速配置与 JSON 导入 ================= */
  A['ig-mcp-quick-config'] = el => {
    const g = serverGroups().find(x => x.id === el.dataset.id);
    if (!g || g.builtin) return;
    // 手动托管项必须走带 revision 的 PATCH /api/plugins/:id，禁止误用自动发现配置接口
    if (isManualManagedMcp(g)) {
      editServer(g);
      return;
    }
    const detectedEnvKeys = Array.isArray(g.detectedEnvKeys) ? g.detectedEnvKeys : [];
    const detectedHeaderKeys = Array.isArray(g.detectedHeaderKeys) ? g.detectedHeaderKeys : [];
    const prefilledEnv = Object.assign({}, g.envRefs || {});
    detectedEnvKeys.forEach(k => {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !(k in prefilledEnv)) prefilledEnv[k] = k;
    });
    const prefilledHeaders = Object.assign({}, g.headerRefs || {});
    detectedHeaderKeys.forEach(k => {
      if (!(k in prefilledHeaders)) {
        const stem = (String(g.name || 'MCP') + '_' + k).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
        prefilledHeaders[k] = /^[A-Z_]/.test(stem) ? stem : 'MCP_' + stem;
      }
    });
    const draft = {
      id: g.id,
      name: g.name,
      transport: g.transport || (g.url ? 'http' : 'stdio'),
      command: g.command || '',
      args: Array.isArray(g.args) ? g.args : [],
      url: g.url || '',
      envRefs: prefilledEnv,
      headerRefs: prefilledHeaders
    };
    editServer(draft, { isPreset: true, quickConfigId: g.id, detectedReason: g.reason || '', detectedEnvKeys, detectedHeaderKeys });
  };

  function managedActions(row) {
    if (!row.revision) return '';
    const attr = ' data-id="' + esc(row.id) + '"' + (pending.has('mcp:' + row.id) ? ' disabled' : '');
    const probe = usable(row) && row.enabled !== false && row.transport !== 'sse';
    return (probe ? '<button type="button" class="btn btn-secondary btn-sm" data-action="ig-probe"' + attr + '>测试连接与工具</button>' : '') +
      '<button type="button" class="btn btn-plain btn-sm" data-action="ig-uninstall"' + attr + '>移除登记</button>';
  }

  A['ig-uninstall'] = el => {
    const row = serverGroups().find(g => g.id === el.dataset.id);
    if (!row?.revision || pending.has('mcp:' + row.id)) return;
    MH.confirm({
      title: '移除「' + row.name + '」的插件登记？', ok: '移除登记', danger: true,
      desc: '新任务将无法再选择它。已运行的会话、本机程序、第三方配置与账号授权会保留。',
      onOk: async () => {
        const key = 'mcp:' + row.id;
        if (pending.has(key)) return;
        pending.add(key); run();
        try {
          await MH.api.del('/api/plugins/' + enc(row.id), { revision: row.revision });
          MH.toast('已移除插件登记');
        } catch (e) { MH.toast(e.message || '移除登记失败'); }
        finally {
          try { await loadMcp(); }
          finally { pending.delete(key); run(); }
        }
      }
    });
  };

  A['ig-probe'] = el => {
    const row = serverGroups().find(g => g.id === el.dataset.id);
    if (!row?.revision || !usable(row) || row.enabled === false || pending.has('mcp:' + row.id)) return;
    const local = row.transport === 'stdio';
    const target = local ? JSON.stringify([row.command, ...(row.args || [])]) : row.url;
    const refs = Object.entries((local ? row.envRefs : row.headerRefs) || {}).map(([k, v]) => k + ' ← ' + v);
    const controller = new AbortController();
    MH.modal({
      title: '测试连接 · ' + row.name, width: 570,
      desc: local ? '将以当前用户权限运行程序，可能读写文件或联网。仅支持已安装程序的绝对路径，不运行 npx 等安装命令。' :
        '将连接下方公网 HTTPS 服务，发送所列请求头。请先核对地址与授权范围。',
      body: '<div class="plg-detail-note"><code>' + esc(target) + '</code></div>' +
        '<p class="plg-detail-note">环境变量引用 · ' + esc(refs.join('、') || '无') + '</p>' +
        '<div class="plg-detail-note" data-probe-result role="status">仅握手和读取工具清单，不调用工具。</div>',
      foot: '<button class="btn btn-secondary" data-close type="button">关闭</button>' +
        '<button class="btn btn-primary" data-probe-go type="button">' + (local ? '确认运行并测试' : '确认连接') + '</button>',
      onClose: () => controller.abort(),
      onMount: dlg => {
        const button = dlg.querySelector('[data-probe-go]'), output = dlg.querySelector('[data-probe-result]');
        dlg.querySelector('.modal-foot [data-close]').focus();
        button.addEventListener('click', async () => {
          if (button.disabled) return;
          button.disabled = true;
          output.textContent = '正在连接并读取工具清单…';
          try {
            const result = await MH.api.post('/api/mcp/' + enc(row.id) + '/probe',
              { revision: row.revision, confirm: true }, { signal: controller.signal, timeoutMs: 16000 });
            if (result?.revision !== row.revision || result.id !== row.id || !Array.isArray(result.tools)) throw new Error('探测回执不匹配，请刷新后再试');
            output.textContent = '握手成功 · ' + result.elapsedMs + ' ms · MCP ' + result.version + ' · ' +
              (result.supportsTools ? result.tools.length + ' 个工具' + (result.tools.length ? '　' + result.tools.join('、') : '') : '服务未声明工具能力');
          } catch (e) { output.textContent = e.message || '探测未完成'; }
          finally { button.disabled = false; button.textContent = '重新测试'; }
        });
      }
    });
  };

  function looksSecret(text) {
    return /\b(?:gh[pousr]_|github_pat_|xox[baprs]-|ya29\.|sk-)[\w.-]{8,}/.test(text) ||
      /(?:token|secret|password|passwd|cookie|authorization|api[_-]?key|access[_-]?key)["']?\s*[:=]\s*\S|Bearer\s+\S+|eyJ[\w-]{20,}\.[\w-]{10,}\.[\w-]+|:\/\/[^/\s]+@/i.test(text);
  }

  function parseReferences(value, label, headers) {
    let obj;
    try { obj = JSON.parse(value.trim() || '{}'); } catch (_) { throw new Error(label + '必须是 JSON 对象'); }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(label + '必须是 JSON 对象');
    Object.entries(obj).forEach(([key, ref]) => {
      const validKey = headers ? /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) : /^[A-Za-z_][A-Za-z0-9_]*$/.test(key);
      if (looksSecret(key) || looksSecret(ref) || !validKey || typeof ref !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) {
        throw new Error(label + '只能填写名称到环境变量名称的映射，不能填写密钥值');
      }
    });
    return obj;
  }

  function serverDraft(read) {
    const name = read('name').trim(), transport = read('transport');
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(name) || looksSecret(name) || ['mh_browser', 'huixin_browser', 'mh_web', 'mh_context_evidence', '__proto__', 'constructor', 'prototype'].includes(name)) {
      throw new Error('服务器名称限 100 位字母、数字、连字符和下划线，不能使用内置保留名称或密钥');
    }
    const body = { name, transport };
    if (transport === 'stdio') {
      body.command = read('command').trim();
      if (!body.command) throw new Error('请填写可执行命令或完整路径');
      try { body.args = JSON.parse(read('args').trim() || '[]'); } catch (_) { throw new Error('参数必须是 JSON 字符串数组'); }
      if (!Array.isArray(body.args) || body.args.some((x) => typeof x !== 'string')) throw new Error('参数必须是 JSON 字符串数组');
      if ([body.command, ...body.args].some(x => /[\0\r\n]/.test(x) || looksSecret(x) ||
          /^--?.*(?:token|secret|password|passwd|cookie|authorization|api[-_]?key|access[-_]?key|credential)/i.test(x))) {
        throw new Error('命令或参数可能含凭据，请使用环境变量引用');
      }
      body.envRefs = parseReferences(read('envRefs'), '环境变量引用', false);
    } else if (transport === 'http' || transport === 'sse') {
      body.url = read('url').trim();
      let url;
      try { url = new URL(body.url); } catch (_) { throw new Error('请填写完整的 HTTP 或 HTTPS 地址'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('地址必须使用 HTTP 或 HTTPS，且不能含用户名或密码');
      }
      if (/[\0\r\n]/.test(body.url) || url.search || url.hash || looksSecret(decodeURIComponent(url.href))) {
        throw new Error('地址不能含查询参数、片段或凭据，请使用请求头引用');
      }
      body.headerRefs = parseReferences(read('headerRefs'), '请求头引用', true);
      if (Object.keys(body.headerRefs).length && url.protocol !== 'https:' && !['127.0.0.1', '[::1]'].includes(url.hostname)) {
        throw new Error('远程请求头引用需要 HTTPS');
      }
    } else throw new Error('不支持的传输方式');
    return body;
  }

  function parseJsonMcpSnippet(raw) {
    let parsed;
    try { parsed = JSON.parse(String(raw || '').trim()); } catch (_) { throw new Error('请输入合法的 JSON 配置'); }
    const record = obj => !!obj && typeof obj === 'object' && !Array.isArray(obj);
    if (!record(parsed)) throw new Error('JSON 根必须是对象');
    let name = parsed.name, cfg = parsed;
    if ('mcpServers' in parsed || 'mcp_servers' in parsed) {
      const table = parsed.mcpServers || parsed.mcp_servers;
      if (Object.keys(parsed).length !== 1 || !record(table) || Object.keys(table).length !== 1) {
        throw new Error('请只粘贴一个服务器配置，避免遗漏其他条目');
      }
      [name, cfg] = Object.entries(table)[0];
    }
    const allowed = ['name', 'type', 'transport', 'url', 'serverUrl', 'command', 'args', 'env', 'envRefs', 'headers', 'http_headers', 'headerRefs'];
    if (!record(cfg) || typeof name !== 'string' || cfg.name != null && cfg.name !== name ||
        Object.keys(cfg).some(k => !allowed.includes(k))) throw new Error('未识别的服务器配置，请核对名称及支持的字段');
    const remote = 'url' in cfg || 'serverUrl' in cfg;
    const transport = cfg.transport ?? cfg.type ?? (remote ? 'http' : 'stdio');
    if (('type' in cfg && 'transport' in cfg && cfg.type !== cfg.transport) ||
        (remote ? !['http', 'streamable-http', 'sse'].includes(transport) ||
          ('url' in cfg && 'serverUrl' in cfg) || ['command', 'args', 'env', 'envRefs'].some(k => k in cfg)
          : transport !== 'stdio' || ['headers', 'http_headers', 'headerRefs'].some(k => k in cfg)) ||
        typeof (remote ? cfg.url ?? cfg.serverUrl : cfg.command) !== 'string') throw new Error('传输方式与服务器字段不匹配');
    const rawKeys = (remote ? ['headers', 'http_headers'] : ['env']).filter(k => k in cfg);
    const refsKey = remote ? 'headerRefs' : 'envRefs';
    if (rawKeys.length > 1 || (rawKeys.length && refsKey in cfg)) throw new Error('请只提供一组变量或请求头映射');
    const refs = Object.create(null);
    if (rawKeys.length) {
      const input = cfg[rawKeys[0]];
      if (!record(input)) throw new Error('变量与请求头必须是对象');
      for (const key of Object.keys(input)) {
        const stem = (name + '_' + key).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
        const ref = remote ? (/^[A-Z_]/.test(stem) ? stem : 'MCP_' + stem) : key;
        if (Object.values(refs).includes(ref)) throw new Error('自动生成的引用重名，请手动填写');
        refs[key] = ref;
      }
    }
    const fields = { name, transport: transport === 'streamable-http' ? 'http' : transport,
      command: cfg.command, url: cfg.url ?? cfg.serverUrl,
      args: JSON.stringify('args' in cfg ? cfg.args : []), [refsKey]: JSON.stringify(refsKey in cfg ? cfg[refsKey] : refs) };
    return { draft: serverDraft(key => fields[key]), convertedSecrets: rawKeys.length > 0 };
  }

  function openJsonImportModal() {
    MH.modal({
      title: '粘贴 JSON 快速导入 MCP', width: 600,
      desc: '支持直接粘贴 Claude Desktop、Codex 或 Cursor 格式的 mcpServers JSON；若含明文 env/headers 会自动转为安全环境变量引用供您核对。',
      body: '<div class="field"><label class="field-label" for="plg-json-input">MCP 配置 JSON</label>' +
        '<textarea class="textarea mono" id="plg-json-input" rows="8" spellcheck="false" placeholder=\'{\n  "mcpServers": {\n    "cloudflare": {\n      "url": "https://docs.mcp.cloudflare.com/mcp"\n    }\n  }\n}\'></textarea></div>' +
        '<p class="field-error" role="alert" data-json-err hidden></p>',
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button><button class="btn btn-primary" type="button" data-json-next>解析并核对</button>',
      onMount: (dlg, close) => {
        const input = dlg.querySelector('#plg-json-input');
        const err = dlg.querySelector('[data-json-err]');
        const next = dlg.querySelector('[data-json-next]');
        if (input && input.focus) input.focus();
        next.addEventListener('click', () => {
          err.hidden = true;
          try {
            const parsed = parseJsonMcpSnippet(input.value);
            input.value = '';
            close();
            editServer(parsed.draft, { isPreset: true, convertedSecrets: parsed.convertedSecrets });
          } catch (e) {
            err.textContent = (e && e.message) || 'JSON 解析失败';
            err.hidden = false;
          }
        });
      }
    });
  }
  A['ig-mcp-json'] = () => openJsonImportModal();

  function editServer(server, opts) {
    if (server && server.builtin) return;
    opts = opts || {};
    const isEdit = !!(server && !opts.isPreset);
    const isQuickConfig = !!opts.quickConfigId;
    // Redacted legacy values are not runnable configuration and must not be
    // resubmitted as if they were actual credentials or complete arguments.
    const s = server && server.runtimeBlocked ? { name: server.name, transport: server.transport } : (server || {});
    const field = (id, label, value, textarea) => '<div class="field"><label class="field-label" for="ig-config-' + id + '">' + esc(label) + '</label>' +
      (textarea ? '<textarea class="textarea mono" rows="3"' : '<input class="input" type="text"') + ' id="ig-config-' + id + '" data-config="' + id + '" autocomplete="off" spellcheck="false"' +
      (textarea ? '>' + esc(value || '') + '</textarea>' : ' value="' + esc(value || '') + '">') + '</div>';
    const title = isQuickConfig
      ? '快速配置 MCP · ' + s.name
      : opts.app ? '接入生态应用 · ' + opts.app.name : isEdit ? '配置 MCP · ' + s.name : '添加 MCP 服务器';
    const desc = isQuickConfig
      ? (opts.detectedReason ? '原检测说明：' + opts.detectedReason + '。确认以下启动配置与环境变量引用后保存即可启用。' : '已根据检测到的配置预填，确认启动参数与环境变量引用后保存即可启用。')
      : opts.convertedSecrets
        ? '已从粘贴的 JSON 解析配置，并将明文 env/headers 转为安全环境变量名称引用。请确认后保存。'
        : opts.app
          ? opts.app.setupHint
          : server && server.runtimeBlocked
            ? '原配置含未迁移的认证或高级选项。请重新填写启动配置，并用环境变量引用提供认证信息。'
            : '保存启动配置，发送任务时再选择启用。认证信息只填写环境变量名称，不填写密钥。';
    const pendingRefNotes = [];
    if (isQuickConfig && Array.isArray(opts.detectedEnvKeys) && opts.detectedEnvKeys.length) {
      pendingRefNotes.push('待核对环境变量引用：' + opts.detectedEnvKeys.join('、'));
    }
    if (isQuickConfig && Array.isArray(opts.detectedHeaderKeys) && opts.detectedHeaderKeys.length) {
      pendingRefNotes.push('待核对请求头引用：' + opts.detectedHeaderKeys.join('、'));
    }
    const pendingRefBox = pendingRefNotes.length
      ? '<div class="plg-preview-box">' + pendingRefNotes.map(n => '<span>' + esc(n) + '</span>').join('') +
        '<span>以上引用名来自本地配置文件（含项目 TOML env_vars），请核实环境变量名称并确认保存后才可启用。</span></div>'
      : '';
    MH.modal({
      title, width: 620, desc,
      body: '<form data-ig-config>' + pendingRefBox + field('name', '名称', s.name) +
        '<div class="field"><label class="field-label" for="ig-config-transport">传输方式</label><select class="select" id="ig-config-transport" data-config="transport">' +
        ['stdio', 'http', 'sse'].map((t) => '<option value="' + t + '"' + ((s.transport || 'stdio') === t ? ' selected' : '') + '>' + (t === 'stdio' ? '本地命令（stdio）' : t === 'http' ? 'HTTP' : 'SSE（需智能体支持）') + '</option>').join('') + '</select></div>' +
        '<div data-config-stdio>' + field('command', '可执行命令或完整路径', s.command) + field('args', '参数 · JSON 字符串数组', JSON.stringify(s.args || [], null, 2), true) +
        field('envRefs', '环境变量引用 · 例如 {"API_TOKEN":"MY_MCP_TOKEN"}', JSON.stringify(s.envRefs || {}, null, 2), true) + '</div>' +
        '<div data-config-http>' + field('url', '服务器地址', s.url) + field('headerRefs', '请求头引用 · 例如 {"Authorization":"MY_AUTH_HEADER"}', JSON.stringify(s.headerRefs || {}, null, 2), true) + '</div>' +
        '<p class="st-foot">引用从启动彗心后端的环境中读取，服务器启动时检查是否存在。Authorization 对应的环境变量需包含完整请求头值。</p>' +
        '<p class="field-error" role="alert" data-config-error hidden></p></form>',
      foot: '<button class="btn btn-plain" type="button" data-config-refresh hidden>刷新插件清单</button><button class="btn btn-secondary" type="button" data-close>取消</button><button class="btn btn-primary" type="button" data-config-save>保存配置</button>',
      onMount: (dlg, close) => {
        const get = (key) => dlg.querySelector('[data-config="' + key + '"]');
        const form = dlg.querySelector('[data-ig-config]');
        const save = dlg.querySelector('[data-config-save]'), error = dlg.querySelector('[data-config-error]');
        const refreshBtn = dlg.querySelector('[data-config-refresh]');
        if (isEdit) get('name').readOnly = true;
        if (refreshBtn && typeof refreshBtn.addEventListener === 'function') {
          refreshBtn.addEventListener('click', async () => {
            refreshBtn.disabled = true;
            try { await loadMcp(); close(); MH.toast && MH.toast('已刷新插件清单，请重新打开编辑', { icon: 'check-circle' }); }
            finally { refreshBtn.disabled = false; }
          });
        }
        const switchTransport = (animate) => {
          const local = get('transport').value === 'stdio';
          revealToggle(dlg.querySelector('[data-config-stdio]'), local, animate);
          revealToggle(dlg.querySelector('[data-config-http]'), !local, animate);
        };
        switchTransport(false);
        const isStdio = get('transport').value === 'stdio';
        const firstFocus = (isEdit || isQuickConfig)
          ? (isStdio ? (get('command').value.trim() ? get('envRefs') : get('command')) : (get('url').value.trim() ? get('headerRefs') : get('url')))
          : get('name');
        if (firstFocus && typeof firstFocus.focus === 'function') firstFocus.focus();
        get('transport').addEventListener('change', () => { error.hidden = true; switchTransport(true); });
        if (typeof form.addEventListener === 'function') form.addEventListener('input', () => { if (!error.hidden) error.hidden = true; });
        let busy = false;
        const submit = async (event) => {
          if (event) event.preventDefault();
          if (busy) return;
          error.hidden = true;
          if (refreshBtn) refreshBtn.hidden = true;
          let body;
          try { body = serverDraft((key) => get(key).value); }
          catch (e) { error.textContent = e.message; error.hidden = false; return; }
          busy = true; save.disabled = true;
          try {
            if (isQuickConfig) {
              const api = igApi();
              const res = api
                ? await api.configureMcp(opts.quickConfigId, body)
                : await MH.api.post('/api/library/mcp/' + enc(opts.quickConfigId) + '/configure', body);
              close();
              if (res && res.library) { accept(res.library); changed(); run(); }
              else await loadMcp();
              if (MH.toast) MH.toast('已保存并配置 MCP「' + body.name + '」', { icon: 'check-circle' });
            } else {
              if (isEdit) {
                if (!server.id || !server.revision) throw new Error('请刷新插件清单后再编辑');
                await MH.api.patch('/api/plugins/' + enc(server.id), { revision: server.revision, config: body });
              } else await MH.api.post('/api/plugins/install', body);
              close();
              if (MH.toast) MH.toast('已保存插件配置「' + body.name + '」', { icon: 'check-circle' });
              await loadMcp();
            }
          } catch (e) {
            const msg = (e && e.message) || '保存失败';
            if (e && e.status === 409) {
              error.textContent = isEdit
                ? (msg + '（配置版本已变化或存在冲突，请先刷新插件清单后重新编辑）')
                : msg;
              if (refreshBtn && (isEdit || /刷新|冲突|托管/.test(msg))) refreshBtn.hidden = false;
            } else {
              error.textContent = msg;
            }
            error.hidden = false;
          } finally { busy = false; save.disabled = false; }
        };
        save.addEventListener('click', submit);
        form.addEventListener('submit', submit);
        if (typeof dlg.addEventListener === 'function') dlg.addEventListener('keydown', (ev) => {
          if ((ev.ctrlKey || ev.metaKey) && (ev.key === 'Enter' || ev.key.toLowerCase() === 's')) { ev.preventDefault(); submit(); }
        });
      }
    });
  }
  A['ig-mcp-new'] = () => editServer(null);

  A['ig-resources'] = () => {
    const kinds = { skills: '技能', agents: '角色', prompts: '提示词', mcp: 'MCP 连接引用' };
    const projects = (MH.model.projects || []).filter(p => p.id && !p.archived && !p.trashedAt);
    MH.modal({
      title: '彗心资源库（~/.huixin）', width: 660,
      desc: '默认写入 ~/.huixin（或项目 .huixin）目录，自动兼容读取旧 .mh 资源。',
      body: '<div class="row gap-8" style="margin-bottom:10px">' +
        '<label class="field grow" style="margin:0"><span class="field-label">范围</span><select class="select" data-r-scope><option value="">本机共享</option>' +
        projects.map(p => '<option value="' + esc(p.id) + '">' + esc(p.label || p.path) + '</option>').join('') + '</select></label>' +
        '<label class="field grow" style="margin:0"><span class="field-label">类型</span><select class="select" data-r-kind>' +
        Object.entries(kinds).map(([k, v]) => '<option value="' + k + '">' + v + '</option>').join('') + '</select></label></div>' +
        '<p class="mono t-3" data-r-path></p><p class="st-foot" data-r-default hidden>标识为 default 的提示词会用于每次普通任务。项目内优先使用项目的 default。</p><div data-r-list></div>' +
        '<div data-r-editor hidden><label class="field"><span class="field-label">资源标识</span><input class="input mono" data-r-name placeholder="review-checklist" maxlength="64" spellcheck="false"></label>' +
        '<label class="field"><span class="field-label">文件内容</span><textarea class="textarea mono" rows="9" data-r-content></textarea></label></div>' +
        '<p class="st-foot" role="status" aria-live="polite" data-r-status></p>',
      foot: '<button class="btn btn-plain" data-r-folder>' + (window.mhDesktop?.platform === 'darwin' ? '在 Finder 中打开' : '在资源管理器打开') + '</button>' +
        '<button class="btn btn-secondary" data-r-back hidden>返回列表</button>' +
        '<button class="btn btn-primary" data-r-add>新建资源</button><button class="btn btn-primary" data-r-save hidden>保存文件</button>',
      onMount: dlg => {
        const el = key => dlg.querySelector('[data-r-' + key + ']');
        const scope = el('scope'), kind = el('kind'), status = el('status'), name = el('name'), content = el('content');
        let revision = null, sequence = 0;
        const location = () => scope.value ? { scope: 'project', projectId: scope.value } : { scope: 'user' };
        const query = more => '/api/mh-resources?' + new URLSearchParams(Object.assign(location(), more));
        function edit(item) {
          el('list').hidden = true; el('editor').hidden = false; el('add').hidden = true;
          if (!isReduced() && el('editor').animate) el('editor').animate([{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
          el('back').hidden = false; el('save').hidden = false; scope.disabled = true; kind.disabled = true;
          revision = item?.revision || null;
          name.readOnly = !!item; name.value = item?.name || '';
          content.value = item?.content || (kind.value === 'mcp' ? '{\n  "server": ""\n}' : '');
          content.placeholder = kind.value === 'skills' ? '写下技能的用途和步骤。也可以直接粘贴完整 SKILL.md。' : '填写 Markdown 正文';
          status.textContent = ''; (item ? content : name).focus();
        }
        async function list() {
          const seq = ++sequence;
          revealToggle(el('default'), kind.value === 'prompts', !el('list').hidden);
          const fromEditor = !el('editor').hidden;
          el('editor').hidden = true; el('list').hidden = false; el('add').hidden = false;
          if (fromEditor && !isReduced() && el('list').animate) el('list').animate([{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
          el('back').hidden = true; el('save').hidden = true; scope.disabled = false; kind.disabled = false;
          el('list').replaceChildren(); el('path').textContent = ''; status.textContent = '正在读取资源…';
          try {
            const result = await MH.api.get(query({ kind: kind.value }));
            if (seq !== sequence || !dlg.isConnected) return;
            el('path').textContent = result.root;
            result.items.forEach(item => {
              const button = document.createElement('button');
              button.className = 'btn btn-plain'; button.textContent = item.name;
              button.onclick = async () => {
                const opened = ++sequence; status.textContent = '';
                try {
                  const selected = await MH.api.get(query({ kind: item.kind, name: item.name }));
                  if (opened === sequence && dlg.isConnected) edit(selected.item);
                } catch (err) { if (opened === sequence) status.textContent = err.message; }
              };
              el('list').append(button);
            });
            status.textContent = result.partial ? '目录过大，仅显示部分文件' : result.items.length ? '' : '此范围还没有' + kinds[kind.value];
          } catch (err) { if (seq === sequence) status.textContent = err.message; }
        }
        scope.onchange = kind.onchange = el('back').onclick = list;
        el('add').onclick = () => { sequence++; edit(null); };
        el('folder').onclick = async () => {
          try {
            const result = await MH.api.post('/api/mh-resources/reveal', location());
            const finder = window.mhDesktop?.platform === 'darwin';
            if (!result.launchObserved) throw new Error(finder ? 'Finder 启动未确认' : '资源管理器未确认启动');
            status.textContent = finder ? '已请求 Finder 打开目录' : '已请求资源管理器打开目录';
          } catch (err) { status.textContent = err.message; }
        };
        const saveFile = async () => {
          if (typeof name.removeAttribute === 'function') name.removeAttribute('aria-invalid');
          if (typeof content.removeAttribute === 'function') content.removeAttribute('aria-invalid');
          if (!name.value.trim()) { status.textContent = '请填写资源标识'; if (typeof name.setAttribute === 'function') name.setAttribute('aria-invalid', 'true'); if (typeof name.focus === 'function') name.focus(); return; }
          if (!content.value.trim()) { status.textContent = '请填写文件内容'; if (typeof content.setAttribute === 'function') content.setAttribute('aria-invalid', 'true'); if (typeof content.focus === 'function') content.focus(); return; }
          let body = content.value;
          if (!revision && kind.value === 'skills' && !/^---\r?\n/.test(body)) {
            const description = body.trim().split(/\r?\n/)[0].replace(/^#+\s*/, '').slice(0, 240);
            body = '---\nname: ' + name.value.trim() + '\ndescription: ' + JSON.stringify(description) + '\n---\n\n' + body;
          }
          el('save').disabled = true; el('back').disabled = true; status.textContent = '';
          try {
            await MH.api.post('/api/mh-resources', { ...location(), kind: kind.value, name: name.value.trim(), content: body, expectedRevision: revision });
            MH.emit('resourceFilesChanged');
            if (dlg.isConnected) await list();
          } catch (err) { status.textContent = err.message; }
          finally { el('save').disabled = false; el('back').disabled = false; }
        };
        el('save').onclick = saveFile;
        if (typeof name.addEventListener === 'function') name.addEventListener('input', () => { if (typeof name.removeAttribute === 'function') name.removeAttribute('aria-invalid'); });
        if (typeof content.addEventListener === 'function') content.addEventListener('input', () => { if (typeof content.removeAttribute === 'function') content.removeAttribute('aria-invalid'); });
        if (typeof dlg.addEventListener === 'function') dlg.addEventListener('keydown', (ev) => {
          if (el('editor').hidden || ev.isComposing) return;
          if ((ev.ctrlKey || ev.metaKey) && (ev.key === 'Enter' || ev.key.toLowerCase() === 's')) { ev.preventDefault(); saveFile(); }
          else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); list(); }
        });
        list();
      }
    });
  };

  A['ig-mcp-edit'] = (el) => {
    const id = el && el.dataset && el.dataset.id;
    const name = el && el.dataset && el.dataset.name;
    const server = (id && serverGroups().find(s => s.id === id))
      || D.mcp.imported.find((s) => s.name === name)
      || serverGroups().find((s) => s.name === name && isManualManagedMcp(s));
    if (server) editServer(server);
  };

  function runtimeHtml(result, sid) {
    const labels = {
      not_started: '尚未建立原生连接', loaded: '已读取原生能力', unsupported: '当前智能体不支持查询',
      error: '原生能力读取失败', not_exposed: '当前智能体没有标准目录',
    };
    const state = (result.runtime && result.runtime.state) || result.status;
    const servers = result.mcp && Array.isArray(result.mcp.servers) ? result.mcp.servers : (Array.isArray(result.mcpServers) ? result.mcpServers : []);
    const skills = result.skills && Array.isArray(result.skills.items) ? result.skills.items : (Array.isArray(result.skills) ? result.skills : []);
    const notes = [];
    if (result.message) notes.push(result.message);
    (Array.isArray(result.limitations) ? result.limitations : []).forEach((item) => { if (item && notes.indexOf(item) < 0) notes.push(item); });
    const section = (title, value) => value ? '<p class="t-3">' + esc(title) + '：' + esc(labels[value] || value) + '</p>' : '';
    return '<p><strong>' + esc(labels[state] || '未确认状态') + '</strong></p>' +
      section('MCP', result.mcp && result.mcp.state) + section('技能', result.skills && !Array.isArray(result.skills) && result.skills.state) +
      notes.map((item) => '<p>' + esc(item) + '</p>').join('') +
      (servers.length ? '<div class="st-confirm-sub">原生 MCP 服务器</div><ul>' + servers.map((s) => '<li>' + esc(s.name) + (s.status ? ' · ' + esc(s.status) : '') + (s.toolsError ? '<div class="t-3">' + esc(s.toolsError) + '</div>' : '') + '<div class="t-3">工具：' + esc((Array.isArray(s.tools) ? s.tools : []).join('、') || '未报告可用工具') + '</div></li>').join('') + '</ul>' : '') +
      (skills.length ? '<div class="st-confirm-sub">原生技能清单</div><ul>' + skills.map((s) => '<li>' + esc(s.name) + (s.enabled === false ? ' · 已禁用' : '') + '</li>').join('') + '</ul>' : '') +
      '<p class="t-3">能力清单表示原生连接报告的内容，不代表工具已经成功执行。实际调用与结果请查看<a href="#/task/' + enc(sid) + '">这个任务的执行记录</a>。</p>';
  }

  A['ig-runtime'] = () => {
    const sessions = (MH.model && MH.model.sessions) || [];
    if (!sessions.length) { MH.toast('先创建并运行一个任务，再查看它的原生接入状态'); return; }
    MH.modal({
      title: '查看会话的真实接入状态', width: 640,
      desc: '只查询该任务已有的原生连接，不启动新智能体，也不发送模型请求。',
      body: '<label for="ig-runtime-session">任务</label><select class="select" id="ig-runtime-session">' + sessions.map((s) => '<option value="' + esc(s.id) + '">' + esc(s.title || s.id) + '</option>').join('') + '</select><div data-runtime-result aria-live="polite"></div>',
      foot: '<button class="btn btn-secondary" type="button" data-close>关闭</button><button class="btn btn-primary" type="button" data-runtime-query>读取原生能力</button>',
      onMount: (dlg) => {
        const select = dlg.querySelector('#ig-runtime-session'), output = dlg.querySelector('[data-runtime-result]'), button = dlg.querySelector('[data-runtime-query]');
        let sequence = 0;
        select.addEventListener('change', () => { sequence++; button.disabled = false; output.innerHTML = ''; });
        button.addEventListener('click', async () => {
          const request = ++sequence, sid = select.value;
          button.disabled = true; output.textContent = '正在读取原生连接…';
          try {
            const result = await MH.api.get('/api/sessions/' + enc(sid) + '/integrations');
            if (request === sequence) output.innerHTML = runtimeHtml(result || {}, sid);
          } catch (e) {
            if (request === sequence) output.textContent = (e && e.message) || '原生能力读取失败';
          } finally { if (request === sequence) button.disabled = false; }
        });
      }
    });
  };
})();
