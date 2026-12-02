#!/usr/bin/env node
// 拆解规程语言本地模拟工具的命令行入口
import { compile, findCapableStations, rankRules } from '../core/compiler.mjs';
import { DplError } from '../core/errors.mjs';
import { runEpisode, runNotYetTakenControl } from '../core/episode.mjs';
import { buildRecovery, Simulation } from '../core/simulator.mjs';
import { loadEpisode, loadProcedure } from './loader.mjs';

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[key] = argv[++i];
      else flags[key] = true;
    } else positionals.push(arg);
  }
  return { flags, positionals };
}

// Map/Set 快照序列化为纯 JSON
function serialize(value) {
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [k, serialize(v)]));
  if (value instanceof Set) return [...value].map(serialize);
  if (Array.isArray(value)) return value.map(serialize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, serialize(v)]));
  }
  return value;
}

function emit(value, asText) {
  if (!asText) {
    console.log(JSON.stringify(serialize(value), null, 2));
    return;
  }
  if (value.verdict) {
    console.log(`编译结论：${value.verdict}（工位 ${value.station} / 规则 ${value.rule}）`);
    for (const step of value.steps) console.log(`  ${step.index}. open ${step.node} —— ${step.requiresTool}${step.alreadyOpen ? '（已打开）' : ''}${step.reversible ? '' : '，不可复原'}`);
    if (value.replacements.length) console.log('需更换：' + value.replacements.map((r) => `${r.count}×${r.fastener}（可用 ${r.available}）`).join('，'));
    for (const p of value.promises) console.log(`  承诺 ${p.require}: ${p.ok ? (p.conditional ? '静态可过，拆卸即破坏' : '可兑现') : '不可兑现 —— ' + p.reason}`);
    for (const gap of value.gaps) console.log(`  缺口[${gap.code}] ${gap.message}`);
  } else {
    console.log(JSON.stringify(serialize(value), null, 2));
  }
}

const HELP = `拆解规程语言与本地模拟工具

用法:
  dpl compile  <procedure.dpl|procedure.json> [--episode episodes.json] --station <工位> --rule <规则> [--plan <计划>] [--text]
  dpl rank     <procedure...> --station <工位>
  dpl stations <procedure...> [--episode ...] --rule <规则>           # 目标能力不足时列出哪些工位可接、工单是否要另找工位
  dpl run      <procedure...> <episodes.json> [--station <工位>]       # 回放 open/move/taken/cancel/offer/lookup
  dpl recover  <procedure...> <episodes.json> --station <工位> --rule <授权规则> [--retrieve <工位,工位>]
  dpl control  <procedure...> <episodes.json>                          # notYetTaken 与独立分区控制用例
  dpl lookup   <procedure...> <episodes.json> --part <部件>
  dpl check    <资料目录>                                                # 仅校验文件与 JSON 外层格式
`;

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const { flags, positionals } = parseArgs(argv.slice(1));
  if (!command || flags.help || flags.h) {
    console.log(HELP);
    process.exit(command ? 0 : 1);
  }
  if (command === 'check') {
    const { inspectInputs } = await import('../../inspect-inputs.mjs');
    const files = await inspectInputs(positionals[0]);
    console.log(JSON.stringify({ files }, null, 2));
    return;
  }

  const [procedurePath, episodePath] = positionals;
  if (!procedurePath) throw new Error('缺少规程文件路径');
  const episode = episodePath ? await loadEpisode(episodePath) : {};
  const model = await loadProcedure(procedurePath, episodePath);

  switch (command) {
    case 'compile': {
      let state = null;
      if (episodePath && Array.isArray(episode.events)) {
        const { snapshot } = runEpisode(model, episode, { station: flags.station });
        state = snapshot;
      }
      const report = compile(model, {
        station: flags.station, rule: flags.rule, state, planId: flags.plan ?? null,
      });
      emit(report, flags.text);
      if (!report.executable) process.exitCode = 2;
      break;
    }
    case 'rank': {
      emit(rankRules(model, { station: flags.station }), flags.text);
      break;
    }
    case 'stations': {
      emit(findCapableStations(model, { rule: flags.rule }), flags.text);
      break;
    }
    case 'run': {
      if (!episodePath) throw new Error('run 需要 episodes.json');
      const { snapshot, eventResults, targetReports } = runEpisode(model, episode, { station: flags.station });
      emit({ snapshot, eventResults, targetReports }, flags.text);
      break;
    }
    case 'recover': {
      if (!episodePath) throw new Error('recover 需要 episodes.json');
      const { snapshot } = runEpisode(model, episode, { station: flags.station });
      if (!snapshot.cancelled) throw new Error('事件序列没有 cancel，未取消的工单不需要接续恢复');
      const retrieval = new Set(String(flags.retrieve ?? '').split(',').map((s) => s.trim()).filter(Boolean));
      const recovery = buildRecovery(model, snapshot, {
        station: flags.station, authorization: flags.rule, retrievalAuthorizations: retrieval,
      });
      emit(recovery, flags.text);
      if (recovery.status === 'PARKED_UNRECOVERED') process.exitCode = 3;
      break;
    }
    case 'control': {
      if (!episodePath) throw new Error('control 需要 episodes.json');
      const { recovery } = runNotYetTakenControl(model, episode);
      emit({ notYetTaken: recovery }, flags.text);
      break;
    }
    case 'lookup': {
      const sim = new Simulation(model, { station: flags.station });
      const { runEvents } = await import('../core/episode.mjs');
      runEvents(sim, episode.events || []);
      emit(sim.lookup(flags.part), flags.text);
      break;
    }
    default:
      throw new Error(`未知子命令 “${command}”\n\n${HELP}`);
  }
}

main().catch((error) => {
  if (error instanceof DplError) {
    console.error(`[${error.code}] ${error.message}`);
  } else {
    console.error(error.message);
  }
  process.exit(process.exitCode || 1);
});