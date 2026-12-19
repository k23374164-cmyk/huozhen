// 货真凭实 · 图像取证
// 1) 存档比对：在商家发货存档图中搜索与买家图最匹配的区域（允许裁剪、缩放、水平镜像，
//    并去除截图的边框），由粗到细对齐后逐块计算结构相似度（SSIM），定位被局部改动的区域；
//    再用更小的块复查一遍，找出细裂纹这类只有一两个像素宽的新增线条。
// 2) 误差水平分析（ELA）：对 JPEG 重新压缩，找出压缩历史与周围不一致的区域。
(function () {
  'use strict';

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片无法解码'));
      img.src = src;
    });
  }

  function canvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }

  // 把图片（或其中一块区域）缩放到 w×h 并转为灰度数组
  function gray(img, w, h, sx = 0, sy = 0, sw = img.naturalWidth, sh = img.naturalHeight) {
    const c = canvas(w, h);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    const g = new Float32Array(w * h);
    for (let i = 0; i < g.length; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    return g;
  }

  // 归一化互相关，衡量两张缩略图的整体相似度
  function ncc(a, b) {
    let ma = 0, mb = 0;
    for (let i = 0; i < a.length; i++) { ma += a[i]; mb += b[i]; }
    ma /= a.length; mb /= b.length;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < a.length; i++) {
      const x = a[i] - ma, y = b[i] - mb;
      num += x * y; da += x * x; db += y * y;
    }
    return num / (Math.sqrt(da * db) + 1e-6);
  }

  // 水平翻转灰度数组
  function flipH(g, w, h) {
    const o = new Float32Array(g.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) o[y * w + x] = g[y * w + w - 1 - x];
    return o;
  }

  // 截图常带纯色的界面条：去掉四周近乎纯色的行列，只比对中间的照片部分
  function trimBox(img) {
    const W = img.naturalWidth, H = img.naturalHeight;
    const k = Math.min(1, 256 / Math.max(W, H));
    const w = Math.max(8, Math.round(W * k)), h = Math.max(8, Math.round(H * k));
    const g = gray(img, w, h);
    const flat = (n, at) => {
      let m = 0, v = 0;
      for (let i = 0; i < n; i++) m += at(i);
      m /= n;
      for (let i = 0; i < n; i++) v += (at(i) - m) ** 2;
      return Math.sqrt(v / n) < 3;
    };
    // 取最长的一段"非纯色"行（列）作为照片区域：手机截图的状态栏有时间、图标等文字，
    // 不能只从外向内剥纯色行；横图在竖屏截图里上下留白常超过三成
    const band = (n, isFlat) => {
      const gap = Math.max(1, Math.round(n * 0.02));
      let s0 = -1, last = -1, best = [0, n - 1, -1];
      const close = () => { if (s0 >= 0 && last - s0 > best[2]) best = [s0, last, last - s0]; };
      for (let i = 0; i < n; i++) {
        if (isFlat(i)) continue;
        if (s0 < 0 || i - last > gap + 1) { close(); s0 = i; }
        last = i;
      }
      close();
      return best[2] + 1 >= n * 0.2 ? best : [0, n - 1];
    };
    const [t, b] = band(h, (y) => flat(w, (x) => g[y * w + x]));
    const [l, r] = band(w, (x) => flat(b - t + 1, (y) => g[(t + y) * w + x]));
    if (t < 2 && l < 2 && h - 1 - b < 2 && w - 1 - r < 2) return { x: 0, y: 0, w: W, h: H, trimmed: false };
    // 向内多收一行，避开边界上的过渡像素
    const x0 = Math.round((l + (l ? 1 : 0)) / k), y0 = Math.round((t + (t ? 1 : 0)) / k);
    const x1 = Math.round((r + (r < w - 1 ? 0 : 1)) / k), y1 = Math.round((b + (b < h - 1 ? 0 : 1)) / k);
    return { x: x0, y: y0, w: Math.max(8, x1 - x0), h: Math.max(8, y1 - y0), trimmed: true };
  }

  // 在存档图中搜索与买家图对应的区域：先在 48 像素缩略图上粗搜缩放和位置（含水平镜像），
  // 再在 96、256 像素下逐步缩小步长微调，精度约为 1 个像素
  function align(buyer, archive, box) {
    const T = 48;
    const aw = archive.naturalWidth, ah = archive.naturalHeight;
    // 大图先缩到 1600 像素以内再反复取样，坐标仍按原图计算（千万像素存档图明显提速）
    const q = Math.min(1, 1600 / Math.max(aw, ah));
    let src = archive;
    if (q < 1) {
      src = canvas(Math.round(aw * q), Math.round(ah * q));
      const sc = src.getContext('2d');
      sc.imageSmoothingQuality = 'high';
      sc.drawImage(archive, 0, 0, src.width, src.height);
    }
    const ga = (w, h, sx, sy, sw, sh) => gray(src, w, h, sx * q, sy * q, sw * q, sh * q);
    const tb = gray(buyer, T, T, box.x, box.y, box.w, box.h);
    const ar = box.w / box.h;
    const best = [{ score: -1 }, { score: -1 }];   // [不翻转, 水平镜像]
    const consider = (sx, sy, cw, ch) => {
      const g = ga(T, T, sx, sy, cw, ch);
      const s0 = ncc(tb, g), s1 = ncc(tb, flipH(g, T, T));
      if (s0 > best[0].score) best[0] = { score: s0, sx, sy, sw: cw, sh: ch, flip: false };
      if (s1 > best[1].score) best[1] = { score: s1, sx, sy, sw: cw, sh: ch, flip: true };
    };
    for (const s of [1, 0.92, 0.85, 0.77, 0.7, 0.62, 0.55]) {
      // 候选区域保持买家图的长宽比
      let cw = aw * s, ch = cw / ar;
      if (ch > ah) { ch = ah * s; cw = ch * ar; }
      if (cw > aw || ch > ah) continue;
      const steps = s === 1 ? 1 : 6;
      for (let i = 0; i <= steps; i++) {
        for (let j = 0; j <= steps; j++) consider(steps ? (aw - cw) * i / steps : 0, steps ? (ah - ch) * j / steps : 0, cw, ch);
      }
    }
    // 若长宽比完全不同，也试一次整图拉伸（部分 AI 工具会改变画幅）
    consider(0, 0, aw, ah);
    const ok = (q) => q.score >= 0.5;
    // 微调只为把同源图对得更准：微调后达到同源标准才采用，否则沿用粗搜结果，
    // 以免把不相关照片的相似度"优化"得虚高
    const keep = (r, c) => (r.score > 0.82 ? r : c);
    const plain = ok(best[0]) ? keep(refine(best[0]), best[0]) : best[0];
    // 镜像只在能精确对上（达到同源标准）时才采信，避免把买家自己另拍的相似照片当成镜像
    if (ok(best[1]) && best[1].score > best[0].score + 0.05) {
      const m = refine(best[1]);
      if (m.score > 0.82 && m.score > plain.score) return m;
    }
    return plain;

    // 由粗到细微调：在 96、256、512 像素下逐步缩小步长，调整中心位置、宽和高。
    // 最后一级允许宽、高分别微调（长宽比最多偏离 1.5%），以吸收截图去边时一两个像素的误差
    function refine(cur) {
      const ar0 = cur.sw / cur.sh;   // 候选区域自身的长宽比（整图拉伸时与买家图不同）
      const clamp = (c) => {
        const cw = Math.min(c.cw, aw, ah * ar0 * (1 + c.tol));
        let ch = Math.min(c.ch, ah);
        ch = Math.min(Math.max(ch, cw / ar0 / (1 + c.tol)), cw / ar0 * (1 + c.tol), ah);
        return { cx: Math.min(aw - cw / 2, Math.max(cw / 2, c.cx)), cy: Math.min(ah - ch / 2, Math.max(ch / 2, c.cy)), cw, ch, tol: c.tol };
      };
      let c = clamp({ cx: cur.sx + cur.sw / 2, cy: cur.sy + cur.sh / 2, cw: cur.sw, ch: cur.sh, tol: 0 });
      // 最后一级的分辨率不超过买家图本身，避免在放大后的插值像素上"过拟合"
      const R3 = Math.min(512, Math.round(Math.max(box.w, box.h)));
      const stages = [[96, 4, 80, 0], [256, 4, 80, 0]];
      if (R3 > 320) stages.push([R3, 1, 30, 0.015]);
      for (const [R, s0, maxIt, tol] of stages) {
        c = clamp(Object.assign(c, { tol }));
        const rw = ar >= 1 ? R : Math.max(16, Math.round(R * ar)), rh = ar >= 1 ? Math.max(16, Math.round(R / ar)) : R;
        const tr = gray(buyer, rw, rh, box.x, box.y, box.w, box.h);
        const f = (q) => {
          const g = ga(rw, rh, q.cx - q.cw / 2, q.cy - q.ch / 2, q.cw, q.ch);
          return ncc(tr, cur.flip ? flipH(g, rw, rh) : g);
        };
        let sc = f(c), step = Math.max(0.5, s0 * c.cw / R);
        const minStep = Math.max(0.2, 0.5 * c.cw / Math.max(rw, rh) * (rw >= rh ? 1 : rw / rh));
        for (let guard = 0; step >= minStep && guard < maxIt; guard++) {
          let moved = false;
          for (const [dx, dy, dw, dh] of [[1, 0, 0, 0], [-1, 0, 0, 0], [0, 1, 0, 0], [0, -1, 0, 0], [0, 0, 2, 2 / ar0], [0, 0, -2, -2 / ar0], [0, 0, 0, 2], [0, 0, 0, -2]]) {
            if (!tol && dw === 0 && dh) continue;
            const q = clamp({ cx: c.cx + dx * step, cy: c.cy + dy * step, cw: c.cw + dw * step, ch: c.ch + dh * step, tol });
            const v = f(q);
            if (v > sc) { sc = v; c = q; moved = true; }
          }
          if (!moved) step /= 2;
        }
      }
      const sx = c.cx - c.cw / 2, sy = c.cy - c.ch / 2, sw = c.cw, sh = c.ch;
      // 相似度仍按 48 像素缩略图计算，与粗搜阶段的判定阈值保持一致
      const g = ga(T, T, sx, sy, sw, sh);
      return { score: ncc(tb, cur.flip ? flipH(g, T, T) : g), sx, sy, sw, sh, flip: cur.flip };
    }
  }

  // 灰度直方图匹配：把存档图的亮度分布映射到买家图上，抵消整体调亮、调对比度的影响
  function matchHist(src, ref) {
    const hs = new Float64Array(256), hr = new Float64Array(256);
    for (let i = 0; i < src.length; i++) { hs[Math.max(0, Math.min(255, src[i] | 0))]++; hr[Math.max(0, Math.min(255, ref[i] | 0))]++; }
    for (let i = 1; i < 256; i++) { hs[i] += hs[i - 1]; hr[i] += hr[i - 1]; }
    const lut = new Float32Array(256);
    for (let v = 0, u = 0; v < 256; v++) {
      const q = hs[v] / hs[255] * hr[255];
      while (u < 255 && hr[u] < q) u++;
      lut[v] = u;
    }
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i++) out[i] = lut[Math.max(0, Math.min(255, src[i] | 0))];
    return out;
  }

  // 逐块 SSIM
  function blockSsim(a, b, w, h, B) {
    const C1 = 6.5025, C2 = 58.5225;
    const gx = Math.floor(w / B), gy = Math.floor(h / B);
    const out = new Float32Array(gx * gy), gain = new Float32Array(gx * gy);
    for (let by = 0; by < gy; by++) {
      for (let bx = 0; bx < gx; bx++) {
        let ma = 0, mb = 0;
        for (let y = 0; y < B; y++) for (let x = 0; x < B; x++) {
          const k = (by * B + y) * w + bx * B + x; ma += a[k]; mb += b[k];
        }
        const n = B * B; ma /= n; mb /= n;
        let va = 0, vb = 0, cov = 0;
        for (let y = 0; y < B; y++) for (let x = 0; x < B; x++) {
          const k = (by * B + y) * w + bx * B + x;
          const da = a[k] - ma, db = b[k] - mb;
          va += da * da; vb += db * db; cov += da * db;
        }
        va /= n - 1; vb /= n - 1; cov /= n - 1;
        out[by * gx + bx] = ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
        // 买家图相对存档图"多出来的纹理"（方差比），用于识别新增的线条
        gain[by * gx + bx] = (va + C2) / (vb + C2);
      }
    }
    return { map: out, gain, gx, gy };
  }

  function median(arr) {
    const s = Array.from(arr).sort((x, y) => x - y);
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  }

  // 把被标记的块连成区域，返回外接框（块坐标）
  function regions(flags, gx, gy) {
    const seen = new Uint8Array(flags.length), out = [];
    for (let i = 0; i < flags.length; i++) {
      if (!flags[i] || seen[i]) continue;
      const stack = [i]; seen[i] = 1;
      let x0 = gx, y0 = gy, x1 = 0, y1 = 0, n = 0;
      while (stack.length) {
        const k = stack.pop(), x = k % gx, y = (k / gx) | 0; n++;
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy, nk = ny * gx + nx;
          if (nx >= 0 && ny >= 0 && nx < gx && ny < gy && flags[nk] && !seen[nk]) { seen[nk] = 1; stack.push(nk); }
        }
      }
      out.push({ x0, y0, x1, y1, n });
    }
    return out.sort((a, b) => b.n - a.n);
  }

  // 绘制热力图：底图 + 半透明红色块 + 区域框
  function heatmap(img, box, w, h, gx, gy, B, values, flags, boxes) {
    const c = canvas(w, h);
    const ctx = c.getContext('2d');
    ctx.drawImage(img, box.x, box.y, box.w, box.h, 0, 0, w, h);
    ctx.fillStyle = 'rgba(20,16,14,0.25)';
    ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v <= 0.02) continue;
      const x = (i % gx) * B, y = ((i / gx) | 0) * B;
      ctx.fillStyle = flags[i] ? `rgba(230,45,20,${Math.min(0.5, 0.25 + v * 0.5)})` : `rgba(255,170,60,${Math.min(0.3, v * 0.6)})`;
      ctx.fillRect(x, y, B, B);
    }
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.setLineDash([6, 4]);
    for (const r of boxes.slice(0, 6)) {
      ctx.strokeRect(r.x0 * B - 3, r.y0 * B - 3, (r.x1 - r.x0 + 1) * B + 6, (r.y1 - r.y0 + 1) * B + 6);
    }
    return c.toDataURL('image/jpeg', 0.86);
  }

  // 存档比对主函数
  async function compare(buyerSrc, archiveSrc) {
    const [buyer, archive] = await Promise.all([loadImage(buyerSrc), loadImage(archiveSrc)]);
    const box = trimBox(buyer);
    const al = align(buyer, archive, box);
    const scale = Math.min(1, 640 / Math.max(box.w, box.h));
    const B = 16;
    const w = Math.max(B * 4, Math.floor(box.w * scale / B) * B);
    const h = Math.max(B * 4, Math.floor(box.h * scale / B) * B);
    const a = gray(buyer, w, h, box.x, box.y, box.w, box.h);
    let b = gray(archive, w, h, al.sx, al.sy, al.sw, al.sh);
    if (al.flip) b = flipH(b, w, h);
    b = matchHist(b, a);
    const { map, gx, gy } = blockSsim(a, b, w, h, B);
    const med = median(map);
    // 平坦区域的 SSIM 噪声大，用相对阈值：明显低于整体水平的块才算"改动"
    const flags = new Uint8Array(map.length);
    const values = new Float32Array(map.length);
    for (let i = 0; i < map.length; i++) {
      values[i] = Math.max(0, med - map[i]);
      if (map[i] < Math.min(0.72, med - 0.2)) flags[i] = 1;
    }
    // 去掉孤立的单块噪声：周围没有其他被标记块，且差异不够大
    for (let i = 0; i < flags.length; i++) {
      if (!flags[i]) continue;
      const x = i % gx, y = (i / gx) | 0;
      let nb = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if ((dx || dy) && flags[(y + dy) * gx + x + dx] && x + dx >= 0 && x + dx < gx) nb++;
      }
      if (!nb && map[i] > med - 0.45) flags[i] = 0;
    }
    // 细粒度复查：细裂纹只占一两个像素宽，在 16 像素块里会被"平均掉"；
    // 再用 8 像素块找特别明显、且买家图比存档图多出纹理（方差 3 倍以上）的新增线条，
    // 命中则标记所在的 16 像素块。只认"多出来的结构"，避免轻微错位造成误报
    const fine = blockSsim(a, b, w, h, 8);
    const thr8 = Math.min(0.35, median(fine.map) - 0.5);
    for (let j = 0; j < fine.map.length; j++) {
      if (fine.map[j] >= thr8 || fine.gain[j] < 3) continue;
      const fx = j % fine.gx, fy = (j / fine.gx) | 0;
      const i = (fy >> 1) * gx + (fx >> 1);
      if (i < flags.length && (fx >> 1) < gx) { flags[i] = 1; values[i] = Math.max(values[i], med - map[i], 0.3); }
    }
    const changed = flags.reduce((s, v) => s + v, 0);
    const boxes = regions(flags, gx, gy);
    const BW = buyer.naturalWidth, BH = buyer.naturalHeight;
    return {
      alignScore: al.score,
      crop: { x: al.sx, y: al.sy, w: al.sw, h: al.sh, full: al.sw >= archive.naturalWidth * 0.98 && al.sh >= archive.naturalHeight * 0.98, flip: !!al.flip },
      trimmed: box.trimmed,
      median: med,
      changedRatio: changed / map.length,
      changedBlocks: changed,
      // 区域坐标换算回买家原图（0~1）
      regions: boxes.map((r) => ({
        x: (box.x + r.x0 / gx * box.w) / BW, y: (box.y + r.y0 / gy * box.h) / BH,
        w: (r.x1 - r.x0 + 1) / gx * box.w / BW, h: (r.y1 - r.y0 + 1) / gy * box.h / BH, blocks: r.n
      })),
      heatmap: heatmap(buyer, box, w, h, gx, gy, B, values, flags, boxes)
    };
  }

  function reencode(img, q) {
    return new Promise((resolve) => {
      const c = canvas(img.naturalWidth, img.naturalHeight);
      c.getContext('2d').drawImage(img, 0, 0);
      c.toBlob((blob) => resolve(URL.createObjectURL(blob)), 'image/jpeg', q);
    });
  }

  // 误差水平分析（ELA）
  async function ela(src, isJpeg) {
    const img = await loadImage(src);
    const W = img.naturalWidth, H = img.naturalHeight;
    if (W * H > 12e6) return { skipped: '图片过大，已跳过' };
    const url = await reencode(img, 0.9);
    const re = await loadImage(url);
    URL.revokeObjectURL(url);
    const c1 = canvas(W, H), c2 = canvas(W, H);
    const x1 = c1.getContext('2d', { willReadFrequently: true });
    const x2 = c2.getContext('2d', { willReadFrequently: true });
    x1.drawImage(img, 0, 0); x2.drawImage(re, 0, 0);
    const d1 = x1.getImageData(0, 0, W, H).data, d2 = x2.getImageData(0, 0, W, H).data;
    const B = 16, gx = Math.floor(W / B), gy = Math.floor(H / B);
    const blocks = new Float32Array(gx * gy);
    const vis = x1.createImageData(W, H);
    const err = new Float32Array(W * H);
    for (let y = 0; y < gy * B; y++) {
      for (let x = 0; x < gx * B; x++) {
        const k = (y * W + x) * 4;
        const e = (Math.abs(d1[k] - d2[k]) + Math.abs(d1[k + 1] - d2[k + 1]) + Math.abs(d1[k + 2] - d2[k + 2])) / 3;
        blocks[((y / B) | 0) * gx + ((x / B) | 0)] += e;
        err[y * W + x] = e;
      }
    }
    for (let i = 0; i < blocks.length; i++) blocks[i] /= B * B;
    // 自适应亮度：把第 99 百分位映射到最亮，避免整张图发黑
    const sorted = Array.from(blocks).sort((p, q) => p - q);
    const p99 = Math.max(0.6, sorted[Math.floor(sorted.length * 0.99)] || 1);
    for (let i = 0; i < err.length; i++) {
      const v = Math.min(255, err[i] / p99 * 200);
      vis.data[i * 4] = v; vis.data[i * 4 + 1] = v * 0.6; vis.data[i * 4 + 2] = v * 0.35; vis.data[i * 4 + 3] = 255;
    }
    const med = median(blocks);
    // 平坦或暗部区域误差接近 0，给离散度设下限，防止统计失真
    const mad = Math.max(0.15, median(blocks.map((v) => Math.abs(v - med))));
    const flags = new Uint8Array(blocks.length);
    for (let i = 0; i < blocks.length; i++) if ((blocks[i] - med) / mad > 6 && blocks[i] > med * 2.2 + 0.3) flags[i] = 1;
    // 面积过大的"异常区"不是局部篡改特征，剔除
    const boxes = regions(flags, gx, gy).filter((r) => r.n >= 2 && r.n < blocks.length * 0.12);
    const outliers = boxes.reduce((s, r) => s + r.n, 0);
    const mean = blocks.reduce((s, v) => s + v, 0) / blocks.length;
    const out = canvas(W, H);
    out.getContext('2d').putImageData(vis, 0, 0);
    // 缩小输出图，避免占用过多内存
    const s = Math.min(1, 640 / Math.max(W, H));
    const small = canvas(Math.round(W * s), Math.round(H * s));
    small.getContext('2d').drawImage(out, 0, 0, small.width, small.height);
    return {
      isJpeg,
      blocks, gx, gy, mean,
      outlierRatio: outliers / blocks.length,
      clusters: boxes.length,
      regions: boxes.map((r) => ({ x: r.x0 / gx, y: r.y0 / gy, w: (r.x1 - r.x0 + 1) / gx, h: (r.y1 - r.y0 + 1) / gy, blocks: r.n })),
      image: small.toDataURL('image/jpeg', 0.85)
    };
  }

  // 指定区域内的平均压缩误差与全图平均值之比
  function regionRatio(e, regs) {
    if (!e || !e.blocks || !regs.length || !e.mean) return 0;
    let sum = 0, n = 0;
    for (const r of regs) {
      const x0 = Math.floor(r.x * e.gx), y0 = Math.floor(r.y * e.gy);
      const x1 = Math.ceil((r.x + r.w) * e.gx), y1 = Math.ceil((r.y + r.h) * e.gy);
      for (let y = y0; y < y1 && y < e.gy; y++) for (let x = x0; x < x1 && x < e.gx; x++) { sum += e.blocks[y * e.gx + x]; n++; }
    }
    return n ? (sum / n) / (e.mean + 0.05) : 0;
  }

  // 两组区域是否重叠（用于"比对"与"ELA"互相印证）
  function overlap(ra, rb) {
    for (const a of ra) for (const b of rb) {
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) return true;
    }
    return false;
  }

  // 生成发给大模型的小图，控制成本
  async function thumb(src, max = 1024) {
    const img = await loadImage(src);
    const s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = canvas(Math.round(img.naturalWidth * s), Math.round(img.naturalHeight * s));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.85);
  }

  window.HZForensics = { compare, ela, overlap, regionRatio, thumb, loadImage };
})();
