'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'v05');
const CHROME = [
  process.env.MH_CHROME_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && fs.existsSync(p));
const browserOpts = { timeout: 60000, skip: !CHROME && 'Chrome unavailable' };

function loadIntelligentUiVm() {
  const jsSrc = fs.readFileSync(path.join(WEB, 'js', 'intelligent-ui.js'), 'utf8');
  const MH = {
    esc: (s) => String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    icon: (name, cls) => `<svg class="ic ${cls || ''}" data-ic="${name}"></svg>`,
    toast: () => {},
  };
  const sandbox = { window: { MH }, MH, console };
  vm.runInNewContext(jsSrc, sandbox);
  return MH.intelligentUi;
}

const DEMO_CALCULATOR = {
  type: 'calculator',
  id: 'calc_cost',
  title: '月度 API 算力成本估算器',
  subtitle: '拖动参数实时测算不同吞吐档位下的综合成本与缓存节省',
  badge: '实时测算',
  presets: [
    { label: '个人日常', values: { requests: 1200, avgTokens: 2400, cacheHit: 60, tier: 'standard', batch: false } },
    { label: '研发团队', values: { requests: 8500, avgTokens: 4200, cacheHit: 75, tier: 'pro', batch: true } },
    { label: '高并发产线', values: { requests: 25000, avgTokens: 6000, cacheHit: 82, tier: 'enterprise', batch: true } },
  ],
  inputs: [
    { id: 'requests', type: 'slider', label: '日均调用次数', min: 200, max: 30000, step: 100, default: 4000, unit: '次/天' },
    { id: 'avgTokens', type: 'slider', label: '单次平均 Tokens', min: 500, max: 12000, step: 100, default: 3200, unit: 'tok' },
    { id: 'cacheHit', type: 'slider', label: '上下文缓存命中率', min: 0, max: 95, step: 5, default: 65, unit: '%' },
    {
      id: 'tier',
      type: 'select',
      label: '模型档位',
      default: 'pro',
      options: [
        { label: '轻量均衡', value: 'standard', numValue: 1.0 },
        { label: '旗舰推理', value: 'pro', numValue: 2.4 },
        { label: '超长上下文', value: 'enterprise', numValue: 3.6 },
      ],
    },
    { id: 'batch', type: 'toggle', label: '启用异步批处理折扣（-30%）', default: false },
  ],
  outputs: [
    {
      id: 'monthlyCost',
      label: '预估月度费用',
      formula: 'round(requests * 30 * (avgTokens / 1000000) * tier * (1 - cacheHit / 100 * 0.65) * (batch ? 0.7 : 1) * 14.5)',
      format: 'currency',
      prefix: '¥',
      highlight: true,
      note: '已折算缓存命中折扣',
    },
    {
      id: 'effectiveM',
      label: '月度总吞吐',
      formula: 'round(requests * 30 * avgTokens / 1000000, 1)',
      unit: 'M tok',
    },
    {
      id: 'savedCost',
      label: '缓存月省金额',
      formula: 'round(requests * 30 * (avgTokens / 1000000) * tier * (cacheHit / 100 * 0.65) * 14.5)',
      format: 'currency',
      prefix: '¥',
    },
  ],
  breakdown: [
    { label: '推理主干', formula: 'requests * 30 * (avgTokens / 1000000) * tier * (1 - cacheHit / 100 * 0.65) * 10', color: '#c9784e' },
    { label: '缓存热读', formula: 'requests * 30 * (avgTokens / 1000000) * tier * (cacheHit / 100 * 0.35) * 4.5', color: '#5f8570' },
    { label: '缓冲余量', formula: 'requests * 30 * (avgTokens / 1000000) * 1.2', color: '#648096' },
  ],
  actions: [
    {
      label: '按当前配置生成架构预算表',
      intent: 'fill',
      template: '请按日均 {{requests}} 次调用、单次 {{avgTokens}} tok、缓存命中 {{cacheHit}}%、档位 {{tier}}（预估月费 {{monthlyCost}}）输出详细预算与限流方案。',
    },
  ],
};

const DEMO_COMPARE = {
  type: 'compare',
  title: '跨设备协同架构选型对比',
  subtitle: '点击方案卡片切换当前决策，确认后可直接回填给智能体推进设计',
  badge: '3 选 1',
  selected: 'relay',
  options: [
    {
      id: 'lan',
      name: '局域网直连',
      badge: '零部署',
      price: '¥0 / 月',
      summary: '同 Wi-Fi 扫码直连桌面端，数据不出本地网络',
      specs: [{ label: '公网可用', value: '仅同网段' }, { label: '平均延迟', value: '< 15 ms' }],
      pros: ['零云端依赖，开箱即用'],
      cons: ['外出切 5G 后断开'],
    },
    {
      id: 'relay',
      name: '轻量加密云中继',
      badge: '推荐方案',
      price: '低成本弹性',
      recommended: true,
      summary: '本地优先主节点 + 无状态中继转发，兼顾离线排队与外网秒连',
      specs: [{ label: '公网可用', value: '全网络穿透' }, { label: '平均延迟', value: '35 - 70 ms' }],
      pros: ['支持端到端加密载荷', '支持多设备与断线增量续传'],
      cons: ['需要维护轻量中继节点'],
    },
    {
      id: 'fullcloud',
      name: '全云端托管同步',
      badge: '企业级',
      price: '按席位计费',
      summary: '会话、产物与沙箱全量上云，适合强审计多端团队',
      specs: [{ label: '公网可用', value: '全球多活' }, { label: '平均延迟', value: '50 - 90 ms' }],
      pros: ['桌面休眠仍可全功能访问'],
      cons: ['存储与合规成本较高'],
    },
  ],
  actions: [
    {
      label: '采用选中方案并展开协议设计',
      intent: 'fill',
      template: '我决定采用「{{selectedName}}」（{{selectedPrice}}，ID: {{selected}}），请据此输出详细协议与容错设计。',
    },
  ],
};

const DEMO_FORM = {
  type: 'form',
  title: '新版本发布检查参数配置',
  subtitle: '选择本次发版目标与验证策略后一键生成发布执行清单',
  fields: [
    {
      id: 'channel',
      type: 'radio',
      label: '发布通道',
      default: 'stable',
      options: [
        { value: 'stable', label: '正式稳定版', desc: '推送至全量用户自动更新检查' },
        { value: 'beta', label: '公开预览版', desc: '仅标记 Pre-release 供尝鲜验证' },
      ],
    },
    {
      id: 'targets',
      type: 'chips',
      label: '构建产物平台',
      default: ['win-nsis', 'mac-arm64'],
      options: [
        { value: 'win-nsis', label: 'Windows 安装包' },
        { value: 'win-zip', label: 'Windows 便携版' },
        { value: 'mac-arm64', label: 'macOS Apple Silicon' },
      ],
    },
    { id: 'smoke', type: 'toggle', label: '发布前执行真实 Chrome 冒烟验收', default: true },
    { id: 'note', type: 'text', label: '补充发布备注', default: '三层可扩展智能交互界面', placeholder: '输入备注…' },
  ],
  actions: [
    {
      label: '填入发版执行指令',
      intent: 'fill',
      template: '按通道 {{channel_value}}（{{channel}}）构建 [{{targets_values}}]，冒烟={{smoke}}，备注：{{note}}',
    },
  ],
};

