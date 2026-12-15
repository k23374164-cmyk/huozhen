// 用原型自身的取证代码（js/*.js）跑合成评测集，输出指标到 eval/RESULTS.md
// 用法：先运行 python3 eval/make_set.py，再运行 node eval/run.js（需要 Playwright 和 Chromium）
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out');
const items = JSON.parse(fs.readFileSync(path.join(OUT, 'manifest.json'), 'utf8'));
const dataURL = (f) => {
  const ext = path.extname(f).slice(1);
  return `data:image/${ext === 'png' ? 'png' : 'jpeg'};base64,` + fs.readFileSync(path.join(OUT, f)).toString('base64');
};

(async () => {
  const b = await chromium.launch();
  const p = await b.newPage();
  await p.goto('file://' + path.join(ROOT, 'index.html'));
  await p.waitForFunction(() => window.HZForensics && window.HZRisk && window.HZMeta);
  const archives = {};
  const results = [];
  const t0 = Date.now();
  for (const it of items) {
    archives[it.archive] = archives[it.archive] || dataURL(it.archive);
    const r = await p.evaluate(async ([buyer, archive, name]) => {
      const bin = atob(buyer.split(',')[1]); const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const meta = HZMeta.parse(u8.buffer);
      const t = performance.now();
      const cmp = await HZForensics.compare(buyer, archive);
      const ela = await HZForensics.ela(buyer, meta.format === 'JPEG');
      const ms = performance.now() - t;
      // 中性的订单背景：时间顺序正常、买家无售后记录，只看图片本身的证据
      const ctx = { shippedAt: HZRisk.local('2026-12-10T10:00'), signedAt: HZRisk.local('2026-12-12T10:00'), appliedAt: HZRisk.local('2026-12-12T12:00'),
        buyer: { orders90: 5, refunds90: 0 }, hasArchive: true };
      const f = HZRisk.imageFindings({ name, meta, compare: cmp, ela }, ctx).concat(HZRisk.caseFindings(ctx));
      const s = HZRisk.score(f);
      const c = f.find((x) => x.mod === '存档比对');
      return { align: cmp.alignScore, median: cmp.median, changed: cmp.changedBlocks, regions: cmp.regions, score: s.score, level: s.level, cmp: c ? c.title : '', ms };
    }, [dataURL(it.buyer), archives[it.archive], it.buyer]);
    results.push(Object.assign({}, it, r));
  }
  await b.close();
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 1));

  // ———— 指标 ————
  const isChange = (r) => r.cmp.startsWith('与商家发货存档照同源，且有');
  const isSame = (r) => isChange(r) || r.cmp.startsWith('与商家发货存档照几乎完全一致');
  const hit = (r) => {
    if (!r.gt) return false;
    const m = 0.03, [gx, gy, gw, gh] = r.gt;
    return r.regions.some((q) => q.x < gx + gw + m && q.x + q.w > gx - m && q.y < gy + gh + m && q.y + q.h > gy - m);
  };
  const pc = (a, n) => (n ? (100 * a / n).toFixed(1) + '%' : '—');
  const count = (xs, fn) => xs.filter(fn).length;
  const COND = { q90: '重新压缩（质量 90）', q75: '重新压缩（质量 75）', resize: '缩小到 60%', crop: '随机裁剪（每边至多 12%）', color: '调亮度、对比度、饱和度',
    combo: '裁剪 + 缩小 + 压缩（质量 70）', screenshot: '截图（缩小并加上下界面条）', mirror: '水平镜像', rotate: '旋转 4°', persp: '轻微透视变形' };
  const TYPE = { crack: '裂纹', stain: '霉斑 / 污渍', patch: '局部挪移覆盖', regen: '模拟 AI 局部重绘' };
  const T = results.filter((r) => r.kind === 'tampered' && !r.hard);
  const TH = results.filter((r) => r.kind === 'tampered' && r.hard);
  const C = results.filter((r) => r.kind === 'clean' && !r.hard);
  const CH = results.filter((r) => r.kind === 'clean' && r.hard);
  const O = results.filter((r) => r.kind === 'other');
  const RS = results.filter((r) => r.kind === 'reshot');
  const det = count(T, isChange), loc = count(T, (r) => isChange(r) && hit(r));
  const row = (label, xs) => `| ${label} | ${xs.length} | ${pc(count(xs, isChange), xs.length)} | ${pc(count(xs, (r) => isChange(r) && hit(r)), xs.length)} | ${pc(count(xs, (r) => r.level !== 'low'), xs.length)} |`;
  let commit = '';
  try { commit = execSync('git rev-parse --short HEAD', { cwd: ROOT }).toString().trim(); } catch (e) {}
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  const md = [
    '# 合成评测结果',
    '',
    `生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })}　代码版本：${commit}　随机种子：${items[0].seed}　样例数：${results.length}　单张平均耗时：${(ms.reduce((s, x) => s + x, 0) / ms.length).toFixed(0)} ms（存档比对 + 压缩痕迹分析）`,
    '',
    '由 `eval/make_set.py` 生成、`eval/run.js` 运行，直接调用原型的取证代码。图片为合成数据，用于检验存档比对在常见处理下的检出、定位与误报，**不代表真实场景的准确率**。',
    '订单背景按中性设置（时间顺序正常、买家无售后记录），风险分只反映图片本身的证据。',
    '',
    '## 一、主要指标',
    '',
    '| 指标 | 结果 | 说明 |',
    '|---|---|---|',
    `| 篡改检出率 | **${pc(det, T.length)}**（${det}/${T.length}） | 篡改图经常见处理后，被判为"与存档同源且有局部改动" |`,
    `| 定位准确率 | **${pc(loc, det)}**（${loc}/${det}） | 检出的样例中，标出的改动区域与真实篡改位置重合 |`,
    `| 未篡改图误报改动 | **${pc(count(C, isChange), C.length)}**（${count(C, isChange)}/${C.length}） | 只做压缩、缩放、裁剪、调色的存档原图，被误判"有局部改动" |`,
    `| 未篡改图识别为同源 | ${pc(count(C, isSame), C.length)}（${count(C, isSame)}/${C.length}） | 同一张图经处理后仍能认出来源（会提示"买家提交的疑似就是商家图片"） |`,
    `| 不同照片误判同源 | **${pc(count(O, isSame), O.length)}**（${count(O, isSame)}/${O.length}） | 与存档完全无关的照片 |`,
    `| 同一物品换机位重拍误判同源 | **${pc(count(RS, isSame), RS.length)}**（${count(RS, isSame)}/${RS.length}） | 同一辆摩托车由另一台相机拍摄的真实照片（立体视觉数据集） |`,
    '',
    '## 二、按买家侧处理方式',
    '',
    '| 处理方式 | 篡改样例 | 检出 | 检出且定位准确 | 风险为中或高 |',
    '|---|---|---|---|---|',
    ...Object.keys(COND).filter((k) => T.some((r) => r.cond === k)).map((k) => row(COND[k], T.filter((r) => r.cond === k))),
    '',
    '## 三、按篡改方式',
    '',
    '| 篡改方式 | 篡改样例 | 检出 | 检出且定位准确 | 风险为中或高 |',
    '|---|---|---|---|---|',
    ...Object.keys(TYPE).map((k) => row(TYPE[k], T.filter((r) => r.tamper === k))),
    '',
    '## 四、对抗性变换（已知短板）',
    '',
    '对齐算法支持缩放、平移、裁剪、水平镜像，会自动去除截图的纯色边框，并能容忍轻微透视；尚不支持旋转：',
    '',
    '| 变换 | 篡改样例 | 检出 | 检出且定位准确 | 未篡改图识别为同源 |',
    '|---|---|---|---|---|',
    ...['screenshot', 'mirror', 'rotate', 'persp'].map((k) => {
      const xs = TH.filter((r) => r.cond === k), cs = CH.filter((r) => r.cond === k);
      return `| ${COND[k]} | ${xs.length} | ${pc(count(xs, isChange), xs.length)} | ${pc(count(xs, (r) => isChange(r) && hit(r)), xs.length)} | ${pc(count(cs, isSame), cs.length)} |`;
    }),
    '',
    '## 五、按场景',
    '',
    '| 底图 | 篡改样例 | 检出 | 检出且定位准确 |',
    '|---|---|---|---|',
    ...[...new Set(T.map((r) => r.scene))].map((s) => { const xs = T.filter((r) => r.scene === s); return `| ${s} | ${xs.length} | ${pc(count(xs, isChange), xs.length)} | ${pc(count(xs, (r) => isChange(r) && hit(r)), xs.length)} |`; }),
    ''
  ].join('\n');
  fs.writeFileSync(path.join(__dirname, 'RESULTS.md'), md);
  console.log(md);
  console.log('用时', ((Date.now() - t0) / 1000).toFixed(0) + 's');
})();
