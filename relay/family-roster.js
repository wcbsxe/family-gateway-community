'use strict';
const fs = require('node:fs');

const PRIMARY_GROUP = 'family01';
const GROUPS = ['family01', 'family02'];
const PRODUCTION_CAPACITIES = [5, 6, 7, 8];
const SOCKET_GROUP_RE = /^family(0[2-9]|[1-9]\d)$/;
const VALID_GROUP_RE = /^family(0[1-9]|[1-9]\d)$/;
const groupNumber = g => Number(g.slice(6));

function isValidSocketPath(p) {
  return typeof p === 'string' &&
    (p.startsWith('/') || p.startsWith('\\\\.\\pipe\\')) &&
    !/[=;\0\r\n]/.test(p);
}

function getPanelSockets() {
  const rawList = process.env.FAMILY_PANEL_SOCKETS;
  const legacy = process.env.FAMILY_PANEL_SOCKET;
  const listStr = typeof rawList === 'string' ? rawList.trim() : '';
  const legacyStr = typeof legacy === 'string' ? legacy.trim() : '';
  if (typeof rawList === 'string' && rawList.length > 0 && !listStr) {
    throw Error('invalid panel socket list');
  }
  if (typeof legacy === 'string' && legacy.length > 0 && !legacyStr) {
    throw Error('invalid panel socket');
  }
  if (!listStr && !legacyStr) return null;
  if (legacyStr && !isValidSocketPath(legacyStr)) throw Error('invalid panel socket');
  if (!listStr) return new Map([['family02', legacyStr]]);

  const entries = [];
  const seen = new Set();
  const seenSockets = new Set();
  for (const rawItem of listStr.split(',')) {
    const item = rawItem.trim();
    if (!item) throw Error('invalid panel socket list');
    const eq = item.indexOf('=');
    if (eq <= 0) throw Error('invalid panel socket entry');
    const group = item.slice(0, eq).trim();
    const socketPath = item.slice(eq + 1).trim();
    if (!SOCKET_GROUP_RE.test(group) || seen.has(group) || !isValidSocketPath(socketPath) || seenSockets.has(socketPath)) {
      throw Error('invalid panel socket entry');
    }
    seen.add(group);
    seenSockets.add(socketPath);
    entries.push([group, socketPath]);
  }
  entries.sort((a, b) => groupNumber(a[0]) - groupNumber(b[0]));
  const map = new Map(entries);
  if (legacyStr && map.get('family02') !== legacyStr) {
    throw Error('conflicting panel socket config');
  }
  return map;
}

function isMultiGroup() {
  return getPanelSockets() !== null;
}

function activeGroups() {
  const sockets = getPanelSockets();
  return sockets ? [PRIMARY_GROUP, ...sockets.keys()] : null;
}

function validateRoster(data, expectedGroups) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('invalid roster');
  const dataKeys = Object.keys(data);
  let targetGroups;
  if (expectedGroups !== undefined) {
    if (!Array.isArray(expectedGroups) || expectedGroups.length < 2 || expectedGroups[0] !== PRIMARY_GROUP) {
      throw Error('invalid roster');
    }
    targetGroups = expectedGroups;
  } else {
    const active = activeGroups();
    if (active) {
      targetGroups = active;
    } else {
      if (dataKeys.length < 2 || !dataKeys.includes(PRIMARY_GROUP) || !dataKeys.every(k => VALID_GROUP_RE.test(k))) {
        throw Error('invalid roster');
      }
      targetGroups = [...dataKeys].sort((a, b) => groupNumber(a) - groupNumber(b));
    }
  }
  if (dataKeys.length !== targetGroups.length || !targetGroups.every(g => Object.prototype.hasOwnProperty.call(data, g))) {
    throw Error('invalid roster');
  }
  const ids = new Set();
  for (const group of targetGroups) {
    if (!Array.isArray(data[group]) || !PRODUCTION_CAPACITIES.includes(data[group].length)) {
      throw Error('invalid roster');
    }
    for (const entry of data[group]) {
      if (!entry || typeof entry !== 'object') throw Error('invalid member');
      const {id, name} = entry;
      if (!Number.isSafeInteger(id) || id <= 1 || ids.has(id) || typeof name !== 'string' || !name.trim()) {
        throw Error('invalid member');
      }
      ids.add(id);
    }
  }
  return data;
}

function loadRoster() {
  const expected = activeGroups();
  if (!expected) throw Error('multi-group not enabled');
  const raw = fs.readFileSync(process.env.CREDENTIALS_DIRECTORY + '/family-roster', 'utf8');
  return validateRoster(JSON.parse(raw), expected);
}

function groupCapacity(group, rosterData) {
  const data = rosterData === undefined ? loadRoster() : validateRoster(rosterData);
  if (typeof group !== 'string' || !Object.prototype.hasOwnProperty.call(data, group)) {
    throw Error('unknown group');
  }
  return data[group].length;
}

function resolveGroupRoute(group, usagePort) {
  const sockets = getPanelSockets();
  if (!sockets) {
    if (group !== undefined && group !== null && group !== '') throw Error('unknown group');
    return {
      group: undefined,
      endpoint: usagePort,
      suffix: '',
      channelCredential: 'family-channel',
      controlCredential: 'family-control',
    };
  }
  if (group === PRIMARY_GROUP) {
    return {
      group,
      endpoint: usagePort,
      suffix: '',
      channelCredential: 'family-channel',
      controlCredential: 'family-control',
    };
  }
  if (typeof group === 'string' && sockets.has(group)) {
    const suffix = '-' + group.slice(6);
    return {
      group,
      endpoint: sockets.get(group),
      suffix,
      channelCredential: 'family-channel' + suffix,
      controlCredential: 'family-control' + suffix,
    };
  }
  throw Error('unknown group');
}

function readCredential(name) {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (!dir) throw Error('missing credentials directory');
  const value = fs.readFileSync(dir + '/' + name, 'utf8').trim();
  if (!value) throw Error('empty credential');
  return value;
}

module.exports = {
  GROUPS,
  PRIMARY_GROUP,
  getPanelSockets,
  isMultiGroup,
  activeGroups,
  loadRoster,
  validateRoster,
  groupCapacity,
  resolveGroupRoute,
  readCredential,
};