const DEMO_STEPS = {
  type: 'steps',
  title: '零 eval 交互引擎渲染链路',
  subtitle: '逐步查看流式解析、安全求值与动作回填的完整数据流',
  items: [
    {
      title: '协议块识别',
      summary: 'Markdown 渲染器拦截 ```ui 代码围栏并校验 JSON 结构',
      detail: '流式阶段展示稳定占位卡片，闭合后无缝挂载交互视图，避免增量补丁闪烁。',
      metrics: [{ label: '解析耗时', value: '< 1 ms' }, { label: '错误降级', value: '源码回退' }],
      code: 'detectVisualKind("ui", raw) -> mount(stage, spec)',
    },
    {
      title: '零 eval 公式求值',
      summary: '递归下降解析器仅允许白名单数值运算与只读变量作用域',
      detail: '屏蔽 __proto__、constructor 与任意函数调用，保证不可信模型输出无法执行代码。',
      metrics: [{ label: '最大嵌套', value: '32 层' }, { label: 'eval 调用', value: '0 次' }],
      code: 'evalFormula("round(requests * tier, 1)", scope)',
    },
    {
      title: '三层扩展与桥接',
      summary: '支持原生组件、自由组合容器与沙箱微应用 SDK 协同回填',
      detail: '严格校验 event.isTrusted，沙箱组件仅开放 fill / prompt / toast 通道并实施 500ms 频控。',
      metrics: [{ label: '安全闸门', value: 'isTrusted' }, { label: '沙箱频控', value: '500 ms' }],
      code: 'window.HuixinUI.fill("已确认微应用参数", "自定义微应用")',
    },
  ],
  actions: [
    {
      label: '针对当前步骤做深度评审',
      intent: 'fill',
      template: '请针对第 {{step}} 步「{{stepTitle}}」做边界安全与性能评审。',
    },
  ],
};

const DEMO_CHECKLIST = {
  type: 'checklist',
  id: 'chk_release',
  title: '上线前交互验收清单',
  subtitle: '勾选已完成核验的项目，进度实时汇总',
  items: [
    { id: 'c1', label: '验证深色黑曜石与浅色瓷白双主题对比度', detail: '正文与数值强调色均保持高可读性', priority: 'P0', checked: true },
    { id: 'c2', label: '确认 0 emoji 与无渐变霓虹发光样式', detail: '所有图标均来自内置线性 SVG 图标库', priority: 'P0', checked: false },
    { id: 'c3', label: '核验三层架构组件与插件注册 API', detail: '10+ 原生组件 / compose 容器 / widget SDK', priority: 'P1', checked: false },
  ],
  actions: [
    {
      label: '汇总当前核验进度',
      intent: 'fill',
      template: '当前已完成 {{checkedCount}}/{{totalCount}} 项核验（已通过：{{checked}}），剩余：{{unchecked}}。',
    },
  ],
};

const DEMO_METRICS = {
  type: 'metrics',
  title: '多引擎交互性能与 Token 开销面板',
  subtitle: '按模式切换查看首屏渲染与系统提示词开销指标',
  tabs: [
    {
      label: '自动模式',
      items: [
        { label: '提示词增量', value: '340', unit: '字符', delta: '极低开销', tone: 'ok' },
        { label: '首卡挂载耗时', value: '2.4', unit: 'ms', delta: '-18% vs iframe', tone: 'up' },
        { label: '流式重排次数', value: '0', unit: '次', delta: '原地保活', tone: 'ok' },
      ],
      note: '适用于所有接入的 Codex / Claude Code / Gemini / Pi 等底层引擎。',
    },
    {
      label: '简洁纯文本',
      items: [
        { label: '提示词增量', value: '0', unit: 'Token', delta: '完全零注入', tone: 'ok' },
        { label: '历史 UI 块', value: '默认折叠', delta: '可一键展开', tone: 'warn' },
        { label: '兼容性', value: '100%', delta: '无损降级', tone: 'up' },
      ],
      note: '关闭自动诱导后，历史消息中的 UI 块仍可随时点击「以交互界面展开」。',
    },
  ],
};

const DEMO_TABLE = {
  type: 'table',
  id: 'tbl_models',
  title: '模型推理延迟与单价基准表',
  subtitle: '支持实时关键词筛选、按类别过滤、点击表头升/降序排列并勾选多行回填',
  filterColumn: 'tier',
  selectable: true,
  columns: [
    { id: 'model', label: '模型名称' },
    { id: 'tier', label: '定位', badge: true },
    { id: 'latency', label: '首字延迟', numeric: true, align: 'right' },
    { id: 'price', label: '百万输入价', numeric: true, align: 'right' },
  ],
  rows: [
    { id: 'm_flash', model: 'Flash-Lite 2.5', tier: '轻量', latency: '210 ms', price: '¥1.2' },
    { id: 'm_pro', model: 'Pro Reasoning 3', tier: '旗舰', latency: '680 ms', price: '¥18.5', selected: true },
    { id: 'm_coder', model: 'Coder Turbo 5', tier: '代码', latency: '390 ms', price: '¥9.0' },
    { id: 'm_mini', model: 'Mini Fast 4', tier: '轻量', latency: '165 ms', price: '¥2.4' },
  ],
  actions: [
    {
      label: '对比已勾选模型并生成路由策略',
      intent: 'fill',
      template: '请基于已勾选的 {{selectedCount}} 个模型（{{selectedRows}}）设计高低负载分层路由策略。',
    },
  ],
};

