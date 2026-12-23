'use strict';
const fs = require('node:fs');

const GROUPS = ['family01', 'family02'];

function validateRoster(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('invalid roster');
  const ids = new Set();
  for (const group of GROUPS) {
    if (!Array.isArray(data[group]) || ![5, 6].includes(data[group].length)) {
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
  const raw = fs.readFileSync(process.env.CREDENTIALS_DIRECTORY + '/family-roster', 'utf8');
  return validateRoster(JSON.parse(raw));
}

function groupCapacity(group, rosterData) {
  if (!GROUPS.includes(group)) throw Error('unknown group');
  const data = rosterData === undefined ? loadRoster() : validateRoster(rosterData);
  return data[group].length;
}

module.exports = {GROUPS, loadRoster, validateRoster, groupCapacity};
