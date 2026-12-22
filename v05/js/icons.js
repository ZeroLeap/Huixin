/* 彗心 v05 · 图标：统一 24 网格、1.8 描边、圆角端点。智能体使用各自的识别图形。
   2026-10-27 基础层打磨：folder 系（新增 folder-open）、message 系、users/user/team、bot、check 系、library、laptop、plug、pin、key、quote、more 和 STATUS_GLYPH；
   规范：主体落在 3.5–20.5 的安全区，圆角半径取 2.25 / 3.25 两档，端点圆头；只改形状不删名字。 */
(function () {
  const MH = (window.MH = window.MH || {});

  const P = {
    plus: '<path d="M12 5v14M5 12h14"/>',
    x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    check: '<path d="M5.5 12.75l4 4 9-9.5"/>',
    'chevron-down': '<path d="M6.5 9.5l5.5 5.5 5.5-5.5"/>',
    'chevron-up': '<path d="M6.5 14.5L12 9l5.5 5.5"/>',
    'chevron-right': '<path d="M9.5 6.5l5.5 5.5-5.5 5.5"/>',
    'chevron-left': '<path d="M14.5 6.5L9 12l5.5 5.5"/>',
    'arrow-up': '<path d="M12 19V5.25M6.25 11L12 5.25 17.75 11"/>',
    'arrow-right': '<path d="M5 12h14M13 6l6 6-6 6"/>',
    'arrow-left': '<path d="M19 12H5M11 18l-6-6 6-6"/>',
    'arrow-up-right': '<path d="M7.5 16.5l9-9M8.5 7.5h8v8"/>',
    'corner-down-left': '<path d="M9.5 10.5L5 15l4.5 4.5"/><path d="M19.5 4.5v6.5a4 4 0 01-4 4H5"/>',
    // 发送队列：「引导」/ 排队消息行首的折线箭头（ChatGPT 同款语义：接在当前这一轮后面）
    'corner-down-right': '<path d="M14.5 10.5L19 15l-4.5 4.5"/><path d="M4.5 4.5v6.5a4 4 0 004 4H19"/>',
    stop: '<rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/>',
    mic: '<rect x="9" y="3" width="6" height="11.5" rx="3"/><path d="M5.5 11a6.5 6.5 0 0013 0M12 17.5V21"/>',
    search: '<circle class="du" cx="10.8" cy="10.8" r="6.5"/><circle cx="10.8" cy="10.8" r="6.5"/><path d="M15.8 15.8L20.5 20.5"/>',
    compose: '<rect class="du" x="4" y="4.5" width="15" height="15" rx="3.5"/><path d="M11.5 5H7.2A2.7 2.7 0 004.5 7.7v9.1a2.7 2.7 0 002.7 2.7h9.1a2.7 2.7 0 002.7-2.7v-4.3"/><path d="M17.8 4.8l1.8 1.8-6.8 6.8-2.4.6.6-2.4z"/>',
    clock: '<circle class="du" cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3.2 2"/>',
    'clock-repeat': '<circle class="du" cx="12" cy="12" r="8"/><path d="M20.5 12A8.5 8.5 0 1112 3.5c2.4 0 4.6 1 6.1 2.6L20.5 8.5"/><path d="M20.5 3.5v5h-5"/><path d="M12 8v4l2.5 1.5"/>',
    library: '<polygon class="du" points="12 3 20.5 7.8 12 12.6 3.5 7.8"/><polygon points="12 3 20.5 7.8 12 12.6 3.5 7.8"/><path d="M3.5 12.4l8.5 4.8 8.5-4.8M3.5 16.6l8.5 4.8 8.5-4.8"/>',
    folder: '<path class="du" d="M3.75 7.25A2.25 2.25 0 016 5h3.17a2 2 0 011.42.59l1.07 1.07a2 2 0 001.42.59H18a2.25 2.25 0 012.25 2.25v7.25A2.25 2.25 0 0118 19H6a2.25 2.25 0 01-2.25-2.25z"/><path d="M3.75 7.25A2.25 2.25 0 016 5h3.17a2 2 0 011.42.59l1.07 1.07a2 2 0 001.42.59H18a2.25 2.25 0 012.25 2.25v7.25A2.25 2.25 0 0118 19H6a2.25 2.25 0 01-2.25-2.25z"/>',
    'folder-open': '<path class="du" d="M3.95 18.05l2.1-5.6a2 2 0 011.87-1.3H20.1a1.15 1.15 0 011.07 1.57l-1.95 5.02A2 2 0 0117.35 19H5.15a1.2 1.2 0 01-1.2-.95z"/><path d="M4 17.25V7.25A2.25 2.25 0 016.25 5h2.92a2 2 0 011.42.59l1.07 1.07a2 2 0 001.42.59h4.17a2.25 2.25 0 012.25 2.25v1.3"/><path d="M3.95 18.05l2.1-5.6a2 2 0 011.87-1.3H20.1a1.15 1.15 0 011.07 1.57l-1.95 5.02A2 2 0 0117.35 19H5.15a1.2 1.2 0 01-1.2-.95z"/>',
    'folder-plus': '<path class="du" d="M3.75 7.25A2.25 2.25 0 016 5h3.17a2 2 0 011.42.59l1.07 1.07a2 2 0 001.42.59H18a2.25 2.25 0 012.25 2.25v7.25A2.25 2.25 0 0118 19H6a2.25 2.25 0 01-2.25-2.25z"/><path d="M3.75 7.25A2.25 2.25 0 016 5h3.17a2 2 0 011.42.59l1.07 1.07a2 2 0 001.42.59H18a2.25 2.25 0 012.25 2.25v7.25A2.25 2.25 0 0118 19H6a2.25 2.25 0 01-2.25-2.25z"/><path d="M12 10.75v5M9.5 13.25h5"/>',
    sidebar: '<rect class="du" x="3.5" y="4.5" width="6" height="15" rx="2"/><rect x="3.5" y="4.5" width="17" height="15" rx="2.8"/><path d="M9.5 4.5v15"/>',
    'panel-right': '<rect class="du" x="14.5" y="4.5" width="6" height="15" rx="2"/><rect x="3.5" y="4.5" width="17" height="15" rx="2.8"/><path d="M14.5 4.5v15"/>',
    columns: '<rect class="du" x="3.5" y="4.5" width="8.5" height="15" rx="2"/><rect x="3.5" y="4.5" width="17" height="15" rx="2.8"/><path d="M12 4.5v15"/>',
    more: '<circle cx="6" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
    gear: '<path class="du" fill-rule="evenodd" d="M12.22 2h-.44a2 2 0 00-2 2v.18a2 2 0 01-1 1.73l-.43.25a2 2 0 01-2 0l-.15-.08a2 2 0 00-2.73.73l-.22.38a2 2 0 00.73 2.73l.15.1a2 2 0 011 1.72v.51a2 2 0 01-1 1.74l-.15.09a2 2 0 00-.73 2.73l.22.38a2 2 0 002.73.73l.15-.08a2 2 0 012 0l.43.25a2 2 0 011 1.73V20a2 2 0 002 2h.44a2 2 0 002-2v-.18a2 2 0 011-1.73l.43-.25a2 2 0 012 0l.15.08a2 2 0 002.73-.73l.22-.39a2 2 0 00-.73-2.73l-.15-.08a2 2 0 01-1-1.74v-.5a2 2 0 011-1.74l.15-.09a2 2 0 00.73-2.73l-.22-.38a2 2 0 00-2.73-.73l-.15.08a2 2 0 01-2 0l-.43-.25a2 2 0 01-1-1.73V4a2 2 0 00-2-2zM12 15a3 3 0 110-6 3 3 0 010 6z"/><path d="M12.22 2h-.44a2 2 0 00-2 2v.18a2 2 0 01-1 1.73l-.43.25a2 2 0 01-2 0l-.15-.08a2 2 0 00-2.73.73l-.22.38a2 2 0 00.73 2.73l.15.1a2 2 0 011 1.72v.51a2 2 0 01-1 1.74l-.15.09a2 2 0 00-.73 2.73l.22.38a2 2 0 002.73.73l.15-.08a2 2 0 012 0l.43.25a2 2 0 011 1.73V20a2 2 0 002 2h.44a2 2 0 002-2v-.18a2 2 0 011-1.73l.43-.25a2 2 0 012 0l.15.08a2 2 0 002.73-.73l.22-.39a2 2 0 00-.73-2.73l-.15-.08a2 2 0 01-1-1.74v-.5a2 2 0 011-1.74l.15-.09a2 2 0 00.73-2.73l-.22-.38a2 2 0 00-2.73-.73l-.15.08a2 2 0 01-2 0l-.43-.25a2 2 0 01-1-1.73V4a2 2 0 00-2-2z"/><circle cx="12" cy="12" r="3"/>',
    settings: '<path class="du" fill-rule="evenodd" d="M12.22 2h-.44a2 2 0 00-2 2v.18a2 2 0 01-1 1.73l-.43.25a2 2 0 01-2 0l-.15-.08a2 2 0 00-2.73.73l-.22.38a2 2 0 00.73 2.73l.15.1a2 2 0 011 1.72v.51a2 2 0 01-1 1.74l-.15.09a2 2 0 00-.73 2.73l.22.38a2 2 0 002.73.73l.15-.08a2 2 0 012 0l.43.25a2 2 0 011 1.73V20a2 2 0 002 2h.44a2 2 0 002-2v-.18a2 2 0 011-1.73l.43-.25a2 2 0 012 0l.15.08a2 2 0 002.73-.73l.22-.39a2 2 0 00-.73-2.73l-.15-.08a2 2 0 01-1-1.74v-.5a2 2 0 011-1.74l.15-.09a2 2 0 00.73-2.73l-.22-.38a2 2 0 00-2.73-.73l-.15.08a2 2 0 01-2 0l-.43-.25a2 2 0 01-1-1.73V4a2 2 0 00-2-2zM12 15a3 3 0 110-6 3 3 0 010 6z"/><path d="M12.22 2h-.44a2 2 0 00-2 2v.18a2 2 0 01-1 1.73l-.43.25a2 2 0 01-2 0l-.15-.08a2 2 0 00-2.73.73l-.22.38a2 2 0 00.73 2.73l.15.1a2 2 0 011 1.72v.51a2 2 0 01-1 1.74l-.15.09a2 2 0 00-.73 2.73l.22.38a2 2 0 002.73.73l.15-.08a2 2 0 012 0l.43.25a2 2 0 011 1.73V20a2 2 0 002 2h.44a2 2 0 002-2v-.18a2 2 0 011-1.73l.43-.25a2 2 0 012 0l.15.08a2 2 0 002.73-.73l.22-.39a2 2 0 00-.73-2.73l-.15-.08a2 2 0 01-1-1.74v-.5a2 2 0 011-1.74l.15-.09a2 2 0 00.73-2.73l-.22-.38a2 2 0 00-2.73-.73l-.15.08a2 2 0 01-2 0l-.43-.25a2 2 0 01-1-1.73V4a2 2 0 00-2-2z"/><circle cx="12" cy="12" r="3"/>',
    sun: '<circle class="du-s" cx="12" cy="12" r="4.2"/><circle cx="12" cy="12" r="3.8"/><path d="M12 2.8v2M12 19.2v2M5.5 5.5l1.4 1.4M17.1 17.1l1.4 1.4M2.8 12h2M19.2 12h2M5.5 18.5l1.4-1.4M17.1 6.9l1.4-1.4"/>',
    moon: '<path class="du-s" d="M19.5 14.5A7.8 7.8 0 019.5 4.5a7.8 7.8 0 1010 10z"/><path d="M19.5 14.5A7.8 7.8 0 019.5 4.5a7.8 7.8 0 1010 10z"/>',
    monitor: '<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8.5 20h7M12 16.5V20"/>',
    laptop: '<rect x="5" y="5.25" width="14" height="9.75" rx="1.75"/><path d="M2.75 18.25h18.5"/>',
    phone: '<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>',
    power: '<path d="M12 3.5v8"/><path d="M6.7 6.6a7.5 7.5 0 1 0 10.6 0"/>',
    server: '<rect x="4" y="4" width="16" height="7" rx="2"/><rect x="4" y="13" width="16" height="7" rx="2"/><path d="M7.5 7.5h.01M7.5 16.5h.01"/>',
    cloud: '<path d="M7 18.5a4.5 4.5 0 01-.6-8.96A6 6 0 0118 11a3.75 3.75 0 01-.5 7.5z"/>',
    branch: '<circle cx="6" cy="6" r="2.4"/><circle cx="6" cy="18" r="2.4"/><circle cx="18" cy="7.5" r="2.4"/><path d="M6 8.4v7.2M18 9.9a6.5 6.5 0 01-6.5 6.5H8.4"/>',
    worktree: '<circle cx="12" cy="18.5" r="2.2"/><circle cx="6" cy="5.5" r="2.2"/><circle cx="18" cy="5.5" r="2.2"/><path d="M6 7.7v1.3a2.5 2.5 0 002.5 2.5h7A2.5 2.5 0 0018 9V7.7M12 11.5v4.8"/>',
    shield: '<path class="du" d="M12 3.5l7 2.6v5.4c0 4.3-2.9 7.6-7 9-4.1-1.4-7-4.7-7-9V6.1z"/><path d="M12 3.5l7 2.6v5.4c0 4.3-2.9 7.6-7 9-4.1-1.4-7-4.7-7-9V6.1z"/>',
    'shield-check': '<path class="du" d="M12 3.5l7 2.6v5.4c0 4.3-2.9 7.6-7 9-4.1-1.4-7-4.7-7-9V6.1z"/><path d="M12 3.5l7 2.6v5.4c0 4.3-2.9 7.6-7 9-4.1-1.4-7-4.7-7-9V6.1z"/><path d="M9 12l2 2 4-4.2"/>',
    lock: '<rect class="du" x="5" y="10.5" width="14" height="10" rx="2"/><rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V8a4 4 0 018 0v2.5"/>',
    terminal: '<rect class="du" x="3.5" y="4.5" width="17" height="15" rx="3"/><rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="M7.5 10l2.8 2.4-2.8 2.4M12.5 14.8h4"/>',
    file: '<path class="du" d="M14 3.5H7a2 2 0 00-2 2v13a2 2 0 002 2h10a2 2 0 002-2V8.5z"/><path d="M14 3.5H7a2 2 0 00-2 2v13a2 2 0 002 2h10a2 2 0 002-2V8.5z"/><path d="M14 3.5v5h5"/>',
    'file-code': '<path class="du" d="M14 3.5H7a2 2 0 00-2 2v13a2 2 0 002 2h10a2 2 0 002-2V8.5z"/><path d="M14 3.5H7a2 2 0 00-2 2v13a2 2 0 002 2h10a2 2 0 002-2V8.5z"/><path d="M14 3.5v5h5M10 12.5l-2 2 2 2M14 12.5l2 2-2 2"/>',
    code: '<path d="M8.5 7.5L4 12l4.5 4.5M15.5 7.5L20 12l-4.5 4.5M13.6 5.5l-3.2 13"/>',
    'paste-doc': '<path d="M4.5 8.5V6.5a2 2 0 012-2h2M15.5 4.5h2a2 2 0 012 2v2M19.5 15.5v2a2 2 0 01-2 2h-2M8.5 19.5h-2a2 2 0 01-2-2v-2"/><path d="M8.5 9.6h7M8.5 12.6h7M8.5 15.6h4.2"/>',
    'file-text': '<path class="du" d="M14 3.5H7a2 2 0 00-2 2v13a2 2 0 002 2h10a2 2 0 002-2V8.5z"/><path d="M14 3.5H7a2 2 0 00-2 2v13a2 2 0 002 2h10a2 2 0 002-2V8.5z"/><path d="M14 3.5v5h5M9 13h6M9 16.5h4"/>',
    'file-plus': '<path class="du" d="M14 3.5H7a2 2 0 00-2 2v13a2 2 0 002 2h10a2 2 0 002-2V8.5z"/><path d="M14 3.5H7a2 2 0 00-2 2v13a2 2 0 002 2h10a2 2 0 002-2V8.5z"/><path d="M14 3.5v5h5M12 12v6M9 15h6"/>',
    eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>',
    copy: '<rect class="du" x="8.5" y="8.5" width="11" height="11" rx="2.4"/><rect x="8.5" y="8.5" width="11" height="11" rx="2.4"/><path d="M15.5 8.5V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7.5a2 2 0 002 2h2.5"/>',
    pencil: '<path d="M16.5 3.8a2.1 2.1 0 013 3L8 18.3l-4 1 1-4z"/><path d="M14.5 5.8l3 3"/>',
    trash: '<path class="du" d="M6.5 7.2h11l-.9 11.4a2 2 0 01-2 1.8H9.4a2 2 0 01-2-1.8L6.5 7.2z"/><path d="M4.5 7h15M9.5 7V5.2a1.5 1.5 0 011.5-1.5h2a1.5 1.5 0 011.5 1.5V7M6.5 7l.9 11.7a2 2 0 002 1.8h5.2a2 2 0 002-1.8L17.5 7"/>',
    refresh: '<path d="M20.5 12A8.5 8.5 0 1112 3.5c2.4 0 4.6 1 6.1 2.6L20.5 8.5"/><path d="M20.5 3.5v5h-5"/>',
    'rotate-ccw': '<path d="M3.5 12a8.5 8.5 0 102.5-6L3.5 8.5"/><path d="M3.5 3.5v5h5"/>',
    'rotate-cw': '<path d="M20.5 12a8.5 8.5 0 11-2.5-6l2.5 2.5"/><path d="M20.5 3.5v5h-5"/>',
    undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 010 11H11"/>',
    redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 000 11H13"/>',
    play: '<path d="M8.25 5.65a.85.85 0 011.28-.74l9.65 5.65a.85.85 0 010 1.48l-9.65 5.65a.85.85 0 01-1.28-.74z" fill="currentColor" stroke="none"/>',
    pause: '<rect x="6.5" y="5" width="3.6" height="14" rx="1.2" fill="currentColor" stroke="none"/><rect x="13.9" y="5" width="3.6" height="14" rx="1.2" fill="currentColor" stroke="none"/>',
    external: '<path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 01-2 2H6a2 2 0 01-2-2V8a2 2 0 012-2h4"/>',
    'external-link': '<path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 01-2 2H6a2 2 0 01-2-2V8a2 2 0 012-2h4"/>',
    link: '<path d="M10 13.5a4 4 0 005.66.34l2.5-2.5a4 4 0 00-5.66-5.66L11.2 7"/><path d="M14 10.5a4 4 0 00-5.66-.34l-2.5 2.5a4 4 0 005.66 5.66L12.8 17"/>',
    bell: '<path class="du" d="M6.2 9.8a5.8 5.8 0 0111.6 0c0 4.6 2 6.4 2.2 6.7H4c.2-.3 2.2-2.1 2.2-6.7z"/><path d="M6.2 9.8a5.8 5.8 0 0111.6 0c0 4.6 2 6.4 2.2 6.7H4c.2-.3 2.2-2.1 2.2-6.7z"/><path d="M10.2 19.6a2 2 0 003.6 0"/>',
    at: '<circle cx="12" cy="12" r="3.8"/><path d="M15.8 12v1.4a2.6 2.6 0 005.2 0V12a9 9 0 10-3.6 7.2"/>',
    hash: '<path d="M4.5 9h15M4.5 15h15M10 3.5L8 20.5M16 3.5l-2 17"/>',
    slash: '<rect x="3.5" y="3.5" width="17" height="17" rx="4"/><path d="M14.5 8l-5 8"/>',
    keyboard: '<rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6.5 10h.01M10 10h.01M14 10h.01M17.5 10h.01M8 14h8"/>',
    plug: '<path class="du" d="M6.25 7h11.5v3.25a5.75 5.75 0 01-11.5 0z"/><path d="M9 3v4M15 3v4"/><path d="M6.25 7h11.5v3.25a5.75 5.75 0 01-11.5 0z"/><path d="M12 16v5"/>',
    chart: '<rect class="du" x="3.5" y="12.5" width="4" height="7.5" rx="1.5"/><rect class="du-s" x="10" y="7.5" width="4" height="12.5" rx="1.5"/><rect class="du" x="16.5" y="4" width="4" height="16" rx="1.5"/><path d="M5.5 19.5v-6M12 19.5v-11M18.5 19.5v-14.5"/>',
    users: '<circle class="du-s" cx="8.8" cy="8.8" r="3.4"/><circle class="du" cx="16.2" cy="14.2" r="3.2"/><circle cx="8.8" cy="8.8" r="3.2"/><circle cx="16.2" cy="14.2" r="3.1"/><path d="M11.6 10.6l2.1 1.9M4.8 18.2a5.2 5.2 0 016.2-1.8M13.5 6a4.8 4.8 0 015.6 1.8"/>',
    'user-plus': '<circle class="du" cx="9.5" cy="8.25" r="3.5"/><circle cx="9.5" cy="8.25" r="3.5"/><path d="M3.5 19.5c.55-3.3 2.9-5.25 6-5.25s5.45 1.95 6 5.25M18.5 8.5v6M15.5 11.5h6"/>',
    sliders: '<path d="M4 6.5h4.5M12.5 6.5H20M4 12h9.5M17.5 12H20M4 17.5h3.5M11.5 17.5H20"/><circle class="du" cx="10.5" cy="6.5" r="2"/><circle cx="10.5" cy="6.5" r="2"/><circle class="du" cx="15.5" cy="12" r="2"/><circle cx="15.5" cy="12" r="2"/><circle class="du" cx="9.5" cy="17.5" r="2"/><circle cx="9.5" cy="17.5" r="2"/>',
    user: '<circle class="du" cx="12" cy="8.25" r="3.75"/><circle cx="12" cy="8.25" r="3.75"/><path d="M5.25 19.75c.6-3.55 3.3-5.75 6.75-5.75s6.15 2.2 6.75 5.75"/>',
    team: '<circle class="du-s" cx="12" cy="8.5" r="3"/><circle cx="12" cy="8.5" r="3"/><path d="M6.75 19.25c.45-2.9 2.55-4.75 5.25-4.75s4.8 1.85 5.25 4.75"/><path d="M6.35 6.6a2.4 2.4 0 00-.1 4.55M3 17.25c.3-1.9 1.3-3.15 2.7-3.65M17.65 6.6a2.4 2.4 0 01.1 4.55M21 17.25c-.3-1.9-1.3-3.15-2.7-3.65"/>',
    'alert-triangle': '<path class="du" d="M10.3 4.3L2.6 17.6a2 2 0 001.7 2.9h15.4a2 2 0 001.7-2.9L13.7 4.3a2 2 0 00-3.4 0z"/><path d="M10.3 4.3L2.6 17.6a2 2 0 001.7 2.9h15.4a2 2 0 001.7-2.9L13.7 4.3a2 2 0 00-3.4 0z"/><path d="M12 9.5v4M12 17h.01"/>',
    'alert-circle': '<circle class="du" cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="8.5"/><path d="M12 8v4.5M12 16h.01"/>',
    info: '<circle class="du" cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>',
    'help-circle': '<circle class="du" cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="8.5"/><path d="M9.6 9.4a2.4 2.4 0 014.6.8c0 1.6-2.2 2-2.2 3.3M12 16.7h.01"/>',
    'check-circle': '<circle class="du" cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="8.5"/><path d="M8.4 12.3l2.45 2.45 4.75-5"/>',
    'x-circle': '<circle class="du" cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="8.5"/><path d="M9.3 9.3l5.4 5.4M14.7 9.3l-5.4 5.4"/>',
    'circle-dashed': '<circle cx="12" cy="12" r="8.5" stroke-dasharray="2.6 3"/>',
    circle: '<circle cx="12" cy="12" r="8.5"/>',
    'stop-circle': '<circle class="du" cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="8.5"/><rect x="9.4" y="9.4" width="5.2" height="5.2" rx="1.2" fill="currentColor" stroke="none"/>',
    pr: '<circle cx="6" cy="6" r="2.4"/><circle cx="18" cy="18" r="2.4"/><path d="M6 8.4V21M13 6h3a2 2 0 012 2v7.6"/><path d="M15.5 3.5L13 6l2.5 2.5"/>',
    // 对话：双层圆角气泡，柔和填色 + 精细描边
    message: '<path class="du" d="M7 4.75h10a3.25 3.25 0 013.25 3.25v6a3.25 3.25 0 01-3.25 3.25h-4.3l-3.95 2.9a.55.55 0 01-.88-.44V17.25H7A3.25 3.25 0 013.75 14V8A3.25 3.25 0 017 4.75z"/><path d="M7 4.75h10a3.25 3.25 0 013.25 3.25v6a3.25 3.25 0 01-3.25 3.25h-4.3l-3.95 2.9a.55.55 0 01-.88-.44V17.25H7A3.25 3.25 0 013.75 14V8A3.25 3.25 0 017 4.75z"/><path d="M8.5 9.5h7M8.5 12.75h4.25"/>',
    quote: '<path d="M4.75 6.5v11M8.75 7h10.5M8.75 12h10.5M8.75 17h6.5"/>',
    plan: '<path d="M3 7l2 2 4-4M3 17l2 2 4-4M13 6h8M13 12h8M13 18h8"/>',
    handoff: '<path d="M16 3.5l4 4-4 4M20 7.5H8M8 20.5l-4-4 4-4M4 16.5h12"/>',
    filter: '<path d="M4 5h16l-6.2 7.5V19l-3.6-1.8v-4.7z"/>',
    list: '<path d="M8.5 6h12M8.5 12h12M8.5 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
    // 手：需要时请求批准
    hand: '<path d="M8.5 12.5V6.25a1.25 1.25 0 012.5 0V11"/><path d="M11 10.5V4.75a1.25 1.25 0 012.5 0v5.75"/><path d="M13.5 10.5V6a1.25 1.25 0 012.5 0v5.5"/><path d="M16 11.5V8.75a1.25 1.25 0 012.5 0v5.5a6.25 6.25 0 01-6.25 6.25h-.9a6 6 0 01-4.6-2.15L4.2 15.1a1.3 1.3 0 011.9-1.75L8.5 15.5"/>',
    zap: '<path d="M13 2.5L4.5 13.5H12l-1 8 8.5-11H12z"/>',
    globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5a13 13 0 010 17 13 13 0 010-17z"/>',
    key: '<circle cx="8" cy="15.5" r="3.75"/><path d="M10.65 12.85l8.6-8.6M16.5 7l2.5 2.5M13.75 9.75l2 2"/>',
    download: '<path d="M12 4v11.5M7 10.5l5 5 5-5M4.5 20h15"/>',
    upload: '<path d="M12 15.5V4M7 9l5-5 5 5M4.5 20h15"/>',
    pin: '<path d="M9 4h6M10 4v5.4l-2.55 3.05a1 1 0 00.77 1.65h7.56a1 1 0 00.77-1.65L14 9.4V4M12 14.1v6.4"/>',
    archive: '<rect class="du" x="4.5" y="8.2" width="15" height="11.3" rx="2"/><rect x="3.5" y="4" width="17" height="4.5" rx="1.2"/><path d="M5 8.5V18a2 2 0 002 2h10a2 2 0 002-2V8.5M10 12.5h4"/>',
    star: '<path d="M12 3.5l2.6 5.5 5.9.6-4.5 4 1.3 5.9-5.3-3-5.3 3 1.3-5.9-4.5-4 5.9-.6z"/>',
    sparkles: '<path d="M11 4l1.7 4.6L17.3 10.3 12.7 12 11 16.6 9.3 12 4.7 10.3 9.3 8.6z"/><path d="M18.5 14.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/>',
    send: '<path d="M20.5 3.5L3.5 10.2l6.8 2.8 2.8 6.8z"/><path d="M20.5 3.5l-10.2 9.5"/>',
    grip: '<circle cx="9" cy="6" r="1.1" fill="currentColor" stroke="none"/><circle cx="15" cy="6" r="1.1" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="9" cy="18" r="1.1" fill="currentColor" stroke="none"/><circle cx="15" cy="18" r="1.1" fill="currentColor" stroke="none"/>',
    expand: '<path d="M14.5 4.5h5v5M9.5 19.5h-5v-5M19.5 4.5l-6 6M4.5 19.5l6-6"/>',
    minimize: '<path d="M4.5 14.5h5v5M19.5 9.5h-5v-5M9.5 14.5l-6 6M14.5 9.5l6-6"/>',
    'message-plus': '<path d="M7 4.75h10a3.25 3.25 0 013.25 3.25v6a3.25 3.25 0 01-3.25 3.25h-4.3l-3.95 2.9a.55.55 0 01-.88-.44V17.25H7A3.25 3.25 0 013.75 14V8A3.25 3.25 0 017 4.75z"/><path d="M12 8.25v5.5M9.25 11h5.5"/>',
    activity: '<path d="M3 12h4l3-7.5 4 15 3-7.5h4"/>',
    gauge: '<path d="M12 14l3.5-3.5"/><path d="M4.2 17a8.5 8.5 0 1115.6 0"/>',
    database: '<ellipse cx="12" cy="6" rx="7.5" ry="2.8"/><path d="M4.5 6v12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8V6M4.5 12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8"/>',
    browser: '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M3 9h18M6.5 6.8h.01M9 6.8h.01"/>',
    paperclip: '<path d="M20.5 11.4l-8.6 8.6a5.6 5.6 0 01-7.9-7.9l8.6-8.6a3.7 3.7 0 015.3 5.3l-8.6 8.5a1.9 1.9 0 01-2.7-2.6l8-8"/>',
    image: '<rect x="3.5" y="4" width="17" height="16" rx="2.5"/><circle cx="9" cy="9.5" r="1.8"/><path d="M20.5 15.5l-4.4-4.4a1.5 1.5 0 00-2.1 0L5.5 19.5"/>',
    skip: '<path d="M6 5.5l9 6.5-9 6.5z"/><path d="M18.5 5.5v13"/>',
    retry: '<path d="M4 12a8 8 0 102.5-5.8L4 8.6"/><path d="M4 4v4.6h4.6"/>',
    layers: '<polygon class="du" points="12 3.5 20.5 8 12 12.5 3.5 8"/><path d="M12 3.5l8.5 4.5-8.5 4.5L3.5 8z"/><path d="M3.5 12.5l8.5 4.5 8.5-4.5M3.5 16.5l8.5 4.5 8.5-4.5"/>',
    bulb: '<path d="M9.5 18h5M10.5 21h3"/><path d="M12 3a6 6 0 00-3.6 10.8c.6.5 1.1 1.3 1.1 2.1v.1h5v-.1c0-.8.5-1.6 1.1-2.1A6 6 0 0012 3z"/>',
    split: '<path d="M3.5 12h5l4.5-6.5h7.5M13 18.5h7.5M8.5 12l4.5 6.5"/><path d="M18 3l2.5 2.5L18 8M18 16l2.5 2.5L18 21"/>',
    merge: '<path d="M3.5 5.5h4.5l5 6.5h7.5M3.5 18.5H8l5-6.5"/><path d="M18 9.5l2.5 2.5-2.5 2.5"/>',
    flow: '<rect x="3.5" y="3.5" width="7" height="6" rx="1.6"/><rect x="13.5" y="14.5" width="7" height="6" rx="1.6"/><path d="M7 9.5v3a2 2 0 002 2h4.5"/>',
    bot: '<rect class="du" x="4.5" y="7.75" width="15" height="11.5" rx="3.75"/><rect x="4.5" y="7.75" width="15" height="11.5" rx="3.75"/><path d="M12 7.75v-3"/><circle cx="12" cy="3.75" r="1.05" fill="currentColor" stroke="none"/><path d="M9.25 12.75v1.6M14.75 12.75v1.6M9.8 16.1h4.4"/>',
    history: '<path d="M4 12a8 8 0 102.5-5.8L4 8.6"/><path d="M4 4v4.6h4.6M12 8v4.2l2.8 1.8"/>',
    unlock: '<rect class="du" x="4.5" y="10.5" width="15" height="10" rx="2.5"/><rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 017.6-1.7"/>',
    'list-plus': '<path d="M4 6h11M4 12h11M4 18h7M18 14.5v7M14.5 18h7"/>',
    'arrow-down': '<path d="M12 5v13.75M6.25 13L12 18.75 17.75 13"/>',
    diff: '<path d="M12 4v8M8 8h8M8 19.5h8"/>',
    flag: '<path d="M5.5 21V4.5M5.5 4.5h11l-2 4 2 4h-11"/>',
    'circle-dot': '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>',
    'chevrons-ud': '<path d="M8 9.5l4-4 4 4M8 14.5l4 4 4-4"/>',
    target: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r=".9" fill="currentColor"/>',
    'git-diff': '<rect class="du" x="4" y="4" width="16" height="16" rx="4"/><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 4v16M7 9.5h2.6M8.3 8.2v2.6M14.4 14.5H17"/>',
    bug: '<rect x="7.5" y="7.5" width="9" height="12.5" rx="4.5"/><path d="M12 11v9M7.5 13H4M20 13h-3.5M5 8.5l2.8 1.6M19 8.5l-2.8 1.6M5 19l2.8-1.8M19 19l-2.8-1.8M9.5 5.5L8.5 3.5M14.5 5.5l1-2"/>',
    workbench: '<rect class="du-s" x="3.75" y="3.75" width="7" height="7" rx="2"/><rect x="3.75" y="3.75" width="7" height="7" rx="2"/><rect class="du" x="13.25" y="3.75" width="7" height="7" rx="2"/><rect x="13.25" y="3.75" width="7" height="7" rx="2"/><rect class="du" x="3.75" y="13.25" width="7" height="7" rx="2"/><rect x="3.75" y="13.25" width="7" height="7" rx="2"/><rect class="du" x="13.25" y="13.25" width="7" height="7" rx="2"/><rect x="13.25" y="13.25" width="7" height="7" rx="2"/>',
    briefcase: '<rect class="du" x="3.5" y="7" width="17" height="13" rx="2.5"/><rect x="3.5" y="7" width="17" height="13" rx="2.5"/><path d="M8.5 7V5.2A1.7 1.7 0 0110.2 3.5h3.6a1.7 1.7 0 011.7 1.7V7M3.5 12h17"/>',
    'badge-check': '<circle class="du-s" cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="8.5"/><path d="M8.8 12.2l2.1 2.2 4.4-4.6"/>',
    export: '<path d="M12 15V4.5M8 8.5l4-4 4 4"/><path d="M4.5 14.5v3.2A2.3 2.3 0 006.8 20h10.4a2.3 2.3 0 002.3-2.3v-3.2"/>',
    swarm: '<path class="du" d="M9 11.1C5.4 8.2 2.9 9.5 3.4 12.4c.4 2.1 3.1 2.7 5.5 1.3M15 11.1c3.6-2.9 6.1-1.6 5.6 1.3-.4 2.1-3.1 2.7-5.5 1.3"/><ellipse class="du" cx="12" cy="14.5" rx="3.2" ry="5.1"/><circle cx="12" cy="7.4" r="2.15"/><path d="M10.8 5.4L9.3 3.4M13.2 5.4l1.5-2"/><ellipse cx="12" cy="14.5" rx="3.2" ry="5.1"/><path d="M9.1 13.3h5.8M9.5 16.1h5"/><path d="M9 11.1C5.4 8.2 2.9 9.5 3.4 12.4c.4 2.1 3.1 2.7 5.5 1.3M15 11.1c3.6-2.9 6.1-1.6 5.6 1.3-.4 2.1-3.1 2.7-5.5 1.3"/>'
  };

  MH.icons = P;

  /** 生成图标 SVG 字符串 */
  MH.icon = function (name, cls) {
    const body = P[name] || P.circle;
    return '<svg class="ic' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + body + '</svg>';
  };

  /* ---------- 品牌与智能体识别图形（彗心 · 彗核与双轨彗尾） ---------- */
  MH.brandMark = function (size) {
    const s = size || 22;
    return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 32 32" fill="none" aria-hidden="true" focusable="false">' +
      '<path d="M21.2 9.2C12.8 10.2 7.4 15.6 3.6 26.2c5.8-6.6 11.8-10.4 18-13.2z" fill="currentColor" fill-opacity=".88"/>' +
      '<path d="M22.2 10.6c-3.4 5.2-8.4 10.8-13.8 16.4 6.8-3.6 12.2-8.6 15.2-15z" fill="var(--accent)"/>' +
      '<path d="M22.4 3.4Q23.2 8.2 28 9Q23.2 9.8 22.4 14.6Q21.6 9.8 16.8 9Q21.6 8.2 22.4 3.4Z" fill="currentColor"/>' +
      '<circle cx="22.4" cy="9" r="2.1" fill="var(--accent)"/></svg>';
  };

  /* ---------- 彗心蜂群（Swarm）金曜石晶翅蜜蜂动态徽标与统一成员状态图形 ---------- */
  const SWARM_ART_READY = new Set();
  const SWARM_ART_FAILED = new Set();
  const SWARM_ART_POOL = [];
  const SWARM_FALLBACK_BEE =
    '<g class="sw-mark-fallback">' +
    '<path d="M26 28.5C15.5 20.5 8.5 24 10 32.2c1.2 6 8.8 7.6 15.8 3.6M38 28.5c10.5-8 17.5-4.5 16 3.7-1.2 6-8.8 7.6-15.8 3.6" fill="currentColor" fill-opacity=".22" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<ellipse cx="32" cy="39.5" rx="9.2" ry="13.5" fill="currentColor" fill-opacity=".16" stroke="currentColor" stroke-width="2.4"/>' +
    '<path d="M23.5 36.2h17M24.8 43.2h14.4" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>' +
    '<circle cx="32" cy="20.5" r="5.6" fill="currentColor" fill-opacity=".2" stroke="currentColor" stroke-width="2.4"/>' +
    '<path d="M28.6 15.6L24.5 10.6M35.4 15.6l4.1-5" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"/>' +
    '</g>';

  function markSwarmHubReady(img) {
    const src = img && img.getAttribute('src');
    if (src && img.naturalWidth > 0) SWARM_ART_READY.add(src);
    const hub = img && img.closest && img.closest('.sw-hub-ic');
    if (!hub || !(img && img.naturalWidth > 0)) return;
    const isAnim = img.classList && img.classList.contains('sw-mark-anim');
    const isStatic = img.classList && img.classList.contains('sw-mark-static');
    if (isAnim || (isStatic && (hub.classList.contains('is-art-anim-failed') || getComputedStyle(img).display !== 'none'))) {
      hub.classList.add('is-art-ready');
      if (isAnim) hub.classList.remove('is-art-anim-failed');
      if (isStatic) hub.classList.remove('is-art-static-failed');
    }
  }

  function markSwarmHubError(img) {
    const src = img && img.getAttribute('src');
    if (src) SWARM_ART_FAILED.add(src);
    const hub = img && img.closest && img.closest('.sw-hub-ic');
    if (!hub) return;
    if (img.classList && img.classList.contains('sw-mark-anim')) {
      hub.classList.add('is-art-anim-failed');
      const staticImg = hub.querySelector('img.sw-mark-static');
      if (staticImg && staticImg.complete && staticImg.naturalWidth > 0) {
        hub.classList.add('is-art-ready');
      } else {
        hub.classList.remove('is-art-ready');
      }
    } else if (img.classList && img.classList.contains('sw-mark-static')) {
      hub.classList.add('is-art-static-failed');
      if (hub.classList.contains('is-art-anim-failed')) hub.classList.remove('is-art-ready');
    }
  }

  (function prewarmSwarmArt() {
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('load', (ev) => {
        const t = ev && ev.target;
        if (t && t.tagName === 'IMG' && t.classList && t.classList.contains('sw-mark-art')) markSwarmHubReady(t);
      }, true);
      document.addEventListener('error', (ev) => {
        const t = ev && ev.target;
        if (t && t.tagName === 'IMG' && t.classList && t.classList.contains('sw-mark-art')) markSwarmHubError(t);
      }, true);
    }
    if (typeof Image !== 'function') return;
    for (const url of ['assets/swarm-mark-live.webp', 'assets/swarm-mark-idle.webp', 'assets/swarm-mark.png']) {
      try {
        const im = new Image();
        im.decoding = 'sync';
        im.onload = () => {
          if (im.naturalWidth > 0) {
            SWARM_ART_READY.add(url);
            SWARM_ART_FAILED.delete(url);
            if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
              document.querySelectorAll('.sw-hub-ic img.sw-mark-art[src="' + url + '"]').forEach((node) => markSwarmHubReady(node));
            }
          }
        };
        im.onerror = () => { SWARM_ART_FAILED.add(url); };
        im.src = url;
        SWARM_ART_POOL.push(im);
      } catch (_) {}
    }
  })();

  MH.swarmMark = function (active, size) {
    const s = size || 22;
    const animSrc = active ? 'assets/swarm-mark-live.webp' : 'assets/swarm-mark-idle.webp';
    const staticSrc = 'assets/swarm-mark.png';
    const animFailed = SWARM_ART_FAILED.has(animSrc) && !SWARM_ART_READY.has(animSrc);
    const staticFailed = SWARM_ART_FAILED.has(staticSrc) && !SWARM_ART_READY.has(staticSrc);
    const ready = SWARM_ART_READY.has(animSrc) || (animFailed && SWARM_ART_READY.has(staticSrc));
    return '<span class="sw-hub-ic' + (active ? ' is-live is-running' : ' is-settled') +
      (ready ? ' is-art-ready' : '') +
      (animFailed ? ' is-art-anim-failed' : '') +
      (staticFailed ? ' is-art-static-failed' : '') +
      '" style="--sw-sz:' + s + 'px" aria-hidden="true">' +
      '<img class="sw-mark-art sw-mark-anim" src="' + animSrc + '" alt="" draggable="false" loading="eager" decoding="sync">' +
      '<img class="sw-mark-art sw-mark-static" src="' + staticSrc + '" alt="" draggable="false" loading="eager" decoding="sync">' +
      '<svg class="sw-mark-fx" viewBox="0 0 64 64" fill="none" aria-hidden="true" focusable="false">' +
      SWARM_FALLBACK_BEE +
      (active
        ? '<g class="sw-orbit-group">' +
          '<path class="sw-orbit-arc" d="M40 1.8a31 31 0 0 1 21.8 20.6" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" opacity=".24"/>' +
          '<path class="sw-orbit-arc" d="M24 62.2a31 31 0 0 1-21.8-20.6" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" opacity=".14"/>' +
          '</g>'
        : '') +
      '</svg></span>';
  };

  MH.swarmWorkerMark = function (name, state, isMonitor) {
    const esc = MH.esc || ((v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
    const st = String(state || 'unknown');
    const live = st === 'running' || st === 'working';
    const done = st === 'done' || st === 'completed';
    const waiting = st === 'waiting' || st === 'queued' || st === 'stopping';
    const failed = st === 'failed' || st === 'interrupted';
    const monitor = isMonitor === true || /^monitor(?:-\d+)?$/.test(String(name || ''));
    let shape;
    if (failed) {
      shape = '<circle cx="8" cy="8" r="5.6" stroke="currentColor" stroke-width="1.25" opacity=".4"/>' +
        '<path d="M8 4.8v3.7" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/>' +
        '<circle cx="8" cy="11.15" r=".95" fill="currentColor"/>';
    } else if (done) {
      shape = '<circle cx="8" cy="8" r="5.65" stroke="currentColor" stroke-width="1.2" opacity=".34"/>' +
        '<path d="M5.15 8.2l1.95 1.95 3.8-4.1" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>';
    } else if (live) {
      shape = '<circle class="sw-wg-ring" cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.35" opacity=".48"/>' +
        '<circle class="sw-wg-core" cx="8" cy="8" r="2.2" fill="currentColor"/>';
    } else if (monitor) {
      shape = '<circle cx="8" cy="8" r="5.35" stroke="currentColor" stroke-width="1.2" opacity=".3"/>' +
        '<path d="M8 4.3a3.7 3.7 0 0 1 3.7 3.7" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/>' +
        '<circle cx="8" cy="8" r="1.4" fill="currentColor"/>';
    } else if (waiting) {
      shape = '<circle cx="8" cy="8" r="5.25" stroke="currentColor" stroke-width="1.45" opacity=".78"/>' +
        '<circle cx="8" cy="8" r="1.45" fill="currentColor" opacity=".82"/>';
    } else {
      shape = '<circle cx="8" cy="8" r="4.9" stroke="currentColor" stroke-width="1.3" opacity=".58"/>';
    }
    return '<span class="sw-w-glyph is-' + esc(st) + (live ? ' is-live is-running' : '') + (monitor ? ' is-monitor' : '') + '" aria-hidden="true">' +
      '<svg viewBox="0 0 16 16" fill="none" focusable="false">' + shape + '</svg></span>';
  };

  /* 官方品牌标识（brand-marks.js），引擎 id → 标识 id */
  const MARK_OF = { codex: 'codex', openai: 'codex', chatgpt: 'chatgpt', claude: 'claude', grok: 'grok', gemini: 'gemini', antigravity: 'antigravity', agy: 'antigravity', copilot: 'copilot', qwen: 'qwen', kimi: 'kimi', opencode: 'opencode', dsh: 'deepseek' };
  const CURSOR = '<path d="M12 2.6L20.4 7.4v9.2L12 21.4l-8.4-4.8V7.4L12 2.6z" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round"/><path d="M12 2.6L20.4 7.4L12 12.2L3.6 7.4L12 2.6z" fill="currentColor" fill-opacity=".22"/><path d="M12 12.2v9.2M12 12.2l8.4-4.8" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/>';
  const FALLBACK = '<path d="M5 7l5 5-5 5M12.5 17.5H19" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>';
  // 团队图块：与线条图标 team 同形（中间一人在前，两侧各半个人在后），描边与系统图块协调一致
  const TEAM = '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + P.team + '</g>';

  MH.glyph = function (agentId) {
    const id = String(agentId || '').trim().toLowerCase();
    if (id === 'mh') return MH.brandMark(14).replace('width="14" height="14" ', '');
    if (id === 'team') return '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + TEAM + '</svg>';
    if (id === 'cursor') return '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + CURSOR + '</svg>';
    const marks = window.BRAND_MARKS || {};
    const key = MARK_OF[id] || id;
    if (marks[key]) return marks[key];
    return '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + FALLBACK + '</svg>';
  };

  /** 智能体图块：size 16/20/24/28/32/40 */
  MH.tile = function (agentId, size, extra) {
    const s = size || 20;
    const cls = 'tile' + (s !== 20 ? ' tile-' + s : '') + (extra ? ' ' + extra : '');
    const label = agentId === 'team' ? '协作团队' : MH.engineName ? MH.engineName(agentId) : agentId;
    return '<span class="' + cls + '" data-agent="' + MH.esc(agentId) + '" role="img" aria-label="' + MH.esc(label) + '">' + MH.glyph(agentId) + '</span>';
  };

  /* ---------- 状态符号：每种状态形状不同，不靠颜色也能分辨 ----------
     wait 审批（盾牌）、err 失败（感叹号）、pause 中断或暂停（双竖线）、ok 完成（对勾）、queue 排队（时钟）、run 运行（转圈，由样式绘制） */
  // 2026-10-27：统一 16 网格、视觉重量一致（实心形状与 2.1 描边在小徽标里看起来一样重），圆角端点
  const STATUS_GLYPH = {
    wait: '<path d="M8 2.35l-4.1 1.5a.6.6 0 00-.4.57v3.2c0 2.75 1.8 4.9 4.27 6.07a.55.55 0 00.46 0c2.47-1.17 4.27-3.32 4.27-6.07v-3.2a.6.6 0 00-.4-.57z" fill="currentColor"/>',
    err: '<path d="M8 4v4.4" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/><circle cx="8" cy="11.6" r="1.2" fill="currentColor"/>',
    pause: '<path d="M6 4.75v6.5M10 4.75v6.5" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/>',
    ok: '<path d="M4.4 8.4l2.35 2.35L11.7 5.6" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>',
    queue: '<circle cx="8" cy="8" r="4.9" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M8 5.6V8l1.65 1.1" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
    run: ''
  };
  MH.statusGlyph = (kind) => '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">' + (STATUS_GLYPH[kind] || '') + '</svg>';
  /** 带状态徽标的智能体图块：徽标在右下角，形状随状态变化 */
  MH.badgedTile = function (agentId, size, kind, label) {
    const s = size || 32;
    return '<span class="tile-wrap' + (s <= 24 ? ' is-sm' : '') + '">' + MH.tile(agentId, s) +
      (kind ? '<span class="tile-badge is-' + kind + '"' + (label ? ' role="img" aria-label="' + MH.esc(label) + '"' : ' aria-hidden="true"') + '>' + (kind === 'run' ? '' : MH.statusGlyph(kind)) + '</span>' : '') + '</span>';
  };
  /** 苹果设置页式的状态符号块：彩色圆角方块 + 白色符号 */
  MH.sym = function (kind, size, iconName) {
    const s = size || 28;
    return '<span class="sym is-' + kind + '" style="--s:' + s + 'px" aria-hidden="true">' + (iconName ? MH.icon(iconName) : MH.statusGlyph(kind)) + '</span>';
  };

  /* ---------- 文件格式与编程语言视觉标识（零 <text> 矢量图形，不污染 textContent） ---------- */
  const PRIVATE_PATH_DIRS = new Set(['.git', '.svn', '.hg', '.mh-local-app', '.artifacts', '.codex', '.claude', '.grok', '.kimi', '.ssh', '.aws', '.azure', '.kube', '.gnupg', '.config', '.npm']);
  function isPrivateSegment(name) {
    const s = String(name || '');
    const lower = s.toLowerCase();
    return PRIVATE_PATH_DIRS.has(lower) || /^\.env(?:\.|$)/i.test(s)
      || /^(?:\.npmrc|\.yarnrc(?:\.yml)?|\.netrc|\.pypirc|auth\.(?:json|toml)|credentials?(?:\.[^.]+)?|secrets?(?:\.[^.]+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$/i.test(s)
      || /\.(?:pem|key|p12|pfx|keystore)$/i.test(s);
  }
  MH.isBrowsableProjectPath = function (relPath) {
    const clean = String(relPath || '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').trim();
    if (!clean || /^[a-z]:\//i.test(clean) || clean.startsWith('/')) return false;
    const parts = clean.split('/').filter(Boolean);
    if (!parts.length || parts.some(p => p === '.' || p === '..' || isPrivateSegment(p))) return false;
    return true;
  };

  const FILE_KIND_EXT = {
    js: 'js', mjs: 'js', cjs: 'js',
    ts: 'ts', mts: 'ts', cts: 'ts',
    jsx: 'jsx', tsx: 'jsx',
    css: 'css', scss: 'css', sass: 'css', less: 'css',
    html: 'html', htm: 'html', xhtml: 'html', vue: 'html', svelte: 'html', astro: 'html', xml: 'html',
    py: 'py', pyi: 'py', pyw: 'py', ipynb: 'py',
    sh: 'sh', bash: 'sh', zsh: 'sh', fish: 'sh', ps1: 'sh', psm1: 'sh', psd1: 'sh', bat: 'sh', cmd: 'sh',
    json: 'cfg', jsonc: 'cfg', json5: 'cfg', yml: 'cfg', yaml: 'cfg', toml: 'cfg', ini: 'cfg', cfg: 'cfg', conf: 'cfg', env: 'cfg', lock: 'cfg', properties: 'cfg', plist: 'cfg', tf: 'cfg', hcl: 'cfg',
    md: 'doc', mdx: 'doc', markdown: 'doc', txt: 'doc', log: 'doc', csv: 'doc', tsv: 'doc', pdf: 'doc',
    png: 'img', jpg: 'img', jpeg: 'img', gif: 'img', webp: 'img', svg: 'img', ico: 'img', bmp: 'img', avif: 'img',
    rs: 'sys', go: 'sys', java: 'sys', kt: 'sys', kts: 'sys', c: 'sys', h: 'sys', cc: 'sys', cpp: 'sys', cxx: 'sys', hpp: 'sys', cs: 'sys', swift: 'sys', rb: 'sys', php: 'sys', sql: 'sys', graphql: 'sys', gql: 'sys', proto: 'sys', lua: 'sys', dart: 'sys', scala: 'sys', wasm: 'sys', patch: 'sys', diff: 'sys'
  };
  const FILE_KIND_LABEL = {
    js: 'JavaScript', ts: 'TypeScript', jsx: 'React / JSX', css: '样式表', html: '页面模板',
    py: 'Python', sh: '终端脚本', cfg: '配置文件', doc: '文档', img: '图像文件', sys: '系统源码', file: '文件'
  };
  const FILE_GLYPH = {
    js: '<rect x="1.75" y="1.75" width="12.5" height="12.5" rx="3.2" fill="currentColor" fill-opacity=".13"/><path d="M6.4 5.6v4.3a1.35 1.35 0 01-2.5.55M11.8 6.4c-.3-.5-.95-.7-1.55-.5-.68.22-.85.92-.32 1.3l1.25.68c.62.38.44 1.32-.28 1.56-.68.22-1.45 0-1.82-.58" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
    ts: '<rect x="1.75" y="1.75" width="12.5" height="12.5" rx="3.2" fill="currentColor" fill-opacity=".13"/><path d="M3.7 5.8h3.5M5.45 5.8v4.8M11.8 6.4c-.3-.5-.95-.7-1.55-.5-.68.22-.85.92-.32 1.3l1.25.68c.62.38.44 1.32-.28 1.56-.68.22-1.45 0-1.82-.58" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
    jsx: '<circle cx="8" cy="8" r="1.35" fill="currentColor"/><ellipse cx="8" cy="8" rx="6" ry="2.45" transform="rotate(30 8 8)" fill="none" stroke="currentColor" stroke-width="1.35"/><ellipse cx="8" cy="8" rx="6" ry="2.45" transform="rotate(-30 8 8)" fill="none" stroke="currentColor" stroke-width="1.35"/>',
    css: '<rect x="1.75" y="1.75" width="12.5" height="12.5" rx="3.2" fill="currentColor" fill-opacity=".13"/><path d="M6.6 4.5l-1 7M10.4 4.5l-1 7M4.4 6.6h7.2M4.1 9.5h7.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
    html: '<path d="M5.4 5.2L2.5 8l2.9 2.8M10.6 5.2L13.5 8l-2.9 2.8M8.9 4.3l-1.8 7.4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
    py: '<rect x="1.75" y="1.75" width="12.5" height="12.5" rx="3.2" fill="currentColor" fill-opacity=".13"/><path d="M5.2 7.5V5.6c0-.9.7-1.5 1.8-1.5h2c1 0 1.7.6 1.7 1.5v1.3c0 .8-.6 1.3-1.5 1.3H6.8c-.9 0-1.5.5-1.5 1.3v1c0 .9.7 1.5 1.8 1.5h2c1 0 1.7-.6 1.7-1.5V9.1" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/><circle cx="6.7" cy="5.5" r=".65" fill="currentColor"/><circle cx="9.3" cy="10.5" r=".65" fill="currentColor"/>',
    sh: '<rect x="1.75" y="2.25" width="12.5" height="11.5" rx="2.8" fill="currentColor" fill-opacity=".13" stroke="currentColor" stroke-width="1.35"/><path d="M4.8 6.1L7 8l-2.2 1.9M8.3 10h2.9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
    cfg: '<path d="M6 3.5c-1.2 0-1.8.6-1.8 1.7v1.4c0 .8-.5 1.4-1.3 1.4.8 0 1.3.6 1.3 1.4v1.4c0 1.1.6 1.7 1.8 1.7M10 3.5c1.2 0 1.8.6 1.8 1.7v1.4c0 .8.5 1.4 1.3 1.4-.8 0-1.3.6-1.3 1.4v1.4c0 1.1-.6 1.7-1.8 1.7" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
    doc: '<rect x="2.5" y="1.75" width="11" height="12.5" rx="2.3" fill="currentColor" fill-opacity=".11" stroke="currentColor" stroke-width="1.35"/><path d="M5.3 5.5h5.4M5.3 8.1h5.4M5.3 10.7h3.4" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/>',
    img: '<rect x="1.75" y="2.25" width="12.5" height="11.5" rx="2.7" fill="currentColor" fill-opacity=".14" stroke="currentColor" stroke-width="1.35"/><circle cx="5.6" cy="5.8" r="1.2" fill="currentColor"/><path d="M2.6 12.2l3.4-3.3a1 1 0 011.4 0l1.5 1.5 1.8-1.9a1 1 0 011.4 0l1.4 1.6" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>',
    sys: '<path d="M8 1.9l5.1 2.95v6.3L8 14.1l-5.1-2.95v-6.3z" fill="currentColor" fill-opacity=".13" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/><circle cx="8" cy="8" r="1.7" fill="none" stroke="currentColor" stroke-width="1.35"/>',
    file: '<path d="M9.5 2H4.6A1.6 1.6 0 003 3.6v8.8A1.6 1.6 0 004.6 14h6.8a1.6 1.6 0 001.6-1.6V5.5z" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/><path d="M9.5 2v3.5H13" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/>'
  };

  MH.fileMeta = function (pathOrName) {
    const raw = String(pathOrName || '').replace(/\\/g, '/').replace(/[?#].*$/, '').replace(/:\d+(?::\d+)?$/, '');
    const base = (raw.split('/').pop() || '').trim();
    const lowerBase = base.toLowerCase();
    const m = /\.([a-z0-9_+-]{1,12})$/i.exec(base);
    const ext = m ? m[1].toLowerCase() : '';
    let kind = ext && FILE_KIND_EXT[ext] ? FILE_KIND_EXT[ext] : '';
    if (!kind) {
      if (/^(?:dockerfile|makefile|cmakelists\.txt|procfile|gemfile|rakefile|vagrantfile|\.(?:gitignore|gitattributes|editorconfig|npmrc|prettierrc|eslintrc))$/i.test(lowerBase)) kind = 'cfg';
      else if (/^(?:readme|license|changelog|notice|authors|codeowners)$/i.test(lowerBase)) kind = 'doc';
      else kind = 'file';
    }
    return {
      kind,
      ext: ext ? ext.toUpperCase() : '',
      label: FILE_KIND_LABEL[kind] || '文件',
      isImage: kind === 'img'
    };
  };

  MH.fileBadge = function (pathOrName, extraCls) {
    const meta = MH.fileMeta(pathOrName);
    const body = FILE_GLYPH[meta.kind] || FILE_GLYPH.file;
    return '<span class="ft-badge' + (extraCls ? ' ' + extraCls : '') + '" data-ft="' + meta.kind + '" aria-hidden="true"><svg class="ft-svg" viewBox="0 0 16 16" focusable="false">' + body + '</svg></span>';
  };

  MH.splitPathHtml = function (pathStr, line) {
    const s = String(pathStr || '').replace(/\\/g, '/');
    const i = s.lastIndexOf('/');
    const dir = i >= 0 ? s.slice(0, i + 1) : '';
    const name = i >= 0 ? s.slice(i + 1) : s;
    const esc = MH.esc || (x => String(x));
    return (dir ? '<span class="fp-dir">' + esc(dir) + '</span>' : '') +
      '<span class="fp-name">' + esc(name) + '</span>' +
      (line ? '<span class="fp-line">:' + esc(line) + '</span>' : '');
  };

  /** 共享渐变定义（Gemini 识别色） */
  document.addEventListener('DOMContentLoaded', function () {
    if (document.getElementById('mh-svg-defs')) return;
    const defs = document.createElement('div');
    defs.id = 'mh-svg-defs';
    defs.setAttribute('aria-hidden', 'true');
    defs.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
    defs.innerHTML = '<svg width="0" height="0"><defs><linearGradient id="mh-gemini-grad" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="#4f8df5"/><stop offset=".55" stop-color="#8c6ee0"/><stop offset="1" stop-color="#d9708a"/></linearGradient></defs></svg>';
    document.body.prepend(defs);
  });
})();
