// 货真凭实 · 文件元数据解析
// 读取 JPEG / PNG / WebP 中的 EXIF、XMP、文本块与 C2PA 内容凭证，
// 并识别 GB 45438-2025 规定的 AIGC 文件元数据隐式标识。
(function () {
  'use strict';

  // 常见 AI 生成或编辑工具在元数据中留下的特征字串
  const AI_TOOLS = [
    'Midjourney', 'Stable Diffusion', 'stable-diffusion', 'DALL-E', 'DALL·E', 'Firefly', 'ComfyUI',
    'NovelAI', 'Leonardo', 'Flux', 'Imagen', 'Doubao', '豆包', 'Jimeng', '即梦', 'Tongyi', '通义',
    'Wanx', '万相', 'Kling', '可灵', 'ERNIE', '文心', 'Hunyuan', '混元', 'Kolors', '可图',
    'Meitu AI', '美图AI', 'Generative Fill', 'trainedAlgorithmicMedia'
  ];

  const TAGS = {
    0x010F: 'Make', 0x0110: 'Model', 0x0131: 'Software', 0x0132: 'DateTime',
    0x013B: 'Artist', 0x8769: 'ExifIFD', 0x8825: 'GPSIFD',
    0x9003: 'DateTimeOriginal', 0x9004: 'DateTimeDigitized', 0xA002: 'PixelXDimension',
    0xA003: 'PixelYDimension', 0x927C: 'MakerNote', 0x9286: 'UserComment', 0x010E: 'ImageDescription'
  };

  function ascii(u8, start, len) {
    let s = '';
    for (let i = start; i < start + len && i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return s;
  }

  // 解析 TIFF 结构（EXIF 主体）
  function parseTiff(u8, base) {
    const out = {};
    if (base + 8 > u8.length) return out;
    const dv = new DataView(u8.buffer, u8.byteOffset);
    const le = ascii(u8, base, 2) === 'II';
    const u16 = (o) => dv.getUint16(base + o, le);
    const u32 = (o) => dv.getUint32(base + o, le);
    const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

    function readIfd(off, depth) {
      if (depth > 3 || off <= 0 || base + off + 2 > u8.length) return;
      const n = u16(off);
      for (let i = 0; i < n && i < 400; i++) {
        const e = off + 2 + i * 12;
        if (base + e + 12 > u8.length) break;
        const tag = u16(e), type = u16(e + 2), count = u32(e + 4);
        const name = TAGS[tag];
        if (!name) continue;
        const bytes = (SIZE[type] || 1) * count;
        const vOff = bytes > 4 ? u32(e + 8) : e + 8;
        if (name === 'ExifIFD' || name === 'GPSIFD') {
          if (name === 'GPSIFD') out.HasGPS = true;
          else readIfd(u32(e + 8), depth + 1);
          continue;
        }
        if (type === 2 || type === 7) {
          out[name] = ascii(u8, base + vOff, Math.min(count, 2000)).replace(/\0+$/, '').trim();
        } else if (type === 3) {
          out[name] = u16(vOff);
        } else if (type === 4) {
          out[name] = u32(vOff);
        }
      }
    }
    try { readIfd(u32(4), 0); } catch (e) { /* 损坏的 EXIF 忽略 */ }
    return out;
  }

  function utf8(u8) {
    try { return new TextDecoder('utf-8', { fatal: false }).decode(u8); } catch (e) { return ''; }
  }

  // 在任意文本中查找 GB 45438-2025 附录 E 格式的 AIGC 标识
  function findAigc(text) {
    const re = /["']?AIGC["']?\s*[:=]\s*(\{[^{}]*\})/g;
    let m;
    while ((m = re.exec(text))) {
      const raw = m[1].replace(/&quot;/g, '"').replace(/\\"/g, '"');
      try {
        const obj = JSON.parse(raw);
        if ('Label' in obj || 'ContentProducer' in obj) return obj;
      } catch (e) {
        const label = /"?Label"?\s*:\s*"?(\d)/.exec(raw);
        if (label) return { Label: label[1], _raw: raw };
      }
    }
    // XMP 属性写法，如 AIGC:Label="1"
    const attr = /AIGC[:_ ]?Label\W{1,4}(\d)/i.exec(text);
    if (attr) return { Label: attr[1], _raw: attr[0] };
    return null;
  }

  function parse(buffer) {
    const u8 = new Uint8Array(buffer);
    const r = {
      format: 'unknown', exif: {}, texts: [], xmp: '', c2pa: false, c2paAI: false,
      aigc: null, aiTools: [], sdParams: false, size: u8.length
    };

    if (u8[0] === 0xFF && u8[1] === 0xD8) {
      r.format = 'JPEG';
      let p = 2;
      while (p + 4 < u8.length) {
        if (u8[p] !== 0xFF) { p++; continue; }
        const marker = u8[p + 1];
        if (marker === 0xD9 || marker === 0xDA) break; // 图像数据开始
        const len = (u8[p + 2] << 8) | u8[p + 3];
        const seg = u8.subarray(p + 4, p + 2 + len);
        if (marker === 0xE1) {
          const head = ascii(seg, 0, 30);
          if (head.startsWith('Exif')) r.exif = Object.assign(r.exif, parseTiff(seg, 6));
          else if (head.startsWith('http://ns.adobe.com/xap')) r.xmp += utf8(seg);
        } else if (marker === 0xEB) {
          r.c2pa = r.c2pa || /jumb|c2pa/.test(ascii(seg, 0, Math.min(seg.length, 4096)));
          r.texts.push({ key: 'APP11', value: utf8(seg).slice(0, 4000) });
        } else if (marker === 0xFE) {
          r.texts.push({ key: 'Comment', value: utf8(seg) });
        }
        p += 2 + len;
      }
    } else if (u8[0] === 0x89 && ascii(u8, 1, 3) === 'PNG') {
      r.format = 'PNG';
      const dv = new DataView(u8.buffer, u8.byteOffset);
      let p = 8;
      while (p + 8 < u8.length) {
        const len = dv.getUint32(p);
        const type = ascii(u8, p + 4, 4);
        const data = u8.subarray(p + 8, p + 8 + len);
        if (type === 'tEXt' || type === 'iTXt') {
          const z = data.indexOf(0);
          const key = ascii(data, 0, z);
          let val = data.subarray(z + 1);
          if (type === 'iTXt') {
            // 跳过压缩标志、压缩方法、语言标签、翻译关键字
            let q = 2, nulls = 0;
            while (q < val.length && nulls < 2) { if (val[q] === 0) nulls++; q++; }
            val = val.subarray(q);
          }
          const text = utf8(val);
          r.texts.push({ key, value: text });
          if (key === 'XML:com.adobe.xmp') r.xmp += text;
          if (/^(parameters|prompt|workflow|Dream|sd-metadata)$/i.test(key)) r.sdParams = true;
        } else if (type === 'eXIf') {
          r.exif = Object.assign(r.exif, parseTiff(data, 0));
        } else if (type === 'caBX') {
          r.c2pa = true;
        } else if (type === 'IEND') break;
        p += 12 + len;
      }
    } else if (ascii(u8, 0, 4) === 'RIFF' && ascii(u8, 8, 4) === 'WEBP') {
      r.format = 'WebP';
      const dv = new DataView(u8.buffer, u8.byteOffset);
      let p = 12;
      while (p + 8 < u8.length) {
        const type = ascii(u8, p, 4), len = dv.getUint32(p + 4, true);
        const data = u8.subarray(p + 8, p + 8 + len);
        if (type === 'EXIF') r.exif = Object.assign(r.exif, parseTiff(data, ascii(data, 0, 4) === 'Exif' ? 6 : 0));
        if (type === 'XMP ') r.xmp += utf8(data);
        p += 8 + len + (len & 1);
      }
    } else if (ascii(u8, 4, 8) === 'ftypheic' || ascii(u8, 4, 8) === 'ftypmif1') {
      r.format = 'HEIC';
    }

    // 全文兜底扫描：元数据可能藏在任何位置（只扫描头尾，避免大文件卡顿）
    const head = utf8(u8.subarray(0, Math.min(u8.length, 262144)));
    const tail = u8.length > 262144 ? utf8(u8.subarray(u8.length - 65536)) : '';
    const all = [head, tail, r.xmp, r.texts.map((t) => t.key + ':' + t.value).join('\n'),
      Object.values(r.exif).join('\n')].join('\n');

    r.aigc = findAigc(all);
    for (const t of r.texts) {
      if (/AIGC/i.test(t.key) && !r.aigc) r.aigc = findAigc('"AIGC":' + t.value) || findAigc(t.value);
    }
    if (/c2pa/.test(all)) r.c2pa = true;
    if (/trainedAlgorithmicMedia/.test(all)) r.c2paAI = true;
    const sw = [r.exif.Software, r.xmp, r.texts.map((t) => t.value).join(' ')].join(' ');
    r.aiTools = AI_TOOLS.filter((k) => sw.toLowerCase().includes(k.toLowerCase()));
    return r;
  }

  // "2026:12:10 15:32:08" -> Date（本地时间）
  function exifDate(s) {
    const m = /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):?(\d{2})?/.exec(s || '');
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  }

  async function sha256(buffer) {
    if (!(window.crypto && crypto.subtle)) return '（当前环境不支持，需通过 https 或本地文件打开）';
    const h = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(h)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  window.HZMeta = { parse, exifDate, sha256 };
})();
