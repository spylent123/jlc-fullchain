// schematic-layout.js — 原理图布局引擎 v1
// 顺序（已与 spylent 确认）：
//   1. 查图纸尺寸 -> 划功能区
//   2. 主控先落位（中央区）
//   3. 按功能块摆外围（电源左上 / 接口右侧 / 信号左->右）
//   4. 连线：电源地 -> 关键信号 -> 普通 IO（引脚统一引线 20 单位）
//   5. 虚线分区框 + 标题
//   6. 读回验证
//
// 输入 plan 结构：
// {
//   blocks: [
//     { id:'power', title:'电源', zone:'top-left', color:'#FF0000',
//       parts:[{ref:'U2', lib:{libraryUuid,name}, dx:0, dy:0, rotation:0}],
//       nets:{ U2:{ '1':{net:'VBUS',kind:'signal'}, '2':{net:'GND',kind:'ground'} } } },
//     { id:'mcu', title:'MCU 最小系统', zone:'center', main:true, parts:[...], nets:{...} },
//     ...
//   ]
// }
// zone 取值：top-left / top-center / top-right / center /
//            bottom-left / bottom-center / bottom-right / right / left
//
// 注意：图框包围盒字段、addNetLabel 字段、矩形/文本图元签名，
// 以 probe-all.js 的回传结果和 doc api 为准校准。

const STUB = 20;
const MARGIN = 40;        // 图框内边距
const TITLE_H = 180;      // 标题栏高度（右下），底部注释区与之对齐
const ZONE_GAP = 30;      // 功能区间隔，给标签和注释留位置

const DIR_VEC = {
  left: [-1, 0], right: [1, 0], up: [0, 1], down: [0, -1],
  0: [1, 0], 90: [0, 1], 180: [-1, 0], 270: [0, -1],
};

async function getCtx() {
  const p = await eda.dmt_Project.getCurrentProjectInfo();
  return {
    projectId: p.uuid,
    schematicName: p.data[0].schematic.name,
    pageName: p.data[0].schematic.page[0].name,
  };
}

// ---- 第 1 步：图纸尺寸 ----
async function getSheet(ctx) {
  const comps = await eda.sch_PrimitiveComponent.getAll();
  const sheet = comps.find((c) =>
    String(c.getState_Name?.() || '').includes('Drawing'));
  if (!sheet) throw new Error('没找到图框器件');
  const name = sheet.getState_Name(); // 如 Drawing-Symbol_A3
  const sizeName = (name.match(/_(A\d)/) || [])[1] || 'custom';
  // 包围盒：字段名待 probe 校准，依次尝试
  const bbox =
    sheet.getState_BBox?.() ||
    sheet.getState_BoundingBox?.() ||
    null;
  // 标准尺寸兜底（单位 0.01 inch，横向）
  const STD = { A5: [825, 580], A4: [1170, 825], A3: [1650, 1170], A2: [2340, 1650] };
  const [w, h] = bbox
    ? [bbox.right - bbox.left, bbox.top - bbox.bottom]
    : (STD[sizeName] || STD.A3);
  const left = bbox ? bbox.left : 0;
  const bottom = bbox ? bbox.bottom : 0;
  return { name, sizeName, left, bottom, width: w, height: h,
           right: left + w, top: bottom + h, bboxVerified: !!bbox };
}

// ---- 第 1 步续：功能区划分（按比例，不写死坐标）----
function planZones(sheet) {
  const x0 = sheet.left + MARGIN;
  const x1 = sheet.right - MARGIN;
  const yTop = sheet.top - MARGIN;
  const yBot = sheet.bottom + MARGIN + TITLE_H; // 底部留注释区+标题栏
  const W = x1 - x0, H = yTop - yBot;
  const col = (a, b) => [x0 + W * a + ZONE_GAP / 2, x0 + W * b - ZONE_GAP / 2];
  const row = (a, b) => [yBot + H * a + ZONE_GAP / 2, yBot + H * b - ZONE_GAP / 2];
  const zone = (cx, cy) => ({
    left: cx[0], right: cx[1], bottom: cy[0], top: cy[1],
    cx: (cx[0] + cx[1]) / 2, cy: (cy[0] + cy[1]) / 2,
  });
  return {
    'top-left':      zone(col(0, 0.28),    row(0.62, 1)),
    'top-center':    zone(col(0.28, 0.72), row(0.62, 1)),
    'top-right':     zone(col(0.72, 1),    row(0.62, 1)),
    'left':          zone(col(0, 0.28),    row(0.3, 0.62)),
    'center':        zone(col(0.28, 0.72), row(0.3, 0.62)),
    'right':         zone(col(0.72, 1),    row(0.3, 0.62)),
    'bottom-left':   zone(col(0, 0.28),    row(0, 0.3)),
    'bottom-center': zone(col(0.28, 0.72), row(0, 0.3)),
    'bottom-right':  zone(col(0.72, 1),    row(0, 0.3)),
  };
}

