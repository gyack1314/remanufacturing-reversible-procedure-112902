// 规程编译器：按工位能力与重新装配承诺生成可执行工序，并说明从某实物状态能兑现哪些承诺
import { Codes, DplError } from './errors.mjs';

// opens 边的确定性拓扑序（Kahn，并列时按名称排序）
function topoOrder(model) {
  const indegree = new Map([...model.nodes.keys()].map((id) => [id, 0]));
  for (const node of model.nodes.values()) {
    for (const child of node.opens) indegree.set(child, indegree.get(child) + 1);
  }
  const ready = [...indegree.entries()].filter(([, n]) => n === 0).map(([id]) => id).sort();
  const order = [];
  while (ready.length) {
    const id = ready.shift();
    order.push(id);
    for (const child of model.nodes.get(id).opens) {
      indegree.set(child, indegree.get(child) - 1);
      if (indegree.get(child) === 0) {
        ready.push(child);
        ready.sort();
      }
    }
  }
  if (order.length !== model.nodes.size) throw new DplError(Codes.CYCLE, '可达关系存在环，无法确定工序顺序');
  return order;
}

// 评估单条承诺在给定实物状态下能否兑现；state 为 Simulation.getSnapshot()，省略时按全新实物静态评估
function evaluatePromise(model, promise, state) {
  const { kind, ref } = promise;
  const isFastener = model.fasteners.has(ref);

  if (kind === 'same') {
    if (isFastener) {
      // same:<紧固件>：原件仍在或可复原（reusable 且未耗尽）
      if (model.fasteners.get(ref).kind === 'reusable') return { ok: true };
      if (state?.consumed?.has(ref)) return { ok: false, reason: `${ref} 属于取下即耗尽的固定件，无法用原件兑现 same:${ref}` };
      // 消耗件即使尚未拆下，拆卸承诺在类型上就不可兑现（静态编译同样判失败）
      return { ok: false, conditional: state === null,
        reason: `${ref} 为消耗件，取下即耗尽，same:${ref} 承诺无法通过拆卸兑现，需改用 new:${ref} 规则` };
    }
    // same:<部件>：部件未被领走，或仍可从已知位置取回
    const item = state?.items?.get(ref);
    if (!item || item.status === 'installed' || item.status === 'removed') return { ok: true };
    if (item.status === 'taken') {
      return { ok: false, reason: `部件 ${ref}（序号 ${item.serial ?? '未知'}）已由工位 ${item.takenBy} 领走，未确认可取回，不能按原件回装` };
    }
    return { ok: true };
  }

  // new:<引用>：需要更换件库存
  if (!isFastener) return { ok: false, reason: `new: 只适用于紧固件，${ref} 是结构部件` };
  return { ok: true };
}

function stationHasReplacementStock(model, stationId, fastener, state) {
  const station = model.stations.get(stationId);
  const stock = station.stock.get(fastener) || [];
  const used = state?.stockUsed?.get(stationId)?.get(fastener)?.size || 0;
  return stock.length - used > 0;
}

