// 货真凭实 · 风险研判
// 把元数据、存档比对、ELA、时间逻辑、买家画像等证据汇总为一组"发现"，
// 每条发现带权重，按 1 - Π(1 - w) 合成风险分。结论只用于分流和举证，不自动拒绝退款。
(function () {
  'use strict';

  const fmt = (d) => {
    if (!d) return '—';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  // "2026-12-12T10:05" 按本地时间解析
  function local(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(s || '');
    return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null;
  }

  const LABEL_TEXT = { 1: '属于人工智能生成合成内容', 2: '可能为人工智能生成合成内容', 3: '疑似为人工智能生成合成内容' };

  // 单张图片的证据
  function imageFindings(img, ctx) {
    const f = [];
    const m = img.meta, cmp = img.compare, e = img.ela;
    const name = img.name;

    // —— 元数据 ——
    if (m.aigc) {
      const lb = String(m.aigc.Label || '');
      f.push({
        mod: '元数据', level: 'high', w: lb === '1' ? 0.97 : lb === '2' ? 0.85 : 0.7,
        title: `检出国标 AIGC 隐式标识：${LABEL_TEXT[lb] || '标签值 ' + lb}`,
        detail: `依据 GB 45438-2025 附录 E，文件元数据中的 AIGC 字段 Label=${lb || '未知'}` +
          (m.aigc.ContentProducer ? `，生成服务提供者编码 ${m.aigc.ContentProducer}` : '') +
          (m.aigc.ProduceID ? `，内容制作编号 ${m.aigc.ProduceID}` : '') + '。该编号可用于向生成服务提供者调取记录。'
      });
    }
    if (m.sdParams) f.push({ mod: '元数据', level: 'high', w: 0.92, title: '含 AI 绘图软件的生成参数', detail: 'PNG 文本块中存在 Stable Diffusion / ComfyUI 等工具写入的提示词或工作流参数。' });
    if (m.aiTools.length) f.push({ mod: '元数据', level: 'high', w: 0.85, title: '元数据中出现 AI 工具特征', detail: '检出关键字：' + m.aiTools.join('、') });
    if (m.c2paAI) f.push({ mod: '元数据', level: 'high', w: 0.9, title: '内容凭证（C2PA）声明含 AI 生成或编辑', detail: '凭证中包含 trainedAlgorithmicMedia 类声明。' });
    else if (m.c2pa) f.push({ mod: '元数据', level: 'mid', w: 0.3, title: '图片带有内容凭证（C2PA）', detail: '说明图片经过支持内容凭证的软件处理，建议用凭证查验工具查看编辑记录。' });

    const hasCamera = m.exif.Make || m.exif.Model;
    const shot = window.HZMeta.exifDate(m.exif.DateTimeOriginal || m.exif.DateTime);
    if (m.format === 'PNG' && !hasCamera) {
      f.push({ mod: '元数据', level: 'mid', w: 0.22, title: 'PNG 格式且无拍摄信息', detail: '手机相机通常直接输出 JPEG 或 HEIC，PNG 多来自截图或编辑软件导出。仅作参考。' });
    } else if (!hasCamera) {
      f.push({ mod: '元数据', level: 'low', w: 0.12, title: '缺少拍摄设备信息', detail: '未发现相机品牌和型号。部分 App 上传时会抹除 EXIF，单独不能说明问题。' });
    } else {
      f.push({ mod: '元数据', level: 'ok', w: 0, title: `拍摄设备：${[m.exif.Make, m.exif.Model].filter(Boolean).join(' ')}`, detail: shot ? '拍摄时间 ' + fmt(shot) : '无拍摄时间' });
    }

    // —— 时间逻辑 ——
    if (shot && ctx.signedAt) {
      if (shot < ctx.shippedAt) {
        f.push({ mod: '时间逻辑', level: 'high', w: 0.8, title: '照片拍摄时间早于商家发货时间', detail: `拍摄于 ${fmt(shot)}，而订单发货时间为 ${fmt(ctx.shippedAt)}，买家不可能在收货前拍到"到货破损"的照片。` });
      } else if (shot < ctx.signedAt) {
        f.push({ mod: '时间逻辑', level: 'high', w: 0.7, title: '照片拍摄时间早于签收时间', detail: `拍摄于 ${fmt(shot)}，物流签收时间为 ${fmt(ctx.signedAt)}。` });
      } else if (ctx.appliedAt && shot > ctx.appliedAt) {
        f.push({ mod: '时间逻辑', level: 'low', w: 0.1, title: '照片拍摄时间晚于售后申请时间', detail: `拍摄于 ${fmt(shot)}，申请时间 ${fmt(ctx.appliedAt)}。可能是买家补拍，仅作参考。` });
      } else {
        f.push({ mod: '时间逻辑', level: 'ok', w: 0, title: '拍摄时间在签收之后、申请之前', detail: '时间顺序合理。' });
      }
    }

    // —— 存档比对 ——
    if (cmp) {
      const same = cmp.alignScore > 0.82 && cmp.median > 0.6;
      const notes = [cmp.crop.full ? '' : '买家图为存档图的局部裁剪', cmp.crop.flip ? '买家图经过水平镜像' : '', cmp.trimmed ? '已自动去除截图边框' : ''].filter(Boolean);
      const where = notes.length ? `（${notes.join('，')}）` : '';
      const ref = cmp.refLabel || '商家发货存档照';
      if (same && cmp.changedBlocks > 0 && cmp.changedRatio < 0.4) {
        f.push({
          mod: '存档比对', level: 'high', w: 0.88,
          title: `与${ref}同源，且有 ${cmp.regions.length} 处局部改动`,
          detail: `整体结构相似度 ${(cmp.alignScore * 100).toFixed(0)}%${where}，背景、摆放角度与${ref}一致，但约 ${(cmp.changedRatio * 100).toFixed(1)}% 的区域不同（热力图红框）。真实的买家实拍不可能与商家图片的取景完全重合，这是"拿商家图片让 AI 改出破损"的典型特征。`
        });
      } else if (same) {
        f.push({ mod: '存档比对', level: 'high', w: 0.8, title: `与${ref}几乎完全一致`, detail: `相似度 ${(cmp.alignScore * 100).toFixed(0)}%${where}，未见改动。买家提交的疑似就是商家自己的图片，无法证明到货状态。` });
      } else if (cmp.alignScore > 0.6) {
        f.push({ mod: '存档比对', level: 'mid', w: 0.3, title: '与商家图片有一定相似', detail: `相似度 ${(cmp.alignScore * 100).toFixed(0)}%。同一商品、相近角度的照片也会相似，建议人工对照。` });
      } else {
        f.push({ mod: '存档比对', level: 'ok', w: 0, title: '与商家图片不同源', detail: `最高相似度 ${(cmp.alignScore * 100).toFixed(0)}%，取景、光线与商家的发货存档和商品图片都不同，符合买家独立拍摄的特征。注意：买家拍下实物后再用 AI 加破损的图片同样不同源，需结合其他证据判断。` });
      }
    } else if (ctx.hasArchive === false) {
      f.push({ mod: '存档比对', level: 'low', w: 0, title: '没有可比对的商家图片', detail: '该订单没有发货存证，商品图库中也没有该商品的图片。建议发货时拍照存证，并把商品主图、详情图加入图库。' });
    }

    // —— ELA（辅助证据，权重低） ——
    if (e && !e.skipped) {
      const sameSrc = cmp && cmp.alignScore > 0.82 && cmp.median > 0.6;
      const regs = sameSrc && cmp.changedBlocks ? cmp.regions : [];
      const ratio = window.HZForensics.regionRatio(e, regs);
      if (!e.isJpeg) {
        f.push({ mod: '像素取证', level: 'low', w: 0, title: '非 JPEG 图片，压缩痕迹分析不适用', detail: '已生成可视化图供人工查看。' });
      } else if (regs.length && ratio >= 2) {
        f.push({ mod: '像素取证', level: 'mid', w: 0.2, title: `改动区域的压缩痕迹是全图平均的 ${ratio.toFixed(1)} 倍`, detail: '误差水平分析显示，存档比对标出的改动区域压缩历史与周围不一致，与比对结论方向相同。ELA 易受边缘和纹理干扰，仅作佐证。' });
      } else if (regs.length) {
        f.push({ mod: '像素取证', level: 'low', w: 0, title: '压缩痕迹未提供额外证据', detail: `改动区域的压缩误差为全图平均的 ${ratio.toFixed(1)} 倍，差异不明显。图片若被整体重新压缩，篡改痕迹会被抹平，这是 ELA 的已知局限，不影响存档比对结论。` });
      } else if (e.clusters > 0) {
        f.push({ mod: '像素取证', level: 'low', w: 0.1, title: `压缩痕迹有 ${e.clusters} 处局部异常`, detail: '误差水平分析发现局部压缩历史不一致（见"压缩痕迹"图中的亮区）。高对比边缘也可能造成误报，请人工查看。' });
      } else {
        f.push({ mod: '像素取证', level: 'ok', w: 0, title: '压缩痕迹未见明显异常', detail: '各区域压缩历史基本一致。' });
      }
    }
    f.forEach((x) => { x.image = name; });
    return f;
  }

  // 订单与买家层面的证据
  function caseFindings(ctx) {
    const f = [];
    const b = ctx.buyer;
    if (ctx.signedAt && ctx.appliedAt) {
      const min = (ctx.appliedAt - ctx.signedAt) / 60000;
      if (min >= 0 && min < 10) f.push({ mod: '时间逻辑', level: 'low', w: 0.06, title: `签收后 ${Math.round(min)} 分钟即申请售后`, detail: '快速申请也可能是正常的开箱即发现问题，仅作参考。' });
      if (min < 0) f.push({ mod: '时间逻辑', level: 'mid', w: 0.35, title: '在物流签收之前就以"到货破损"申请售后', detail: `申请 ${fmt(ctx.appliedAt)}，签收 ${fmt(ctx.signedAt)}。` });
    }
    if (b) {
      const rate = b.orders90 ? b.refunds90 / b.orders90 : 0;
      if (b.refunds90 >= 5 && rate >= 0.4) {
        f.push({ mod: '买家画像', level: 'mid', w: 0.3, title: `近 90 天售后 ${b.refunds90} 次，占订单 ${(rate * 100).toFixed(0)}%`, detail: '售后频率明显偏高。画像只用于辅助排序，不能单独作为拒绝理由。' });
      } else if (b.refunds90 >= 3) {
        f.push({ mod: '买家画像', level: 'low', w: 0.1, title: `近 90 天售后 ${b.refunds90} 次`, detail: '略高于一般水平，仅作参考。' });
      } else {
        f.push({ mod: '买家画像', level: 'ok', w: 0, title: `近 90 天售后 ${b.refunds90 || 0} 次`, detail: '售后记录正常。' });
      }
    }
    return f;
  }

  function score(findings) {
    const p = findings.reduce((acc, x) => acc * (1 - (x.w || 0)), 1);
    const s = 1 - p;
    const level = s >= 0.8 ? 'high' : s >= 0.45 ? 'mid' : 'low';
    return {
      score: s, level,
      label: { high: '高风险', mid: '中风险', low: '低风险' }[level],
      action: { high: '转人工复核', mid: '请买家补充凭证', low: '建议正常处理' }[level],
      advice: {
        high: '证据显示图片很可能经过 AI 生成或篡改。建议暂缓同意仅退款，礼貌请买家补充连续开箱视频，同时用下方申诉材料向平台申请人工复核。',
        mid: '存在疑点，但不足以下结论。建议请买家补充破损处近景照片或开箱视频后再处理。',
        low: '未发现伪造迹象，建议按正常售后流程处理，维护店铺口碑。'
      }[level]
    };
  }

  // —— 无大模型时的模板 ——
  function replyTemplate(c, r) {
    if (r.level === 'low') {
      return `亲，非常抱歉给您带来不好的体验！我们已经收到您的反馈，${c.type === '仅退款' ? '马上为您办理退款' : '马上为您安排退货退款，运费由我们承担'}。如果还有其他问题，随时联系我们～`;
    }
    const code = c.challenge ? `\n2. 在问题处旁边放一张手写"补证码 ${c.challenge}"和今天日期的纸条，从正面和侧面各拍一张照片；` : '\n2. 问题处的近景照片 2～3 张，最好带上快递面单一起入镜；';
    return `亲，非常抱歉商品让您不满意！为了尽快帮您处理、同时向快递公司追责，麻烦您补充：\n1. 一段从快递外包装到商品问题处的连续开箱视频（请不要剪辑）；${code}\n收到后我们会第一时间为您处理，给您添麻烦了！`;
  }

  // evidence：本单发货存档及与买家图同源的商家图片 [{ label, name, savedAt, sha256 }]
  function appealTemplate(c, order, r, findings, evidence) {
    const key = findings.filter((x) => x.level === 'high' || x.level === 'mid');
    const aigc = findings.some((x) => /AIGC/.test(x.title));
    const lines = [];
    lines.push('售后申诉说明');
    lines.push('');
    lines.push('一、基本信息');
    lines.push(`订单号：${order.id}　售后单号：${c.id}　商品：${order.product}　金额：¥${order.amount}`);
    lines.push(`买家：${c.buyer}　售后类型：${c.type}　申请理由：${c.reason}`);
    lines.push(`发货时间：${fmt(local(order.shippedAt))}　签收时间：${fmt(local(order.signedAt))}　申请时间：${fmt(local(c.appliedAt))}`);
    lines.push('');
    lines.push('二、事实经过');
    lines.push(`本店于 ${fmt(local(order.shippedAt))} 发货${order.archive && order.archive.length ? '，发货前已对商品完好状态拍照存证' : ''}。买家签收后以"${c.reason}"为由申请${c.type}，并提交图片 ${c.images.length} 张。经本店核查，买家提交的图片存在以下疑点，可能并非商品到货时的真实状态。`);
    lines.push('');
    lines.push('三、核查发现');
    key.forEach((x, i) => lines.push(`${i + 1}. 【${x.mod}】${x.title}。${x.detail}`));
    lines.push('');
    lines.push('四、证据清单');
    evidence.forEach((a, i) => lines.push(`${i + 1}. ${a.label}「${a.name}」，存证时间 ${a.savedAt}，SHA-256：${a.sha256}`));
    lines.push(`${evidence.length + 1}. 买家提交图片与上述商家图片的比对热力图、误差水平分析图（见附件鉴定报告）`);
    lines.push(`${evidence.length + 2}. 物流轨迹及签收记录`);
    lines.push('');
    lines.push('五、申诉请求');
    lines.push('1. 请平台暂缓执行该笔退款，转人工复核；');
    lines.push(c.challenge ? `2. 请平台要求买家提供未经剪辑的连续开箱视频，以及放有手写"补证码 ${c.challenge}"和当天日期纸条的多角度实物照片；` : '2. 请平台要求买家提供未经剪辑的连续开箱视频及带快递面单的实物照片；');
    lines.push('3. 如核实买家提交的是伪造图片，请驳回其售后申请，并按平台规则处理。');
    lines.push('');
    lines.push('六、依据');
    lines.push('1. 《中华人民共和国民法典》第一百四十八条：一方以欺诈手段，使对方在违背真实意思的情况下实施的民事法律行为，受欺诈方有权请求人民法院或者仲裁机构予以撤销。');
    if (aigc) lines.push('2. 《人工智能生成合成内容标识办法》及强制性国家标准 GB 45438-2025：涉案图片文件元数据中含有 AIGC 隐式标识，表明其属于人工智能生成合成内容。');
    lines.push(`${aigc ? 3 : 2}. 若查实系故意伪造图片骗取退款且数额较大，可能涉嫌《中华人民共和国刑法》第二百六十六条规定的诈骗罪，本店保留向公安机关报案的权利。`);
    lines.push('');
    lines.push('本店尊重并保障消费者的合法权益。如经复核确属商品质量问题，本店将立即退款并致歉。');
    return lines.join('\n');
  }

  window.HZRisk = { imageFindings, caseFindings, score, replyTemplate, appealTemplate, local, fmt };
})();