const DEMO_TIMELINE = {
  type: 'timeline',
  title: '彗心 v0.6 多端协同演进路线图',
  subtitle: '按状态筛选阶段并展开查看详细交付物',
  items: [
    {
      id: 't1',
      time: '阶段 1 · W1',
      title: '三层可扩展交互引擎落地',
      status: 'done',
      summary: '完成 10+ 原生组件、compose 自由组合与 widget SDK',
      detail: '覆盖 calculator、table、timeline、quiz、board、compose 与 window.HuixinUI 沙箱桥接。',
      tags: ['前端引擎', '零 eval'],
    },
    {
      id: 't2',
      time: '阶段 2 · W2',
      title: '移动端加密中继与断点续传',
      status: 'active',
      summary: '升级远程协同协议，实现跨网络毫秒级回执绑定',
      detail: '通过轻量无状态中继与端到端载荷加密，手机端切 5G 仍可实时审批与续写。',
      tags: ['云中继', 'E2E 加密'],
      expanded: true,
    },
    {
      id: 't3',
      time: '阶段 3 · W4',
      title: '插件市场自定义 UI 组件生态',
      status: 'pending',
      summary: '开放 registerType 规范，支持社区发布专属交互块',
      detail: '允许团队按需注册 SQL 预览、电路仿真或财务审计等行业交互卡片。',
      tags: ['插件生态', 'registerType'],
    },
  ],
  actions: [
    {
      label: '推进当前进行中阶段',
      intent: 'fill',
      template: '请细化「{{activeNodes}}」阶段的接口契约与风险清单（当前聚焦：{{selectedNode}}）。',
    },
  ],
};

const DEMO_QUIZ = {
  type: 'quiz',
  title: '前端安全与零 eval 架构速测',
  subtitle: '作答后即时校验并展开解析，支持一键把错题发给 AI 精讲或切换记忆闪卡',
  questions: [
    {
      id: 'q1',
      prompt: '为什么彗心的交互公式引擎禁用 eval() 和 new Function()？',
      tag: '安全基线',
      options: ['避免不可信模型输出导致 XSS 与任意代码执行', '因为浏览器不支持 eval', '为了增加包体积'],
      answer: 0,
      explanation: '模型生成的 JSON 属于不可信输入，采用零 eval 递归下降解析器并隔离原型属性可彻底阻断代码注入。',
    },
    {
      id: 'q2',
      prompt: '沙箱微应用（widget iframe）通过 window.HuixinUI 可以执行哪类最高权限操作？',
      tag: '桥接边界',
      options: ['静默自动向模型发送任意消息', '仅可回填输入框（fill/prompt）或弹轻量提示（toast）', '直接读写本地文件系统'],
      answer: 1,
      explanation: '所有来自沙箱的动作均受 frameId、来源窗口校验与 500ms 频控保护，且绝对禁止绕过用户确认自动发送。',
    },
  ],
  cards: [
    { id: 'fc1', front: 'e.isTrusted 的核心作用是什么？', back: '确保只有真实用户鼠标或键盘点击才可触发回填/发送动作，阻断脚本伪造点击。', hint: '浏览器原生事件只读标志', tag: '事件安全' },
    { id: 'fc2', front: 'compose 容器的递归上限是多少？', back: '最大嵌套深度 4 层、总子节点上限 24 个，防止恶意深层载荷拖垮渲染。', hint: 'MAX_COMPOSE_DEPTH', tag: '防爆栈' },
  ],
  actions: [
    {
      label: '把错题发给 AI 精讲',
      intent: 'fill',
      template: '我本次测验得分 {{score}}，请帮我精讲错题：{{wrongQuestions}}（待复习闪卡：{{reviewCards}}）。',
    },
  ],
};

const DEMO_BOARD = {
  type: 'board',
  id: 'brd_sprint',
  title: '迭代任务优先级看板',
  subtitle: '点击卡片底部箭头即时跨列流转，调整完成后一键同步给智能体',
  columns: [
    {
      id: 'todo',
      title: '待排期',
      items: [
        { id: 'b1', title: '补充插件开发者文档', tag: '文档', detail: '含 registerType 与 HuixinUI SDK 示例' },
        { id: 'b2', title: '表格导出 CSV 快捷键', tag: '体验' },
      ],
    },
    {
      id: 'doing',
      title: '进行中',
      limit: 2,
      items: [
        { id: 'b3', title: '三层可扩展交互引擎验证', tag: 'P0', detail: '覆盖 10+ 原生组件与 compose 组合' },
      ],
    },
    {
      id: 'done',
      title: '已完成',
      items: [
        { id: 'b4', title: '零 eval 表达式求值器', tag: '核心' },
      ],
    },
  ],
  actions: [
    {
      label: '同步最新看板排期',
      intent: 'fill',
      template: '我已调整看板（变更 {{movedCount}} 次），最新状态：{{boardSummary}}。请按此排期继续推进。',
    },
  ],
};

const DEMO_COMPOSE = {
  type: 'compose',
  title: '发布决策综合驾驶舱',
  subtitle: 'Layer 2 自由组合容器：在单张卡片内融合计算器、基准表与检查清单，并统一聚合状态回填',
  badge: 'Compose · Tabs',
  layout: 'tabs',
  state: { project: 'Huixin v0.6' },
  children: [
    { ...DEMO_TABLE, actions: [] },
    { ...DEMO_CHECKLIST, actions: [] },
    { type: 'callout', title: '架构提示', tone: 'ok', text: '切换上方标签页时，已勾选的模型行与验收项状态会完整保留在内存中。' },
  ],
  actions: [
    {
      label: '聚合驾驶舱状态生成方案',
      intent: 'fill',
      template: '【{{project}}】已选模型：{{selectedRows}}（共 {{selectedCount}} 项）；验收完成 {{checkedCount}}/{{totalCount}} 项。请输出最终发布决策。',
    },
  ],
};

const DEMO_WIDGET_BRIDGE = `<style>
  .wb-wrap { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .wb-title { font-weight: 600; font-size: 13px; }
  .wb-sub { font-size: 12px; color: var(--text-2); margin-top: 2px; }
  .wb-acts { display: flex; gap: 6px; flex-wrap: wrap; }
  .wb-btn { border: 1px solid var(--line-strong); background: var(--accent); color: #fff; border-radius: 8px; padding: 6px 11px; font-size: 12px; cursor: pointer; }
  .wb-btn.sec { background: var(--bg-inset); color: var(--text); }
</style>
<div class="wb-wrap">
  <div>
    <div class="wb-title">Layer 3 自由微应用 SDK 验证</div>
    <div class="wb-sub" id="wb-theme">theme:-</div>
  </div>
  <div class="wb-acts">
    <button class="wb-btn" id="wb-fill" type="button">HuixinUI.fill</button>
    <button class="wb-btn sec" id="wb-toast" type="button">HuixinUI.toast</button>
    <button class="wb-btn sec" id="wb-bad-send" type="button">越权 send</button>
    <button class="wb-btn sec" id="wb-bad-spoof" type="button">伪造 frameId</button>
    <button class="wb-btn sec" id="wb-bad-long" type="button">超长文本</button>
  </div>
</div>
<script>
  function syncThemeText() {
    document.getElementById('wb-theme').textContent = 'theme:' + window.HuixinUI.theme;
  }
  syncThemeText();
  window.addEventListener('huixin:themechange', syncThemeText);
  document.getElementById('wb-fill').addEventListener('click', function () {
    window.HuixinUI.fill('来自 Layer 3 微应用的安全回填参数', '算法模拟器');
  });
  document.getElementById('wb-toast').addEventListener('click', function () {
    window.HuixinUI.toast('微应用参数已就绪');
  });
  document.getElementById('wb-bad-send').addEventListener('click', function () {
    parent.postMessage({ type: 'huixin-ui:action', frameId: 'any', action: 'send', text: '越权自动发送' }, '*');
  });
  document.getElementById('wb-bad-spoof').addEventListener('click', function () {
    parent.postMessage({ type: 'huixin-ui:action', frameId: 'mwf_fake_999', action: 'fill', text: '伪造来源' }, '*');
  });
  document.getElementById('wb-bad-long').addEventListener('click', function () {
    window.HuixinUI.fill('A'.repeat(4500));
  });
</script>`;

