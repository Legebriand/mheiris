'use strict';
(function () {
  var TOKEN_KEY = 'mheiris_token';
  var hashMatch = /[#&]t=([0-9a-fA-F]+)/.exec(location.hash || '');
  var token = hashMatch ? hashMatch[1] : sessionStorage.getItem(TOKEN_KEY);
  if (hashMatch) {
    sessionStorage.setItem(TOKEN_KEY, hashMatch[1]);
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
  }

  var lang = localStorage.getItem('mheiris_lang') || 'zh';
  var I18N = {
    zh: {
      subtitle: '本地生物雷达',
      enableSound: '启用提示音', soundOn: '提示音已开', enableNotify: '启用通知', notifyOn: '通知已开',
      searchPh: '搜索 中文 / 英文 / ID / 拼音 / GUID',
      inRangeOnly: '仅显示半径内', recenter: '回到玩家',
      radarHint: '滚轮缩放 · 拖动平移 · 点击点位查看详情',
      detail: '生物详情', controls: '自动化与场景', list: '附近生物', history: '捕获历史', exportCsv: '导出 CSV',
      autoMaster: '自动化总开关', autoMasterHint: '默认全部关闭。打开后启用自动捕获/进食/烹饪/采集/浇水；场景刷新需单独开启。',
      autoCapture: '自动捕获', captureGap: '捕获间隔', skipPrismatic: '不抓炫彩', unknownPolicy: '炫彩未知时',
      catchUnknown: '照常抓取', skipUnknown: '跳过', skipSpecialShadow: '跳过特殊鱼影',
      autoEat: '自动进食', eatThreshold: '体力低于', autoGather: '自动采集', learn: '学习', cancelLearn: '取消学习',
      autoWater: '自动浇水', waterLearn: '学习浇水', travel: '传送点', go: '前往', reloadMode: '刷新模式', resyncNow: '立即重载',
      noSelection: '点击雷达点位或列表中的生物查看详情',
      capture: '获取', rarity: '品质', speciesRarity: '静态稀有度', prismatic: '炫彩', kind: '类别',
      distance: '距离', coords: '坐标', guid: 'GUID', configId: '配置 ID', codex: '图鉴出没',
      prismaticYes: '是（已标记）', prismaticNo: '否', prismaticUnknown: '未知（未验证，不瞎猜）',
      rarityAll: '全部', rarityWhite: '白', rarityGreen: '绿', rarityPurple: '紫', rarityGold: '金', rarityUnknown: '未知', rarityPrismatic: '炫彩',
      kindAll: '全部类别', kindFish: '鱼类', kindShore: '海滨', kindInsect: '虫类', kindArchpor: 'Archiboo', kindOther: '其它',
      connected: '已连接', disconnected: '连接中断', keyReady: '密钥已就绪', keyNotReady: '等待密钥', scene: '场景', creatures: '生物',
      waitLogin: '等待游戏登录：请保持 mheiris 运行，再启动游戏并进入星球。若游戏已登录后才启动 mheiris，请在游戏内返回标题重新登录（或重启游戏，先开 mheiris）。',
      waitScene: '会话已连接，等待场景数据：请进入星球，或使用「立即重载」。',
      noToken: '缺少访问令牌：请使用命令行启动时打印的完整 URL（包含 #t=...）打开本页。',
      disclaimer: '仅供个人学习研究使用，可能违反游戏用户协议，风险自负。本页面仅绑定 127.0.0.1，不向任何外部服务器发送数据。',
      alertGold: '发现金色生物：', alertPrismatic: '发现已标记炫彩：',
      captureSent: '已发送获取请求：', captureFail: '获取失败：', learnArmed: '已进入学习模式，请在游戏中手动操作一次',
      notifyDenied: '浏览器未授予通知权限', soundToast: '提示音已启用', csvEmpty: '暂无捕获历史可导出',
      emptyList: '范围内没有符合条件的生物', historyEmpty: '还没有捕获记录',
      prismaticNote: '炫彩默认「未知」：仅当你在 server/entity-overrides.local.json 手动标记，或 prismatic-rules.local.json 通过验证启用后才会显示是/否。',
      codexRegion: '地区', codexPlace: '地点', codexSeason: '季节', codexTime: '时间', codexWeather: '天气', codexGroup: '分组',
      rarityLabel: '稀有度标签', sizeStar: '体型星级', sizeScale: '体型值',
      actionOk: '完成', actionFail: '失败：', learnWater: '请到游戏中手动浇一次花'
    },
    en: {
      subtitle: 'local creature radar',
      enableSound: 'Enable sound', soundOn: 'Sound on', enableNotify: 'Enable alerts', notifyOn: 'Alerts on',
      searchPh: 'Search zh / en / ID / pinyin / GUID',
      inRangeOnly: 'In range only', recenter: 'Recenter',
      radarHint: 'Wheel to zoom · drag to pan · click a point for details',
      detail: 'Creature', controls: 'Automation & scene', list: 'Nearby creatures', history: 'Capture history', exportCsv: 'Export CSV',
      autoMaster: 'Automation master switch', autoMasterHint: 'Everything starts OFF. Turning this on enables auto capture / eat / cook / gather / water; scene reload stays separate.',
      autoCapture: 'Auto capture', captureGap: 'Capture gap', skipPrismatic: 'Skip prismatic', unknownPolicy: 'If prismatic unknown',
      catchUnknown: 'Catch normally', skipUnknown: 'Skip', skipSpecialShadow: 'Skip special shadows',
      autoEat: 'Auto eat', eatThreshold: 'Eat below', autoGather: 'Auto gather', learn: 'Learn', cancelLearn: 'Cancel learn',
      autoWater: 'Auto water', waterLearn: 'Learn watering', travel: 'Fast travel', go: 'Go', reloadMode: 'Reload mode', resyncNow: 'Reload now',
      noSelection: 'Click a radar point or a creature in the list for details',
      capture: 'Capture', rarity: 'Rarity', speciesRarity: 'Static rarity', prismatic: 'Prismatic', kind: 'Kind',
      distance: 'Distance', coords: 'Coords', guid: 'GUID', configId: 'Config ID', codex: 'Codex habitat',
      prismaticYes: 'Yes (marked)', prismaticNo: 'No', prismaticUnknown: 'Unknown (not verified)',
      rarityAll: 'All', rarityWhite: 'White', rarityGreen: 'Green', rarityPurple: 'Purple', rarityGold: 'Gold', rarityUnknown: 'Unknown', rarityPrismatic: 'Prismatic',
      kindAll: 'All kinds', kindFish: 'Fish', kindShore: 'Shore', kindInsect: 'Bugs', kindArchpor: 'Archiboo', kindOther: 'Other',
      connected: 'Connected', disconnected: 'Disconnected', keyReady: 'Key ready', keyNotReady: 'Waiting for key', scene: 'Scene', creatures: 'Creatures',
      waitLogin: 'Waiting for game login: keep mheiris running, then launch the game and enter the planet. If mheiris was started after the game was already logged in, log in again from the title screen (or restart the game with mheiris already running).',
      waitScene: 'Session connected, waiting for scene data: enter the planet, or use Reload now.',
      noToken: 'Missing token: open the full URL printed by the CLI (it includes #t=...).',
      disclaimer: 'For personal study only; may violate the game ToS. This page binds 127.0.0.1 only and never uploads data.',
      alertGold: 'Gold creature spotted: ', alertPrismatic: 'Marked prismatic spotted: ',
      captureSent: 'Capture request sent: ', captureFail: 'Capture failed: ', learnArmed: 'Learning armed: do one manual action in game',
      notifyDenied: 'Browser notification permission was not granted', soundToast: 'Sound enabled', csvEmpty: 'No capture history to export',
      emptyList: 'No creatures match the filters in range', historyEmpty: 'No captures recorded yet',
      prismaticNote: 'Prismatic defaults to Unknown: it is shown as Yes/No only after you mark it in server/entity-overrides.local.json or enable a validated prismatic-rules.local.json.',
      codexRegion: 'Region', codexPlace: 'Place', codexSeason: 'Season', codexTime: 'Time', codexWeather: 'Weather', codexGroup: 'Group',
      rarityLabel: 'Rarity label', sizeStar: 'Size stars', sizeScale: 'Size scale',
      actionOk: 'Done', actionFail: 'Failed: ', learnWater: 'Water one flower by hand in game'
    }
  };
  function t(key) { return (I18N[lang] && I18N[lang][key]) || I18N.zh[key] || key; }
  function esc(s) {
    return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  var RARITY_COLORS = { white: '#f1f5f9', green: '#4ade80', purple: '#c084fc', gold: '#fbbf24' };
  var UNKNOWN_COLOR = '#4d5563';
  var PRISMATIC_COLOR = '#f472b6';
  function rarityColor(r) { return RARITY_COLORS[r] || UNKNOWN_COLOR; }
  function rarityName(r) {
    if (r === 'white') return t('rarityWhite');
    if (r === 'green') return t('rarityGreen');
    if (r === 'purple') return t('rarityPurple');
    if (r === 'gold') return t('rarityGold');
    return t('rarityUnknown');
  }
  function kindName(k) {
    if (k === 'fish') return t('kindFish');
    if (k === 'shore') return t('kindShore');
    if (k === 'insect') return t('kindInsect');
    if (k === 'archpor') return t('kindArchpor');
    return k || t('kindOther');
  }
  function displayName(c) {
    if (lang === 'zh') return c.nameZh || c.name || ('#' + c.configId);
    return c.name || c.nameZh || ('#' + c.configId);
  }
  function iconUrl(c) {
    if (!c.icon) return '';
    return '/static/' + String(c.icon).replace(/^\/+/, '');
  }

  var state = null;
  var selectedGuid = null;
  var view = { zoom: 4, panX: 0, panZ: 0 };
  var filters = { search: '', rarity: 'all', kind: 'all', inRange: true, radius: 60 };
  var knownGuids = {};
  var firstStateLoaded = false;
  var alertTimer = null;
  var soundOn = false;
  var audioCtx = null;
  var lastHistorySig = '';
  var lastListSig = '';
  var lastChipsSig = '';
  var lastTravelSig = '';
  var controlsBuilt = false;
  var toastTimer = null;
  var hitPoints = [];
  var dragging = null;

  function showToast(msg, ok) {
    var el = document.getElementById('toast');
    el.textContent = msg;
    el.style.borderColor = ok === false ? '#f87171' : '#38bdf8';
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 3500);
  }

  function apiGet(path) {
    return fetch(path, { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }
  function apiPost(body) {
    return fetch('/api/action', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store'
    }).then(function (r) { return r.json(); });
  }

  function applyStaticText() {
    var nodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < nodes.length; i += 1) nodes[i].textContent = t(nodes[i].getAttribute('data-i18n'));
    var ph = document.querySelectorAll('[data-i18n-ph]');
    for (var j = 0; j < ph.length; j += 1) ph[j].setAttribute('placeholder', t(ph[j].getAttribute('data-i18n-ph')));
    document.getElementById('searchInput').setAttribute('placeholder', t('searchPh'));
    document.getElementById('disclaimer').textContent = t('disclaimer');
    document.getElementById('soundBtn').textContent = soundOn ? t('soundOn') : t('enableSound');
    document.getElementById('notifyBtn').textContent = (typeof Notification !== 'undefined' && Notification.permission === 'granted') ? t('notifyOn') : t('enableNotify');
    document.getElementById('langBtn').textContent = lang === 'zh' ? 'EN' : '中文';
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  }

  function beep(times) {
    if (!soundOn) return;
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      for (var i = 0; i < (times || 1); i += 1) {
        var osc = audioCtx.createOscillator();
        var gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.value = i === 0 ? 880 : 1320;
        gain.gain.value = 0.08;
        osc.connect(gain); gain.connect(audioCtx.destination);
        var at = audioCtx.currentTime + i * 0.18;
        osc.start(at); osc.stop(at + 0.14);
      }
    } catch (e) {}
  }

  function triggerAlert(text, prismatic) {
    var banner = document.getElementById('alertBanner');
    banner.textContent = text;
    banner.classList.remove('hidden');
    if (alertTimer) clearTimeout(alertTimer);
    alertTimer = setTimeout(function () { banner.classList.add('hidden'); }, 6000);
    beep(prismatic ? 3 : 2);
    try {
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        new Notification('mheiris', { body: text });
      }
    } catch (e) {}
  }

  function playerPos() {
    if (state && state.player && typeof state.player.x === 'number') return state.player;
    if (state && state.playerState && state.playerState.pos) return state.playerState.pos;
    return null;
  }

  function creatureDistance(c) {
    if (typeof c.distance === 'number') return c.distance;
    var p = playerPos();
    if (!p || c.x === null || c.z === null) return null;
    return Math.hypot(c.x - p.x, c.z - p.z);
  }

  function matchesFilters(c) {
    if (filters.rarity === 'prismatic') {
      if (c.prismatic !== true) return false;
    } else if (filters.rarity !== 'all') {
      if (filters.rarity === 'unknown') { if (c.speciesRarity) return false; }
      else if (c.speciesRarity !== filters.rarity) return false;
    }
    if (filters.kind !== 'all' && c.kind !== filters.kind) return false;
    if (filters.inRange) {
      var d = creatureDistance(c);
      if (d !== null && d > filters.radius) return false;
    }
    if (filters.search) {
      var q = filters.search.toLowerCase();
      var hay = [c.name, c.nameZh, c.py, c.configId, c.guid, c.kind].join(' ').toLowerCase();
      if (hay.indexOf(q) < 0) return false;
    }
    return true;
  }

  function filteredCreatures() {
    if (!state || !state.creatures) return [];
    return state.creatures.filter(matchesFilters).sort(function (a, b) {
      return (creatureDistance(a) === null ? 1e9 : creatureDistance(a)) - (creatureDistance(b) === null ? 1e9 : creatureDistance(b));
    });
  }

  function renderChips() {
    var all = (state && state.creatures) || [];
    var rarityDefs = [
      ['all', t('rarityAll')], ['white', t('rarityWhite')], ['green', t('rarityGreen')],
      ['purple', t('rarityPurple')], ['gold', t('rarityGold')], ['unknown', t('rarityUnknown')], ['prismatic', t('rarityPrismatic')]
    ];
    var kindSet = {};
    for (var i = 0; i < all.length; i += 1) kindSet[all[i].kind || 'other'] = true;
    var kinds = [['all', t('kindAll')]].concat(Object.keys(kindSet).sort().map(function (k) { return [k, kindName(k)]; }));
    var sig = JSON.stringify([lang, filters.rarity, filters.kind, rarityDefs.map(function (d) { return all.filter(function (c) { return d[0] === 'all' ? true : (d[0] === 'prismatic' ? c.prismatic === true : (d[0] === 'unknown' ? !c.speciesRarity : c.speciesRarity === d[0])); }).length; }), kinds]);
    if (sig === lastChipsSig) return;
    lastChipsSig = sig;
    var rf = document.getElementById('rarityFilters');
    rf.innerHTML = rarityDefs.map(function (d) {
      var n = d[0] === 'all' ? all.length : all.filter(function (c) {
        if (d[0] === 'prismatic') return c.prismatic === true;
        if (d[0] === 'unknown') return !c.speciesRarity;
        return c.speciesRarity === d[0];
      }).length;
      return '<button class="chip' + (filters.rarity === d[0] ? ' active' : '') + '" data-rarity="' + d[0] + '">' + esc(d[1]) + ' ' + n + '</button>';
    }).join('');
    var kf = document.getElementById('kindFilters');
    kf.innerHTML = kinds.map(function (d) {
      var n = d[0] === 'all' ? all.length : all.filter(function (c) { return (c.kind || 'other') === d[0]; }).length;
      return '<button class="chip' + (filters.kind === d[0] ? ' active' : '') + '" data-kind="' + esc(d[0]) + '">' + esc(d[1]) + ' ' + n + '</button>';
    }).join('');
  }

  function renderList() {
    var list = filteredCreatures();
    var sig = lang + '|' + selectedGuid + '|' + list.map(function (c) { return c.guid + ':' + (c.x || 0) + ':' + (c.z || 0); }).join(',');
    if (sig === lastListSig) return;
    lastListSig = sig;
    var box = document.getElementById('listBody');
    if (!list.length) { box.innerHTML = '<div class="muted">' + esc(t('emptyList')) + '</div>'; return; }
    box.innerHTML = list.map(function (c) {
      var d = creatureDistance(c);
      var color = rarityColor(c.speciesRarity);
      var icon = iconUrl(c);
      var ring = c.prismatic === true ? 'box-shadow:0 0 0 2px ' + PRISMATIC_COLOR + ';' : '';
      return '<div class="list-item' + (selectedGuid === c.guid ? ' selected' : '') + '" data-guid="' + esc(c.guid) + '">' +
        '<span class="dot" style="background:' + color + '"></span>' +
        (icon ? '<img src="' + esc(icon) + '" alt="" style="' + ring + '">' : '') +
        '<span class="nm">' + esc(displayName(c)) + ' <span class="muted">#' + esc(c.configId) + '</span></span>' +
        '<span class="dist">' + (c.sizeStar ? '★'.repeat(c.sizeStar) + ' ' : '') + (d === null ? '?' : d.toFixed(1) + ' m') + '</span></div>';
    }).join('');
  }

  function renderDetail() {
    var box = document.getElementById('detailBody');
    var c = null;
    if (state && state.creatures && selectedGuid) {
      for (var i = 0; i < state.creatures.length; i += 1) if (state.creatures[i].guid === selectedGuid) { c = state.creatures[i]; break; }
    }
    if (!c) {
      box.innerHTML = '<div class="muted">' + esc(t('noSelection')) + '</div><div class="sep"></div><div class="muted" style="font-size:11px">' + esc(t('prismaticNote')) + '</div>';
      return;
    }
    var d = creatureDistance(c);
    var icon = iconUrl(c);
    var prismText = c.prismatic === true ? t('prismaticYes') : (c.prismatic === false ? t('prismaticNo') : t('prismaticUnknown'));
    var prismColor = c.prismatic === true ? PRISMATIC_COLOR : (c.prismatic === false ? '#94a3b8' : '#64748b');
    var codexHtml = '';
    if (c.codex) {
      var cx = c.codex;
      var rows = [['codexRegion', cx.region], ['codexPlace', cx.place], ['codexSeason', cx.season], ['codexTime', cx.time], ['codexWeather', cx.weather], ['codexGroup', cx.group]];
      codexHtml = rows.filter(function (r) { return r[1]; }).map(function (r) {
        return '<div class="k">' + esc(t(r[0])) + '</div><div class="v">' + esc(r[1]) + '</div>';
      }).join('');
    }
    var coords = (c.x === null || c.x === undefined) ? '?' : '(' + Number(c.x).toFixed(1) + ', ' + Number(c.z).toFixed(1) + ')';
    box.innerHTML =
      '<div class="detail-head">' +
      (icon ? '<img class="detail-icon" src="' + esc(icon) + '" alt="">' : '<div class="detail-icon"></div>') +
      '<div><div class="detail-name">' + esc(displayName(c)) + '</div>' +
      '<div class="detail-sub">' + esc(c.name || '') + ' · #' + esc(c.configId) + '</div>' +
      '<div style="margin-top:4px"><span class="tag" style="background:' + rarityColor(c.speciesRarity) + '">' + esc(rarityName(c.speciesRarity)) + '</span> ' +
      '<span class="tag" style="background:' + prismColor + ';color:#fff">' + esc(t('prismatic')) + ': ' + esc(prismText) + '</span></div></div></div>' +
      '<div class="kv">' +
      '<div class="k">' + esc(t('kind')) + '</div><div class="v">' + esc(kindName(c.kind)) + '</div>' +
      '<div class="k">' + esc(t('distance')) + '</div><div class="v">' + (d === null ? '?' : d.toFixed(1) + ' m') + '</div>' +
      '<div class="k">' + esc(t('coords')) + '</div><div class="v">' + esc(coords) + '</div>' +
      '<div class="k">' + esc(t('rarityLabel')) + '</div><div class="v">' + esc(c.rarity || '-') + (c.qualityRank ? ' (' + esc(c.qualityRank) + ')' : '') + '</div>' +
      '<div class="k">' + esc(t('sizeStar')) + '</div><div class="v">' + (c.sizeStar ? '★'.repeat(c.sizeStar) : '-') + (c.sizeScale !== null && c.sizeScale !== undefined ? ' <span class="muted">(' + esc(c.sizeScale) + ')</span>' : '') + '</div>' +
      '<div class="k">' + esc(t('guid')) + '</div><div class="v">' + esc(c.guid) + '</div>' +
      codexHtml + '</div>' +
      '<div class="row" style="margin-top:8px"><button class="btn primary" id="detailCaptureBtn" data-guid="' + esc(c.guid) + '">' + esc(t('capture')) + '</button></div>' +
      '<div class="muted" style="font-size:11px">' + esc(t('prismaticNote')) + '</div>';
  }

  function buildControls() {
    var box = document.getElementById('controlsBody');
    var cats = ['drop', 'shell', 'plant', 'tree', 'mineral', 'chest', 'water'];
    box.innerHTML =
      '<div class="row"><label><b>' + esc(t('autoMaster')) + '</b></label><input type="checkbox" id="ctlAutoMaster"></div>' +
      '<div class="muted" style="font-size:11px;margin-bottom:4px">' + esc(t('autoMasterHint')) + '</div>' +
      '<div class="sep"></div>' +
      '<div class="row"><label>' + esc(t('autoCapture')) + '</label><input type="checkbox" id="ctlCapEnabled"></div>' +
      '<div class="row"><label>' + esc(t('captureGap')) + '</label><input type="number" id="ctlCapGap" min="500" step="100"> <span class="muted">ms</span></div>' +
      '<div class="row"><label>' + esc(t('skipPrismatic')) + '</label><input type="checkbox" id="ctlSkipPrismatic"></div>' +
      '<div class="row"><label>' + esc(t('unknownPolicy')) + '</label><select id="ctlUnknownPolicy"><option value="catch">' + esc(t('catchUnknown')) + '</option><option value="skip">' + esc(t('skipUnknown')) + '</option></select></div>' +
      '<div class="row"><label>' + esc(t('skipSpecialShadow')) + '</label><input type="checkbox" id="ctlSkipSpecialShadow"></div>' +
      '<div class="sep"></div>' +
      '<div class="row"><label>' + esc(t('autoEat')) + '</label><input type="checkbox" id="ctlEatEnabled"> <span class="muted">' + esc(t('eatThreshold')) + '</span> <input type="number" id="ctlEatPct" min="1" max="90"> %</div>' +
      '<div class="sep"></div>' +
      '<div class="row"><label>' + esc(t('autoGather')) + '</label><input type="checkbox" id="ctlGatherEnabled"></div>' +
      '<div class="row"><select id="ctlLearnCat">' + cats.map(function (c) { return '<option value="' + c + '">' + c + '</option>'; }).join('') + '</select><button class="btn small" id="ctlLearnBtn">' + esc(t('learn')) + '</button><button class="btn small" id="ctlLearnCancel">' + esc(t('cancelLearn')) + '</button></div>' +
      '<div class="row"><label>' + esc(t('autoWater')) + '</label><input type="checkbox" id="ctlWaterEnabled"><button class="btn small" id="ctlWaterLearn">' + esc(t('waterLearn')) + '</button></div>' +
      '<div class="sep"></div>' +
      '<div class="row"><label>' + esc(t('travel')) + '</label><select id="ctlTravelSel"></select><button class="btn small" id="ctlGoBtn">' + esc(t('go')) + '</button></div>' +
      '<div class="row"><label>' + esc(t('reloadMode')) + '</label><select id="ctlReloadMode"><option value="rapid">rapid</option><option value="refresh">refresh</option><option value="off">off</option></select><button class="btn small" id="ctlResync">' + esc(t('resyncNow')) + '</button></div>';
    controlsBuilt = true;
    lastTravelSig = '';
    var onOff = function (id, key, extra) {
      var el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('change', function () {
        var body = { action: key };
        body[extra || 'enabled'] = el.checked;
        apiPost(body).then(function (r) { if (r.ok === false) showToast(t('actionFail') + (r.error || ''), false); refreshState(); });
      });
    };
    document.getElementById('ctlAutoMaster').addEventListener('change', function () {
      var el = this;
      apiPost({ action: 'auto-master', enabled: el.checked }).then(function (r) {
        if (r.ok === false) showToast(t('actionFail') + (r.error || ''), false);
        else showToast(r.state && r.state.enabled ? t('autoMaster') + ': ON' : t('autoMaster') + ': OFF', true);
        refreshState();
      });
    });
    onOff('ctlCapEnabled', 'capture-set');
    onOff('ctlSkipPrismatic', 'capture-set', 'skipPrismatic');
    onOff('ctlSkipSpecialShadow', 'capture-set', 'skipSpecialShadow');
    onOff('ctlEatEnabled', 'eat-set');
    onOff('ctlGatherEnabled', 'gather-set');
    onOff('ctlWaterEnabled', 'water-set');
    document.getElementById('ctlCapGap').addEventListener('change', function () {
      apiPost({ action: 'capture-set', intervalMs: Number(this.value) }).then(refreshState);
    });
    document.getElementById('ctlEatPct').addEventListener('change', function () {
      apiPost({ action: 'eat-set', thresholdPct: Number(this.value) }).then(refreshState);
    });
    document.getElementById('ctlUnknownPolicy').addEventListener('change', function () {
      apiPost({ action: 'capture-set', unknownPrismaticPolicy: this.value }).then(refreshState);
    });
    document.getElementById('ctlLearnBtn').addEventListener('click', function () {
      var cat = document.getElementById('ctlLearnCat').value;
      apiPost({ action: 'gather-learn', category: cat }).then(function (r) {
        showToast(r.ok === false ? t('actionFail') + (r.error || '') : t('learnArmed') + ' (' + cat + ')', r.ok !== false);
        refreshState();
      });
    });
    document.getElementById('ctlLearnCancel').addEventListener('click', function () {
      apiPost({ action: 'gather-cancel' }).then(refreshState);
    });
    document.getElementById('ctlWaterLearn').addEventListener('click', function () {
      apiPost({ action: 'water-learn' }).then(function (r) {
        showToast(r.ok === false ? t('actionFail') + (r.error || '') : t('learnWater'), r.ok !== false);
        refreshState();
      });
    });
    document.getElementById('ctlGoBtn').addEventListener('click', function () {
      var sel = document.getElementById('ctlTravelSel');
      if (!sel.value) return;
      apiPost({ action: 'travel', pointId: Number(sel.value) }).then(function (r) {
        showToast(r.ok === false ? t('actionFail') + (r.error || '') : t('actionOk'), r.ok !== false);
        refreshState();
      });
    });
    document.getElementById('ctlReloadMode').addEventListener('change', function () {
      apiPost({ action: 'reload-mode', mode: this.value }).then(refreshState);
    });
    document.getElementById('ctlResync').addEventListener('click', function () {
      apiPost({ action: 'resync-now' }).then(refreshState);
    });
  }

  function syncControls() {
    if (!controlsBuilt) return;
    if (!state) return;
    var setVal = function (id, v) {
      var el = document.getElementById(id);
      if (!el || document.activeElement === el) return;
      if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
    };
    var master = state.autoMaster || {};
    setVal('ctlAutoMaster', !!master.enabled);
    var cap = state.autoCapture || {};
    setVal('ctlCapEnabled', cap.enabled);
    setVal('ctlCapGap', cap.intervalMs);
    setVal('ctlSkipPrismatic', cap.skipPrismatic !== false);
    setVal('ctlSkipSpecialShadow', cap.skipSpecialShadow === true);
    var up = document.getElementById('ctlUnknownPolicy');
    if (up && document.activeElement !== up) up.value = cap.unknownPrismaticPolicy || 'catch';
    var eat = state.autoEat || {};
    setVal('ctlEatEnabled', eat.enabled);
    setVal('ctlEatPct', eat.thresholdPct);
    var g = state.autoGather || {};
    setVal('ctlGatherEnabled', g.enabled);
    var w = state.autoWater || {};
    setVal('ctlWaterEnabled', w.enabled);
    var ft = state.fastTravel || { points: [] };
    var travelSig = JSON.stringify(ft.points.map(function (p) { return [p.pointId, p.label || '']; }));
    if (travelSig !== lastTravelSig) {
      lastTravelSig = travelSig;
      var sel = document.getElementById('ctlTravelSel');
      if (sel) {
        sel.innerHTML = ft.points.length ? ft.points.map(function (p) {
          return '<option value="' + p.pointId + '">' + esc((p.label || ('point ' + p.pointId)) + (p.sceneId ? ' -> ' + p.sceneId : '')) + '</option>';
        }).join('') : '<option value="">--</option>';
      }
    }
    var rm = document.getElementById('ctlReloadMode');
    if (rm && document.activeElement !== rm && cap && typeof cap.reloadMode === 'string') rm.value = cap.reloadMode;
  }

  function renderHistory() {
    var log = (state && state.captureLog) || [];
    var sig = log.length + '|' + (log.length ? log[log.length - 1].at : 0) + '|' + lang;
    if (sig === lastHistorySig) return;
    lastHistorySig = sig;
    var box = document.getElementById('historyBody');
    if (!log.length) { box.innerHTML = '<div class="muted">' + esc(t('historyEmpty')) + '</div>'; return; }
    box.innerHTML = log.slice().reverse().slice(0, 60).map(function (e) {
      var time = new Date(e.at).toTimeString().slice(0, 8);
      var ok = e.ok === true;
      return '<div class="hist-item"><span class="muted">' + time + '</span> <span class="st ' + (ok ? 'ok' : 'bad') + '">' + esc(e.status || (ok ? 'ok' : 'fail')) + '</span> ' + esc(e.name || '') + ' <span class="muted">' + esc(e.detail || '') + '</span></div>';
    }).join('');
  }

  function exportCsv() {
    var log = (state && state.captureLog) || [];
    if (!log.length) { showToast(t('csvEmpty'), false); return; }
    var rows = [['time', 'status', 'ok', 'name', 'guid', 'configId', 'rpcId', 'detail']];
    log.forEach(function (e) {
      rows.push([new Date(e.at).toISOString(), e.status || '', e.ok === true ? '1' : '0', e.name || '', e.guid || '', e.configId === undefined || e.configId === null ? '' : e.configId, e.rpcId === undefined || e.rpcId === null ? '' : e.rpcId, e.detail || '']);
    });
    var csv = rows.map(function (r) { return r.map(function (v) { return '"' + String(v).replace(/"/g, '""') + '"'; }).join(','); }).join('\r\n');
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'mheiris-captures-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }

  function drawRadar() {
    var canvas = document.getElementById('radarCanvas');
    var wrap = canvas.parentElement;
    var dpr = window.devicePixelRatio || 1;
    var w = wrap.clientWidth || 600;
    var h = wrap.clientHeight || 480;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    var cx = w / 2, cy = h / 2;
    var p = playerPos();
    var px = p ? p.x : 0, pz = p ? p.z : 0;
    var centerX = px + view.panX, centerZ = pz + view.panZ;
    var zoom = view.zoom;
    function sx(x) { return cx + (x - centerX) * zoom; }
    function sy(z) { return cy - (z - centerZ) * zoom; }
    // range rings
    var maxR = Math.max(w, h) / 2 / zoom;
    var step = filters.radius <= 20 ? 5 : (filters.radius <= 60 ? 10 : 20);
    ctx.lineWidth = 1;
    for (var r = step; r <= Math.max(maxR, filters.radius) + step; r += step) {
      ctx.strokeStyle = r === filters.radius ? 'rgba(56,189,248,0.45)' : 'rgba(56,189,248,0.14)';
      ctx.beginPath(); ctx.arc(cx, cy, r * zoom, 0, Math.PI * 2); ctx.stroke();
      if (r % (step * 2) === 0) {
        ctx.fillStyle = 'rgba(143,161,189,0.7)'; ctx.font = '10px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
        ctx.fillText(r + 'm', cx + 3, cy - r * zoom - 2);
      }
    }
    ctx.strokeStyle = 'rgba(56,189,248,0.12)';
    ctx.beginPath(); ctx.moveTo(cx - 10, cy); ctx.lineTo(cx + 10, cy); ctx.moveTo(cx, cy - 10); ctx.lineTo(cx, cy + 10); ctx.stroke();
    var list = filteredCreatures();
    hitPoints = [];
    for (var i = 0; i < list.length; i += 1) {
      var c = list[i];
      if (c.x === null || c.x === undefined || c.z === null || c.z === undefined) continue;
      var x = sx(c.x), y = sy(c.z);
      if (x < -40 || y < -40 || x > w + 40 || y > h + 40) continue;
      hitPoints.push({ guid: c.guid, x: x, y: y });
      ctx.beginPath();
      ctx.fillStyle = rarityColor(c.speciesRarity);
      ctx.arc(x, y, c.prismatic === true ? 6 : 5, 0, Math.PI * 2);
      ctx.fill();
      if (c.prismatic === true) {
        ctx.strokeStyle = PRISMATIC_COLOR; ctx.lineWidth = 2.5;
        ctx.beginPath(); ctx.arc(x, y, 9, 0, Math.PI * 2); ctx.stroke();
      } else if (c.prismatic === null) {
        ctx.strokeStyle = 'rgba(148,163,184,0.5)'; ctx.lineWidth = 1;
        ctx.setLineDash([2, 2]);
        ctx.beginPath(); ctx.arc(x, y, 8, 0, Math.PI * 2); ctx.stroke();
        ctx.setLineDash([]);
      }
      if (selectedGuid === c.guid) {
        ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(x, y, 13, 0, Math.PI * 2); ctx.stroke();
      }
      if (selectedGuid === c.guid || c.speciesRarity === 'gold' || c.prismatic === true || zoom >= 6) {
        ctx.fillStyle = 'rgba(229,237,248,0.92)';
        ctx.font = (selectedGuid === c.guid ? 'bold ' : '') + '11px "Segoe UI", "Microsoft YaHei", sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
        ctx.fillText(displayName(c), x, y - 12);
      }
    }
    // player marker
    ctx.save();
    ctx.translate(cx, cy);
    if (p && typeof p.yaw === 'number') {
      ctx.rotate(-p.yaw * Math.PI / 180);
    }
    ctx.fillStyle = '#22d3ee';
    ctx.beginPath();
    ctx.moveTo(0, -10); ctx.lineTo(7, 8); ctx.lineTo(0, 4); ctx.lineTo(-7, 8); ctx.closePath();
    ctx.fill();
    ctx.restore();
    ctx.fillStyle = 'rgba(34,211,238,0.85)'; ctx.font = '11px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    ctx.fillText(p ? displayName({ nameZh: (state.playerState && state.playerState.name) || 'Player', name: (state.playerState && state.playerState.name) || 'Player' }) : 'Player', cx, cy + 12);
  }

  function updateBadges() {
    var conn = document.getElementById('connBadge');
    if (!state) { conn.textContent = t('disconnected'); conn.className = 'badge err'; return; }
    conn.textContent = t('connected'); conn.className = 'badge ok';
    var snap = state.snapshot || {};
    var key = document.getElementById('keyBadge');
    key.textContent = snap.keyReady ? t('keyReady') : t('keyNotReady');
    key.className = 'badge ' + (snap.keyReady ? 'ok' : 'warn');
    document.getElementById('sceneBadge').textContent = t('scene') + ' ' + (snap.sceneId === null || snap.sceneId === undefined ? '-' : snap.sceneId);
    document.getElementById('countBadge').textContent = t('creatures') + ' ' + ((state.creatures && state.creatures.length) || 0);
    var hint = document.getElementById('connHint');
    if (hint) {
      var msg = '';
      if (!snap.keyReady) msg = t('waitLogin');
      else if (snap.sceneId === null || snap.sceneId === undefined) msg = t('waitScene');
      if (msg) { hint.textContent = msg; hint.classList.remove('hidden'); }
      else { hint.textContent = ''; hint.classList.add('hidden'); }
    }
  }

  function handleAlerts() {
    var creatures = (state && state.creatures) || [];
    if (!firstStateLoaded) {
      for (var i = 0; i < creatures.length; i += 1) knownGuids[creatures[i].guid] = true;
      firstStateLoaded = true;
      return;
    }
    for (var j = 0; j < creatures.length; j += 1) {
      var c = creatures[j];
      if (knownGuids[c.guid]) continue;
      knownGuids[c.guid] = true;
      if (c.prismatic === true) {
        triggerAlert(t('alertPrismatic') + displayName(c), true);
      } else if (c.speciesRarity === 'gold') {
        triggerAlert(t('alertGold') + displayName(c), false);
      }
    }
  }

  function renderAll() {
    updateBadges();
    renderChips();
    renderList();
    renderDetail();
    syncControls();
    renderHistory();
    drawRadar();
  }

  function refreshState() {
    if (!token) return Promise.resolve();
    return apiGet('/api/state').then(function (s) {
      state = s;
      handleAlerts();
      renderAll();
    }).catch(function () {
      state = null;
      updateBadges();
    });
  }

  function bindEvents() {
    document.getElementById('searchInput').addEventListener('input', function () {
      filters.search = this.value.trim();
      lastListSig = ''; renderList(); drawRadar();
    });
    document.getElementById('inRangeOnly').addEventListener('change', function () {
      filters.inRange = this.checked; lastListSig = ''; renderList(); drawRadar();
    });
    document.getElementById('radiusInput').addEventListener('change', function () {
      var v = Number(this.value);
      filters.radius = Number.isFinite(v) && v > 0 ? Math.max(5, Math.min(300, v)) : 60;
      lastListSig = ''; renderList(); drawRadar();
    });
    document.getElementById('resetViewBtn').addEventListener('click', function () {
      view.zoom = 4; view.panX = 0; view.panZ = 0; drawRadar();
    });
    document.getElementById('rarityFilters').addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-rarity]');
      if (!btn) return;
      filters.rarity = btn.getAttribute('data-rarity');
      lastChipsSig = ''; lastListSig = ''; renderChips(); renderList(); drawRadar();
    });
    document.getElementById('kindFilters').addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-kind]');
      if (!btn) return;
      filters.kind = btn.getAttribute('data-kind');
      lastChipsSig = ''; lastListSig = ''; renderChips(); renderList(); drawRadar();
    });
    document.getElementById('listBody').addEventListener('click', function (ev) {
      var item = ev.target.closest('[data-guid]');
      if (!item) return;
      selectedGuid = item.getAttribute('data-guid');
      lastListSig = ''; renderList(); renderDetail(); drawRadar();
    });
    document.getElementById('detailBody').addEventListener('click', function (ev) {
      var btn = ev.target.closest('#detailCaptureBtn');
      if (!btn) return;
      btn.disabled = true;
      apiPost({ action: 'capture', guid: btn.getAttribute('data-guid') }).then(function (r) {
        btn.disabled = false;
        if (r.ok === false) showToast(t('captureFail') + (r.error || ''), false);
        else showToast(t('captureSent') + (r.nameZh || r.name || r.guid), true);
        refreshState();
      }).catch(function (e) { btn.disabled = false; showToast(t('captureFail') + e.message, false); });
    });
    document.getElementById('exportCsvBtn').addEventListener('click', exportCsv);
    document.getElementById('langBtn').addEventListener('click', function () {
      lang = lang === 'zh' ? 'en' : 'zh';
      localStorage.setItem('mheiris_lang', lang);
      applyStaticText();
      buildControls();
      lastChipsSig = ''; lastListSig = ''; lastHistorySig = ''; lastTravelSig = '';
      renderAll();
    });
    document.getElementById('soundBtn').addEventListener('click', function () {
      soundOn = !soundOn;
      if (soundOn) {
        try { if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)(); if (audioCtx.state === 'suspended') audioCtx.resume(); } catch (e) {}
        beep(1);
        showToast(t('soundToast'), true);
      }
      applyStaticText();
    });
    document.getElementById('notifyBtn').addEventListener('click', function () {
      if (typeof Notification === 'undefined') { showToast(t('notifyDenied'), false); return; }
      Notification.requestPermission().then(function (p) {
        if (p !== 'granted') showToast(t('notifyDenied'), false);
        applyStaticText();
      });
    });
    // canvas interactions
    var canvas = document.getElementById('radarCanvas');
    canvas.addEventListener('wheel', function (ev) {
      ev.preventDefault();
      var factor = Math.exp(-ev.deltaY * 0.0012);
      view.zoom = Math.max(1, Math.min(30, view.zoom * factor));
      drawRadar();
    }, { passive: false });
    canvas.addEventListener('mousedown', function (ev) {
      dragging = { x: ev.clientX, y: ev.clientY, panX: view.panX, panZ: view.panZ, moved: false };
      canvas.classList.add('dragging');
    });
    window.addEventListener('mousemove', function (ev) {
      if (!dragging) return;
      var dx = ev.clientX - dragging.x, dy = ev.clientY - dragging.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) dragging.moved = true;
      view.panX = dragging.panX - dx / view.zoom;
      view.panZ = dragging.panZ - dy / view.zoom;
      drawRadar();
    });
    window.addEventListener('mouseup', function (ev) {
      if (!dragging) return;
      var wasDrag = dragging.moved;
      dragging = null;
      canvas.classList.remove('dragging');
      if (wasDrag) return;
      var rect = canvas.getBoundingClientRect();
      var mx = ev.clientX - rect.left, my = ev.clientY - rect.top;
      var best = null, bestD = 16;
      for (var i = 0; i < hitPoints.length; i += 1) {
        var d = Math.hypot(hitPoints[i].x - mx, hitPoints[i].y - my);
        if (d < bestD) { bestD = d; best = hitPoints[i]; }
      }
      if (best) {
        selectedGuid = best.guid;
        lastListSig = '';
        renderList(); renderDetail(); drawRadar();
      }
    });
    window.addEventListener('resize', function () { drawRadar(); });
  }

  function boot() {
    if (!token) {
      document.body.innerHTML = '<div style="padding:24px;color:#f87171;font:14px sans-serif">' + esc(t('noToken')) + '</div>';
      return;
    }
    applyStaticText();
    buildControls();
    bindEvents();
    refreshState();
    setInterval(refreshState, 1000);
  }
  boot();
})();
