// 测试与黄金截图用的固定数据。

import 'package:mh_remote/core/models.dart';

final fixtureNow = DateTime(2026, 10, 24, 15, 30);
DateTime ago(Duration d) => fixtureNow.subtract(d);

const _sessionsJson = <Map<String, dynamic>>[
  {
    'id': 's_auth', 'title': '登录接口补超时测试', 'project': {'id': 'p_web', 'label': 'huixin-web'}, 'engine': 'codex', 'model': 'gpt-5.5',
    'status': 'waiting', 'preview': '准备运行 npm test -- auth，需要你允许一次命令执行。', 'pending': {'approvals': 1, 'inputs': 0, 'interactions': 0},
    'generation': 'gen_auth_1', 'rev': 8,
  },
  {
    'id': 's_docs', 'title': '整理部署文档的中文版', 'project': {'id': 'p_docs', 'label': 'docs-site'}, 'engine': 'claude', 'model': 'claude-opus',
    'status': 'running', 'preview': '正在把 README 第三节翻译成中文，并统一术语表。', 'pending': {'approvals': 0, 'inputs': 0, 'interactions': 0},
    'generation': 'gen_docs_1', 'rev': 21,
  },
  {
    'id': 's_form', 'title': '发布前检查清单', 'project': {'id': 'p_web', 'label': 'huixin-web'}, 'engine': 'gemini', 'model': 'gemini-3-pro',
    'status': 'waiting', 'preview': 'release-helper 需要你确认发布渠道。', 'pending': {'approvals': 0, 'inputs': 0, 'interactions': 1},
    'generation': 'gen_form_1', 'rev': 3,
  },
  {
    'id': 's_ci', 'title': '修复 CI 上偶发的快照测试', 'project': {'id': 'p_web', 'label': 'huixin-web'}, 'engine': 'grok', 'model': 'grok-5',
    'status': 'failed', 'preview': '测试在第 3 次重试后仍失败：时区差异导致快照不一致。', 'pending': {'approvals': 0, 'inputs': 0, 'interactions': 0},
    'generation': 'gen_ci_1', 'rev': 5,
  },
  {
    'id': 's_bench', 'title': '对比三种缓存策略的基准', 'project': {'id': 'p_lab', 'label': 'scratch'}, 'engine': 'kimi', 'model': 'kimi-k3',
    'status': 'idle', 'preview': 'LRU 在热点数据下命中率最高，但内存占用多 18%。', 'pending': {'approvals': 0, 'inputs': 0, 'interactions': 0},
    'generation': 'gen_bench_1', 'rev': 12,
  },
  {
    'id': 's_icons', 'title': '更新应用图标尺寸', 'project': {'id': 'p_web', 'label': 'huixin-web'}, 'engine': 'qwen', 'model': 'qwen3-coder',
    'status': 'idle', 'preview': '已生成 48、72、96、144、192 五档图标。', 'pending': {'approvals': 0, 'inputs': 0, 'interactions': 0},
    'generation': 'gen_icons_1', 'rev': 2,
  },
  {
    'id': 's_team_grp', 'title': '移动端双端联调攻坚', 'project': {'id': 'p_web', 'label': 'huixin-web'}, 'engine': 'antigravity', 'model': 'gemini-carbon',
    'status': 'idle', 'preview': '后端 219 项回归通过，交接前端接入局域网直连与工作台。', 'pending': {'approvals': 0, 'inputs': 0, 'interactions': 0},
    'generation': 'gen_team_1', 'rev': 14, 'spaceId': 'sp_fullstack', 'sessionKind': 'group',
  },
];

const _minutesAgo = [3, 1, 12, 47, 180, 1500, 2];

List<SessionSummary> fixtureSummaries() => [
      for (var i = 0; i < _sessionsJson.length; i++)
        SessionSummary.fromJson({
          ..._sessionsJson[i],
          'lastActivityAt': ago(Duration(minutes: _minutesAgo[i])).toUtc().toIso8601String(),
          if (_sessionsJson[i]['id'] == 's_docs') 'runStartedAt': ago(const Duration(minutes: 6, seconds: 18)).toUtc().toIso8601String(),
          if (_sessionsJson[i]['id'] == 's_auth') 'approvalRequestedAt': ago(const Duration(minutes: 3, seconds: 10)).toUtc().toIso8601String(),
        }),
    ];

