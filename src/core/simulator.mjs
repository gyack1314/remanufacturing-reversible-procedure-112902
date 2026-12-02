// 本地模拟器：实物序号状态机，覆盖拆装、移动、领走、取消、备件接管与追溯
// 所有操作只修改内存状态，不触达外部系统
import { Codes, DplError } from './errors.mjs';

class Simulation {
  constructor(model, { workOrder = 'WO', station = [...model.stations.keys()][0] } = {}) {
    this.model = model;
    this.workOrder = workOrder;
    this.station = station;
    this.opened = new Set();
    this.items = new Map(); // 部件 id -> 实物条目
    this.fastenerStates = new Map(); // fastener id -> Map(序号/占位 -> 状态)
    this.locations = new Map(); // 序号 -> 当前实物位置
    this.history = [];
    this.offers = [];
    this.cancelled = false;
    this.zones = new Map();
    this.stockUsed = new Map();

    for (const id of model.nodes.keys()) {
      const serial = model.serials.get(id) ?? `${id}#unserialized`;
      this.items.set(id, {
        part: id,
        serial,
        status: 'installed',
        location: null,
        takenBy: null,
      });
      this.locations.set(serial, `assembly:${id}`);
    }
    for (const node of model.nodes.values()) {
      if (!node.heldBy) continue;
      const serial = model.serials.get(node.heldBy) ?? `${node.heldBy}@${node.id}`;
      if (!this.fastenerStates.has(node.heldBy)) this.fastenerStates.set(node.heldBy, new Map());
      this.fastenerStates.get(node.heldBy).set(serial, {
        fastener: node.heldBy,
        serial,
        owner: node.id,
        status: 'in-place',
      });
      this.locations.set(serial, `assembly:${node.id}`);
    }
    for (const zone of model.zones) {
      this.zones.set(zone.id, {
        ...zone,
        partSerial: zone.part,
        fastenerSerial: zone.heldSerial ?? `${zone.heldFastener}@${zone.id}`,
        opened: false,
        removed: false,
        location: null,
        takenBy: null,
        recoveryAuthorized: zone.recoverable,
      });
    }
  }

  log(event) {
    const entry = { seq: this.history.length + 1, at: this.station, ...event };
    this.history.push(entry);
    return entry;
  }

  assertActive() {
    if (this.cancelled) throw new DplError(Codes.NO_AUTHORIZATION, `工单 ${this.workOrder} 已取消，不能继续执行原工序，请先生成接续恢复工序`);
  }

  // open <节点>：松开固定并开放后续可达区域
  open(nodeId) {
    this.assertActive();
    const node = this.model.nodes.get(nodeId);
    if (!node) throw new DplError(Codes.UNKNOWN_REF, `结构中没有节点 “${nodeId}”`);
    if (this.opened.has(nodeId)) return this.log({ type: 'open', node: nodeId, noop: true });
    if (!this.model.isReachable(nodeId, this.opened)) {
      const blockers = this.model.openers.get(nodeId).filter((id) => !this.opened.has(id));
      throw new DplError(Codes.NOT_REACHABLE,
        `节点 ${nodeId} 当前不可触及：仍被 ${blockers.join('、')} 遮蔽，需要先打开遮蔽节点`);
    }
    const tool = `release:${node.heldBy}`;
    if (!this.model.stations.get(this.station).tools.has(tool)) {
      throw new DplError(Codes.CAPABILITY, `工位 ${this.station} 没有工具 ${tool}，不能松开 ${nodeId}`);
    }
    this.opened.add(nodeId);
    const item = this.items.get(nodeId);
    if (item && item.status === 'installed') item.status = 'opened';
    const bag = this.fastenerStates.get(node.heldBy);
    const record = [...bag.values()].find((r) => r.owner === nodeId);
    const kind = this.model.fasteners.get(node.heldBy).kind;
    if (kind === 'consumable') {
      record.status = 'consumed';
      this.locations.set(record.serial, `scrap@${this.station}`);
    } else {
      record.status = 'released';
      this.locations.set(record.serial, `bench@${this.station}`);
    }
    return this.log({ type: 'open', node: nodeId, fastener: node.heldBy, fastenerSerial: record.serial, fastenerKind: kind });
  }

