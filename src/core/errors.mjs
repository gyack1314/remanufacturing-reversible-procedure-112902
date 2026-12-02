// 统一错误类型：code 为机器可读码，message 为中文人工说明
export class DplError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DplError';
    this.code = code;
    Object.assign(this, details);
  }
}

export const Codes = Object.freeze({
  SYNTAX: 'SYNTAX_ERROR',
  SCHEMA: 'SCHEMA_ERROR',
  UNKNOWN_REF: 'UNKNOWN_REFERENCE',
  CYCLE: 'STRUCTURE_CYCLE',
  CAPABILITY: 'STATION_CAPABILITY_GAP',
  NOT_REACHABLE: 'PART_NOT_REACHABLE',
  ALREADY_TAKEN: 'PART_HANDED_OFF',
  SUBSTITUTE_FORBIDDEN: 'SUBSTITUTE_FORBIDDEN',
  PROMISE_BROKEN: 'PROMISE_BROKEN',
  EVIDENCE_COLLISION: 'EVIDENCE_COLLISION',
  NO_AUTHORIZATION: 'AUTHORIZATION_NOT_IN_FORCE',
  NOT_RETRIEVABLE: 'PART_NOT_RETRIEVABLE',
});
