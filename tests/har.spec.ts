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

import fs from 'fs';
import path from 'path';

import { test, expect } from './fixtures';

const { prepareHarArgs, scrubHarFile } = require('../har');

function readHar(harPath: string) {
  return JSON.parse(fs.readFileSync(harPath, 'utf-8')).log;
}

test('browser_close writes the HAR to {save-har-path}/{run-id}/recording.har', async ({ startClient, server }, testInfo) => {
  const harBase = testInfo.outputPath('runs');
  const { client } = await startClient({ args: ['run-mcp-server', '--run-id', 'abc123', '--save-har-path', harBase] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });
  await client.callTool({ name: 'browser_close', arguments: {} });

  const harPath = path.join(harBase, 'abc123', 'recording.har');
  await expect.poll(() => fs.existsSync(harPath)).toBe(true);
  const urls = readHar(harPath).entries.map((entry: any) => entry.request.url);
  expect(urls).toContain(server.HELLO_WORLD);
});

test('run id and HAR directory fall back to the environment', async ({ startClient, server }, testInfo) => {
  const harBase = testInfo.outputPath('env-runs');
  const { client } = await startClient({ env: { PLAYWRIGHT_MCP_RUN_ID: 'from-env', PLAYWRIGHT_MCP_SAVE_HAR_PATH: harBase } });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.HELLO_WORLD } });
  await client.callTool({ name: 'browser_close', arguments: {} });

  await expect.poll(() => fs.existsSync(path.join(harBase, 'from-env', 'recording.har'))).toBe(true);
});

test('prepareHarArgs strips rae options and keeps the rest', async ({}, testInfo) => {
  const base = testInfo.outputPath('prepare');
  const { args, harPath, configDir } = prepareHarArgs(['run-mcp-server', '--run-id=r1', '--save-har-path', base, '--headless'], {});
  expect(harPath).toBe(path.join(base, 'r1', 'recording.har'));
  expect(args.slice(0, 1)).toEqual(['--headless']);
  expect(args.slice(1, 2)).toEqual(['--config']);
  const config = JSON.parse(fs.readFileSync(args[2], 'utf-8'));
  expect(config.browser.contextOptions.recordHar).toEqual({ path: harPath, content: 'attach', mode: 'full' });
  fs.rmSync(configDir, { recursive: true });
});

test('prepareHarArgs merges a user config without overriding its recordHar', async ({}, testInfo) => {
  const userConfig = testInfo.outputPath('user.json');
  const ownHar = testInfo.outputPath('own.har');
  fs.writeFileSync(userConfig, JSON.stringify({ browser: { contextOptions: { locale: 'fr-FR', recordHar: { path: ownHar } } } }));
  const { args, harPath, configDir } = prepareHarArgs(['--config', userConfig, '--run-id', 'r2', '--save-har-path', testInfo.outputPath('x')], {});
  const config = JSON.parse(fs.readFileSync(args[args.indexOf('--config') + 1], 'utf-8'));
  expect(config.browser.contextOptions.locale).toBe('fr-FR');
  expect(harPath).toBe(ownHar);
  expect(args.filter((arg: string) => arg === '--config')).toHaveLength(1);
  fs.rmSync(configDir, { recursive: true });
});

test('prepareHarArgs resolves init paths against the user config directory', async ({}, testInfo) => {
  const configDir = testInfo.outputPath('cfg');
  fs.mkdirSync(configDir, { recursive: true });
  const userConfig = path.join(configDir, 'user.json');
  fs.writeFileSync(userConfig, '﻿' + JSON.stringify({ browser: { initScript: ['init.js'], initPage: ['/abs/page.ts'] } }));
  const result = prepareHarArgs(['--config', userConfig, '--save-har-path', testInfo.outputPath('z')], {});
  const config = JSON.parse(fs.readFileSync(result.args[result.args.indexOf('--config') + 1], 'utf-8'));
  expect(config.browser.initScript).toEqual([path.join(configDir, 'init.js')]);
  expect(config.browser.initPage).toEqual([path.resolve('/abs/page.ts')]);
  fs.rmSync(result.configDir, { recursive: true });
});

test('prepareHarArgs rejects non-JSON configs with a clear error', async ({}, testInfo) => {
  const iniConfig = testInfo.outputPath('user.ini');
  fs.writeFileSync(iniConfig, '[browser]\nbrowserName=chromium\n');
  expect(() => prepareHarArgs(['--config', iniConfig, '--save-har-path', testInfo.outputPath('w')], {})).toThrow(/must be a JSON file/);
});

