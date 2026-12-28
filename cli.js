#!/usr/bin/env node
/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

const fs = require('fs');
const { program } = require('playwright-core/lib/utilsBundle');
const { tools, libCli } = require('playwright-core/lib/coreBundle');
const path = require('path');
const { prepareHarArgs, scrubHarFile } = require('./har');

if (process.argv[2] === 'install-browser') {
  const argv = process.argv.map(arg => arg === 'install-browser' ? 'install' : arg);
  libCli.decorateProgram(program);
  void program.parseAsync(argv);
  return;
}

const packageJSON = require('./package.json');
const p = program.version('Version ' + packageJSON.version).name('Rae Playwright MCP');
tools.decorateMCPCommand(p, packageJSON.version);
p.option('--run-id <id>', 'run identifier; the HAR is saved to {save-har-path}/{run-id}/recording.har. Defaults to a random UUID.');
p.option('--save-har-path <path>', 'directory for HAR files. Defaults to ~/.reverse-api/runs/har.');

const optionTakesValue = flag => p.options.some(option => (option.long === flag || option.short === flag) && (option.required || option.optional));
const userArgs = process.argv.slice(2);
const wantsInfo = userArgs.some(arg => ['--help', '-h', '--version', '-V'].includes(arg));

let argv = process.argv;
if (!wantsInfo) {
  try {
    const { args, harPath, configDir, redactUrlParams } = prepareHarArgs(userArgs, process.env, optionTakesValue);
    argv = [...process.argv.slice(0, 2), ...args];
    process.on('exit', () => fs.rmSync(configDir, { recursive: true, force: true }));
    if (redactUrlParams.length) {
      // The HAR is flushed when the browser context closes, which can be
      // long before this process exits, so scrub it as soon as it lands
      // and again on the way out for a flush during shutdown.
      const scrub = () => scrubHarFile(harPath, redactUrlParams);
      try {
        fs.watch(path.dirname(harPath), scrub).unref();
      } catch {}
      process.on('exit', scrub);
      for (const signal of ['SIGINT', 'SIGTERM']) {
        const onSignal = () => {
          scrub();
          process.removeListener(signal, onSignal);
          process.kill(process.pid, signal);
        };
        process.on(signal, onSignal);
      }
    }
    // eslint-disable-next-line no-console
    console.error(`HAR recording enabled. HAR file will be saved to: ${harPath}`);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(`rae-playwright-mcp: ${error.message}`);
    process.exit(1);
  }
}

void program.parseAsync(argv);
