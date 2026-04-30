#!/usr/bin/env node
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const install_js_1 = require("./install.js");
const server_js_1 = require("./server.js");
const cmd = process.argv[2];
if (cmd === 'install') {
    (0, install_js_1.install)().catch(err => {
        process.stderr.write(`Install failed: ${err.message}\n`);
        process.exit(1);
    });
}
else {
    (0, server_js_1.startServer)().catch(err => {
        process.stderr.write(`Server error: ${err.message}\n`);
        process.exit(1);
    });
}
