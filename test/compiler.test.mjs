import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compile, findCapableStations, rankRules } from '../src/core/compiler.mjs';
import { Codes, DplError } from '../src/core/errors.mjs';
import { irFromProcedureJson, buildModel } from '../src/core/model.mjs';
import { parseDpl } from '../src/dsl/parser.mjs';
import { loadProcedure } from '../src/cli/loader.mjs';

import { Simulation } from '../src/core/simulator.mjs';

const root = new URL('../', import.meta.url);
const procedureJson = JSON.parse(await readFile(new URL('inputs/procedure.json', root)));
const episodeJson = JSON.parse(await readFile(new URL('inputs/episodes.json', root)));

function jsonModel() {
  return buildModel(irFromProcedureJson(procedureJson, episodeJson));
}

test('DSL 解析与 JSON 资料产出同构模型', async () => {
  const dplModel = await loadProcedure(fileURLToPath(new URL('examples/procedures/mx-rework.dpl', root)));
  const json = jsonModel();
  assert.deepEqual([...dplModel.nodes.keys()].sort(), [...json.nodes.keys()].sort());
  assert.deepEqual([...dplModel.stations.keys()].sort(), ['deep', 'front']);
  assert.equal(dplModel.fasteners.get('clip').kind, 'consumable');
  assert.equal(dplModel.fasteners.get('bolt').kind, 'reusable');
  assert.equal(dplModel.serials.get('clip'), 'p2');
  assert.equal(dplModel.serials.get('module'), 'm5');
  assert.ok(dplModel.noSubstitute.has('module'));
  assert.deepEqual(dplModel.stations.get('deep').stock.get('clip'), ['p9']);
  assert.equal(dplModel.zones[0].part, 'c4');
  assert.equal(dplModel.zones[0].heldSerial, 'b9');
});

test('DSL 词法/语法错误带文件名与行号', () => {
  assert.throws(() => parseDpl('station deep { tool release:clip\nstation front {', 'bad.dpl'),
    (e) => e instanceof DplError && e.code === Codes.SYNTAX && /bad\.dpl/.test(e.message));
  assert.throws(() => parseDpl('fastener clip explosive', 'bad.dpl'),
    (e) => e.code === Codes.SYNTAX && /reusable/.test(e.message));
});

test('可达关系环检测与未知引用', () => {
  const cyclic = parseDpl(`
    fastener bolt reusable
    module M { node a heldBy bolt opens b
               node b heldBy bolt opens a }
    station s { tool release:bolt }
    rule r { require same:bolt }`);
  assert.throws(() => buildModel(cyclic), (e) => e.code === Codes.CYCLE);
  const dangling = parseDpl(`
    fastener bolt reusable
    module M { node a heldBy bolt opens ghost }
    station s { tool release:bolt }
    rule r { require same:bolt }`);
  assert.throws(() => buildModel(dangling), (e) => e.code === Codes.UNKNOWN_REF);
});

test('编译：front 工位无法兑现 keepOriginal（缺 clip 能力，工单需另找工位）', () => {
  const report = compile(jsonModel(), { station: 'front', rule: 'keepOriginal' });
  assert.equal(report.executable, false);
  assert.equal(report.verdict, 'INFEASIBLE');
  assert.ok(report.gaps.some((g) => g.message.includes('release:clip')));
  assert.ok(report.gaps.some((g) => g.code === Codes.PROMISE_BROKEN && /clip/.test(g.message)));
});

test('编译：deep 工位 keepOriginal 因消耗件无法用原件，allowFresh 可行且只需 1 件换料', () => {
  const model = jsonModel();
  const keep = compile(model, { station: 'deep', rule: 'keepOriginal' });
  assert.equal(keep.executable, false);
  assert.ok(keep.gaps.some((g) => g.code === Codes.PROMISE_BROKEN));

  const fresh = compile(model, { station: 'deep', rule: 'allowFresh' });
  assert.equal(fresh.executable, true);
  assert.deepEqual(fresh.replacements, [{ fastener: 'clip', count: 1, available: 1 }]);
  assert.equal(fresh.replacementCount, 1);
  assert.deepEqual(fresh.steps.map((s) => s.node), ['cover', 'tray']);
  assert.deepEqual(fresh.reverseSteps.map((s) => s.node), ['tray', 'cover']);
  assert.equal(fresh.steps[0].reversible, true);   // bolt 可原样退回
  assert.equal(fresh.steps[1].reversible, false);  // clip 不可逆
});

test('规则排序：少换料且保留逆向承诺的规则排在前面', () => {
  const ranked = rankRules(jsonModel(), { station: 'deep' });
  assert.equal(ranked[0].rule, 'allowFresh');
  assert.equal(ranked[0].executable, true);
  assert.equal(ranked[1].executable, false);
});

test('跨工位能力视图：说明哪些工位能接、哪些工单需要另找工位', () => {
  const view = findCapableStations(jsonModel(), { rule: 'keepOriginal' });
  assert.deepEqual(view.map((v) => v.station), ['deep', 'front']);
  assert.equal(view[0].executable, false); // deep 有工具但承诺仍不可兑现
  assert.ok(view[1].gaps.length > view[0].gaps.length); // front 额外缺工具
});

test('两个不同部件进入同一托盘：证据冲突被编译标记', () => {
  const source = `
    fastener bolt reusable
    fastener clip consumable
    module M {
      part cover serial c3
      part module serial m5
      node cover heldBy bolt opens tray
      node tray heldBy clip opens module
      node module
    }
    station deep { tool release:bolt tool release:clip tool replace:clip tool replace:bolt }
    rule allowFresh { require same:bolt require new:clip }
    stock deep { clip p9 }
    plan sharedTray { route cover to tray-A route module to tray-A }`;
  const model = buildModel(parseDpl(source));
  const report = compile(model, { station: 'deep', rule: 'allowFresh', planId: 'sharedTray' });
  assert.equal(report.executable, false);
  assert.equal(report.evidenceCollisions.length, 1);
  assert.match(report.evidenceCollisions[0].message, /tray-A/);
});

test('从给定实物状态编译：已领走且禁止替代的部件直接判不可兑现', () => {
  const model = jsonModel();
  const sim = new Simulation(model, { station: 'deep' });
  sim.open('cover');
  sim.open('tray');
  sim.move('module', 'bench2');
  sim.taken('bench2', 'm5');
  const report = compile(model, { station: 'deep', rule: 'allowFresh', state: sim.getSnapshot() });
  assert.ok(report.gaps.some((g) => g.code === Codes.SUBSTITUTE_FORBIDDEN && /m5/.test(g.message)));
});
