import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Codes, DplError } from '../src/core/errors.mjs';
import { irFromProcedureJson, buildModel } from '../src/core/model.mjs';
import { buildRecovery, orderRecoveryPortfolio, Simulation } from '../src/core/simulator.mjs';
import { runEpisode, runEvents, runNotYetTakenControl } from '../src/core/episode.mjs';

const root = new URL('../', import.meta.url);
const procedureJson = JSON.parse(await readFile(new URL('inputs/procedure.json', root)));
const episodeJson = JSON.parse(await readFile(new URL('inputs/episodes.json', root)));
const model = () => buildModel(irFromProcedureJson(procedureJson, episodeJson));

test('可达性：遮蔽节点未打开时不能触及内层，按 opens 顺序逐层开放', () => {
  const sim = new Simulation(model(), { station: 'deep' });
  assert.throws(() => sim.move('module', 'bench2'), (e) => e.code === Codes.NOT_REACHABLE);
  assert.throws(() => sim.open('tray'), (e) => e.code === Codes.NOT_REACHABLE && /cover/.test(e.message));
  sim.open('cover');
  assert.doesNotThrow(() => sim.open('tray')); // cover 打开后 tray 区域可触及
});

test('front 工位缺少 release:clip，打开 tray 被工位能力拦截', () => {
  const sim = new Simulation(model(), { station: 'front' });
  sim.open('cover');
  assert.throws(() => sim.open('tray'), (e) => e.code === Codes.CAPABILITY && /release:clip/.test(e.message));
});

test('clip 取下即耗尽并进入报废位置，bolt 可复用留在台面', () => {
  const sim = new Simulation(model(), { station: 'deep' });
  sim.open('cover');
  sim.open('tray');
  const snap = sim.getSnapshot();
  assert.deepEqual([...snap.consumedFasteners], ['clip']);
  assert.equal(snap.locations.get('p2'), 'scrap@deep');
  assert.equal(snap.locations.get('b8'), 'bench@deep');
});

test('回放完整事件：取消后三类部件归属正确（已拆下/已领走/只在计划里）', () => {
  const { snapshot, eventResults } = runEpisode(model(), episodeJson, { station: 'deep' });
  assert.equal(snapshot.cancelled, true);
  assert.equal(snapshot.items.get('module').status, 'taken');
  assert.equal(snapshot.items.get('module').takenBy, 'bench2');
  assert.equal(snapshot.items.get('cover').status, 'opened'); // cover 被松开但未 move，归属为已打开未拆下
  assert.equal(snapshot.items.get('tray').status, 'opened'); // tray 已松开但未移动，归属为已打开未拆下
  // lookup 能回查实物位置与阻断授权
  const sim2 = new Simulation(model(), { station: 'deep' });
  runEvents(sim2, episodeJson.events);
  const lookup = sim2.lookup('module');
  assert.equal(lookup.location, 'handed:bench2');
  assert.match(lookup.blockingAuthorization, /领走交接/);
  // 除 offer m6 被禁替代规则拒绝外，其余事件全部成功
  const failed = eventResults.filter((r) => !r.ok);
  assert.equal(failed.length, 1);
  assert.deepEqual(failed[0].event, ['offer', 'bench2', 'm6']);
  assert.equal(failed[0].code, Codes.SUBSTITUTE_FORBIDDEN);
});

test('备件 m6 不能替代模块 m5：offer 被拒绝并记录', () => {
  const sim = new Simulation(model(), { station: 'deep' });
  sim.open('cover');
  sim.open('tray');
  sim.move('module', 'bench2');
  sim.taken('bench2', 'm5');
  assert.throws(() => sim.offer('bench2', 'm6'), (e) => e.code === Codes.SUBSTITUTE_FORBIDDEN);
  const rejected = sim.history.find((e) => e.type === 'offer' && e.accepted === false);
  assert.ok(rejected && /m6/.test(rejected.reason));
});

test('主案例：m5 已交接且无取回授权，只能按未恢复暂存（PARKED_UNRECOVERED）', () => {
  const { snapshot } = runEpisode(model(), episodeJson, { station: 'deep' });
  const recovery = buildRecovery(model(), snapshot, { station: 'deep', authorization: 'allowFresh' });
  assert.equal(recovery.status, 'PARKED_UNRECOVERED');
  assert.deepEqual(recovery.partsParked, ['module']);
  assert.ok(recovery.blockers.some((b) => b.code === Codes.NO_AUTHORIZATION && /bench2/.test(b.reason)));
});

test('具备取回授权后：接续恢复工序可完整生成，消耗 clip 走 p9 换新', () => {
  const { snapshot } = runEpisode(model(), episodeJson, { station: 'deep' });
  const recovery = buildRecovery(model(), snapshot, {
    station: 'deep', authorization: 'allowFresh', retrievalAuthorizations: new Set(['bench2']),
  });
  assert.equal(recovery.status, 'RECOVERABLE');
  assert.ok(recovery.steps.some((s) => s.action === 'retrieve' && s.serial === 'm5'));
  const replace = recovery.steps.find((s) => s.action === 'replace-fastener');
  assert.equal(replace.fastener, 'clip');
  assert.equal(replace.serial, 'p9');
  assert.deepEqual(recovery.steps.filter((s) => s.action === 'close').map((s) => s.node), ['tray', 'cover']);
});