test('Static guardrails: zero emoji, verified MH.icon names, zero eval/Function, zero CSS gradients/box-shadow, reduced-motion, index.html wired', () => {
  const jsSrc = fs.readFileSync(path.join(WEB, 'js', 'intelligent-ui.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(WEB, 'css', 'intelligent-ui.css'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
  const iconsSrc = fs.readFileSync(path.join(WEB, 'js', 'icons.js'), 'utf8');

  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  assert.equal(emojiRe.test(jsSrc), false, 'intelligent-ui.js must contain zero emoji');
  assert.equal(emojiRe.test(cssSrc), false, 'intelligent-ui.css must contain zero emoji');

  assert.doesNotMatch(jsSrc, /\beval\s*\(/, 'intelligent-ui.js must never call eval()');
  assert.doesNotMatch(jsSrc, /\bnew\s+Function\s*\(/, 'intelligent-ui.js must never call new Function()');

  const iconNames = new Set();
  for (const m of jsSrc.matchAll(/(?:MH\.)?icon\(\s*['"]([a-z0-9-]+)['"]/g)) iconNames.add(m[1]);
  for (const m of jsSrc.matchAll(/icon:\s*['"]([a-z0-9-]+)['"]/g)) iconNames.add(m[1]);
  assert.ok(iconNames.size >= 14, `expected >= 14 verified icon references, got ${iconNames.size}`);
  for (const name of iconNames) {
    const defRe = new RegExp(`(?:^|[\\s,{])(?:'${name}'|"${name}"|${name})\\s*:`);
    assert.ok(defRe.test(iconsSrc), `icon "${name}" must exist in v05/js/icons.js`);
  }

  assert.doesNotMatch(cssSrc, /(?:linear|radial|conic)-gradient\s*\(/i, 'no gradients in intelligent-ui.css');
  assert.doesNotMatch(cssSrc, /box-shadow\s*:/i, 'no neon/box-shadow glow in intelligent-ui.css');
  assert.match(cssSrc, /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/, 'prefers-reduced-motion must be honored');
  assert.match(cssSrc, /\[data-motion="reduced"\]/, 'data-motion="reduced" must be honored');

  assert.match(htmlSrc, /<link\s+rel="stylesheet"\s+href="css\/intelligent-ui\.css">/);
  assert.match(htmlSrc, /<script\s+src="js\/intelligent-ui\.js"\s+defer><\/script>/);
});

test('Unit: zero-eval formula evaluator, all 12 built-in types, compose depth/children caps, and Layer 3 registerType/listTypes', () => {
  const ui = loadIntelligentUiVm();

  // 1. Formula evaluator & security attacks
  assert.equal(ui.evalFormula('2 + 3 * 4', {}), 14);
  assert.equal(ui.evalFormula('(2 + 3) * 4', {}), 20);
  assert.equal(ui.evalFormula('-5 + 12 / 3', {}), -1);
  assert.equal(ui.evalFormula('2 ^ 3 ^ 2', {}), 512);
  assert.equal(ui.evalFormula('17 % 5', {}), 2);
  assert.equal(ui.evalFormula('a > 10 ? b * 2 : b + 1', { a: 15, b: 6 }), 12);
  assert.equal(ui.evalFormula('round(3.14159, 2)', {}), 3.14);
  assert.equal(ui.evalFormula('clamp(120, 0, 100)', {}), 100);
  assert.equal(ui.evalFormula('min(8, max(3, 5)) + floor(2.9) + ceil(1.1) + abs(-4) + sqrt(9)', {}), 16);
  assert.equal(ui.evalFormula('if(x == 0, 42, 99)', { x: 0 }), 42);

  for (const bad of ['10 / 0', '2 + * 3', '__proto__', 'constructor', 'prototype', 'toString()', 'process.exit(1)', 'alert(1)', '1+'.repeat(300) + '1']) {
    assert.ok(Number.isNaN(ui.evalFormula(bad, {})), `unsafe/invalid expression must yield NaN: ${bad}`);
  }

  // 2. parseSpec across all Layer 1 + Layer 2 types & aliases
  assert.equal(ui.parseSpec(JSON.stringify(DEMO_CALCULATOR)).kind, 'calculator');
  assert.equal(ui.parseSpec(JSON.stringify(DEMO_COMPARE)).kind, 'compare');
  assert.equal(ui.parseSpec(JSON.stringify(DEMO_FORM)).kind, 'form');
  assert.equal(ui.parseSpec(JSON.stringify({ ...DEMO_FORM, type: 'decision' })).kind, 'form');
  assert.equal(ui.parseSpec(JSON.stringify(DEMO_STEPS)).kind, 'steps');
  assert.equal(ui.parseSpec(JSON.stringify({ ...DEMO_STEPS, type: 'explorer' })).kind, 'steps');
  assert.equal(ui.parseSpec(JSON.stringify(DEMO_CHECKLIST)).kind, 'checklist');
  assert.equal(ui.parseSpec(JSON.stringify(DEMO_METRICS)).kind, 'metrics');
  assert.equal(ui.parseSpec(JSON.stringify({ ...DEMO_METRICS, type: 'kv' })).kind, 'metrics');
  assert.equal(ui.parseSpec(JSON.stringify(DEMO_TABLE)).kind, 'table');
  assert.equal(ui.parseSpec(JSON.stringify({ ...DEMO_TABLE, type: 'datatable' })).kind, 'table');
  assert.equal(ui.parseSpec(JSON.stringify(DEMO_TIMELINE)).kind, 'timeline');
  assert.equal(ui.parseSpec(JSON.stringify({ ...DEMO_TIMELINE, type: 'roadmap' })).kind, 'timeline');
  assert.equal(ui.parseSpec(JSON.stringify(DEMO_QUIZ)).kind, 'quiz');
  assert.equal(ui.parseSpec(JSON.stringify({ ...DEMO_QUIZ, type: 'flashcards' })).mode, 'flashcard');
  assert.equal(ui.parseSpec(JSON.stringify(DEMO_BOARD)).kind, 'board');
  assert.equal(ui.parseSpec(JSON.stringify({ ...DEMO_BOARD, type: 'kanban' })).kind, 'board');
  assert.equal(ui.parseSpec(JSON.stringify(DEMO_COMPOSE)).kind, 'compose');
  assert.equal(ui.parseSpec('{not valid json'), null);
  assert.equal(ui.parseSpec(JSON.stringify({ type: 'unknown', items: [] })), null);

  // 3. Compose recursion depth cap (MAX_COMPOSE_DEPTH = 4) & children cap (MAX_COMPOSE_CHILDREN = 24)
  let deep = { type: 'callout', text: '底层叶子' };
  for (let i = 0; i < 6; i++) deep = { type: 'compose', title: 'L' + i, children: [deep] };
  const deepParsed = ui.parseSpec(deep);
  assert.equal(deepParsed, null, 'compose nested deeper than maxDepth=4 must be rejected cleanly');

  const wide = {
    type: 'compose',
    title: '超宽容器',
    children: Array.from({ length: 40 }, (_, i) => ({ type: 'callout', text: '条目 ' + i })),
  };
  const wideParsed = ui.parseSpec(wide);
  assert.ok(wideParsed && wideParsed.children.length <= ui.MAX_COMPOSE_CHILDREN, 'compose children capped at MAX_COMPOSE_CHILDREN');

  // 4. Layer 3 Plugin API: registerType / listTypes / unregisterType
  assert.equal(ui.registerType('calculator', { parse: () => ({}), mount: () => {} }), false, 'cannot overwrite built-in type');
  assert.equal(ui.registerType('__proto__', { parse: () => ({}), mount: () => {} }), false, 'cannot register forbidden name');
  const regOk = ui.registerType('countdown', {
    label: '倒计时器',
    icon: 'clock',
    aliases: ['timer'],
    parse: (obj) => (obj.seconds > 0 ? { seconds: Number(obj.seconds) } : null),
    mount: () => ({ getState: () => ({ seconds: '60' }) }),
  });
  assert.equal(regOk, true);
  assert.equal(ui.parseSpec(JSON.stringify({ type: 'timer', seconds: 90 })).kind, 'countdown');
  assert.ok(ui.listTypes().some((t) => t.type === 'countdown' && !t.builtin));
  assert.equal(ui.unregisterType('countdown'), true);
  assert.equal(ui.parseSpec(JSON.stringify({ type: 'timer', seconds: 90 })), null);

  // 5. Template interpolation & output formatting
  assert.equal(
    ui.interpolateTemplate('选择 {{name}}（{{tags}}），忽略 {{__proto__}} 与 {{missing}}', { name: '方案B', tags: ['快速', '稳健'] }),
    '选择 方案B（快速、稳健），忽略  与 '
  );
  assert.equal(ui.formatOutputValue(1234.5, { format: 'currency', prefix: '¥' }), '¥1,234.5');
  assert.equal(ui.formatOutputValue(NaN, { format: 'number' }), '—');
});

async function setupFullAppRoute(page, { origin, session, settings, settingsPatches }) {
  const project = 'D:/Synthetic/HuixinDemo';
  const connections = [
    {
      id: 'codex',
      name: 'Codex',
      enabled: true,
      found: true,
      available: true,
      protocol: 'codex',
      models: ['gpt-5'],
      capabilities: { skills: true, mcp: true, executionModes: ['read-only', 'project', 'full'] },
    },
  ];
  await page.addInitScript(() => {
    try {
      localStorage.setItem('mh.onboarding.v1.done', '1');
      localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'dark', surface: 'cupertino', accent: 'ember', sidebar: 'open' }));
    } catch (_) {}
  });

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(WEB, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      return file.startsWith(WEB + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()
        ? route.fulfill({ path: file })
        : route.fulfill({ status: 404 });
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });

    const key = url.pathname.slice(5);
    const body = req.method() === 'POST' || req.method() === 'PATCH' ? (req.postDataJSON() || {}) : {};
    if (key === 'settings' && req.method() === 'PATCH') {
      Object.assign(settings, body);
      if (settingsPatches) settingsPatches.push(body);
      return route.fulfill({ json: settings });
    }
    if (key === 'settings' && req.method() === 'GET') return route.fulfill({ json: settings });
    if (key === 'health') {
      return route.fulfill({ json: { ok: true, listen: url.host, noModelCalls: true, persistence: { writable: true, status: 'ok', mainGood: true, retryable: false } } });
    }
    if (key === 'persistence') {
      return route.fulfill({ json: { ok: true, writable: true, status: 'ok', mainGood: true, retryable: false } });
    }
    if (key === 'capabilities') {
      return route.fulfill({ json: { spaces: { supported: true, enforced: [] }, nativeCommands: { supported: false } } });
    }
    if (key === 'state') {
      return route.fulfill({
        json: {
          sessions: session ? { [session.id]: session } : {},
          spaces: {},
          tasks: {},
          workflows: {},
          ui: {},
          settings,
          projects: { p1: { id: 'p1', path: project, label: 'HuixinDemo' } },
          connections: { codex: connections[0] },
          engines: connections,
          modelCatalogs: [
            {
              engineId: 'codex',
              project,
              catalogScope: 'engine',
              status: 'ready',
              currentModel: 'gpt-5',
              models: [{ id: 'gpt-5', name: 'GPT-5', supportedEfforts: ['low', 'medium', 'high'] }],
            },
          ],
          prompts: [],
        },
      });
    }
    if (key === 'sessions') return route.fulfill({ json: { sessions: session ? [session] : [] } });
    if (session && key === `sessions/${session.id}` && req.method() === 'GET') return route.fulfill({ json: session });
    if (key === 'spaces') return route.fulfill({ json: { spaces: [] } });
    if (key === 'connections') return route.fulfill({ json: { connections } });
    if (key === 'engines') return route.fulfill({ json: { engines: connections } });
    if (key === 'projects') return route.fulfill({ json: { projects: [{ id: 'p1', path: project, label: 'HuixinDemo' }] } });
    if (key === 'engines/codex/models' || key === 'models') {
      return route.fulfill({
        json: { engine: 'codex', status: 'ready', currentModel: 'gpt-5', models: [{ id: 'gpt-5', name: 'GPT-5', supportedEfforts: ['low', 'medium', 'high'] }] },
      });
    }
    if (key === 'app-update') return route.fulfill({ json: { supported: false, available: false } });
    if (key === 'open-targets') return route.fulfill({ json: { targets: [] } });
    if (key === 'resource-profiles') return route.fulfill({ json: { roles: [], prompts: [] } });
    return route.fulfill({ json: {} });
  });
}

test('Chrome E2E: 3-Layer Intelligent UI (10+ native types, compose tabs/state merge, registerType plugin, HuixinUI widget SDK, streaming & plain mode)', browserOpts, async (t) => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 920 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(10000);

  const origin = 'http://127.0.0.1:46297';
  const settings = {
    theme: 'dark',
    defaultEngine: 'codex',
    defaultProject: 'D:/Synthetic/HuixinDemo',
    defaultExecutionMode: 'project',
    intelligentUiMode: 'auto',
    autoCheckReleaseUpdates: false,
  };
  const agentReply = [
    '已生成三层可扩展交互组件验证套件：',
    '',
    '```ui', JSON.stringify(DEMO_CALCULATOR), '```',
    '```ui', JSON.stringify(DEMO_COMPARE), '```',
    '```ui', JSON.stringify(DEMO_FORM), '```',
    '```ui', JSON.stringify(DEMO_STEPS), '```',
    '```ui', JSON.stringify(DEMO_CHECKLIST), '```',
    '```ui', JSON.stringify(DEMO_METRICS), '```',
    '```ui', JSON.stringify(DEMO_TABLE), '```',
    '```ui', JSON.stringify(DEMO_TIMELINE), '```',
    '```ui', JSON.stringify(DEMO_QUIZ), '```',
    '```ui', JSON.stringify(DEMO_BOARD), '```',
    '```ui', JSON.stringify(DEMO_COMPOSE), '```',
    '```mh-widget', DEMO_WIDGET_BRIDGE, '```',
    '```ui', '{ broken json should fall back cleanly to normal code block', '```',
  ].join('\n\n');

  const session = {
    id: 's_iui_demo_01',
    project: 'D:/Synthetic/HuixinDemo',
    title: '三层智能交互界面端到端验证',
    engine: 'codex',
    model: 'gpt-5',
    effort: 'high',
    executionMode: 'project',
    nativeId: 'nat_iui_01',
    nativeIds: { codex: 'nat_iui_01' },
    rev: 1,
    updatedAt: '2026-12-21T12:00:00.000Z',
    lastActivityAt: '2026-12-21T12:00:00.000Z',
    messages: [
      { id: 'm1', role: 'user', text: '请展示三层可扩展智能交互界面能力' },
      { id: 'm2', role: 'agent', status: 'completed', engine: 'codex', text: agentReply },
    ],
  };

  await setupFullAppRoute(page, { origin, session, settings });
  await page.goto(`${origin}/#/task/${session.id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.cmp-input', { state: 'visible' });
  await page.waitForSelector('.hui-wrap[data-hui-type="calculator"]', { state: 'visible' });

  // Verify top-level cards for all 11 built-in types rendered
  for (const kind of ['calculator', 'compare', 'form', 'steps', 'checklist', 'metrics', 'table', 'timeline', 'quiz', 'board', 'compose']) {
    assert.ok((await page.locator(`.hui-wrap:not(.is-nested)[data-hui-type="${kind}"]`).count()) >= 1, `top-level type "${kind}" must render`);
  }

  // Invalid JSON fell back to code block
  assert.match(await page.locator('.md pre code').last().textContent(), /broken json should fall back/);

  // 1. Calculator: preset + slider live recompute + breakdown + trusted action
  const calc = page.locator('.hui-wrap:not(.is-nested)[data-hui-type="calculator"]').first();
  const initialCost = await calc.locator('[data-hui-out="monthlyCost"] [data-hui-out-val]').textContent();
  await calc.locator('[data-hui-preset]', { hasText: '高并发产线' }).click();
  const highCost = await calc.locator('[data-hui-out="monthlyCost"] [data-hui-out-val]').textContent();
  assert.notEqual(highCost, initialCost, 'preset click recomputes KPI live');
  assert.equal(await calc.locator('.hui-bd-seg').count(), 3);

  await calc.locator('input[data-hui-slider="requests"]').evaluate((el) => {
    el.value = '15000';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.match(await calc.locator('[data-hui-val-for="requests"]').textContent(), /15,000/);
  await calc.locator('[data-hui-act="0"]').click();
  const calcFilled = await page.locator('.cmp-input').inputValue();
  assert.match(calcFilled, /日均 15000 次调用/);
  assert.match(calcFilled, /档位 enterprise/);

  // 2. Compare: select option + untrusted synthetic click BLOCKED + trusted click succeeds
  const comp = page.locator('.hui-wrap:not(.is-nested)[data-hui-type="compare"]').first();
  await comp.locator('[data-hui-opt="lan"]').click();
  assert.equal(await comp.locator('[data-hui-opt="lan"]').getAttribute('aria-checked'), 'true');
  await comp.locator('[data-hui-act="0"]').evaluate((btn) => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  assert.equal(await page.locator('.cmp-input').inputValue(), calcFilled, 'untrusted click MUST be rejected');
  await comp.locator('[data-hui-act="0"]').click();
  assert.match(await page.locator('.cmp-input').inputValue(), /局域网直连.*¥0 \/ 月.*ID: lan/);

  // 3. Form: radio + chips -> action fill
  const form = page.locator('.hui-wrap:not(.is-nested)[data-hui-type="form"]').first();
  await form.locator('[data-hui-radio="channel"][data-hui-val="beta"]').click();
  await form.locator('[data-hui-chip="targets"][data-hui-val="win-zip"]').click();
  await form.locator('[data-hui-act="0"]').click();
  assert.match(await page.locator('.cmp-input').inputValue(), /按通道 beta.*win-zip/);

  // 4. Steps: Next + rail click -> action fill
  const steps = page.locator('.hui-wrap:not(.is-nested)[data-hui-type="steps"]').first();
  await steps.locator('[data-hui-step-dir="1"]').click();
  assert.match(await steps.locator('[data-hui-step-title]').textContent(), /零 eval 公式求值/);
  await steps.locator('[data-hui-step="2"]').click();
  assert.match(await steps.locator('[data-hui-step-title]').textContent(), /三层扩展与桥接/);
  await steps.locator('[data-hui-act="0"]').click();
  assert.match(await page.locator('.cmp-input').inputValue(), /第 3 步「三层扩展与桥接」/);

  // 5. Checklist: toggle row -> progress updates -> action fill
  const chk = page.locator('.hui-wrap:not(.is-nested)[data-hui-type="checklist"]').first();
  assert.match(await chk.locator('[data-hui-chk-stat]').textContent(), /1 \/ 3 已确认/);
  await chk.locator('[data-hui-chk="1"]').click();
  assert.match(await chk.locator('[data-hui-chk-stat]').textContent(), /2 \/ 3 已确认/);
  await chk.locator('[data-hui-act="0"]').click();
  assert.match(await page.locator('.cmp-input').inputValue(), /已完成 2\/3 项核验/);

  // 6. Metrics: tab switch
  const metrics = page.locator('.hui-wrap:not(.is-nested)[data-hui-type="metrics"]').first();
  await metrics.locator('[data-hui-mtab="1"]').click();
  assert.match(await metrics.locator('[data-hui-metrics-panel]').textContent(), /完全零注入/);

  // 7. Table (NEW Layer 1): search + category filter + numeric sort + row select + action fill
  const tbl = page.locator('.hui-wrap:not(.is-nested)[data-hui-type="table"]').first();
  assert.equal(await tbl.locator('tbody tr').count(), 4);
  // Sort by numeric latency ascending -> Mini Fast 4 (165 ms) must come first
  await tbl.locator('[data-hui-tbl-sort="latency"]').click();
  assert.match(await tbl.locator('tbody tr').first().textContent(), /Mini Fast 4/);
  // Click again -> descending -> Pro Reasoning 3 (680 ms) comes first
  await tbl.locator('[data-hui-tbl-sort="latency"]').click();
  assert.match(await tbl.locator('tbody tr').first().textContent(), /Pro Reasoning 3/);
  // Search filter
  await tbl.locator('[data-hui-tbl-search]').fill('Flash');
  assert.equal(await tbl.locator('tbody tr').count(), 1);
  // Select Flash-Lite 2.5 row & clear search -> 2 rows selected (Pro + Flash)
  await tbl.locator('tbody tr[data-hui-tbl-row="m_flash"]').click();
  await tbl.locator('[data-hui-tbl-search]').fill('');
  await tbl.locator('[data-hui-act="0"]').click();
  assert.match(await page.locator('.cmp-input').inputValue(), /已勾选的 2 个模型.*Flash-Lite 2\.5.*Pro Reasoning 3/);

  // 8. Timeline (NEW Layer 1): status filter + drawer expand/collapse
  const tl = page.locator('.hui-wrap:not(.is-nested)[data-hui-type="timeline"]').first();
  assert.equal(await tl.locator('.hui-tl-item').count(), 3);
  await tl.locator('[data-hui-tl-filter="done"]').click();
  assert.equal(await tl.locator('.hui-tl-item').count(), 1);
  await tl.locator('[data-hui-tl-toggle="0"]').click();
  await tl.locator('[data-hui-tl-drawer="0"]').waitFor({ state: 'visible' });
  await tl.locator('[data-hui-tl-filter="all"]').click();
  await tl.locator('[data-hui-act="0"]').click();
  assert.match(await page.locator('.cmp-input').inputValue(), /移动端加密中继与断点续传/);

  // 9. Quiz & Flashcard (NEW Layer 1): answer 1 right + 1 wrong -> explanation reveals -> score updates -> flashcard flip -> action fill
  const quiz = page.locator('.hui-wrap:not(.is-nested)[data-hui-type="quiz"]').first();
  await quiz.locator('[data-hui-quiz-opt="0:0"]').click(); // correct
  await quiz.locator('[data-hui-quiz-opt="1:0"]').click(); // wrong
  assert.match(await quiz.locator('[data-hui-quiz-score]').textContent(), /1 \/ 2 正确 · 已答 2 \/ 2/);
  assert.equal(await quiz.locator('[data-hui-quiz-exp="0"]').isVisible(), true);
  assert.equal(await quiz.locator('[data-hui-quiz-exp="1"]').isVisible(), true);
  // Switch to Flashcard mode, flip & mark review
  await quiz.locator('[data-hui-qmode="flashcard"]').click();
  await quiz.locator('[data-hui-fc-flip]').click();
  assert.match(await quiz.locator('.hui-fc-text').textContent(), /只有真实用户鼠标或键盘点击/);
  await quiz.locator('[data-hui-fc-rate="review"]').click();
  await quiz.locator('[data-hui-act="0"]').click();
  const quizFilled = await page.locator('.cmp-input').inputValue();
  assert.match(quizFilled, /得分 1 \/ 2/);
  assert.match(quizFilled, /window\.HuixinUI/);
  assert.match(quizFilled, /e\.isTrusted/);

  // 10. Board (NEW Layer 1): move card across columns + live count + action fill
  const board = page.locator('.hui-wrap:not(.is-nested)[data-hui-type="board"]').first();
  await board.locator('[data-hui-bcol="todo"] [data-hui-bmove="b1"]').click();
  assert.equal(await board.locator('[data-hui-bcol="doing"] [data-hui-bcard="b1"]').count(), 1, 'card moved from todo to doing');
  await board.locator('[data-hui-act="0"]').click();
  assert.match(await page.locator('.cmp-input').inputValue(), /变更 1 次.*进行中\(2\)/);

  // 11. Layer 2 Compose Container: switch tabs while preserving child state & aggregate across children into top-level action
  const compCard = page.locator('.hui-wrap:not(.is-nested)[data-hui-type="compose"]').first();
  // Select an extra row in tab 0 (table)
  await compCard.locator('[data-hui-cpanel="0"] tbody tr[data-hui-tbl-row="m_coder"]').click();
  // Switch to tab 1 (checklist) and check item 1
  await compCard.locator('[data-hui-ctab="1"]').click();
  await compCard.locator('[data-hui-cpanel="1"] [data-hui-chk="1"]').click();
  // Switch to tab 2 (callout) -> switch back to tab 0 -> previously selected row still selected!
  await compCard.locator('[data-hui-ctab="2"]').click();
  assert.match(await compCard.locator('[data-hui-cpanel="2"]').textContent(), /完整保留在内存中/);
  await compCard.locator(':scope > [data-hui-content] > .hui-body > .hui-actions [data-hui-act="0"]').click();
  const composeFilled = await page.locator('.cmp-input').inputValue();
  assert.match(composeFilled, /【Huixin v0\.6】/);
  assert.match(composeFilled, /Coder Turbo 5/);
  assert.match(composeFilled, /验收完成 2\/3 项/);

  // 12. Layer 3 Plugin Extensibility in real Chrome (registerType + mount)
  const pluginMounted = await page.evaluate(() => {
    window.MH.intelligentUi.registerType('status-badge', {
      label: '插件状态卡',
      icon: 'sparkles',
      parse: (obj) => (obj.status ? { status: String(obj.status) } : null),
      mount: (host, spec, h) => {
        host.innerHTML = '<div class="hui-body"><div data-plugin-status>' + h.esc(spec.status) + '</div></div>';
        return { getState: () => ({ status: spec.status }) };
      },
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const ok = window.MH.intelligentUi.mount(host, JSON.stringify({ type: 'status-badge', title: '第三方扩展', status: 'PLUGIN_OK' }));
    const txt = host.querySelector('[data-plugin-status]')?.textContent || '';
    host.remove();
    window.MH.intelligentUi.unregisterType('status-badge');
    return { ok, txt };
  });
  assert.equal(pluginMounted.ok, true);
  assert.equal(pluginMounted.txt, 'PLUGIN_OK');

  // 13. Layer 3 Sandboxed Widget SDK (window.HuixinUI.fill + toast + theme + strict security rejection)
  const widgetFrame = page.frameLocator('.miv-card[data-miv-kind="widget"] iframe.miv-frame');
  await widgetFrame.locator('#wb-fill').waitFor({ state: 'visible' });
  assert.match(await widgetFrame.locator('#wb-theme').textContent(), /theme:dark/);
  await widgetFrame.locator('#wb-fill').click();
  await page.waitForFunction(() => document.querySelector('.cmp-input').value === '来自 Layer 3 微应用的安全回填参数');

  // Disallowed send / spoofed frameId / >4000 chars / <500ms burst MUST be ignored
  await widgetFrame.locator('#wb-bad-send').click();
  await widgetFrame.locator('#wb-bad-spoof').click();
  await widgetFrame.locator('#wb-bad-long').click();
  await page.waitForTimeout(120);
  assert.equal(await page.locator('.cmp-input').inputValue(), '来自 Layer 3 微应用的安全回填参数');

  // 14. UI/Code toggle + Expand modal
  const firstUiCard = page.locator('.miv-card[data-miv-kind="ui"]').first();
  await firstUiCard.locator('[data-action="miv-mode"][data-mode="code"]').click();
  assert.equal(await firstUiCard.locator('.miv-src').isVisible(), true);
  await firstUiCard.locator('[data-action="miv-mode"][data-mode="preview"]').click();
  assert.equal(await firstUiCard.locator('.miv-stage').isVisible(), true);
  await firstUiCard.locator('[data-action="miv-expand"]').click();
  await page.locator('.miv-expand-modal').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.miv-expand-modal').count(), 0);

  // 15. Streaming stability + Plain mode collapse & 1-click expand
  const streamResult = await page.evaluate((calcSpec) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const json = JSON.stringify(calcSpec);
    MH.md.patchDom(host, '测算结果如下：\n\n```ui\n' + json.slice(0, 60));
    const hasStreaming = Boolean(host.querySelector('.miv-card.is-streaming'));
    MH.md.patchDom(host, '测算结果如下：\n\n```ui\n' + json + '\n```');
    const cardRef = host.querySelector('.miv-card[data-miv-kind="ui"]');
    MH.md.patchDom(host, '测算结果如下：\n\n```ui\n' + json + '\n```\n\n追加说明文字，卡片不应重挂载。');
    const sameNode = host.querySelector('.miv-card[data-miv-kind="ui"]') === cardRef;

    MH.model.settings.intelligentUiMode = 'plain';
    const plainHost = document.createElement('div');
    document.body.appendChild(plainHost);
    MH.md.patchDom(plainHost, '```ui\n' + json + '\n```');
    const plainCard = plainHost.querySelector('.miv-card[data-miv-kind="ui"][data-miv-mode="code"]');
    const codeVisibleInPlain = plainCard ? !plainCard.querySelector('.miv-src').hidden : false;
    const expandBtn = plainCard ? plainCard.querySelector('.miv-plain-expand') : null;
    if (expandBtn) expandBtn.click();
    const expandedToInteractive = plainCard
      ? !plainCard.querySelector('.miv-stage').hidden && Boolean(plainCard.querySelector('.miv-mode-seg')) && Boolean(plainCard.querySelector('.hui-wrap[data-hui-type="calculator"]'))
      : false;

    host.remove();
    plainHost.remove();
    MH.model.settings.intelligentUiMode = 'auto';
    return { hasStreaming, sameNode, codeVisibleInPlain, expandedToInteractive };
  }, DEMO_CALCULATOR);

  assert.equal(streamResult.hasStreaming, true);
  assert.equal(streamResult.sameNode, true);
  assert.equal(streamResult.codeVisibleInPlain, true);
  assert.equal(streamResult.expandedToInteractive, true);

  // 16. Light Porcelain theme sync (including sandboxed widget window.HuixinUI.theme!)
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await page.waitForFunction(() => {
    const f = document.querySelector('.miv-card[data-miv-kind="widget"] iframe.miv-frame');
    return Boolean(f);
  });
  await page.waitForTimeout(100);
  assert.match(await widgetFrame.locator('#wb-theme').textContent(), /theme:light/);
  assert.deepEqual(errors, [], 'zero page errors across all 3 layers & Dark/Light themes');
});

test('Chrome E2E: Settings -> 通用 renders 3-mode Intelligent UI selector and persists via PATCH /api/settings', browserOpts, async (t) => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(10000);

  const origin = 'http://127.0.0.1:46298';
  const settings = {
    theme: 'dark',
    intelligentUiMode: 'auto',
    autoCheckReleaseUpdates: false,
  };
  const settingsPatches = [];

  await setupFullAppRoute(page, { origin, session: null, settings, settingsPatches });
  await page.goto(`${origin}/#/settings/general`, { waitUntil: 'domcontentloaded' });

  const autoBtn = page.locator('button[data-action="st-intelligent-ui"][data-value="auto"]');
  const onDemandBtn = page.locator('button[data-action="st-intelligent-ui"][data-value="on_demand"]');
  const plainBtn = page.locator('button[data-action="st-intelligent-ui"][data-value="plain"]');

  await autoBtn.waitFor({ state: 'visible' });
  assert.equal(await autoBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(await onDemandBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(await plainBtn.getAttribute('aria-pressed'), 'false');

  await onDemandBtn.click();
  await page.waitForFunction(() => document.querySelector('button[data-action="st-intelligent-ui"][data-value="on_demand"]')?.getAttribute('aria-pressed') === 'true');
  assert.deepEqual(settingsPatches.at(-1), { intelligentUiMode: 'on_demand' });

  await plainBtn.click();
  await page.waitForFunction(() => document.querySelector('button[data-action="st-intelligent-ui"][data-value="plain"]')?.getAttribute('aria-pressed') === 'true');
  assert.deepEqual(settingsPatches.at(-1), { intelligentUiMode: 'plain' });
  assert.equal(await page.evaluate(() => window.MH.model.settings.intelligentUiMode), 'plain');

  assert.deepEqual(errors, [], 'zero page errors on Settings -> 通用');
});
