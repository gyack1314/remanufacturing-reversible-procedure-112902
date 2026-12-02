import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const cli = fileURLToPath(new URL('src/cli/index.mjs', root));
const dpl = fileURLToPath(new URL('examples/procedures/mx-rework.dpl', root));
const procedure = fileURLToPath(new URL('inputs/procedure.json', root));
const episode = fileURLToPath(new URL('inputs/episodes.json', root));

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
}

test('CLI compile：DPL 规程按工位与规则输出编译结论', () => {
  const ok = run(['compile', dpl, '--station', 'deep', '--rule', 'allowFresh']);
  assert.equal(ok.status, 0, ok.stderr);
  const body = JSON.parse(ok.stdout);
  assert.equal(body.verdict, 'FEASIBLE');
  assert.equal(body.replacementCount, 1);

  const bad = run(['compile', dpl, '--station', 'front', '--rule', 'keepOriginal']);
  assert.equal(bad.status, 2);
  const failed = JSON.parse(bad.stdout);
  assert.equal(failed.verdict, 'INFEASIBLE');
  assert.ok(failed.gaps.length >= 2);
});

test('CLI run：回放事件序列并给出取消快照与编译目标', () => {
  const got = run(['run', procedure, episode, '--station', 'deep']);
  assert.equal(got.status, 0, got.stderr);
  const body = JSON.parse(got.stdout);
  assert.equal(body.snapshot.cancelled, true);
  assert.equal(body.snapshot.items.module.status, 'taken');
  assert.equal(body.targetReports.length, 3);
  const front = body.targetReports.find((t) => t.target[1] === 'front');
  assert.equal(front.report.executable, false);
  // 取消后状态下：m5 已领走且禁替代，任何规则都会带 SUBSTITUTE_FORBIDDEN 缺口
  for (const t of body.targetReports) {
    assert.ok(t.report.gaps.some((g) => g.code === 'SUBSTITUTE_FORBIDDEN'));
  }
  const fresh = body.targetReports.find((t) => t.target[2] === 'allowFresh');
  assert.equal(fresh.report.gaps.filter((g) => g.code === 'PROMISE_BROKEN').length, 0);
});

test('CLI recover：缺取回授权时退出码 3 并标记 PARKED_UNRECOVERED', () => {
  const parked = run(['recover', procedure, episode, '--station', 'deep', '--rule', 'allowFresh']);
  assert.equal(parked.status, 3);
  const body = JSON.parse(parked.stdout);
  assert.equal(body.status, 'PARKED_UNRECOVERED');
  assert.deepEqual(body.partsParked, ['module']);

  const recovered = run(['recover', procedure, episode, '--station', 'deep',
    '--rule', 'allowFresh', '--retrieve', 'bench2']);
  assert.equal(recovered.status, 0, recovered.stderr);
  const ok = JSON.parse(recovered.stdout);
  assert.equal(ok.status, 'RECOVERABLE');
  assert.ok(ok.steps.some((s) => s.serial === 'p9'));
});

test('CLI control 与 lookup', () => {
  const control = run(['control', procedure, episode]);
  assert.equal(control.status, 0, control.stderr);
  assert.equal(JSON.parse(control.stdout).notYetTaken.status, 'RECOVERABLE');

  const lookup = run(['lookup', procedure, episode, '--part', 'tray', '--station', 'deep']);
  assert.equal(lookup.status, 0, lookup.stderr);
  const body = JSON.parse(lookup.stdout);
  assert.equal(body.part, 'tray');
  assert.match(body.blockingFastener, /clip/);
});

test('CLI stations：列出每个工位对规则的承接能力', () => {
  const got = run(['stations', procedure, episode, '--rule', 'allowFresh']);
  assert.equal(got.status, 0, got.stderr);
  const view = JSON.parse(got.stdout);
  assert.deepEqual(view.map((v) => [v.station, v.executable]), [['deep', true], ['front', false]]);
});

test('CLI 对坏规程给出带错误码的中文失败信息', () => {
  const got = run(['compile', procedure, '--station', 'ghost', '--rule', 'allowFresh']);
  assert.equal(got.status, 1);
  assert.match(got.stderr, /UNKNOWN_REFERENCE/);
});