// ---- 第 2/3 步：放置器件（主控块优先）----
async function placeBlock(ctx, block, zone) {
  const placed = {};
  for (const part of block.parts) {
    const x = Math.round(zone.cx + (part.dx || 0));
    const y = Math.round(zone.cy + (part.dy || 0));
    const r = await eda.sch_SourcePrimitiveComponent.add({
      ...ctx, ...part.lib, x, y,
      designator: part.ref,
      rotation: part.rotation || 0,
      mirror: false,
    });
    if (!r.ok) throw new Error(part.ref + ': ' + JSON.stringify(r.error));
    placed[part.ref] = r.value.primitiveId;
  }
  return placed;
}

// ---- 第 4 步：引线 + 标签（电源地 -> 关键 -> 普通）----
async function wireBlock(ctx, block, placed) {
  const order = { power: 0, ground: 0, key: 1, signal: 2 };
  const jobs = [];
  for (const [ref, pinMap] of Object.entries(block.nets || {})) {
    const geo = await eda.sch_SourcePin.getGeometry(
      { ...ctx, primitiveId: placed[ref] });
    if (!geo.ok) throw new Error(ref + ' pins: ' + JSON.stringify(geo.error));
    for (const pin of geo.value) {
      const target = pinMap[pin.number ?? pin.name];
      if (target) jobs.push({ ref, pin, target });
    }
  }
  jobs.sort((a, b) =>
    (order[a.target.kind] ?? 2) - (order[b.target.kind] ?? 2));

  const made = [];
  for (const { ref, pin, target } of jobs) {
    const vec = DIR_VEC[pin.direction] || DIR_VEC[pin.side];
    if (!vec) throw new Error('未知引脚方向 ' + ref + ' ' + JSON.stringify(pin));
    const x2 = pin.x + vec[0] * STUB;
    const y2 = pin.y + vec[1] * STUB;
    const wire = await eda.sch_SourcePrimitiveWire.add({
      ...ctx, line: [pin.x, pin.y, x2, y2], net: target.net,
    });
    if (!wire.ok) throw new Error('wire ' + ref + ': ' + JSON.stringify(wire.error));
    let flag;
    if (target.kind === 'power' || target.kind === 'ground') {
      flag = await eda.sch_SourcePrimitiveComponent.addNetFlag({
        ...ctx,
        type: target.kind === 'power' ? 'Power' : 'Ground',
        net: target.net, x: x2, y: y2, rotation: 0, mirror: false,
      });
    } else {
      flag = await eda.sch_SourcePrimitiveAttribute.addNetLabel({
        ...ctx, net: target.net, x: x2, y: y2,
      });
    }
    if (flag && flag.ok === false) {
      throw new Error('flag ' + ref + ': ' + JSON.stringify(flag.error));
    }
    made.push({ ref, pin: pin.number ?? pin.name, net: target.net });
  }
  return made;
}

// ---- 第 5 步：虚线分区框 + 标题 ----
// 矩形/文本图元签名待 probe + doc api 校准，先留接口
async function drawZoneFrame(ctx, block, zone) {
  // TODO 校准后启用：
  // await eda.sch_SourcePrimitiveRectangle.add({ ...ctx,
  //   x1: zone.left, y1: zone.bottom, x2: zone.right, y2: zone.top,
  //   strokeStyle: 'dashed', strokeColor: block.color || '#0000FF' });
  // await eda.sch_SourcePrimitiveText.add({ ...ctx,
  //   text: block.title, x: zone.left + 10, y: zone.top - 15 });
  return { skipped: true, reason: '待 probe 校准图元签名' };
}

// ---- 主流程 ----
async function run(plan) {
  const ctx = await getCtx();
  const sheet = await getSheet(ctx);
  const zones = planZones(sheet);

  // 主控块排最前
  const blocks = [...plan.blocks].sort(
    (a, b) => (b.main ? 1 : 0) - (a.main ? 1 : 0));

  const report = { sheet, blocks: [] };
  for (const block of blocks) {
    const zone = zones[block.zone];
    if (!zone) throw new Error('未知功能区: ' + block.zone);
    const placed = await placeBlock(ctx, block, zone);
    const wired = await wireBlock(ctx, block, placed);
    const frame = await drawZoneFrame(ctx, block, zone);
    report.blocks.push({ id: block.id, zone: block.zone, placed, wired, frame });
  }

  // 第 6 步：等画布重建后读回验证
  await eda.sch_Document.waitForAllDocsConsistent();
  report.overlaps = await eda.sch_Document.checkComponentOverlaps();
  return report;
}

// 探查模式：只查图纸和分区，不放置任何器件
async function probeLayout() {
  const ctx = await getCtx();
  const sheet = await getSheet(ctx);
  return { ctx, sheet, zones: planZones(sheet) };
}

return await probeLayout();
