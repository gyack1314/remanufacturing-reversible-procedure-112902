import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Codes, DplError } from '../src/core/errors.mjs';
import { buildModel } from '../src/core/model.mjs';
import { parseDpl } from '../src/dsl/parser.mjs';
import { loadProcedure } from '../src/cli/loader.mjs';

const root = new URL('../', import.meta.url);

test('同行多工具与多节点声明能正确切分语句', () => {
  const ir = parseDpl(`
    fastener bolt reusable
    fastener clip consumable
    module M {
      node a heldBy bolt opens b node b heldBy clip
    }
    station s { tool release:bolt tool release:clip tool replace:clip }
    rule r { require same:bolt require new:clip }`);
  assert.equal(ir.module.structure.length, 2);
  assert.deepEqual(ir.stations.s.tools, ['release:bolt', 'release:clip', 'replace:clip']);
  assert.deepEqual(ir.rules.r.requires, ['same:bolt', 'new:clip']);
});

test('注释、中文标识与逗号分隔均被接受', () => {
  const ir = parseDpl(`
    # 整条注释
    fastener 螺栓 reusable   # 行尾注释
    module 模组 { node 外壳 heldBy 螺栓 }
    station 工位一 { tool release:螺栓, }
    rule 规则 { require same:螺栓 }`);
  assert.equal(ir.fasteners['螺栓'], 'reusable');
  assert.equal(ir.module.structure[0].id, '外壳');
  assert.deepEqual(ir.stations['工位一'].tools, ['release:螺栓']);
});

test('DSL 路径下悬空 opens 引用报错，不做隐式补全', () => {
  const ir = parseDpl(`
    fastener bolt reusable
    module M { node a heldBy bolt opens ghost }
    station s { tool release:bolt }
    rule r { require same:bolt }`);
  assert.throws(() => buildModel(ir), (e) => e.code === Codes.UNKNOWN_REF && /ghost/.test(e.message));
});

test('未声明紧固件类型且无内置档案时报 SCHEMA 错误', () => {
  const ir = parseDpl(`
    module M { node a heldBy wedge }
    station s { tool release:wedge }
    rule r { require same:wedge }`);
  assert.throws(() => buildModel(ir), (e) => e.code === Codes.SCHEMA && /wedge/.test(e.message));
});

test('内置档案 bolt/clip 可省略 fastener 声明', () => {
  const ir = parseDpl(`
    module M { node a heldBy bolt opens b node b heldBy clip }
    station s { tool release:bolt tool release:clip tool replace:clip }
    rule r { require same:bolt require new:clip }
    stock s { clip p9 }`);
  const model = buildModel(ir);
  assert.equal(model.fasteners.get('bolt').kind, 'reusable');
  assert.equal(model.fasteners.get('clip').kind, 'consumable');
  assert.equal(model.fasteners.get('clip').declared, false);
});

test('完整示例规程可被加载并编译', async () => {
  const model = await loadProcedure(fileURLToPath(new URL('examples/procedures/mx-rework.dpl', root)));
  assert.ok(model.stations.get('deep').tools.has('release:clip'));
  assert.ok(model.noSubstitute.has('module'));
  assert.equal(model.zones[0].id, 'aux');
});

test('未知顶层声明给出语法错误', () => {
  assert.throws(() => parseDpl('widget x { }'), (e) => e instanceof DplError && e.code === Codes.SYNTAX);
});

test('重复实物序号被拒绝（证据身份必须唯一）', () => {
  const ir = parseDpl(`
    fastener bolt reusable
    module M {
      part a serial s1
      part b serial s1
      node a heldBy bolt opens b node b
    }
    station s { tool release:bolt }
    rule r { require same:bolt }`);
  assert.throws(() => buildModel(ir), (e) => e.code === Codes.SCHEMA && /s1/.test(e.message));
});
