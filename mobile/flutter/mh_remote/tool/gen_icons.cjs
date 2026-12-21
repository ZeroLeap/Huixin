'use strict';
// 从 v05/js/icons.js 与 v05/js/brand-marks.js 提取 SVG 路径，生成 lib/ui/icon_data.dart。
// 用法：node tool/gen_icons.cjs <v05 目录>
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const v05 = path.resolve(process.argv[2] || path.join(__dirname, '../../../../v05'));
const win = {};
const ctx = {window: win, document: undefined};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(v05, 'js/brand-marks.js'), 'utf8'), ctx);
const iconsSrc = fs.readFileSync(path.join(v05, 'js/icons.js'), 'utf8');
const pBlock = iconsSrc.slice(iconsSrc.indexOf('const P = {') + 10, iconsSrc.indexOf('\n  };', iconsSrc.indexOf('const P = {')) + 4);
const P = vm.runInNewContext('(' + pBlock + ')');
const glyphBlock = iconsSrc.slice(iconsSrc.indexOf('const STATUS_GLYPH = {') + 21, iconsSrc.indexOf('\n  };', iconsSrc.indexOf('const STATUS_GLYPH = {')) + 4);
const G = vm.runInNewContext('(' + glyphBlock + ')');
const num = (a, k, d = 0) => { const m = a.match(new RegExp('(?:^|\\s)' + k + '="([^"]+)"')); return m ? Number(m[1]) : d; };
const attr = (a, k) => { const m = a.match(new RegExp('(?:^|\\s)' + k + '="([^"]+)"')); return m ? m[1] : undefined; };
function toPath(tag, a) {
  if (tag === 'path') return attr(a, 'd');
  if (tag === 'circle' || tag === 'ellipse') { const cx = num(a, 'cx'), cy = num(a, 'cy'), rx = tag === 'circle' ? num(a, 'r') : num(a, 'rx'), ry = tag === 'circle' ? rx : num(a, 'ry'); return `M${cx - rx} ${cy}a${rx} ${ry} 0 1 0 ${2 * rx} 0a${rx} ${ry} 0 1 0 ${-2 * rx} 0z`; }
  if (tag === 'rect') { const x = num(a, 'x'), y = num(a, 'y'), w = num(a, 'width'), h = num(a, 'height'), r = Math.min(num(a, 'rx'), w / 2, h / 2); return r ? `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(h - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}z` : `M${x} ${y}h${w}v${h}h${-w}z`; }
  return null;
}
// 每段：{d, fill:bool, stroke:bool, sw, color?}
function parts(svgBody, defaults) {
  const out = [];
  for (const m of svgBody.matchAll(/<(path|circle|ellipse|rect)\b([^>]*)\/?>/g)) {
    const a = m[2], d = toPath(m[1], a); if (!d) continue;
    const fillAttr = attr(a, 'fill'), strokeAttr = attr(a, 'stroke');
    const fill = fillAttr ? fillAttr !== 'none' : defaults.fill;
    const stroke = strokeAttr ? strokeAttr !== 'none' : defaults.stroke;
    const color = fillAttr && fillAttr.startsWith('#') ? fillAttr : undefined;
    out.push({d, fill, stroke, sw: num(a, 'stroke-width', defaults.sw), color});
  }
  return out;
}
const esc = s => s.split(String.fromCharCode(92)).join(String.fromCharCode(92, 92)).split("'").join(String.fromCharCode(92) + "'").split('$').join(String.fromCharCode(92) + '$');
const dartPart = p => `IconPart('${esc(p.d)}', fill: ${p.fill}, stroke: ${p.stroke}, strokeWidth: ${p.sw}${p.color ? `, color: Color(0xFF${p.color.slice(1).toUpperCase()})` : ''})`;
const want = ['plus','x','check','chevron-down','chevron-up','chevron-right','chevron-left','arrow-up','arrow-left','stop','search','compose','more','gear','sun','moon','monitor','laptop','server','refresh','copy','terminal','file','eye','pencil','shield','lock','unlock','link','plan','clock','folder','info','filter','archive','pin','diff','bot','message','play','pause','external','zap','history','sparkles','send','users','team','list','key','globe','quote','layers'];
let out = '// 由 tool/gen_icons.cjs 从 v05/js/icons.js 与 brand-marks.js 生成，请勿手工编辑。\n// ignore_for_file: lines_longer_than_80_chars\nimport \'dart:ui\';\n\nclass IconPart {\n  const IconPart(this.d, {required this.fill, required this.stroke, this.strokeWidth = 1.8, this.color});\n  final String d;\n  final bool fill;\n  final bool stroke;\n  final double strokeWidth;\n  final Color? color;\n}\n\nclass IconShape {\n  const IconShape(this.viewBox, this.parts);\n  final double viewBox;\n  final List<IconPart> parts;\n}\n\n';
out += 'const Map<String, IconShape> kIcons = {\n';
const missing = [];
for (const name of want) { if (!P[name]) { missing.push(name); continue; } out += `  '${name}': IconShape(24, [${parts(P[name], {fill: false, stroke: true, sw: 1.8}).map(dartPart).join(', ')}]),\n`; }
out += '};\n\nconst Map<String, IconShape> kStatusGlyphs = {\n';
for (const [k, v] of Object.entries(G)) { if (!v) continue; out += `  '${k}': IconShape(16, [${parts(v, {fill: false, stroke: false, sw: 2}).map(dartPart).join(', ')}]),\n`; }
out += '};\n\nconst Map<String, IconShape> kBrandMarks = {\n';
for (const [k, v] of Object.entries(win.BRAND_MARKS)) {
  const head = v.slice(0, v.indexOf('>'));
  const bounds = attr(head, 'viewBox').trim().split(/\s+/).map(Number);
  const vb = Math.max(bounds[2], bounds[3]);
  if (!Number.isFinite(vb) || vb <= 0) throw Error('Invalid viewBox: ' + k);
  const strokeSvg = /stroke="currentColor"/.test(head);
  const ps = parts(v.slice(v.indexOf('>')), {fill: !strokeSvg, stroke: strokeSvg, sw: num(head, 'stroke-width', 1.6)});
  // Flutter 只绘制矢量轮廓。内嵌 SVG 的渐变图使用其裁切路径，无需访问外部资源。
  if (!ps.length) {
    const encoded = v.match(/<image\s+href="data:image\/svg\+xml,([^"]+)"/)?.[1];
    const outline = encoded && decodeURIComponent(encoded).match(/<clipPath\b[^>]*>\s*<path\s+d=['"]([^'"]+)['"]/i)?.[1];
    if (!outline) throw Error('No vector path for ' + k);
    ps.push({ d: outline, fill: true, stroke: false, sw: 0 });
  }
  out += `  '${k}': IconShape(${vb}, [${ps.map(dartPart).join(', ')}]),\n`;
}
out += '};\n';
// 彗心图形和桌面端共用同一份路径，按双尾、星芒、彗核顺序绘制。
const mark = iconsSrc.match(/MH\.brandMark\s*=\s*function[\s\S]+?\n\s*};/)?.[0] || '';
const layers = parts(mark, {fill: true, stroke: false, sw: 0});
if (!mark.includes('viewBox="0 0 32 32"') || layers.length !== 4) throw Error('Huixin brandMark changed');
out += `\nconst IconShape kHuixinMark = IconShape(32, [${dartPart(layers[0])}]);\n`;
for (const [i, name] of ['Tail', 'Star', 'Core'].entries()) {
  out += `const IconPart kHuixin${name} = ${dartPart(layers[i + 1])};\n`;
}
fs.writeFileSync(path.join(__dirname, '../lib/ui/icon_data.dart'), out);
console.log('ok; missing:', missing.join(','));
