'use strict';
const childProcess = require('child_process');

const { execFile } = childProcess;
childProcess.execFile = (file, args, options, callback) =>
  execFile(file, args, file === '/usr/sbin/netstat' || file === '/bin/ps' ? { ...options, timeout: 0 } : options, callback);
