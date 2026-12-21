/* Pi request cache policy. This controller only reads/writes local settings. */
(function () {
  const MH = window.MH;
  const defaults = () => ({ version: 1, retention: 'short', toolResultProjection: 'stable-v1' });
  function policy(value) {
    if (!value || value.version !== 1 || !['none', 'short', 'long'].includes(value.retention)
      || !['stable-v1', 'legacy-v1'].includes(value.toolResultProjection)) throw new Error('服务没有返回有效的 Pi 缓存策略，请重新读取后核对');
    return { version: 1, retention: value.retention, toolResultProjection: value.toolResultProjection };
  }
  const read = response => policy((response && response.settings || response || {}).piCachePolicy);
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  function createController(options) {
    const opts = options || {}, model = opts.model || MH.model, api = opts.api || MH.api, esc = opts.esc || MH.esc;
    const state = { config: null, draft: defaults(), dirty: false, saved: false, loading: false, saving: false, error: '', health: null, healthError: '', edit: 0 };
    let owner = null, sequence = 0, healthSequence = 0, pending = null;
    const notify = () => { if (opts.onChange) opts.onChange(); };
    const active = token => !token || token.alive && owner === token;
    function update(key, value) {
      if (!['retention', 'toolResultProjection'].includes(key) || state.saving) return;
      state.draft[key] = String(value); state.edit++; state.dirty = true; state.saved = false; state.error = ''; notify();
    }
    async function load(discard) {
      if (state.saving) return false;
      const token = owner, turn = ++sequence, edit = state.edit;
      state.loading = true; state.error = ''; notify();
      try {
        const next = read(await api.get('/api/settings'));
        if (!active(token) || sequence !== turn) return false;
        if (!state.dirty || discard === true && state.edit === edit) {
          state.config = next; state.draft = { ...next }; state.dirty = false; state.saved = false;
        }
        return true;
      } catch (error) {
        if (active(token) && sequence === turn) { state.error = error.message || '读取 Pi 缓存策略失败'; state.saved = false; }
        return false;
      } finally { if (sequence === turn) { state.loading = false; notify(); } }
    }
    async function readHealth() {
      const token = owner, turn = ++healthSequence;
      try {
        const value = await api.get('/api/persistence');
        if (!active(token) || healthSequence !== turn) return false;
        if (!value || typeof value.status !== 'string' || typeof value.writable !== 'boolean') throw new Error('本地保存状态未得到确认');
        state.health = { status: value.status, writable: value.writable,
          code: /^[A-Z0-9_]{1,80}$/.test(value.lastError && value.lastError.code || '') ? value.lastError.code : '' };
        state.healthError = ''; return true;
      } catch (error) {
        if (active(token) && healthSequence === turn) { state.health = null; state.healthError = error.message || '无法核实本地保存状态'; }
        return false;
      } finally { notify(); }
    }
    function save() {
      if (pending) return pending;
      let payload;
      try {
        if (!state.config) throw new Error('请先读取已保存策略；草稿仍保留');
        payload = policy(state.draft);
      } catch (error) { state.error = error.message; state.saved = false; notify(); return Promise.resolve(false); }
      const token = owner, turn = ++sequence, edit = state.edit;
      state.saving = true; state.loading = false; state.saved = false; state.error = ''; notify();
      pending = Promise.resolve().then(async () => {
        if (!await readHealth() || !state.health || !state.health.writable) throw new Error('本地保存受阻，请先修复保存问题；草稿仍保留');
        const before = read(await api.get('/api/settings'));
        if (!active(token) || sequence !== turn) throw new Error('已离开 Pi 缓存设置，未提交修改；草稿仍保留');
        if (!equal(before, state.config)) throw new Error('Pi 缓存策略已在其他地方改变；草稿仍保留，请重新读取后核对');
        await model.patchSettings({ piCachePolicy: payload });
        const after = read(await api.get('/api/settings'));
        if (!active(token) || sequence !== turn) return false;
        if (!equal(after, payload)) throw new Error('保存后的 Pi 缓存策略未得到确认；草稿仍保留');
        if (state.edit === edit) { state.config = after; state.draft = { ...after }; state.dirty = false; state.saved = true; }
        return true;
      }).catch(async error => {
        if (sequence === turn) { state.error = error.message || '保存失败，草稿仍保留'; state.saved = false; if (active(token)) await readHealth(); }
        return false;
      }).finally(() => { state.saving = false; pending = null; notify(); });
      return pending;
    }
    function render() {
      const d = state.draft, busy = state.saving ? ' disabled' : '';
      const select = (key, label, values) => '<label class="st-row" for="pi-cache-' + key + '"><span class="st-row-main"><span class="st-label">' + label + '</span></span>' +
        '<select class="input" id="pi-cache-' + key + '" data-k="pi-cache-' + key + '" data-pi-cache-field="' + key + '"' + busy + '>' +
        values.map(item => '<option value="' + item[0] + '"' + (d[key] === item[0] ? ' selected' : '') + '>' + item[1] + '</option>').join('') + '</select></label>';
      const status = state.saving ? '正在保存并核对…' : state.saved ? '已保存并核对' : state.loading ? '正在读取…' : state.dirty ? '尚未保存' : state.config ? '当前配置' : '尚未读取已保存策略';
      const blocked = !state.config || !state.dirty || state.loading || state.saving || !state.health || !state.health.writable;
      const health = state.healthError || (state.health && !state.health.writable ? '本地保存受阻' + (state.health.code ? '（' + state.health.code + '）' : '') + '；请先使用保存状态提示修复并重试。' : '');
      return '<section class="st-group" data-g="pi-cache-policy" data-pi-cache-root><form data-pi-cache-form novalidate>' +
        '<div class="st-group-head"><h2 class="st-group-title">Pi 提示缓存</h2></div><div class="st-card">' +
        select('retention', '请求缓存保留提示', [['none', '不附加缓存提示'], ['short', '短期（默认）'], ['long', '较长（来源支持时）']]) +
        '<p class="st-rule st-foot">不附加缓存提示不会关闭上游可能进行的自动缓存。较长保留仅在来源实际支持时生效，可能增加缓存写入费用；不保证缓存命中或固定保留时长。</p>' +
        select('toolResultProjection', '历史工具结果', [['stable-v1', '稳定预览与原文引用（默认）'], ['legacy-v1', '旧投影规则（兼容）']]) +
        '<p class="st-rule st-foot">稳定规则使用固定首尾预览（总上限 16384 个字符，含说明），并保留不可变原文引用；不是 16KB，也不是 16384 token。旧记录保持原规则。</p>' +
        '<div class="st-rule"><p class="st-foot">只影响保存后新接受的 Pi 任务；已排队和执行中的任务保持接受时冻结的策略。切换模型来源不会改写已接受任务。</p>' +
        '<p class="st-foot" role="status" aria-live="polite" data-pi-cache-status>' + status + '</p>' +
        (state.error ? '<p class="pi-reason-error" role="alert">' + esc(state.error) + '</p>' : '') +
        (health ? '<p class="pi-reason-error" role="alert">' + esc(health) + '</p><button class="btn btn-plain btn-sm" type="button" data-pi-cache-health' + busy + '>重新检查保存状态</button>' : '') +
        '<div class="page-actions"><button class="btn btn-primary" type="submit" data-pi-cache-save' + (blocked ? ' disabled' : '') + '>保存缓存策略</button>' +
        '<button class="btn btn-plain" type="button" data-pi-cache-reload' + (state.loading || state.saving ? ' disabled' : '') + '>重新读取并核对</button></div></div></div></form></section>';
    }
    function syncModel() {
      if (state.dirty || state.saving) return;
      try { const next = read(model.settings); state.config = next; state.draft = { ...next }; } catch (_) { return; }
      notify();
    }
    function mount(host) {
      const token = { alive: true }; owner = token;
      const input = event => { const el = event.target; if (el && el.dataset && el.dataset.piCacheField) update(el.dataset.piCacheField, el.value); };
      const submit = event => { if (event.target && event.target.matches('[data-pi-cache-form]')) { event.preventDefault(); save(); } };
      const click = event => {
        const target = event.target && event.target.closest && event.target.closest('[data-pi-cache-reload], [data-pi-cache-health]');
        if (target && !target.disabled) { if (target.hasAttribute('data-pi-cache-reload')) load(true); readHealth(); }
      };
      host.addEventListener('input', input); host.addEventListener('change', input); host.addEventListener('submit', submit); host.addEventListener('click', click);
      const off = MH.on ? MH.on('settings', syncModel) : () => {};
      load(false); readHealth();
      return () => { token.alive = false; if (owner === token) { owner = null; sequence++; healthSequence++; state.loading = false; } off();
        host.removeEventListener('input', input); host.removeEventListener('change', input); host.removeEventListener('submit', submit); host.removeEventListener('click', click); };
    }
    return { state, update, load, save, readHealth, render, mount };
  }
  const controller = createController({ onChange: () => { if (MH.emit) MH.emit('pi-cache-policy-ui'); } });
  MH.cachePolicyUI = { defaults, createController, render: controller.render, mount: controller.mount };
})();