WorkspaceData fixtureWorkspace(ProtocolMode mode, {bool online = true}) {
  final sessions = fixtureSummaries();
  final details = fixtureSessions();
  return WorkspaceData(
    mode: mode,
    device: DeviceStatus(online: online, lastSeen: ago(const Duration(seconds: 4)), lastSyncAt: ago(const Duration(seconds: 4)), name: mode == ProtocolMode.v2 ? '工作电脑' : null),
    sessions: mode == ProtocolMode.v1 ? sessions.take(4).toList() : sessions,
    running: mode == ProtocolMode.v2 ? [RunningItem('s_docs', 'claude', ago(const Duration(minutes: 6)))] : const [],
    queued: 0,
    freshFor: mode == ProtocolMode.v1 ? const Duration(seconds: 12) : null,
    v1Sessions: mode == ProtocolMode.v1 ? details : const {},
    attention: [
      AttentionItem(kind: 'approval', sessionId: 's_auth', title: '登录接口补超时测试', detail: 'npm test -- auth', at: ago(const Duration(minutes: 3))),
      AttentionItem(kind: 'interaction', sessionId: 's_form', title: '发布前检查清单', at: ago(const Duration(minutes: 12))),
      if (mode == ProtocolMode.v2) AttentionItem(kind: 'failed', sessionId: 's_ci', title: '修复 CI 上偶发的快照测试', at: ago(const Duration(minutes: 47))),
    ],
  );
}

const _diff = '''@@ -12,9 +12,22 @@ describe('auth', () => {
   it('logs in', async () => {
     const res = await login(user);
     expect(res.ok).toBe(true);
   });
+
+  it('times out after 5s', async () => {
+    vi.useFakeTimers();
+    const pending = login(user, { timeoutMs: 5000 });
+    vi.advanceTimersByTime(5001);
+    await expect(pending).rejects.toThrow('timeout');
+  });
-  // TODO: timeout
 });''';

const _agentText = '''我先看了一下现有的登录测试，发现超时分支完全没有覆盖。计划如下：

1. 在 `auth.test.ts` 里加一个**超时用例**，用假计时器避免真实等待；
2. 把 `login()` 的超时参数改成可注入；
3. 跑一遍 `auth` 相关测试。

已经改好的部分：

```ts
export async function login(user: User, { timeoutMs = 8000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort('timeout'), timeoutMs);
  try {
    return await post('/api/login', user, { signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}
```

接下来要运行测试命令，需要你允许一次。''';