test('keepOriginal 授权无法兑现已耗尽的 clip：运营可见阻断原因', () => {
  const { snapshot } = runEpisode(model(), episodeJson, { station: 'deep' });
  const recovery = buildRecovery(model(), snapshot, {
    station: 'deep', authorization: 'keepOriginal', retrievalAuthorizations: new Set(['bench2']),
  });
  assert.equal(recovery.status, 'PARKED_UNRECOVERED');
  assert.ok(recovery.blockers.some((b) => b.code === Codes.PROMISE_BROKEN && /clip/.test(b.reason)));
});

test('notYetTaken 控制用例：未交接的部件可直接接续恢复', () => {
  const { recovery, snapshot } = runNotYetTakenControl(model(), episodeJson);
  assert.equal(snapshot.cancelled, true);
  assert.equal(snapshot.items.get('module').status, 'removed');
  assert.equal(recovery.status, 'RECOVERABLE');
  assert.ok(recovery.steps.some((s) => s.action === 'retrieve' && s.serial === 'm5' && s.from === 'bench2'));
  assert.ok(recovery.steps.some((s) => s.action === 'replace-fastener' && s.serial === 'p9'));
});

test('独立分区：整件暂存时 aux 分区可独立恢复，不必跟随整件重来', () => {
  const { snapshot } = runEpisode(model(), episodeJson, { station: 'deep' });
  const recovery = buildRecovery(model(), snapshot, { station: 'deep', authorization: 'allowFresh' });
  const aux = recovery.zoneReports.find((z) => z.zone === 'aux');
  assert.ok(aux);
  assert.equal(aux.scope, 'independent-zone');
});

test('同一位置接收两个实物序号：模拟记录证据冲突', () => {
  const sim = new Simulation(model(), { station: 'deep' });
  sim.open('cover');
  sim.open('tray');
  sim.move('cover', 'tray-A');
  // cover 已离开装配，module 才可触及；两者序号同进 tray-A 即证据冲突
  sim.move('module', 'tray-A');
  const collision = sim.history.find((e) => e.type === 'evidence-collision');
  assert.ok(collision && collision.location === 'tray-A');
  assert.deepEqual(collision.serials.sort(), ['c3', 'm5']);
});

test('取消后不能继续执行原工序，必须走接续恢复', () => {
  const sim = new Simulation(model(), { station: 'deep' });
  sim.cancel();
  assert.throws(() => sim.open('cover'), (e) => e.code === Codes.NO_AUTHORIZATION);
});

test('转台：front 工位接管 deep 的在制工单时因缺 clip 能力被挡（BLOCKED_NEEDS_CAPABILITY）', () => {
  const sim = new Simulation(model(), { station: 'deep', workOrder: 'WO-XFER' });
  sim.open('cover');
  sim.open('tray');
  sim.cancel();
  const atFront = buildRecovery(model(), sim.getSnapshot(), { station: 'front', authorization: 'allowFresh' });
  assert.equal(atFront.status, 'BLOCKED_NEEDS_CAPABILITY');
  assert.ok(atFront.blockers.some((b) => b.code === Codes.CAPABILITY && /clip/.test(b.reason)));
});

test('独立分区部件被领走时，分区恢复被阻断并说明等待取回授权', () => {
  const sim = new Simulation(model(), { station: 'deep' });
  sim.zones.get('aux').takenBy = 'bench3';
  sim.cancel();
  const report = buildRecovery(model(), sim.getSnapshot(), { station: 'deep', authorization: 'allowFresh' });
  const aux = report.zoneReports.find((z) => z.zone === 'aux');
  assert.equal(aux.ok, false);
  assert.match(aux.reason, /bench3/);
});

test('运营组合视图：区分更换后可继续与只能暂存的订单', () => {
  const parked = runEpisode(model(), episodeJson, { station: 'deep', workOrder: 'WO-PARK' }).snapshot;
  const { snapshot: resumable } = runNotYetTakenControl(model(), episodeJson);
  const portfolio = orderRecoveryPortfolio(
    model(),
    new Map([['WO-PARK', parked], ['WO-FRESH', resumable]]),
    new Map([
      ['WO-PARK', { station: 'deep', authorization: 'allowFresh' }],
      ['WO-FRESH', { station: 'deep', authorization: 'allowFresh' }],
    ]),
  );
  assert.deepEqual(portfolio.map((p) => [p.orderId, p.status]),
    [['WO-PARK', 'PARKED_UNRECOVERED'], ['WO-FRESH', 'RECOVERABLE']]);
});