  // move <部件> <实物位置>：拆下并放到托盘/台面
  move(partId, location) {
    this.assertActive();
    const item = this.items.get(partId);
    if (!item) throw new DplError(Codes.UNKNOWN_REF, `结构中没有部件 “${partId}”`);
    if (item.status === 'taken') {
      throw new DplError(Codes.ALREADY_TAKEN, `部件 ${partId}（${item.serial}）已被领走，不能再移动`);
    }
    if (!this.model.isReachable(partId, this.opened)) {
      throw new DplError(Codes.NOT_REACHABLE, `部件 ${partId} 尚未可触及：遮蔽它的节点还没有打开`);
    }
    // 两个不同实物序号落到同一位置即证据冲突；模拟不阻止，但留下违规记录
    let collision = false;
    for (const [serial, loc] of this.locations) {
      if (loc === location && serial !== item.serial) {
        collision = true;
        this.log({ type: 'evidence-collision', location, serials: [serial, item.serial],
          message: `${serial} 与 ${item.serial} 进入同一位置 ${location}，逆向无法区分证据` });
        break;
      }
    }
    item.status = 'removed';
    item.location = location;
    this.locations.set(item.serial, location);
    return this.log({ type: 'move', part: partId, serial: item.serial, location, collision });
  }

  // taken <位置> <序号>：另一工位实际领走，属于已交接，不可直接撤回
  taken(location, serial, byStation = null) {
    this.assertActive();
    const partId = [...this.items.entries()].find(([, it]) => it.serial === serial)?.[0];
    if (!partId) throw new DplError(Codes.UNKNOWN_REF, `没有序号为 ${serial} 的在管部件`);
    const item = this.items.get(partId);
    if (item.status !== 'removed' || item.location !== location) {
      throw new DplError(Codes.NOT_REACHABLE, `序号 ${serial} 当前不在位置 ${location}（实际：${item.status}${item.location ? '@' + item.location : ''}），不能登记领走`);
    }
    item.status = 'taken';
    item.takenBy = byStation ?? location;
    this.locations.set(serial, `handed:${item.takenBy}`);
    return this.log({ type: 'taken', part: partId, serial, from: location, takenBy: item.takenBy });
  }

  // offer <来源> <序号>：外部提供备件；命中禁替代清单则拒绝
  offer(source, serial) {
    const forbiddenPart = [...this.model.noSubstitute].find((partId) => {
      const current = this.items.get(partId);
      return current && current.status === 'taken';
    });
    if (forbiddenPart) {
      const original = this.items.get(forbiddenPart);
      const error = new DplError(Codes.SUBSTITUTE_FORBIDDEN,
        `拒绝备件 ${serial}：部件 ${forbiddenPart}（原序号 ${original.serial}）规定不得用备件替代，备件不能兑现回装承诺`);
      this.log({ type: 'offer', source, serial, accepted: false, reason: error.message });
      throw error;
    }
    this.offers.push({ source, serial, at: this.station });
    this.locations.set(serial, `offered:${source}`);
    return this.log({ type: 'offer', source, serial, accepted: true });
  }

  // cancel：固化状态并按 实际拆下/已领走/只在计划里 分类归属
  cancel() {
    if (this.cancelled) return this.getSnapshot();
    this.cancelled = true;
    return this.log({ type: 'cancel' }), this.getSnapshot();
  }

  // lookup <部件或节点>：回查实物落实到哪个位置、是哪条授权/工序导致仍不能恢复
  lookup(partId) {
    const node = this.model.nodes.get(partId);
    const item = this.items.get(partId);
    if (!node) throw new DplError(Codes.UNKNOWN_REF, `结构中没有节点 “${partId}”`);
    const trail = this.history.filter((e) =>
      e.node === partId || e.part === partId ||
      (e.serials && item && e.serials.includes(item.serial)));
    const result = {
      part: partId,
      reachable: this.model.isReachable(partId, this.opened),
      opened: this.opened.has(partId),
      serial: item?.serial ?? null,
      status: item?.status ?? 'n/a',
      location: item ? (this.locations.get(item.serial) ?? item.location) : null,
      takenBy: item?.takenBy ?? null,
      trail,
    };
    if (item?.status === 'taken') {
      result.blockingAuthorization = `领走交接（事件 #${trail.filter((e) => e.type === 'taken').at(-1)?.seq ?? '?'}，接收方 ${item.takenBy}）：取回授权未确认前不能恢复`;
    }
    const holder = this.model.nodes.get(partId)?.heldBy;
    if (holder && this.model.fasteners.get(holder)?.kind === 'consumable' && this.opened.has(partId)) {
      result.blockingFastener = `固定件 ${holder} 为消耗件，恢复需要 replace:${holder} 授权与库存`;
    }
    return result;
  }

