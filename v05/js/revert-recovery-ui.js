/* Recovery actions always bind the displayed journal identity and revision. */
(function () {
  const MH = window.MH;
  const copy = value => JSON.parse(JSON.stringify(value));
  const ACTIONS = ['rollback', 'commit'];
  // Matches revert-journal.inspect() across all projects, including corrupt manifests.
  const MAX_MANIFESTS = 32 * 16;
  const validText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
  function readList(response) {
    if (!response || !Array.isArray(response.recoveries) || response.recoveries.length > MAX_MANIFESTS) throw Error('服务没有返回有效的撤销恢复列表');
    const items = response.recoveries.map(raw => {
      if (!raw || !validText(raw.recoveryId, 200) || !validText(raw.revision, 200) || !validText(raw.taskId, 160) || !validText(raw.sessionId, 160)
        || !validText(raw.project, 4096) || !validText(raw.phase, 80) || !Array.isArray(raw.files) || raw.files.length > 2000
        || !Array.isArray(raw.availableActions) || raw.availableActions.some(action => !ACTIONS.includes(action))) throw Error('恢复记录身份、版本或可用动作无效，请重新读取');
      const files = raw.files.map(file => {
        if (!file || !validText(file.relPath, 4096) || !validText(file.state, 80) || !validText(file.action, 80)) throw Error('恢复文件信息不完整，请重新读取');
        return { relPath: file.relPath, state: file.state, action: file.action };
      });
      return { recoveryId: raw.recoveryId, revision: raw.revision, taskId: raw.taskId, sessionId: raw.sessionId, project: raw.project, phase: raw.phase,
        files, availableActions: [...new Set(raw.availableActions)], resolvedAction: ACTIONS.includes(raw.resolvedAction) ? raw.resolvedAction : null,
        message: typeof raw.message === 'string' ? raw.message.slice(0, 4000) : '' };
    });
    if (new Set(items.map(item => item.recoveryId)).size !== items.length) throw Error('恢复记录编号重复，请重新读取');
    let corrupt = [];
    if (response.corrupt !== undefined) {
      if (!Array.isArray(response.corrupt) || response.corrupt.length + items.length > MAX_MANIFESTS) throw Error('服务没有返回有效的损坏恢复清单');
      corrupt = response.corrupt.map(raw => {
        if (!raw || !validText(raw.recoveryId, 200)) throw Error('损坏恢复清单编号无效，请重新读取');
        return {
          recoveryId: raw.recoveryId,
          projectTag: validText(raw.projectTag, 64) ? raw.projectTag : null,
          ownerScope: raw.ownerScope === 'project_tagged' || raw.ownerScope === 'unknown_legacy' ? raw.ownerScope : 'unknown_legacy',
          status: validText(raw.status, 80) ? raw.status : 'corrupt',
          code: validText(raw.code, 120) ? raw.code : 'REVERT_JOURNAL_UNAVAILABLE',
          message: typeof raw.message === 'string' ? raw.message.slice(0, 4000) : '撤销恢复清单已损坏或不可核对，受影响项目已保持写保护',
        };
      });
      if (new Set(items.concat(corrupt).map(item => item.recoveryId)).size !== items.length + corrupt.length) throw Error('损坏恢复清单编号重复，请重新读取');
    }
    return { items, corrupt, inspectionTruncated: response.inspectionTruncated === true };
  }
  function actionLabel(record, action) {
    if (record.phase === 'committed') return '清理已完成恢复记录';
    return action === 'rollback' ? '恢复到撤销前状态' : '确认撤销并完成记账';
  }
  function meaning(record, action) {
    if (record.phase === 'committed') return '这条恢复记录已完成持久化。本次仅清理恢复记录和备份，不重写当前文件。';
    return action === 'rollback' ? '按这条恢复记录恢复到撤销前状态；文件状态不符时由服务拒绝，请先核对列表。' : '确认当前文件的撤销状态，完成相应记账；文件尚未全部符合条件时由服务拒绝。';
  }
  function createController(options) {
    const opts = options || {}, api = opts.api || MH.api, esc = opts.esc || MH.esc;
    const state = { items: [], corrupt: [], loaded: false, loading: false, stale: true, error: '', inspectionTruncated: false,
      busy: null, lastAction: null, actionError: '', success: '' };
    let owner = null, sequence = 0, pending = null;
    const active = token => !token || owner === token && token.alive;
    const notify = () => { if (opts.onChange) opts.onChange(); };
    async function load() {
      const token = owner, turn = ++sequence;
      state.loading = true; state.error = ''; notify();
      try {
        const result = readList(await api.get('/api/revert-recoveries'));
        if (!active(token) || turn !== sequence) return null;
        state.items = result.items; state.corrupt = result.corrupt; state.inspectionTruncated = result.inspectionTruncated; state.loaded = true; state.stale = false;
        return result;
      } catch (error) { if (active(token) && turn === sequence) { state.error = error.message || '读取恢复记录失败'; state.stale = true; } return null; }
      finally { if (active(token) && turn === sequence) { state.loading = false; notify(); } }
    }
    function perform(choice, token) {
      if (pending) return state.busy && state.busy.recoveryId === choice.recoveryId && state.busy.action === choice.action ? pending : Promise.resolve(false);
      const current = state.items.find(item => item.recoveryId === choice.recoveryId);
      if (!active(token) || state.stale || !current || current.revision !== choice.revision || !current.availableActions.includes(choice.action)) {
        state.actionError = '页面或恢复记录已变化，未提交动作；请重新读取并核对'; state.lastAction = copy(choice); notify(); return Promise.resolve(false);
      }
      state.busy = copy(choice); state.lastAction = copy(choice); state.actionError = ''; state.success = ''; notify();
      pending = Promise.resolve().then(async () => {
        if (!active(token)) throw Error('已离开恢复设置，未提交动作；请重新读取并核对');
        const result = await api.post('/api/tasks/' + encodeURIComponent(choice.taskId) + '/revert/recover', {
          recoveryId: choice.recoveryId, revision: choice.revision, action: choice.action, confirmedByUser: true
        });
        if (!result || result.resolved !== true || result.recoveryId !== choice.recoveryId || result.taskId !== choice.taskId || result.action !== choice.action) throw Error('恢复回执与所选记录不一致，结果尚未确认；请刷新核对');
        const checked = await load();
        if (!checked) throw Error('恢复请求已返回，但未能核实记录是否清理；请刷新核对');
        if (checked.corrupt.some(item => item.recoveryId === choice.recoveryId)) throw Error('恢复请求已返回，但该恢复清单已损坏且仍存在，尚未清理；请保留现场核对');
        if (checked.items.some(item => item.recoveryId === choice.recoveryId)) throw Error(typeof result.warning === 'string' ? result.warning.slice(0, 4000) : '恢复记录仍存在，处理尚未完成；请核对新阶段后再选择动作');
        state.success = '已核实这条恢复记录已清理';
        if (opts.toast) opts.toast(state.success);
        return true;
      }).catch(async error => {
        state.actionError = error.message || '恢复处理失败，请保留记录并刷新核对'; state.success = ''; state.stale = true;
        if (error && (error.status === 409 || error.statusCode === 409)) {
          const latest = await load();
          state.actionError += latest ? '；已重新读取，请核对新版本后手动选择，未自动重发。' : '；重新读取失败，未自动重发。';
        }
        return false;
      }).finally(() => { pending = null; state.busy = null; notify(); });
      return pending;
    }
    function requestAction(id, action) {
      const record = state.items.find(item => item.recoveryId === id);
      if (!record || state.stale || state.loading || state.busy || !record.availableActions.includes(action)) return false;
      const choice = { recoveryId: record.recoveryId, revision: record.revision, taskId: record.taskId, action };
      const token = owner, confirm = opts.confirm || MH.confirm;
      confirm({ title: actionLabel(record, action), danger: true, ok: actionLabel(record, action),
        desc: meaning(record, action) + '\n项目：' + record.project + '\n任务：' + record.taskId + '\n恢复编号：' + record.recoveryId + '\n版本：' + record.revision + '\n文件：' + record.files.length + ' 项（详见当前列表）',
        onOk: () => perform(choice, token) });
      return true;
    }
    function render() {
      const phases = { prepared: '准备记录待核对', 'recovery-required': '需要恢复核对', committed: '记账已完成，待清理' };
      const fileStates = { original: '撤销前版本', reverted: '撤销后版本', conflict: '与记录不同', unavailable: '无法核对' };
      const actions = { added: '新建', deleted: '删除', modified: '修改', updated: '修改' };
      let body = state.loaded && !state.items.length && !state.corrupt.length
        ? '<p class="st-rule">没有待处理的撤销恢复记录。</p>'
        : !state.loaded ? '<p class="st-rule">' + (state.loading ? '正在读取恢复记录…' : '尚未读取恢复记录。') + '</p>' : '';
      body += state.corrupt.map(item => '<article role="alert" class="st-card st-rule" data-recovery-corrupt data-corrupt-id="' + esc(item.recoveryId) + '">' +
        '<b>撤销恢复清单已损坏（写入受保护）</b>' +
        '<p class="st-foot">恢复编号：<code>' + esc(item.recoveryId) + '</code>' +
        (item.ownerScope === 'unknown_legacy'
          ? ' · 归属：旧格式未标记项目（全部项目已保持写保护）'
          : item.projectTag ? ' · 项目标记：<code>' + esc(item.projectTag) + '</code>（受影响项目已保持写保护）' : '') + '</p>' +
        '<p>' + esc(item.message) + '</p></article>').join('');
      body += state.items.map(record => '<article class="st-card st-rule" data-recovery-id="' + esc(record.recoveryId) + '"><b>' + esc(phases[record.phase] || '恢复阶段：' + record.phase) + '</b>' +
        '<p class="st-foot">项目：' + esc(record.project) + ' · 任务：' + esc(record.taskId) + '</p><p class="st-foot">恢复编号：<code>' + esc(record.recoveryId) + '</code><br>版本：<code>' + esc(record.revision) + '</code></p>' +
        (record.message ? '<p>' + esc(record.message) + '</p>' : '') +
        (record.phase === 'committed' ? '<p>本次仅清理已完成记录，不重写当前文件。</p>' : '') +
        '<details><summary>核对文件（' + record.files.length + '）</summary><ul class="pr-list">' + record.files.map(file => '<li><code>' + esc(file.relPath) + '</code> · ' + esc(fileStates[file.state] || file.state) + ' · ' + esc(actions[file.action] || file.action) + '</li>').join('') + '</ul></details>' +
        '<div class="page-actions">' + record.availableActions.map(action => '<button class="btn btn-secondary btn-sm" type="button" data-recovery-action="' + action + '" data-recovery-id="' + esc(record.recoveryId) + '"' + (state.loading || state.stale || state.busy ? ' disabled' : '') + '>' + esc(actionLabel(record, action)) + '</button>').join('') +
        (!record.availableActions.length ? '<span class="st-foot">服务当前没有提供可用恢复动作，请保留现场核对。</span>' : '') + '</div></article>').join('');
      return '<section class="st-group" data-g="revert-recovery" data-revert-recovery-root><div class="st-group-head"><h2 class="st-group-title">未完成的撤销记录</h2>' +
        '<button class="btn btn-plain btn-sm" type="button" data-recovery-refresh' + (state.loading || state.busy ? ' disabled' : '') + '>重新读取</button></div>' +
        '<p class="st-foot">按服务列出的恢复动作核对文件与记账。执行前需要明确确认，刷新只读取状态。</p>' +
        (state.error ? '<p role="alert" class="st-foot">' + esc(state.error) + '</p>' : '') +
        (state.actionError ? '<div role="alert" class="st-rule" data-recovery-error><p>' + esc(state.actionError) + '</p>' +
          (state.lastAction ? '<p class="st-foot">恢复编号：<code>' + esc(state.lastAction.recoveryId) + '</code> · 版本：<code>' + esc(state.lastAction.revision) + '</code> · 动作：' + esc(state.lastAction.action) + '</p>' : '') + '</div>' : '') +
        (state.success ? '<p role="status" class="st-foot" data-recovery-success>' + esc(state.success) + '</p>' : '') +
        (state.inspectionTruncated ? '<p class="st-foot">本次文件状态核对达到读取限制，未核对项保留“无法核对”，请按服务反馈处理。</p>' : '') + body + '</section>';
    }
    function mount(host) {
      const token = { alive: true }; owner = token;
      const click = event => {
        const target = event.target && event.target.closest && event.target.closest('[data-recovery-action], [data-recovery-refresh]');
        if (!target || target.disabled) return;
        if (target.hasAttribute('data-recovery-refresh')) load(); else requestAction(target.dataset.recoveryId, target.dataset.recoveryAction);
      };
      host.addEventListener('click', click); load();
      return () => { token.alive = false; if (owner === token) { owner = null; sequence++; state.loading = false; } host.removeEventListener('click', click); };
    }
    return { state, load, requestAction, render, mount };
  }
  const controller = createController({ onChange: () => { if (MH.emit) MH.emit('revert-recovery-ui'); }, toast: text => { if (MH.toast) MH.toast(text); } });
  MH.revertRecoveryUI = { createController, render: controller.render, mount: controller.mount };
})();
