# 再制造拆解规程语言与本地模拟工具

面向再制造返修场景的领域语言（DSL）和本地模拟器。工艺人员按实际装配关系和工位能力生成可执行拆解工序，
编译时说明从某个实物状态能兑现哪些重新装配承诺；运行时处理取消、转台、接管，并回查每个实物序号的落实位置
与阻断恢复的授权或工序。

实物用序号区分。`opening` 代表打开后可达区域。clip 取下即耗尽（consumable），bolt 可原样退回（reusable）。
`taken` 表示另一工位已实际领取，不是计划。操作只在本地模拟，控制用例之间通过新建模拟实例重置。
深工位库存中有新 clip 序号 p9；module 不得用备件 m6 替代。

## 目录

```
src/
  dsl/        lexer.mjs + parser.mjs：规程语言词法与递归下降解析
  core/       model（模型与校验）、compiler（编译与承诺判定）、simulator（实物状态机/恢复/追溯）、episode（事件回放）
  cli/        loader（.dpl/.json 自动识别）+ index.mjs（命令行）
examples/procedures/mx-rework.dpl   与 inputs 同构的规程语言示例
test/         node:test 测试（38 项）
inputs/       原始 JSON 资料（procedure.json、episodes.json），入口仍只检查文件与 JSON 外层格式
```

## 本地运行

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
node src/cli/index.mjs --help
```

## 规程语言（.dpl）

```dpl
fastener bolt reusable        # 可复原固定件：可原样退回
fastener clip consumable      # 消耗型固定件：取下即耗尽，恢复必须换新

module MX {
  part cover serial c3        # 部件 -> 实物序号（证据身份，序号必须唯一）
  part module serial m5
  noSubstitute module         # 禁止备件替代（offer m6 会被拒绝）

  node cover heldBy bolt opens tray   # heldBy 声明固定关系，opens 声明打开后可触及的部位
  node tray heldBy clip opens module
  node module                          # 末端部件节点，自身没有固定件
}

station front { tool release:bolt tool replace:bolt }                 # 外侧返修点
station deep  { tool release:bolt tool release:clip tool replace:clip tool replace:bolt }

rule keepOriginal { require same:bolt require same:clip }             # 全部原件回装
rule allowFresh   { require same:bolt require new:clip }              # 卡扣允许换新

stock deep { clip p9 }                                                # 工位新件库存与序号

zone aux { part c4 heldBy b9 recoverable }                            # 独立分区，可脱离整件恢复

plan sharedTray { route cover to tray-A route module to tray-A }      # 托盘路由：同托盘冲突会被编译标记
```

语言同时接受 JSON 资料：`inputs/procedure.json`（结构/工位/规则）与 `inputs/episodes.json`
（序号、事件、库存、控制用例），经适配器转换为同一模型；JSON 中只出现在 `opens` 里的末端部件
会补为隐式节点，DSL 路径则要求显式声明，悬空引用直接报错。

## 编译语义

- 按 `opens` 拓扑序生成 `open` 工序，并生成逆序 `close` 回装工序。
- 每个固定件检查工位是否持有 `release:<紧固件>` / `replace:<紧固件>` 工具，以及更换件库存。
- 承诺逐条判定：`same:<紧固件>` 对消耗件在类型上即不可兑现；`same:<部件>` 在部件已领走且未确认取回时失败；
  `new:<紧固件>` 需要工具与库存。
- 少换料且能保留逆向承诺的规则优先（`rank`）。目标能力不足时 `stations` 列出哪些工位可接、
  哪些工单需要另找工位，每条缺口带机器可读码与中文原因。
- 两个不同实物序号路由到同一托盘位置即 `EVIDENCE_COLLISION`：逆向顺序正确也无法区分证据。
- 编译可带实物状态（事件回放后的快照），此时已领走的禁替代部件会直接产生 `SUBSTITUTE_FORBIDDEN` 缺口。

## 模拟与接管

事件序列（episodes）：`open`、`move`、`take n`（登记领走）、`cancel`、`offer`、`lookup`。

取消后的部件归属分三类，状态互不混淆：

| 状态 | 含义 | 恢复方式 |
| --- | --- | --- |
| `opened` / `removed` | 实际拆下、位置已知、未交接 | 直接取回并逆序回装 |
| `taken` | 已被另一工位领走，不可直接撤回 | 必须知道在哪、持有该工位取回授权、且回装授权仍在 |
| 只在计划里 | 未实际触及 | 不产生恢复动作 |

`recover` 生成接续恢复工序，结论为：

- `RECOVERABLE`：位置、取回授权、回装授权、新件库存全部满足；
- `BLOCKED_NEEDS_CAPABILITY`：补齐工具或库存即可继续；
- `PARKED_UNRECOVERED`：授权/承诺阻断（如消耗件却要求原件、领走未授权取回、禁替代件缺失），按未恢复暂存。

独立分区（`zone ... recoverable`）可在整件暂存时单独恢复，不跟随整件重来。

## 命令

```sh
# 编译：静态或结合事件状态（给 --episode 时先回放再按快照编译）
node src/cli/index.mjs compile examples/procedures/mx-rework.dpl --station deep --rule allowFresh [--text]
node src/cli/index.mjs compile inputs/procedure.json --episode inputs/episodes.json --station front --rule keepOriginal

# 规则排序与跨工位能力视图
node src/cli/index.mjs rank     examples/procedures/mx-rework.dpl --station deep
node src/cli/index.mjs stations examples/procedures/mx-rework.dpl --rule allowFresh

# 运行拆装/取消事件，输出取消快照与三个编译目标
node src/cli/index.mjs run inputs/procedure.json inputs/episodes.json --station deep

# 接续恢复：缺取回授权退出码 3（PARKED_UNRECOVERED）；授权齐全退出码 0
node src/cli/index.mjs recover inputs/procedure.json inputs/episodes.json --station deep --rule allowFresh
node src/cli/index.mjs recover inputs/procedure.json inputs/episodes.json --station deep --rule allowFresh --retrieve bench2

# notYetTaken 控制用例与独立分区；部件追溯（位置、事件链、阻断授权/固定件）
node src/cli/index.mjs control inputs/procedure.json inputs/episodes.json
node src/cli/index.mjs lookup  inputs/procedure.json inputs/episodes.json --part module --station deep

# 资料外层格式检查（与原入口一致，可传另一个资料目录）
node src/cli/index.mjs check inputs
```

错误码（部分）：`SYNTAX_ERROR`、`SCHEMA_ERROR`、`UNKNOWN_REFERENCE`、`STRUCTURE_CYCLE`、
`STATION_CAPABILITY_GAP`、`PART_NOT_REACHABLE`、`PART_HANDED_OFF`、`SUBSTITUTE_FORBIDDEN`、
`PROMISE_BROKEN`、`EVIDENCE_COLLISION`、`AUTHORIZATION_NOT_IN_FORCE`。