  getSnapshot() {
    return {
      workOrder: this.workOrder,
      station: this.station,
      cancelled: this.cancelled,
      opened: new Set(this.opened),
      items: new Map([...this.items].map(([k, v]) => [k, { ...v }])),
      consumedFasteners: new Set(
        [...this.fastenerStates].flatMap(([f, bag]) =>
          [...bag.values()].filter((r) => r.status === 'consumed').map(() => f))),
      stockUsed: new Map([...this.stockUsed].map(([s, m]) => [s, new Map(m)])),
      zones: new Map([...this.zones].map(([k, v]) => [k, { ...v }])),
      locations: new Map(this.locations),
      history: this.history.map((e) => ({ ...e })),
    };
  }
}

// 独立分区恢复：能恢复时不必跟随整件重来
function recoverZone(zone) {
  if (!zone.recoverable && !zone.recoveryAuthorized) {
    return { ok: false, reason: `分区 ${zone.id} 没有恢复授权`, zone: zone.id };
  }
  if (zone.takenBy) {
    return { ok: false, reason: `分区 ${zone.id} 的部件 ${zone.partSerial} 已被 ${zone.takenBy} 领走，等待取回授权`, zone: zone.id };
  }
  const steps = [];
  if (zone.removed) steps.push({ action: 'reinstall', part: zone.id, serial: zone.partSerial });
  if (zone.opened) {
    steps.push(zone.heldFastener
      ? { action: 'refasten', zone: zone.id, fastener: zone.heldFastener, mode: 'replacement-required' }
      : { action: 'refasten', zone: zone.id, serial: zone.fastenerSerial, mode: 'original' });
  }
  // 分区没有被拆解动作触及：无需恢复步骤，但授权仍在，视为可独立恢复
  return { ok: true, zone: zone.id, scope: 'independent-zone', steps };
}

