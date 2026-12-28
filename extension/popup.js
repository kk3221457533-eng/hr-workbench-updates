/* 院校岗位标记助手 popup.js —— 显示名单信息 + 启用开关 */
(function () {
  'use strict';

  const DB = window.SCHOOL_DB || { schools: [], stats: {}, version: '—' };

  const $ = (id) => document.getElementById(id);

  $('ver').textContent = DB.version;
  $('total').textContent = DB.schools.length + ' 所';

  const gh = DB.schools.filter((s) => s.g).length;
  const cz = DB.schools.filter((s) => s.c).length;
  $('split').textContent = `${gh} / ${cz}`;

  const box = $('enabled');
  chrome.storage.local.get({ enabled: true }, (v) => {
    box.checked = !!v.enabled;
  });
  box.addEventListener('change', () => {
    chrome.storage.local.set({ enabled: box.checked });
  });
})();

try { document.getElementById('extver').textContent = 'v' + chrome.runtime.getManifest().version; } catch (e) {}
