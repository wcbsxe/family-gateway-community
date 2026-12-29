'use strict';
const fs = require('node:fs');
const path = require('node:path');

const RECENT_DONE_MS = 5 * 60 * 1000;
const MAX_FILE_BYTES = 8 * 1024;
const MAX_MSG_CHARS = 200;

function resolveFile() {
  const explicit = (process.env.FAMILY_MAINTENANCE_FILE || '').trim();
  if (explicit) return explicit;
  const stateDir = (process.env.STATE_DIRECTORY || '').trim();
  if (stateDir) return path.join(stateDir, 'maintenance.json');
  return '';
}

function cleanMessage(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\0]+/g, ' ').trim().slice(0, MAX_MSG_CHARS);
}

function safeTimestamp(val) {
  return Number.isSafeInteger(val) && val > 0 ? val : 0;
}

function idleState(finishedMs = 0, updatedMs = 0) {
  return {
    active: false,
    phase: 'idle',
    message: '',
    started_ms: 0,
    updated_ms: updatedMs,
    finished_ms: finishedMs,
  };
}

function readRawFile(filePath) {
  if (!filePath) return null;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readMaintenance({activeChats = 0} = {}) {
  const filePath = resolveFile();
  const raw = readRawFile(filePath);
  if (!raw) return idleState();

  const updatedMs = safeTimestamp(raw.updated_ms);
  const finishedMs = safeTimestamp(raw.finished_ms);
  if (raw.active !== true) {
    return idleState(finishedMs, updatedMs);
  }

  const startedMs = safeTimestamp(raw.started_ms) || updatedMs || Date.now();
  const phase = Number(activeChats) > 0 ? 'draining' : 'updating';
  return {
    active: true,
    phase,
    message: cleanMessage(raw.message),
    started_ms: startedMs,
    updated_ms: updatedMs || startedMs,
    finished_ms: 0,
  };
}

function writeMaintenance({active, message = '', phase = '', nowMs = Date.now()} = {}) {
  if (typeof active !== 'boolean') {
    throw new Error('active 必须是布尔值');
  }
  const filePath = resolveFile();
  if (!filePath) {
    throw new Error('未配置维护状态文件（请设置 STATE_DIRECTORY 或 FAMILY_MAINTENANCE_FILE）');
  }

  const prev = readRawFile(filePath) || {};
  const msg = cleanMessage(message);
  let next;
  if (active) {
    const prevStarted = prev.active === true ? safeTimestamp(prev.started_ms) : 0;
    const nextPhase = phase === 'draining' || phase === 'updating' ? phase : 'draining';
    next = {
      active: true,
      phase: nextPhase,
      message: msg,
      started_ms: prevStarted || nowMs,
      updated_ms: nowMs,
      finished_ms: 0,
    };
  } else {
    next = {
      active: false,
      phase: 'idle',
      message: msg,
      started_ms: 0,
      updated_ms: nowMs,
      finished_ms: nowMs,
    };
  }

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, {recursive: true});
  const tmpPath = `${filePath}.tmp-${process.pid}-${nowMs}`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + '\n', {encoding: 'utf8', mode: 0o600});
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Windows chmod is best-effort
  }
  fs.renameSync(tmpPath, filePath);
  return next;
}

function maintenanceErrorPayload(status) {
  const isDraining = status?.phase === 'draining';
  let message = isDraining
    ? '网关正在准备更新，当前正在等待进行中的对话自然收尾，暂不接收新请求；可打开 /family 查看实时进度，变绿即可继续对话。'
    : '网关正在切换新版本，预计几秒内恢复，请稍候片刻重试；可打开 /family 查看实时状态。';
  const note = cleanMessage(status?.message);
  if (note) {
    message += `（${note}）`;
  }
  return {
    error: {
      message,
      type: 'maintenance_mode',
      code: 503,
    },
  };
}

module.exports = {
  RECENT_DONE_MS,
  resolveFile,
  readMaintenance,
  writeMaintenance,
  maintenanceErrorPayload,
};
