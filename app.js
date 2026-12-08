/* 节点监控前端：纯原生 JS，无外部依赖（内网无法访问 CDN）。 */

const state = {
  view: 'overview', // overview | detail
  host: null,
  metric: 'power', // power | temp | mem
  range: 1800,
  nodes: [],
  detail: null,
  expanded: {},
  nodeNames: [],
  netdataUrl: '',
};

const $ = (id) => document.getElementById(id);

const METRICS = {
  power: { label: '功率', color: '#4ade80', unit: 'W', digits: 1 },
  temp: { label: '温度', color: '#fb923c', unit: '°C', digits: 0 },
  mem: { label: '内存', color: '#60a5fa', unit: '%', digits: 1 },
};

/* ---------------- 工具 ---------------- */

function fmt(v, digits = 0) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '—';
  return Number(v).toFixed(digits);
}

function gb(kb) {
  return kb === null || kb === undefined ? '—' : (kb / 1048576).toFixed(1);
}

function memPctOf(mem) {
  if (!mem || !mem.total_kb || mem.used_kb === null || mem.used_kb === undefined) return null;
  return (mem.used_kb / mem.total_kb) * 100;
}

function barClass(pct) {
  if (pct === null || pct === undefined) return '';
  if (pct >= 90) return 'hot';
  if (pct >= 75) return 'warn';
  return '';
}

function widthPct(pct) {
  if (pct === null || pct === undefined) return 0;
  return Math.max(0, Math.min(100, pct));
}

function maxOf(arr) {
  const vals = (arr || []).filter((v) => v !== null && v !== undefined);
  return vals.length ? Math.max(...vals) : null;
}

