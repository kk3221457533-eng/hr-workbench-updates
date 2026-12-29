// 辅导院校匹配助手：主世界钩子（document_start）
// 1) 把 attachShadow 强制改为 open，内容脚本才能穿透扫描标记。
// 2) 监听页面自身的 fetch/XHR 响应文本，转交内容脚本本地匹配院校。
// 3) 监听 canvas 的 fillText/strokeText：BOSS 简历详情用 WASM 解密后直接把文字画到
//    <canvas> 上，DOM 里没有文字；钩住绘制调用即可拿到解密后的明文院校名。
//    智联等其它站点若也有 canvas 渲染简历，同样生效。
// 只在本机处理，不上传任何数据。
(function () {
  try {
    var orig = Element.prototype.attachShadow;
    if (orig && !orig.__wbHooked) {
      var hooked = function (init) {
        var opts = {};
        if (init) for (var k in init) opts[k] = init[k];
        opts.mode = 'open';
        return orig.call(this, opts);
      };
      hooked.__wbHooked = true;
      Element.prototype.attachShadow = hooked;
    }
  } catch (e) { /* ignore */ }

  /* ============ 网络响应转发 ============ */
  function post(url, text) {
    try {
      if (!text || text.length < 20) return;
      window.postMessage(
        { __wbNet: 1, url: String(url || ''), text: String(text).slice(0, 300000) }, '*');
    } catch (e) { /* ignore */ }
  }

  try {
    var origFetch = window.fetch;
    if (origFetch && !origFetch.__wbHooked) {
      var hookedFetch = function () {
        var args = arguments;
        var url = '';
        try { url = (args[0] && args[0].url) || args[0] || ''; } catch (e) { /* ignore */ }
        return origFetch.apply(this, args).then(function (resp) {
          try {
            resp.clone().text().then(function (t) { post(url, t); }).catch(function () {});
          } catch (e) { /* ignore */ }
          return resp;
        });
      };
      hookedFetch.__wbHooked = true;
      window.fetch = hookedFetch;
    }
  } catch (e) { /* ignore */ }

  try {
    var XHR = window.XMLHttpRequest;
    if (XHR && !XHR.prototype.__wbHooked) {
      var origOpen = XHR.prototype.open;
      var origSend = XHR.prototype.send;
      XHR.prototype.open = function (method, url) {
        this.__wbUrl = url;
        return origOpen.apply(this, arguments);
      };
      XHR.prototype.send = function () {
        var xhr = this;
        xhr.addEventListener('load', function () {
          try {
            var rt = xhr.responseType || '';
            if (rt === '' || rt === 'text') {
              post(xhr.__wbUrl, xhr.responseText);
            } else if (rt === 'json' && xhr.response) {
              post(xhr.__wbUrl, JSON.stringify(xhr.response));
            }
          } catch (e) { /* ignore */ }
        });
        return origSend.apply(this, arguments);
      };
      XHR.prototype.__wbHooked = true;
    }
  } catch (e) { /* ignore */ }

  /* ============ canvas 绘制文字转发 ============ */
  (function () {
    var records = [];
    var flushTimer = null;
    var lastFlushAt = Date.now();

    // 把 canvas 及其祖先链上的 translateY 累加，得到文字在“完整简历”里的绝对纵坐标
    function extractTranslateY(el) {
      var total = 0;
      for (var n = el, d = 0; n && d < 8; n = n.parentElement, d++) {
        var cs = null;
        try { cs = getComputedStyle(n); } catch (e) { continue; }
        var tr = cs && cs.transform;
        if (!tr || tr === 'none') continue;
        var m = tr.match(/matrix3d\(([^)]+)\)/);
        if (m) {
          var p = m[1].split(',').map(function (s) { return parseFloat(s); });
          if (p.length >= 14) total += p[13] || 0;
          continue;
        }
        m = tr.match(/matrix\(([^)]+)\)/);
        if (m) {
          var p2 = m[1].split(',').map(function (s) { return parseFloat(s); });
          if (p2.length >= 6) total += p2[5] || 0;
          continue;
        }
      }
      return total;
    }

    var tyCache = { el: null, y: 0, ts: 0 };
    function getTy(canvas) {
      if (!canvas) return 0;
      var now = Date.now();
      if (tyCache.el === canvas && (now - tyCache.ts) < 120) return tyCache.y;
      var y = extractTranslateY(canvas);
      tyCache = { el: canvas, y: y, ts: now };
      return y;
    }

    function record(text, x, y, canvas) {
      if (typeof text !== 'string' || !text) return;
      var t = text.replace(/^\s+|\s+$/g, '');
      if (!t) return;
      records.push({
        t: t,
        x: Math.round(x || 0),
        y: Math.round(y || 0),
        ty: Math.round(getTy(canvas) || 0)
      });
      if (records.length > 8000) records.splice(0, 3000);
      // 院校行一画出来立刻转发，不等防抖
      if (/大学|学院|学校|University|College/.test(t)) { flush(); return; }
      // 防抖 + 硬上限双重保障：连续绘制时也定期吐一批，避免页面被关掉时丢太多
      if (Date.now() - lastFlushAt > 150) { flush(); return; }
      if (!flushTimer) flushTimer = setTimeout(flush, 30);
    }

    function flush() {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (!records.length) return;
      var out = records;
      records = [];
      lastFlushAt = Date.now();
      try { window.postMessage({ __wbCanvas: 1, records: out }, '*'); } catch (e) { /* ignore */ }
    }

    function hook(proto) {
      if (!proto || proto.__wbCanvasHooked) return;
      proto.__wbCanvasHooked = true;
      var f = proto.fillText;
      var s = proto.strokeText;
      if (f) proto.fillText = function (text, x, y, mw) {
        try { record(text, x, y, this && this.canvas); } catch (e) { /* ignore */ }
        return f.apply(this, arguments);
      };
      if (s) proto.strokeText = function (text, x, y, mw) {
        try { record(text, x, y, this && this.canvas); } catch (e) { /* ignore */ }
        return s.apply(this, arguments);
      };
    }

    try { hook(typeof CanvasRenderingContext2D !== 'undefined' ? CanvasRenderingContext2D.prototype : null); } catch (e) { /* ignore */ }
    try { hook(typeof OffscreenCanvasRenderingContext2D !== 'undefined' ? OffscreenCanvasRenderingContext2D.prototype : null); } catch (e) { /* ignore */ }

    // 极少数情况下（首帧绘制早于钩子安装）补一次重试
    setTimeout(function () {
      try { hook(typeof CanvasRenderingContext2D !== 'undefined' ? CanvasRenderingContext2D.prototype : null); } catch (e) { /* ignore */ }
      try { hook(typeof OffscreenCanvasRenderingContext2D !== 'undefined' ? OffscreenCanvasRenderingContext2D.prototype : null); } catch (e) { /* ignore */ }
    }, 0);

    setInterval(flush, 250);
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
  })();
})();
