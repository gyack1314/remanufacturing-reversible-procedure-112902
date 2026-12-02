// 领域模型：把 DSL 中间表示或 inputs/*.json 适配为统一、经过校验的规程模型
import { Codes, DplError } from './errors.mjs';

// 资料未显式声明紧固件类型时使用的内置档案：bolt 可原样退回，clip 取下即耗尽
const DEFAULT_FASTENERS = Object.freeze({
  bolt: 'reusable',
  screw: 'reusable',
  clip: 'consumable',
  rivet: 'consumable',
});

function fail(code, message, details) {
  throw new DplError(code, message, details);
}

// 兼容现有 inputs/procedure.json + episodes.json 的适配器
export function irFromProcedureJson(procedure = {}, episode = {}) {
  const ir = {
    module: {
      id: 'module',
      serials: { ...(episode.parts || {}) },
      noSubstitute: episode.parts && episode.parts.module ? ['module'] : [],
      structure: Object.entries(procedure.structure || {}).map(([id, spec]) => ({
        id, heldBy: spec.heldBy ?? null, opens: [...(spec.opens || [])],
      })),
    },
    fasteners: {},
    stations: Object.fromEntries(Object.entries(procedure.stations || {}).map(
      ([id, spec]) => [id, { tools: [...(spec.tools || [])] }])),
    rules: Object.fromEntries((procedure.rules || []).map(
      (rule) => [rule.id, { requires: [...(rule.requires || [])] }])),
    stock: {},
    zones: (episode.controls?.independent || []).map((z) => ({
      id: z.id, part: z.part, heldBy: z.heldBy ?? null, recoverable: Boolean(z.recoverable),
    })),
    plans: [],
  };
  for (const [stationId, bins] of Object.entries(episode.stock || {})) {
    ir.stock[stationId] = {};
    for (const [fastener, serials] of Object.entries(bins)) ir.stock[stationId][fastener] = [...serials];
  }
  return ir;
}