function avgOf(arr) {
  const vals = (arr || []).filter((v) => v !== null && v !== undefined);
  if (!vals.length) return null;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

function lastOf(arr) {
  if (!arr || !arr.length) return null;
  return arr[arr.length - 1];
}

/* series 形如 {ts: [...], v: [...]} */
function seriesValues(s) {
  return s && Array.isArray(s.v) ? s.v : [];
}

function seriesTs(s) {
  return s && Array.isArray(s.ts) ? s.ts : [];
}

function maxSoc(temps) {
  const vals = (temps || [])
    .filter((t) => String(t.name || '').startsWith('acpitz'))
    .map((t) => t.c)
    .filter((v) => v !== null && v !== undefined);
  return vals.length ? Math.max(...vals) : null;
}

function gpuPowerSum(latest) {
  const gpus = (latest && latest.gpu) || [];
  const vals = gpus.map((g) => g.power).filter((v) => v !== null && v !== undefined);
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
}

function gpuTempMax(latest) {
  const gpus = (latest && latest.gpu) || [];
  return maxOf(gpus.map((g) => g.temp));
}

function clockText(ts) {
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function hexA(hex, alpha) {
  const v = hex.replace('#', '');
  const r = parseInt(v.slice(0, 2), 16);
  const g = parseInt(v.slice(2, 4), 16);
  const b = parseInt(v.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

async function getJSON(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

/* ---------------- 图表 ---------------- */

function drawChart(cv, ts, values, opts = {}) {
  if (!cv) return;
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth || 320;
  const h = cv.clientHeight || 120;
  cv.width = Math.round(w * dpr);
  cv.height = Math.round(h * dpr);
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const pts = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v !== null && v !== undefined && ts[i] !== undefined) pts.push([ts[i], v]);
  }

  const minimal = !!opts.minimal;
  if (pts.length < 2) {
    if (!minimal) {
      ctx.fillStyle = '#8b93a1';
      ctx.font = '12px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('暂无数据', w / 2, h / 2);
    }
    return;
  }

  const color = opts.color || '#4ade80';
  const pad = minimal ? { l: 0, r: 0, t: 3, b: 3 } : { l: 48, r: 14, t: 10, b: 26 };
  const pw = w - pad.l - pad.r;
  const ph = h - pad.t - pad.b;

  let vmin = Infinity;
  let vmax = -Infinity;
  for (const p of pts) {
    if (p[1] < vmin) vmin = p[1];
    if (p[1] > vmax) vmax = p[1];
  }
  if (vmin === vmax) {
    vmin -= 1;
    vmax += 1;
  }
  if (opts.min0) vmin = 0;

  const tmin = pts[0][0];
  const tmax = pts[pts.length - 1][0];
  const tspan = Math.max(1, tmax - tmin);
  const X = (t) => pad.l + ((t - tmin) / tspan) * pw;
  const Y = (v) => pad.t + ph - ((v - vmin) / (vmax - vmin)) * ph;

  if (!minimal) {
    ctx.strokeStyle = '#232833';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#8b93a1';
    ctx.font = '11px sans-serif';
    const steps = 4;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= steps; i++) {
      const v = vmin + ((vmax - vmin) * i) / steps;
      const y = Math.round(Y(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(w - pad.r, y);
      ctx.stroke();
      ctx.fillText(v.toFixed(opts.digits === undefined ? 0 : opts.digits), pad.l - 8, y);
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const t = tmin + (tspan * i) / ticks;
      ctx.fillText(clockText(t), X(t), h - pad.b + 7);
    }
  }

  ctx.beginPath();
  ctx.moveTo(X(pts[0][0]), pad.t + ph);
  for (const p of pts) ctx.lineTo(X(p[0]), Y(p[1]));
  ctx.lineTo(X(pts[pts.length - 1][0]), pad.t + ph);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + ph);
  grad.addColorStop(0, hexA(color, 0.3));
  grad.addColorStop(1, hexA(color, 0));
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.beginPath();
  pts.forEach((p, i) => {
    if (i === 0) ctx.moveTo(X(p[0]), Y(p[1]));
    else ctx.lineTo(X(p[0]), Y(p[1]));
  });
  ctx.strokeStyle = color;
  ctx.lineWidth = minimal ? 1.5 : 2;
  ctx.lineJoin = 'round';
  ctx.stroke();
}

/* ---------------- 渲染：概览 ---------------- */

function nodeCardHtml(n) {
  const L = n.latest || {};
  const g = (L.gpu || [])[0] || {};
  const mem = L.mem || {};
  const memPct = memPctOf(mem);
  const fans = L.fans || [];
  const fanText = fans.length ? fans.map((f) => f.rpm).join(' / ') + ' RPM' : '无风扇传感器';

  return `
  <div class="card node-card" data-host="${escapeHtml(n.host)}">
    <div class="nc-top">
      <div class="nc-name">${escapeHtml(n.host)}</div>
      <span class="badge ${n.online ? 'on' : 'off'}">${n.online ? '在线' : '离线'}</span>
    </div>
    <div class="nc-metrics">
      <div>
        <div class="metric-label">GPU 温度</div>
        <div class="metric-value">${fmt(g.temp)}<small>°C</small></div>
      </div>
      <div>
        <div class="metric-label">功耗</div>
        <div class="metric-value">${fmt(g.power, 1)}<small>W</small></div>
      </div>
      <div>
        <div class="metric-label">GPU 利用率</div>
        <div class="metric-value">${fmt(g.util)}<small>%</small></div>
      </div>
    </div>
    <div class="bar-cell">
      <div class="bar ${barClass(memPct)}"><i style="width:${widthPct(memPct)}%"></i></div>
      <span class="pct">${fmt(memPct)}%</span>
    </div>
    <div class="spark"><canvas id="spark-${escapeHtml(n.host)}"></canvas></div>
    <div class="nc-foot">
      <span>统一内存 ${gb(mem.used_kb)} / ${gb(mem.total_kb)} GB</span>
      <span>风扇 ${escapeHtml(fanText)}</span>
    </div>
    ${n.error ? `<div class="err">${escapeHtml(n.error)}</div>` : ''}
  </div>`;
}

function renderOverview() {
  const view = $('view');
  if (!state.nodes.length) {
    view.innerHTML = '<div class="card empty">正在采集数据…</div>';
    return;
  }
  view.innerHTML = `<div class="grid">${state.nodes.map(nodeCardHtml).join('')}</div>`;
  state.nodes.forEach((n) => {
    const s = (n.series || {}).temp;
    drawChart($('spark-' + n.host), seriesTs(s), seriesValues(s), {
      minimal: true,
      color: '#fb923c',
    });
  });
}

/* ---------------- 渲染：详情 ---------------- */

function gpuRowHtml(host, g, memPct, mem) {
  const key = host + ':' + g.index;
  const open = !!state.expanded[key];
  return `
  <tr class="gpu-row" data-gpu="${escapeHtml(key)}">
    <td>
      <div class="gpu-name">GPU ${g.index} · ${escapeHtml(g.name || '—')}</div>
      <div class="gpu-sub">SM 时钟 ${fmt(g.clock)} MHz · 利用率 ${fmt(g.util)}%</div>
    </td>
    <td class="num">${fmt(g.power, 1)} W</td>
    <td class="num">${fmt(g.temp)} °C</td>
    <td>
      <div class="bar-cell">
        <div class="bar ${barClass(memPct)}"><i style="width:${widthPct(memPct)}%"></i></div>
        <span class="pct">${fmt(memPct)}%</span>
      </div>
      <div class="gpu-sub">统一内存 ${gb(mem.used_kb)} / ${gb(mem.total_kb)} GB</div>
    </td>
    <td class="num">${open ? '▾' : '▸'}</td>
  </tr>
  ${open ? `
  <tr class="detail-row">
    <td colspan="5">
      <div class="kv">
        <span>SM 时钟 <b>${fmt(g.clock)} MHz</b></span>
        <span>GPU 利用率 <b>${fmt(g.util)}%</b></span>
        <span>显存利用率 <b>${fmt(g.mem_util)}%</b></span>
        <span>功耗 <b>${fmt(g.power, 1)} W</b></span>
        <span>温度 <b>${fmt(g.temp)} °C</b></span>
      </div>
    </td>
  </tr>` : ''}`;
}

function renderDetail() {
  const view = $('view');
  const n = state.detail;
  if (!n) {
    view.innerHTML = '<div class="card empty">加载中…</div>';
    return;
  }

  const L = n.latest || {};
  const gpus = L.gpu || [];
  const mem = L.mem || {};
  const fans = L.fans || [];
  const socTemps = (L.temps || []).filter((t) => String(t.name || '').startsWith('acpitz'));
  const memPct = memPctOf(mem);
  const s = n.series || {};

  const powerNow = gpuPowerSum(L);
  const tempNow = gpuTempMax(L);
  const socNow = maxSoc(L.temps);
  const peak = maxOf(seriesValues(s.power));
  const avg = avgOf(seriesValues(s.power));

  const metric = METRICS[state.metric];
  const bigValue = state.metric === 'power'
    ? fmt(powerNow, 1)
    : state.metric === 'temp'
      ? fmt(tempNow)
      : fmt(memPct, 1);

  const fanRows = fans.length
    ? fans.map((f) => `<tr><td>${escapeHtml(f.label || f.name)}</td><td class="num">${fmt(f.rpm)} RPM</td></tr>`).join('')
    : '<tr><td colspan="2" class="gpu-sub">该节点无风扇传感器</td></tr>';

  const socRows = socTemps.length
    ? socTemps.map((t) => `<tr><td>${escapeHtml(t.name)}</td><td class="num">${fmt(t.c, 1)} °C</td></tr>`).join('')
    : '<tr><td colspan="2" class="gpu-sub">无 SoC 温度区</td></tr>';

  const ndLink = state.netdataUrl
    ? `<a class="badge" href="${escapeHtml(state.netdataUrl)}/host/${encodeURIComponent(n.host)}/" target="_blank" rel="noopener">打开 Netdata ↗</a>`
    : '';

  view.innerHTML = `
  <div class="card">
    <div class="card-head">
      <div class="node-head">
        <div class="node-icon">▣</div>
        <div>
          <div class="node-name">${escapeHtml(n.host)}</div>
          <div class="node-meta">NVIDIA GB10 · 统一内存 ${gb(mem.total_kb)} GB · ${gpus.length} GPU</div>
        </div>
      </div>
      <div class="badges">
        <span class="badge ${n.online ? 'on' : 'off'}">${n.online ? '在线' : '离线'}</span>
        <span class="badge">实时采集</span>
        ${ndLink}
      </div>
    </div>
    <div class="node-line">
      当前：GPU <b>${fmt(tempNow)} °C</b> · 功耗 <b>${fmt(powerNow, 1)} W</b> ·
      SoC 最高 <b>${fmt(socNow, 1)} °C</b> · 统一内存 <b>${fmt(memPct)}%</b>
    </div>
    ${n.error ? `<div class="err">${escapeHtml(n.error)}</div>` : ''}
  </div>

  <div class="card power-card">
    <div class="card-head">
      <div class="card-title"><span class="ico">⚡</span>实时功率与能效</div>
      <div style="display:flex;align-items:center;gap:12px;">
        <div class="seg">
          ${Object.keys(METRICS).map((k) => `
            <button data-metric="${k}" class="${k === state.metric ? 'active' : ''}">${METRICS[k].label}</button>
          `).join('')}
        </div>
        <span class="live"><i></i>实时采样</span>
      </div>
    </div>
    <div class="power-grid">
      <div>
        <div class="big-label">${metric.label}（当前）</div>
        <div class="big-value">${bigValue}<small>${metric.unit}</small></div>
        <div class="stat-list">
          <div class="stat-row"><span>峰值功率</span><span>${fmt(peak, 1)} W</span></div>
          <div class="stat-row"><span>平均功率</span><span>${fmt(avg, 1)} W</span></div>
          <div class="stat-row"><span>GPU 温度</span><span>${fmt(tempNow)} °C</span></div>
          <div class="stat-row"><span>SoC 最高温</span><span>${fmt(socNow, 1)} °C</span></div>
        </div>
      </div>
      <div class="chart-wrap"><canvas id="mainChart"></canvas></div>
    </div>
  </div>

  <div class="card">
    <div class="card-head">
      <div class="card-title">推理显卡</div>
      <div class="card-sub">${gpus.length} GPU · 点击行展开详情</div>
    </div>
    <table>
      <thead>
        <tr>
          <th>显卡</th>
          <th class="num">功耗</th>
          <th class="num">温度</th>
          <th>显存 / 统一内存</th>
          <th class="num"></th>
        </tr>
      </thead>
      <tbody>
        ${gpus.length
          ? gpus.map((g) => gpuRowHtml(n.host, g, memPct, mem)).join('')
          : '<tr><td colspan="5" class="gpu-sub">未检测到 GPU</td></tr>'}
      </tbody>
    </table>
  </div>

  <div class="card">
    <div class="card-head">
      <div class="card-title">内存与散热</div>
      <div class="card-sub">统一内存 · 风扇 · SoC 温度区</div>
    </div>
    <div class="bar-cell" style="margin-bottom:16px;">
      <div class="bar ${barClass(memPct)}" style="flex:1;"><i style="width:${widthPct(memPct)}%"></i></div>
      <span class="pct">${fmt(memPct)}%</span>
    </div>
    <div class="gpu-sub" style="margin-bottom:16px;">
      已用 ${gb(mem.used_kb)} GB / 总计 ${gb(mem.total_kb)} GB（GB10 为统一内存，显存与系统内存共用）
    </div>
    <table>
      <thead><tr><th>风扇</th><th class="num">转速</th></tr></thead>
      <tbody>${fanRows}</tbody>
    </table>
    <table style="margin-top:14px;">
      <thead><tr><th>SoC 温度区</th><th class="num">温度</th></tr></thead>
      <tbody>${socRows}</tbody>
    </table>
  </div>`;

  const sel = s[state.metric];
  drawChart($('mainChart'), seriesTs(sel), seriesValues(sel), {
    color: metric.color,
    digits: metric.digits,
    min0: state.metric !== 'temp',
  });
}

/* ---------------- 顶栏与导航 ---------------- */

function renderTopbar() {
  const total = state.nodes.reduce((sum, n) => {
    const p = gpuPowerSum(n.latest);
    return sum + (p === null ? 0 : p);
  }, 0);
  $('pillTotal').textContent = state.nodes.length ? `${total.toFixed(1)} W` : '— W';

  const newest = state.nodes.reduce((acc, n) => Math.max(acc, n.last_ok || 0), 0);
  $('pillUpdated').textContent = newest ? '更新于 ' + clockText(newest) : '—';

  const dot = $('selDot');
  if (state.view === 'detail' && state.detail) {
    dot.className = 'dot ' + (state.detail.online ? 'on' : 'off');
  } else {
    dot.className = 'dot ' + (state.nodes.some((n) => n.online) ? 'on' : 'off');
  }

  $('pageTitle').textContent = state.view === 'detail' ? '性能与能效' : '全部节点';
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.nav === state.view);
  });
}

