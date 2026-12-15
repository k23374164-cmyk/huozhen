// 货真凭实 · 界面与流程
{
  const $ = (s) => document.querySelector(s);
  const R = window.HZRisk, M = window.HZMeta, F = window.HZForensics, L = window.HZLLM;
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pct = (x) => Math.round(x * 100) + '%';

  let state = { orders: {}, cases: [], buyers: {} };
  let selected = null;
  const view = { tab: 'orig', img: 0 };

  // —— 本地存储（IndexedDB） ——
  const dbp = new Promise((resolve) => {
    try {
      const req = indexedDB.open('huozhen', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch (e) { resolve(null); }
  });
  async function persist() {
    const db = await dbp; if (!db) return;
    db.transaction('kv', 'readwrite').objectStore('kv').put(state, 'state');
  }
  async function restore() {
    const db = await dbp; if (!db) return;
    return new Promise((resolve) => {
      const r = db.transaction('kv').objectStore('kv').get('state');
      r.onsuccess = () => { if (r.result) state = r.result; resolve(); };
      r.onerror = () => resolve();
    });
  }

  // —— 工具函数 ——
  function toast(msg) {
    const t = document.createElement('div');
    t.className = 'toast'; t.textContent = msg; t.setAttribute('role', 'status');
    document.body.appendChild(t); setTimeout(() => t.remove(), 2200);
  }
  function nowInput(d = new Date()) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function readFile(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsDataURL(file);
    });
  }
  function toBuffer(dataURL) {
    const bin = atob(dataURL.split(',')[1]);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8.buffer;
  }
  const level = (c) => (c.result ? c.result.score.level : 'none');
  function stamp(d = new Date()) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  }
  function download(name, text) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  // 只接受图片的 data URL，防止导入的文件把其他内容塞进 <img src>
  const isImg = (v) => typeof v === 'string' && /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i.test(v);
  const hostOf = (u) => { try { return new URL(u).host; } catch (e) { return ''; } };

  // —— 研判流程 ——
  async function analyze(c) {
    const order = state.orders[c.orderId];
    const buyer = state.buyers[c.buyer];
    const ctx = {
      shippedAt: R.local(order.shippedAt), signedAt: R.local(order.signedAt), appliedAt: R.local(c.appliedAt),
      buyer, hasArchive: order.archive.length > 0
    };
    const images = [];
    let findings = [];
    for (const im of c.images) {
      const meta = M.parse(toBuffer(im.src));
      let best = null;
      for (const a of order.archive) {
        const cmp = await F.compare(im.src, a.src);
        if (!best || cmp.alignScore > best.alignScore) { best = cmp; best.archive = a.name; }
      }
      const ela = await F.ela(im.src, meta.format === 'JPEG');
      const one = { name: im.name, meta, compare: best, ela };
      findings = findings.concat(R.imageFindings(one, ctx));
      // 只有与存档同源时，逐块差异才有意义；不同源的照片不画热力图，避免误导
      const same = best && best.alignScore > 0.82 && best.median > 0.6;
      images.push({ name: im.name, format: meta.format, heatmap: same ? best.heatmap : null, similarity: best ? best.alignScore : null, archive: best && best.archive, ela: ela.image, exif: meta.exif });
    }
    findings = findings.concat(R.caseFindings(ctx));
    // 多图时同一发现只保留一次
    const seen = new Set();
    findings = findings.filter((f) => { const k = f.mod + f.title; if (seen.has(k)) return false; seen.add(k); return true; });
    const score = R.score(findings);
    c.result = {
      at: nowInput(), findings, score, images,
      reply: R.replyTemplate(c, score),
      appeal: R.appealTemplate(c, order, score, findings, order.archive),
      ai: null
    };
    c.status = score.action;
    await persist();
  }

  async function runAI(c) {
    const order = state.orders[c.orderId];
    const buyerImages = await Promise.all(c.images.map((im) => F.thumb(im.src)));
    const archiveName = c.result.images[0] && c.result.images[0].archive;
    const arch = order.archive.find((a) => a.name === archiveName) || order.archive[0];
    const archiveImage = arch ? await F.thumb(arch.src) : null;
    const base = c.result.findings.filter((f) => f.mod !== 'AI 研判');
    const out = await L.review({ buyerImages, archiveImage, findings: base, order, aftersale: c });
    out.at = nowInput().replace('T', ' ');
    out.host = hostOf(L.load().base);
    applyAI(c, out);
    await persist();
  }

  // 把大模型结果并入研判：实时研判和实测记录共用同一套规则
  function applyAI(c, out) {
    const order = state.orders[c.orderId];
    const base = c.result.findings.filter((f) => f.mod !== 'AI 研判');
    const risk = Math.max(0, Math.min(1, Number(out.risk) || 0));
    const fAI = {
      mod: 'AI 研判', level: risk >= 0.7 ? 'high' : risk >= 0.4 ? 'mid' : 'ok', w: risk >= 0.4 ? risk * 0.6 : 0,
      title: out.verdict || '大模型已完成研判',
      detail: `模型 ${out.model} 判断图片为伪造或篡改的可能性约 ${pct(risk)}${out.recorded ? `（${out.at} 实测记录）` : ''}。`
    };
    c.result.findings = [fAI].concat(base);
    c.result.score = R.score(c.result.findings);
    c.result.ai = out;
    if (out.reply) c.result.reply = out.reply;
    c.result.appeal = R.appealTemplate(c, order, c.result.score, c.result.findings, order.archive)
      .replace('三、核查发现\n', '三、核查发现\n综合研判：' + (out.appeal || out.verdict || '') + '\n');
    c.status = c.result.score.action;
  }

  // 导出研判记录：只含模型输出，不含 API Key
  async function exportAI(c) {
    const ai = c.result.ai;
    const rec = {
      type: 'huozhen-ai-record', version: 1, caseId: c.id,
      imageSha256: await M.sha256(toBuffer(c.images[0].src)),
      at: ai.at || c.result.at.replace('T', ' '), model: ai.model, host: ai.host || '',
      verdict: ai.verdict, risk: ai.risk, points: ai.points, reply: ai.reply, appeal: ai.appeal, usage: ai.usage || null
    };
    download(`huozhen-ai-record_${c.id}_${stamp()}.json`, JSON.stringify(rec, null, 2));
    toast('已导出研判记录（不含 API Key）');
  }

  // —— 渲染：工作台 ——
  function renderStats() {
    const n = (lv) => state.cases.filter((c) => level(c) === lv).length;
    const items = [['售后单', state.cases.length, ''], ['高风险', n('high'), 'h'], ['中风险', n('mid'), ''], ['低风险', n('low'), '']];
    $('#stats').innerHTML = items.map(([k, v, cls]) => `<div class="${cls}"><b>${v}</b><span>${k}</span></div>`).join('');
    $('#llm-state').textContent = L.ready() ? '已接入大模型：' + L.load().model : '未接入大模型：取证照常可用，话术使用模板';
  }

  function renderQueue() {
    const rows = state.cases.slice().sort((a, b) => (b.appliedAt > a.appliedAt ? 1 : -1));
    const tb = $('#queue tbody');
    if (!rows.length) {
      tb.innerHTML = `<tr><td colspan="7" class="empty">还没有售后单。点击"载入演示案例"看看效果，或者先到"发货存证"登记订单。</td></tr>`;
      return;
    }
    tb.innerHTML = rows.map((c) => {
      const o = state.orders[c.orderId] || {};
      const lv = level(c);
      const s = c.result ? c.result.score : null;
      return `<tr tabindex="0" data-id="${esc(c.id)}" class="${c.id === selected ? 'sel' : ''}">
        <td data-l="售后单"><b>${esc(c.id)}</b></td>
        <td data-l="商品">${esc(o.product)}<small>${esc(o.id)} · ¥${esc(o.amount)}</small></td>
        <td data-l="买家">${esc(c.buyer)}</td>
        <td data-l="类型">${esc(c.type)}<small>${esc(c.reason)}</small></td>
        <td data-l="申请时间">${esc(c.appliedAt.replace('T', ' '))}</td>
        <td data-l="风险">${s ? `<span class="badge b-${lv}">${s.label} ${pct(s.score)}</span>` : c.busy ? '<span class="badge b-none">研判中…</span>' : '<span class="badge b-none">待研判</span>'}</td>
        <td data-l="处置建议">${s ? esc(s.action) : '—'}</td></tr>`;
    }).join('');
  }

  function findingsHtml(fs) {
    const order = { high: 0, mid: 1, low: 2, ok: 3 };
    return '<ul class="finds">' + fs.slice().sort((a, b) => order[a.level] - order[b.level] || b.w - a.w).map((f) =>
      `<li class="${f.level}"><span class="mod">${esc(f.mod)}</span><div><span class="badge b-${f.level}" style="margin-right:6px">${{ high: '高', mid: '中', low: '低', ok: '正常' }[f.level]}</span><b>${esc(f.title)}</b><p>${esc(f.detail)}</p></div></li>`).join('') + '</ul>';
  }

  function viewerHtml(c) {
    const r = c.result;
    const im = c.images[view.img] || c.images[0];
    const ri = r && r.images[view.img];
    const order = state.orders[c.orderId];
    const arch = order.archive.find((a) => ri && a.name === ri.archive) || order.archive[0];
    const tabs = [['orig', '买家原图'], ['heat', '比对热力图'], ['ela', '压缩痕迹'], ['arch', '发货存档']];
    let src = im.src, cap = `买家提交：${im.name}`;
    if (view.tab === 'heat' && ri && ri.heatmap) { src = ri.heatmap; cap = '与发货存档逐块比对：红色为与存档不一致的区域，白框为连成片的改动区。'; }
    else if (view.tab === 'heat' && ri && ri.similarity != null) { cap = `与发货存档不同源（整体相似度 ${pct(Math.max(0, ri.similarity))}），取景和光线都不同，不存在"拿商家图改出破损"的特征，无需逐块比对。`; }
    else if (view.tab === 'heat') { cap = '该订单没有发货存证，无法比对。'; }
    if (view.tab === 'ela' && ri) { src = ri.ela; cap = '误差水平分析：亮度越高，说明该处压缩历史与周围越不一致。被修改过的区域通常更亮。'; }
    if (view.tab === 'arch' && arch) { src = arch.src; cap = `发货存档：${arch.name} · 存证于 ${arch.savedAt}`; }
    return `<div class="tabs" role="tablist">${tabs.map(([k, t]) =>
      `<button role="tab" id="tab-${k}" data-tab="${k}" aria-selected="${view.tab === k}">${t}</button>`).join('')}</div>
      <div class="shot"><img src="${src}" alt="${esc(cap)}"></div><div class="cap">${esc(cap)}</div>
      ${c.images.length > 1 ? `<div class="thumbs">${c.images.map((x, i) => `<button data-img="${i}" aria-pressed="${i === view.img}" aria-label="第 ${i + 1} 张"><img src="${x.src}" alt=""></button>`).join('')}</div>` : ''}`;
  }

  function renderDetail() {
    const c = state.cases.find((x) => x.id === selected);
    const box = $('#detail');
    if (!c) { box.innerHTML = ''; return; }
    const o = state.orders[c.orderId];
    const r = c.result;
    if (!r) {
      box.innerHTML = `<div class="panel" style="margin-top:24px">${c.busy ? '正在研判…' : '<button class="btn primary" id="btn-run">开始研判</button>'}</div>`;
      return;
    }
    const s = r.score;
    const ai = r.ai;
    box.innerHTML = `<div class="detail">
      <div>
        <div class="verdict ${s.level}">
          <div class="big">${pct(s.score)}</div>
          <h2>${s.label} · ${esc(s.action)}</h2>
          <div style="color:var(--${s.level === 'high' ? 'brick' : s.level === 'mid' ? 'amber' : 'ok'})"><div class="meter"><i style="width:${pct(s.score)}"></i></div></div>
        </div>
        <p style="margin-top:0">${esc(s.advice)}</p>
        <p class="muted">${esc(c.id)} · ${esc(o.product)} · ¥${esc(o.amount)} · 买家 ${esc(c.buyer)} · 发货 ${esc(o.shippedAt.replace('T', ' '))} · 签收 ${esc((o.signedAt || '—').replace('T', ' '))}</p>
        ${viewerHtml(c)}
      </div>
      <div>
        <div class="copyrow" style="margin-top:0"><h3>证据与发现</h3>
          <button class="btn" id="btn-ai" ${L.ready() ? '' : 'disabled title="请先在大模型设置中接入"'}>${ai ? '重新 AI 研判' : 'AI 研判'}</button></div>
        ${ai ? `<div class="ai"><b>大模型研判${ai.recorded ? '（实测记录）' : ''}：${esc(ai.verdict)}</b>
          ${Array.isArray(ai.points) && ai.points.length ? `<ol>${ai.points.map((p) => `<li><b>${esc(p.where)}</b>：${esc(p.what)}</li>`).join('')}</ol>` : ''}
          <div class="copyrow" style="margin:8px 0 0"><div class="note">${ai.recorded
            ? `这是 ${esc(ai.at)} 使用 ${esc(ai.model)} 对本案例真实运行的输出，原样展示。接入大模型后，点击"重新 AI 研判"可实时运行。`
            : `模型：${esc(ai.model)}${ai.at ? ' · ' + esc(ai.at) : ''}`}</div>
          ${ai.recorded ? '' : '<button class="btn" id="btn-ai-export">导出研判记录</button>'}</div></div>`
          : `<p class="note">${L.ready() ? '点击"AI 研判"，让多模态大模型查看图片细节并复核下列发现。' : '接入多模态大模型后，可让 AI 查看图片细节并综合研判。'}</p>`}
        ${findingsHtml(r.findings)}
        <div class="copyrow"><h3>客服回复${ai ? '（AI 撰写）' : '（模板）'}</h3><button class="btn" data-copy="reply">复制</button></div>
        <textarea id="t-reply" style="min-height:150px">${esc(r.reply)}</textarea>
        <div class="copyrow"><h3>平台申诉材料</h3><div class="row"><button class="btn" data-copy="appeal">复制</button><button class="btn primary" id="btn-report">导出鉴定报告</button></div></div>
        <textarea id="t-appeal" style="min-height:320px">${esc(r.appeal)}</textarea>
        <p class="note">申诉材料中的法律条文为通用参考，正式使用前建议由专业人士核对。</p>
      </div></div>`;
  }

  function renderAll() { renderStats(); renderQueue(); renderDetail(); }

  async function process(c, withAI) {
    c.busy = true; renderAll();
    try {
      await analyze(c);
      if (withAI && L.ready()) {
        try { await runAI(c); } catch (e) { toast('AI 研判失败：' + e.message); }
      }
    } catch (e) {
      toast('研判失败：' + e.message);
      console.error(e);
    }
    c.busy = false; renderAll();
  }

  // —— 渲染：发货存证 ——
  function renderArchive() {
    const list = Object.values(state.orders);
    $('#archive-list').innerHTML = list.length ? list.map((o) => `<div class="panel">
      ${o.archive[0] ? `<img src="${o.archive[0].src}" alt="${esc(o.product)}">` : ''}
      <div><b>${esc(o.product)}</b><div class="muted">${esc(o.id)} · ¥${esc(o.amount)} · ${esc(o.buyer)}</div>
      <div class="muted">发货 ${esc(o.shippedAt.replace('T', ' '))}</div>
      ${o.archive.map((a) => `<div class="note" style="margin-top:8px">${esc(a.name)} · 存证于 ${esc(a.savedAt)}<br>SHA-256 <code>${esc(a.sha256)}</code>${a.verified === false ? '<br><b class="warn">指纹核验不一致：这张照片在导出后被改动过</b>' : ''}</div>`).join('')}
      </div></div>`).join('') : '<div class="empty">还没有存证记录。</div>';
  }

  // —— 渲染：设置 ——
  function renderSettings() {
    const cfg = L.load();
    $('#l-preset').innerHTML = L.PRESETS.map((p) => `<option value="${p.id}" ${cfg.preset === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
    $('#l-base').value = cfg.base || L.PRESETS[0].base;
    $('#l-model').value = cfg.model || L.PRESETS[0].model;
    $('#l-key').value = cfg.key || '';
  }

  function show(v) {
    for (const k of ['work', 'archive', 'settings']) {
      $('#view-' + k).classList.toggle('hidden', k !== v);
      $('#nav-' + k).setAttribute('aria-current', String(k === v));
    }
    if (v === 'archive') renderArchive();
    if (v === 'settings') renderSettings();
    if (v === 'work') renderAll();
    window.scrollTo(0, 0);
  }

  // —— 鉴定报告（打印为 PDF） ——
  function report(c) {
    const o = state.orders[c.orderId], r = c.result, s = r.score;
    const ri = r.images[0] || {};
    const arch = o.archive.find((a) => a.name === ri.archive) || o.archive[0];
    $('#report').innerHTML = `<h1>售后图片鉴定报告</h1>
      <p>报告生成：${esc(nowInput().replace('T', ' '))} · 货真凭实 AI 电商售后风控助手</p>
      <p><b>结论：${s.label}（${pct(s.score)}），${esc(s.action)}。</b>${esc(s.advice)}</p>
      <p>${esc(c.id)} · 订单 ${esc(o.id)} · ${esc(o.product)} · ¥${esc(o.amount)} · 买家 ${esc(c.buyer)} · ${esc(c.type)}（${esc(c.reason)}）</p>
      <div class="imgs"><figure><img src="${c.images[0].src}" alt=""><figcaption>买家提交原图</figcaption></figure>
      ${arch ? `<figure><img src="${arch.src}" alt=""><figcaption>发货存档（SHA-256 ${esc(arch.sha256.slice(0, 16))}…）</figcaption></figure>` : ''}</div>
      <div class="imgs">${ri.heatmap ? `<figure><img src="${ri.heatmap}" alt=""><figcaption>存档比对热力图</figcaption></figure>` : ''}
      ${ri.ela ? `<figure><img src="${ri.ela}" alt=""><figcaption>误差水平分析</figcaption></figure>` : ''}</div>
      <h2>证据与发现</h2>${findingsHtml(r.findings)}
      <h2>申诉材料</h2><pre>${esc($('#t-appeal') ? $('#t-appeal').value : r.appeal)}</pre>
      <p>说明：本报告由程序化取证与大模型分析生成，为辅助参考，不构成司法鉴定意见。</p>`;
    $('#report').insertAdjacentHTML('afterbegin', `<div class="row noprint" style="justify-content:flex-end;margin-bottom:12px">
      <span class="muted" style="margin-right:auto">在打印对话框中选择"另存为 PDF"即可保存报告</span>
      <button class="btn primary" id="r-print">打印 / 存为 PDF</button><button class="btn" id="r-close">关闭</button></div>`);
    $('#report').classList.add('open');
    $('#report').scrollTop = 0;
  }
  $('#report').addEventListener('click', (e) => {
    if (e.target.id === 'r-close') $('#report').classList.remove('open');
    if (e.target.id === 'r-print') { try { window.print(); } catch (err) { toast('当前环境不支持打印，请在浏览器中直接打开本工具'); } }
  });

  // —— 演示数据 ——
  async function loadDemo() {
    const S = window.HZ_SAMPLES;
    if (!S) { toast('缺少演示样例文件'); return; }
    const arch = S['archive_shipping.jpg'];
    const hash = await M.sha256(toBuffer(arch));
    const product = '手工红釉陶瓷咖啡杯碟套装';
    const mk = (id, buyer, shipped, signed, savedAt) => ({
      id, product, amount: 128, buyer, shippedAt: shipped, signedAt: signed,
      archive: [{ name: '发货存档_' + id.slice(-4) + '.jpg', src: arch, sha256: hash, savedAt }]
    });
    const orders = [
      mk('DD20261210-0088', '小***鹿', '2026-12-10T15:32', '2026-12-12T10:05', '2026-12-10 15:32'),
      mk('DD20261210-0093', 'j***9', '2026-12-10T16:05', '2026-12-12T14:20', '2026-12-10 16:05'),
      mk('DD20261211-0142', 'w***n', '2026-12-11T11:20', '2026-12-13T18:40', '2026-12-11 11:20')
    ];
    orders.forEach((o) => { state.orders[o.id] = o; });
    Object.assign(state.buyers, {
      '小***鹿': { orders90: 9, refunds90: 6 },
      'j***9': { orders90: 14, refunds90: 8 },
      'w***n': { orders90: 3, refunds90: 0 }
    });
    const cases = [
      { id: 'SH-1201', orderId: 'DD20261210-0088', buyer: '小***鹿', type: '仅退款', reason: '收到时杯子开裂', appliedAt: '2026-12-12T10:11', images: [{ name: '买家图_1201.png', src: S['case1_buyer_aigc.png'] }] },
      { id: 'SH-1202', orderId: 'DD20261210-0093', buyer: 'j***9', type: '仅退款', reason: '杯身和碟子有裂纹', appliedAt: '2026-12-12T14:26', images: [{ name: '买家图_1202.jpg', src: S['case2_buyer_stripped.jpg'] }] },
      { id: 'SH-1203', orderId: 'DD20261211-0142', buyer: 'w***n', type: '退货退款', reason: '釉色比图片暗', appliedAt: '2026-12-13T19:32', images: [{ name: '买家图_1203.jpg', src: S['case3_buyer_real.jpg'] }] }
    ];
    state.cases = state.cases.filter((c) => !cases.some((d) => d.id === c.id)).concat(cases);
    selected = 'SH-1202';
    renderAll();
    for (const c of cases) await process(c, false);
    // 若有对演示案例真实运行过的大模型记录，原样附上（仅当图片指纹一致时）
    for (const rec of window.HZ_AI_RECORDS || []) {
      const c = cases.find((x) => x.id === rec.caseId);
      if (!c || !c.result || (await M.sha256(toBuffer(c.images[0].src))) !== rec.imageSha256) continue;
      applyAI(c, Object.assign({}, rec, { recorded: true }));
    }
    await persist(); renderAll();
    toast('已载入 3 个演示案例（图片与订单均为合成数据）');
  }

  // —— 事件 ——
  document.querySelector('nav').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (b) show(b.dataset.view);
  });
  $('#queue').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    selected = tr.dataset.id; view.tab = 'heat'; view.img = 0;
    renderQueue(); renderDetail();
    $('#detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  $('#queue').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.matches('tr[data-id]')) e.target.click();
  });
  $('#detail').addEventListener('click', async (e) => {
    const c = state.cases.find((x) => x.id === selected);
    if (!c) return;
    const t = e.target.closest('[data-tab]');
    if (t) { view.tab = t.dataset.tab; renderDetail(); return; }
    const im = e.target.closest('[data-img]');
    if (im) { view.img = +im.dataset.img; renderDetail(); return; }
    const cp = e.target.closest('[data-copy]');
    if (cp) {
      const v = $('#t-' + cp.dataset.copy).value;
      try { await navigator.clipboard.writeText(v); toast('已复制'); } catch (err) { $('#t-' + cp.dataset.copy).select(); toast('请按 Ctrl+C 复制'); }
      return;
    }
    if (e.target.id === 'btn-run') { await process(c, true); return; }
    if (e.target.id === 'btn-report') { report(c); return; }
    if (e.target.id === 'btn-ai-export') { await exportAI(c); return; }
    if (e.target.id === 'btn-ai') {
      e.target.disabled = true; e.target.textContent = 'AI 研判中…';
      try { await runAI(c); toast('AI 研判完成'); } catch (err) { toast(err.message); }
      renderAll();
    }
  });
  $('#detail').addEventListener('input', (e) => {
    const c = state.cases.find((x) => x.id === selected);
    if (!c || !c.result) return;
    if (e.target.id === 't-reply') c.result.reply = e.target.value;
    if (e.target.id === 't-appeal') c.result.appeal = e.target.value;
    clearTimeout(window.__hzSave); window.__hzSave = setTimeout(persist, 600);
  });
  $('#btn-demo').addEventListener('click', loadDemo);
  $('#btn-batch').addEventListener('click', async () => {
    const todo = state.cases.filter((c) => !c.result || (L.ready() && !c.result.ai));
    if (!todo.length) { toast('没有待研判的售后单'); return; }
    for (const c of todo) await process(c, true);
    toast(`已完成 ${todo.length} 单研判`);
  });

  // 新建售后单
  $('#btn-new').addEventListener('click', () => {
    const os = Object.values(state.orders);
    if (!os.length) { toast('请先在"发货存证"登记订单'); show('archive'); return; }
    $('#c-order').innerHTML = os.map((o) => `<option value="${esc(o.id)}">${esc(o.id)} · ${esc(o.product)} · ${esc(o.buyer)}</option>`).join('');
    $('#c-time').value = nowInput();
    $('#dlg-case').showModal();
  });
  $('#form-case').addEventListener('submit', async (e) => {
    if (e.submitter && e.submitter.value === 'cancel') return;
    const files = Array.from($('#c-files').files);
    if (!files.length) { e.preventDefault(); toast('请上传买家图片'); return; }
    const o = state.orders[$('#c-order').value];
    const id = 'SH-' + String(Date.now()).slice(-6);
    const images = [];
    for (const f of files) images.push({ name: f.name, src: await readFile(f) });
    state.buyers[o.buyer] = { orders90: +$('#c-o90').value || 0, refunds90: +$('#c-r90').value || 0 };
    const c = { id, orderId: o.id, buyer: o.buyer, type: $('#c-type').value, reason: $('#c-reason').value, appliedAt: $('#c-time').value, images };
    state.cases.push(c);
    selected = id; view.tab = 'heat'; view.img = 0;
    $('#form-case').reset();
    await process(c, true);
  });

  // 发货存证
  $('#o-shipped').value = nowInput();
  $('#form-order').addEventListener('submit', async (e) => {
    e.preventDefault();
    const files = Array.from($('#o-files').files);
    const btn = $('#o-save'); btn.disabled = true; btn.textContent = '计算中…';
    const archive = [];
    for (const f of files) {
      const src = await readFile(f);
      archive.push({ name: f.name, src, sha256: await M.sha256(toBuffer(src)), savedAt: nowInput().replace('T', ' ') });
    }
    const id = $('#o-id').value.trim();
    state.orders[id] = {
      id, product: $('#o-product').value.trim(), amount: +$('#o-amount').value, buyer: $('#o-buyer').value.trim(),
      shippedAt: $('#o-shipped').value, signedAt: $('#o-signed').value, archive
    };
    await persist();
    e.target.reset(); $('#o-shipped').value = nowInput();
    btn.disabled = false; btn.textContent = '计算指纹并存证';
    renderArchive(); toast('已存证 ' + archive.length + ' 张照片');
  });

  // 数据备份
  function exportBackup() {
    const cases = state.cases.map((c) => { const x = Object.assign({}, c); delete x.busy; return x; });
    const data = { type: 'huozhen-backup', version: 1, exportedAt: nowInput().replace('T', ' '), state: { orders: state.orders, buyers: state.buyers, cases } };
    download(`huozhen-backup_${stamp()}.json`, JSON.stringify(data));
    const n = Object.values(state.orders).reduce((k, o) => k + o.archive.length, 0);
    toast(`已导出 ${Object.keys(state.orders).length} 个订单、${n} 张存证照片、${cases.length} 个售后单`);
  }
  // 校验导入的数据结构，丢弃格式不对的条目
  function cleanOrder(o) {
    if (!o || typeof o.id !== 'string' || !Array.isArray(o.archive)) return null;
    const archive = o.archive.filter((a) => a && isImg(a.src) && typeof a.sha256 === 'string');
    return { id: o.id, product: String(o.product || ''), amount: Number(o.amount) || 0, buyer: String(o.buyer || ''),
      shippedAt: String(o.shippedAt || ''), signedAt: String(o.signedAt || ''), archive };
  }
  function cleanCase(c, orders) {
    if (!c || typeof c.id !== 'string' || !orders[c.orderId] || !Array.isArray(c.images)) return null;
    const images = c.images.filter((im) => im && isImg(im.src));
    if (!images.length) return null;
    const x = { id: c.id, orderId: c.orderId, buyer: String(c.buyer || ''), type: String(c.type || ''), reason: String(c.reason || ''),
      appliedAt: String(c.appliedAt || ''), images, status: c.status };
    const r = c.result;
    if (r && r.score && Array.isArray(r.findings) && Array.isArray(r.images)) {
      r.images.forEach((im) => { if (im && !isImg(im.heatmap)) im.heatmap = null; if (im && !isImg(im.ela)) im.ela = null; });
      x.result = r;
    }
    return x;
  }
  async function importBackup(file) {
    let data;
    try { data = JSON.parse(await file.text()); } catch (e) { toast('无法读取：这不是有效的备份文件'); return; }
    if (!data || data.type !== 'huozhen-backup' || !data.state) { toast('这不是货真凭实的备份文件'); return; }
    const orders = {};
    for (const o of Object.values(data.state.orders || {})) { const x = cleanOrder(o); if (x) orders[x.id] = x; }
    let total = 0, bad = 0;
    for (const o of Object.values(orders)) for (const a of o.archive) {
      total++;
      a.verified = (await M.sha256(toBuffer(a.src))) === a.sha256;
      if (!a.verified) bad++;
    }
    const all = Object.assign({}, state.orders, orders);
    const cases = (data.state.cases || []).map((c) => cleanCase(c, all)).filter(Boolean);
    Object.assign(state.orders, orders);
    for (const [k, v] of Object.entries(data.state.buyers || {})) {
      if (v && typeof v === 'object') state.buyers[k] = { orders90: Number(v.orders90) || 0, refunds90: Number(v.refunds90) || 0 };
    }
    const ids = new Set(cases.map((c) => c.id));
    state.cases = state.cases.filter((c) => !ids.has(c.id)).concat(cases);
    if (!selected && state.cases[0]) selected = state.cases[0].id;
    await persist();
    renderArchive(); renderStats();
    const head = `已导入 ${Object.keys(orders).length} 个订单、${cases.length} 个售后单。`;
    toast(bad ? head + `有 ${bad} 张存证照片与指纹不一致，已标记` : head + `${total} 张存证照片指纹核验通过`);
  }
  $('#btn-export').addEventListener('click', exportBackup);
  $('#btn-import').addEventListener('click', () => $('#backup-file').click());
  $('#backup-file').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (f) await importBackup(f);
  });

  // 大模型设置
  $('#l-preset').addEventListener('change', () => {
    const p = L.PRESETS.find((x) => x.id === $('#l-preset').value);
    $('#l-base').value = p.base; $('#l-model').value = p.model;
  });
  const readCfg = () => ({ preset: $('#l-preset').value, base: $('#l-base').value.trim(), model: $('#l-model').value.trim(), key: $('#l-key').value.trim() });
  $('#form-llm').addEventListener('submit', (e) => { e.preventDefault(); L.save(readCfg()); $('#l-msg').textContent = '已保存'; renderStats(); });
  $('#l-test').addEventListener('click', async () => {
    L.save(readCfg()); $('#l-msg').textContent = '连接中…';
    try { $('#l-msg').textContent = '成功：' + await L.test(); } catch (err) { $('#l-msg').textContent = '失败：' + err.message; }
  });

  restore().then(() => {
    if (!selected && state.cases[0]) selected = state.cases[0].id;
    renderAll();
  });
}