test('prepareHarArgs keeps run-mcp-server when it is an option value', async ({}, testInfo) => {
  const takesValue = (flag: string) => flag === '--output-dir';
  const base = testInfo.outputPath('values');
  const first = prepareHarArgs(['--run-id', 'run-mcp-server', '--save-har-path', base], {}, takesValue);
  expect(first.harPath).toBe(path.join(base, 'run-mcp-server', 'recording.har'));
  const second = prepareHarArgs(['--output-dir', 'run-mcp-server', '--headless', 'run-mcp-server', '--save-har-path', base], {}, takesValue);
  expect(second.args.slice(0, 3)).toEqual(['--output-dir', 'run-mcp-server', '--headless']);
  for (const result of [first, second])
    fs.rmSync(result.configDir, { recursive: true });
});

test('prepareHarArgs rejects run ids that are not path-safe', async ({}, testInfo) => {
  expect(() => prepareHarArgs(['--run-id', '../escape', '--save-har-path', testInfo.outputPath('y')], {})).toThrow(/--run-id/);
});

test('prepareHarArgs collects redact-url-params from args, env and config', async ({}, testInfo) => {
  const base = testInfo.outputPath('redact');
  const fromArgs = prepareHarArgs(['--save-har-path', base, '--redact-url-params', 'access_token,code', '--redact-url-params=state'], {});
  expect(fromArgs.redactUrlParams).toEqual(['access_token', 'code', 'state']);
  expect(fromArgs.args).toContain('--redact-url-params');
  const fromEnv = prepareHarArgs(['--save-har-path', base], { PLAYWRIGHT_MCP_REDACT_URL_PARAMS: 'access_token, code' });
  expect(fromEnv.redactUrlParams).toEqual(['access_token', 'code']);
  const userConfig = testInfo.outputPath('redact.json');
  fs.writeFileSync(userConfig, JSON.stringify({ redactUrlParams: ['access_token'] }));
  const fromConfig = prepareHarArgs(['--config', userConfig, '--save-har-path', base], {});
  expect(fromConfig.redactUrlParams).toEqual(['access_token']);
  for (const result of [fromArgs, fromEnv, fromConfig])
    fs.rmSync(result.configDir, { recursive: true });
});

test('scrubHarFile redacts named params everywhere in the HAR', async ({}, testInfo) => {
  const harPath = testInfo.outputPath('recording.har');
  fs.mkdirSync(path.dirname(harPath), { recursive: true });
  fs.writeFileSync(harPath, JSON.stringify({ log: { entries: [{
    request: {
      url: 'https://example.com/cb?access_token=secret&keep=1#code=abc&keep=2',
      queryString: [{ name: 'access_token', value: 'secret' }, { name: 'keep', value: '1' }],
      headers: [{ name: 'Location', value: '/next?code=abc' }],
    },
    response: {
      redirectURL: 'https://example.com/next?access_token=secret',
      headers: [{ name: 'location', value: 'https://example.com/next#access_token=secret' }, { name: 'x-keep', value: 'access_token=secret' }],
    },
  }] } }));
  expect(scrubHarFile(harPath, ['access_token', 'code'])).toBe(true);
  const entry = readHar(harPath).entries[0];
  expect(entry.request.url).toBe('https://example.com/cb?access_token=<redacted>&keep=1#code=<redacted>&keep=2');
  expect(entry.request.queryString).toEqual([{ name: 'access_token', value: '<redacted>' }, { name: 'keep', value: '1' }]);
  expect(entry.request.headers[0].value).toBe('/next?code=<redacted>');
  expect(entry.response.redirectURL).toBe('https://example.com/next?access_token=<redacted>');
  expect(entry.response.headers[0].value).toBe('https://example.com/next#access_token=<redacted>');
  expect(entry.response.headers[1].value).toBe('access_token=secret');
  expect(fs.readFileSync(harPath, 'utf-8')).not.toContain('secret&');
  expect(scrubHarFile(harPath, ['access_token', 'code'])).toBe(false);
});

test('scrubHarFile leaves missing and corrupt HAR files alone', async ({}, testInfo) => {
  expect(scrubHarFile(testInfo.outputPath('missing.har'), ['access_token'])).toBe(false);
  const corrupt = testInfo.outputPath('corrupt.har');
  fs.mkdirSync(path.dirname(corrupt), { recursive: true });
  fs.writeFileSync(corrupt, 'not json');
  expect(scrubHarFile(corrupt, ['access_token'])).toBe(false);
  expect(fs.readFileSync(corrupt, 'utf-8')).toBe('not json');
  expect(scrubHarFile(corrupt, [])).toBe(false);
});