Map<String, SessionDetail> fixtureSessions() {
  final s = {for (final x in fixtureSummaries()) x.id: x};
  return {
    's_auth': SessionDetail(
      summary: s['s_auth']!,
      executionMode: 'project',
      effort: 'high',
      hasMore: true,
      messages: [
        ChatMessage(id: 'u1', role: 'user', text: '给登录接口补上超时测试，跑一遍并告诉我结果。', createdAt: ago(const Duration(minutes: 9))),
        ChatMessage.fromJson({
          'id': 'a1',
          'role': 'agent',
          'engine': 'codex',
          'status': 'running',
          'createdAt': ago(const Duration(minutes: 8)).toUtc().toIso8601String(),
          'text': _agentText,
          'execution': {
            'plan': [
              {'step': '阅读现有登录测试', 'status': 'completed'},
              {'step': '补充超时用例', 'status': 'completed'},
              {'step': '运行 auth 测试', 'status': 'in_progress'},
            ],
            'items': [
              {'id': 'j1', 'type': 'commandExecution', 'status': 'completed', 'command': 'rg -n "timeout" src/auth', 'exitCode': 0, 'output': 'src/auth/login.ts:14:  // TODO: timeout\n'},
              {
                'id': 'j2', 'type': 'fileChange', 'status': 'completed', 'title': '修改 2 个文件',
                'files': [
                  {'path': 'src/auth/auth.test.ts', 'kind': 'update', 'added': 7, 'removed': 1, 'diff': _diff},
                  {'path': 'src/auth/login.ts', 'kind': 'update', 'added': 9, 'removed': 3, 'diff': '@@ -1,4 +1,10 @@\n-export async function login(user) {\n+export async function login(user, { timeoutMs = 8000 } = {}) {\n+  const ctl = new AbortController();'},
                ],
              },
            ],
            'thoughts': '超时逻辑写死在函数里，测试只能真实等待。先把超时改成参数，再用假计时器。',
          },
          'approvals': [
            {
              'id': 'ap1', 'status': 'pending', 'command': 'npm test -- auth', 'reason': '运行测试需要执行命令。', 'action': '执行命令',
              'requiresDesktop': false, 'decisions': ['allow_once', 'allow_session', 'reject'], 'nativeOptions': [],
              'approvalRequestedAt': ago(const Duration(minutes: 3, seconds: 10)).toUtc().toIso8601String(),
            },
          ],
          'contextUsage': {
            'usedTokens': 42000,
            'capacityTokens': 200000,
            'source': 'codex_last_usage',
            'estimated': false,
            'capacitySource': 'engine_reported',
            'capacityVerified': true,
            'unavailable': false,
          },
        }),
      ],
    ),
    's_docs': SessionDetail(
      summary: s['s_docs']!,
      executionMode: 'read-only',
      messages: [
        ChatMessage(id: 'u1', role: 'user', text: '把部署文档翻成中文，术语保持一致。', createdAt: ago(const Duration(minutes: 7))),
        ChatMessage.fromJson({
          'id': 'a1', 'role': 'agent', 'engine': 'claude', 'status': 'running',
          'text': '正在处理第三节“反向代理”。已统一的术语：\n\n| 英文 | 中文 |\n| --- | --- |\n| reverse proxy | 反向代理 |\n| origin | 源站 |',
          'createdAt': ago(const Duration(minutes: 1)).toUtc().toIso8601String(),
          'startedAt': ago(const Duration(minutes: 6, seconds: 18)).toUtc().toIso8601String(),
          'execution': {
            'plan': [{'step': '翻译第三节', 'status': 'in_progress'}],
            'items': [
              {'id': 'j_int', 'type': 'commandExecution', 'status': 'failed', 'interrupted': true, 'command': 'node scripts/check-links.js'},
            ],
            'thoughts': '',
          },
          'contextUsage': {
            'usedTokens': 18500,
            'capacityTokens': 200000,
            'source': 'pi_sdk_estimate',
            'estimated': true,
            'capacitySource': 'mh_fallback',
            'capacityVerified': false,
            'unavailable': false,
          },
        }),
      ],
    ),
    's_form': SessionDetail(
      summary: s['s_form']!,
      executionMode: 'project',
      messages: [
        ChatMessage(id: 'u1', role: 'user', text: '按清单准备发布。', createdAt: ago(const Duration(minutes: 20))),
        ChatMessage.fromJson({
          'id': 'a1', 'role': 'agent', 'engine': 'gemini', 'status': 'waiting', 'text': '清单前四项都已通过。发布前需要你确认渠道和通知人。',
          'createdAt': ago(const Duration(minutes: 12)).toUtc().toIso8601String(),
          'interactionRequests': [
            {
              'id': 'f1', 'kind': 'mcpForm', 'status': 'pending', 'serverName': 'release-helper', 'message': '请选择本次发布的渠道。', 'requiresDesktop': false,
              'requestedSchema': {
                'type': 'object', 'additionalProperties': false, 'required': ['channel'],
                'properties': {
                  'channel': {'type': 'string', 'title': '发布渠道', 'enum': ['stable', 'beta'], 'enumNames': ['正式版', '测试版']},
                  'notify': {'type': 'boolean', 'title': '通知订阅者'},
                  'note': {'type': 'string', 'title': '备注', 'maxLength': 200, 'description': '会写进发布记录'},
                },
              },
            },
          ],
          'approvals': [
            {'id': 'ap9', 'status': 'pending', 'command': 'git push --force origin release', 'reason': '强制推送需要在电脑上确认。', 'requiresDesktop': true, 'decisions': ['allow_once', 'reject']},
          ],
        }),
      ],
    ),
    's_ci': SessionDetail(summary: s['s_ci']!, messages: [
      ChatMessage(id: 'a1', role: 'agent', engine: 'grok', status: 'failed', text: '测试在第 3 次重试后仍失败。', createdAt: ago(const Duration(minutes: 47))),
    ]),
    's_bench': SessionDetail(summary: s['s_bench']!, messages: const []),
    's_icons': SessionDetail(summary: s['s_icons']!, messages: const []),
    's_team_grp': SessionDetail(
      summary: s['s_team_grp']!,
      executionMode: 'project',
      memberModels: const {
        'm_front01': MemberModelOverride(model: 'gemini-carbon', effort: 'high'),
        'm_back002': MemberModelOverride(model: 'gpt-5.5', effort: 'medium'),
      },
      messages: [
        ChatMessage(id: 'tu1', role: 'user', text: '按最新远控协议接入局域网直连、团队成员模型切换和只读工作台。', createdAt: ago(const Duration(minutes: 5))),
        ChatMessage(id: 'ta1', role: 'agent', engine: 'antigravity', status: 'completed', text: '已接入扫码证书指纹固定、成员模型条与只读工作台卡片。', createdAt: ago(const Duration(minutes: 2))),
      ],
    ),
  };
}

