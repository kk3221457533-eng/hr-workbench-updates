/* 辅导院校匹配助手 —— 内容脚本 v0.3.0
 *
 * 作用：扫描页面文本，识别其中的院校名称，命中名单的加高亮标记并汇总到右下角面板。
 * 设计原则：只做「标记」，不做「拦截」。名单外的院校不标任何东西，避免给顾问错误暗示；
 * 拿不准的（校区不明、可能是独立学院等）标为「待确认」，不沉默漏判，也不冒充命中。
 * 面板汇总每次都按当前页面上实际存在的标记重新计算，切换候选人不会残留上一个人的结果。
 */
(function () {
  'use strict';

  const DB = window.SCHOOL_DB;
  if (!DB || !Array.isArray(DB.schools)) {
    console.warn('[院校匹配] 名单数据未加载，脚本退出');
    return;
  }

  const MIN_CN = 4;   // 中文校名最短 4 字（白名单简称除外）
  const MIN_LATIN = 3; // 英文缩写最短 3 字母（MIT/LSE/NYU…）
  const HIT_CLASS = 'wb-hit';
  const SHORT_OK = new Set(['哈工大']); // 无歧义的 3 字简称

  /* 名单数据修正：旧名/更名/错误别名。名单文件是自动生成的，这里集中打补丁，
     下次重新生成名单时应把这些修正同步回源表。 */
  const ALIAS_FIXES = [
    { school: '第二军医大学', add: ['海军军医大学'] },
    { school: '空军军医大学', add: ['第四军医大学'] },
    { school: '解放军信息工程大学', add: ['战略支援部队信息工程大学', '中国人民解放军战略支援部队信息工程大学'] },
    // 西北大学（西安）的英文名是 Northwest University；Northwestern University 是美国西北大学，不在名单内
    { school: '西北大学', remove: ['Northwestern University'], add: ['Northwest University'] },
    { school: '哈尔滨工业大学', add: ['哈工大'] },
  ];
  for (const fix of ALIAS_FIXES) {
    const s = DB.schools.find((x) => x.n === fix.school);
    if (!s) continue;
    s.a = (s.a || []).filter((a) => !(fix.remove || []).includes(a));
    for (const a of fix.add || []) if (!s.a.includes(a)) s.a.push(a);
  }

  /* 站点识别 —— 同一套逻辑同时跑在 BOSS 直聘与智联招聘上 */
  const SITE_NAME = (() => {
    const h = location.hostname || '';
    if (/(zhipin|bosszhipin)\.com$/i.test(h)) return 'BOSS直聘';
    if (/zhaopin\.(com(\.cn)?|cn)$/i.test(h)) return '智联招聘';
    if (location.protocol === 'file:') return '本地演示';
    return h || '未知站点';
  })();

  const ALLOWED_HOST = /(^|\.)(zhipin\.com|bosszhipin\.com|bosszhipin\.cn|zhipin\.net|kanzhun\.com|zhaopin\.com|zhaopin\.com\.cn|zhaopin\.cn)$/i;
  function isAllowedOrigin(origin) {
    if (location.protocol === 'file:') return origin === 'null' || origin === location.origin;
    try {
      return ALLOWED_HOST.test(new URL(origin).hostname);
    } catch (e) {
      return false;
    }
  }

  /* 同一页面往往有多个 frame（BOSS / 智联的简历常放在 iframe 里）。
     约定：只有顶层页面创建面板；子 frame 只负责标记，并把命中快照上报给顶层汇总，
     这样整页只会出现一个窗。 */
  const IS_TOP = (() => {
    try { return window.top === window.self; } catch (e) { return false; }
  })();

  const frameItems = new Map(); // 仅顶层使用：source Window -> { origin, items }

  /* ================= 索引构建 ================= */

  const isLatinChar = (ch) => /[A-Za-z0-9]/.test(ch || '');
  const hasHan = (s) => /[\u4e00-\u9fa5]/.test(s);
  const exactNames = new Set(DB.schools.map((s) => s.n));

  function accept(v) {
    if (!v) return false;
    if (SHORT_OK.has(v)) return true;
    return hasHan(v) ? v.length >= MIN_CN : v.length >= MIN_LATIN;
  }

  const stripParen = (k) => k.replace(/[（(][^）)]*[）)]/g, '').trim();

  // 去括号基名 -> 对应院校集合，用于判断基名是否唯一、是否歧义
  const baseSchools = new Map();
  for (const s of DB.schools) {
    for (const k of new Set([s.n, ...(s.a || [])])) {
      const b = stripParen(k);
      if (b !== k && accept(b)) {
        if (!baseSchools.has(b)) baseSchools.set(b, new Map());
        baseSchools.get(b).set(s.n, s);
      }
    }
  }

  function variantsOf(name) {
    const out = new Set();
    const push = (v) => { v = (v || '').trim(); if (accept(v)) out.add(v); };
    push(name);
    push(name.replace(/（/g, '(').replace(/）/g, ')'));
    push(name.replace(/\(/g, '（').replace(/\)/g, '）'));
    push(name.replace(/\u3000/g, ' '));
    // 括号内是别名的情况：韦仕敦大学(西安大略大学)、乔治亚理工学院(Georgia Tech）
    const inner = name.match(/[（(]([^）)]+)[）)]/);
    if (inner) push(inner[1]);
    // 去括号基名：仅当基名唯一对应一所院校、且基名本身不是另一所院校的正式名时才启用。
    // 例：香港中文大学 是正式名，香港中文大学（深圳）的基名不能再抢这个键。
    const base = stripParen(name);
    if (base !== name && !exactNames.has(base)) {
      const owners = baseSchools.get(base);
      if (owners && owners.size === 1) push(base);
    }
    return [...out];
  }

  const byFirst = new Map();
  let keyCount = 0;
  function addKey(key, entry) {
    const first = key[0].toLowerCase();
    if (!byFirst.has(first)) byFirst.set(first, []);
    byFirst.get(first).push(Object.assign({ k: key }, entry));
    keyCount++;
  }
  for (const s of DB.schools) {
    for (const k of new Set([s.n, ...(s.a || [])])) {
      for (const v of variantsOf(k)) addKey(v, { school: s });
    }
  }
  // 基名对应多所院校（如中国地质大学分北京/武汉）：标为待确认，而不是不标
  for (const [base, owners] of baseSchools) {
    if (owners.size < 2 || exactNames.has(base)) continue;
    const list = [...owners.values()];
    addKey(base, {
      school: {
        n: base,
        g: list.some((s) => s.g) ? 1 : 0,
        c: list.some((s) => s.c) ? 1 : 0,
      },
      pending: '校区不明，可能是：' + list.map((s) => s.n).join(' / '),
    });
  }
  for (const arr of byFirst.values()) arr.sort((a, b) => b.k.length - a.k.length);

  /* ================= 扫描 ================= */

  // 常见的二级学院名称：出现这些后缀时仍按母体院校正常标记
  const FACULTY_OK = [
    '医学院', '管理学院', '商学院', '法学院', '经济学院', '外国语学院', '计算机学院',
    '信息学院', '理学院', '工学院', '文学院', '新闻学院', '艺术学院', '体育学院',
    '教育学院', '公共卫生学院', '药学院', '护理学院', '口腔医学院', '基础医学院',
    '临床医学院', '研究生院', '继续教育学院', '国际学院', '软件学院', '建筑学院',
    '土木工程学院', '机械工程学院', '电气工程学院', '材料科学与工程学院',
  ];

  function pendingReasonForTail(text, end) {
    const tail = text.slice(end, end + 12);
    if (/^(出版社|附属医院|附属中学|附属小学|附属学校|校友会|基金会)/.test(tail)) {
      return '可能是出版/附属机构等非学历提及';
    }
    const m = tail.match(/^[\u4e00-\u9fa5]{1,8}学院/);
    if (m && !FACULTY_OK.some((f) => m[0].endsWith(f))) {
      return '可能是独立学院或二级学院，请确认学历院校';
    }
    return null;
  }

  function scanText(rawText) {
    // 个别页面会在文字间插入零宽字符防抓取，先剔除再匹配，命中位置映射回原文
    let text = rawText;
    let indexMap = null;
    if (/[\u200b-\u200d\ufeff]/.test(rawText)) {
      text = '';
      indexMap = [];
      for (let j = 0; j < rawText.length; j++) {
        if (/[\u200b-\u200d\ufeff]/.test(rawText[j])) continue;
        indexMap.push(j);
        text += rawText[j];
      }
    }
    const hits = [];
    let i = 0;
    while (i < text.length) {
      const cands = byFirst.get(text[i].toLowerCase());
      if (!cands) { i++; continue; }
      let matched = null;
      for (const c of cands) {
        const k = c.k;
        if (i + k.length > text.length) continue;
        const slice = text.slice(i, i + k.length);
        // 英文名不区分大小写；中文按原样
        if (slice !== k && slice.toLowerCase() !== k.toLowerCase()) continue;
        // 拉丁字母开头/结尾的 key 需要词边界，防止 "MIT" 命中 "ADMITTED"
        if (isLatinChar(k[0]) || isLatinChar(k[k.length - 1])) {
          const before = i > 0 ? text[i - 1] : '';
          const after = i + k.length < text.length ? text[i + k.length] : '';
          if (isLatinChar(before) || isLatinChar(after)) continue;
        }
        matched = c;
        break;
      }
      if (matched) {
        const end = i + matched.k.length;
        hits.push({
          start: indexMap ? indexMap[i] : i,
          end: indexMap ? indexMap[end - 1] + 1 : end,
          school: matched.school,
          pending: matched.pending || pendingReasonForTail(text, end),
        });
        i = end;
      } else {
        i++;
      }
    }
    return hits;
  }

  /* ================= 高亮 ================= */

  function levelTag(s) {
    if (s.g && s.c) return '可做高中 / 可做初中';
    if (s.g) return '仅可做高中（不可做初中）';
    return '仅可做初中';
  }

  function appendBadges(span, h) {
    const mk = (cls, t) => { const b = document.createElement('b'); b.className = 'wb-badge ' + cls; b.textContent = t; span.appendChild(b); };
    if (h.pending) mk('wb-badge-pending', '待');
    else { if (h.school.g) mk('wb-badge-gh', '高'); if (h.school.c) mk('wb-badge-cz', '初'); }
  }

  function markNode(node) {
    const text = node.nodeValue;
    if (!text || text.length < 3) return 0;
    let hits;
    try {
      hits = scanText(text);
    } catch (e) {
      return 0;
    }
    if (!hits.length) return 0;

    const frag = document.createDocumentFragment();
    let pos = 0;
    for (const h of hits) {
      if (h.start > pos) frag.appendChild(document.createTextNode(text.slice(pos, h.start)));
      const span = document.createElement('span');
      span.className = HIT_CLASS +
        (h.pending ? ' wb-pending' : (h.school.g ? ' wb-gh' : '') + (h.school.c ? ' wb-cz' : ''));
      span.textContent = text.slice(h.start, h.end);
      span.title = h.pending
        ? `${h.school.n}　—　待确认：${h.pending}（参考：${levelTag(h.school)}）`
        : `${h.school.n}　—　${levelTag(h.school)}　（名单内）`;
      span.setAttribute('data-wb-school', h.school.n);
      span.setAttribute('data-wb-g', h.school.g ? '1' : '0');
      span.setAttribute('data-wb-c', h.school.c ? '1' : '0');
      if (h.pending) span.setAttribute('data-wb-pending', h.pending);
      appendBadges(span, h);
      frag.appendChild(span);
      pos = h.end;
    }
    if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));

    try {
      node.parentNode.replaceChild(frag, node);
    } catch (e) {
      return 0;
    }
    return hits.length;
  }

  // 院校名被拆到多个内联标签里时（如每个字一个 span），单文本节点扫不到。
  // 按共同父级分组拼接文本再匹配，命中后逐段包裹。
  function markSplitText(scope) {
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, null);
    const groups = new Map();
    let node;
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue;
      if (isSkippable(node)) continue;
      const p = node.parentElement;
      if (!p) continue;
      const key = (p.parentElement && /^(SPAN|B|I|EM|STRONG|A|FONT|SMALL)$/.test(p.tagName))
        ? p.parentElement : p;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(node);
    }
    let total = 0;
    for (const [key, nodes] of groups) {
      if (nodes.length < 2) continue;
      if (key.querySelector && key.querySelector('.' + HIT_CLASS)) continue;
      let text = '';
      const spans = [];
      for (const n of nodes) {
        spans.push({ node: n, start: text.length, end: text.length + n.nodeValue.length });
        text += n.nodeValue;
      }
      if (text.length < 3 || text.length > 400) continue;
      const hits = scanText(text);
      if (!hits.length) continue;
      // 从后往前包裹，避免 splitText 影响前面的偏移
      for (let hi = hits.length - 1; hi >= 0; hi--) {
        const h = hits[hi];
        const firstSi = spans.findIndex((sp) => Math.min(h.end, sp.end) > Math.max(h.start, sp.start));
        for (let si = spans.length - 1; si >= 0; si--) {
          const sp = spans[si];
          const s = Math.max(h.start, sp.start);
          const e = Math.min(h.end, sp.end);
          if (s >= e) continue;
          try {
            let target = sp.node;
            if (e - sp.start < target.nodeValue.length) target.splitText(e - sp.start);
            if (s - sp.start > 0) target = target.splitText(s - sp.start);
            const span = document.createElement('span');
            span.className = HIT_CLASS +
              (h.pending ? ' wb-pending' : (h.school.g ? ' wb-gh' : '') + (h.school.c ? ' wb-cz' : ''));
            span.title = h.pending
              ? `${h.school.n}　—　待确认：${h.pending}（参考：${levelTag(h.school)}）`
              : `${h.school.n}　—　${levelTag(h.school)}　（名单内）`;
            span.setAttribute('data-wb-school', h.school.n);
            span.setAttribute('data-wb-g', h.school.g ? '1' : '0');
            span.setAttribute('data-wb-c', h.school.c ? '1' : '0');
            if (h.pending) span.setAttribute('data-wb-pending', h.pending);
            if (si !== firstSi) span.setAttribute('data-wb-seg', '1'); // 分段标记只计一次
            target.parentNode.insertBefore(span, target);
            span.appendChild(target);
            if (e === h.end) appendBadges(span, h);
            total++;
          } catch (err) { /* 节点已失效，忽略 */ }
        }
      }
    }
    return total;
  }

  const SKIP_SELECTOR = 'script,style,noscript,textarea,input,select,option,button,code,pre,svg,math,#wb-panel,.' + HIT_CLASS;

  function isSkippable(node) {
    const p = node.parentElement;
    if (!p) return true;
    if (p.closest(SKIP_SELECTOR)) return true;
    if (p.isContentEditable || p.closest('[contenteditable]')) return true;
    return false;
  }

  /* BOSS 候选人详情抽屉可能渲染在 Shadow DOM 或内层 iframe 里。
     Shadow DOM 要单独穿透扫描、单独监听，标记样式也要注入进去，
     否则点进详情、左右切换候选人时院校不会被标记。 */
  const shadowRoots = new Set();
  const BADGE_CSS = '.wb-hit{cursor:help}' +
    '.wb-badge{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;margin-left:3px;border-radius:4px;color:#fff;font-size:10px;font-weight:600;line-height:1;vertical-align:middle;user-select:none;font-family:"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}' +
    '.wb-badge-gh{background:#e5484d}.wb-badge-cz{background:#2f6fed}.wb-badge-pending{background:#d97706}' +
    '.wb-hit.wb-flash{outline:2px solid #ff9800;outline-offset:1px}';
  const SHADOW_STYLE = BADGE_CSS;

  function registerShadowRoot(root) {
    if (shadowRoots.has(root)) return;
    shadowRoots.add(root);
    try {
      const style = document.createElement('style');
      style.textContent = SHADOW_STYLE;
      root.appendChild(style);
    } catch (e) { /* ignore */ }
    if (typeof observeRoot === 'function') observeRoot(root);
  }

  function allMarkElements() {
    const out = Array.from(document.querySelectorAll('.' + HIT_CLASS));
    for (const root of Array.from(shadowRoots)) {
      if (!root.host || !root.host.isConnected) { shadowRoots.delete(root); continue; }
      out.push(...root.querySelectorAll('.' + HIT_CLASS));
    }
    return out;
  }

  // 扫描指定根节点（默认整页，含 Shadow DOM）。只处理新增文本，已标记的不重复处理。
  function scanRoot(root) {
    if (!root || !document.body) return 0;
    const isShadow = typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot;
    const scope = (root.nodeType === 1 || isShadow) ? root : document.body;
    if (!isShadow && scope !== document.body &&
        !(scope.ownerDocument === document ? document.body.contains(scope) : scope.isConnected)) return 0;
    if (isShadow && (!scope.host || !scope.host.isConnected)) return 0;
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, null);
    const todo = [];
    let node;
    while ((node = walker.nextNode())) {
      if (!isSkippable(node)) todo.push(node);
    }
    let hitCount = 0;
    for (const n of todo) {
      if (n.parentNode) hitCount += markNode(n);
    }
    try { hitCount += markSplitText(scope); } catch (e) { /* ignore */ }
    // 穿透 Shadow DOM（详情抽屉等）
    const hosts = scope.querySelectorAll ? scope.querySelectorAll('*') : [];
    for (const el of hosts) {
      if (el.shadowRoot) {
        registerShadowRoot(el.shadowRoot);
        hitCount += scanRoot(el.shadowRoot);
      }
    }
    return hitCount;
  }

  // 按当前页面上实际存在的标记重新汇总。DOM 被移除/切换候选人后，旧结果自动消失。
  function collectCurrent() {
    const map = new Map();
    for (const el of allMarkElements()) {
      if (el.getAttribute('data-wb-seg') === '1') continue;
      const name = el.getAttribute('data-wb-school');
      if (!name) continue;
      const pending = el.getAttribute('data-wb-pending') || '';
      const key = name + '|' + pending;
      const cur = map.get(key);
      if (cur) { cur.count++; continue; }
      map.set(key, {
        name,
        g: el.getAttribute('data-wb-g') === '1',
        c: el.getAttribute('data-wb-c') === '1',
        pending,
        count: 1,
      });
    }
    return [...map.values()];
  }

  /* ================= 右下角面板 ================= */

  let panel, listEl, headEl, titleEl, subEl, currentEl, miniEl;

  /* ---- 面板位置：支持拖动 + 按站点分别记忆 ---- */

  const POS_KEY = 'panelPos:' + (SITE_NAME || location.hostname || 'local');

  function readPos() {
    return new Promise((resolve) => {
      try {
        const q = {};
        q[POS_KEY] = null;
        chrome.storage.local.get(q, (v) => resolve(v && v[POS_KEY]));
      } catch (e) {
        resolve(null);
      }
    });
  }

  function writePos(pos) {
    try {
      if (pos) {
        const o = {};
        o[POS_KEY] = pos;
        chrome.storage.local.set(o);
      } else {
        chrome.storage.local.remove(POS_KEY);
      }
    } catch (e) { /* 非扩展环境忽略 */ }
  }

  function clampPos(x, y) {
    const w = panel.offsetWidth || 264;
    const h = panel.offsetHeight || 40;
    const maxX = Math.max(4, window.innerWidth - w - 4);
    const maxY = Math.max(4, window.innerHeight - h - 4);
    return {
      x: Math.min(Math.max(4, x), maxX),
      y: Math.min(Math.max(4, y), maxY),
    };
  }

  function applyPos(pos) {
    if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return;
    const p = clampPos(pos.x, pos.y);
    panel.style.left = p.x + 'px';
    panel.style.top = p.y + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  function resetPos() {
    panel.style.left = '';
    panel.style.top = '';
    panel.style.right = '';
    panel.style.bottom = '';
    writePos(null);
  }

  function setupDrag() {
    let drag = null;
    let justDragged = false;

    headEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;                       // 只响应左键
      const r = panel.getBoundingClientRect();
      // 从「右下角吸附」切换为绝对定位，避免拖动时跳位
      panel.style.left = r.left + 'px';
      panel.style.top = r.top + 'px';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      drag = { sx: e.clientX, sy: e.clientY, dx: e.clientX - r.left, dy: e.clientY - r.top, moved: false };
      panel.classList.add('wb-dragging');
      e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
      if (!drag) return;
      if (Math.abs(e.clientX - drag.sx) + Math.abs(e.clientY - drag.sy) < 4) return; // 防手抖误拖
      drag.moved = true;
      const p = clampPos(e.clientX - drag.dx, e.clientY - drag.dy);
      panel.style.left = p.x + 'px';
      panel.style.top = p.y + 'px';
    });

    document.addEventListener('mouseup', () => {
      if (!drag) return;
      if (drag.moved) {
        justDragged = true;
        const r = panel.getBoundingClientRect();
        writePos({ x: Math.round(r.left), y: Math.round(r.top) });
      }
      drag = null;
      panel.classList.remove('wb-dragging');
    });

    headEl.addEventListener('click', () => {
      if (justDragged) { justDragged = false; return; }  // 拖动结束的这次 click 不当作折叠
      panel.classList.toggle('wb-collapsed');
      const collapsed = panel.classList.contains('wb-collapsed');
      if (miniEl) miniEl.style.display = collapsed ? 'inline-flex' : 'none';
      if (titleEl) titleEl.style.display = collapsed && miniEl && miniEl.textContent ? 'none' : '';
    });

    headEl.addEventListener('dblclick', resetPos);

    // 窗口尺寸变化后若面板被挤出视口，自动收回
    window.addEventListener('resize', () => {
      if (!panel || !panel.style.left) return;
      applyPos({ x: parseFloat(panel.style.left), y: parseFloat(panel.style.top) });
    });
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function ensurePanel() {
    if (panel) return;
    panel = el('div');
    panel.id = 'wb-panel';

    headEl = el('div');
    headEl.id = 'wb-panel-head';
    headEl.title = '按住拖动可移动位置 · 单击折叠 · 双击复位到右下角';
    headEl.appendChild(el('span', 'wb-grip'));
    headEl.appendChild(el('span', 'wb-dot'));
    titleEl = el('span', '', '院校匹配');
    titleEl.id = 'wb-panel-title';
    headEl.appendChild(titleEl);
    miniEl = el('span', '', '');
    miniEl.id = 'wb-panel-mini';
    miniEl.style.cssText = 'display:none;align-items:center;gap:2px;margin-left:6px;font-size:12px;font-weight:600;color:#1f2937;white-space:nowrap;overflow:hidden';
    headEl.appendChild(miniEl);
    const toggle = el('span', '', '—');
    toggle.id = 'wb-panel-toggle';
    headEl.appendChild(toggle);
    panel.appendChild(headEl);

    const body = el('div');
    body.id = 'wb-panel-body';
    currentEl = el('div', '', '');
    currentEl.id = 'wb-panel-current';
    currentEl.style.display = 'none';
    body.appendChild(currentEl);
    subEl = el('div');
    subEl.id = 'wb-panel-sub';
    body.appendChild(subEl);
    listEl = el('ul');
    listEl.id = 'wb-panel-list';
    body.appendChild(listEl);
    const foot = el('div');
    foot.id = 'wb-panel-foot';
    foot.appendChild(document.createTextNode('标记的是本页所有提及，不等于第一学历，请结合教育经历判断。'));
    foot.appendChild(document.createElement('br'));
    const footStrong = el('b', '', '未标记 ≠ 不符合');
    foot.appendChild(footStrong);
    foot.appendChild(document.createTextNode(`，名单外院校请人工确认。${SITE_NAME} · 名单 v${DB.version} · 可拖动`));
    body.appendChild(foot);
    const diag = el('div', '', '');
    diag.id = 'wb-panel-diag';
    diag.style.display='block';diag.style.fontSize='11px';diag.style.color='#666';diag.style.marginTop='6px';
    body.appendChild(diag);
    panel.appendChild(body);

    document.body.appendChild(panel);
    setupDrag();
    readPos().then((pos) => { if (pos) applyPos(pos); });
  }

  function scrollToHit(name, pending) {
    for (const node of allMarkElements()) {
      if (node.getAttribute('data-wb-school') !== name) continue;
      if ((node.getAttribute('data-wb-pending') || '') !== (pending || '')) continue;
      try {
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } catch (e) {
        try { node.scrollIntoView(); } catch (e2) { /* ignore */ }
      }
      node.classList.add('wb-flash');
      setTimeout(() => node.classList.remove('wb-flash'), 1400);
      return true;
    }
    return false;
  }

  function jumpTo(item) {
    if (scrollToHit(item.name, item.pending)) return;  // 命中在本 frame
    frameItems.forEach((rec, src) => {                 // 命中在子 frame，转发定位指令
      try {
        src.postMessage(
          { __wb: true, type: 'scroll', name: item.name, pending: item.pending || '' },
          rec.origin && rec.origin !== 'null' ? rec.origin : '*');
      } catch (e) { /* ignore */ }
    });
  }

  function pruneFrames() {
    frameItems.forEach((rec, src) => {
      let closed = false;
      try { closed = !!src.closed; } catch (e) { closed = true; }
      if (closed) frameItems.delete(src);
    });
  }

  function aggregate() {
    pruneFrames();
    const map = new Map();
    const push = (it) => {
      const key = it.name + '|' + (it.pending || '');
      const cur = map.get(key);
      if (cur) { cur.count += it.count; }
      else {
        map.set(key, {
          name: it.name, g: !!it.g, c: !!it.c,
          pending: it.pending || '', count: it.count,
        });
      }
    };
    collectCurrent().forEach(push);                              // 本 frame 当前标记
    frameItems.forEach((rec) => (rec.items || []).forEach(push)); // 子 frame 最新快照
    return [...map.values()].sort((a, b) =>
      (a.pending ? 1 : 0) - (b.pending ? 1 : 0) || b.count - a.count);
  }

  // 取“当前候选人”判定：本 frame 与所有子 frame 里时间最新的那条 currentNet
  function currentCandidate() {
    let cur = currentNet;
    for (const r of frameItems.values()) {
      if (r.diag && r.diag.currentNet &&
          (!cur || r.diag.currentNet.time > cur.time)) cur = r.diag.currentNet;
    }
    return cur || null;
  }

  // 顶部横幅：当前候选人院校 + 判定徽章
  function renderCurrent(cur) {
    currentEl.textContent = '';
    currentEl.appendChild(el('span', 'wb-cur-head', '当前候选人院校'));
    const hits = (cur.hits || []).slice(0, 12);
    if (!hits.length) {
      currentEl.appendChild(el('span', 'wb-cur-none',
        cur.pending ? '识别中…' : '暂未命中名单院校，继续滚动简历可更新'));
      return;
    }
    for (const h of hits) {
      currentEl.appendChild(el('span', 'wb-cur-name', h.n));
      if (h.pending) {
        currentEl.appendChild(el('b', 'wb-badge wb-badge-pending', '待'));
      } else if (h.g && h.c) {
        currentEl.appendChild(el('b', 'wb-badge wb-badge-gh', '高'));
        currentEl.appendChild(el('b', 'wb-badge wb-badge-cz', '初'));
      } else if (h.g) {
        currentEl.appendChild(el('b', 'wb-badge wb-badge-gh', '高'));
      } else if (h.c) {
        currentEl.appendChild(el('b', 'wb-badge wb-badge-cz', '初'));
      }
    }
  }

  function refreshPanel() {
    if (!IS_TOP) return;                               // 子 frame 不建面板
    ensurePanel();
    const diagEl = document.getElementById('wb-panel-diag');
    if (diagEl) {
      const hosts = [];
      for (const f of document.querySelectorAll('iframe')) {
        let host = '(无src)';
        try {
          const u = new URL(f.src || '', location.href);
          host = u.hostname || u.protocol;
        } catch (e) { host = '(解析失败)'; }
        const r = f.getBoundingClientRect();
        hosts.push(`${host} ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
      const frameLines = [...frameItems.values()].map((r) => {
        let host = r.origin;
        try { host = new URL(r.origin).hostname; } catch (e) { /* keep */ }
        const d = r.diag;
        if (!d) return `${host} (无诊断)`;
        let line = `${host} ${d.w}x${d.h} 标记${d.marks} Shadow${d.shadow} 文本${d.textLen} 大学x${d.daxue} 教育经历文本:${d.eduInTextContent ? '有' : '无'} 画布${d.canvas}条`;
        if (d.edu) line += `\n  ${String(d.edu).slice(0, 60)}`;
        if (d.shadowEdu) line += `\n  Shadow内: ${String(d.shadowEdu).slice(0, 60)}`;
        if (d.nested && d.nested.length) line += `\n  内嵌: ${d.nested.join(' | ')}`;
        if (d.currentNet) line += `\n  当前: ${(d.currentNet.hits || []).map((h) => h.n).join('/') || '无'}`;
        for (const n of (d.net || [])) {
          line += `\n  接口 ${n.path} ${n.len}字 院校:${n.hits.slice(0, 4).join('/') || '无'}`;
        }
        return line;
      });
      diagEl.textContent =
        `扩展 v${(typeof chrome!=='undefined'&&chrome.runtime&&chrome.runtime.getManifest)?chrome.runtime.getManifest().version:'?'} · 子页面 ${frameItems.size} · Shadow ${shadowRoots.size} · iframe ${hosts.length} · 本页画布${canvasRecords.length}条` +
        (hosts.length ? `\niframe: ${hosts.join(' | ')}` : '') +
        (frameLines.length ? `\n${frameLines.join('\n')}` : '');
      diagEl.style.whiteSpace = 'pre-wrap';
      diagEl.style.wordBreak = 'break-all';
    }
    if (currentEl) {
      const cur = currentCandidate();
      if (cur) {
        currentEl.style.display = '';
        renderCurrent(cur);
      } else {
        currentEl.style.display = 'none';
        currentEl.textContent = '';
      }
    }
    if (miniEl) {
      const cur2 = currentCandidate();
      miniEl.textContent = '';
      if (cur2 && cur2.pending && !(cur2.hits && cur2.hits.length)) {
        miniEl.appendChild(el('span', 'wb-mini-name', '识别中…'));
      } else if (cur2 && cur2.hits && cur2.hits.length) {
        const h = cur2.hits[0];
        miniEl.appendChild(el('span', 'wb-mini-name', h.n));
        if (h.pending) miniEl.appendChild(el('b', 'wb-badge wb-badge-pending', '待'));
        else { if (h.g) miniEl.appendChild(el('b', 'wb-badge wb-badge-gh', '高')); if (h.c) miniEl.appendChild(el('b', 'wb-badge wb-badge-cz', '初')); }
      }
    }
    const items = aggregate();
    const confirmed = items.filter((i) => !i.pending);
    const pending = items.filter((i) => i.pending);
    titleEl.textContent = items.length
      ? `命中 ${confirmed.length} 所` + (pending.length ? ` · 待确认 ${pending.length} 所` : '')
      : '院校匹配';
    subEl.textContent = items.length
      ? `本页共标记 ${items.reduce((s, i) => s + i.count, 0)} 处 · 点击定位`
      : '本页暂未发现名单内院校';

    listEl.textContent = '';
    for (const it of items) {
      const li = el('li');
      li.appendChild(el('span', 'wb-name', it.name));
      if (it.pending) {
        li.appendChild(el('b', 'wb-badge wb-badge-pending', '待'));
      } else if (it.g && it.c) {
        li.appendChild(el('b', 'wb-badge wb-badge-gh', '高'));
        li.appendChild(el('b', 'wb-badge wb-badge-cz', '初'));
      } else if (it.g) {
        li.appendChild(el('b', 'wb-badge wb-badge-gh', '高'));
      } else if (it.c) {
        li.appendChild(el('b', 'wb-badge wb-badge-cz', '初'));
      }
      if (it.count > 1) li.appendChild(el('span', 'wb-cnt', '×' + it.count));
      li.title = it.pending ? '待确认：' + it.pending + '（点击定位）' : '点击定位到页面上的标记';
      li.addEventListener('click', () => jumpTo(it));
      listEl.appendChild(li);
    }
    panel.classList.toggle('wb-empty', items.length === 0);
  }

  /* 接口数据兜底：抽屉文字在 DOM 里读不到时，从页面自身接口响应里匹配院校 */
  const netLog = [];
  let currentNet = null; // {hits:[{n,g,c,pending}], path, time}

  function onNetMessage(e) {
    const d = e.data;
    if (!d || d.__wbNet !== 1 || (e.source !== window && e.origin !== location.origin)) return;
    if (typeof d.text !== 'string' || d.text.length < 20) return;
    let path = String(d.url || '');
    try { path = new URL(path, location.href).pathname; } catch (err) { /* keep raw */ }
    const seen = new Map();
    for (const h of scanText(d.text)) {
      if (!seen.has(h.school.n)) {
        seen.set(h.school.n, { n: h.school.n, g: h.school.g, c: h.school.c, pending: h.pending || '' });
      }
    }
    const hits = [...seen.values()];
    netLog.push({ path, len: d.text.length, hits: hits.map((h) => h.n) });
    if (netLog.length > 6) netLog.shift();
    // 单个候选人的详情接口院校数少；列表接口一串院校不算当前候选人
    if (hits.length >= 1 && hits.length <= 6 &&
        (/resume|geek|detail|candidate|牛人/i.test(path) || hits.length <= 3)) {
      currentNet = { hits, path, time: Date.now() };
    }
    if (IS_TOP) refreshPanel(); else reportToTop();
  }
  window.addEventListener('message', onNetMessage);

  /* ============ canvas 渲染兜底 ============
     BOSS 详情抽屉把简历用 WASM 解密后直接画到 <canvas>，DOM 里读不到文字。
     主世界钩子（shadow-hook.js）把每次 fillText/strokeText 的文字+坐标转过来，
     这里按「绝对纵坐标」聚类成行、行内按 x 排序，还原出可读文本后本地匹配院校。 */
  let canvasRecords = [];
  let canvasSeen = new Set();
  let canvasProcTimer = null;
  let lastCanvasAt = 0;
  let switchGen = 0;
  let genHasHits = false;

  function rebuildCanvasText(records) {
    // 加粗会同一位置画两遍 → 先按 (文本, x, 绝对y) 去重
    const seen = new Set();
    const items = [];
    for (const r of records) {
      if (!r || typeof r.t !== 'string' || !r.t) continue;
      const absY = Math.round((r.y || 0) + (r.ty || 0));
      const key = r.t + '|' + Math.round(r.x || 0) + '|' + absY;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ t: r.t, x: r.x || 0, absY });
    }
    if (!items.length) return '';
    // 按绝对 y 聚类成行（容差 8px），行内按 x 排序拼接
    items.sort((a, b) => a.absY - b.absY);
    const lines = [];
    let cur = [];
    let curY = null;
    for (const it of items) {
      if (curY === null || Math.abs(it.absY - curY) <= 8) {
        cur.push(it);
        if (curY === null) curY = it.absY;
      } else {
        lines.push(cur);
        cur = [it];
        curY = it.absY;
      }
    }
    if (cur.length) lines.push(cur);
    const out = [];
    for (const line of lines) {
      line.sort((a, b) => a.x - b.x);
      out.push(line.map((l) => l.t).join(''));
    }
    return out.join('\n');
  }

  function processCanvasRecords() {
    canvasProcTimer = null;
    if (!canvasRecords.length) return;
    const fullText = rebuildCanvasText(canvasRecords);
    let text = fullText.split('\n').filter(l=>/大学|学院|学校|University|College|教育经历/.test(l)).join('\n');
    const seen = new Map();
    if (text) {
      for (const h of scanText(text)) {
        if (!seen.has(h.school.n)) {
          seen.set(h.school.n, { n: h.school.n, g: h.school.g, c: h.school.c, pending: h.pending || '' });
        }
      }
    }
    if (!seen.size && fullText) {
      // 校名被拆行时关键词行匹配不到：全文兜底扫一遍
      for (const h of scanText(fullText.replace(/\n/g, ''))) {
        if (!seen.has(h.school.n)) {
          seen.set(h.school.n, { n: h.school.n, g: h.school.g, c: h.school.c, pending: h.pending || '' });
        }
      }
    }
    const hits = [...seen.values()];
    if (hits.length) {
      genHasHits = true;
      currentNet = { hits, source: 'canvas', time: Date.now() };
    } else if (!genHasHits) {
      // 本位还没命中过：显示识别中，不空白；已命中过绝不被空切片冲掉
      currentNet = { hits: [], pending: true, source: 'canvas', time: Date.now() };
    } else {
      return;
    }
    if (IS_TOP) refreshPanel(); else reportToTop();
  }

  function onCanvasMessage(e) {
    const d = e.data;
    if (!d || d.__wbCanvas !== 1) return;
    if (e.source !== window && e.origin !== location.origin) return;
    if (!Array.isArray(d.records)) return;
    const now = Date.now();
    lastCanvasAt = now;
    let hasKeyword = false;
    for (const r of d.records) {
      if (!r || typeof r.t !== 'string' || !r.t) continue;
      canvasRecords.push(r);
      if (/大学|学院|学校|University|College/.test(r.t)) hasKeyword = true;
    }
    if (canvasRecords.length > 30000) canvasRecords.splice(0, 12000);
    if (hasKeyword) {
      // 院校行刚画出来：立刻匹配，不等防抖
      if (canvasProcTimer) { clearTimeout(canvasProcTimer); canvasProcTimer = null; }
      processCanvasRecords();
    } else if (!canvasProcTimer) {
      canvasProcTimer = setTimeout(processCanvasRecords, 16);
    }
  }
  window.addEventListener('message', onCanvasMessage);

  /* DOM 兜底：抽屉文字若在 DOM/Shadow 里（或 canvas 钩子未装上），
     从「教育经历」段落直接匹配当前院校。只取最后一段，避免列表页串人。 */
  let lastDomSig = '';
  function detectDomCurrent() {
    try {
      const texts = [];
      if (document.body) texts.push(document.body.innerText || '');
      for (const root of shadowRoots) { try { texts.push(root.textContent || ''); } catch (e) {} }
      let best = null;
      for (const t of texts) {
        const idx = t.lastIndexOf('教育经历');
        if (idx < 0) continue;
        const seg = t.slice(idx, idx + 600);
        const seen = new Map();
        for (const h of scanText(seg)) {
          if (!seen.has(h.school.n)) seen.set(h.school.n, { n: h.school.n, g: h.school.g, c: h.school.c, pending: h.pending || '' });
        }
        if (seen.size) best = [...seen.values()];
      }
      if (!best || !best.length) return;
      const sig = best.map((h) => h.n).join('|');
      if (sig === lastDomSig && genHasHits) return;
      lastDomSig = sig;
      genHasHits = true;
      currentNet = { hits: best, source: 'dom', time: Date.now() };
      if (IS_TOP) refreshPanel(); else reportToTop();
    } catch (e) { /* ignore */ }
  }
  setInterval(detectDomCurrent, 500);

  function resetCurrent() {
    canvasRecords = [];
    canvasSeen = new Set();
    genHasHits = false;
    lastCanvasAt = 0;
    switchGen++;
    lastDomSig = '';
    // 切换立刻显示识别中：不留上一位（不串人），也不空白；
    // 没有新结果就一直识别中，绝不定时变空白/自己丢失。
    currentNet = { hits: [], pending: true, source: 'switch', time: Date.now() };
    if (IS_TOP) refreshPanel(); else reportToTop();
    setTimeout(detectDomCurrent, 350);
    setTimeout(detectDomCurrent, 900);
  }
  // 点左右切换按钮时立即清旧结果，等新候选人绘制后重新匹配
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    const btn = t.closest('button,a,[role="button"],[class*="next"],[class*="prev"],[class*="arrow"],[class*="switch"]');
    if (!btn) return;
    const label = (btn.getAttribute && (btn.getAttribute('aria-label') || btn.getAttribute('title') || '')) + ' ' + (btn.className || '');
    if (/next|prev|arrow|switch|下一个|上一个/i.test(label)) resetCurrent();
  }, true);
  setInterval(() => {
    if (!genHasHits && canvasRecords.length) processCanvasRecords();
  }, 400);
  let lastUrl = location.href;
  setInterval(() => { if (location.href !== lastUrl) { lastUrl = location.href; resetCurrent(); } }, 500);

  function reportToTop() {
    if (IS_TOP) return;
    let target = '*';
    try {
      if (document.referrer) {
        const o = new URL(document.referrer).origin;
        if (isAllowedOrigin(o)) target = o;
      }
    } catch (e) { /* ignore */ }
    try {
      const items = collectCurrent();
      const text = document.body ? (document.body.innerText || '') : '';
      const eduIdx = text.indexOf('教育经历');
      const allText = document.body ? (document.body.textContent || '') : '';
      let shadowEdu = '';
      for (const root of shadowRoots) {
        const t = root.textContent || '';
        const i = t.indexOf('教育经历');
        if (i >= 0) { shadowEdu = t.slice(i, i + 60).replace(/\s+/g, ' '); break; }
      }
      const nested = [...document.querySelectorAll('iframe')].map((f) => {
        let host = '(无src)';
        try { host = new URL(f.src || '', location.href).hostname || '(空)'; } catch (e) { /* keep */ }
        const r = f.getBoundingClientRect();
        return `${host} ${Math.round(r.width)}x${Math.round(r.height)}`;
      });
      const diag = {
        w: window.innerWidth, h: window.innerHeight,
        marks: items.reduce((s, i) => s + i.count, 0),
        shadow: shadowRoots.size,
        textLen: text.length,
        canvas: canvasRecords.length,
        daxue: (text.match(/大学/g) || []).length,
        edu: eduIdx >= 0 ? text.slice(eduIdx, eduIdx + 60).replace(/\s+/g, ' ') : '',
        eduInTextContent: allText.includes('教育经历'),
        shadowEdu,
        nested,
        net: netLog.slice(-3),
        currentNet,
      };
      window.top.postMessage(
        { __wb: true, type: 'hits', items, diag }, target);
    } catch (e) { /* 跨域等异常忽略 */ }
  }

  /* ================= 跨 frame 通信 =================
     只接受 BOSS / 智联域名发来的消息，消息内容逐项校验，面板用纯文本插入，
     页面其他脚本伪造不了命中，也注入不了 HTML。 */

  let msgListener = null;

  // 向本 frame 的直接子 frame 广播（只发给两个站点的 iframe，并指定目标 origin）
  function broadcast(type, name, pending) {
    const msg = { __wb: true, type };
    if (name) { msg.name = name; msg.pending = pending || ''; }
    for (const frame of document.querySelectorAll('iframe')) {
      try {
        if (!frame.contentWindow) continue;
        let origin = location.origin;
        if (frame.src) {
          const u = new URL(frame.src, location.href);
          if (location.protocol !== 'file:' && !ALLOWED_HOST.test(u.hostname)) continue;
          origin = u.origin;
        }
        frame.contentWindow.postMessage(msg, origin === 'null' ? '*' : origin);
      } catch (e) { /* 跨域/已销毁，忽略 */ }
    }
  }

  function sanitizeItems(items) {
    if (!Array.isArray(items)) return [];
    const out = [];
    for (const it of items.slice(0, 200)) {
      if (!it || typeof it.name !== 'string' || !it.name || it.name.length > 60) continue;
      out.push({
        name: it.name,
        g: !!it.g,
        c: !!it.c,
        pending: typeof it.pending === 'string' ? it.pending.slice(0, 120) : '',
        count: Math.min(999, Math.max(1, parseInt(it.count, 10) || 1)),
      });
    }
    return out;
  }

  function onMessage(e) {
    const d = e.data;
    if (!d || d.__wb !== true) return;
    if (!isAllowedOrigin(e.origin)) return;

    if (d.type === 'hits') {                 // 子 frame 上报命中快照（整份覆盖，不会重复计数）
      if (!IS_TOP || !e.source) return;
      frameItems.set(e.source, {
        origin: e.origin, items: sanitizeItems(d.items),
        diag: (d.diag && typeof d.diag === 'object') ? d.diag : null,
      });
      refreshPanel();
      return;
    }
    if (d.type === 'rescan') {               // 顶层要求重扫：先真扫一遍再上报，转发给更内层
      scanRoot(document.body);
      reportToTop();
      broadcast('rescan');
      return;
    }
    if (d.type === 'scroll') {               // 顶层下发定位指令
      if (typeof d.name !== 'string') return;
      if (scrollToHit(d.name, d.pending || '')) return;
      broadcast('scroll', d.name, d.pending || '');
    }
  }

  /* 关掉插件时把已插入的标记还原，避免页面上残留高亮 */
  function clearMarks() {
    for (const node of allMarkElements()) {
      const p = node.parentNode;
      if (!p) continue;
      try {
        p.replaceChild(document.createTextNode(node.textContent), node);
        p.normalize();
      } catch (e) { /* 页面自行重绘导致节点已失效，忽略 */ }
    }
  }

  /* ================= 启动与增量扫描 ================= */

  let running = false;
  let timer = null;
  let observer = null;
  let periodicTimer = null;
  let clickTimers = [];
  let clickListener = null;
  let lastSignature = '';
  const pendingRoots = new Set();
  const observedRoots = new WeakSet();
  let needFullScan = false;

  function run() {
    if (needFullScan || pendingRoots.size === 0) {
      scanRoot(document.body);
    } else {
      for (const root of pendingRoots) scanRoot(root);
    }
    pendingRoots.clear();
    needFullScan = false;
    if (IS_TOP) {
      refreshPanel();
    } else {
      reportToTop();         // 子 frame 把当前快照上报给顶层汇总
    }
  }

  function scheduleRun(delay) {
    if (!running) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, delay || 300);
  }

  // 判断一条变动是不是我们自己加标记造成的，避免「标记 → 触发重扫 → 再标记」空转
  function isOwnMarkMutation(r) {
    if (r.type !== 'childList') return false;
    const added = Array.from(r.addedNodes);
    const removed = Array.from(r.removedNodes);
    if (!added.some((n) => n.nodeType === 1 && n.classList && n.classList.contains(HIT_CLASS))) {
      return false;
    }
    const ownNode = (n) =>
      n.nodeType === 3 ||
      (n.nodeType === 1 && n.classList && n.classList.contains(HIT_CLASS));
    return added.every(ownNode) && removed.every((n) => n.nodeType === 3);
  }

  function insidePanelOrHit(node) {
    const nodeEl = node && node.nodeType === 1 ? node : (node && node.parentElement);
    return !!(nodeEl && nodeEl.closest && nodeEl.closest('#wb-panel,.' + HIT_CLASS));
  }

  // 同源 iframe 若内容脚本被拦截，顶层直接扫它的文档并注入标记样式
  function scanSameOriginFrames() {
    if (!IS_TOP) return;
    for (const f of document.querySelectorAll('iframe')) {
      try {
        const doc = f.contentDocument;
        if (!doc || !doc.body || doc === document) continue;
        if (!doc.getElementById('wb-frame-style')) {
          const style = doc.createElement('style');
          style.id = 'wb-frame-style';
          style.textContent = SHADOW_STYLE;
          (doc.head || doc.body).appendChild(style);
        }
        scanRoot(doc.body);
      } catch (e) { /* 跨源 iframe 无法直接访问，靠其内容脚本上报 */ }
    }
  }

  function fullRescan() {
    if (!running) return;
    needFullScan = true;
    run();
    scanSameOriginFrames();
    if (IS_TOP) broadcast('rescan'); // 让内层 iframe 也真扫一遍（详情抽屉常在里面）
  }

  function observeRoot(root) {
    if (!observer || !root || observedRoots.has(root)) return;
    observedRoots.add(root);
    try {
      observer.observe(root, { childList: true, subtree: true, characterData: true });
    } catch (e) { /* ignore */ }
  }

  function start() {
    if (running) return;
    running = true;
    if (!msgListener) {
      msgListener = onMessage;
      window.addEventListener('message', msgListener);
    }
    observer = new MutationObserver((records) => {
      let relevant = false;
      for (const r of records) {
        if (insidePanelOrHit(r.target)) continue;
        if (isOwnMarkMutation(r)) continue;
        relevant = true;
        if (r.type === 'characterData') {
          if (r.target.parentElement) pendingRoots.add(r.target.parentElement);
        } else {
          for (const n of r.addedNodes) {
            if (n.nodeType === 1 && !insidePanelOrHit(n)) pendingRoots.add(n);
            else if (n.nodeType === 3 && n.parentElement) pendingRoots.add(n.parentElement);
          }
          // 节点被移除（切换候选人等）：只需按当前标记重新汇总，不必重扫
        }
      }
      if (relevant) scheduleRun(300);
    });
    observeRoot(document.body);
    for (const root of shadowRoots) observeRoot(root);
    needFullScan = true;
    run();
    if (IS_TOP) broadcast('rescan'); // 页面可能刚换了内层 iframe，顺手收一次快照
    lastSignature = JSON.stringify(collectCurrent());

    // 点进候选人详情 / 左右切换候选人后，内容是异步渲染的，
    // 且可能在 iframe/Shadow DOM 里、变动监听不一定能捕获，延迟补扫两次。
    clickListener = (e) => {
      if (e.target && e.target.closest && e.target.closest('#wb-panel')) return;
      clickTimers.forEach(clearTimeout);
      clickTimers = [setTimeout(fullRescan, 400), setTimeout(fullRescan, 1200)];
    };
    document.addEventListener('click', clickListener, true);
    window.addEventListener('hashchange', fullRescan);
    window.addEventListener('popstate', fullRescan);

    // 兜底巡检：每 3 秒扫一遍，有变化才刷新/上报，避免漏掉任何渲染方式
    periodicTimer = setInterval(() => {
      if (!running || document.hidden) return;
      scanRoot(document.body);
      scanSameOriginFrames();
      const sig = JSON.stringify(collectCurrent());
      const framesBefore = frameItems.size;
      pruneFrames();
      if (sig !== lastSignature || frameItems.size !== framesBefore) {
        lastSignature = sig;
        if (IS_TOP) refreshPanel(); else reportToTop();
      } else if (IS_TOP) {
        refreshPanel(); // 诊断行（iframe 列表）保持最新
      } else {
        reportToTop(); // 子页面诊断保持最新（切换候选人时文本变化）
      }
    }, 3000);
  }

  function stop() {
    running = false;
    if (timer) clearTimeout(timer);
    if (periodicTimer) { clearInterval(periodicTimer); periodicTimer = null; }
    clickTimers.forEach(clearTimeout);
    clickTimers = [];
    if (clickListener) {
      document.removeEventListener('click', clickListener, true);
      clickListener = null;
    }
    window.removeEventListener('hashchange', fullRescan);
    window.removeEventListener('popstate', fullRescan);
    if (observer) { observer.disconnect(); observer = null; }
    if (msgListener) {
      window.removeEventListener('message', msgListener);
      msgListener = null;
    }
    clearMarks();
    frameItems.clear();
    pendingRoots.clear();
    if (panel) { panel.remove(); panel = null; listEl = null; headEl = null; }
  }

  // HR 复聊助手：向弹窗提供本页院校快照与条目定位（仅顶层页响应）
  if (IS_TOP && typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
      const t = msg && msg.type;
      if (t === 'hrsa-school-snapshot') {
        const items = aggregate().slice(0, 60);
        const confirmed = items.filter((i) => !i.pending);
        const pending = items.filter((i) => i.pending);
        const ccur = currentCandidate();
        const cur = ccur && ccur.hits ? ccur.hits.slice(0, 20) : [];
        respond({
          ok: true,
          items,
          confirmed: confirmed.length,
          pending: pending.length,
          current: cur,
          dbVersion: DB.version,
        });
        return true;
      }
      if (t === 'hrsa-school-focus' && msg.name) {
        const escaped = String(msg.name).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        const el = document.querySelector('.wb-hit[data-wb-school="' + escaped + '"]');
        if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        respond({ ok: true });
        return true;
      }
      return false;
    });
  }

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get({ enabled: true }, (v) => {
      if (v.enabled) start();
    });
    chrome.storage.onChanged.addListener((changes) => {
      if (!changes.enabled) return;
      if (changes.enabled.newValue) { start(); }
      else { stop(); }
    });
  } else {
    start();
  }

  console.log(`[院校匹配] 已加载：${DB.schools.length} 所院校 / ${keyCount} 个匹配键 / 名单 v${DB.version}`);
})();
