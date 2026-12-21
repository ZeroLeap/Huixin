(function () {
  const MH = window.MH;
  MH.actions['mh-skill-folders'] = () => {
    MH.modal({
      title: '技能来源目录',
      desc: '选择包含各个技能子文件夹的目录。移除来源后，磁盘上的文件会保留。',
      body: '<div data-folders aria-live="polite">正在读取…</div><p data-error role="alert" hidden></p>',
      foot: '<button class="btn btn-secondary" type="button" data-close>关闭</button> <button class="btn btn-primary" type="button" data-choose>选择目录</button>',
      onMount(dlg) {
        const list = dlg.querySelector('[data-folders]');
        const error = dlg.querySelector('[data-error]');
        const choose = dlg.querySelector('[data-choose]');
        let pending = false;
        async function update(operation, notify) {
          if (pending) return;
          pending = true;
          choose.disabled = true;
          error.hidden = true;
          try {
            const result = await operation();
            if (!result || !Array.isArray(result.folders)) throw new Error('技能来源目录返回格式无效');
            if (notify && !result.cancelled) MH.emit('integrations:changed');
            if (!dlg.isConnected) return;
            list.innerHTML = result.folders.length ? result.folders.map(folder =>
              '<div class="ig-imp"><span class="ig-imp-main">' + MH.esc(folder.path) +
              '</span><button type="button" class="btn btn-plain" data-remove="' + MH.esc(folder.id) + '">移除</button></div>'
            ).join('') : '尚未添加自定义来源';
          } catch (failure) {
            if (!dlg.isConnected) return;
            if (list.textContent === '正在读取…') list.textContent = '';
            error.textContent = failure.message || '读取技能来源目录失败';
            error.hidden = false;
          } finally {
            pending = false;
            choose.disabled = false;
          }
        }
        choose.onclick = () => update(() => MH.api.post('/api/skill-folders/choose', {}), true);
        list.onclick = event => {
          const button = event.target.closest('[data-remove]');
          if (button) update(() => MH.api.post('/api/skill-folders/remove', { id: button.dataset.remove }), true);
        };
        update(() => MH.api.get('/api/skill-folders'), false);
      },
    });
  };
})();
