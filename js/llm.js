// 货真凭实 · 多模态大模型研判
// 兼容 OpenAI Chat Completions 格式，可接入国内主流多模态模型。
// 把买家图片、商家存档图、取证发现一并交给模型，由模型给出研判、客服话术和申诉要点。
(function () {
  'use strict';

  // 已实测可从网页直接调用（服务端允许跨域）的放在前面
  const PRESETS = [
    { id: 'qwen', name: '阿里云百炼 · 通义千问 VL（推荐）', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-vl-max' },
    { id: 'silicon', name: '硅基流动 · Qwen2.5-VL', base: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-VL-72B-Instruct' },
    { id: 'zhipu', name: '智谱 GLM-4V（需转发服务，网页无法直连）', base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4v-flash' },
    { id: 'ark', name: '火山方舟 · 豆包（需转发服务，网页无法直连）', base: 'https://ark.cn-beijing.volces.com/api/v3', model: '填写推理接入点 ID' },
    { id: 'custom', name: '自定义（OpenAI 兼容）', base: '', model: '' }
  ];

  const KEY = 'hz-llm';
  function load() {
    try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; }
  }
  function save(cfg) { localStorage.setItem(KEY, JSON.stringify(cfg)); }
  function ready() { const c = load(); return !!(c.base && c.key && c.model); }

  const SYSTEM = `你是电商售后风控专家，帮助中小商家判断买家提交的售后图片是否为 AI 生成或篡改的伪造图。
你会收到：买家提交的售后图片、商家的对照图片（发货存档照或店铺商品图，如有）、程序化取证工具的发现。
要求：
1. 仔细观察买家图片：破损、裂纹、污渍的形态是否符合物理规律（光影、透视、材质、边缘过渡），背景与摆放是否与商家对照图片一模一样，是否有 AI 生成常见瑕疵。
2. 结合取证发现综合判断，但不要盲从；证据不足时如实说明。
3. 立场中立：既保护商家免受欺诈，也不冤枉正常维权的消费者。不要建议直接拒绝退款，只建议分流和补充证据。
4. 只输出一个 JSON 对象，不要 Markdown，字段如下：
{"verdict":"一句话结论","risk":0到1的小数（图片为伪造或篡改的可能性）,"points":[{"where":"图中位置","what":"疑点描述"}],"reply":"发给买家的客服回复，礼貌、不指控，口吻像淘宝客服","appeal":"写给平台的申诉要点，一段话，客观陈述证据"}`;

  async function review({ buyerImages, archiveImage, archiveLabel, challenge, findings, order, aftersale }) {
    const cfg = load();
    const content = [];
    content.push({ type: 'text', text: `订单：${order.product}，金额 ¥${order.amount}。售后类型：${aftersale.type}，理由：${aftersale.reason}。` });
    buyerImages.forEach((src, i) => {
      content.push({ type: 'text', text: `买家提交的图片 ${i + 1}：` });
      content.push({ type: 'image_url', image_url: { url: src } });
    });
    if (archiveImage) {
      content.push({ type: 'text', text: `商家的对照图片（${archiveLabel || '发货存档照'}）：` });
      content.push({ type: 'image_url', image_url: { url: archiveImage } });
    }
    content.push({ type: 'text', text: '取证工具的发现：\n' + findings.map((f) => `- [${f.mod}/${f.level}] ${f.title}：${f.detail}`).join('\n') });
    if (challenge) content.push({ type: 'text', text: `如需请买家补充凭证，请在客服回复中请买家把手写"补证码 ${challenge}"和当天日期的纸条放在问题处旁，从正面和侧面各拍一张照片。` });

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 90000);
    let res;
    try {
      res = await fetch(cfg.base.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.key },
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0.2,
          messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content }]
        })
      });
    } catch (e) {
      throw new Error(e.name === 'AbortError' ? '大模型响应超时' : '无法连接大模型服务：该服务可能不允许网页直连，请改用阿里云百炼或硅基流动（' + e.message + '）');
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error(`大模型服务返回 ${res.status}：${t.slice(0, 200)}`);
    }
    const data = await res.json();
    const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    const raw = Array.isArray(text) ? text.map((x) => x.text || '').join('') : String(text || '');
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('大模型未返回有效 JSON');
    const out = JSON.parse(m[0]);
    out.model = cfg.model;
    out.usage = data.usage;
    return out;
  }

  async function test() {
    const cfg = load();
    const res = await fetch(cfg.base.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.key },
      body: JSON.stringify({ model: cfg.model, max_tokens: 16, messages: [{ role: 'user', content: '回复"连接成功"四个字' }] })
    });
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 160)}`);
    const d = await res.json();
    return d.choices[0].message.content;
  }

  window.HZLLM = { PRESETS, load, save, ready, review, test };
})();
