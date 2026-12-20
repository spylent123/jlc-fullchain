// pin-stub.js — 引脚引线规范化（按官方 CLI 示例的方式）
// 官方做法：
//   1. SCH_SourcePin.getGeometry() 读引脚连接点、side、direction、bodyBBox
//      —— 引脚坐标永远不自己算
//   2. sch_SourcePrimitiveWire.add() 画导线，端点必须与引脚点精确重合，
//      只走水平/垂直段，不自动吸附、不合并
//   3. 电源/地用 addNetFlag，信号网用 addNetLabel，放在引线末端
//
// 我们的规范（解决 easyeda-agent 标签挤在引脚上的问题）：
//   - 每个引脚向外引出统一长度 STUB 的导线
//   - 标签/标志放在引线末端，朝向与引脚方向一致
//   - 电源朝上、地朝下（由 direction 决定，不写死）

const STUB = 20; // 引线长度，单位 0.01 inch（= 0.2 inch）

// direction -> 引出向量。getGeometry 返回的 direction 取值
// 以探查结果为准，这里先按常见约定写，跑通后校准。
const DIR_VEC = {
  left: [-1, 0],
  right: [1, 0],
  up: [0, 1],
  down: [0, -1],
  // 角度形式兜底：0=右 90=上 180=左 270=下
  0: [1, 0],
  90: [0, 1],
  180: [-1, 0],
  270: [0, -1],
};

async function getCtx() {
  const p = await eda.dmt_Project.getCurrentProjectInfo();
  return {
    projectId: p.uuid,
    schematicName: p.data[0].schematic.name,
    pageName: p.data[0].schematic.page[0].name,
  };
}

// 给一个器件的指定引脚引出导线并挂网络标签/标志
// pinNetMap: { 引脚号或引脚名: { net: 'VCC', kind: 'power'|'ground'|'signal' } }
async function stubPins(ctx, primitiveId, pinNetMap) {
  const geo = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId });
  if (!geo.ok) throw new Error('getGeometry: ' + JSON.stringify(geo.error));

  const made = [];
  for (const pin of geo.value) {
    const key = pin.number ?? pin.name;
    const target = pinNetMap[key];
    if (!target) continue;

    const vec = DIR_VEC[pin.direction] || DIR_VEC[pin.side];
    if (!vec) throw new Error('未知引脚方向: ' + JSON.stringify(pin));

    const x1 = pin.x, y1 = pin.y;
    const x2 = x1 + vec[0] * STUB;
    const y2 = y1 + vec[1] * STUB;

    // 引线
    const wire = await eda.sch_SourcePrimitiveWire.add({
      ...ctx, line: [x1, y1, x2, y2], net: target.net,
    });
    if (!wire.ok) throw new Error('wire ' + key + ': ' + JSON.stringify(wire.error));

    // 标签/标志放引线末端
    let flag;
    if (target.kind === 'power' || target.kind === 'ground') {
      flag = await eda.sch_SourcePrimitiveComponent.addNetFlag({
        ...ctx,
        type: target.kind === 'power' ? 'Power' : 'Ground',
        net: target.net,
        x: x2, y: y2,
        rotation: target.kind === 'power' ? 0 : 0,
        mirror: false,
      });
    } else {
      // 信号网标签：字段以 doc api 为准
      // lceda-pro doc api --class-name SCH_SourcePrimitiveAttribute --method-name addNetLabel
      flag = await eda.sch_SourcePrimitiveAttribute.addNetLabel({
        ...ctx, net: target.net, x: x2, y: y2,
      });
    }
    if (flag && flag.ok === false) {
      throw new Error('flag ' + key + ': ' + JSON.stringify(flag.error));
    }
    made.push({ pin: key, net: target.net, from: [x1, y1], to: [x2, y2] });
  }
  return made;
}

// 探查模式：不写任何东西，只把第一个器件的引脚几何原样返回，
// 用来校准 direction/side 的取值和 pin 字段名。
async function probePinGeometry() {
  const ctx = await getCtx();
  const comps = await eda.sch_PrimitiveComponent.getAll();
  const sheet = comps.find((c) =>
    String(c.getState_Name?.() || '').includes('Drawing'));
  const first = comps.find((c) => c !== sheet);
  if (!first) return { ctx, error: '当前页没有器件' };
  const pid = first.getState_PrimitiveId();
  const geo = await eda.sch_SourcePin.getGeometry({ ...ctx, primitiveId: pid });
  return { ctx, primitiveId: pid, geometry: geo };
}

return await probePinGeometry();
