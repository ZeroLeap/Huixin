'use strict';
const builder = require('./build-mh-windows.cjs');
module.exports = builder;
if (require.main === module) builder.runCli();
