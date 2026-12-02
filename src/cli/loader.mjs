// 资料加载：自动识别 .dpl 规程语言与 .json 资料，输出统一模型
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { buildModel, irFromProcedureJson } from '../core/model.mjs';
import { parseDpl } from '../dsl/parser.mjs';

export async function loadProcedure(procedurePath, episodePath = null) {
  const raw = await readFile(procedurePath, 'utf8');
  if (extname(procedurePath) === '.dpl') {
    return buildModel(parseDpl(raw, procedurePath));
  }
  const procedureJson = JSON.parse(raw);
  let episodeJson = {};
  if (episodePath) episodeJson = JSON.parse(await readFile(episodePath, 'utf8'));
  return buildModel(irFromProcedureJson(procedureJson, episodeJson));
}

export async function loadEpisode(episodePath) {
  const value = JSON.parse(await readFile(episodePath, 'utf8'));
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${episodePath}：episodes 资料应为 JSON 对象`);
  }
  return value;
}
