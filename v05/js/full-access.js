/* 开启「完全访问」前的确认框：取消（默认焦点）/ Esc 保留原来的模式，只有点「确认」才切换 */
(function () {
  'use strict';
  MH.confirmFullAccess = function (onOk, onCancel) {
    let ok = false;
    const row = (ic, t, d) => '<li class="fa-row"><span class="fa-ic">' + MH.icon(ic) + '</span><span class="fa-main"><b>' + t + '</b><span>' + d + '</span></span></li>';
    MH.modal({
      title: '要开启完全访问权限吗？', width: 420, className: 'fa-modal',
      desc: '请求当前引擎提供更宽松的执行权限。实际可用范围由引擎、工具和后端策略决定。',
      body: '<ul class="fa-list">' +
        row('folder', '文件和文件夹', '可能允许直接修改或删除引擎可访问的文件') +
        row('terminal', '终端命令', '已接入的命令工具可能获得更高权限') +
        row('globe', '网络和已连接的应用', '仅限当前引擎和工具实际支持的连接') + '</ul>' +
        '<div class="fa-note">' + MH.icon('alert-triangle') + '<span>误操作可能造成数据丢失或泄露。只在你信任当前任务和项目时开启。</span></div>',
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button><button class="btn fa-ok" type="button" data-ok>确认</button>',
      onMount: (dlg, close) => {
        dlg.querySelector('[data-ok]').addEventListener('click', () => { ok = true; close(); });
        dlg.querySelector('.modal-foot [data-close]').focus();
      },
      onClose: () => { if (ok) onOk(); else if (onCancel) onCancel(); }
    });
  };
})();
