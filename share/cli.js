#!/usr/bin/env node
// The command. It must run far enough on an old Node.js to say what it needs,
// so it has no static import (those are evaluated before this body runs) and
// nothing newer than ES2017 here; the sharer itself is loaded only once the
// version is known to be enough.

var REQUIRED = 22;
var found = process.versions.node;

if (Number(found.split('.')[0]) < REQUIRED) {
  process.stderr.write('Node.js ' + REQUIRED + ' or later required; found ' + found + '.\n');
  process.exitCode = 2;
} else {
  import('./main.js').then(function (sharer) {
    // A crash prints the error's code or name only, never the error itself,
    // which could hold a secret; the terminal and the lock are restored first.
    var crash = function (error) {
      sharer.cleanup();
      process.stderr.write('Internal error (' + ((error && (error.code || error.name)) || 'unknown') + '). Stopped.\n');
      process.exit(1);
    };
    process.on('uncaughtException', crash);
    process.on('unhandledRejection', crash);
    return sharer.main().then(function (status) {
      process.exitCode = status;
      // Everything is closed by now; this only bounds a straggling handle.
      setTimeout(function () { process.exit(status); }, 2000).unref();
    });
  }).catch(function (error) {
    process.stderr.write('Internal error (' + ((error && (error.code || error.name)) || 'unknown') + '). Stopped.\n');
    process.exit(1);
  });
}