const fixtureMeta = RemoteMeta(
  projects: [ProjectRef('p_web', 'huixin-web'), ProjectRef('p_docs', 'docs-site'), ProjectRef('p_lab', 'scratch')],
  engines: [
    EngineOption('antigravity', 'Antigravity', true, [
      ModelOption('gemini-carbon', 'Gemini Carbon', ['low', 'medium', 'high', 'max']),
      ModelOption('gemini-neon', 'Gemini Neon', ['low', 'medium', 'high', 'max']),
      ModelOption('claude-opus-55', 'Claude Opus 5.5', ['low', 'medium', 'high']),
    ]),
    EngineOption('codex', 'Codex', true, [
      ModelOption('gpt-5.5', 'GPT-5.5', ['low', 'medium', 'high']),
      ModelOption('gpt-5.5-mini', 'GPT-5.5 mini', ['low', 'medium']),
    ]),
    EngineOption('claude', 'Claude Code', true, [
      ModelOption('claude-opus', 'Opus', ['medium', 'high']),
    ]),
    EngineOption('gemini', 'Gemini CLI', true, [
      ModelOption('gemini-3-pro', 'Gemini 3 Pro', []),
    ]),
    EngineOption('grok', 'Grok', false, []),
  ],
  defaults: MetaDefaults(engine: 'codex', model: 'gpt-5.5', effort: 'high', executionMode: 'project'),
  teams: [
    RemoteTeam('t_dev', '彗心多端研发组', [
      RemoteTeamStep('antigravity', '前端统筹'),
      RemoteTeamStep('codex', '后端排障审查'),
      RemoteTeamStep('claude', '架构规划'),
    ]),
  ],
  spaces: [
    RemoteSpace(
      id: 'sp_fullstack',
      name: '全栈攻坚小组',
      color: '#B84A27',
      mode: 'relay',
      revision: 3,
      members: [
        RemoteSpaceMember(id: 'm_front01', name: 'Antigravity', duty: '前端统筹兜底', engine: 'antigravity', model: 'gemini-carbon', effort: 'high', status: 'running'),
        RemoteSpaceMember(id: 'm_back002', name: 'Codex', duty: '后端排障审查', engine: 'codex', model: 'gpt-5.5', effort: 'high', status: 'idle'),
        RemoteSpaceMember(id: 'm_arch003', name: 'Claude', duty: '架构方案评审', engine: 'claude', model: 'claude-opus', effort: 'medium', status: 'waiting'),
      ],
    ),
  ],
);

final fixtureWorkbench = RemoteWorkbench(
  available: true,
  capturedAt: ago(const Duration(seconds: 12)),
  quota: WorkbenchQuota(
    fetchedAt: ago(const Duration(minutes: 2)),
    accounts: [
      WorkbenchQuotaAccount(
        engine: 'codex',
        available: true,
        fetchedAt: ago(const Duration(minutes: 2)),
        windows: [
          WorkbenchQuotaWindow(kind: 'primary', usedPercent: 28, remainingPercent: 72, windowDurationMins: 300, resetsAt: fixtureNow.add(const Duration(hours: 2))),
          WorkbenchQuotaWindow(kind: 'secondary', usedPercent: 45, remainingPercent: 55, windowDurationMins: 10080),
        ],
      ),
      WorkbenchQuotaAccount(
        engine: 'antigravity',
        available: true,
        fetchedAt: ago(const Duration(minutes: 3)),
        windows: [
          WorkbenchQuotaWindow(kind: 'primary', usedPercent: 18, remainingPercent: 82, windowDurationMins: 300),
        ],
      ),
    ],
  ),
  schedules: [
    WorkbenchSchedule(
      id: 'sch_morning01_a1b2c3',
      enabled: true,
      schedule: const WorkbenchScheduleSpec(kind: 'daily', time: '09:00'),
      nextRunAt: DateTime(2026, 10, 25, 9, 0),
      lastRun: WorkbenchScheduleLastRun(at: DateTime(2026, 10, 24, 9, 0), status: 'completed'),
    ),
    WorkbenchSchedule(
      id: 'sch_hourly02_d4e5f6',
      enabled: true,
      schedule: const WorkbenchScheduleSpec(kind: 'interval', everyMinutes: 60),
      nextRunAt: fixtureNow.add(const Duration(minutes: 30)),
      lastRun: WorkbenchScheduleLastRun(at: ago(const Duration(minutes: 30)), status: 'completed'),
    ),
  ],
  memory: const WorkbenchMemory(pendingCount: 3, approvedCount: 14),
  skills: const WorkbenchResourceCounts(total: 18, enabled: 15, missing: 0, blocked: 0, conflicts: 0),
  mcp: const WorkbenchResourceCounts(total: 6, enabled: 5, missing: 1, blocked: 0, conflicts: 0),
);
