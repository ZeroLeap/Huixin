/* Desktop remote controls (Cloud Relay + LAN Direct + QR Pairing). Credentials and pairing codes stay in this mounted view only. */
(function () {
  const MH = window.MH, esc = MH.esc;
  const STATUS = { disconnected: '未连接', connecting: '正在连接', connected: '已连接', error: '连接异常' };
  const LAN_STATUS = { disconnected: '未开启', connecting: '正在启动', connected: '已开启', error: '启动异常' };
  const knownErrors = {
    unauthorized: '设备凭据无效，请重新输入。',
    forbidden: '服务器拒绝了设备连接。',
    device_offline: '桌面设备暂时离线。',
    pairing_expired: '配对码已过期，请重新生成。',
    pairing_rate_limited: '生成过于频繁，请稍后再试。',
    remote_unavailable: '无法连接服务器，请检查网络和地址。',
    remote_auth_failed: '设备凭据无效，请重新输入。',
    remote_rate_limited: '请求过于频繁，请稍后再试。',
    remote_request_rejected: '服务器拒绝了请求，请检查连接配置。',
    remote_invalid_response: '服务器响应异常，请检查服务版本。',
    remote_revoke_failed: '本机已停止远控，但服务器撤销未确认。请恢复网络并重新连接后再次断开。',
    remote_bridge_stop_failed: '本机连接未能完全停止，请重试断开。',
    remote_saved_configuration_invalid: '保存的连接配置不可用，请重新填写。',
    remote_operation_superseded: '这次操作已被更新的请求替代，请刷新状态。',
    remote_not_connected: '请先连接服务器或开启局域网直连。',
    remote_credential_delete_failed: '系统密钥环中的旧凭据未能清除，请解锁凭据管理器后再次点击“断开连接”。',
    remote_credential_unavailable: '无法访问本机系统密钥环，请先关闭“重启后自动重连”或检查系统凭据服务。',
    remote_credential_too_large: '设备凭据过长，无法写入本机系统密钥环。',
    invalid_workbench_scope: '仅在共享“全部任务”时才能开启工作台只读摘要。',
    invalid_lan_address: '请填写本机局域网私网 IPv4 地址（10.x / 172.16-31.x / 192.168.x）。',
    invalid_lan_port: '局域网端口需在 1024 至 65535 之间。',
    lan_address_unavailable: '无法监听该局域网地址或端口（可能已被占用或不属于本机网卡）。',
    lan_already_active: '局域网直连正在运行，修改地址或共享范围请先停止直连。',
    lan_unavailable: '局域网直连服务启动失败，请检查防火墙与本机地址。',
    invalid_lan_tls: '局域网 TLS 证书校验失败，请检查证书是否包含当前 IP。',
    lan_cleanup_failed: '局域网临时镜像目录清理未完成，请重试停止。',
    workbench_unsupported: '当前中继版本较旧，不支持工作台只读摘要（任务同步不受影响）。',
    workbench_unavailable: '本机工作台摘要暂不可用，稍后会自动重试（任务同步不受影响）。',
  };
  function failure(err) {
    const code = err?.body?.code || err?.body?.error || '';
    if (knownErrors[code]) return knownErrors[code];
    if (err?.status === 404 || err?.status === 501) return '当前本机服务尚不支持该远控能力，请更新服务后重试。';
    if (err?.status === 401 || err?.status === 403) return '设备凭据或本机授权无效，请检查后重试。';
    if (err?.status === 0) return '无法连接本机服务。恢复连接后可重试。';
    return '操作未完成，请检查连接地址、配置与网络后重试。';
  }
  const SERVER_EXAMPLE = 'https://relay.example.com';
  const MAX_SELECTED = 20;

  /* ── 零依赖 ISO/IEC 18004 QR Code (Byte mode, ECC Level M, Versions 1..14) ── */
  const QR_SPEC_M = [
    null,
    [26, 10, 1, 16, 0, 0], [44, 16, 1, 28, 0, 0], [70, 26, 1, 44, 0, 0], [100, 18, 2, 32, 0, 0],
    [134, 24, 2, 43, 0, 0], [172, 16, 4, 27, 0, 0], [196, 18, 4, 31, 0, 0], [242, 22, 2, 38, 2, 39],
    [292, 22, 3, 36, 2, 37], [346, 26, 4, 43, 1, 44], [404, 30, 1, 50, 4, 51], [466, 22, 6, 36, 2, 37],
    [532, 22, 8, 37, 1, 38], [581, 24, 4, 40, 5, 41],
  ];
  const QR_ALIGN = [
    null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42],
    [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66],
  ];
  const GF_EXP = new Uint8Array(512), GF_LOG = new Uint8Array(256);
  (function initGf() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x; GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  })();
  function gfMul(a, b) { return a && b ? GF_EXP[GF_LOG[a] + GF_LOG[b]] : 0; }
  function rsEncode(data, ecLen) {
    let gen = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(gen.length + 1).fill(0);
      const root = GF_EXP[i];
      for (let j = 0; j < gen.length; j++) {
        next[j] ^= gen[j];
        next[j + 1] ^= gfMul(gen[j], root);
      }
      gen = next;
    }
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ rem[0];
      for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1] ^ gfMul(gen[j + 1], factor);
      rem[ecLen - 1] = gfMul(gen[ecLen], factor);
    }
    return rem;
  }
  function utf8Bytes(str) {
    if (typeof TextEncoder === 'function') return Array.from(new TextEncoder().encode(str));
    const out = [];
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
    return out;
  }
  function encodeQrMatrix(text) {
    const bytes = utf8Bytes(String(text || ''));
    let ver = 0;
    for (let v = 1; v < QR_SPEC_M.length; v++) {
      const s = QR_SPEC_M[v], dataCap = s[2] * s[3] + s[4] * s[5];
      const hdrBits = 4 + (v < 10 ? 8 : 16);
      if (Math.ceil((hdrBits + bytes.length * 8) / 8) <= dataCap) { ver = v; break; }
    }
    if (!ver) return null;
    const spec = QR_SPEC_M[ver];
    const [totalCw, ecPerBlock, g1Count, g1Data, g2Count, g2Data] = spec;
    const dataCap = g1Count * g1Data + g2Count * g2Data;
    const bits = [];
    const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
    pushBits(0x4, 4); // Byte mode
    pushBits(bytes.length, ver < 10 ? 8 : 16);
    for (const b of bytes) pushBits(b, 8);
    const maxBits = dataCap * 8;
    for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
    while (bits.length % 8) bits.push(0);
    const dataCw = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
      dataCw.push(byte);
    }
    for (let pad = 0; dataCw.length < dataCap; pad++) dataCw.push(pad % 2 === 0 ? 0xec : 0x11);
    const blocks = [], ecs = [];
    let offset = 0;
    for (let i = 0; i < g1Count; i++) {
      const blk = dataCw.slice(offset, offset + g1Data); offset += g1Data;
      blocks.push(blk); ecs.push(rsEncode(blk, ecPerBlock));
    }
    for (let i = 0; i < g2Count; i++) {
      const blk = dataCw.slice(offset, offset + g2Data); offset += g2Data;
      blocks.push(blk); ecs.push(rsEncode(blk, ecPerBlock));
    }
    const stream = [];
    const maxData = Math.max(g1Data, g2Data);
    for (let i = 0; i < maxData; i++) for (const b of blocks) if (i < b.length) stream.push(b[i]);
    for (let i = 0; i < ecPerBlock; i++) for (const e of ecs) stream.push(e[i]);
    if (stream.length !== totalCw) return null;

    const size = 17 + 4 * ver;
    const mod = Array.from({ length: size }, () => new Uint8Array(size));
    const func = Array.from({ length: size }, () => new Uint8Array(size));
    const setFunc = (r, c, dark) => { mod[r][c] = dark ? 1 : 0; func[r][c] = 1; };
    function finder(r0, c0) {
      for (let dr = -1; dr <= 7; dr++) for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const d = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        setFunc(r, c, d !== 2 && d !== 4);
      }
    }
    finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
    for (let i = 8; i < size - 8; i++) { setFunc(6, i, i % 2 === 0); setFunc(i, 6, i % 2 === 0); }
    const centers = QR_ALIGN[ver];
    const first = centers[0], last = centers[centers.length - 1];
    for (const r0 of centers) for (const c0 of centers) {
      if ((r0 === first && c0 === first) || (r0 === first && c0 === last) || (r0 === last && c0 === first)) continue;
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
        setFunc(r0 + dr, c0 + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
      }
    }
    setFunc(size - 8, 8, true); // dark module
    for (let i = 0; i < 9; i++) { if (i !== 6) { setFunc(8, i, false); setFunc(i, 8, false); } }
    for (let i = 0; i < 8; i++) { setFunc(8, size - 1 - i, false); setFunc(size - 1 - i, 8, false); }
    if (ver >= 7) {
      let rem = ver;
      for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
      const vBits = (ver << 12) | rem;
      for (let i = 0; i < 18; i++) {
        const bit = ((vBits >> i) & 1) === 1;
        const a = size - 11 + (i % 3), b = Math.floor(i / 3);
        setFunc(a, b, bit); setFunc(b, a, bit);
      }
    }
    // Place data bits in zigzag
    let bitIdx = 0;
    const totalBits = stream.length * 8;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      const upward = ((right + 1) & 2) === 0;
      for (let vert = 0; vert < size; vert++) {
        const r = upward ? size - 1 - vert : vert;
        for (let j = 0; j < 2; j++) {
          const c = right - j;
          if (func[r][c]) continue;
          let bit = 0;
          if (bitIdx < totalBits) bit = (stream[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
          mod[r][c] = bit;
          bitIdx++;
        }
      }
    }
    function applyFormat(grid, maskId) {
      const data = (0 << 3) | maskId; // ECC Level M = 00
      let rem = data;
      for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
      const fBits = ((data << 10) | rem) ^ 0x5412;
      for (let i = 0; i <= 5; i++) grid[8][i] = (fBits >> (14 - i)) & 1;
      grid[8][7] = (fBits >> 8) & 1; grid[8][8] = (fBits >> 7) & 1; grid[7][8] = (fBits >> 6) & 1;
      for (let i = 9; i < 15; i++) grid[14 - i][8] = (fBits >> (14 - i)) & 1;
      for (let i = 0; i < 8; i++) grid[8][size - 1 - i] = (fBits >> i) & 1;
      for (let i = 8; i < 15; i++) grid[size - 15 + i][8] = (fBits >> i) & 1;
      grid[size - 8][8] = 1;
    }
    function maskBit(m, r, c) {
      switch (m) {
        case 0: return (r + c) % 2 === 0;
        case 1: return r % 2 === 0;
        case 2: return c % 3 === 0;
        case 3: return (r + c) % 3 === 0;
        case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
        case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
        case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
        default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      }
    }
    function penalty(grid) {
      let score = 0, dark = 0;
      const isFinderLike = (a, b, c, d, e, f, g, h, i, j, k) =>
        (a && !b && c && d && e && !f && g && !h && !i && !j && !k) ||
        (!a && !b && !c && !d && e && !f && g && h && i && !j && k);
      for (let r = 0; r < size; r++) {
        let runR = 1, runC = 1;
        for (let c = 0; c < size; c++) {
          if (grid[r][c]) dark++;
          if (c > 0) {
            if (grid[r][c] === grid[r][c - 1]) runR++; else { if (runR >= 5) score += runR - 2; runR = 1; }
            if (grid[c][r] === grid[c - 1][r]) runC++; else { if (runC >= 5) score += runC - 2; runC = 1; }
          }
          if (r > 0 && c > 0 && grid[r][c] === grid[r - 1][c] && grid[r][c] === grid[r][c - 1] && grid[r][c] === grid[r - 1][c - 1]) score += 3;
          if (c + 10 < size) {
            if (isFinderLike(grid[r][c], grid[r][c + 1], grid[r][c + 2], grid[r][c + 3], grid[r][c + 4], grid[r][c + 5], grid[r][c + 6], grid[r][c + 7], grid[r][c + 8], grid[r][c + 9], grid[r][c + 10])) score += 40;
            if (isFinderLike(grid[c][r], grid[c + 1][r], grid[c + 2][r], grid[c + 3][r], grid[c + 4][r], grid[c + 5][r], grid[c + 6][r], grid[c + 7][r], grid[c + 8][r], grid[c + 9][r], grid[c + 10][r])) score += 40;
          }
        }
        if (runR >= 5) score += runR - 2;
        if (runC >= 5) score += runC - 2;
      }
      const k = Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size));
      return score + k * 10;
    }
    let bestGrid = null, bestScore = Infinity;
    for (let m = 0; m < 8; m++) {
      const g = mod.map((row, r) => {
        const copy = new Uint8Array(row);
        for (let c = 0; c < size; c++) if (!func[r][c] && maskBit(m, r, c)) copy[c] ^= 1;
        return copy;
      });
      applyFormat(g, m);
      const sc = penalty(g);
      if (sc < bestScore) { bestScore = sc; bestGrid = g; }
    }
    return bestGrid;
  }
  function qrSvg(text, px) {
    const grid = encodeQrMatrix(text);
    if (!grid) return '';
    const n = grid.length, quiet = 4, total = n + quiet * 2;
    let d = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (grid[r][c]) d += 'M' + (c + quiet) + ',' + (r + quiet) + 'h1v1h-1z';
      }
    }
    const sz = px || 168;
    return '<svg class="remote-qr-svg" xmlns="http://www.w3.org/2000/svg" width="' + sz + '" height="' + sz +
      '" viewBox="0 0 ' + total + ' ' + total + '" shape-rendering="crispEdges" role="img" aria-label="手机配对二维码">' +
      '<rect width="' + total + '" height="' + total + '" fill="#FFFFFF"/><path d="' + d + '" fill="#161514"/></svg>';
  }
  function shortFp(fp) {
    if (!fp || fp.length < 24) return fp || '';
    return fp.slice(0, 17) + ' … ' + fp.slice(-17);
  }

  /** 页头图标块：与其余设置分区一致（32px），设置页工具包未加载时不画 */
  function headTile(icon) { return MH.stKit && MH.stKit.symTile ? MH.stKit.symTile('mod-settings', icon, 32) : ''; }

  function render() {
    return '<section class="remote-settings" data-remote-settings data-g="remote">' +
      '<header class="page-head st-head"><div class="st-head-col"><div class="st-head-main">' + headTile('phone') +
      '<div class="page-head-main"><div class="st-title-row"><h1 class="page-h1">手机远控</h1></div>' +
      '<p class="page-sub">手机与电脑双向互通，随时查看任务、插话与处理审批。支持云端中继与局域网直连，两者可同时运行。</p></div></div></div></header>' +

      '<div class="remote-channel-bar">' +
      '<div class="segmented remote-channels" role="tablist" aria-label="远控连接方式" data-r-channels data-glide="pill" data-glide-key="remote-channels">' +
      '<button type="button" role="tab" data-channel="cloud" aria-selected="true"><span>云端中继</span><i class="remote-ch-dot" data-ch-dot="cloud"></i></button>' +
      '<button type="button" role="tab" data-channel="lan" aria-selected="false"><span>局域网直连</span><i class="remote-ch-dot" data-ch-dot="lan"></i></button>' +
      '</div></div>' +

      /* ── Panel 1: 云端中继 ── */
      '<div class="remote-panel" data-r-panel="cloud">' +
      '<div class="remote-status" role="status" aria-live="polite"><span class="remote-status-tile" data-r-tile>' + MH.icon('cloud') + '</span>' +
      '<div><div class="remote-status-top"><strong data-r-state>正在读取连接状态…</strong><span class="remote-badge" data-r-auto-badge hidden>重启自动重连</span><span class="remote-badge" data-r-wb-badge hidden>工作台摘要</span></div>' +
      '<p data-r-detail>电脑需要保持开机，并运行彗心。</p></div>' +
      '<button class="btn btn-secondary btn-sm" type="button" data-remote="refresh">' + MH.icon('refresh') + '刷新</button></div>' +
      '<p class="remote-error" role="alert" data-r-error hidden></p>' +

      '<form class="remote-form" data-r-cloud-form autocomplete="off">' +
      '<section class="st-group"><div class="st-group-head"><h2 class="st-group-title">连接服务器</h2></div><div class="remote-card">' +
      '<label class="field" for="remote-server"><span class="field-label">服务器地址</span><input class="input" id="remote-server" type="url" placeholder="' + SERVER_EXAMPLE + '" required autocomplete="off" spellcheck="false"></label>' +
      '<label class="field" for="remote-token"><span class="field-label">设备凭据</span><input class="input" id="remote-token" type="password" required autocomplete="new-password" spellcheck="false" aria-describedby="remote-token-help"><span id="remote-token-help" class="st-foot" data-r-token-help>由服务器管理员提供。默认不落盘，彗心重启后需要重新输入。</span></label>' +
      '<label class="remote-toggle" for="remote-remember"><span class="remote-toggle-text"><strong>重启后自动重连</strong><small>将设备凭据写入系统密钥环（Windows 凭据管理器 / macOS 钥匙串），重启后自动恢复；手动断开时立即清除。</small></span><input class="remote-switch" id="remote-remember" type="checkbox" data-r-remember></label>' +
      '</div></section>' +

      '<section class="st-group"><div class="st-group-head"><h2 class="st-group-title" id="remote-sessions-title">共享范围</h2><span class="st-group-note" data-r-count></span></div><div class="remote-card">' +
      '<div class="segmented remote-mode" role="radiogroup" aria-labelledby="remote-sessions-title" data-r-mode data-glide="pill" data-glide-key="remote-mode">' +
      '<button type="button" role="radio" data-mode="all">全部任务</button><button type="button" role="radio" data-mode="selected">只共享选中的</button></div>' +
      '<p class="remote-copy" data-r-mode-copy></p>' +
      '<div class="remote-picker" data-r-picker hidden>' +
      '<div class="remote-picker-bar"><label class="remote-search">' + MH.icon('search') + '<input class="input" type="search" placeholder="搜索任务或项目" aria-label="搜索任务" data-r-search></label>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-remote="select-visible">全选</button>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-remote="clear-selection">清空</button></div>' +
      '<div class="remote-session-list" role="group" aria-labelledby="remote-sessions-title" data-r-sessions></div></div>' +
      '<label class="remote-toggle" for="remote-workbench" data-r-wb-row><span class="remote-toggle-text"><strong>共享工作台只读摘要</strong><small data-r-wb-note>同步账号额度缓存、定时任务状态、待审核记忆计数与技能/MCP 概况（仅全部任务模式可用，手机端只读）。</small></span><input class="remote-switch" id="remote-workbench" type="checkbox" data-r-workbench></label>' +
      '</div><p class="st-foot">共享任务的对话、执行过程和待处理请求会上传到服务器，电脑关机时手机也能翻看。项目文件不会上传。修改后点「连接并共享」生效。</p></section>' +
      '<div class="remote-actions"><button class="btn btn-primary" type="submit" data-remote="connect">连接并共享</button><button class="btn btn-secondary" type="button" data-remote="disconnect" disabled>断开连接</button></div></form>' +

      '<section class="st-group"><div class="st-group-head"><h2 class="st-group-title">配对手机</h2></div><div class="remote-card">' +
      '<ol class="remote-steps"><li><span>在手机上安装并打开 <b>彗心</b> App</span></li><li><span>点击“扫码配对”扫描下方二维码，或手动填写服务器地址 <code data-r-server-hint></code></span></li><li><span>配对码 5 分钟内有效且只能使用一次</span></li></ol>' +
      '<div class="remote-pair" data-r-pair hidden>' +
      '<div class="remote-qr-box" data-r-qr></div>' +
      '<div class="remote-pair-body">' +
      '<code class="remote-pair-code" data-r-code></code>' +
      '<span class="remote-pair-expiry" data-r-expiry></span>' +
      '<div class="remote-pair-btns"><button class="btn btn-secondary btn-sm" type="button" data-remote="copy">' + MH.icon('copy') + '复制配对信息</button>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-remote="copy-qr">' + MH.icon('copy') + '复制扫码数据</button></div>' +
      '<p class="st-foot remote-pair-web">没装 App 也可以用手机浏览器打开 <span data-r-mobile-url></span></p>' +
      '</div></div>' +
      '<div class="remote-pair-row"><button class="btn btn-secondary" type="button" data-remote="pair" disabled>生成二维码与配对码</button><span class="st-foot" data-r-pair-note>先连接服务器，再生成配对码。</span></div></div></section>' +

      '<section class="st-group" data-r-apps-group><div class="st-group-head"><h2 class="st-group-title">已配对的手机</h2><span class="st-group-note" data-r-apps-count></span></div><div class="remote-card remote-apps" data-r-apps><p class="st-foot">连接服务器后显示。</p></div>' +
      '<p class="st-foot">断开连接不会让手机退出登录，手机仍能查看已同步的历史。不再使用的手机请在这里移除。</p></section>' +
      '</div>' +

      /* ── Panel 2: 局域网直连 ── */
      '<div class="remote-panel" data-r-panel="lan" hidden>' +
      '<div class="remote-status" role="status" aria-live="polite"><span class="remote-status-tile" data-lan-tile>' + MH.icon('laptop') + '</span>' +
      '<div><div class="remote-status-top"><strong data-lan-state>未开启</strong><span class="remote-badge" data-lan-ephemeral hidden>临时证书</span><span class="remote-badge" data-lan-wb-badge hidden>工作台摘要</span></div>' +
      '<p data-lan-detail>同一局域网下手机直连这台电脑，无需云端中继服务器。默认关闭，重启彗心后需手动开启。</p></div>' +
      '<button class="btn btn-secondary btn-sm" type="button" data-lan="refresh">' + MH.icon('refresh') + '刷新</button></div>' +
      '<div class="remote-fp-bar" data-lan-fp-bar hidden><span>证书 SHA-256 指纹</span><code data-lan-fp></code><button class="btn btn-ghost btn-sm" type="button" data-lan="copy-fp">' + MH.icon('copy') + '复制</button></div>' +
      '<p class="remote-error" role="alert" data-lan-error hidden></p>' +

      '<form class="remote-form" data-r-lan-form autocomplete="off">' +
      '<section class="st-group"><div class="st-group-head"><h2 class="st-group-title">本机局域网监听</h2></div><div class="remote-card">' +
      '<div class="remote-lan-grid">' +
      '<label class="field" for="remote-lan-host"><span class="field-label">局域网 IPv4 地址</span><input class="input" id="remote-lan-host" type="text" placeholder="192.168.1.100" required autocomplete="off" spellcheck="false"></label>' +
      '<label class="field remote-lan-port" for="remote-lan-port"><span class="field-label">端口</span><input class="input" id="remote-lan-port" type="number" min="1024" max="65535" value="8791" required></label>' +
      '</div>' +
      '<div class="remote-lan-ips" data-lan-ips hidden></div>' +
      '<p class="st-foot" data-lan-lock-note>仅允许绑定本机私网 IPv4（10.x / 172.16-31.x / 192.168.x），只对外开放 HTTPS <code>/remote/app/*</code>，不暴露桌面管理接口。</p>' +
      '</div></section>' +

      '<section class="st-group"><div class="st-group-head"><h2 class="st-group-title" id="remote-lan-sessions-title">直连共享范围</h2><span class="st-group-note" data-lan-count></span></div><div class="remote-card">' +
      '<div class="segmented remote-mode" role="radiogroup" aria-labelledby="remote-lan-sessions-title" data-lan-mode data-glide="pill" data-glide-key="remote-lan-mode">' +
      '<button type="button" role="radio" data-lan-mode-btn="selected">只共享选中的</button><button type="button" role="radio" data-lan-mode-btn="all">全部任务</button></div>' +
      '<p class="remote-copy" data-lan-mode-copy></p>' +
      '<div class="remote-picker" data-lan-picker>' +
      '<div class="remote-picker-bar"><label class="remote-search">' + MH.icon('search') + '<input class="input" type="search" placeholder="搜索任务或项目" aria-label="搜索任务" data-lan-search></label>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-lan="select-visible">全选</button>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-lan="clear-selection">清空</button></div>' +
      '<div class="remote-session-list" role="group" aria-labelledby="remote-lan-sessions-title" data-lan-sessions></div></div>' +
      '<label class="remote-toggle" for="remote-lan-workbench" data-lan-wb-row><span class="remote-toggle-text"><strong>共享工作台只读摘要</strong><small data-lan-wb-note>同步额度缓存、定时任务状态、待审核记忆与技能/MCP 概况（仅全部任务模式可用，手机端只读）。</small></span><input class="remote-switch" id="remote-lan-workbench" type="checkbox" data-lan-workbench></label>' +
      '</div></section>' +
      '<div class="remote-actions"><button class="btn btn-primary" type="submit" data-lan="connect">开启局域网直连</button><button class="btn btn-secondary" type="button" data-lan="disconnect" disabled>停止直连</button></div></form>' +

      '<section class="st-group"><div class="st-group-head"><h2 class="st-group-title">扫码配对手机</h2></div><div class="remote-card">' +
      '<ol class="remote-steps"><li><span>确保手机与电脑连在同一个 Wi-Fi / 局域网</span></li><li><span>打开手机端 <b>彗心</b>，点击“扫码配对”扫描下方二维码</span></li><li><span>手机会自动绑定当前自签证书的 SHA-256 指纹并完成加密配对</span></li></ol>' +
      '<div class="remote-pair" data-lan-pair hidden>' +
      '<div class="remote-qr-box" data-lan-qr></div>' +
      '<div class="remote-pair-body">' +
      '<code class="remote-pair-code" data-lan-code></code>' +
      '<span class="remote-pair-expiry" data-lan-expiry></span>' +
      '<div class="remote-pair-fp"><span>指纹</span><code data-lan-pair-fp></code></div>' +
      '<div class="remote-pair-btns"><button class="btn btn-secondary btn-sm" type="button" data-lan="copy-qr">' + MH.icon('copy') + '复制扫码数据</button>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-lan="copy">' + MH.icon('copy') + '复制配对信息</button></div>' +
      '</div></div>' +
      '<div class="remote-pair-row"><button class="btn btn-secondary" type="button" data-lan="pair" disabled>生成局域网二维码</button><span class="st-foot" data-lan-pair-note>先开启局域网直连，再生成扫码配对信息。</span></div></div></section>' +

      '<section class="st-group"><div class="st-group-head"><h2 class="st-group-title">局域网已配对的手机</h2><span class="st-group-note" data-lan-apps-count></span></div><div class="remote-card remote-apps" data-lan-apps><p class="st-foot">开启局域网直连后显示。</p></div>' +
      '<p class="st-foot">使用默认临时证书时，停止直连会自动清除本次临时配对记录；下次开启需重新扫码。</p></section>' +
      '</div></section>';
  }

  function mount(root) {
    let alive = true, channel = 'cloud', mountedOnce = false;
    // Cloud state
    let busy = false, reading = false, statusUnavailable = false, version = 0, loaded = false;
    let selectionEdited = false, status = null, pairing = null, selected = new Set();
    let mode = 'all', modeEdited = false, remember = false, rememberEdited = false, workbench = false, workbenchEdited = false;
    let query = '', apps = null, appsBusy = new Set(), appsLoading = false, appsError = '', appsFor = '';
    let groupMap = new Map(), visibleIds = [];
    // LAN state
    let lanBusy = false, lanReading = false, lanVersion = 0, lanLoaded = false, lanTouched = false;
    let lanStatus = null, lanPairing = null, lanSelected = new Set(), lanSelectionEdited = false;
    let lanMode = 'selected', lanModeEdited = false, lanWorkbench = false, lanWorkbenchEdited = false;
    let lanQuery = '', lanApps = null, lanAppsBusy = new Set(), lanAppsLoading = false, lanAppsError = '', lanAppsFor = '';
    let lanGroupMap = new Map(), lanVisibleIds = [];

    const controller = new AbortController(), $ = s => root.querySelector(s);
    const server = $('#remote-server'), token = $('#remote-token'), list = $('[data-r-sessions]'), search = $('[data-r-search]');
    const rememberBox = $('[data-r-remember]'), workbenchBox = $('[data-r-workbench]');
    const lanHost = $('#remote-lan-host'), lanPort = $('#remote-lan-port'), lanList = $('[data-lan-sessions]'), lanSearch = $('[data-lan-search]');
    const lanWorkbenchBox = $('[data-lan-workbench]');
    const buttons = root.querySelectorAll('[data-remote]');
    const lanButtons = root.querySelectorAll('[data-lan]');
    const text = (selector, value) => { const el = $(selector); if (el && el.textContent !== value) el.textContent = value; };
    function revealToggle(el, show, animate) {
      if (!el) return;
      if (animate !== false && MH.motion && typeof MH.motion.toggleSlide === 'function') MH.motion.toggleSlide(el, !show);
      else el.hidden = !show;
    }
    function setErr(selector, msg) { const el = $(selector); if (!el) return; el.textContent = msg; el.hidden = !msg; }
    const error = msg => setErr('[data-r-error]', msg);
    const lanError = msg => setErr('[data-lan-error]', msg);
    const v2 = () => !!status && Object.prototype.hasOwnProperty.call(status, 'shareMode');
    function shareableRows() { return (MH.model.sessions || []).filter(s => !s.archived); }

    function renderSessionList(target, qVal, selSet, attrPrefix) {
      if (!target) return { groups: new Map(), visibleIds: [] };
      const activeAttr = attrPrefix === 'lan' ? 'remoteLanSession' : 'remoteSession';
      const active = document.activeElement?.dataset?.[activeAttr];
      const rows = MH.model.sessions || [];
      const existing = new Set(rows.map(s => s.id));
      for (const id of [...selSet]) if (!existing.has(id)) selSet.delete(id);
      const q = (qVal || '').trim().toLowerCase();
      const visible = rows.filter(s => selSet.has(s.id) || (!s.archived && (!q || (s.title || '').toLowerCase().includes(q) || (MH.model.projectLabel?.(s.project) || '').toLowerCase().includes(q))));
      const groups = new Map();
      visible.forEach(s => { const key = MH.model.projectLabel?.(s.project) || '未指定项目'; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(s); });
      const dataSess = attrPrefix === 'lan' ? 'data-remote-lan-session' : 'data-remote-session';
      const dataGrp = attrPrefix === 'lan' ? 'data-remote-lan-group' : 'data-remote-group';
      const row = s => {
        const twin = MH.model.sessionDisambig ? MH.model.sessionDisambig(s, rows) : '';
        const sub = [MH.engineName ? MH.engineName(s.engine || 'codex') : (s.engine || 'codex'), MH.model.sessionStatus ? MH.model.sessionStatus(s).label : '', s.archived ? '已归档' : '', twin].filter(Boolean).join(' · ');
        return '<label class="remote-session"><input type="checkbox" ' + dataSess + '="' + esc(s.id) + '"' + (selSet.has(s.id) ? ' checked' : '') + '>' + (MH.tile ? MH.tile(s.engine || 'codex', 24) : '') +
          '<span class="remote-session-text"><strong>' + esc(s.title || '新任务') + '</strong><small>' + esc(sub) + '</small></span>' +
          '<span class="remote-session-time">' + esc(MH.ago ? MH.ago(s.lastActivityAt || s.updatedAt) : '') + '</span></label>';
      };
      const groupHead = (name, items) => {
        const n = items.filter(s => selSet.has(s.id)).length;
        return '<div class="remote-session-group-head"><label class="remote-group-check"><input type="checkbox" ' + dataGrp + '="' + esc(name) + '"' + (n && n === items.length ? ' checked' : '') + (n && n < items.length ? ' data-mixed="1"' : '') +
          ' aria-label="选择「' + esc(name) + '」下的全部任务">' + MH.icon('folder') + '<span>' + esc(name) + '</span></label><span class="remote-session-group-n">' + (n ? n + ' / ' : '') + items.length + '</span></div>';
      };
      const ids = visible.map(s => s.id);
      target.innerHTML = !rows.length ? '<p class="st-foot remote-empty">还没有任务。先在工作台创建任务。</p>'
        : !visible.length ? '<p class="st-foot remote-empty">没有匹配「' + esc(qVal) + '」的任务。</p>'
        : [...groups].map(([name, items]) => '<div class="remote-session-group">' + groupHead(name, items) + items.map(row).join('') + '</div>').join('');
      target.querySelectorAll('[data-mixed]').forEach(i => { i.indeterminate = true; });
      if (active) [...target.querySelectorAll('input')].find(i => i.dataset?.[activeAttr] === active)?.focus?.({ preventScroll: true });
      return { groups, visibleIds: ids };
    }

    function sessions() {
      const cRes = renderSessionList(list, query, selected, 'cloud');
      groupMap = cRes.groups; visibleIds = cRes.visibleIds;
      const lRes = renderSessionList(lanList, lanQuery, lanSelected, 'lan');
      lanGroupMap = lRes.groups; lanVisibleIds = lRes.visibleIds;
      update();
      updateLan();
    }

    function selectMany(ids, on, isLan) {
      const sel = isLan ? lanSelected : selected;
      if (isLan) { lanSelectionEdited = true; lanError(''); } else { selectionEdited = true; error(''); }
      if (!on) { ids.forEach(id => sel.delete(id)); sessions(); return; }
      let skipped = 0;
      ids.forEach(id => { if (sel.has(id)) return; if (sel.size >= MAX_SELECTED) { skipped++; return; } sel.add(id); });
      if (skipped) (isLan ? lanError : error)('最多选 ' + MAX_SELECTED + ' 个任务，还有 ' + skipped + ' 个没选上。需要更多请改为共享全部任务。');
      sessions();
    }

    function renderAppsBlock(boxSel, countSel, appList, isConnected, isBusy, isLoading, errMsg, dataAttr, emptyMsg, offlineMsg) {
      const box = $(boxSel);
      if (!box) return;
      text(countSel, appList && appList.length ? appList.length + ' 台' : '');
      let html;
      if (!isConnected && !appList) html = '<p class="st-foot">' + esc(offlineMsg) + '</p>';
      else if (errMsg && !appList) html = '<p class="st-foot">' + esc(errMsg) + '</p>';
      else if (!appList) html = '<p class="st-foot">' + (isLoading ? '正在读取…' : esc(offlineMsg)) + '</p>';
      else if (!appList.length) html = '<p class="st-foot">' + esc(emptyMsg) + '</p>';
      else html = appList.map(a => '<div class="remote-app"><span class="remote-app-tile">' + MH.icon('phone') + '</span>' +
        '<span class="remote-app-text"><strong>' + esc(a.name || '未命名设备') + '</strong><small>' + esc((a.platform === 'ios' ? 'iOS' : a.platform === 'android' ? 'Android' : '手机') + ' · ' + (a.lastSeenAt ? '最近使用 ' + MH.ago(a.lastSeenAt) : '配对于 ' + MH.ago(a.createdAt))) + '</small></span>' +
        '<button class="btn btn-secondary btn-sm" type="button" ' + dataAttr + '="' + esc(a.id) + '"' + (isBusy.has(a.id) ? ' disabled' : '') + '>' + (isBusy.has(a.id) ? '正在移除…' : '移除') + '</button></div>').join('');
      if (box.innerHTML !== html) box.innerHTML = html;
    }

    function renderApps() {
      const connected = status?.state === 'connected' && status?.online === true;
      const grp = $('[data-r-apps-group]');
      if (grp) grp.hidden = !!status && !v2();
      renderAppsBlock('[data-r-apps]', '[data-r-apps-count]', apps, connected, appsBusy, appsLoading, appsError, 'data-remote-app',
        '还没有手机配对。生成二维码后在手机上扫码即可。', '连接服务器后显示。');
    }
    function renderLanApps() {
      const connected = lanStatus?.state === 'connected' && lanStatus?.online === true;
      renderAppsBlock('[data-lan-apps]', '[data-lan-apps-count]', lanApps, connected, lanAppsBusy, lanAppsLoading, lanAppsError, 'data-lan-app',
        '还没有局域网手机配对。点击下方“生成局域网二维码”扫码即可。', '开启局域网直连后显示。');
    }

    async function loadApps(force) {
      const connected = status?.state === 'connected' && status?.online === true;
      if (!alive || !v2() || !connected || appsLoading) return;
      const key = status.serverUrl || '';
      if (!force && appsFor === key && apps) return;
      appsLoading = true; renderApps();
      try {
        const result = await MH.api.get('/api/remote/apps', { signal: controller.signal });
        if (!alive) return;
        apps = Array.isArray(result?.apps) ? result.apps : []; appsFor = key; appsError = '';
      } catch (e) { if (alive && e.name !== 'AbortError') appsError = e?.status === 404 ? '服务器版本较旧，不支持查看已配对的手机。' : '暂时读不到已配对的手机，稍后会自动重试。'; }
      finally { appsLoading = false; if (alive) renderApps(); }
    }
    async function loadLanApps(force) {
      const connected = lanStatus?.state === 'connected' && lanStatus?.online === true;
      if (!alive || !connected || lanAppsLoading) return;
      const key = (lanStatus.serverUrl || '') + '|' + (lanStatus.fingerprint256 || '');
      if (!force && lanAppsFor === key && lanApps) return;
      lanAppsLoading = true; renderLanApps();
      try {
        const result = await MH.api.get('/api/remote/lan/apps', { signal: controller.signal });
        if (!alive) return;
        lanApps = Array.isArray(result?.apps) ? result.apps : []; lanAppsFor = key; lanAppsError = '';
      } catch (e) { if (alive && e.name !== 'AbortError') lanAppsError = '暂时读不到局域网已配对设备。'; }
      finally { lanAppsLoading = false; if (alive) renderLanApps(); }
    }

    function removeApp(id, isLan) {
      const curApps = isLan ? lanApps : apps;
      const app = (curApps || []).find(a => a.id === id);
      if (!app) return;
      const busySet = isLan ? lanAppsBusy : appsBusy;
      MH.confirm({ title: '移除“' + (app.name || '这台手机') + '”？', desc: '这台手机会立即退出登录，看不到任何任务。之后需要重新配对才能使用。', ok: '移除', danger: true, onOk: async () => {
        busySet.add(id); isLan ? renderLanApps() : renderApps();
        try {
          await MH.api.del((isLan ? '/api/remote/lan/apps/' : '/api/remote/apps/') + encodeURIComponent(id));
          if (!alive) return;
          if (isLan) lanApps = (lanApps || []).filter(a => a.id !== id);
          else apps = (apps || []).filter(a => a.id !== id);
          MH.toast('已移除 ' + (app.name || '手机'));
        } catch (e) { if (alive) (isLan ? lanError : error)(failure(e)); }
        finally { busySet.delete(id); if (alive) isLan ? renderLanApps() : renderApps(); }
      } });
    }

    function updateChannelDots() {
      const cDot = $('[data-ch-dot="cloud"]'), lDot = $('[data-ch-dot="lan"]');
      const cOn = !statusUnavailable && status?.state === 'connected' && status?.online === true;
      const lOn = lanStatus?.state === 'connected' && lanStatus?.online === true;
      if (cDot) cDot.className = 'remote-ch-dot' + (cOn ? ' is-on' : '');
      if (lDot) lDot.className = 'remote-ch-dot' + (lOn ? ' is-on' : '');
    }

    function update() {
      if (!alive) return;
      const connected = !statusUnavailable && status?.state === 'connected' && status?.online === true;
      text('[data-r-state]', busy ? '正在处理…' : statusUnavailable ? '连接状态待确认' : STATUS[status?.state] || '正在读取连接状态…');
      const tile = $('[data-r-tile]');
      if (tile) tile.className = 'remote-status-tile' + (connected ? ' is-ok' : status?.state === 'error' || statusUnavailable ? ' is-err' : status?.state === 'connecting' || busy ? ' is-busy' : '');
      const autoBadge = $('[data-r-auto-badge]'), wbBadge = $('[data-r-wb-badge]');
      if (autoBadge) autoBadge.hidden = !(status?.rememberDevice === true);
      if (wbBadge) wbBadge.hidden = !(connected && status?.workbench === true);
      const synced = status?.lastSyncAt && Number.isFinite(Date.parse(status.lastSyncAt));
      const shared = connected && v2() && Number.isInteger(status.sharedCount) ? '正在共享 ' + status.sharedCount + ' 个任务' + (status.truncated ? '（只取最近 200 个）' : '') + '。' : '';
      const wbErr = status?.workbenchError && knownErrors[status.workbenchError] ? ' ' + knownErrors[status.workbenchError] : '';
      text('[data-r-detail]', (shared + (synced ? '最近同步 ' + MH.ago(status.lastSyncAt) + '。' : '') + (statusUnavailable ? '无法读取当前连接，请刷新状态。' : knownErrors[status?.lastError] || (connected ? '' : status?.state === 'error' ? '连接未恢复。检查网络后重新输入设备凭据连接。' : '电脑需要保持开机，并运行彗心。')) || '电脑需保持开机，任务由这台电脑执行。') + wbErr);
      const supportsAll = !status || v2();
      if (!supportsAll && mode === 'all') mode = 'selected';
      const modeBar = $('[data-r-mode]');
      if (modeBar) modeBar.hidden = !supportsAll;
      root.querySelectorAll('[data-mode]').forEach(b => { const on = b.dataset.mode === mode; b.setAttribute('aria-checked', String(on)); b.setAttribute('aria-pressed', String(on)); b.tabIndex = on ? 0 : -1; b.disabled = busy; });
      if (modeBar && !modeBar.hidden && MH.motion && typeof MH.motion.syncGliders === 'function') {
        MH.motion.syncGliders(modeBar, !mountedOnce ? { instant: true } : undefined);
      }
      revealToggle($('[data-r-picker]'), mode === 'selected', mountedOnce);
      const total = shareableRows().length;
      text('[data-r-mode-copy]', mode === 'all' ? '共享全部未归档任务（当前 ' + total + ' 个，最多同步最近 200 个），以后新建的任务也会自动共享。' : '只共享你勾选的任务，最多 ' + MAX_SELECTED + ' 个。');
      text('[data-r-count]', mode === 'all' ? '' : selected.size + ' / ' + MAX_SELECTED);
      if (rememberBox) { rememberBox.checked = remember; rememberBox.disabled = busy; }
      text('[data-r-token-help]', remember
        ? '连接成功后会存入本机系统密钥环，用于彗心重启后自动重连；不会写入明文配置或浏览器存储。'
        : '由服务器管理员提供。只用于这次连接，不保存到浏览器；彗心重启后需要重新输入。');
      const wbAllowed = supportsAll && mode === 'all';
      if (!wbAllowed && workbench) workbench = false;
      if (workbenchBox) { workbenchBox.checked = workbench && wbAllowed; workbenchBox.disabled = busy || !wbAllowed; }
      const wbRow = $('[data-r-wb-row]');
      if (wbRow) wbRow.classList.toggle('is-disabled', !wbAllowed);
      text('[data-r-wb-note]', wbAllowed
        ? '同步账号额度缓存、定时任务状态、待审核记忆计数与技能/MCP 概况（手机端只读，不可修改）。'
        : '需切换到“全部任务”后才能开启工作台只读摘要。');
      buttons.forEach(b => { b.disabled = busy; });
      const setDis = (sel, val) => { const el = $(sel); if (el) el.disabled = val; };
      setDis('[data-remote="refresh"]', busy || reading);
      setDis('[data-remote="clear-selection"]', busy || !selected.size);
      setDis('[data-remote="select-visible"]', busy || !visibleIds.some(id => !selected.has(id)) || selected.size >= MAX_SELECTED);
      text('[data-remote="select-visible"]', query.trim() ? '全选结果' : '全选');
      setDis('[data-remote="disconnect"]', busy || !status || status.state === 'disconnected');
      setDis('[data-remote="pair"]', busy || !connected);
      text('[data-remote="connect"]', status?.state === 'error' ? '重新连接' : connected ? '应用并重新连接' : '连接并共享');
      if (server) server.disabled = busy;
      if (token) token.disabled = busy;
      if (search) search.disabled = busy;
      text('[data-r-server-hint]', status?.serverUrl || (server ? server.value.trim() : ''));
      if (list) list.querySelectorAll('input').forEach(i => { i.disabled = busy; });
      const remain = pairing ? Math.max(0, Math.ceil((Date.parse(pairing.expiresAt) - Date.now()) / 1000)) : 0;
      revealToggle($('[data-r-pair]'), Boolean(pairing), mountedOnce);
      text('[data-r-code]', remain ? pairing.code : pairing ? '已过期' : '');
      const codeEl = $('[data-r-code]');
      if (codeEl) codeEl.classList.toggle('is-expired', !!pairing && !remain);
      text('[data-r-expiry]', remain ? Math.floor(remain / 60) + ':' + String(remain % 60).padStart(2, '0') + ' 后失效 · 只能用一次' : '请重新生成');
      setDis('[data-remote="copy"]', busy || !remain || !connected);
      setDis('[data-remote="copy-qr"]', busy || !remain || !connected || !pairing?.qr);
      text('[data-remote="pair"]', pairing ? '重新生成' : '生成二维码与配对码');
      text('[data-r-pair-note]', pairing ? '' : connected ? '二维码与配对码 5 分钟内有效，手机不需要设备凭据。' : '先连接服务器，再生成配对码。');
      text('[data-r-mobile-url]', pairing?.mobileUrl || '');
      const qrBox = $('[data-r-qr]');
      if (qrBox) {
        const nextKey = pairing?.qr && remain ? JSON.stringify(pairing.qr) : '';
        if (qrBox._qrKey !== nextKey) {
          qrBox._qrKey = nextKey;
          qrBox.innerHTML = nextKey ? qrSvg(nextKey, 152) : '';
        }
        qrBox.hidden = !nextKey;
      }
      renderApps();
      updateChannelDots();
      mountedOnce = true;
    }

    function updateLan() {
      if (!alive) return;
      const active = lanStatus?.state === 'connected' && lanStatus?.online === true;
      const runningOrStarting = lanStatus && lanStatus.state !== 'disconnected';
      text('[data-lan-state]', lanBusy ? '正在处理…' : LAN_STATUS[lanStatus?.state] || '未开启');
      const tile = $('[data-lan-tile]');
      if (tile) tile.className = 'remote-status-tile' + (active ? ' is-ok' : lanStatus?.state === 'error' ? ' is-err' : lanStatus?.state === 'connecting' || lanBusy ? ' is-busy' : '');
      const ephBadge = $('[data-lan-ephemeral]'), wbBadge = $('[data-lan-wb-badge]');
      if (ephBadge) ephBadge.hidden = !(active && lanStatus?.ephemeral === true);
      if (wbBadge) wbBadge.hidden = !(active && lanStatus?.workbench === true);
      const shared = active && Number.isInteger(lanStatus.sharedCount) ? '正在共享 ' + lanStatus.sharedCount + ' 个任务' + (lanStatus.truncated ? '（只取最近 200 个）' : '') + '。' : '';
      const synced = lanStatus?.lastSyncAt && Number.isFinite(Date.parse(lanStatus.lastSyncAt));
      const wbErr = lanStatus?.workbenchError && knownErrors[lanStatus.workbenchError] ? ' ' + knownErrors[lanStatus.workbenchError] : '';
      text('[data-lan-detail]', (active
        ? '监听 ' + (lanStatus.serverUrl || '') + ' · ' + shared + (synced ? '最近同步 ' + MH.ago(lanStatus.lastSyncAt) + '。' : '')
        : knownErrors[lanStatus?.lastError] || '同一局域网下手机直连这台电脑，无需云端中继服务器。默认关闭，重启彗心后需手动开启。') + wbErr);

      const fpBar = $('[data-lan-fp-bar]');
      if (fpBar) {
        fpBar.hidden = !(active && lanStatus?.fingerprint256);
        text('[data-lan-fp]', shortFp(lanStatus?.fingerprint256 || ''));
      }

      // Candidate local private IPv4 chips
      const ipsBox = $('[data-lan-ips]');
      if (ipsBox) {
        const addrs = Array.isArray(lanStatus?.addresses) ? lanStatus.addresses : [];
        ipsBox.hidden = !addrs.length || runningOrStarting;
        if (addrs.length) {
          const curIp = lanHost ? lanHost.value.trim() : '';
          const html = '<span class="remote-ips-label">本机检测到的局域网地址：</span>' + addrs.map(a =>
            '<button type="button" class="remote-ip-chip' + (curIp === a.address ? ' is-on' : '') + '" data-lan-pick-ip="' + esc(a.address) + '">' +
            '<span>' + esc(a.address) + '</span><small>' + esc(a.name || '') + '</small></button>'
          ).join('');
          if (ipsBox.innerHTML !== html) ipsBox.innerHTML = html;
        }
      }

      const modeBar = $('[data-lan-mode]');
      root.querySelectorAll('[data-lan-mode-btn]').forEach(b => {
        const on = b.dataset.lanModeBtn === lanMode;
        b.setAttribute('aria-checked', String(on)); b.setAttribute('aria-pressed', String(on));
        b.tabIndex = on ? 0 : -1; b.disabled = lanBusy || !!runningOrStarting;
      });
      if (modeBar && channel === 'lan' && MH.motion && typeof MH.motion.syncGliders === 'function') {
        MH.motion.syncGliders(modeBar);
      }
      revealToggle($('[data-lan-picker]'), lanMode === 'selected', mountedOnce);
      const total = shareableRows().length;
      text('[data-lan-mode-copy]', lanMode === 'all' ? '共享全部未归档任务（当前 ' + total + ' 个，最多最近 200 个）。' : '默认只共享勾选的任务，最多 ' + MAX_SELECTED + ' 个。');
      text('[data-lan-count]', lanMode === 'all' ? '' : lanSelected.size + ' / ' + MAX_SELECTED);

      const wbAllowed = lanMode === 'all';
      if (!wbAllowed && lanWorkbench) lanWorkbench = false;
      if (lanWorkbenchBox) { lanWorkbenchBox.checked = lanWorkbench && wbAllowed; lanWorkbenchBox.disabled = lanBusy || !!runningOrStarting || !wbAllowed; }
      const wbRow = $('[data-lan-wb-row]');
      if (wbRow) wbRow.classList.toggle('is-disabled', !wbAllowed || !!runningOrStarting);
      text('[data-lan-wb-note]', wbAllowed
        ? '同步额度缓存、定时任务状态、待审核记忆与技能/MCP 概况（手机端只读）。'
        : '需切换到“全部任务”后才能开启工作台只读摘要。');
      text('[data-lan-lock-note]', runningOrStarting
        ? '局域网直连正在运行。若需更换地址、端口或共享范围，请先点击下方“停止直连”。'
        : '仅允许绑定本机私网 IPv4（10.x / 172.16-31.x / 192.168.x），只对外开放 HTTPS /remote/app/*，不暴露桌面管理接口。');

      lanButtons.forEach(b => { b.disabled = lanBusy; });
      const setDis = (sel, val) => { const el = $(sel); if (el) el.disabled = val; };
      setDis('[data-lan="refresh"]', lanBusy || lanReading);
      setDis('[data-lan="connect"]', lanBusy || !!runningOrStarting);
      setDis('[data-lan="disconnect"]', lanBusy || !runningOrStarting);
      setDis('[data-lan="pair"]', lanBusy || !active);
      setDis('[data-lan="clear-selection"]', lanBusy || !!runningOrStarting || !lanSelected.size);
      setDis('[data-lan="select-visible"]', lanBusy || !!runningOrStarting || !lanVisibleIds.some(id => !lanSelected.has(id)) || lanSelected.size >= MAX_SELECTED);
      text('[data-lan="select-visible"]', lanQuery.trim() ? '全选结果' : '全选');
      if (lanHost) lanHost.disabled = lanBusy || !!runningOrStarting;
      if (lanPort) lanPort.disabled = lanBusy || !!runningOrStarting;
      if (lanSearch) lanSearch.disabled = lanBusy || !!runningOrStarting;
      if (lanList) lanList.querySelectorAll('input').forEach(i => { i.disabled = lanBusy || !!runningOrStarting; });

      const remain = lanPairing ? Math.max(0, Math.ceil((Date.parse(lanPairing.expiresAt) - Date.now()) / 1000)) : 0;
      revealToggle($('[data-lan-pair]'), Boolean(lanPairing), mountedOnce);
      text('[data-lan-code]', remain ? lanPairing.code : lanPairing ? '已过期' : '');
      const lCodeEl = $('[data-lan-code]');
      if (lCodeEl) lCodeEl.classList.toggle('is-expired', !!lanPairing && !remain);
      text('[data-lan-expiry]', remain ? Math.floor(remain / 60) + ':' + String(remain % 60).padStart(2, '0') + ' 后失效 · 只能用一次' : '请重新生成');
      text('[data-lan-pair-fp]', shortFp(lanPairing?.fingerprint256 || lanStatus?.fingerprint256 || ''));
      setDis('[data-lan="copy"]', lanBusy || !remain || !active);
      setDis('[data-lan="copy-qr"]', lanBusy || !remain || !active || !lanPairing?.qr);
      text('[data-lan="pair"]', lanPairing ? '重新生成二维码' : '生成局域网二维码');
      text('[data-lan-pair-note]', lanPairing ? '' : active ? '二维码包含 HTTPS 地址、配对码与证书 SHA-256 指纹，5 分钟内有效。' : '先开启局域网直连，再生成扫码配对信息。');
      const lQrBox = $('[data-lan-qr]');
      if (lQrBox) {
        const nextKey = lanPairing?.qr && remain ? JSON.stringify(lanPairing.qr) : '';
        if (lQrBox._qrKey !== nextKey) {
          lQrBox._qrKey = nextKey;
          lQrBox.innerHTML = nextKey ? qrSvg(nextKey, 168) : '';
        }
        lQrBox.hidden = !nextKey;
      }
      renderLanApps();
      updateChannelDots();
    }

    async function refresh() {
      if (!alive || busy || reading) return;
      reading = true; const seq = version; update();
      try {
        const result = await MH.api.get('/api/remote/status', { signal: controller.signal });
        if (!alive || seq !== version) return;
        if (statusUnavailable) error('');
        statusUnavailable = false;
        status = result;
        if (!loaded) {
          loaded = true;
          if (server && !server.value && result.serverUrl) server.value = result.serverUrl;
          if (!selectionEdited) selected = new Set(result.sessionIds || []);
          if (!modeEdited) mode = !v2() ? 'selected' : result.shareMode === 'selected' && (result.sessionIds || []).length ? 'selected' : 'all';
          if (!rememberEdited) remember = result.rememberDevice === true;
          if (!workbenchEdited) workbench = result.workbench === true;
          sessions();
        }
        if (!status.online) pairing = null;
        if (status.state !== 'connected') { apps = null; appsFor = ''; appsError = ''; }
      } catch (e) { if (alive && seq === version && e.name !== 'AbortError') { statusUnavailable = true; pairing = null; error(failure(e)); } }
      finally { reading = false; update(); loadApps(false); }
    }

    async function refreshLan() {
      if (!alive || lanBusy || lanReading) return;
      lanReading = true; lanTouched = true; const seq = lanVersion; updateLan();
      try {
        const result = await MH.api.get('/api/remote/lan/status', { signal: controller.signal });
        if (!alive || seq !== lanVersion) return;
        lanStatus = result;
        if (!lanLoaded) {
          lanLoaded = true;
          if (lanHost && !lanHost.value) {
            if (result.serverUrl) {
              try {
                const u = new URL(result.serverUrl);
                lanHost.value = u.hostname;
                if (lanPort && u.port) lanPort.value = u.port;
              } catch {}
            } else if (Array.isArray(result.addresses) && result.addresses[0]?.address) {
              lanHost.value = result.addresses[0].address;
            }
          }
          if (!lanSelectionEdited && Array.isArray(result.sessionIds) && result.sessionIds.length) lanSelected = new Set(result.sessionIds);
          if (!lanModeEdited && result.shareMode) lanMode = result.shareMode;
          if (!lanWorkbenchEdited) lanWorkbench = result.workbench === true;
          sessions();
        }
        if (!lanStatus.online) { lanPairing = null; lanApps = null; lanAppsFor = ''; }
      } catch (e) { if (alive && seq === lanVersion && e.name !== 'AbortError') lanError(failure(e)); }
      finally { lanReading = false; updateLan(); loadLanApps(false); }
    }

    async function run(kind) {
      if (busy || !alive) return;
      let body = {}, failed = false;
      if (kind === 'connect') {
        const form = $('[data-r-cloud-form]') || root.querySelector('form');
        if (form && typeof form.reportValidity === 'function' && !form.reportValidity()) return;
        if (mode === 'selected' && (!selected.size || selected.size > MAX_SELECTED)) { error('请选择 1 至 ' + MAX_SELECTED + ' 个要共享的任务，或改为共享全部任务。'); (list.querySelector('input') || search)?.focus?.(); return; }
        body = { serverUrl: server.value.trim(), deviceToken: token.value, sessionIds: mode === 'all' ? [] : [...selected] };
        if (v2()) body.shareMode = mode;
        if (remember) body.rememberDevice = true;
        if (mode === 'all' && workbench) body.workbench = true;
        token.value = '';
      }
      if (kind !== 'pair') pairing = null;
      busy = true; version++; error(''); update();
      try {
        const result = await MH.api.post('/api/remote/' + (kind === 'pair' ? 'pairing' : kind), body, { signal: controller.signal });
        if (!alive) return;
        if (kind === 'pair') {
          if (typeof result?.code !== 'string' || !result.code || !Number.isFinite(Date.parse(result.expiresAt))) throw new Error('Invalid pairing response');
          pairing = result;
        } else {
          status = result; statusUnavailable = false; pairing = null;
          if (kind === 'disconnect') { apps = null; appsFor = ''; remember = false; rememberEdited = false; }
        }
      } catch (e) { failed = true; if (alive && e.name !== 'AbortError') error(failure(e)); }
      finally { body.deviceToken = ''; busy = false; update(); if (failed && kind !== 'pair') refresh(); else if (kind === 'connect') loadApps(true); }
    }

    async function runLan(kind) {
      if (lanBusy || !alive) return;
      let body = {}, failed = false;
      if (kind === 'connect') {
        const form = $('[data-r-lan-form]');
        if (form && typeof form.reportValidity === 'function' && !form.reportValidity()) return;
        const hostVal = lanHost ? lanHost.value.trim() : '';
        const portVal = lanPort ? Number(lanPort.value) : 8791;
        if (lanMode === 'selected' && (!lanSelected.size || lanSelected.size > MAX_SELECTED)) {
          lanError('请选择 1 至 ' + MAX_SELECTED + ' 个要共享的任务，或改为共享全部任务。');
          (lanList?.querySelector('input') || lanSearch)?.focus?.();
          return;
        }
        body = {
          host: hostVal,
          port: Number.isInteger(portVal) ? portVal : 8791,
          shareMode: lanMode,
          sessionIds: lanMode === 'all' ? [] : [...lanSelected],
          ...(lanMode === 'all' && lanWorkbench ? { workbench: true } : {}),
        };
      }
      if (kind !== 'pair') lanPairing = null;
      lanBusy = true; lanVersion++; lanError(''); updateLan();
      try {
        const result = await MH.api.post('/api/remote/lan/' + (kind === 'pair' ? 'pairing' : kind), body, { signal: controller.signal });
        if (!alive) return;
        if (kind === 'pair') {
          if (typeof result?.code !== 'string' || !result.code || !Number.isFinite(Date.parse(result.expiresAt))) throw new Error('Invalid pairing response');
          lanPairing = result;
        } else {
          lanStatus = result; lanPairing = null;
          if (kind === 'disconnect') { lanApps = null; lanAppsFor = ''; }
        }
      } catch (e) { failed = true; if (alive && e.name !== 'AbortError') lanError(failure(e)); }
      finally { lanBusy = false; updateLan(); if (failed && kind !== 'pair') refreshLan(); else if (kind === 'connect') loadLanApps(true); }
    }

    function setChannel(next) {
      if (channel === next) return;
      const bar = $('[data-r-channels]');
      if (bar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(bar);
      channel = next;
      root.querySelectorAll('[data-channel]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.channel === channel)));
      const cp = $('[data-r-panel="cloud"]'), lp = $('[data-r-panel="lan"]');
      if (cp) cp.hidden = channel !== 'cloud';
      if (lp) lp.hidden = channel !== 'lan';
      if (bar && MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(bar);
      if (channel === 'lan') {
        refreshLan();
        const lBar = $('[data-lan-mode]');
        if (lBar && MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(lBar, { instant: true });
      }
    }

    function setMode(next, isLan) {
      if (isLan) {
        if (lanMode === next || lanBusy || (lanStatus && lanStatus.state !== 'disconnected')) return;
        const bar = $('[data-lan-mode]');
        if (bar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(bar);
        lanMode = next; lanModeEdited = true; lanError(''); updateLan();
        if (lanMode === 'selected') lanSearch?.focus?.({ preventScroll: true });
        return;
      }
      if (mode === next || busy) return;
      const modeBar = $('[data-r-mode]');
      if (modeBar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(modeBar);
      mode = next; modeEdited = true; error(''); update();
      if (mode === 'selected') search?.focus?.({ preventScroll: true });
    }

    async function click(e) {
      const chBtn = e.target.closest?.('[data-channel]');
      if (chBtn) { setChannel(chBtn.dataset.channel); return; }
      const pickIp = e.target.closest?.('[data-lan-pick-ip]')?.dataset.lanPickIp;
      if (pickIp && lanHost && !lanHost.disabled) { lanHost.value = pickIp; lanError(''); updateLan(); return; }
      const appId = e.target.closest?.('[data-remote-app]')?.dataset.remoteApp;
      if (appId) { removeApp(appId, false); return; }
      const lanAppId = e.target.closest?.('[data-lan-app]')?.dataset.lanApp;
      if (lanAppId) { removeApp(lanAppId, true); return; }
      const modeBtn = e.target.closest?.('[data-mode]');
      if (modeBtn) { setMode(modeBtn.dataset.mode, false); return; }
      const lanModeBtn = e.target.closest?.('[data-lan-mode-btn]');
      if (lanModeBtn) { setMode(lanModeBtn.dataset.lanModeBtn, true); return; }

      const lanAct = e.target.closest?.('[data-lan]')?.dataset.lan;
      if (lanAct && lanAct !== 'connect') {
        if (lanAct === 'refresh') { lanError(''); await refreshLan(); loadLanApps(true); }
        else if (lanAct === 'clear-selection') { lanSelected.clear(); lanSelectionEdited = true; lanError(''); sessions(); }
        else if (lanAct === 'select-visible') selectMany(lanVisibleIds.filter(id => !MH.model.session?.(id)?.archived), true, true);
        else if (lanAct === 'copy-fp') {
          if (!lanStatus?.fingerprint256) return;
          const ok = await MH.stKit.copy(lanStatus.fingerprint256);
          if (alive) MH.toast(ok ? '已复制证书 SHA-256 指纹' : '复制失败');
        } else if (lanAct === 'copy-qr') {
          if (!lanPairing?.qr || Date.parse(lanPairing.expiresAt) <= Date.now()) return;
          const ok = await MH.stKit.copy(JSON.stringify(lanPairing.qr));
          if (alive) MH.toast(ok ? '已复制局域网扫码数据（含证书指纹），可在手机端粘贴配对' : '复制失败');
        } else if (lanAct === 'copy') {
          if (!lanPairing || Date.parse(lanPairing.expiresAt) <= Date.now()) return;
          const ok = await MH.stKit.copy('地址：' + lanPairing.serverUrl + '\n配对码：' + lanPairing.code + '\n证书指纹：' + lanPairing.fingerprint256);
          if (alive) MH.toast(ok ? '已复制局域网配对信息与证书指纹' : '复制失败');
        } else await runLan(lanAct);
        return;
      }

      const action = e.target.closest?.('[data-remote]')?.dataset.remote;
      if (!action || action === 'connect') return;
      if (action === 'refresh') { error(''); await refresh(); loadApps(true); }
      else if (action === 'clear-selection') { selected.clear(); selectionEdited = true; error(''); sessions(); }
      else if (action === 'select-visible') selectMany(visibleIds.filter(id => !MH.model.session?.(id)?.archived), true, false);
      else if (action === 'copy-qr') {
        if (!pairing?.qr || Date.parse(pairing.expiresAt) <= Date.now() || !status?.online) return;
        const ok = await MH.stKit.copy(JSON.stringify(pairing.qr));
        if (alive) MH.toast(ok ? '已复制扫码数据，可在手机端直接粘贴配对' : '复制失败');
      } else if (action === 'copy') {
        if (!pairing || Date.parse(pairing.expiresAt) <= Date.now() || !status?.online) return;
        const ok = await MH.stKit.copy('服务器：' + pairing.serverUrl + '\n配对码：' + pairing.code + (pairing.mobileUrl ? '\n浏览器访问：' + pairing.mobileUrl : ''));
        if (alive) MH.toast(ok ? '已复制服务器地址与配对码' : '复制失败，请手动填写配对码');
      } else await run(action);
    }

    function keydown(e) {
      if (e.target === search && e.key === 'Escape' && query) { e.preventDefault(); search.value = ''; query = ''; sessions(); return; }
      if (e.target === lanSearch && e.key === 'Escape' && lanQuery) { e.preventDefault(); lanSearch.value = ''; lanQuery = ''; sessions(); return; }
      const btn = e.target.closest?.('[data-mode]');
      if (btn && ['ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault(); setMode(btn.dataset.mode === 'all' ? 'selected' : 'all', false);
        root.querySelector('[data-mode="' + mode + '"]')?.focus?.();
      }
      const lBtn = e.target.closest?.('[data-lan-mode-btn]');
      if (lBtn && ['ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault(); setMode(lBtn.dataset.lanModeBtn === 'all' ? 'selected' : 'all', true);
        root.querySelector('[data-lan-mode-btn="' + lanMode + '"]')?.focus?.();
      }
    }

    function change(e) {
      if (e.target === rememberBox) { remember = !!e.target.checked; rememberEdited = true; update(); return; }
      if (e.target === workbenchBox) { workbench = !!e.target.checked; workbenchEdited = true; update(); return; }
      if (e.target === lanWorkbenchBox) { lanWorkbench = !!e.target.checked; lanWorkbenchEdited = true; updateLan(); return; }
      const d = e.target?.dataset || {};
      if (d.remoteGroup != null) {
        const ids = (groupMap.get(d.remoteGroup) || []).filter(s => !s.archived || selected.has(s.id)).map(s => s.id);
        const all = ids.length && ids.every(id => selected.has(id));
        selectMany(ids, !all, false);
        if (typeof CSS !== 'undefined') list?.querySelector('[data-remote-group="' + CSS.escape(d.remoteGroup) + '"]')?.focus?.({ preventScroll: true });
        return;
      }
      if (d.remoteLanGroup != null) {
        const ids = (lanGroupMap.get(d.remoteLanGroup) || []).filter(s => !s.archived || lanSelected.has(s.id)).map(s => s.id);
        const all = ids.length && ids.every(id => lanSelected.has(id));
        selectMany(ids, !all, true);
        if (typeof CSS !== 'undefined') lanList?.querySelector('[data-remote-lan-group="' + CSS.escape(d.remoteLanGroup) + '"]')?.focus?.({ preventScroll: true });
        return;
      }
      if (d.remoteSession) {
        selectionEdited = true;
        if (e.target.checked && selected.size >= MAX_SELECTED) { e.target.checked = false; error('最多选 ' + MAX_SELECTED + ' 个任务。需要更多请改为共享全部任务。'); return; }
        error('');
        if (e.target.checked) selected.add(d.remoteSession); else selected.delete(d.remoteSession);
        sessions();
        return;
      }
      if (d.remoteLanSession) {
        lanSelectionEdited = true;
        if (e.target.checked && lanSelected.size >= MAX_SELECTED) { e.target.checked = false; lanError('最多选 ' + MAX_SELECTED + ' 个任务。需要更多请改为共享全部任务。'); return; }
        lanError('');
        if (e.target.checked) lanSelected.add(d.remoteLanSession); else lanSelected.delete(d.remoteLanSession);
        sessions();
      }
    }

    const input = e => {
      if (e.target === search) { query = search.value; sessions(); }
      else if (e.target === lanSearch) { lanQuery = lanSearch.value; sessions(); }
      else if (e.target === lanHost) updateLan();
    };
    const submit = e => {
      e.preventDefault();
      if (e.target?.matches?.('[data-r-lan-form]')) runLan('connect');
      else run('connect');
    };
    const cloudForm = $('[data-r-cloud-form]') || root.querySelector('form');
    const lanForm = $('[data-r-lan-form]');
    root.addEventListener('click', click); root.addEventListener('change', change); root.addEventListener('input', input); root.addEventListener('keydown', keydown);
    cloudForm?.addEventListener('submit', submit);
    if (lanForm && lanForm !== cloudForm) lanForm.addEventListener('submit', submit);

    const off = MH.on('sessions', sessions);
    const timer = setInterval(() => { update(); refresh(); if (lanTouched) { updateLan(); refreshLan(); } }, 3000);
    const countdown = setInterval(() => { update(); if (lanTouched) updateLan(); }, 1000);
    const appsTimer = setInterval(() => { loadApps(true); if (lanTouched) loadLanApps(true); }, 30000);
    const lanInitTimer = typeof setTimeout === 'function' ? setTimeout(() => { if (alive) refreshLan(); }, 60) : null;
    sessions(); refresh();
    return () => {
      alive = false;
      if (token) token.value = '';
      pairing = null; lanPairing = null; selected.clear(); lanSelected.clear();
      controller.abort();
      clearInterval(timer); clearInterval(countdown); clearInterval(appsTimer);
      if (lanInitTimer && typeof clearTimeout === 'function') clearTimeout(lanInitTimer);
      off();
      root.removeEventListener('click', click); root.removeEventListener('change', change); root.removeEventListener('input', input); root.removeEventListener('keydown', keydown);
      cloudForm?.removeEventListener('submit', submit);
      if (lanForm && lanForm !== cloudForm) lanForm.removeEventListener('submit', submit);
    };
  }
  MH.remoteSettings = { render, mount, encodeQrMatrix, qrSvg };
})();
