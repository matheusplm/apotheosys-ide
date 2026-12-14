'use strict';

const fs = require('node:fs');
const { isPidAlive } = require('../project-orchestrator');

function recoverLock(lock) {
  const stamp = fs.readFileSync(lock, 'utf8');
  const match = /^(\d+)-([a-f0-9-]+)$/.exec(stamp);
  if (!match || isPidAlive(Number(match[1]))) return;
  const recovery = `${lock}.${match[2]}`;
  try { fs.mkdirSync(recovery); }
  catch (error) { if (error.code === 'EEXIST') return; throw error; }
  try {
    if (fs.readFileSync(lock, 'utf8') === stamp) fs.unlinkSync(lock);
  } finally {
    fs.rmdirSync(recovery);
  }
}

module.exports = { isPidAlive, recoverLock };