export function buildModel(ir) {
  const model = {
    fasteners: new Map(),
    nodes: new Map(),
    serials: new Map(),
    noSubstitute: new Set(ir.module?.noSubstitute || []),
    stations: new Map(),
    rules: new Map(),
    zones: [],
    plans: ir.plans || [],
  };

  // 1. 紧固件档案（显式声明优先，否则回退内置档案；都没有则报错要求声明）
  for (const [id, kind] of Object.entries(ir.fasteners || {})) {
    model.fasteners.set(id, { id, kind, declared: true });
  }
  const ensureFastener = (id, where) => {
    if (!id) return;
    if (model.fasteners.has(id)) return;
    if (DEFAULT_FASTENERS[id]) {
      model.fasteners.set(id, { id, kind: DEFAULT_FASTENERS[id], declared: false });
    } else {
      fail(Codes.SCHEMA, `${where} 引用了未声明的紧固件 “${id}”，请先用 fastener ${id} reusable|consumable 声明`);
    }
  };

  // 2. 结构节点与可达图
  const referenced = new Set();
  for (const node of ir.module?.structure || []) {
    if (!node.id || model.nodes.has(node.id)) {
      fail(Codes.SCHEMA, `结构节点 “${node.id}” 缺失或重复声明`);
    }
    ensureFastener(node.heldBy, `节点 “${node.id}” 的 heldBy`);
    model.nodes.set(node.id, { id: node.id, heldBy: node.heldBy ?? null, opens: [...(node.opens || [])] });
    node.opens.forEach((child) => referenced.add(child));
  }
  if (!model.nodes.size) fail(Codes.SCHEMA, '规程没有声明任何结构节点');
  // 只出现在 opens 里的末端部件（如 JSON 资料里的 module）补为无固定的隐式节点；
  // DSL 路径 (allowImplicit !== false) 之外，未声明引用按悬空报错
  const allowImplicit = ir.allowImplicitNodes !== false;
  for (const node of model.nodes.values()) {
    for (const child of node.opens) {
      if (model.nodes.has(child)) continue;
      if (allowImplicit && referenced.has(child)) {
        model.nodes.set(child, { id: child, heldBy: null, opens: [], implicit: true });
      } else {
        fail(Codes.UNKNOWN_REF, `节点 “${node.id}” 的 opens 引用了不存在的节点 “${child}”`);
      }
    }
  }
  // 环检测（opens 边）
  const color = new Map();
  const visit = (id, path) => {
    if (color.get(id) === 1) fail(Codes.CYCLE, `可达关系存在环：${[...path, id].join(' -> ')}`);
    if (color.get(id) === 2) return;
    color.set(id, 1);
    for (const child of model.nodes.get(id).opens) visit(child, [...path, id]);
    color.set(id, 2);
  };
  for (const id of model.nodes.keys()) visit(id, []);

  // 开放者反查表：一个节点可能被多个上层节点遮蔽，全部打开后才可触及
  model.openers = new Map();
  for (const id of model.nodes.keys()) model.openers.set(id, []);
  for (const node of model.nodes.values()) {
    for (const child of node.opens) model.openers.get(child).push(node.id);
  }
  model.roots = [...model.nodes.keys()].filter((id) => !referenced.has(id));

  // 3. 实物序号：序号是证据身份，可赋给结构部件或紧固件；重复序号直接拒绝
  // backup 等备件虚拟条目登记到 spares，不参与结构与拆卸
  model.spares = new Map();
  for (const [partId, serial] of Object.entries(ir.module?.serials || {})) {
    if (!model.nodes.has(partId) && !model.fasteners.has(partId)) {
      if (partId === 'backup' || ir.module?.spareRoles?.includes(partId)) {
        model.spares.set(partId, serial);
        continue;
      }
      fail(Codes.UNKNOWN_REF, `“${partId}” 既不是结构部件也不是紧固件，无法赋予实物序号 ${serial}`);
    }
    if ([...model.serials.values()].includes(serial)) fail(Codes.SCHEMA, `实物序号 ${serial} 被赋给了多个部件，证据身份必须唯一`);
    model.serials.set(partId, serial);
  }
  for (const id of model.noSubstitute) {
    if (!model.nodes.has(id)) fail(Codes.UNKNOWN_REF, `noSubstitute 引用了不存在的部件 “${id}”`);
  }

  // 4. 工位、工具与库存
  for (const [id, spec] of Object.entries(ir.stations || {})) {
    const tools = new Set();
    for (const tool of spec.tools || []) {
      const [action, fastener] = String(tool).split(':');
      if (!['release', 'replace'].includes(action) || !fastener) {
        fail(Codes.SCHEMA, `工位 “${id}” 的工具 “${tool}” 必须形如 release:<紧固件> 或 replace:<紧固件>`);
      }
      ensureFastener(fastener, `工位 “${id}” 的工具`);
      tools.add(tool);
    }
    const stock = new Map();
    for (const [fastener, serials] of Object.entries(ir.stock?.[id] || {})) {
      ensureFastener(fastener, `工位 “${id}” 的库存`);
      stock.set(fastener, [...serials]);
    }
    model.stations.set(id, { id, tools, stock });
  }
  if (!model.stations.size) fail(Codes.SCHEMA, '规程没有声明任何工位');

  // 5. 重新装配承诺规则
  for (const [id, spec] of Object.entries(ir.rules || {})) {
    const requires = (spec.requires || []).map((token) => {
      const [kind, ref] = String(token).split(':');
      if (!['same', 'new'].includes(kind)) fail(Codes.SCHEMA, `规则 “${id}” 的承诺 “${token}” 必须以 same: 或 new: 开头`);
      if (!model.fasteners.has(ref) && !model.nodes.has(ref)) {
        fail(Codes.UNKNOWN_REF, `规则 “${id}” 的承诺引用了不存在的部件或紧固件 “${ref}”`);
      }
      return { kind, ref };
    });
    model.rules.set(id, { id, requires });
  }

  // 6. 独立分区：自带实物序号，可与整件解耦恢复
  model.zones = (ir.zones || []).map((zone) => ({
    id: zone.id,
    part: zone.part,
    heldFastener: model.fasteners.has(zone.heldBy) ? zone.heldBy : null,
    heldSerial: model.fasteners.has(zone.heldBy) ? null : zone.heldBy,
    recoverable: Boolean(zone.recoverable),
  }));

  model.isReachable = (nodeId, opened) =>
    model.openers.get(nodeId).every((opener) => opened.has(opener));

  return model;
}
