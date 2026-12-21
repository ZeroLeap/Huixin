/* SSH sessions stay idle until a host is selected. All remote operations use the selected connection. */
(function () {
  'use strict';
  const MH = window.MH;
  const esc = MH.esc;
  const api = MH.api;
  const enc = encodeURIComponent;
  const base = '/api/ssh/';
  const chat = id => '/api/sessions/' + enc(id) + '/ssh';
  const endpoint = c => (c.user ? c.user + '@' : '') + c.host + (c.port !== 22 ? ':' + c.port : '');
  const ic = (name, cls = 'ic-sm') => (typeof MH.icon === 'function' ? MH.icon(name, cls) : '');
  const btn = (text, action, primary = false, iconName = '') =>
    '<button type="button" class="btn btn-sm btn-' + (primary ? 'primary' : 'secondary') + '" data-ssh="' + action + '">' +
    (iconName ? ic(iconName, 'ic-xs') : '') + text + '</button>';
  const labels = { cpu: 'CPU', memory: '内存', disk: '硬盘', network: '网络' };
  const metricHints = { cpu: '处理器负载', memory: '内存占用', disk: '根分区容量', network: '收发吞吐' };
  const tabs = { terminal: '终端', files: '远程文件', tunnels: '代理与隧道' };
  const tabIcons = { terminal: 'terminal', files: 'folder', tunnels: 'link' };
  const messages = {
    ssh_host_key_untrusted: 'SSH 未信任这台主机的指纹，请先在本机 OpenSSH 中核对。',
    ssh_authentication_failed: '公钥认证失败，请核对用户名、密钥和 ssh-agent。',
    ssh_too_many_authentication_failures: '远端因认证尝试次数过多断开了连接。',
    ssh_session_unavailable: '主机已断开，请重新连接。',
    ssh_session_closed: '当前 SSH 会话已关闭，请重新连接主机。',
    ssh_metrics_unavailable: '这台主机未能返回 Linux 资源指标。',
    openssh_client_missing: '本机未找到 OpenSSH 客户端。',
    openssh_client_start_failed: '本机无法启动 OpenSSH 客户端。',
    ssh_channel_failed: 'SSH 通道未建立，请检查主机、端口和网络。',
    ssh_channel_limit: '此连接已达到本机 12 个 SSH 进程的上限。',
    ssh_connection_limit: '工作区已达到 8 个 SSH 连接的上限，请先断开闲置连接。',
    ssh_remote_connection_limit: '远端同时等待认证的连接过多，已达到未认证连接上限。',
    ssh_remote_session_limit: '远端 SSH 会话数已达到上限。',
    ssh_session_rejected: '远端拒绝打开 SSH 会话通道。',
    ssh_operation_timeout: 'SSH 操作超时，请检查网络连通性后重试。',
    ssh_workspace_closed: 'SSH 工作区服务正在关闭或重启，请稍后重试。',
    ssh_output_limit: '命令返回内容超出单次输出上限。',
    invalid_ssh_destination: '主机地址或用户名格式无效，请检查后重试。',
    invalid_ssh_identity: '所选本机密钥不可用或已变更，请重新选择密钥。',
    sftp_channel_closed: 'SFTP 文件通道已关闭或未能建立',
    sftp_subsystem_rejected: '远端未能启动 SFTP 文件子系统',
    sftp_transfer_interrupted: 'SFTP 握手成功后，文件传输中断',
    sftp_unexpected_output: 'SFTP 握手时收到了额外文本',
    sftp_version_unsupported: '远端服务器 SFTP 协议版本不受支持（需要 SFTP v3）',
    sftp_malformed_packet: '远端返回的 SFTP 数据包不完整',
    sftp_invalid_packet_size: '远端返回的 SFTP 数据包长度异常',
    sftp_invalid_response: 'SFTP 服务端返回了无法识别的响应',
    sftp_invalid_realpath: '无法解析远端目录路径',
    sftp_invalid_read: '远端返回的文件片段长度异常',
    sftp_empty_directory_packet: '远端返回了无效的目录列表',
    invalid_remote_path: '远程路径无效或过长，请检查路径后重试',
    sftp_status_2: '远端目录或文件不存在，请核对路径',
    sftp_status_3: '没有权限访问该远端路径，请检查当前账号权限',
    sftp_status_4: '远端文件操作失败，请检查目录状态或磁盘空间',
    sftp_status_5: 'SFTP 请求格式无效',
    sftp_status_8: '远端服务器不支持该 SFTP 操作',
    sftp_atomic_replace_unsupported: '远端服务器不支持原子重命名写回，无法安全应用编辑',
    sftp_file_attributes_unsupported: '该文件包含特殊权限位或扩展属性，暂不支持直接写回',
    preview_requires_utf8_text: '该文件为二进制或非 UTF-8 编码，暂不支持文本预览',
    preview_regular_files_only: '仅支持预览普通文本文件',
    ssh_file_revision_conflict: '远端文件在预览后已发生变更，请重新读取后再提交',
    ssh_file_attributes_changed: '远端文件权限或属主已变化，请重新核对后再提交',
    ssh_edit_symlink_refused: '出于安全限制，暂不支持直接编辑符号链接文件',
    ssh_edit_regular_file_required: '仅支持编辑普通文件',
    ssh_file_edit_busy: '当前已有远程文件正在提交修改，请稍候重试',
    ssh_file_commit_outcome_unknown_reopen_preview: '写回结果未确认，请重新预览文件核对内容',
    ssh_proxy_port_in_use: '本机监听端口已被占用，请更换端口或设为 0 自动分配',
    ssh_proxy_upstream_unavailable: '远端目标端口无服务响应，请确认目标服务已启动',
    ssh_proxy_upstream_timeout: '远端目标服务响应超时',
    ssh_proxy_limit: '当前主机最多同时运行 4 个 HTTP 反向代理',
    SSH_HOST_NOT_FOUND: '未找到所选的已录入 SSH 主机，请核对别名，或输入 /ssh / 从「+」菜单重新选择。',
    SSH_HOST_AMBIGUOUS: 'SSH 主机引用匹配到多台主机，请输入 /ssh 或从「+」菜单选择具体主机以消歧。',
    SSH_TARGET_CHANGED: '已选 SSH 主机资料在等待期间发生变化，请核对后重新选择再发送。',
    SSH_BINDING_CHANGED: '已绑定的 SSH 主机已切换或断开，请重新核对后再发送。',
    ssh_catalog_unavailable: 'SSH 主机目录暂不可用，请稍后重试。',
  };
  const errorHints = {
    sftp_channel_closed: '文件连接在握手完成前关闭，未收到明确原因。指标使用独立连接。若重试仍失败，请核对同一时段的远端 SSH 日志。',
    sftp_subsystem_rejected: '指标与终端可以独立工作。请让管理员核对 Subsystem sftp 配置、服务程序及当前账号的访问策略。',
    sftp_transfer_interrupted: '请重新读取目录或文件。若刚提交过修改，请先核对远端内容。',
    sftp_unexpected_output: '请检查非交互会话的启动脚本或包装程序，避免向标准输出打印欢迎语等文本。',
    sftp_status_2: '请检查远端路径。根目录用 / 表示，当前目录用 . 表示。',
    sftp_status_3: '可切到终端核对 ls -la 权限，或换用具备读写权限的用户重新连接。',
    ssh_host_key_untrusted: '请先向管理员核实主机指纹，再通过本机 OpenSSH 核对登记。',
    ssh_authentication_failed: '请核对本机密钥对应的公钥是否已在远端账号授权。私钥应始终保留在本机。',
    ssh_too_many_authentication_failures: '请在连接表单中明确选择与账号匹配的密钥，避免连续尝试多把密钥。',
    ssh_channel_limit: '保活、指标、文件和转发共用本机进程额度。请等待在途请求结束，或关闭闲置的代理与隧道。',
    ssh_remote_connection_limit: '请暂停连续发起新连接，稍后重试。若持续出现，请让管理员核对 MaxStartups 和认证日志。',
    ssh_remote_session_limit: '请让管理员核对会话配额与 SSH 日志。MaxSessions 限制单条网络连接中的会话数。',
    ssh_session_rejected: '请核对远端账号的会话策略和服务日志。通道被拒绝时，客户端无法据此判断是否超限。',
  };
  const explain = e => {
    const raw = String(e?.code || e?.message || '').trim();
    if (messages[raw]) return messages[raw];
    if (/^sftp_status_\d+$/.test(raw)) return 'SFTP 服务端返回错误（' + raw.replace('sftp_status_', '状态码 ') + '）';
    return e?.message || '操作失败';
  };
  const diagnose = e => {
    const raw = String(e?.code || e?.message || '').trim();
    const title = explain(e);
    const hint = errorHints[raw] || '';
    const code = /^[a-z0-9_]+$/.test(raw) && raw !== title ? raw : '';
    return { title, hint, code };
  };
  const tell = e => MH.toast(explain(e));
  const option = (value, text) => '<option value="' + esc(value) + '">' + esc(text) + '</option>';
  const sessionBindings = new Map();
  let catalogCache = null; // { at, catalog, hosts, savedHosts, sessions, keys }
  let catalogInflight = null;
  const CATALOG_TTL_MS = 20000;

  function hostEndpoint(c) {
    if (!c) return '';
    return (c.user ? c.user + '@' : '') + (c.host || '') + (c.port && Number(c.port) !== 22 ? ':' + c.port : '');
  }
  function hostTitle(c) {
    if (!c) return '';
    return String(c.label || c.alias || c.host || c.id || '').trim();
  }
  function hostToken(c) {
    if (!c) return '';
    const raw = String(c.alias || c.label || c.host || c.id || '').trim();
    if (raw && !/\s/.test(raw)) return raw;
    return String(c.host || c.id || '').trim();
  }
  function normalizeHostItem(raw, fallbackSource) {
    if (!raw || typeof raw !== 'object') return null;
    const host = String(raw.host || '').trim();
    const rawId = String(raw.id || '').trim();
    if (!host && !rawId) return null;
    const portNum = Number(raw.port);
    const port = Number.isSafeInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 22;
    const user = String(raw.user || '').trim();
    const alias = String(raw.alias || (fallbackSource === 'config' ? rawId : '') || '').trim();
    const label = String(raw.label || alias || host || rawId || '').trim();
    // Always preserve canonical catalog[].id; never substitute terminal connectionId.
    const id = rawId || alias || hostEndpoint({ host, user, port });
    const source = raw.source || fallbackSource || 'config';
    return {
      id,
      alias: alias || (source === 'config' ? id : ''),
      label,
      host: host || id,
      user,
      port,
      authType: String(raw.authType || '').trim() || 'publickey',
      remotePath: String(raw.remotePath || '').trim(),
      os: String(raw.os || '').trim(),
      notes: String(raw.notes || '').trim(),
      tags: Array.isArray(raw.tags) ? raw.tags.map(t => String(t || '').trim()).filter(Boolean) : [],
      source,
      connected: Boolean(raw.connected || source === 'session'),
    };
  }
  function normalizeCatalog(discovery) {
    if (!discovery || typeof discovery !== 'object') return [];
    if (Array.isArray(discovery.catalog)) {
      return discovery.catalog.map(item => normalizeHostItem(item, item?.source)).filter(Boolean);
    }
    const out = [];
    const seen = new Set();
    const keyOf = item => [(item.id || '').toLowerCase(), (item.user || '').toLowerCase(), (item.host || '').toLowerCase(), item.port || 22].join('|');
    const push = (raw, source) => {
      const item = normalizeHostItem(raw, source);
      if (!item) return;
      const k = keyOf(item);
      if (seen.has(k)) return;
      seen.add(k);
      out.push(item);
    };
    // Never synthesize chat sshHostIds from raw terminal connectionId sessions when catalog[] is absent.
    (discovery.savedHosts || []).forEach(h => push(h, 'saved'));
    (discovery.hosts || []).forEach(h => push(h, 'config'));
    return out;
  }
  function hostById(id) {
    const key = String(id || '').trim().toLowerCase();
    if (!key || !catalogCache) return null;
    return catalogCache.catalog.find(h => String(h.id || '').trim().toLowerCase() === key) || null;
  }
  function resolveCatalogHosts(ids) {
    const out = [];
    const seen = new Set();
    for (const raw of Array.isArray(ids) ? ids : []) {
      const id = String(typeof raw === 'string' ? raw : (raw && raw.id) || '').trim();
      if (!id) continue;
      const key = id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const found = hostById(id);
      if (found) out.push(found);
      else if (raw && typeof raw === 'object' && raw.host) out.push(normalizeHostItem(raw, raw.source || 'saved'));
      else out.push({ id, alias: id, label: id, host: id, user: '', port: 22, authType: 'config', remotePath: '', os: '', notes: '', tags: [], source: 'saved', connected: false, _pendingCatalog: true });
      if (out.length >= 8) break;
    }
    return out;
  }
  function applyDiscoverySnapshot(discovery) {
    const catalog = normalizeCatalog(discovery);
    catalogCache = {
      at: Date.now(),
      catalog,
      hosts: Array.isArray(discovery?.hosts) ? discovery.hosts : [],
      savedHosts: Array.isArray(discovery?.savedHosts) ? discovery.savedHosts : [],
      sessions: Array.isArray(discovery?.sessions) ? discovery.sessions : [],
      keys: Array.isArray(discovery?.keys) ? discovery.keys : [],
    };
    return catalogCache;
  }
  function invalidateHosts() {
    catalogCache = null;
  }
  function cachedHosts() {
    return catalogCache ? catalogCache.catalog.slice() : [];
  }
  async function listHosts(opts) {
    const force = Boolean(opts && opts.force);
    if (!force && catalogCache && Date.now() - catalogCache.at < CATALOG_TTL_MS) {
      return { ...catalogCache, catalog: catalogCache.catalog.slice() };
    }
    if (!force && catalogInflight) return catalogInflight;
    const req = Promise.resolve().then(() => api.get(base + 'discovery')).then(discovery => {
      const snap = applyDiscoverySnapshot(discovery);
      return { ...snap, catalog: snap.catalog.slice() };
    }).finally(() => {
      if (catalogInflight === req) catalogInflight = null;
    });
    catalogInflight = req;
    return req;
  }
  async function saveHost(payload) {
    const res = await api.post(base + 'hosts/save', payload);
    if (res && (Array.isArray(res.catalog) || Array.isArray(res.savedHosts))) {
      applyDiscoverySnapshot({
        ...(catalogCache || {}),
        savedHosts: res.savedHosts || catalogCache?.savedHosts || [],
        catalog: res.catalog,
      });
    } else {
      invalidateHosts();
    }
    MH.emit?.('ssh:hosts-changed', { host: res?.host || null });
    return res;
  }
  async function removeHost(id) {
    const res = await api.post(base + 'hosts/remove', { id });
    if (res && (Array.isArray(res.catalog) || Array.isArray(res.savedHosts))) {
      applyDiscoverySnapshot({
        ...(catalogCache || {}),
        savedHosts: res.savedHosts || [],
        catalog: res.catalog,
      });
    } else {
      invalidateHosts();
    }
    MH.emit?.('ssh:hosts-changed', { removedId: id });
    return res;
  }
  function openQuickAdd(options) {
    const opts = options || {};
    const initial = opts.initial || {};
    MH.modal({
      title: initial.id ? '编辑 SSH 主机' : '录入 SSH 主机',
      desc: '录入后可在输入框输入 /ssh 或点「+」菜单快速选择发给 AI（仅保存连接元数据，不保存密码或私钥）。',
      width: 520,
      body:
        '<form class="ssh-edit ssh-quick-add">' +
          '<div class="ssh-qa-grid">' +
            '<label>名称 / 备注名<input name="label" value="' + esc(initial.label || '') + '" placeholder="例如：生产后端 prod-web" required autocomplete="off"></label>' +
            '<label>短别名（/ssh 识别用）<input name="alias" value="' + esc(initial.alias || '') + '" placeholder="例如：prod-web" autocomplete="off"></label>' +
            '<label>主机地址 / IP<input name="host" value="' + esc(initial.host || '') + '" placeholder="192.168.1.10 或 server.example.com" required autocomplete="off"></label>' +
            '<label>用户名<input name="user" value="' + esc(initial.user || '') + '" placeholder="root / ubuntu" autocomplete="off"></label>' +
            '<label>端口<input type="number" name="port" value="' + esc(String(initial.port || 22)) + '" min="1" max="65535" required></label>' +
            '<label>默认远端目录<input name="remotePath" value="' + esc(initial.remotePath || '') + '" placeholder="/srv/app" autocomplete="off"></label>' +
            '<label>系统 / 环境<input name="os" value="' + esc(initial.os || '') + '" placeholder="Ubuntu 24.04 / Docker" autocomplete="off"></label>' +
            '<label>标签（逗号分隔）<input name="tags" value="' + esc(Array.isArray(initial.tags) ? initial.tags.join(', ') : (initial.tags || '')) + '" placeholder="prod, nginx, api" autocomplete="off"></label>' +
          '</div>' +
          '<label>备注说明<input name="notes" value="' + esc(initial.notes || '') + '" placeholder="服务说明、日志路径或注意事项…" autocomplete="off"></label>' +
          '<p class="field-error" data-ssh-qa-err role="alert" hidden></p>' +
          '<div class="ssh-edit-actions">' +
            '<button type="button" class="btn btn-ghost btn-sm" data-close>取消</button>' +
            '<button type="submit" class="btn btn-primary btn-sm">保存主机</button>' +
          '</div>' +
        '</form>',
      onMount(dlg, close) {
        const form = dlg.querySelector('form');
        const errEl = dlg.querySelector('[data-ssh-qa-err]');
        const submitBtn = form.querySelector('button[type="submit"]');
        form.elements.label?.focus();
        form.onsubmit = e => {
          e.preventDefault();
          if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
          const f = form.elements;
          const label = String(f.label.value || '').trim();
          const host = String(f.host.value || '').trim();
          const alias = String(f.alias.value || '').trim();
          const user = String(f.user.value || '').trim();
          const port = Number(f.port.value) || 22;
          const remotePath = String(f.remotePath.value || '').trim();
          const os = String(f.os.value || '').trim();
          const notes = String(f.notes.value || '').trim();
          const tags = String(f.tags.value || '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
          if (!host) {
            if (errEl) { errEl.textContent = '请填写主机地址或 IP'; errEl.hidden = false; }
            return;
          }
          withButton(submitBtn, async () => {
            try {
              const res = await saveHost({
                ...(initial.id ? { id: initial.id } : {}),
                label: label || alias || host,
                alias: alias || undefined,
                host,
                user,
                port,
                remotePath,
                os,
                notes,
                tags,
              });
              const savedRaw = (res?.host?.id && hostById(res.host.id)) || res?.host || { label: label || alias || host, alias, host, user, port, remotePath, os, notes, tags };
              const saved = normalizeHostItem(savedRaw, 'saved');
              MH.toast('已保存 SSH 主机：' + hostTitle(saved), { icon: 'check-circle' });
              close();
              if (typeof opts.onSaved === 'function' && saved) opts.onSaved(saved);
            } catch (err) {
              if (errEl) { errEl.textContent = explain(err); errEl.hidden = false; }
              else tell(err);
            }
          });
        };
      }
    });
  }
  if (typeof MH.on === 'function') {
    MH.on('ssh:changed', invalidateHosts);
  }

  function supportsSession(session) {
    return !!session && !session.archived && !session.spaceId && !session.groupChat && !session.groupLane &&
      !session.parentSessionId && !MH.model.nativeHistoryReadOnly?.(session, session.engine);
  }
  const bindingKey = b => (b ? [b.id || '', b.connectionId || '', endpoint(b)].join('|') : '');
  function syncBinding(sid, binding) {
    if (!sid) return;
    const next = binding || null;
    const prev = sessionBindings.get(sid) || null;
    if (next) sessionBindings.set(sid, next);
    else sessionBindings.delete(sid);
    if (bindingKey(prev) !== bindingKey(next)) {
      MH.emit('ssh:binding-sync', { sessionId: sid, binding: next });
    }
  }

  function reducedMotion() {
    const mode = document.documentElement?.dataset?.motion;
    if (mode === 'reduced') return true;
    if (mode === 'full') return false;
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function formatBytes(value) {
    if (!Number.isFinite(value)) return '—';
    const index = Math.max(0, Math.min(3, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024))));
    return (value / 1024 ** index).toFixed(index && value / 1024 ** index < 10 ? 1 : 0) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][index];
  }

  function metricValue(sample, key) {
    const metric = sample?.[key];
    if (!metric) return null;
    if (key === 'network') return metric.rxBytesPerSecond + metric.txBytesPerSecond;
    return key === 'cpu' ? metric.percent : (metric.totalBytes ? metric.usedBytes / metric.totalBytes * 100 : null);
  }

  function metricLabel(value, key) {
    return !Number.isFinite(value) ? '—' : key === 'network' ? formatBytes(value) + '/s' : value.toFixed(1) + '%';
  }

  function metricSubText(sample, key) {
    const m = sample?.[key];
    if (!m) return metricHints[key] || '';
    if (key === 'memory' || key === 'disk') {
      return m.totalBytes ? formatBytes(m.usedBytes) + ' / ' + formatBytes(m.totalBytes) : metricHints[key];
    }
    if (key === 'network') {
      return '↓ ' + formatBytes(m.rxBytesPerSecond) + '/s · ↑ ' + formatBytes(m.txBytesPerSecond) + '/s';
    }
    return '实时 CPU 采样';
  }

  function metricBarPct(sample, key, allPoints) {
    const val = metricValue(sample, key);
    if (!Number.isFinite(val)) return 0;
    if (key !== 'network') return Math.max(0, Math.min(100, val));
    if (val <= 0) return 0;
    const peak = Math.max(...allPoints.map(p => metricValue(p, 'network')).filter(Number.isFinite), val, 1024);
    return Math.max(10, Math.min(100, (val / peak) * 100));
  }

  function metricTone(pct, key) {
    if (key === 'network') return 'is-net';
    if (pct >= 90) return 'is-err';
    if (pct >= 75) return 'is-warn';
    return '';
  }

  function fileIconName(entry) {
    if (entry.kind === 'directory') return 'folder';
    const ext = (String(entry.name || '').split('.').pop() || '').toLowerCase();
    if (/^(js|mjs|cjs|ts|tsx|jsx|py|sh|bash|zsh|go|rs|c|h|cpp|java|rb|php|css|scss|html|xml|json|ya?ml|toml|conf|ini|env|sql|dockerfile)$/.test(ext)) return 'file-code';
    if (/^(md|txt|log|csv|tsv|rst)$/.test(ext)) return 'file-text';
    return 'file';
  }

  function parseCrumbs(rawPath) {
    const clean = String(rawPath || '.').replace(/\\/g, '/').trim() || '.';
    if (clean === '/' || clean === '.') return [{ label: clean === '/' ? '/' : '~', path: clean }];
    const abs = clean.startsWith('/');
    const parts = clean.split('/').filter(Boolean);
    const list = [{ label: abs ? '/' : '~', path: abs ? '/' : '.' }];
    let acc = abs ? '' : '';
    for (const part of parts) {
      if (part === '.') continue;
      acc = abs ? (acc + '/' + part) : (acc ? acc + '/' + part : part);
      list.push({ label: part, path: acc });
    }
    return list;
  }

  function formatDiffHtml(raw) {
    const text = String(raw || '');
    if (!text) return esc('无差异');
    return text.split('\n').map(line => {
      let cls = 'ssh-diff-ctx';
      if (line.startsWith('@@')) cls = 'ssh-diff-hunk';
      else if (line.startsWith('+++') || line.startsWith('---')) cls = 'ssh-diff-meta';
      else if (line.startsWith('+')) cls = 'ssh-diff-add';
      else if (line.startsWith('-')) cls = 'ssh-diff-del';
      return '<span class="ssh-diff-line ' + cls + '">' + esc(line) + '</span>';
    }).join('\n');
  }

  async function copyText(text, successMsg) {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
        document.body.append(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      MH.toast(successMsg || '已复制');
    } catch {
      MH.toast('复制失败，请手动选中复制');
    }
  }

  async function withButton(button, run) {
    if (button?.disabled) return;
    if (button) button.disabled = true;
    try { await run(); } catch (e) { tell(e); } finally { if (button) button.disabled = false; }
  }

  function hostForm(host, discovery, select, caption) {
    applyDiscoverySnapshot(discovery);
    const hosts = discovery.hosts || [], savedHosts = discovery.savedHosts || [], keys = discovery.keys || [], sessions = discovery.sessions || [];
    const activeSessionsHtml = sessions.length
      ? '<section class="ssh-section" aria-label="活跃连接">' +
          '<div class="ssh-sec-head"><span class="ssh-sec-title">活跃连接</span><span class="ssh-sec-count tnum">' + sessions.length + '</span></div>' +
          '<div class="ssh-cards">' + sessions.map((c, i) =>
            '<button type="button" class="ssh-host" data-use="' + i + '">' +
              '<span class="ssh-host-main">' +
                '<span class="ssh-dot dot-live" aria-hidden="true"></span>' +
                '<span class="ssh-host-meta">' +
                  '<strong class="mono">' + esc(endpoint(c)) + '</strong>' +
                  '<span class="ssh-host-sub tnum">端口 :' + esc(String(c.port || 22)) + (c.user ? ' · ' + esc(c.user) : '') + '</span>' +
                '</span>' +
              '</span>' +
              '<span class="ssh-host-tail"><small class="ssh-host-state">已连接</small>' + ic('chevron-right', 'ic-xs ssh-host-chev') + '</span>' +
            '</button>'
          ).join('') + '</div>' +
        '</section>'
      : '';

    const savedHostsHtml = savedHosts.length
      ? '<section class="ssh-section" aria-label="已录入主机">' +
          '<div class="ssh-sec-head">' +
            '<span class="ssh-sec-title">已录入主机</span>' +
            '<span class="ssh-sec-count tnum">' + savedHosts.length + '</span>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-ssh-add-saved style="margin-left:auto">' + ic('plus', 'ic-xs') + '录入新主机</button>' +
          '</div>' +
          '<div class="ssh-preset-cards">' + savedHosts.map((h, i) => {
            const addr = (h.user ? h.user + '@' : '') + h.host;
            return '<div class="ssh-preset-card ssh-saved-card" data-pick-saved="' + i + '" role="button" tabindex="0" title="' + esc(hostTitle(h) + ' (' + addr + ':' + (h.port || 22) + ') — 单击回填，或点击一键连接') + '">' +
              '<div class="ssh-preset-top">' +
                '<span class="ssh-preset-ic" aria-hidden="true">' + ic('server', 'ic-xs') + '</span>' +
                '<strong class="ssh-preset-id">' + esc(hostTitle(h)) + '</strong>' +
                '<span class="ssh-preset-port tnum">:' + esc(String(h.port || 22)) + '</span>' +
              '</div>' +
              '<div class="ssh-preset-addr mono">' + esc(addr) + '</div>' +
              '<div class="ssh-preset-foot ssh-saved-foot">' +
                '<span class="ssh-key-tag"><span>' + esc(h.alias ? '/ssh ' + h.alias : (h.remotePath || h.os || '已录入')) + '</span></span>' +
                '<div class="ssh-saved-acts">' +
                  '<button type="button" class="ssh-card-btn is-connect" data-connect-saved="' + i + '">' + ic('plug', 'ic-xs') + '<span>一键连接</span></button>' +
                  '<button type="button" class="ssh-card-btn is-edit" data-edit-saved="' + i + '">' + ic('pencil', 'ic-xs') + '<span>编辑</span></button>' +
                  '<button type="button" class="icon-btn icon-btn-xs ssh-saved-del" data-del-saved="' + esc(h.id) + '" aria-label="删除主机 ' + esc(hostTitle(h)) + '" title="移除已录入主机">' + ic('x', 'ic-xs') + '</button>' +
                '</div>' +
              '</div>' +
            '</div>';
          }).join('') + '</div>' +
        '</section>'
      : '';

    const discoveredHostsHtml = hosts.length
      ? '<section class="ssh-section" aria-label="已发现的主机">' +
          '<div class="ssh-sec-head">' +
            '<span class="ssh-sec-title">本机配置主机</span>' +
            '<span class="ssh-sec-count mono">~/.ssh/config · ' + hosts.length + '</span>' +
            (hosts.length >= 4
              ? '<label class="ssh-host-search">' + ic('search', 'ic-xs') + '<input type="search" data-ssh-host-filter placeholder="筛选主机名或 IP…" aria-label="筛选主机"></label>'
              : '') +
          '</div>' +
          '<div class="ssh-preset-cards">' + hosts.map((h, i) => {
            const addr = (h.user ? h.user + '@' : '') + h.host;
            return '<button type="button" class="ssh-preset-card" data-pick-host="' + i + '" data-search="' + esc((h.id + ' ' + addr + ' ' + (h.identity || '')).toLowerCase()) + '" title="' + esc(h.id + ' (' + addr + ':' + (h.port || 22) + ') — 单击回填，双击直连') + '">' +
              '<div class="ssh-preset-top">' +
                '<span class="ssh-preset-ic" aria-hidden="true">' + ic('server', 'ic-xs') + '</span>' +
                '<strong class="ssh-preset-id">' + esc(h.id) + '</strong>' +
                '<span class="ssh-preset-port tnum">:' + esc(String(h.port || 22)) + '</span>' +
              '</div>' +
              '<div class="ssh-preset-addr mono">' + esc(addr) + '</div>' +
              '<div class="ssh-preset-foot">' +
                '<span class="ssh-key-tag">' + ic('key', 'ic-xs') + '<span>' + esc(h.identity || '默认密钥') + '</span></span>' +
                '<span class="ssh-preset-act" aria-hidden="true">双击直连</span>' +
              '</div>' +
            '</button>';
          }).join('') + '</div>' +
        '</section>'
      : '';

    const keysDrawerHtml =
      '<div class="ssh-keys-box">' +
        '<button type="button" class="ssh-keys-toggle" data-ssh-keys-toggle aria-expanded="false">' +
          '<span class="ssh-keys-toggle-l">' + ic('key', 'ic-sm') + '<span class="mono">~/.ssh/</span><span>本机密钥</span><span class="ssh-sec-count tnum">' + keys.length + '</span></span>' +
          ic('chevron-down', 'ic-xs ssh-keys-chev') +
        '</button>' +
        '<div class="ssh-keys-drawer">' +
          '<div class="ssh-keys-drawer-in">' +
            '<div class="ssh-keys-pad">' +
              (keys.length
                ? '<div class="ssh-key-list">' + keys.map(k =>
                    '<button type="button" class="ssh-key-chip" data-pick-key="' + esc(k.id) + '">' +
                      ic('key', 'ic-xs') + '<span class="mono">' + esc(k.label) + '</span><small>选用</small>' +
                    '</button>'
                  ).join('') + '</div>'
                : '<p class="ssh-keys-empty">未在 ~/.ssh/ 发现命名私钥；连接时将使用 OpenSSH 默认密钥或 ssh-agent。</p>') +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>';

    host.innerHTML =
      '<div class="ssh-standby">' +
        activeSessionsHtml +
        savedHostsHtml +
        discoveredHostsHtml +
        '<section class="ssh-connect-card">' +
          '<div class="ssh-connect-head">' +
            '<div class="ssh-connect-title">' + ic('plug', 'ic-sm') + '<strong>建立 SSH 连接</strong></div>' +
            '<span class="ssh-connect-note">OpenSSH 公钥认证 · 仅在选中主机后建立通道</span>' +
            (!savedHosts.length ? '<button type="button" class="btn btn-secondary btn-sm" data-ssh-add-saved>' + ic('plus', 'ic-xs') + '录入主机</button>' : '') +
          '</div>' +
          '<form class="ssh-connect">' +
            '<label>主机配置<select name="preset">' + option('', '手动输入主机') + hosts.map((h, i) => option(String(i), h.id)).join('') + '</select></label>' +
            '<label>主机地址<input name="host" placeholder="server.example.com" required autocomplete="off"></label>' +
            '<label>用户名<input name="user" autocomplete="off" placeholder="SSH 默认用户"></label>' +
            '<label>端口<input type="number" name="port" value="22" min="1" max="65535" required></label>' +
            '<label class="ssh-span-2">身份密钥<select name="identity">' + option('', 'OpenSSH 默认密钥') + keys.map(k => option(k.id, k.label)).join('') + '</select></label>' +
            '<div class="ssh-connect-foot ssh-span-2">' +
              '<span class="ssh-connect-tip">' + (hosts.length ? '单击上方主机卡片回填配置，双击直接建立连接' : '使用本机 OpenSSH 配置与 ~/.ssh 密钥安全连接') + '</span>' +
              '<button type="submit" class="btn btn-primary">' + esc(caption) + '</button>' +
            '</div>' +
          '</form>' +
          keysDrawerHtml +
        '</section>' +
      '</div>';

    const form = host.querySelector('form'), field = name => form.elements.namedItem(name);
    const presetCards = Array.from(host.querySelectorAll('[data-pick-host]'));
    const keyToggle = host.querySelector('[data-ssh-keys-toggle]');
    const keyDrawer = host.querySelector('.ssh-keys-drawer');

    function applyPreset(idxStr) {
      const h = hosts[idxStr] || {};
      ['host', 'user', 'identity'].forEach(key => { field(key).value = h[key] || ''; });
      field('port').value = h.port || 22;
      presetCards.forEach(c => c.classList.toggle('is-selected', c.dataset.pickHost === String(idxStr)));
    }

    host.querySelectorAll('[data-use]').forEach(b => {
      b.onclick = () => withButton(b, () => select(sessions[+b.dataset.use]));
    });

    const refreshDiscovery = async () => {
      try {
        const fresh = await api.get(base + 'discovery');
        if (host.isConnected) hostForm(host, fresh, select, caption);
      } catch (_) {}
    };
    const addSavedBtn = host.querySelector('[data-ssh-add-saved]');
    if (addSavedBtn) {
      addSavedBtn.onclick = () => openQuickAdd({ onSaved: refreshDiscovery });
    }
    host.querySelectorAll('[data-edit-saved]').forEach(btnEdit => {
      btnEdit.onclick = e => {
        e.stopPropagation();
        const h = savedHosts[+btnEdit.dataset.editSaved];
        if (!h) return;
        openQuickAdd({ initial: h, onSaved: refreshDiscovery });
      };
    });
    host.querySelectorAll('[data-connect-saved]').forEach(btnConn => {
      btnConn.onclick = e => {
        e.stopPropagation();
        const h = savedHosts[+btnConn.dataset.connectSaved];
        if (!h || !h.host) return;
        field('preset').value = '';
        field('host').value = h.host || '';
        field('user').value = h.user || '';
        field('port').value = h.port || 22;
        if (h.identity) field('identity').value = h.identity;
        withButton(btnConn, async () => {
          const result = await api.post(base + 'connect', {
            host: String(h.host || '').trim(),
            user: String(h.user || '').trim(),
            port: Number(h.port) || 22,
            identity: h.identity || '',
          });
          if (host.isConnected) await select(result);
        });
      };
    });
    host.querySelectorAll('[data-del-saved]').forEach(btnDel => {
      btnDel.onclick = e => {
        e.stopPropagation();
        const id = btnDel.dataset.delSaved;
        if (!id) return;
        withButton(btnDel, async () => {
          await removeHost(id);
          await refreshDiscovery();
        });
      };
    });
    host.querySelectorAll('[data-pick-saved]').forEach(card => {
      const applySaved = () => {
        const h = savedHosts[+card.dataset.pickSaved] || {};
        field('preset').value = '';
        field('host').value = h.host || '';
        field('user').value = h.user || '';
        field('port').value = h.port || 22;
        if (h.identity) field('identity').value = h.identity;
        host.querySelectorAll('[data-pick-host], [data-pick-saved]').forEach(c => c.classList.toggle('is-selected', c === card));
      };
      const isCardAct = target => !!(target && target.closest && target.closest('[data-del-saved], [data-edit-saved], [data-connect-saved]'));
      card.onclick = e => {
        if (isCardAct(e.target)) return;
        applySaved();
        form.querySelector('button[type="submit"]')?.focus();
      };
      card.ondblclick = e => {
        if (isCardAct(e.target)) return;
        applySaved();
        form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { cancelable: true }));
      };
      card.onkeydown = e => {
        if (isCardAct(e.target)) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          applySaved();
          form.querySelector('button[type="submit"]')?.focus();
        }
      };
    });

    const filterInput = host.querySelector('[data-ssh-host-filter]');
    if (filterInput) {
      filterInput.oninput = () => {
        const q = filterInput.value.trim().toLowerCase();
        presetCards.forEach(c => {
          c.hidden = !!q && !(c.dataset.search || '').includes(q);
        });
      };
    }

    presetCards.forEach(card => {
      card.onclick = () => {
        field('preset').value = card.dataset.pickHost;
        applyPreset(card.dataset.pickHost);
        form.querySelector('button[type="submit"]')?.focus();
      };
      card.ondblclick = () => {
        field('preset').value = card.dataset.pickHost;
        applyPreset(card.dataset.pickHost);
        form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { cancelable: true }));
      };
    });

    if (keyToggle && keyDrawer) {
      keyToggle.onclick = () => {
        const open = keyToggle.getAttribute('aria-expanded') !== 'true';
        keyToggle.setAttribute('aria-expanded', String(open));
        keyDrawer.classList.toggle('is-open', open);
      };
    }

    host.querySelectorAll('[data-pick-key]').forEach(chip => {
      chip.onclick = () => {
        field('identity').value = chip.dataset.pickKey;
        host.querySelectorAll('[data-pick-key]').forEach(c => c.classList.toggle('is-selected', c === chip));
        MH.toast('已选择密钥 ' + chip.dataset.pickKey);
      };
    });

    field('preset').onchange = () => applyPreset(field('preset').value);

    form.onsubmit = e => {
      e.preventDefault();
      withButton(form.querySelector('button[type="submit"]'), async () => {
        const result = await api.post(base + 'connect', {
          host: field('host').value.trim(),
          user: field('user').value.trim(),
          port: +field('port').value,
          identity: field('identity').value,
        });
        if (host.isConnected) await select(result);
      });
    };
  }

  function fillDraft(sid, text) {
    const route = MH.state.route;
    if (route.name === 'task' && route.params.id === sid) { MH.emit('ssh:compose', { sessionId: sid, text }); return; }
    const off = MH.on('route', r => {
      off();
      if (r.name === 'task' && r.params.id === sid) MH.emit('ssh:compose', { sessionId: sid, text });
    });
    MH.go('#/task/' + enc(sid));
  }

  function editFile(path, connection, initialSid) {
    const sessions = (MH.model.sessions || []).filter(supportsSession);
    MH.modal({
      title: '让 Agent 编辑文件',
      desc: path,
      body: '<form class="ssh-edit"><label>对话<select name="sid">' +
        (initialSid ? option(initialSid, MH.model.session(initialSid)?.title || '当前对话') :
          sessions.map(s => option(s.id, s.title || s.id)).join('')) +
        '</select></label><label>编辑要求<textarea name="instruction" required rows="3" maxlength="8192" placeholder="说明希望修改的配置项、逻辑或校验要求…"></textarea></label>' +
        '<div class="ssh-edit-actions"><button type="submit" class="btn btn-primary">加入对话草稿</button></div></form>',
      onMount(dlg, close) {
        const form = dlg.querySelector('form');
        form.onsubmit = e => {
          e.preventDefault();
          withButton(form.querySelector('button[type="submit"]'), async () => {
            const sid = form.elements.sid.value;
            if (!sid) throw Error('请先创建一个对话');
            const request = chat(sid), state = await api.get(request);
            if (state.binding && state.binding.connectionId !== connection.id) throw Error('该对话已绑定其他主机，请在对话内切换主机');
            const binding = state.binding || (await api.post(request + '/bind', { connectionId: connection.id, expectedBindingId: null })).binding;
            syncBinding(sid, binding || null);
            const opened = await api.post(request + '/drafts/open', { bindingId: binding.id, path, instruction: form.elements.instruction.value });
            MH.emit('ssh:changed', { sessionId: sid });
            if (dlg.isConnected) { close(); fillDraft(sid, opened.composeText); }
          });
        };
      }
    });
  }

  async function reviewDraft(sid, binding, draft) {
    const url = chat(sid) + '/drafts/', body = { bindingId: binding.id, draftId: draft.id };
    let review = await api.post(url + 'read', body);
    const replies = (MH.model.session(sid)?.messages || []).filter(m => m.role === 'agent' && m.status === 'completed').slice(-30).reverse();
    MH.modal({
      title: '审核远程文件修改',
      desc: endpoint(binding) + ' · ' + draft.path,
      width: 710,
      body: '<div class="ssh-edit ssh-review"></div>',
      onMount(dlg, close) {
        const area = dlg.querySelector('.ssh-edit');
        function render() {
          const diffText = review.diff?.diff || review.diff?.note || '无差异';
          area.innerHTML =
            '<div class="ssh-review-bar">' +
              '<label class="ssh-review-pick">Agent 回复<select>' + replies.map(m => option(m.id, (m.text || '').slice(0, 78) || m.id)).join('') + '</select></label>' +
              btn('读取回复中的提案', 'proposal', false, 'refresh') +
            '</div>' +
            '<details class="ssh-details"><summary>原始文本</summary><pre>' + esc(review.original) + '</pre></details>' +
            (review.content !== null
              ? '<details class="ssh-details"><summary>修改后全文</summary><pre>' + esc(review.content) + '</pre></details>' +
                '<div class="ssh-diff-box">' +
                  '<div class="ssh-diff-head"><span>差异预览</span><span class="mono">' + esc(draft.path) + '</span></div>' +
                  '<pre class="ssh-diff">' + formatDiffHtml(diffText) + '</pre>' +
                '</div>'
              : '') +
            '<div class="ssh-review-foot">' +
              (review.content !== null ? btn('确认写回 ' + esc(draft.path), 'apply', true, 'check') : '') +
              btn('关闭草稿', 'discard') +
            '</div>';
        }
        render();
        area.onclick = e => {
          const b = e.target.closest('[data-ssh]'); if (!b) return;
          withButton(b, async () => {
            const action = b.dataset.ssh, frozen = { ...body, expectedRevision: review.draft.revision };
            if (action === 'proposal') {
              const messageId = area.querySelector('select').value;
              if (!messageId) throw Error('请先让 Agent 返回修改提案');
              review = await api.post(url + 'propose', { ...frozen, messageId });
              render();
            } else if (action === 'apply' || action === 'discard') {
              await api.post(url + action, action === 'apply' ? { ...frozen, confirmed: true } : frozen);
              close(); MH.emit('ssh:changed', { sessionId: sid });
              MH.toast(action === 'apply' ? '已写回远程文件' : '已关闭草稿');
            }
          });
        };
      }
    });
  }

  async function choose(sid) {
    if (!supportsSession(MH.model.session(sid))) return;
    try {
      const [state, discovery] = await Promise.all([api.get(chat(sid)), api.get(base + 'discovery')]);
      syncBinding(sid, state?.binding || null);
      MH.modal({
        title: 'SSH 模式',
        desc: state.binding ? endpoint(state.binding) : '选择或连接本次对话使用的主机。',
        width: 620,
        body: '<div class="ssh-picker"></div>',
        foot: state.binding ? btn('解除主机绑定', 'unbind') : '',
        onMount(dlg, close) {
          hostForm(dlg.querySelector('.ssh-picker'), discovery, async c => {
            if (state.drafts.length && state.binding?.connectionId !== c.id && !window.confirm('切换主机会关闭此对话的远程编辑草稿。继续？')) return;
            const bound = await api.post(chat(sid) + '/bind', { connectionId: c.id, expectedBindingId: state.binding?.id || null });
            syncBinding(sid, bound?.binding || null);
            close(); MH.emit('ssh:changed', { sessionId: sid });
          }, '连接并绑定');
          const b = dlg.querySelector('[data-ssh="unbind"]');
          if (b) b.onclick = () => withButton(b, async () => {
            if (state.drafts.length && !window.confirm('解除绑定会关闭当前远程编辑草稿。继续？')) return;
            await api.post(chat(sid) + '/unbind', { bindingId: state.binding.id });
            syncBinding(sid, null);
            close(); MH.emit('ssh:changed', { sessionId: sid });
          });
        }
      });
    } catch (e) { tell(e); }
  }

  function mountStatus(el, sid) {
    if (!supportsSession(MH.model.session(sid))) {
      syncBinding(sid, null);
      el.replaceChildren();
      return () => {};
    }
    let generation = 0, leaveTimer = null;
    function clearLeave() { if (leaveTimer) { clearTimeout(leaveTimer); leaveTimer = null; } }
    async function refresh() {
      const expected = ++generation;
      clearLeave();
      try {
        const state = await api.get(chat(sid));
        if (expected !== generation) return;
        const b = state?.binding || null;
        syncBinding(sid, b);
        if (!b) {
          const existing = el.querySelector('.ssh-status');
          if (!existing || reducedMotion()) {
            el.innerHTML = '';
            return;
          }
          existing.classList.add('is-leaving');
          leaveTimer = setTimeout(() => {
            if (expected === generation) el.innerHTML = '';
          }, 190);
          return;
        }
        const drafts = state.drafts || [];
        el.innerHTML =
          '<div class="ssh-status">' +
            '<div class="ssh-status-id">' +
              '<span class="ssh-dot dot-live" aria-hidden="true"></span>' +
              '<strong class="ssh-status-label">SSH</strong>' +
              '<span class="ssh-status-host mono">' + esc(endpoint(b)) + '</span>' +
            '</div>' +
            '<div class="ssh-status-actions">' +
              btn('终端', 'terminal', false, 'terminal') +
              btn('文件', 'files', false, 'folder') +
              drafts.map((d, i) =>
                '<button type="button" class="btn btn-sm ssh-draft-btn" data-ssh="draft-' + i + '">' +
                  ic('git-diff', 'ic-xs') + '审核 ' + esc(d.path) +
                '</button>'
              ).join('') +
            '</div>' +
          '</div>';
        el.onclick = e => {
          const action = e.target.closest('[data-ssh]')?.dataset.ssh;
          if (action === 'terminal' || action === 'files') MH.emit('ssh:panel', { sessionId: sid, binding: b, tab: action });
          else if (action?.startsWith('draft-')) reviewDraft(sid, b, drafts[+action.slice(6)]).catch(tell);
        };
      } catch (e) {
        if (expected === generation) {
          const wasBound = sessionBindings.has(sid) || !!el.querySelector('.ssh-status');
          syncBinding(sid, null);
          el.onclick = null;
          el.innerHTML = wasBound ? '<div class="ssh-status is-error">SSH 状态未读取 · ' + esc(explain(e)) + '</div>' : '';
        }
      }
    }
    let initTimer = null;
    if (sessionBindings.has(sid)) {
      refresh();
    } else if (typeof setTimeout === 'function') {
      initTimer = setTimeout(() => { initTimer = null; if (generation === 0) refresh(); }, 120);
    } else {
      refresh();
    }
    const off = MH.on('ssh:changed', e => { if (!e?.sessionId || e.sessionId === sid) refresh(); });
    return () => { if (initTimer) { clearTimeout(initTimer); initTimer = null; } generation++; clearLeave(); off(); el.onclick = null; };
  }

  function mountWorkspace(root, connection, options = {}) {
    let alive = true, tab = options.tab || 'terminal', generation = 0, metric = '', points = [], metricBusy = false;
    let metricTimer, termTimer, plotCollapseTimer, dir = '.', preview, files = [], trail = [];
    let lastDrawnMetric = '';
    const gradPrefix = 'ssh-area-' + Math.random().toString(36).slice(2, 8) + '-';
    const call = (action, body = {}) => api.post(base + action, { ...body, sessionId: connection.id });

    root.innerHTML =
      '<section class="ssh-work">' +
        '<header class="ssh-work-head">' +
          '<div class="ssh-work-id">' +
            '<span class="ssh-work-emblem" aria-hidden="true">' + ic('server', 'ic-sm') + '<span class="ssh-dot dot-live"></span></span>' +
            '<div class="ssh-work-title-wrap">' +
              '<h2>' + esc(endpoint(connection)) + '</h2>' +
              '<div class="ssh-work-sub tnum">' +
                '<span class="ssh-live-pill">实时通道</span>' +
                '<span class="mono">端口 ' + esc(String(connection.port || 22)) + '</span>' +
                (connection.identity ? '<span class="mono">· ' + esc(connection.identity) + '</span>' : '') +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div class="ssh-work-actions">' +
            (options.leave
              ? btn('切换主机', 'leave', false, 'handoff') +
                '<button type="button" class="btn btn-sm btn-secondary ssh-disconnect-btn" data-ssh="disconnect">' + ic('power', 'ic-xs') + '断开</button>'
              : btn('让 Agent 分析指标', 'inspect', false, 'sparkles')) +
          '</div>' +
        '</header>' +
        '<div class="ssh-telemetry">' +
          '<div class="ssh-metrics">' +
            Object.entries(labels).map(([k, v]) =>
              '<button type="button" class="ssh-metric-cap" data-metric="' + k + '" aria-expanded="false" title="点击展开 ' + v + ' 实时走势">' +
                '<span class="ssh-metric-top"><span class="ssh-metric-name">' + v + '</span><span class="ssh-metric-trend"><span>走势</span>' + ic('chevron-down', 'ic-xs ssh-metric-chev') + '</span></span>' +
                '<b class="tnum">—</b>' +
                '<span class="ssh-metric-track" aria-hidden="true"><i style="width:0%"></i></span>' +
                '<span class="ssh-metric-sub tnum">' + metricHints[k] + '</span>' +
              '</button>'
            ).join('') +
          '</div>' +
          '<div class="ssh-plot"><div class="ssh-plot-inner"></div></div>' +
        '</div>' +
        '<div class="ssh-ops-card">' +
          '<div class="ssh-ops-head">' +
            '<nav class="ssh-tabs" aria-label="运维视图">' +
              Object.entries(tabs).map(([k, v]) =>
                '<button type="button" class="ssh-tab" data-ssh="' + k + '" aria-pressed="false">' +
                  ic(tabIcons[k], 'ic-sm') + v +
                '</button>'
              ).join('') +
            '</nav>' +
          '</div>' +
          '<div class="ssh-pane"></div>' +
        '</div>' +
      '</section>';

    const pane = root.querySelector('.ssh-pane');
    const metrics = root.querySelector('.ssh-metrics');
    const plot = root.querySelector('.ssh-plot');
    const plotInner = root.querySelector('.ssh-plot-inner');
    const metricBtns = Object.fromEntries(
      Object.keys(labels).map(k => [k, metrics.querySelector('[data-metric="' + k + '"]')])
    );

    function clearPlotCollapse() {
      if (plotCollapseTimer) { clearTimeout(plotCollapseTimer); plotCollapseTimer = null; }
    }

    function drawMetrics() {
      const sample = points.at(-1);
      for (const k of Object.keys(labels)) {
        const cap = metricBtns[k];
        if (!cap) continue;
        const expanded = metric === k;
        const val = metricValue(sample, k);
        const pct = metricBarPct(sample, k, points);
        const tone = metricTone(pct, k);
        cap.setAttribute('aria-expanded', String(expanded));
        cap.querySelector('b').textContent = metricLabel(val, k);
        const bar = cap.querySelector('.ssh-metric-track > i');
        if (bar) {
          bar.style.width = pct.toFixed(1) + '%';
          bar.className = tone;
        }
        const sub = cap.querySelector('.ssh-metric-sub');
        if (sub) sub.textContent = metricSubText(sample, k);
      }

      if (!metric) {
        clearPlotCollapse();
        lastDrawnMetric = '';
        if (plot.classList.contains('is-open')) {
          plot.classList.remove('is-open');
          if (reducedMotion()) {
            plotInner.replaceChildren();
          } else {
            plotCollapseTimer = setTimeout(() => {
              if (!metric && alive) plotInner.replaceChildren();
            }, 250);
          }
        } else {
          plotInner.replaceChildren();
        }
        return;
      }

      clearPlotCollapse();
      const wasOpen = plot.classList.contains('is-open');
      const switchedMetric = lastDrawnMetric !== metric;
      lastDrawnMetric = metric;

      const values = points.map(p => metricValue(p, metric)).filter(Number.isFinite);
      const max = metric === 'network' ? Math.max(...values, 1) * 1.15 : 100;
      const topPad = 8, bottomY = 72, plotH = bottomY - topPad;
      let line = '';
      let lastX = 500, lastY = bottomY;
      if (values.length === 1) {
        const y = (bottomY - Math.max(0, Math.min(1, values[0] / max)) * plotH).toFixed(1);
        line = '0.0,' + y + ' 500.0,' + y;
        lastX = 500; lastY = Number(y);
      } else if (values.length > 1) {
        line = values.map((v, i) => {
          const x = (i / (values.length - 1) * 500).toFixed(1);
          const y = (bottomY - Math.max(0, Math.min(1, v / max)) * plotH).toFixed(1);
          lastX = Number(x); lastY = Number(y);
          return x + ',' + y;
        }).join(' ');
      }
      const areaPoints = line ? '0.0,' + bottomY + ' ' + line + ' 500.0,' + bottomY : '';
      const minVal = values.length ? Math.min(...values) : null;
      const maxVal = values.length ? Math.max(...values) : null;
      const curVal = values.length ? values[values.length - 1] : null;
      const gradId = gradPrefix + metric;
      const sampleTime = values.length && sample?.sampledAt ? new Date(sample.sampledAt).toLocaleTimeString() : '等待采样';

      plotInner.innerHTML =
        '<figure class="' + (switchedMetric ? 'is-reveal' : '') + '">' +
          '<figcaption>' +
            '<span class="ssh-plot-title">' +
              '<span class="ssh-plot-dot" aria-hidden="true"></span>' +
              '<strong>' + labels[metric] + '</strong>' +
              '<span class="ssh-plot-time tnum"> · ' + esc(sampleTime) + '</span>' +
            '</span>' +
            '<span class="ssh-plot-stats tnum">' +
              '<span>当前 <b>' + esc(metricLabel(curVal, metric)) + '</b></span>' +
              '<span>最低 ' + esc(metricLabel(minVal, metric)) + '</span>' +
              '<span>峰值 ' + esc(metricLabel(maxVal, metric)) + '</span>' +
            '</span>' +
          '</figcaption>' +
          '<svg viewBox="0 0 500 80" preserveAspectRatio="none" aria-label="' + labels[metric] + '走势图">' +
            '<defs>' +
              '<linearGradient id="' + esc(gradId) + '" x1="0" y1="0" x2="0" y2="1">' +
                '<stop offset="0%" stop-color="var(--accent, #c06035)" stop-opacity="0.30"/>' +
                '<stop offset="100%" stop-color="var(--accent, #c06035)" stop-opacity="0.01"/>' +
              '</linearGradient>' +
            '</defs>' +
            '<line class="ssh-grid-line" x1="0" y1="24" x2="500" y2="24"/>' +
            '<line class="ssh-grid-line" x1="0" y1="48" x2="500" y2="48"/>' +
            '<line class="ssh-grid-line" x1="0" y1="72" x2="500" y2="72"/>' +
            (areaPoints ? '<polygon class="ssh-area" points="' + areaPoints + '" fill="url(#' + esc(gradId) + ')"/>' : '') +
            '<polyline points="' + line + '"/>' +
            (values.length ? '<line class="ssh-last-guide" x1="' + lastX.toFixed(1) + '" y1="' + lastY.toFixed(1) + '" x2="' + lastX.toFixed(1) + '" y2="' + bottomY + '"/>' : '') +
          '</svg>' +
          (sample?.[metric] && metric !== 'cpu'
            ? '<div class="ssh-plot-foot tnum">' + esc(metricSubText(sample, metric)) + '</div>'
            : '') +
        '</figure>';

      if (!wasOpen) {
        plot.classList.remove('is-open');
        void plot.offsetHeight;
      }
      plot.classList.add('is-open');
    }

    async function sample() {
      if (!alive || metricBusy || document.hidden) return;
      metricBusy = true;
      try {
        const point = await call('metrics'); if (!alive) return;
        points = points.concat(point).slice(-48);
        drawMetrics();
      } catch (e) {
        if (alive && metric) {
          plotInner.innerHTML = '<div class="ssh-plot-err" role="status">' + ic('alert-circle', 'ic-sm') + '<span>' + esc(explain(e)) + '</span></div>';
          plot.classList.add('is-open');
        }
      } finally {
        metricBusy = false;
      }
    }

    function latest(n) { return alive && generation === n; }

    function paneError(e, n, target = pane) {
      if (!latest(n) || !target) return;
      const d = diagnose(e);
      target.innerHTML =
        '<div class="ssh-error-box" role="status">' +
          '<div class="ssh-error-body">' +
            '<span class="ssh-error-ic" aria-hidden="true">' + ic('alert-circle', 'ic-sm') + '</span>' +
            '<div class="ssh-error-copy">' +
              '<div class="ssh-error-title">' +
                '<strong>' + esc(d.title) + '</strong>' +
                (d.code ? '<code class="ssh-error-code">' + esc(d.code) + '</code>' : '') +
              '</div>' +
              (d.hint ? '<p class="ssh-error-hint">' + esc(d.hint) + '</p>' : '') +
            '</div>' +
          '</div>' +
          '<div class="ssh-error-acts">' +
            (target === pane && tab === 'files' && trail.length ? btn('返回上级', 'up', false, 'arrow-left') : '') +
            (tab === 'files' ? btn('切到终端排查', 'terminal', false, 'terminal') : '') +
            (target === pane ? btn('重试', tab, true, 'refresh') : btn('重试预览', 'retry-preview', true, 'refresh')) +
          '</div>' +
        '</div>';
    }

    async function showTab(next) {
      if (!Object.hasOwn(tabs, next)) return;
      tab = next; clearTimeout(termTimer); const n = ++generation;
      root.querySelectorAll('nav [data-ssh]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.ssh === tab)));
      pane.innerHTML = '<div role="status" class="ssh-wait"><span class="spinner spinner-sm" aria-hidden="true"></span><span>正在读取…</span></div>';
      try {
        if (tab === 'terminal') {
          const first = await call('terminal/open'); if (!latest(n)) return;
          pane.innerHTML =
            '<div class="ssh-term-shell">' +
              '<div class="ssh-term-bar">' +
                '<div class="ssh-term-meta">' +
                  '<span class="ssh-term-status" data-term-status><span class="ssh-dot dot-live" aria-hidden="true"></span><span>运行中</span></span>' +
                  '<span class="ssh-term-dim mono tnum">PTY 80×24</span>' +
                '</div>' +
                '<div class="ssh-term-tools">' +
                  '<button type="button" class="ssh-term-btn" data-ssh="copy-output">' + ic('copy', 'ic-xs') + '复制输出</button>' +
                  '<button type="button" class="ssh-term-btn" data-ssh="terminal">' + ic('refresh', 'ic-xs') + '重连</button>' +
                  '<button type="button" class="ssh-term-btn" data-ssh="interrupt">Ctrl+C</button>' +
                  (options.sessionId ? '<button type="button" class="ssh-term-btn is-accent" data-ssh="send-output">' + ic('sparkles', 'ic-xs') + '把选中输出发给 Agent</button>' : '') +
                '</div>' +
              '</div>' +
              '<pre class="ssh-screen" tabindex="0" aria-label="SSH 交互终端" aria-description="在此输入按键，Shift 加 Tab 离开终端。"></pre>' +
              '<form class="ssh-cmd ssh-term-cmd">' +
                '<span class="ssh-term-prompt mono" aria-hidden="true">$</span>' +
                '<input name="command" autocomplete="off" aria-label="终端命令" placeholder="输入命令并回车发送…">' +
                '<button type="submit" class="btn btn-primary btn-sm">发送</button>' +
              '</form>' +
            '</div>';
          const screen = pane.querySelector('pre');
          const form = pane.querySelector('form');
          const statusEl = pane.querySelector('[data-term-status]');
          let lastOutput;
          function paint(t) {
            const running = t.status === 'running';
            form.elements.command.disabled = !running;
            if (statusEl) {
              statusEl.classList.toggle('is-closed', !running);
              statusEl.innerHTML = running
                ? '<span class="ssh-dot dot-live" aria-hidden="true"></span><span>运行中</span>'
                : '<span class="ssh-dot is-off" aria-hidden="true"></span><span>已结束</span>';
            }
            if (lastOutput === t.output) return;
            lastOutput = t.output;
            // OpenSSH's pipe-backed remote PTY has no negotiated viewport size.
            const text = MH.panelVT.screen(t.output, { cols: 80, rows: 24 });
            if (screen.textContent !== text) screen.textContent = text;
          }
          paint(first);
          let inputQueue = Promise.resolve();
          screen.onkeydown = e => {
            if (form.elements.command.disabled || (e.shiftKey && e.key === 'Tab')) return;
            if (e.ctrlKey && (e.key === 'c' && window.getSelection()?.toString() || e.key === 'v')) return;
            const bytes = MH.panelVT.key(e);
            if (!bytes) return;
            e.preventDefault();
            inputQueue = inputQueue.then(() => latest(n) && call('terminal/input', { input: bytes })).catch(tell);
          };
          async function poll() {
            if (!latest(n)) return;
            try {
              if (!document.hidden) {
                const t = await call('terminal/output'); if (!latest(n)) return;
                paint(t);
                if (t.status !== 'running') return;
              }
              termTimer = setTimeout(poll, 900);
            } catch (e) { paneError(e, n); }
          }
          if (first.status === 'running') termTimer = setTimeout(poll, 900);
          form.onsubmit = e => {
            e.preventDefault();
            const input = form.elements.command, value = input.value;
            withButton(form.querySelector('button[type="submit"]'), async () => {
              await call('terminal/input', { input: value + '\n' });
              if (input.value === value) input.value = '';
            });
          };
        } else if (tab === 'files') {
          const result = await call('files/list', { path: dir }); if (!latest(n)) return;
          files = result.entries; preview = null;
          const crumbs = parseCrumbs(result.path);
          pane.innerHTML =
            '<div class="ssh-sftp-wrap">' +
              '<form class="ssh-cmd ssh-sftp-bar">' +
                (trail.length ? btn('返回', 'up', false, 'arrow-left') : '') +
                '<div class="ssh-path-field">' +
                  ic('folder-open', 'ic-xs') +
                  '<input name="path" aria-label="远程目录路径" value="' + esc(result.path) + '" required>' +
                '</div>' +
                '<button class="btn btn-secondary btn-sm" type="submit">打开目录</button>' +
              '</form>' +
              '<div class="ssh-crumbs" aria-label="目录层级">' +
                crumbs.map((c, idx) =>
                  (idx ? '<span class="ssh-crumb-sep" aria-hidden="true">&rsaquo;</span>' : '') +
                  '<button type="button" class="ssh-crumb' + (idx === crumbs.length - 1 ? ' is-current' : '') + '" data-crumb="' + esc(c.path) + '">' + esc(c.label) + '</button>'
                ).join('') +
                '<span class="ssh-crumb-count tnum">' + files.length + ' 项</span>' +
              '</div>' +
              '<div class="ssh-files ssh-file-list">' +
                (files.length
                  ? files.map((f, i) =>
                      '<button type="button" class="ssh-file-row' + (f.kind === 'directory' ? ' is-dir' : '') + '" data-file="' + i + '" ' + (!['file', 'directory'].includes(f.kind) ? 'disabled' : '') + '>' +
                        '<span class="ssh-file-main">' +
                          '<span class="ssh-file-ic" aria-hidden="true">' + ic(fileIconName(f), 'ic-sm') + '</span>' +
                          '<span class="ssh-file-name mono">' + esc(f.name) + '</span>' +
                        '</span>' +
                        '<span class="ssh-file-tail">' +
                          '<small class="tnum">' + (f.kind === 'directory' ? '目录' : formatBytes(f.size)) + '</small>' +
                          (f.kind === 'directory' ? ic('chevron-right', 'ic-xs ssh-file-chev') : '') +
                        '</span>' +
                      '</button>'
                    ).join('')
                  : '<div class="ssh-empty-inline">' + ic('folder', 'ic-sm') + '<span>目录为空</span></div>') +
              '</div>' +
              (result.truncated ? '<p class="ssh-note-bar">' + ic('info', 'ic-xs') + '<span>目录列表已截断，请直接输入子目录路径浏览。</span></p>' : '') +
              '<div class="ssh-preview"></div>' +
            '</div>';
          const browse = pane.querySelector('form');
          browse.onsubmit = e => {
            e.preventDefault();
            const chosen = browse.elements.path.value.trim();
            if (chosen && chosen !== dir) { trail.push(dir); dir = chosen; showTab('files'); }
          };
        } else {
          const [result, proxyList] = await Promise.all([call('tunnels/list'), call('proxies/list')]);
          if (!latest(n)) return;
          const totalActive = result.tunnels.length + proxyList.proxies.length;
          pane.innerHTML =
            '<div class="ssh-tunnels-wrap">' +
              '<div class="ssh-tunnel-form-card">' +
                '<div class="ssh-tunnel-form-head">' +
                  '<div class="ssh-tunnel-form-title">' + ic('link', 'ic-sm') + '<strong>新建端口转发与代理</strong></div>' +
                  '<span class="ssh-tunnel-hint" data-tunnel-hint>将远端端口安全映射至本机回环</span>' +
                '</div>' +
                '<form class="ssh-tunnel">' +
                  '<label>转发方式<select name="direction">' +
                    option('local', 'TCP · 本地 → 远端') +
                    option('reverse', 'TCP · 远端 → 本地') +
                    option('http', 'HTTP · 本地反向代理') +
                  '</select></label>' +
                  '<label>监听端口<input type="number" name="listen" min="1" max="65535" placeholder="例如 8080" required></label>' +
                  '<label>目标端口<input type="number" name="target" min="1" max="65535" placeholder="例如 3000" required></label>' +
                  '<label hidden>远端路径前缀<input name="prefix" value="/" placeholder="/"></label>' +
                  '<button type="submit" class="btn btn-primary btn-sm">建立隧道</button>' +
                '</form>' +
              '</div>' +
              '<div class="ssh-sec-head">' +
                '<span class="ssh-sec-title">运行中的隧道与代理</span>' +
                '<span class="ssh-sec-count tnum">' + totalActive + '</span>' +
              '</div>' +
              '<div class="ssh-files ssh-tunnel-list">' +
                (totalActive
                  ? result.tunnels.map(t => {
                      const rev = t.direction === 'reverse';
                      return '<div class="ssh-row ssh-tunnel-item">' +
                        '<div class="ssh-tunnel-main">' +
                          '<span class="ssh-tunnel-badge"><span class="ssh-dot dot-live" aria-hidden="true"></span>' + (rev ? 'TCP 反向' : 'TCP 本地') + '</span>' +
                          '<div class="ssh-tunnel-flow">' +
                            '<span class="ssh-port-pill tnum">' + (rev ? '远端' : '本地') + ' ' + esc(String(t.listenPort)) + '</span>' +
                            '<i class="flow-line is-run ssh-flow" aria-hidden="true"></i>' +
                            '<span class="ssh-port-pill tnum">' + (rev ? '本地' : '远端') + ' ' + esc(String(t.targetPort)) + '</span>' +
                          '</div>' +
                        '</div>' +
                        '<div class="ssh-tunnel-acts">' +
                          '<button type="button" class="btn btn-secondary btn-sm ssh-stop-btn" data-stop="' + esc(t.id) + '">关闭</button>' +
                        '</div>' +
                      '</div>';
                    }).join('') +
                    proxyList.proxies.map(p =>
                      '<div class="ssh-row ssh-tunnel-item is-http">' +
                        '<div class="ssh-tunnel-main">' +
                          '<span class="ssh-tunnel-badge is-http"><span class="ssh-dot dot-live" aria-hidden="true"></span>HTTP 代理</span>' +
                          '<div class="ssh-tunnel-flow">' +
                            '<code class="ssh-proxy-url">' + esc(p.url) + '</code>' +
                            '<i class="flow-line is-run ssh-flow" aria-hidden="true"></i>' +
                            '<span class="ssh-port-pill tnum">' + esc(endpoint(connection)) + ' · ' + esc(String(p.targetPort)) + esc(p.pathPrefix) + '</span>' +
                          '</div>' +
                        '</div>' +
                        '<div class="ssh-tunnel-acts">' +
                          '<button type="button" class="icon-btn icon-btn-xs ssh-copy-url" data-copy-url="' + esc(p.url) + '" aria-label="复制代理地址" title="复制地址">' + ic('copy', 'ic-xs') + '</button>' +
                          '<button type="button" class="btn btn-secondary btn-sm ssh-stop-btn" data-stop-proxy="' + esc(p.id) + '">关闭代理</button>' +
                        '</div>' +
                      '</div>'
                    ).join('')
                  : '<div class="ssh-empty-inline">' + ic('link', 'ic-sm') + '<span>暂无活跃隧道或反向代理，可在上方按需建立。</span></div>') +
              '</div>' +
            '</div>';
          const f = pane.querySelector('form');
          const fields = f.elements, submit = f.querySelector('button[type="submit"]');
          const hint = pane.querySelector('[data-tunnel-hint]');
          const hints = {
            local: '将远端端口安全映射至本机回环',
            reverse: '将本机服务端口安全暴露至远端主机',
            http: '监听本机回环 HTTP 入口（填 0 自动分配端口）',
          };
          fields.direction.onchange = () => {
            const val = fields.direction.value;
            const http = val === 'http';
            const prefixRow = fields.prefix.parentElement;
            if (prefixRow) {
              if (prefixRow._mhSlideAnim) { try { prefixRow._mhSlideAnim.cancel(); } catch (_) {} prefixRow._mhSlideAnim = null; }
              const canAnim = !reducedMotion() && typeof prefixRow.animate === 'function' && typeof prefixRow.getBoundingClientRect === 'function';
              if (http) {
                const wasHidden = !!prefixRow.hidden;
                prefixRow.hidden = false;
                if (canAnim && wasHidden) {
                  const endH = prefixRow.getBoundingClientRect().height;
                  if (endH >= 2) {
                    prefixRow.style.overflow = 'hidden';
                    const a = prefixRow.animate([{ height: '0px', opacity: 0, transform: 'translateY(-4px)' }, { height: endH + 'px', opacity: 1, transform: 'none' }], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
                    prefixRow._mhSlideAnim = a;
                    const done = () => { if (prefixRow._mhSlideAnim !== a) return; prefixRow._mhSlideAnim = null; prefixRow.style.overflow = ''; };
                    a.onfinish = done; a.oncancel = done;
                  }
                }
              } else if (!prefixRow.hidden) {
                if (!canAnim) { prefixRow.hidden = true; }
                else {
                  const startH = prefixRow.getBoundingClientRect().height;
                  if (startH < 2) { prefixRow.hidden = true; }
                  else {
                    prefixRow.style.overflow = 'hidden';
                    const a = prefixRow.animate([{ height: startH + 'px', opacity: 1, transform: 'none' }, { height: '0px', opacity: 0, transform: 'translateY(-4px)' }], { duration: 175, easing: 'cubic-bezier(0.32, 0, 0.2, 1)' });
                    prefixRow._mhSlideAnim = a;
                    a.onfinish = () => { if (prefixRow._mhSlideAnim !== a) return; prefixRow._mhSlideAnim = null; prefixRow.style.overflow = ''; prefixRow.hidden = true; };
                    a.oncancel = () => { if (prefixRow._mhSlideAnim !== a) return; prefixRow._mhSlideAnim = null; prefixRow.style.overflow = ''; };
                  }
                }
              }
            }
            fields.listen.min = http ? '0' : '1';
            if (http && !fields.listen.value) fields.listen.value = '0';
            if (!http && fields.listen.value === '0') fields.listen.value = '';
            submit.textContent = http ? '启动 HTTP 代理' : '建立隧道';
            if (hint) hint.textContent = hints[val] || '';
          };
          f.onsubmit = e => {
            e.preventDefault();
            withButton(submit, async () => {
              const ports = { listenPort: +fields.listen.value, targetPort: +fields.target.value };
              if (fields.direction.value === 'http') await call('proxies/open', { ...ports, pathPrefix: fields.prefix.value.trim() || '/' });
              else await call('tunnels/open', { ...ports, direction: fields.direction.value });
              if (latest(n)) await showTab(tab);
            });
          };
        }
      } catch (e) { paneError(e, n); }
    }

    root.onclick = e => {
      const b = e.target.closest('[data-ssh],[data-metric],[data-file],[data-stop],[data-stop-proxy],[data-crumb],[data-copy-url]');
      if (!b) return;
      const key = b.dataset.ssh, n = generation;
      if (Object.hasOwn(tabs, key)) { showTab(key); return; }
      if (key === 'retry-preview') { pane.querySelector('.ssh-file-row.is-selected')?.click(); return; }
      if (b.dataset.metric) {
        metric = metric === b.dataset.metric ? '' : b.dataset.metric;
        clearInterval(metricTimer);
        drawMetrics();
        if (metric) { sample(); metricTimer = setInterval(sample, 5000); }
        return;
      }
      if (b.dataset.copyUrl) {
        copyText(b.dataset.copyUrl, '已复制代理地址');
        return;
      }
      if (b.dataset.crumb !== undefined) {
        const target = b.dataset.crumb;
        if (target && target !== dir) { trail.push(dir); dir = target; showTab('files'); }
        return;
      }
      withButton(b, async () => {
        if (key === 'leave') options.leave();
        else if (key === 'disconnect') {
          if (!window.confirm('断开主机会关闭 SSH 终端和此连接的隧道。继续？')) return;
          await call('disconnect');
          for (const [sid, b] of Array.from(sessionBindings.entries())) {
            if (b?.connectionId === connection.id) syncBinding(sid, null);
          }
          MH.emit('ssh:changed', {}); if (alive) options.leave();
        } else if (key === 'inspect') {
          const result = await api.post(chat(options.sessionId) + '/inspect', { bindingId: options.bindingId, kind: 'metrics' });
          if (!alive) return;
          const state = await api.get(chat(options.sessionId));
          if (alive && state.binding?.id === options.bindingId && MH.state.route.params?.id === options.sessionId) fillDraft(options.sessionId, result.composeText);
        } else if (key === 'interrupt') await call('terminal/input', { input: '\x03' });
        else if (key === 'copy-output') {
          const pre = pane.querySelector('pre.ssh-screen');
          const sel = window.getSelection();
          const picked = sel && pre?.contains(sel.anchorNode) && pre.contains(sel.focusNode) ? sel.toString() : '';
          const text = (picked || pre?.textContent || '').trim();
          if (!text) throw Error('终端暂无可复制输出');
          await copyText(text, '已复制终端输出');
        } else if (key === 'copy-preview' && preview) {
          await copyText(preview.content || '', '已复制文件内容');
        } else if (key === 'send-output') {
          const selection = window.getSelection(), pre = pane.querySelector('pre.ssh-screen');
          const selected = selection && pre?.contains(selection.anchorNode) && pre.contains(selection.focusNode) ? selection.toString().trim() : '';
          if (!selected) throw Error('请先选中终端中的报错文本');
          fillDraft(options.sessionId, selected);
        } else if (key === 'up') { dir = trail.pop() || '.'; await showTab('files'); }
        else if (key === 'edit' && preview) editFile(preview.path, connection, options.sessionId);
        else if (b.dataset.stop) {
          const row = b.closest('.ssh-row');
          row?.classList.add('is-leaving');
          try {
            await call('tunnels/close', { tunnelId: b.dataset.stop });
          } catch (err) {
            row?.classList.remove('is-leaving');
            throw err;
          }
          if (!reducedMotion()) await new Promise(r => setTimeout(r, 150));
          if (latest(n)) await showTab('tunnels');
        } else if (b.dataset.stopProxy) {
          const row = b.closest('.ssh-row');
          row?.classList.add('is-leaving');
          try {
            await call('proxies/close', { proxyId: b.dataset.stopProxy });
          } catch (err) {
            row?.classList.remove('is-leaving');
            throw err;
          }
          if (!reducedMotion()) await new Promise(r => setTimeout(r, 150));
          if (latest(n)) await showTab('tunnels');
        } else if (b.dataset.file !== undefined) {
          const file = files[+b.dataset.file]; if (!file) return;
          if (file.kind === 'directory') { trail.push(dir); dir = file.path; await showTab('files'); }
          else {
            const read = ++generation;
            preview = null;
            pane.querySelectorAll('.ssh-file-row').forEach(r => r.classList.toggle('is-selected', r === b));
            const previewHost = pane.querySelector('.ssh-preview');
            if (previewHost) previewHost.innerHTML = '<div role="status" class="ssh-wait"><span class="spinner spinner-sm" aria-hidden="true"></span><span>正在预览 ' + esc(file.name) + '…</span></div>';
            let p;
            try { p = await call('files/preview', { path: file.path }); }
            catch (e) { paneError(e, read, previewHost); return; }
            if (!latest(read)) return;
            preview = p;
            if (previewHost) {
              previewHost.innerHTML =
                '<div class="ssh-preview-card">' +
                  '<div class="ssh-row ssh-preview-head">' +
                    '<div class="ssh-preview-id">' +
                      ic(fileIconName(file), 'ic-sm') +
                      '<strong class="mono">' + esc(p.path) + '</strong>' +
                      (p.truncated ? '<span class="ssh-trunc-pill">预览已截断</span>' : '<span class="ssh-ro-pill">只读预览</span>') +
                    '</div>' +
                    '<div class="ssh-preview-acts">' +
                      '<button type="button" class="btn btn-sm btn-secondary" data-ssh="copy-preview">' + ic('copy', 'ic-xs') + '复制</button>' +
                      (p.truncated ? '' : btn('让 Agent 编辑此文件', 'edit', true, 'sparkles')) +
                    '</div>' +
                  '</div>' +
                  '<pre class="ssh-code-pre">' + esc(p.content) + '</pre>' +
                '</div>';
            }
          }
        }
      });
    };

    drawMetrics();
    sample();
    showTab(tab);
    return () => {
      alive = false;
      generation++;
      clearInterval(metricTimer);
      clearTimeout(termTimer);
      clearPlotCollapse();
      root.onclick = null;
    };
  }

  let cleanup = () => {};
  MH.views.ssh = {
    title: () => 'SSH',
    render: () =>
      '<div class="page-scroll">' +
        '<div class="ssh-page">' +
          '<header class="ssh-page-head">' +
            '<div class="ssh-page-title-row">' +
              '<span class="ssh-page-mark" aria-hidden="true">' + ic('terminal', 'ic-lg') + '</span>' +
              '<div class="ssh-page-heading">' +
                '<h1>SSH 工作区</h1>' +
                '<p class="ssh-page-sub">按需观测主机指标、远程终端、SFTP 文件与端口隧道</p>' +
              '</div>' +
            '</div>' +
            '<div class="ssh-hero-badge" data-ssh-hero-badge></div>' +
          '</header>' +
          '<div class="ssh-body"><div class="ssh-wait-card" role="status"><span class="spinner spinner-sm" aria-hidden="true"></span><span>正在读取主机配置…</span></div></div>' +
        '</div>' +
      '</div>',
    mount(el) {
      const page = el.querySelector('.ssh-page');
      const area = el.querySelector('.ssh-body');
      const badge = el.querySelector('[data-ssh-hero-badge]');
      let dispose, sequence = 0;

      function setHeroBadge(mode, text) {
        if (!badge) return;
        badge.innerHTML = text
          ? '<span class="ssh-hero-pill is-' + mode + '"><span class="ssh-dot' + (mode === 'live' ? ' dot-live' : ' is-idle') + '" aria-hidden="true"></span><span>' + esc(text) + '</span></span>'
          : '';
      }

      async function picker() {
        dispose?.(); dispose = null; const n = ++sequence;
        page?.classList.remove('is-connected');
        setHeroBadge('idle', '读取配置');
        area.innerHTML = '<div class="ssh-wait-card" role="status"><span class="spinner spinner-sm" aria-hidden="true"></span><span>正在读取主机配置…</span></div>';
        try {
          const discovery = await api.get(base + 'discovery');
          if (n !== sequence) return;
          const activeCount = (discovery.sessions || []).length;
          setHeroBadge(activeCount ? 'live' : 'idle', activeCount ? activeCount + ' 个活跃通道' : '静默待机');
          hostForm(area, discovery, c => {
            if (n !== sequence) return;
            sequence++;
            page?.classList.add('is-connected');
            setHeroBadge('live', '会话运行中');
            dispose = mountWorkspace(area, c, { leave: picker });
          }, '连接主机');
        } catch (e) {
          if (n === sequence) {
            const d = diagnose(e);
            setHeroBadge('idle', '等待重试');
            area.innerHTML =
              '<div class="ssh-error-box" role="status">' +
                '<div class="ssh-error-body">' +
                  '<span class="ssh-error-ic" aria-hidden="true">' + ic('alert-circle', 'ic-sm') + '</span>' +
                  '<div class="ssh-error-copy">' +
                    '<div class="ssh-error-title"><strong>' + esc(d.title) + '</strong>' + (d.code ? '<code class="ssh-error-code">' + esc(d.code) + '</code>' : '') + '</div>' +
                    (d.hint ? '<p class="ssh-error-hint">' + esc(d.hint) + '</p>' : '') +
                  '</div>' +
                '</div>' +
                '<div class="ssh-error-acts"><button type="button" class="btn btn-secondary btn-sm" data-ssh-retry>' + ic('refresh', 'ic-xs') + '重试</button></div>' +
              '</div>';
            const retry = area.querySelector('[data-ssh-retry]');
            if (retry) retry.onclick = picker;
          }
        }
      }
      cleanup = () => { sequence++; dispose?.(); };
      picker();
    },
    unmount() { cleanup(); cleanup = () => {}; }
  };

  function mountPanel(el, { sessionId, binding, tab }) {
    let closed = false;
    const stop = mountWorkspace(el, { ...binding, id: binding.connectionId }, { sessionId, tab, bindingId: binding.id });
    function dispose() { if (!closed) { closed = true; stop(); off(); } }
    const off = MH.on('ssh:changed', async e => {
      if (closed || e.sessionId && e.sessionId !== sessionId) return;
      try {
        const latest = (await api.get(chat(sessionId)))?.binding || null;
        syncBinding(sessionId, latest);
        if (latest?.id === binding.id) return;
      } catch (error) { if (!closed) tell(error); }
      if (!closed) {
        dispose();
        el.innerHTML = '<div class="ssh-empty-inline ssh-panel-stale">' + ic('info', 'ic-sm') + '<span>SSH 绑定已变更，请从当前对话重新打开。</span></div>';
      }
    });
    return dispose;
  }

  MH.sshUi = {
    choose,
    mountStatus,
    mountPanel,
    supportsSession,
    bindingOf: sid => (sid ? sessionBindings.get(sid) || null : null),
    listHosts,
    cachedHosts,
    invalidateHosts,
    saveHost,
    removeHost,
    openQuickAdd,
    hostToken,
    hostEndpoint,
    hostTitle,
    hostById,
    resolveCatalogHosts,
  };
})();
