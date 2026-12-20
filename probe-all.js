// probe-all.js — 一次探查：图框尺寸 + 包围盒 + 图元盘点 + 引脚几何
// 用法：lceda-pro invoke --session <id> --code-file probe-all.js | Out-String
// 借鉴 easyeda-agent 的 typed action + 读回验证思路，pcb-jlc-design 的证据分层思路。

function safe(fn) {
  try { return fn(); } catch (e) { return 'ERR:' + e.message; }
}
async function safeAsync(fn) {
  try { return await fn(); } catch (e) { return 'ERR:' + e.message; }
}

// 把一个图元对象上所有 getState_* 无参 getter 全部读出来
function dumpStates(obj) {
  const out = {};
  let proto = obj;
  const seen = new Set();
  while (proto && proto !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key.startsWith('getState_') && !seen.has(key)) {
        seen.add(key);
        out[key.replace('getState_', '')] = safe(() => obj[key]());
      }
    }
    proto = Object.getPrototypeOf(proto);
  }
  return out;
}

const result = {};

// 1. 环境
result.env = {
  isClient: safe(() => eda.sys_Environment.isClient()),
  halfOffline: safe(() => eda.sys_Environment.isHalfOfflineMode()),
  version: safe(() => eda.sys_Environment.getEditorCurrentVersion()),
};

// 2. 所有器件 + 图框识别
const comps = await eda.sch_PrimitiveComponent.getAll();
result.totalComponents = comps.length;
result.components = comps.map((c) => ({
  designator: safe(() => c.getState_Designator()),
  name: safe(() => c.getState_Name()),
  type: safe(() => c.getState_ComponentType()),
  x: safe(() => c.getState_X()),
  y: safe(() => c.getState_Y()),
}));

const sheetComp = comps.find((c) =>
  String(safe(() => c.getState_Name()) || '').includes('Drawing'));

// 3. 图框全部状态字段（找包围盒/宽高字段）
result.sheet = sheetComp ? dumpStates(sheetComp) : null;

// 4. 第一个非图框器件的全部状态 + 引脚坐标（验证引脚几何读法）
const firstReal = comps.find((c) => c !== sheetComp);
if (firstReal) {
  result.sampleComponent = dumpStates(firstReal);
  const pid = safe(() => firstReal.getState_PrimitiveId());
  result.samplePrimitiveId = pid;
  const pins = await safeAsync(() =>
    eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(pid));
  result.samplePins = Array.isArray(pins)
    ? pins.map((p) => dumpStates(p))
    : pins;
}

// 5. 其他图元盘点：导线、矩形（虚线框要用）、文本（分区标题要用）
for (const [label, api] of [
  ['wires', 'sch_PrimitiveWire'],
  ['rectangles', 'sch_PrimitiveRectangle'],
  ['texts', 'sch_PrimitiveText'],
]) {
  result[label] = await safeAsync(async () => {
    const ids = await eda[api].getAllPrimitiveId();
    return { count: ids.length, sampleIds: ids.slice(0, 3) };
  });
}

// 6. 库搜索能力探查：列出 eda 上所有 lib_* 入口及其方法名
//    目的：确认能不能通过 API 查器件的基础库/扩展库属性、库存、价格，
//    这决定选型评分（基础库优先）能不能自动化。
result.libApis = {};
for (const key of Object.keys(eda)) {
  if (key.toLowerCase().includes('lib')) {
    const obj = eda[key];
    const methods = new Set();
    let proto = obj;
    while (proto && proto !== Object.prototype) {
      for (const m of Object.getOwnPropertyNames(proto)) {
        if (typeof obj[m] === 'function' && m !== 'constructor') methods.add(m);
      }
      proto = Object.getPrototypeOf(proto);
    }
    result.libApis[key] = [...methods].sort();
  }
}

return result;