export function compile(model, { station, rule, state = null, planId = null } = {}) {
  if (!model.stations.has(station)) {
    throw new DplError(Codes.UNKNOWN_REF, `工位 “${station}” 不在工位清单中`);
  }
  if (!model.rules.has(rule)) {
    throw new DplError(Codes.UNKNOWN_REF, `承诺规则 “${rule}” 不在规程中`);
  }
  const stationModel = model.stations.get(station);
  const ruleModel = model.rules.get(rule);
  const order = topoOrder(model);
  const gaps = [];
  const steps = [];
  const replacements = new Map(); // fastener -> 需求数
  const noteGap = (code, message) => gaps.push({ code, message });

  for (const nodeId of order) {
    const node = model.nodes.get(nodeId);
    if (!node.heldBy) continue;
    const fastener = node.heldBy;
    const kind = model.fasteners.get(fastener).kind;
    const canRelease = stationModel.tools.has(`release:${fastener}`);
    const canReplace = stationModel.tools.has(`replace:${fastener}`);
    const alreadyOpen = state?.opened?.has(nodeId);
    if (!canRelease && !alreadyOpen) {
      noteGap(Codes.CAPABILITY, `工位 ${station} 缺少 release:${fastener} 工具，无法松开节点 ${nodeId} 的固定`);
    }
    const promise = ruleModel.requires.find((p) => p.ref === fastener);
    const needsNew = kind === 'consumable' || promise?.kind === 'new';
    if (needsNew) {
      replacements.set(fastener, (replacements.get(fastener) || 0) + 1);
      if (!canReplace) noteGap(Codes.CAPABILITY, `工位 ${station} 缺少 replace:${fastener} 工具，无法投入更换件`);
      if (!stationHasReplacementStock(model, station, fastener, state)) {
        noteGap(Codes.CAPABILITY, `工位 ${station} 的库存没有可用于 ${nodeId} 的新 ${fastener}`);
      }
    }
    steps.push({
      index: steps.length + 1,
      action: 'open',
      node: nodeId,
      serial: model.serials.get(nodeId) ?? null,
      fastener,
      fastenerKind: kind,
      reversible: kind === 'reusable' && !needsNew,
      requiresTool: needsNew ? `release:${fastener} + replace:${fastener}` : `release:${fastener}`,
      alreadyOpen: Boolean(alreadyOpen),
    });
  }

  // 承诺逐条兑现性（结合给定实物状态）
  const promiseReport = ruleModel.requires.map((p) => {
    const result = evaluatePromise(model, p, state);
    const entry = { require: `${p.kind}:${p.ref}`, ok: result.ok };
    if (!result.ok) {
      entry.reason = result.reason;
      noteGap(Codes.PROMISE_BROKEN, result.reason);
    }
    if (result.conditional) entry.conditional = true;
    return entry;
  });

  // 禁替代件保护：若某部件已被领走且规则要求原件，备件不能顶替
  for (const partId of model.noSubstitute) {
    const item = state?.items?.get(partId);
    if (item?.status === 'taken') {
      noteGap(Codes.SUBSTITUTE_FORBIDDEN,
        `部件 ${partId}（序号 ${item.serial}）禁止备件替代，已被 ${item.takenBy} 领走，回装授权不能由备件兑现`);
    }
  }

  // 逆向回装工序（仅在承诺可兑现时才是可执行的）
  const reverseSteps = [];
  for (let i = order.length - 1; i >= 0; i--) {
    const node = model.nodes.get(order[i]);
    if (!node.heldBy) continue;
    const fastener = node.heldBy;
    const needsNew = replacements.has(fastener);
    reverseSteps.push({
      index: reverseSteps.length + 1,
      action: 'close',
      node: node.id,
      fastener,
      useOriginal: !needsNew && model.fasteners.get(fastener).kind === 'reusable',
    });
  }

  // 证据路由与托盘冲突
  const routes = (model.plans.find((p) => p.id === planId)?.routes) || [];
  const evidenceCollisions = [];
  const seenLocations = new Map();
  for (const route of routes) {
    if (!model.nodes.has(route.part)) {
      throw new DplError(Codes.UNKNOWN_REF, `计划 ${planId} 把不存在的部件 ${route.part} 路由到 ${route.location}`);
    }
    const serial = model.serials.get(route.part) || route.part;
    if (seenLocations.has(route.location)) {
      const message = `位置 ${route.location} 同时承接 ${seenLocations.get(route.location)} 与 ${serial}（部件 ${route.part}）：逆向顺序正确也无法区分证据`;
      evidenceCollisions.push({ code: Codes.EVIDENCE_COLLISION, location: route.location, message });
      gaps.push({ code: Codes.EVIDENCE_COLLISION, message });
    } else {
      seenLocations.set(route.location, serial);
    }
  }

  const replacementList = [...replacements.entries()].map(([fastener, count]) => {
    const stock = stationModel.stock.get(fastener) || [];
    const used = state?.stockUsed?.get(station)?.get(fastener)?.size || 0;
    return { fastener, count, available: stock.length - used };
  });

  return {
    station,
    rule,
    executable: gaps.length === 0,
    verdict: gaps.length === 0 ? 'FEASIBLE' : 'INFEASIBLE',
    steps,
    reverseSteps,
    replacements: replacementList,
    replacementCount: replacementList.reduce((sum, r) => sum + r.count, 0),
    promises: promiseReport,
    evidenceCollisions,
    gaps,
  };
}

// 比较同一工位上各规则：既能保留逆向承诺又少换料的优先；并列按规则名保证确定性
export function rankRules(model, { station, state = null } = {}) {
  return [...model.rules.keys()]
    .map((rule) => compile(model, { station, rule, state }))
    .sort((a, b) =>
      (Number(!a.executable) - Number(!b.executable)) ||
      a.replacementCount - b.replacementCount ||
      (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
}

// 目标能力不足时，说明有哪些工单需要另找工位：跨工位重跑编译
export function findCapableStations(model, { rule, state = null } = {}) {
  return [...model.stations.keys()].map((station) => {
    const report = compile(model, { station, rule, state });
    return {
      station,
      executable: report.executable,
      replacementCount: report.replacementCount,
      gaps: report.gaps,
    };
  }).sort((a, b) =>
    (Number(b.executable) - Number(a.executable)) ||
    a.replacementCount - b.replacementCount ||
    (a.station < b.station ? -1 : 1));
}
