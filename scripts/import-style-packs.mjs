#!/usr/bin/env node
/**
 * Build OpenStudio's style-pack catalog from the three audited MIT sources.
 *
 * The generated catalog contains distilled metadata only: no sample videos,
 * stills, BGM, voice references, fonts or reference-film frames.
 *
 * Usage:
 *   OPENSTUDIO_STYLE_SOURCES=/path/to/parent node scripts/import-style-packs.mjs
 *
 * The parent directory must contain:
 *   vibe-knowledge/ vibe-knowledge-film/ mg-styles-15/
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceRoot =
  process.env.OPENSTUDIO_STYLE_SOURCES ?? path.join(root, '.cache', 'style-sources');
const vibeRoot = path.join(sourceRoot, 'vibe-knowledge');
const vibeFilmRoot = path.join(sourceRoot, 'vibe-knowledge-film');
const mgRoot = path.join(sourceRoot, 'mg-styles-15');

for (const [name, dir] of [
  ['vibe-knowledge', vibeRoot],
  ['vibe-knowledge-film', vibeFilmRoot],
  ['mg-styles-15', mgRoot],
]) {
  if (!fs.existsSync(dir)) {
    throw new Error(`missing ${name} at ${dir}; set OPENSTUDIO_STYLE_SOURCES`);
  }
  if (!fs.existsSync(path.join(dir, 'LICENSE'))) {
    throw new Error(`${name} has no LICENSE; refusing to distill unreviewed content`);
  }
}

const sources = {
  vk: {
    project: 'vibe-knowledge',
    repository: 'https://github.com/andyhuo520/vibe-knowledge',
    path: 'skills/vibe-knowledge/styles',
    license: 'MIT',
    attribution: 'vibe-knowledge · Berryxia (andyhuo520) · MIT',
    assetBoundary:
      '仅继承 STYLE.md 的方法与元数据；样片、still.jpg、默认 BGM、默认音色和第三方素材不随 OpenStudio 分发。',
  },
  vkf: {
    project: 'vibe-knowledge-film',
    repository: 'https://github.com/HeyChengC/vibe-knowledge-film',
    path: 'references/worlds.md',
    license: 'MIT',
    attribution: 'vibe-knowledge-film · HeyChengC · MIT',
    assetBoundary:
      '仅继承引擎契约、视觉语法与世界观参数；references 中的参考片字幕/画面、examples/info_C、examples/stim_B 及第三方素材不进入 OpenStudio。',
  },
  mg: {
    project: 'mg-styles-15',
    repository: 'https://github.com/Vincentwei1021/mg-styles-15',
    path: 'prompts',
    license: 'MIT',
    attribution: 'mg-styles-15 · Vincentwei1021 · MIT',
    assetBoundary:
      '仅继承风格提示词与 rubric 的方法；字体、图片、音色和第三方素材各自保留许可证，不随 OpenStudio 分发。',
  },
};

const engines = {
  vk: {
    kind: 'native-look',
    executable: false,
    importable: false,
    note: '风格包先注入模板检索和 Agent 上下文，并映射到受控 native look；原 cine 引擎不在该仓库，不声称可直接导入。',
  },
  mg: {
    kind: 'external-canvas',
    runtime: 'window.renderAt',
    executable: false,
    importable: true,
    note: '上游 demo 是确定性的 window.renderAt(t) 页面；导入 OpenStudio 后由 custom film 适配器逐帧渲染。',
  },
  vkf: {
    kind: 'external-canvas',
    runtime: 'window.seek',
    executable: false,
    importable: true,
    note: '上游引擎暴露 window.seek(t) + window.READY；导入 OpenStudio 后由 custom film 适配器逐帧渲染。',
  },
};

const quality = {
  vk: [
    '风格一眼可辨：母题、配色、字体和标志镜头同时成立。',
    '没有静止超过 3 秒的画面；每章至少一个可记住的主镜头。',
    '画面字只给关键词、数字和出处；整句交给旁白与字幕。',
    '色彩语义全片一致，不混入与当前句无关的主体。',
  ],
  mg: [
    'style_fidelity：专家 1 秒内能叫出风格，所有 signature features 成立。',
    'concept_wow：0.5 秒内有钩子，60–75% 处有一个明确 hero moment。',
    'motion_craft：有目的的缓动、错峰、预备与跟随；没有死帧和抖动。',
    'design_typography：构图、层级、网格、中文标点和 5% 安全边距成立。',
    'finish_texture：无 banding、aliasing、缺字和边缘裁切。',
  ],
  vkf: [
    '遮住字幕，仍能看出这一镜在讲什么。',
    '屏上的主体叫得出日常名字，而且长得像它本身。',
    '字幕区没有别的东西；任何一刻只有一个主体在动。',
    '每个事实有出处；示意画面明确标注。',
    '结尾回到开头的画面，最后是片名 + 文献。',
  ],
};

const familySubjects = {
  东方: ['历史', '文化', '诗词', '东方美学', '叙事'],
  暗场概念: ['科技', '数学', '抽象概念', '原理', '产品发布'],
  明亮流行: ['生活', '娱乐', '轻知识', '综艺', 'vlog'],
  印刷与纸: ['文化', '出版', '设计', '编辑', '观点'],
  图解与设计: ['教程', '流程', '方法论', '数据', '设计'],
  剪辑与纪实: ['新闻', '调查', '纪实', '证据', '社会'],
  电影感: ['叙事', '历史', '品牌', '情绪', '片头'],
  游戏: ['游戏', '教程', '闯关', '流程', '像素'],
};
const familyLook = {
  东方: 'paper',
  暗场概念: 'signal',
  明亮流行: 'editorial',
  印刷与纸: 'paper',
  图解与设计: 'paper',
  剪辑与纪实: 'editorial',
  电影感: 'signal',
  游戏: 'signal',
};
const visualSystemFamily = {
  darkgold: '暗场概念',
  gufeng: '东方',
  paper: '东方',
  pixel: '游戏',
  starfield: '暗场概念',
};

function lines(text) {
  return text.split(/\r?\n/);
}
function field(text, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\|\\s*${escaped}\\s*\\|\\s*(.*?)\\s*\\|\\s*$`, 'm').exec(text)?.[1]?.trim() ?? '';
}
function bulletsAfter(text, heading) {
  const index = text.indexOf(heading);
  if (index < 0) return [];
  return text
    .slice(index + heading.length)
    .split(/\n##\s/)[0]
    .split(/\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('-'));
}
function cleanBullet(value) {
  return value.replace(/^-\s*/, '').replace(/^\*\*[^*]+\*\*[：:]\s*/, '').trim();
}
function splitList(value) {
  return value
    .split(/[、，,；;／/]+/u)
    .map((term) => term.trim())
    .filter((term) => term.length >= 2 && term.length <= 28);
}
function hexes(value) {
  return [
    ...new Set(
      (value.match(/#[0-9a-fA-F]{3,8}\b/g) || []).map((hex) => {
        const normalized = hex.toLowerCase();
        if (normalized.length === 4) {
          return `#${normalized[1]}${normalized[1]}${normalized[2]}${normalized[2]}${normalized[3]}${normalized[3]}`;
        }
        return normalized.slice(0, 7);
      }),
    ),
  ].slice(0, 10);
}
function rgb(hex) {
  let value = hex.slice(1);
  if (value.length === 3) value = [...value].map((char) => char + char).join('');
  return [0, 2, 4].map((index) => parseInt(value.slice(index, index + 2), 16));
}
function saturation(hex) {
  const [r, g, b] = rgb(hex).map((value) => value / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  if (max === min) return 0;
  return (max - min) / (lightness > 0.5 ? 2 - max - min : max + min);
}
function lightness(hex) {
  const [r, g, b] = rgb(hex).map((value) => value / 255);
  return (Math.max(r, g, b) + Math.min(r, g, b)) / 2;
}
function pickAccent(palette) {
  return (
    palette
      .filter((hex) => lightness(hex) > 0.08 && lightness(hex) < 0.92)
      .map((hex) => ({ hex, saturation: saturation(hex), lightness: lightness(hex) }))
      .sort(
        (a, b) =>
          b.saturation - a.saturation ||
          Math.abs(a.lightness - 0.52) - Math.abs(b.lightness - 0.52),
      )[0]?.hex ?? '#ff7a45'
  );
}

const styleRoot = path.join(vibeRoot, 'skills', 'vibe-knowledge', 'styles');
const styleDirectories = fs
  .readdirSync(styleRoot)
  .filter((name) => fs.existsSync(path.join(styleRoot, name, 'STYLE.md')))
  .sort();
if (styleDirectories.length !== 44) {
  throw new Error(`expected 44 vibe-knowledge styles, found ${styleDirectories.length}`);
}

const vkPacks = styleDirectories.map((directory) => {
  const text = fs.readFileSync(path.join(styleRoot, directory, 'STYLE.md'), 'utf8');
  const title = lines(text).find((line) => line.startsWith('# '))?.slice(2).trim() ?? directory;
  const [name, nameEn = ''] = title.split('·').map((value) => value.trim());
  const meta = /^>\s*(.+)$/m.exec(text)?.[1] ?? '';
  let family = /(?:家族|类别)[：:]\s*([^\s|　]+)/.exec(meta)?.[1] ?? '未分类';
  if (family.startsWith('剪辑与纪实')) family = '剪辑与纪实';
  if (family === '视觉系统') family = visualSystemFamily[directory] ?? '暗场概念';
  const tierRaw = /档位[：:]\s*([^|　]+)/.exec(meta)?.[1]?.trim() ?? '';
  const oneLiner = /\*\*一句话\*\*[：:]\s*(.+)/.exec(text)?.[1]?.trim() ?? '';
  const directorIntent = field(text, '导演意图');
  const material = field(text, '材质 / 画法');
  const paletteText = field(text, '配色逻辑');
  const typography = field(text, '字体');
  const motion = field(text, '动态');
  const camera = field(text, '镜头语法');
  const signature = field(text, '标志镜头');
  const good = /适合母版[：:]\s*(.+)/.exec(text)?.[1]?.trim() ?? '';
  const bad = /不适合[：:]\s*(.+)/.exec(text)?.[1]?.trim() ?? '';
  const canChange = bulletsAfter(text, '## 能改到什么程度').map(cleanBullet);
  const palette = hexes(paletteText);
  return {
    id: `vk:${directory}`,
    name,
    nameEn,
    family,
    tier: /增强/.test(tierRaw) ? 'enhanced' : 'core',
    summary: oneLiner || directorIntent,
    source: 'vk',
    path: `skills/vibe-knowledge/styles/${directory}/STYLE.md`,
    palette,
    accent: pickAccent(palette),
    typography: splitList(typography).slice(0, 3),
    motion: [...splitList(motion), ...splitList(directorIntent)].slice(0, 5),
    camera: splitList(camera).slice(0, 3),
    signature,
    bestFor: splitList(good).slice(0, 8),
    avoid: splitList(bad).slice(0, 6),
    nativeLook: familyLook[family] ?? 'signal',
    subjects: familySubjects[family] ?? [],
    material,
    canChange,
  };
});

const mgRows = [
  ['01-flat-vector', '扁平矢量动画', 'Flat / Vector 2D Motion Graphics', '扁平与图形',
    '纯色几何角色、大色块撞色、弹性入场；用一镜到底和元素驱动转场把信息串成一条品牌解释片。',
    ['#2B2BFF', '#FF5A4E', '#FFC62B', '#2EE6A8', '#FFF6E9', '#151433'], '#FF5A4E',
    ['纯色大色块', '几何化角色', '无渐变或极少渐变', '干净留白', '高饱和品牌色板', '元素弹性入退场'],
    ['overshoot 用 cubic-bezier(0.34,1.56,0.64,1)', '入场预备-冲出-回弹三段式', '元素错峰 2–4 帧', '同一时刻只让一个主体动', '位移带约 10% squash & stretch', '色块擦除或元素飞出带动转场'],
    ['SaaS 产品', '科普解释', '企业介绍', '方法论'], ['纪实', '沉重历史', '高密度证据'], 'editorial'],
  ['02-line-art', '线条动画', 'Line Art / Line Animation', '线条与极简',
    '单色细线自我描绘、延伸、转折并变形为下一个图形；一笔连成整片，靠负空间和线面转换建立高级感。',
    ['#0B1320', '#E9D7A5', '#FFFFFF'], '#E9D7A5',
    ['等宽细线', '单色或双色', '大量负空间', '线条连续生长', '线面转换瞬间'],
    ['SVG stroke-dasharray/dashoffset 描绘', '虚拟镜头跟随笔尖', '转角缓入缓出', '旧线段降到约 35% 亮度', '结尾拉远收成海报式构图'],
    ['品牌片', '建筑', '金融', '奢侈品', 'Logo 动效'], ['高密度数据', '综艺花字', '多主体并行动作'], 'paper'],
  ['03-isometric', '等轴 2.5D', 'Isometric / 2.5D', '空间与图解',
    '30° 等轴测微缩世界，无灭点、处处等比；城市、机房和产品切片逐块生长，适合解释结构与流程。',
    ['#C9B6E4', '#A8E6CF', '#FFD3B6', '#A0D8EF', '#FFFFFF'], '#7C9CF5',
    ['真等轴测', '微缩城市', '柔和阴影', '分层视差', '高信息密度'],
    ['OrthographicCamera 35.264° / 45°', '地砖波浪式翻入', '建筑 scaleY 生长 + overshoot', '平行滑轨而非旋转', '前中后景 1 : 0.8 : 0.6 视差'],
    ['科技架构', '产品功能', '流程', '城市与空间'], ['人物情绪', '文学叙事', '纯文字观点'], 'paper'],
  ['04-3d-render', '3D 渲染系', '3D Render / CGI Motion Design', '材质与产品',
    'PBR 软胶、玻璃、金属与布料，配浅景深、棚拍布光和克隆阵列；用真实材质和物理感制造高端产品片气质。',
    ['#FFB6C1', '#FFDAB9', '#F5E6FF', '#C0C0C0'], '#FFB6C1',
    ['PBR 真实材质', '浅景深', '柔和棚拍布光', '克隆器阵列', '软体碰撞', '糖果色软胶'],
    ['Blender/C4D 逐帧或实时 WebGL', '长尾缓动：80% 位移在前 20%', '阻尼弹簧回弹', '面积光 + HDRI', '结尾停留约 1 秒'],
    ['产品发布', '品牌 Ident', '硬件', '消费品'], ['低成本快速迭代', '纯文字信息', '纪实采访'], 'editorial'],
  ['05-cel-boil', '逐帧手绘 / 线条沸腾', 'Cel Animation / Frame-by-Frame & Line Boil', '手绘与逐帧',
    '线条每隔几帧轻微抖动，像画面在呼吸；一拍二/一拍三的节奏、smear 拖影和水花烟雾点缀，反数字精致感。',
    ['#F5E9D0', '#1A1A1A', '#E63946', '#F4D35E'], '#E63946',
    ['line boil', '一拍二/一拍三', 'smear 拖影帧', '手绘烟水花', '纸纹底'],
    ['3–4 个抖动变体每 2 帧轮换', '静止镜头一拍三', '快动作切一拍一', '纸纹 multiply 10–15%', '手绘描边 + 轻微套色错位'],
    ['故事', '情绪', '手作', '轻科普'], ['严肃数据', '企业年报', '过度干净的科技感'], 'editorial'],
  ['06-collage', '拼贴剪贴', 'Collage / Cutout Animation', '拼贴与印刷',
    '老照片、报纸和手撕纸片重新拼装；头身比例失衡、嘴巴单独开合、半调网点，形成复古超现实的杂志拼贴。',
    ['#E8DCCB', '#D7263D', '#1B1B1B', '#F4A261'], '#D7263D',
    ['纸张剪贴', '半调网点', '比例失衡', '错位套色', '杂志排版'],
    ['12 fps 阶梯运动', '纸片拍入 + 投影', '抠图粗白边', '半调/噪点滤镜', '层间视差'],
    ['文化观察', '音乐', '潮流', '观点', '杂志感'], ['精密数据', '严肃医学', '极简高端'], 'editorial'],
  ['07-liquid', '液态流动', 'Liquid Motion', '流体与形变',
    '图形像液体一样流动、拉丝、滴落、融合；转场是一泼颜料漫过屏幕，Logo 从一滴液体聚合成形。',
    ['#0B1026', '#00E5FF', '#FF3CAC', '#784BA0'], '#00E5FF',
    ['液态金属', 'metaball 融合', '有机边缘', '高光流动', '整屏转场'],
    ['SDF metaball + smooth-min', '场梯度伪造法线', '拉丝用各向异性缩放', '颜色场随流速混合', '转场由液体覆盖画面'],
    ['音乐', '食品饮料', '品牌转场', '潮流'], ['大段说明文字', '纪实', '严肃财务'], 'signal'],
  ['08-morph', '形变动画', 'Morphing / Shape Morph', '流体与形变',
    '一个图形丝滑连续地变成另一个图形；用形状接力代替切镜，是图形叙事和高端 explainer 的核心语法。',
    ['#0F0F1A', '#7C4DFF', '#00D1FF', '#FF4D8D'], '#7C4DFF',
    ['形状接力', '连续变形', '无切镜', '锚点对齐', '色场擦除'],
    ['SVG morph / flubber', 'shapeIndex 调优减少翻转', '锚点与拓扑数量对齐', '变形中途叠加色场', '一个主体接着一个主体变形'],
    ['抽象概念', '产品功能', '品牌叙事', '转场'], ['真实人物', '多主体同时变化', '高密度表格'], 'signal'],
  ['09-bauhaus', '几何构成 / 包豪斯', 'Geometric / Bauhaus Motion', '几何与版式',
    '圆、三角、矩形在严格网格上做精确的平移、旋转、缩放；三原色加黑白，机械理性的秩序美与节拍天然合拍。',
    ['#F2E9D8', '#D7263D', '#F2C14E', '#1D3557'], '#D7263D',
    ['严格网格', '三原色', '几何形', '动态海报', '机械节奏'],
    ['120 BPM 节拍网格', '模块化网格对齐', '形状按拍切换', '旋转/缩放保持角度约束', '负空间作为构图主体'],
    ['设计', '品牌', '观点', '音乐节拍'], ['柔软情绪', '手绘故事', '复杂写实'], 'paper'],
  ['10-synthwave', '80s Synthwave / VHS', 'Retro: 80s Synthwave / VHS / Y2K', '复古与媒介',
    '霓虹网格、日落渐变、镀铬字与 VHS 扫描线；用年代媒介美学整体引用制造怀旧和潮流感。',
    ['#120458', '#FF2EC4', '#00F0FF', '#FFB800'], '#FF2EC4',
    ['霓虹辉光', '透视网格', '扫描线与 RGB 色偏', '镀铬金属字', '酸性配色'],
    ['透视网格纵向循环', '多层日落渐变', '双层辉光', 'VHS 色差与噪声 pass', '标题 slam + 镜头光晕'],
    ['音乐', '游戏', '潮流', '复古科技'], ['严肃新闻', '医疗', '极简商务'], 'signal'],
  ['12-aurora-glass', '弥散渐变 / 玻璃拟态', 'Aurora & Glassmorphism', '光与材质',
    '大面积高斯模糊色斑缓慢漂移，磨砂玻璃卡片浮在其上；慢、透、高级，是 2024–2026 AI 产品发布的默认视觉。',
    ['#080B1A', '#8B5CF6', '#22D3EE', '#F472B6', '#FFFFFF'], '#8B5CF6',
    ['Aurora 色斑', '磨砂玻璃卡片', '1px 高光描边', '邻近色低对比', '缓慢呼吸'],
    ['mesh gradient shader', 'backdrop-filter blur', '玻璃折射与色散', '3–5% 噪声抖动防 banding', '视差浮入 + 8px 位移'],
    ['AI 产品', '科技发布', 'SaaS', '高端品牌'], ['高饱和综艺', '手绘故事', '强动作'], 'terminal'],
  ['18-hanazi', '综艺花字', 'Variety Show Kinetic Captions', '字幕与综艺',
    '多层描边圆体字弹性入场，跟随情绪变色变形，配爆炸框、汗滴和闪光；是 vlog、萌宠、访谈的通用情绪包装。',
    ['#FFD23F', '#FF3B5C', '#2D6BFF', '#FFFFFF', '#2B1B5A'], '#FF3B5C',
    ['多层描边圆体', '高饱和撞色', '弹性 pop 入场', '手绘装饰符号', '音效同步'],
    ['填充色 + 粗白描边 + 彩色外描边', 'pop 0 → 1.15 → 1.0 约 8 帧', '逐字 2 帧错峰 + 轻微旋转', '事件后 2–3 帧出现', '保持时轻微 wiggle'],
    ['vlog', '萌宠', '访谈', '轻知识', '情绪反应'], ['严肃历史', '灾难', '金融合规'], 'editorial'],
  ['19-paperclip', '粗描边贴纸人科普', 'Bold-outline Sticker Explainer MG', '知识与图解',
    '实拍图片抠图后加粗白描边变成贴纸，与扁平图标、精确图表一起铺在大画布上；镜头平移缩放串联信息点。',
    ['#E9EEF2', '#FF5A36', '#2D3E50', '#FFFFFF'], '#FF5A36',
    ['照片贴纸化', '粗白描边', '扁平图标', '精确数据图表', '大画布镜头'],
    ['6000×3000 级大画布 + 相机变换', '照片 10px 白描边', '图表按真实比例生长', '长缓动平移缩放', '每个节拍引入一个新视觉元素'],
    ['硬核科普', '财经知识', '产品拆解', '企业介绍'], ['纯情绪', '文学叙事', '极简留白'], 'paper'],
  ['20-pixel', '像素风', 'Pixel Art / 8-bit', '游戏与像素',
    '低分辨率大颗粒像素、有限色板和低帧率精灵动画；整数缩放、抖动渐变和 CRT 扫描线构成复古游戏美学。',
    ['#1A1C2C', '#5D275D', '#B13E53', '#EF7D57', '#FFCD75'], '#FFCD75',
    ['大颗粒像素', '8–32 色板', '8–12fps 精灵', 'dithering', 'CRT 扫描线'],
    ['320×180 内部分辨率整数放大', 'nearest-neighbour', '逐像素整数位置', '阶梯时间而非平滑缓动', 'PICO-8 类色板'],
    ['游戏', '复古', '教程', '闯关'], ['高端商务', '写实产品', '医疗'], 'signal'],
  ['22-hud', '赛博朋克 HUD / FUI', 'Cyberpunk HUD / FUI', '界面与科幻',
    '青橙霓虹线框、目标锁定框、雷达扫描和数据流小字；用虚构界面包装科技、军事、航天和 AI 演示。',
    ['#021014', '#00E5FF', '#FF6A00', '#0A1A20'], '#00E5FF',
    ['青橙霓虹线框', '锁定框', '雷达扫描', '等宽数据流', '六边形网格'],
    ['stroke-dashoffset 线框生长', 'conic-gradient 雷达扫描', '数字跳变 3–5 帧后落定', '四角括号 1.4 → 1.0 吸附', '全局 glow + 色差 + 扫描线'],
    ['科技测评', '军事航天', 'AI 产品', '游戏'], ['温和生活', '儿童', '传统文化'], 'terminal'],
];

const mgPacks = mgRows.map(
  ([slug, name, nameEn, family, summary, palette, accent, visual, techniques, bestFor, avoid, nativeLook]) => ({
    id: `mg:${slug}`,
    name,
    nameEn,
    family,
    tier: 'reference',
    summary,
    source: 'mg',
    path: `prompts/${slug}.md`,
    palette,
    accent,
    typography: ['标题用强字重无衬线或风格化字体；中文优先系统可商用字体，细字避免抖动。'],
    motion: techniques.slice(0, 6),
    camera: techniques.filter((value) => /镜头|Camera|相机|平移|缩放|推|拉/.test(value)).slice(0, 3),
    signature: visual.join('、'),
    bestFor,
    avoid,
    nativeLook,
    subjects: bestFor,
    material: visual.join('、'),
    canChange: [],
  }),
);

const vkfPacks = [
  {
    id: 'vkf:night',
    name: '夜曲',
    nameEn: 'Night / C World',
    family: '知识短片世界观',
    tier: 'reference',
    summary:
      '深黑空间、连续缩放的摄影机、画得像实物的珠子/细胞/数轴；用大字、刻度和光点把抽象机制演出来。',
    source: 'vkf',
    path: 'references/worlds.md',
    palette: ['#010104', '#0B1830', '#F8F9F8', '#D9D9D8', '#F8D893', '#64E3F6', '#E84B75', '#8477D0'],
    accent: '#64E3F6',
    typography: ['宋体 Light 主体大字 92–104', '宋体 Regular 字幕 41', 'Lora Italic 英文字幕 29', 'JetBrains Mono 章节标'],
    motion: ['章间整幅暗一下约 1 秒', '连续缩放而非硬切', '光点小白核 + 两层色晕 + 240px 彗尾', '每章：暗一下 → 章节标 → 和弦/闪亮 → 装置登场 → 小实验'],
    camera: ['一台连续摄影机，沿同一世界推进', '推近用对数缩放', '结尾回到开头画面'],
    signature: '深黑空间、连续摄影机、带刻度的实物装置与光点母题。',
    bestFor: ['数学', '物理', '信息论', '抽象机制', '看不见的原理'],
    avoid: ['动物行为故事', '生活场景叙事', '综艺花字'],
    nativeLook: 'signal',
    subjects: ['知识短片', '抽象概念', '机制', '科学'],
    material: 'Canvas 2D / 1920×1080 / 30fps',
    canChange: [],
  },
  {
    id: 'vkf:fable',
    name: '寓言',
    nameEn: 'Fable / B World',
    family: '知识短片世界观',
    tier: 'reference',
    summary:
      '三层视差的扁平插画舞台，角色用四五个色块拼成；用动物实验或生活场景讲故事，结尾回到你该怎么办。',
    source: 'vkf',
    path: 'references/worlds.md',
    palette: ['#FFFAEB', '#EEC672', '#FC593F', '#99ABB1', '#E6DCC4', '#DBC898', '#DD612C', '#DDAE4A'],
    accent: '#FC593F',
    typography: ['黑体 Bold 字幕 48，字距 0.07em', '年份黑体 Bold 36 金色', '地点黑体 28 灰色', '结论行黑体 34，字距 0.12em'],
    motion: ['推拉时三层移动量不同', '字幕逐字亮起，每字 0.16 秒、错开 0.07 秒', '角色只做必要动作：走、低头、扑翅、卧下', '场景之间长出来或推拉过去，不硬切'],
    camera: ['三层视差推拉', '全景交代 → 中景动作 → 近景关键一下', '结尾回到开场画面'],
    signature: '三层视差扁平插画、色块角色、仪表与暖色暗角。',
    bestFor: ['心理机制', '行为实验', '动物故事', '生活困扰', '选择与后果'],
    avoid: ['纯数学公式', '高密度数据', '抽象信息论'],
    nativeLook: 'editorial',
    subjects: ['知识短片', '心理', '行为', '故事'],
    material: 'Canvas 2D / 1920×1080 / 30fps',
    canChange: [],
  },
];

const templates = [
  ['vk:A', '猜谜概念片', 'Guessing Concept', '先给一个人人能接的半句话或直觉题，再给猜不到的版本；用一个贯穿道具把抽象概念量化、体验、反转。', 210, 270,
    ['抽象概念', '数学', '信息论', '贝叶斯', '相变'],
    [
      ['B01', '冷开场', '给半句话或直觉题，停 1 秒，再给猜不到的版本', '大问题卡 / 字在乱跳；先不出标题', '问题必须 3 秒内可参与'],
      ['B02', '点题', '一句话说出反差就是本期概念', '系列片头 + 片名；配乐第一次到达', '标题延后到钩子之后'],
      ['B03', '量化', '一个能玩的小游戏把概念量化，再给谁、哪年命名', '计数器 / 柱状 / 人物', ''],
      ['B04', '熟悉例子', '两个中国观众熟悉的例子：一个接近 0，一个很大', '关键词 slam；公式只出现一次', ''],
      ['B05', '亲身体验', '让观众亲自体验一次：乱序字、错觉或选择', '互动画面 + 金句关键词', ''],
      ['B06', '尺度反转', '把尺度拉到宇宙或历史；被当成噪声的东西是最大发现', '主视觉动态镜头', ''],
      ['B07', '边界', '说清概念解释不了什么', '对比两栏', ''],
      ['B08', '回环', '回到 B01 那一幕，这一次让观众来填', '与 B01 同构图', ''],
    ],
    ['前 3 秒让观众参与', '标题延后', '一个主道具贯穿全片', '每个事实挂出处', '画面字只放关键词', '结尾回扣开头'],
    ['vk:starfield', 'vk:darkmath', 'vk:paper', 'vk:darkgold']],
  ['vk:B', '两难选择片', 'Dilemma', '一句话讲完离奇事实，再把观众放进选择；用史书原文、地图和计数器把经过演出来，最后回问同一个选择。', 150, 210,
    ['历史事件', '博弈论', '心理学实验', '选择与后果'],
    [
      ['B01', '冷开场', '一句话讲完离奇事实，最后几个字是结果', '全屏配图 + 史书原文脚注', ''],
      ['B02', '换你', '「换你：……你，……不……？」', '大问题卡', ''],
      ['B03', '系列片头', '「如果你活在古代，第 N 期」', '系列片头卡', ''],
      ['B04', '前情', '一个具体细节让人物立起来；一句古今连接', '场景配图 + 竖排古文', ''],
      ['B05', '经过', '时间、地点、动作，数字一步步滚上去；分歧两说并列', '地图 + 扩散点 + 计数器', ''],
      ['B06', '等待', '倒计时；普通人这段时间在做什么', '动态镜头', ''],
      ['B07', '揭晓', '结果，停顿', '关键词 slam + 音效', ''],
      ['B08', '反转', '另一位史家或后人怎么拆穿，原话上屏', '竖排古文', ''],
      ['B09', '对照组', '另一个时代照做，结果完全不同', '同一张地图，点数对比', ''],
      ['B10', '回问', '再问 B02，出现两个按钮 + 下期预告', 'choice 按钮', ''],
    ],
    ['每句底部有出处小字', '示意画面写「为示意」', '数字有分歧时两个都写', '结尾回问同一个选择'],
    ['vk:gufeng', 'vk:paper', 'vk:investigation']],
  ['vk:C', '痛点原理片', 'Pain Point Principle', '日常反常 → 到底是谁偷走了…… → 冷门原理 → 一个贯穿道具 → 代入观众的一个下午 → 3 秒能做的小解法 → 治愈收尾。', 120, 150,
    ['打工人困扰', '学生痛点', '物理原理', '心理学原理', '效率'],
    [
      ['B01', '日常反常', '一个观众每天都遇到的困扰', '生活化场景 + 反常识数字', ''],
      ['B02', '追问', '「到底是谁偷走了……？」', '大问题卡 + 贯穿道具第一次出现', ''],
      ['B03', '原理', '冷门原理：人名 + 年份 + 一句大白话', '文献卡 + 原理装置', ''],
      ['B04', '道具', '贯穿道具在每一拍出现并变形', '4 格小黑板 / 电量条', ''],
      ['B05', '代入', '演示观众的一个下午，每条挂论文出处', '时间线 + 证据卡', ''],
      ['B06', '解法', '给一个 3 秒能做的动作', '动作示范 + 对照', ''],
      ['B07', '第二反常', '为什么休息更累？再推一层', '同一道具反向变化', ''],
      ['B08', '治愈收尾', '道具回到正常值，给观众一个可执行的结论', '前后对照 + 金句', ''],
    ],
    ['一个贯穿道具不换', '每个论断有出处', '解法必须 3 秒可执行', '结尾回到开场困扰'],
    ['vk:darkgold', 'vk:caption-news', 'vk:minimal']],
  ['vk:D', '一条主线片', 'Throughline', 'N 个看似无关的碎片 → 其实有一条线 → 一条发光主线依次穿过 5–7 个节点 → 收成网或树 → 问观众哪两个联系最紧。', 150, 240,
    ['学科体系', '技术史', '家族史', '器物身世', '知识地图'],
    [
      ['B01', '碎片', '快速给 N 个看似无关的碎片', '碎片卡片 / 时间点', ''],
      ['B02', '主线', '「其实有一条线」', '一条发光线出现', ''],
      ['B03', '节点', '主线依次穿过 5–7 个节点，每个节点一个时代', '每个时代一种画风 + 路线推进', ''],
      ['B04', '收束', '线收成网或树，揭示整体结构', '网络 / 树状图', ''],
      ['B05', '回问', '问观众哪两个联系最紧', '可点击节点 + 评论区引导', ''],
      ['B06', '回环', '首尾用同一张图或同一个物件', '与 B01 同构图', ''],
    ],
    ['节点不超过 7 个', '每个节点一个时代画风', '主线必须可见', '结尾收成结构而不是散点'],
    ['vk:paper', 'vk:scroll', 'vk:darkgold', 'vk:investigation']],
  ['vk:E', '闯关片', 'Gauntlet', '冒险地图 → 每关题干、陷阱、正解暴击 → 掉落秘籍卡 → 最终 Boss → 一屏秘籍总表，让观众收藏。', 240, 360,
    ['考试题型', '方法论', '流程', '教程', '技能训练'],
    [
      ['B01', '地图', '给冒险地图：几个世界、几只 Boss', '关卡地图 + 进度', ''],
      ['B02', '题干', '每关先给题干和陷阱选项', '题目卡 + 选项', ''],
      ['B03', '正解', '正解「暴击」，解释为什么', '暴击动效 + 关键依据', ''],
      ['B04', '掉落', '掉落一张秘籍卡', '卡片飞入背包', ''],
      ['B05', '最终 Boss', '综合题把前面技能串起来', 'Boss 战 + 多步推理', ''],
      ['B06', '总表', '一屏秘籍总表，这是被收藏的理由', '完整方法卡', ''],
    ],
    ['每关只考一个技能', '陷阱必须是真实易错项', '正解必须给依据', '最后一屏可截图收藏'],
    ['vk:pixel', 'vk:darkgold', 'vk:blueprint']],
  ['vk:F', '六面轮转片', 'Six Faces', '一个大问题 → 有人给过六种答案 → 每种人名、书名、年份、一句原话 → 「没有一面是纯色的」→「你转到哪一面？」', 45, 90,
    ['哲学流派', '观点对比', '一件事的多种答法', '书单'],
    [
      ['B01', '大问题', '提出一个没有唯一答案的问题', '立方体 / 魔方 / 蛋糕主道具', ''],
      ['B02', '六种答案', '每种 5–7 秒：人名 · 书名 · 年份 + 一句原话', '主道具每转一面换一种颜色和风格', ''],
      ['B03', '拆解', '「没有一面是纯色的」', '六面叠合 / 混色', ''],
      ['B04', '回问', '「你，转到哪一面了？」', '主道具停下，留一个可截图的问题', ''],
    ],
    ['六种答案篇幅接近', '每种都有原话和出处', '主道具只转不换', '结尾留给观众回答'],
    ['vk:paper', 'vk:starfield', 'vk:minimal']],
];

const storyboardTemplates = templates.map(
  ([id, name, nameEn, summary, min, max, bestFor, beats, rules, bestStyleIds]) => ({
    schema: 'openstudio.storyboard-template/1',
    id,
    name,
    nameEn,
    summary,
    duration: { min, max },
    bestFor,
    beats: beats.map(([beatId, label, action, visual, proof]) => ({
      id: beatId,
      label,
      action,
      visual,
      proof,
    })),
    rules,
    bestStyleIds,
    source: 'vk',
    path: 'skills/vibe-knowledge/references/01-templates.md',
  }),
);

// Keep the extracted VK fields that matter for search, but do not ship the
// original long-form documents or any media.
const packs = [
  ...vkPacks.map(({ material, canChange, subjects, ...pack }) => pack),
  ...mgPacks,
  ...vkfPacks,
];

const seed = {
  schema: 'openstudio.style-pack-seed/1',
  sources,
  engines,
  quality,
  packs,
  storyboardTemplates,
};

const output = path.join(root, 'src', 'style-packs', 'catalog.json');
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, `${JSON.stringify(seed)}\n`);
console.log(
  `style packs written to ${output}: ${vkPacks.length} vibe-knowledge + ${mgPacks.length} mg + ${vkfPacks.length} world, ${storyboardTemplates.length} storyboard templates`,
);