// 生成接续恢复工序；仅当知道部件在哪、仍可取回、且重新装配授权仍在时才可完整恢复
export function buildRecovery(model, snapshot, { station, authorization, retrievalAuthorizations = new Set() } = {}) {
  if (!snapshot.cancelled) throw new DplError(Codes.NO_AUTHORIZATION, '工单尚未取消，无需生成接续恢复工序');
  if (!model.rules.has(authorization)) throw new DplError(Codes.UNKNOWN_REF, `授权规则 “${authorization}” 不存在`);
  if (!model.stations.has(station)) throw new DplError(Codes.UNKNOWN_REF, `工位 “${station}” 不存在`);
  const rule = model.rules.get(authorization);
  const stationModel = model.stations.get(station);
  const blockers = [];
  const steps = [];

  // 1. 已领走部件：位置可知 + 可取回授权 + 原件承诺（禁替代）
  for (const [partId, item] of snapshot.items) {
    if (item.status !== 'taken') continue;
    const needSame = rule.requires.some((p) => p.kind === 'same' && (p.ref === partId || model.noSubstitute.has(partId)));
    if (!retrievalAuthorizations.has(item.takenBy)) {
      blockers.push({ code: Codes.NO_AUTHORIZATION, part: partId, serial: item.serial,
        reason: `部件 ${partId}（${item.serial}）在 ${item.takenBy} 处，缺少针对该工位的取回授权` });
      continue;
    }
    if (model.noSubstitute.has(partId) || needSame) {
      steps.push({ action: 'retrieve', part: partId, serial: item.serial, from: item.takenBy, mode: 'original-only' });
    } else {
      steps.push({ action: 'retrieve', part: partId, serial: item.serial, from: item.takenBy });
    }
  }

  // 2. 已拆下但未交接：位置明确即可直接取回
  for (const [partId, item] of snapshot.items) {
    if (item.status === 'removed' && item.location) {
      steps.push({ action: 'retrieve', part: partId, serial: item.serial, from: item.location });
    }
  }

  // 3. 消耗型固定件：确认更换授权（replace 工具 + 库存 + 规则允许 new）
  for (const fastener of snapshot.consumedFasteners) {
    const allowsNew = rule.requires.some((p) => p.kind === 'new' && p.ref === fastener);
    const demandsSame = rule.requires.some((p) => p.kind === 'same' && p.ref === fastener);
    const stock = stationModel.stock.get(fastener) || [];
    const usedCount = snapshot.stockUsed?.get(station)?.get(fastener)?.size || 0;
    if (demandsSame || (!allowsNew && rule.requires.some((p) => p.ref === fastener))) {
      blockers.push({ code: Codes.PROMISE_BROKEN, fastener,
        reason: `授权 ${authorization} 要求 ${fastener} 原件回装，但该固定件取下即耗尽，无法兑现` });
    } else if (!stationModel.tools.has(`release:${fastener}`)) {
      blockers.push({ code: Codes.CAPABILITY, fastener, reason: `工位 ${station} 缺少 release:${fastener} 工具，无法承接该固定件的恢复工序` });
    } else if (!stationModel.tools.has(`replace:${fastener}`)) {
      blockers.push({ code: Codes.CAPABILITY, fastener, reason: `工位 ${station} 缺少 replace:${fastener} 工具` });
    } else if (stock.length - usedCount <= 0) {
      blockers.push({ code: Codes.CAPABILITY, fastener, reason: `工位 ${station} 没有新 ${fastener} 库存，需要补料或更换工位` });
    } else {
      steps.push({ action: 'replace-fastener', fastener, serial: stock[usedCount], mode: 'new-from-stock' });
    }
  }

  // 4. 逆序回装（只覆盖已经实际打开的节点）
  const openedDesc = [...snapshot.opened].reverse();
  for (const nodeId of openedDesc) {
    const node = model.nodes.get(nodeId);
    if (!node?.heldBy) continue;
    const fastener = node.heldBy;
    const consumed = snapshot.consumedFasteners.has(fastener);
    steps.push({ action: 'close', node: nodeId, fastener,
      mode: consumed ? 'with-replacement' : 'original-reusable' });
  }

  // 5. 独立分区：能恢复的分区独立恢复，不跟随整件
  const zoneReports = [...snapshot.zones.values()].map(recoverZone);
  for (const report of zoneReports) {
    if (!report.ok) blockers.push({ code: Codes.NO_AUTHORIZATION, zone: report.zone, reason: report.reason });
  }

  const parked = blockers.some((b) => b.code === Codes.NO_AUTHORIZATION || b.code === Codes.PROMISE_BROKEN ||
    b.code === Codes.SUBSTITUTE_FORBIDDEN);
  const partsParked = blockers.filter((b) => b.part).map((b) => b.part);

  return {
    workOrder: snapshot.workOrder,
    station,
    authorization,
    status: blockers.length === 0 ? 'RECOVERABLE' : parked ? 'PARKED_UNRECOVERED' : 'BLOCKED_NEEDS_CAPABILITY',
    steps,
    blockers,
    zoneReports,
    partsParked,
    resumable: blockers.length === 0,
    note: blockers.length === 0 ? '可按接续工序恢复并重新装配'
      : parked ? '存在授权/承诺阻断：按未恢复暂存，不得假装恢复'
      : '补齐工具或库存后即可继续，无需另找授权',
  };
}

// 运营视图：哪些订单更换后可继续，哪些只能按未恢复暂存
export function orderRecoveryPortfolio(model, snapshotsByOrder, optionsByOrder) {
  return [...snapshotsByOrder.entries()].map(([orderId, snapshot]) => ({
    orderId,
    ...buildRecovery(model, snapshot, optionsByOrder.get(orderId)),
  }));
}

export { Simulation };
