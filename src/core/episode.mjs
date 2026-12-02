// 事件回放：把 episodes.json 的事件序列在本地模拟器上执行，控制用例之间通过新建 Simulation 重置
import { compile } from './compiler.mjs';
import { Codes, DplError } from './errors.mjs';
import { Simulation, buildRecovery } from './simulator.mjs';

// 在既有模拟器上回放一组事件；offer 被规则拒绝时记录而不是中断整段回放
export function runEvents(sim, events) {
  const results = [];
  for (const event of events) {
    const [type, ...args] = event;
    try {
      switch (type) {
        case 'open':
          results.push({ event, ok: true, output: sim.open(args[0]) });
          break;
        case 'move':
          results.push({ event, ok: true, output: sim.move(args[0], args[1]) });
          break;
        case 'taken':
          results.push({ event, ok: true, output: sim.taken(args[0], args[1]) });
          break;
        case 'cancel':
          results.push({ event, ok: true, output: sim.cancel(args[0]) });
          break;
        case 'offer': {
          const output = sim.offer(args[0], args[1]);
          results.push({ event, ok: true, output });
          break;
        }
        case 'lookup':
          results.push({ event, ok: true, output: sim.lookup(args[0]) });
          break;
        default:
          throw new DplError(Codes.SCHEMA, `未知事件类型 “${type}”`);
      }
    } catch (error) {
      if (error instanceof DplError) {
        results.push({ event, ok: false, code: error.code, message: error.message });
      } else throw error;
    }
  }
  return results;
}

export function runEpisode(model, episode, options = {}) {
  const station = options.station ?? [...model.stations.keys()][0];
  const sim = new Simulation(model, { station, workOrder: options.workOrder ?? 'WO' });
  const eventResults = runEvents(sim, episode.events || []);
  const snapshot = sim.getSnapshot();
  const targetReports = (episode.targets || []).map((target) => {
    const [action, targetStation, rule] = target;
    if (action !== 'compile') throw new DplError(Codes.SCHEMA, `不支持的资料目标 “${action}”`);
    return { target, report: compile(model, { station: targetStation, rule, state: snapshot }) };
  });
  return { sim, snapshot, eventResults, targetReports };
}

// 控制用例 notYetTaken：部件只在台面未被领走，以 allowFresh 取消，应能完整接续恢复
export function runNotYetTakenControl(model, episode, { station = 'deep', authorization = 'allowFresh' } = {}) {
  const sim = new Simulation(model, { station, workOrder: 'WO-NOT-TAKEN' });
  const results = runEvents(sim, episode.controls?.notYetTaken || []);
  const snapshot = sim.getSnapshot();
  const recovery = buildRecovery(model, snapshot, { station, authorization });
  return { sim, snapshot, results, recovery };
}