function render() {
  renderTopbar();
  if (state.view === 'detail') renderDetail();
  else renderOverview();
}

function buildSelector(names) {
  const sel = $('nodeSelect');
  sel.innerHTML = names.map((h) => `<option value="${escapeHtml(h)}">${escapeHtml(h)}</option>`).join('');
  sel.value = state.host || names[0] || '';
}

function setView(view, host) {
  state.view = view;
  if (host) state.host = host;
  if (view === 'detail' && !state.host && state.nodeNames.length) {
    state.host = state.nodeNames[0];
  }
  state.detail = null;
  $('nodeSelect').value = state.host || '';
  location.hash = view === 'detail' ? '#/node/' + encodeURIComponent(state.host) : '#/';
  refresh();
}

function readHash() {
  const m = location.hash.match(/^#\/node\/(.+)$/);
  if (m) {
    state.view = 'detail';
    state.host = decodeURIComponent(m[1]);
  } else {
    state.view = 'overview';
  }
}

/* ---------------- 数据刷新 ---------------- */

async function refresh() {
  try {
    state.nodes = await getJSON('/api/nodes');
    if (state.view === 'detail' && state.host) {
      state.detail = await getJSON(
        '/api/node/' + encodeURIComponent(state.host) + '?seconds=' + state.range
      );
    }
    render();
  } catch (err) {
    $('pillUpdated').textContent = '连接失败';
  }
}

/* ---------------- 事件绑定 ---------------- */

document.addEventListener('click', (ev) => {
  const card = ev.target.closest('.node-card');
  if (card) {
    setView('detail', card.dataset.host);
    return;
  }

  const nav = ev.target.closest('.nav-btn');
  if (nav) {
    setView(nav.dataset.nav);
    return;
  }

  const metricBtn = ev.target.closest('[data-metric]');
  if (metricBtn) {
    state.metric = metricBtn.dataset.metric;
    render();
    return;
  }

  const gpuRow = ev.target.closest('.gpu-row');
  if (gpuRow) {
    const key = gpuRow.dataset.gpu;
    state.expanded[key] = !state.expanded[key];
    render();
  }
});

$('nodeSelect').addEventListener('change', (ev) => {
  setView('detail', ev.target.value);
});

window.addEventListener('hashchange', () => {
  readHash();
  $('nodeSelect').value = state.host || '';
  refresh();
});

window.addEventListener('resize', () => render());

/* ---------------- 启动 ---------------- */

(async function init() {
  readHash();
  try {
    const cfg = await getJSON('/api/config');
    state.nodeNames = cfg.nodes || [];
    state.netdataUrl = cfg.netdata_url || '';
    $('pillPoll').textContent = '每 ' + (cfg.poll || 2) + ' 秒';
    buildSelector(state.nodeNames);
  } catch (err) {
    state.nodeNames = [];
  }
  refresh();
  setInterval(refresh, 2000);
})();
