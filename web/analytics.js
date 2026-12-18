/* v261209 · 知识分析：全量条目结构与缺口（只读）。
 *
 * 数据走 /api/analytics（磁盘扫描，不是派生索引——本机索引只覆盖 50/293），
 * 筛选与聚合全在前端做，293 条量级下切筛选不产生请求。
 *
 * 与概览页的分工：概览看节奏（待办/热力图/近期），这里看结构（类型/项目/标签/缺口）。
 * 图表不引第三方库：环图用 conic-gradient，趋势柱与排行条用 div 宽度。
 */
(() => {
  'use strict';

  const ID = 'analytics';
  const KIND_COLOR = {
    note: '#0c9da2', experiment: '#a76b1f', journal: '#3b82f6', summary: '#4a7c9b',
    idea: '#8b5cf6', literature: '#307960', milestone: '#c2703d',
  };
  const KIND_ORDER = ['note', 'experiment', 'journal', 'summary', 'idea', 'literature', 'milestone'];
  const FALLBACK = '#7d8b90';
  const NONE = '\u2205'; // 筛选里代表「未归属任何项目」

  let DATA = null;          // { entries, projects, index, generated }
  let FILTER = { from: 'all', kind: '', project: '', tag: '' };
  let BUSY = false;

  /* ---------------------------------------------------------------- 工具 */

  function colorOf(kind) {
    return KIND_COLOR[kind] || FALLBACK;
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  async function api(url) {
    const res = await (window.erwFetch || fetch)(url, { headers: { 'Content-Type': 'application/json' } });
    let body = {};
    try { body = await res.json(); } catch { /* 非 JSON 响应按错误处理 */ }
    if (!res.ok) throw new Error(body.message || body.error || `HTTP ${res.status}`);
    return body;
  }

  function dayOf(entry) {
    const raw = String(entry.updated || entry.created || '');
    return raw.length >= 10 ? raw.slice(0, 10) : '';
  }

  function shortDate(raw) {
    return raw && raw.length >= 10 ? raw.slice(0, 10) : '—';
  }

  function stripPrefix(title) {
    const text = String(title || '');
    const cut = text.indexOf('-');
    if (cut > 0 && cut <= 4 && /^(知识|实验|日志|总结|灵感|文献|里程碑)$/.test(text.slice(0, cut))) {
      return text.slice(cut + 1).replace(/^-/, '');
    }
    return text;
  }

  /* ---------------------------------------------------------- 筛选与聚合 */

  function filtered() {
    if (!DATA) return [];
    const today = new Date();
    let since = '';
    if (FILTER.from === '30d') {
      const d = new Date(today.getTime() - 29 * 86400000);
      since = d.toISOString().slice(0, 10);
    } else if (FILTER.from === '90d') {
      const d = new Date(today.getTime() - 89 * 86400000);
      since = d.toISOString().slice(0, 10);
    } else if (FILTER.from === 'year') {
      since = `${today.getFullYear()}-01-01`;
    }
    return DATA.entries.filter(entry => {
      if (FILTER.kind && entry.kind !== FILTER.kind) return false;
      if (FILTER.project === NONE) {
        if (entry.projects.length) return false;
      } else if (FILTER.project && !entry.projects.includes(FILTER.project)) {
        return false;
      }
      if (FILTER.tag && !entry.tags.includes(FILTER.tag)) return false;
      if (since && dayOf(entry) < since) return false;
      return true;
    });
  }

  function aggregate(rows) {
    const kinds = new Map();
    const projects = new Map();
    const tags = new Map();
    const months = new Map();
    const matrix = new Map();
    let assigned = 0, tagged = 0, summary = 0, updated30 = 0, stale = 0;
    const now = Date.now();
    const monthKeys = [];
    {
      const d = new Date();
      d.setDate(1);
      for (let i = 11; i >= 0; i -= 1) {
        const m = new Date(d.getFullYear(), d.getMonth() - i, 1);
        const key = `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, '0')}`;
        monthKeys.push(key);
        months.set(key, 0);
      }
    }
    for (const entry of rows) {
      kinds.set(entry.kind, (kinds.get(entry.kind) || 0) + 1);
      for (const name of entry.projects) projects.set(name, (projects.get(name) || 0) + 1);
      for (const tag of entry.tags) tags.set(tag, (tags.get(tag) || 0) + 1);
      if (entry.projects.length) assigned += 1;
      if (entry.tags.length) tagged += 1;
      if (String(entry.excerpt || '').trim().length >= 12) summary += 1;
      const day = dayOf(entry);
      if (day) {
        const key = day.slice(0, 7);
        if (months.has(key)) months.set(key, months.get(key) + 1);
        const age = (now - new Date(`${day}T00:00:00`).getTime()) / 86400000;
        if (age <= 30) updated30 += 1;
        if (age > 90) stale += 1;
      }
      for (const name of entry.projects) {
        const bucket = matrix.get(name) || new Map();
        bucket.set(entry.kind, (bucket.get(entry.kind) || 0) + 1);
        matrix.set(name, bucket);
      }
    }
    return {
      rows,
      kinds: [...kinds.entries()].sort((a, b) => b[1] - a[1]),
      projects: [...projects.entries()].sort((a, b) => b[1] - a[1]),
      tags: [...tags.entries()].sort((a, b) => b[1] - a[1]),
      months: monthKeys.map(key => ({ key, count: months.get(key) || 0 })),
      matrix,
      assigned, tagged, summary, updated30, stale,
      unassigned: rows.length - assigned,
      noTag: rows.length - tagged,
      noSummary: rows.length - summary,
    };
  }

  /* -------------------------------------------------------------- 渲染 */

  function shell() {
    const fromChips = [['all', '全部'], ['30d', '近 30 天'], ['90d', '近 90 天'], ['year', '今年']]
      .map(([key, label]) => `<button type="button" class="an-chip" data-from="${key}">${label}</button>`).join('');
    return `<div class="an-page" id="an-root">
      <div class="an-toolbar">
        <div class="an-filter-group" role="group" aria-label="时间范围">${fromChips}</div>
        <div class="an-filter-group an-filter-kinds" role="group" aria-label="条目类型"><span class="an-filter-label">类型</span><span id="an-kinds"></span></div>
        <div class="an-filter-group" id="an-tag-chip"></div>
        <select id="an-project" class="search-input an-project" aria-label="项目筛选"><option value="">全部项目</option></select>
        <button type="button" class="secondary-btn an-refresh" id="an-refresh">刷新</button>
      </div>
      <div class="an-kpis" id="an-kpis"></div>
      <div class="an-grid an-grid-2">
        <section class="card card-pad an-card">
          <div class="card-head"><div><h3>条目类型分布</h3><p class="an-sub">点图例可按类型筛选</p></div></div>
          <div class="an-donut-row"><div class="an-donut" id="an-donut"><div class="an-donut-hole"><b id="an-donut-total">0</b><span>条目</span></div></div><div class="an-legend" id="an-legend"></div></div>
        </section>
        <section class="card card-pad an-card">
          <div class="card-head"><div><h3>近 12 个月更新</h3><p class="an-sub">按条目 <code>updated</code> 归月</p></div></div>
          <div class="an-bars" id="an-months"></div>
        </section>
      </div>
      <div class="an-grid an-grid-2">
        <section class="card card-pad an-card">
          <div class="card-head"><div><h3>项目规模</h3><p class="an-sub">点条目按项目筛选</p></div></div>
          <div class="an-rank" id="an-projects"></div>
        </section>
        <section class="card card-pad an-card">
          <div class="card-head"><div><h3>标签排行</h3><p class="an-sub">Top 12，点选按标签筛选</p></div></div>
          <div class="an-rank" id="an-tags"></div>
        </section>
      </div>
      <section class="card card-pad an-card">
        <div class="card-head"><div><h3>类型 × 项目矩阵</h3><p class="an-sub">格子深浅表示条目数，空白格为无</p></div></div>
        <div class="an-matrix-wrap" id="an-matrix"></div>
      </section>
      <div class="an-grid an-grid-2">
        <section class="card card-pad an-card">
          <div class="card-head"><div><h3>数据缺口</h3><p class="an-sub">点一项即按该条件筛选</p></div></div>
          <div class="an-gaps" id="an-gaps"></div>
        </section>
        <section class="card card-pad an-card">
          <div class="card-head"><div><h3>最近更新</h3><p class="an-sub">点条目直接打开</p></div></div>
          <div class="an-recent" id="an-recent"></div>
        </section>
      </div>
      <p class="an-foot" id="an-foot"></p>
    </div>`;
  }

  function paint() {
    const root = document.getElementById('an-root');
    if (!root || !DATA) return;
    const rows = filtered();
    const stat = aggregate(rows);

    root.querySelectorAll('[data-from]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.from === FILTER.from);
      btn.setAttribute('aria-pressed', String(btn.dataset.from === FILTER.from));
    });

    // 类型 chips：按全量出现顺序，不随筛选消失
    const kindBox = root.querySelector('#an-kinds');
    if (kindBox) {
      const allKinds = aggregate(DATA.entries).kinds.map(([kind]) => kind);
      const ordered = [...KIND_ORDER.filter(k => allKinds.includes(k)), ...allKinds.filter(k => !KIND_ORDER.includes(k))];
      const labelOf = new Map(DATA.entries.map(entry => [entry.kind, entry.kind_label]));
      kindBox.innerHTML = `<button type="button" class="an-chip ${FILTER.kind ? '' : 'active'}" data-kind="">全部类型</button>` +
        ordered.map(kind => `<button type="button" class="an-chip ${FILTER.kind === kind ? 'active' : ''}" data-kind="${esc(kind)}">` +
          `<i class="an-dot" style="background:${colorOf(kind)}"></i>${esc(labelOf.get(kind) || kind)}</button>`).join('');
    }

    const projectSelect = root.querySelector('#an-project');
    if (projectSelect) {
      const names = aggregate(DATA.entries).projects.map(([name]) => name);
      projectSelect.innerHTML = `<option value="">全部项目</option>` +
        names.map(name => `<option value="${esc(name)}">${esc(name)}</option>`).join('') +
        `<option value="${NONE}">未归属项目</option>`;
      projectSelect.value = FILTER.project;
    }

    const tagBox = root.querySelector('#an-tag-chip');
    if (tagBox) {
      tagBox.innerHTML = FILTER.tag
        ? `<button type="button" class="an-chip active an-chip-tag" data-tag-clear="1" title="清除标签筛选">标签：${esc(FILTER.tag)} ×</button>`
        : '';
    }

    // KPI
    const total = rows.length;
    const rate = total ? Math.round(stat.assigned / total * 100) : 0;
    const kpi = [
      ['条目', total, `${DATA.entries.length} 条全量`],
      ['涉及项目', stat.projects.length, `工作台共 ${DATA.projects.length} 个`],
      ['已归属项目', `${rate}%`, `${stat.assigned} / ${total}`],
      ['近 30 天更新', stat.updated30, '按 updated 计'],
      ['未归属', stat.unassigned, '缺项目归属'],
      ['标签', stat.tags.length, `已打标签 ${stat.tagged} 条`],
    ];
    root.querySelector('#an-kpis').innerHTML = kpi.map(([label, value, note]) =>
      `<section class="card card-pad an-kpi"><b class="an-kpi-value">${esc(value)}</b>` +
      `<span class="an-kpi-label">${esc(label)}</span><span class="an-kpi-note">${esc(note)}</span></section>`).join('');

    // 环图
    const totalAll = Math.max(1, stat.kinds.reduce((sum, [, n]) => sum + n, 0));
    let cursor = 0;
    const stops = [];
    for (const [kind, count] of stat.kinds) {
      const width = count / totalAll * 100;
      stops.push(`${colorOf(kind)} ${cursor.toFixed(2)}% ${(cursor + width).toFixed(2)}%`);
      cursor += width;
    }
    const donut = root.querySelector('#an-donut');
    if (donut) donut.style.background = stops.length ? `conic-gradient(${stops.join(',')})` : 'var(--surface-3)';
    root.querySelector('#an-donut-total').textContent = String(totalAll);
    root.querySelector('#an-legend').innerHTML = stat.kinds.length
      ? stat.kinds.map(([kind, count]) => `<button type="button" class="an-legend-row" data-kind="${esc(kind)}">` +
          `<i class="an-dot" style="background:${colorOf(kind)}"></i><span class="an-legend-name">${esc(kindLabelOf(kind))}</span>` +
          `<b>${count}</b><span class="an-legend-pct">${Math.round(count / totalAll * 100)}%</span></button>`).join('')
      : '<div class="an-empty">当前筛选下没有条目</div>';

    // 月度趋势
    const monthMax = Math.max(1, ...stat.months.map(item => item.count));
    root.querySelector('#an-months').innerHTML = stat.months.map(item =>
      `<div class="an-bar-col" title="${item.key} · ${item.count} 条">` +
      `<span class="an-bar-value">${item.count || ''}</span>` +
      `<i class="an-bar" style="height:${Math.max(2, item.count / monthMax * 100)}%"></i>` +
      `<span class="an-bar-label">${item.key.slice(5)}</span></div>`).join('');

    // 项目 / 标签排行
    root.querySelector('#an-projects').innerHTML = stat.projects.length
      ? stat.projects.slice(0, 12).map(([name, count], index) => rankRow(name, count, stat.projects[0][1], index,
          `data-project="${esc(name)}"`)).join('')
      : '<div class="an-empty">当前筛选下没有带项目归属的条目</div>';
    root.querySelector('#an-tags').innerHTML = stat.tags.length
      ? stat.tags.slice(0, 12).map(([tag, count], index) => rankRow(tag, count, stat.tags[0][1], index,
          `data-tag="${esc(tag)}"`)).join('')
      : '<div class="an-empty">当前筛选下没有标签</div>';

    // 矩阵
    const matrixProjects = stat.projects.slice(0, 8).map(([name]) => name);
    const matrixKinds = stat.kinds.map(([kind]) => kind);
    const cellMax = Math.max(1, ...[...stat.matrix.values()].flatMap(bucket => [...bucket.values()]));
    root.querySelector('#an-matrix').innerHTML = matrixProjects.length
      ? `<table class="an-matrix"><thead><tr><th class="an-matrix-name">项目</th>${matrixKinds.map(kind =>
          `<th title="${esc(kindLabelOf(kind))}"><i class="an-dot" style="background:${colorOf(kind)}"></i>${esc(kindLabelOf(kind))}</th>`).join('')}<th class="an-matrix-sum">合计</th></tr></thead><tbody>` +
          matrixProjects.map(name => {
            const bucket = stat.matrix.get(name) || new Map();
            let sum = 0;
            const cells = matrixKinds.map(kind => {
              const count = bucket.get(kind) || 0;
              sum += count;
              const alpha = count ? 0.16 + 0.5 * (count / cellMax) : 0;
              return `<td class="${count ? '' : 'is-empty'}" style="${count ? `background:rgba(12,157,162,${alpha.toFixed(2)})` : ''}">${count || ''}</td>`;
            }).join('');
            return `<tr><th class="an-matrix-name" title="${esc(name)}">${esc(name)}</th>${cells}<td class="an-matrix-sum">${sum}</td></tr>`;
          }).join('') + '</tbody></table>'
      : '<div class="an-empty">当前筛选下没有可统计的项目</div>';

    // 缺口
    const gaps = [
      ['缺项目归属', stat.unassigned, `project=${NONE}`],
      ['缺标签', stat.noTag, ''],
      ['缺摘要', stat.noSummary, ''],
      ['90 天未更新', stat.stale, ''],
    ];
    root.querySelector('#an-gaps').innerHTML = gaps.map(([label, count]) =>
      `<div class="an-gap-row"><span>${esc(label)}</span><b>${count}</b></div>`).join('') +
      `<p class="an-hint">缺项目归属可点上方「未归属项目」查看；缺标签/摘要建议在条目编辑页补齐。</p>`;

    // 最近更新
    const recent = [...rows].sort((a, b) => (dayOf(b) || '').localeCompare(dayOf(a) || '')).slice(0, 8);
    root.querySelector('#an-recent').innerHTML = recent.length
      ? recent.map(entry => `<button type="button" class="an-recent-row" data-open-kind="${esc(entry.kind)}" data-open-id="${esc(entry.id)}">` +
          `<i class="an-dot" style="background:${colorOf(entry.kind)}"></i>` +
          `<span class="an-recent-title">${esc(stripPrefix(entry.title))}</span>` +
          `<span class="an-recent-meta">${esc(entry.projects[0] || '未归属')} · ${shortDate(dayOf(entry))}</span></button>`).join('')
      : '<div class="an-empty">当前筛选下没有条目</div>';

    // 页脚：数据来源与索引差异
    const indexCount = DATA.index && DATA.index.entries;
    root.querySelector('#an-foot').textContent =
      `全量扫描 ${DATA.entries.length} 条 · 生成于 ${DATA.generated.replace('T', ' ')}` +
      (typeof indexCount === 'number' && indexCount !== DATA.entries.length
        ? ` · 注意：派生索引只有 ${indexCount} 条，部分页面（Agent 检索、概览计数）会偏少`
        : '');
  }

  function kindLabelOf(kind) {
    if (!DATA) return kind;
    const hit = DATA.entries.find(entry => entry.kind === kind);
    return hit ? hit.kind_label : kind;
  }

  function rankRow(name, count, max, index, attrs) {
    return `<button type="button" class="an-rank-row" ${attrs}>` +
      `<span class="an-rank-name" title="${esc(name)}">${esc(name)}</span>` +
      `<span class="an-rank-bar"><i style="width:${Math.max(2, count / Math.max(1, max) * 100)}%"></i></span>` +
      `<b class="an-rank-count">${count}</b></button>`;
  }

  /* -------------------------------------------------------------- 事件 */

  function bind(root) {
    root.addEventListener('click', async event => {
      const chipFrom = event.target.closest('[data-from]');
      if (chipFrom) { FILTER.from = chipFrom.dataset.from; paint(); return; }

      const chipKind = event.target.closest('[data-kind]');
      if (chipKind) { FILTER.kind = chipKind.dataset.kind; paint(); return; }

      const projectRow = event.target.closest('[data-project]');
      if (projectRow) { FILTER.project = projectRow.dataset.project; paint(); return; }

      const tagRow = event.target.closest('[data-tag]');
      if (tagRow) { FILTER.tag = tagRow.dataset.tag; paint(); return; }

      if (event.target.closest('[data-tag-clear]')) { FILTER.tag = ''; paint(); return; }

      const refresh = event.target.closest('#an-refresh');
      if (refresh) { await load(document.getElementById('an-root'), true); return; }

      const open = event.target.closest('[data-open-id]');
      if (open && window.ERWNav) {
        try { await window.ERWNav.open(open.dataset.openKind, open.dataset.openId); }
        catch (err) { console.warn(err); }
      }
    });

    root.addEventListener('change', event => {
      if (event.target.id === 'an-project') { FILTER.project = event.target.value; paint(); }
    });
  }

  async function load(root, force) {
    if (BUSY) return;
    BUSY = true;
    const button = root.querySelector('#an-refresh');
    if (button) { button.disabled = true; button.textContent = '载入中…'; }
    try {
      DATA = await api(`/api/analytics${force ? '?refresh=1' : ''}`);
      paint();
    } catch (err) {
      const kpis = root.querySelector('#an-kpis');
      if (kpis) kpis.innerHTML = `<div class="an-error">知识分析载入失败：${esc(err.message)}</div>`;
    } finally {
      BUSY = false;
      if (button) { button.disabled = false; button.textContent = '刷新'; }
    }
  }

  async function render(main) {
    main.innerHTML = shell();
    bind(main);
    await load(main, false);
  }

  if (!window.ERWPanels) return;
  window.ERWPanels.register({
    id: ID,
    group: 'research',
    before: 'graph',
    label: '知识分析',
    icon: '◔',
    eyebrow: 'KNOWLEDGE ANALYTICS',
    title: '知识分析',
    render,
  });
})();
