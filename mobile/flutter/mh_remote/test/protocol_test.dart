import 'package:flutter_test/flutter_test.dart';
import 'package:mh_remote/core/models.dart';
import 'package:mh_remote/core/pinned_http.dart';
import 'package:mh_remote/core/protocol.dart';
import 'package:mh_remote/state/providers.dart';

void main() {
  group('协议探测', () {
    test('404 → v1', () => expect(modeFromProbe(404, {'error': 'not_found'}), ProtocolMode.v1));
    test('200 → v2', () => expect(modeFromProbe(200, {}), ProtocolMode.v2));
    test('401 且 error 是对象 → v2', () => expect(modeFromProbe(401, {'error': {'code': 'app_revoked'}}), ProtocolMode.v2));
    test('401 且 error 是字符串（v1 未登录） → v1', () => expect(modeFromProbe(401, {'error': 'unauthorized'}), ProtocolMode.v1));
    test('其他状态无法判断', () {
      expect(modeFromProbe(500, null), isNull);
      expect(modeFromProbe(403, {'error': 'invalid_host'}), isNull);
    });
  });

  group('配对码', () {
    test('自动大写并去掉分隔符', () => expect(normalizePairingInput('abcd-efgh 23'), 'ABCDEFGH23'));
    test('去掉容易混淆的 I O 0 1', () => expect(normalizePairingInput('IO01ABC'), 'ABC'));
    test('最多 10 位', () => expect(normalizePairingInput('ABCDEFGHJKLMNP'), 'ABCDEFGHJK'));
    test('粘贴整段说明文字也能识别', () => expect(normalizePairingInput('配对码：K7MQ-4XRT-2P'), 'K7MQ4XRT2P'));
    test('格式校验', () {
      expect(isValidPairingCode('K7MQ4XRT2P'), isTrue);
      expect(isValidPairingCode('K7MQ4XRT2'), isFalse);
      expect(isValidPairingCode('K7MQ4XRT2I'), isFalse);
    });
  });

  group('服务器地址', () {
    test('省略协议时补 https 并只保留 origin', () {
      expect(normalizeServerUrl('remote.example.com/mobile/', allowInsecureLocal: false).toString(), 'https://remote.example.com');
    });
    test('保留非默认端口', () {
      expect(normalizeServerUrl('https://r.example.com:8443', allowInsecureLocal: false).toString(), 'https://r.example.com:8443');
    });
    test('正式构建拒绝 http', () {
      expect(() => normalizeServerUrl('http://127.0.0.1:9000', allowInsecureLocal: false), throwsA(isA<ServerUrlError>()));
    });
    test('调试构建只允许本机与模拟器回环 http', () {
      expect(normalizeServerUrl('http://127.0.0.1:9000', allowInsecureLocal: true).toString(), 'http://127.0.0.1:9000');
      expect(normalizeServerUrl('http://10.0.2.2:9000', allowInsecureLocal: true).toString(), 'http://10.0.2.2:9000');
      expect(() => normalizeServerUrl('http://192.168.1.5:9000', allowInsecureLocal: true), throwsA(isA<ServerUrlError>()));
    });
    test('拒绝带用户名的地址', () {
      expect(() => normalizeServerUrl('https://u:p@r.example.com', allowInsecureLocal: false), throwsA(isA<ServerUrlError>()));
    });
  });

  group('v1 新鲜度（照抄网页 snapshotLifetime）', () {
    final received = DateTime.utc(2026, 10, 24, 7, 0, 0);
    test('刚收到：剩 15 秒', () => expect(snapshotLifetime(received, received), const Duration(seconds: 15)));
    test('5 秒前：剩 10 秒', () => expect(snapshotLifetime(received, received.add(const Duration(seconds: 5))), const Duration(seconds: 10)));
    test('满 15 秒即过期', () => expect(snapshotLifetime(received, received.add(const Duration(seconds: 15))), Duration.zero));
    test('HTTP Date 整秒误差：服务器时间早 0.8 秒仍按 15 秒算', () {
      expect(snapshotLifetime(received, received.subtract(const Duration(milliseconds: 800))), const Duration(seconds: 15));
    });
    test('时钟偏差超过 1 秒视为不新鲜', () {
      expect(snapshotLifetime(received, received.subtract(const Duration(milliseconds: 1500))), Duration.zero);
    });
    test('缺少时间视为不新鲜', () {
      expect(snapshotLifetime(null, received), Duration.zero);
      expect(snapshotLifetime(received, null), Duration.zero);
    });
    test('解析 HTTP Date', () {
      expect(parseHttpDate('Sat, 24 Oct 2026 07:00:05 GMT'), DateTime.utc(2026, 10, 24, 7, 0, 5));
      expect(parseHttpDate('garbage'), isNull);
    });
    test('写操作开关：离线、网络错误、过期都只读', () {
      final now = DateTime(2026, 10, 24, 15);
      WorkspaceState s(bool online, {DateTime? until, bool net = false}) => WorkspaceState(
            data: WorkspaceData(mode: ProtocolMode.v1, device: DeviceStatus(online: online), sessions: const []),
            loading: false,
            freshUntil: until,
            networkError: net,
          );
      expect(workspaceWritable(s(true, until: now.add(const Duration(seconds: 3))), now), isTrue);
      expect(workspaceWritable(s(true, until: now.subtract(const Duration(milliseconds: 1))), now), isFalse);
      expect(workspaceWritable(s(false, until: now.add(const Duration(seconds: 3))), now), isFalse);
      expect(workspaceWritable(s(true, until: now.add(const Duration(seconds: 3)), net: true), now), isFalse);
    });
  });

  group('回执状态机', () {
    test('中文显示', () {
      expect(ReceiptStatus.values.map((s) => s.label).toList(), ['排队中', '正在送达', '已送达', '未执行', '已过期', '结果未知']);
    });
    test('未知状态字符串归为 unknown', () => expect(parseReceiptStatus('weird'), ReceiptStatus.unknown));
    test('queued → leased → succeeded', () {
      var s = ReceiptStatus.queued;
      s = advanceReceipt(s, ReceiptStatus.leased);
      expect(s, ReceiptStatus.leased);
      s = advanceReceipt(s, ReceiptStatus.succeeded);
      expect(s, ReceiptStatus.succeeded);
    });
    test('终态不再变化', () {
      for (final t in [ReceiptStatus.succeeded, ReceiptStatus.failed, ReceiptStatus.expired, ReceiptStatus.unknown]) {
        for (final n in ReceiptStatus.values) {
          expect(advanceReceipt(t, n), t);
        }
      }
    });
    test('leased 不会退回 queued', () => expect(advanceReceipt(ReceiptStatus.leased, ReceiptStatus.queued), ReceiptStatus.leased));
    test('unknown 的提示要求核对', () => expect(ReceiptStatus.unknown.hint, '结果未知，请核对后再操作。'));
  });

  group('MCP 表单子集', () {
    const base = {'type': 'object', 'properties': {'value': {'type': 'string'}}, 'required': ['value']};
    Map<String, dynamic> withProp(Map<String, dynamic> p) => {...base, 'properties': {'value': p}};

    test('支持的子集', () {
      expect(mobileSchemaSupported(base), isTrue);
      expect(
          mobileSchemaSupported({
            'type': 'object',
            'additionalProperties': false,
            'required': ['value', 'count'],
            'properties': {
              'value': {'type': 'string', 'minLength': 2, 'maxLength': 8, 'enum': ['yes', 'no']},
              'count': {'type': 'integer', 'minimum': 1, 'maximum': 4},
              'flags': {'type': 'array', 'items': {'type': 'string', 'enum': ['a', 'b']}, 'minItems': 1, 'maxItems': 2},
              'ok': {'type': 'boolean'},
            },
          }),
          isTrue);
    });
    test('与服务器测试相同的不支持约束', () {
      final unsupported = <Map<String, dynamic>>[
        {...base, 'allOf': [{}]},
        {...base, r'$ref': '#/a'},
        withProp({'type': 'string', 'pattern': '^yes\$'}),
        withProp({'type': 'string', 'allOf': [{'minLength': 3}]}),
        withProp({'type': 'string', r'$ref': '#/a'}),
        withProp({'type': 'integer', 'multipleOf': 2}),
        withProp({'type': 'string', 'oneOf': [{'const': 'yes'}]}),
        {...base, 'additionalProperties': true},
      ];
      for (final s in unsupported) {
        expect(mobileSchemaSupported(s), isFalse, reason: '$s');
      }
    });
    test('其他非法情况', () {
      expect(mobileSchemaSupported(null), isFalse);
      expect(mobileSchemaSupported({'type': 'array'}), isFalse);
      expect(mobileSchemaSupported({...base, 'required': ['missing']}), isFalse);
      expect(mobileSchemaSupported(withProp({'type': 'object'})), isFalse);
      expect(mobileSchemaSupported(withProp({'type': 'string', 'format': 'hostname'})), isFalse);
      expect(mobileSchemaSupported(withProp({'type': 'string', 'minLength': 5, 'maxLength': 2})), isFalse);
      expect(mobileSchemaSupported(withProp({'type': 'array', 'items': {'type': 'number'}})), isFalse);
      expect(mobileSchemaSupported({'type': 'object', 'properties': {for (var i = 0; i < 51; i++) 'f$i': {'type': 'string'}}}), isFalse);
      expect(mobileSchemaSupported({'type': 'object', 'properties': {'__proto__': {'type': 'string'}}}), isFalse);
    });
    test('与 JS 一致：显式 null 算“存在”，整数值的小数算计数', () {
      for (final k in ['minLength', 'title', 'format', 'enum']) {
        expect(mobileSchemaSupported(withProp({'type': 'string', k: null})), isFalse, reason: k);
      }
      expect(mobileSchemaSupported({...base, 'required': null}), isFalse);
      expect(mobileSchemaSupported({...base, 'additionalProperties': null}), isFalse);
      expect(mobileSchemaSupported(withProp({'type': 'string', 'minLength': 3.0})), isTrue);
      expect(mobileSchemaSupported(withProp({'type': 'string', 'minLength': 2.5})), isFalse);
    });
    test('审批卡缺少 requiresDesktop 时按需要电脑处理', () {
      expect(ApprovalCard.fromJson({'id': 'a', 'status': 'pending', 'decisions': ['allow_once']}).requiresDesktop, isTrue);
      expect(ApprovalCard.fromJson({'id': 'a', 'status': 'pending', 'requiresDesktop': false}).requiresDesktop, isFalse);
    });
    test('卡片可作答还要看服务器标记与类型', () {
      InteractionCard card({bool desktop = false, String kind = 'mcpForm', String status = 'pending'}) =>
          InteractionCard(id: 'i', status: status, kind: kind, requiresDesktop: desktop, requestedSchema: base);
      expect(interactionAnswerable(card()), isTrue);
      expect(interactionAnswerable(card(desktop: true)), isFalse);
      expect(interactionAnswerable(card(kind: 'mcpUrl')), isFalse);
      expect(interactionAnswerable(card(status: 'resolved')), isFalse);
    });
    test('requiresDesktop 字段缺失时保守处理', () {
      final c = InteractionCard.fromJson({'id': 'i', 'status': 'pending', 'kind': 'mcpForm', 'requestedSchema': base});
      expect(c.requiresDesktop, isTrue);
    });
    test('字段校验', () {
      expect(validateFormValue({'type': 'string'}, '', required: true), '必填');
      expect(validateFormValue({'type': 'string', 'minLength': 3}, 'ab', required: false), isNotNull);
      expect(validateFormValue({'type': 'integer', 'maximum': 4}, 5, required: false), isNotNull);
      expect(validateFormValue({'type': 'integer'}, 2.5, required: false), '请输入整数');
      expect(validateFormValue({'type': 'string', 'format': 'email'}, 'a@b.co', required: false), isNull);
      expect(validateFormValue({'type': 'array', 'maxItems': 1}, ['a', 'b'], required: false), isNotNull);
    });
  });

  group('其他', () {
    ChatMessage m(String id) => ChatMessage(id: id, role: 'agent', text: id);
    test('合并最新一页：有重叠时保留更早消息与 hasMore', () {
      final r = mergeLatest([m('1'), m('2'), m('3'), m('4')], false, [m('3'), m('4'), m('5')], true);
      expect(r.messages.map((x) => x.id), ['1', '2', '3', '4', '5']);
      expect(r.hasMore, isFalse);
    });
    test('合并最新一页：没有重叠时只留最新页，hasMore 取最新页（中间缺口可再加载）', () {
      final r = mergeLatest([m('1'), m('2')], false, [m('50'), m('51')], true);
      expect(r.messages.map((x) => x.id), ['50', '51']);
      expect(r.hasMore, isTrue);
    });
    test('相对时间', () {
      final now = DateTime(2026, 10, 24, 15, 30);
      expect(relativeTime(now.subtract(const Duration(seconds: 10)), now), '刚刚');
      expect(relativeTime(now.subtract(const Duration(minutes: 12)), now), '12 分钟前');
      expect(relativeTime(DateTime(2026, 10, 23, 20), now), '昨天');
      expect(relativeTime(DateTime(2026, 10, 13, 9), now), '10月13日');
    });
  });

  group('扫码配对、证书指纹、运行状态与 v2.1/v2.2 模型', () {
    final validFp = List.filled(32, 'AB').join(':');

    test('解析云端与局域网配对二维码', () {
      final cloud = parsePairingQr('{"v":2,"url":"https://relay.example.com","code":"k7mq4xrt2p"}', allowInsecureLocal: false);
      expect(cloud.url.toString(), 'https://relay.example.com');
      expect(cloud.code, 'K7MQ4XRT2P');
      expect(cloud.fingerprint256, isNull);

      final lan = parsePairingQr(
        '{"v":2,"url":"https://192.168.1.50:8791","code":"K7MQ4XRT2P","fingerprint256":"$validFp"}',
        allowInsecureLocal: false,
      );
      expect(lan.isLanPinned, isTrue);
      expect(lan.fingerprint256, validFp);
      expect(isPrivateLanHost(lan.url.host), isTrue);
    });

    test('拒绝非法二维码版本、配对码或证书指纹', () {
      expect(() => parsePairingQr('{"v":1,"url":"https://a.example","code":"K7MQ4XRT2P"}', allowInsecureLocal: false), throwsA(isA<PairingQrError>()));
      expect(() => parsePairingQr('{"v":2,"url":"https://192.168.1.50:8791","code":"K7MQ4XRT2P","fingerprint256":"bad"}', allowInsecureLocal: false), throwsA(isA<PairingQrError>()));
      expect(() => parsePairingQr('{"v":2,"url":"http://127.0.0.1:8791","code":"K7MQ4XRT2P","fingerprint256":"$validFp"}', allowInsecureLocal: true), throwsA(isA<PairingQrError>()));
    });

    test('DER SHA-256 指纹与 Node X509Certificate.fingerprint256 格式一致', () {
      // SHA-256 of empty bytes = E3:B0:C4:42:...
      final fp = formatCertFingerprint256(const []);
      expect(isValidFingerprint256(fp), isTrue);
      expect(fp.startsWith('E3:B0:C4:42:98:FC:1C:14'), isTrue);
      expect(constantTimeEqual(fp, fp), isTrue);
      expect(constantTimeEqual(fp, validFp), isFalse);
    });

    test('真实计时与 token 格式化（缺失时间返回 null，0 是有效读数）', () {
      final now = DateTime(2026, 10, 24, 15, 30, 0);
      expect(formatElapsed(null, now), isNull);
      expect(formatElapsed(now.subtract(const Duration(seconds: 45)), now), '45 秒');
      expect(formatElapsed(now.subtract(const Duration(minutes: 3, seconds: 12)), now), '3 分 12 秒');
      expect(formatTokens(0), '0');
      expect(formatTokens(42500), '42.5K');
      expect(formatTokens(1250000), '1.3M');
    });

    test('解析 ContextUsage、RemoteSpace 与 RemoteWorkbench', () {
      final ctx0 = ContextUsage.fromJson({'usedTokens': 0, 'capacityTokens': 200000, 'capacityVerified': false, 'estimated': true, 'unavailable': false});
      expect(ctx0!.usedTokens, 0);
      expect(ctx0.estimated, isTrue);
      expect(ctx0.capacityVerified, isFalse);

      final meta = RemoteMeta.fromJson({
        'spaces': [
          {
            'id': 'sp_dev', 'name': '研发组', 'color': '#B84A27', 'mode': 'relay', 'revision': 2,
            'members': [{'id': 'm_abc123', 'name': 'Codex', 'duty': '排障', 'engine': 'codex', 'model': 'gpt-5.5', 'effort': 'high', 'status': 'running'}],
          },
        ],
        'spacesTruncated': true,
      });
      expect(meta.spaces.single.members.single.duty, '排障');
      expect(meta.spacesTruncated, isTrue);

      final wbOff = RemoteWorkbench.fromJson({'available': false});
      expect(wbOff.available, isFalse);
      final wbOn = RemoteWorkbench.fromJson({
        'available': true,
        'capturedAt': '2026-10-24T07:30:00Z',
        'memory': {'pendingCount': 2, 'approvedCount': 9},
        'skills': {'total': 10, 'enabled': 8, 'missing': 0, 'blocked': 0, 'conflicts': 1},
      });
      expect(wbOn.available, isTrue);
      expect(wbOn.memory!.pendingCount, 2);
      expect(wbOn.skills!.conflicts, 1);
    });
  });
}
