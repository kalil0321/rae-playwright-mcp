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

const { prepareHarArgs, redactHar } = require('../har');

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

test('redactHar replaces configured secret values in URLs, query parameters, headers and bodies', async ({}, testInfo) => {
  const harPath = testInfo.outputPath('redacted.har');
  fs.writeFileSync(harPath, JSON.stringify({ log: { entries: [{
    request: {
      url: 'https://api.example.com/items?api_key=SECRETVALUE&lang=en',
      headers: [{ name: 'Authorization', value: 'Bearer SECRETVALUE' }],
      queryString: [{ name: 'api_key', value: 'SECRETVALUE' }, { name: 'lang', value: 'en' }],
    },
    response: { content: { text: '{"api_key":"SECRETVALUE","lang":"en"}' } },
  }] } }));
  expect(redactHar(harPath, { api_key: 'SECRETVALUE' })).toBe(true);
  const text = fs.readFileSync(harPath, 'utf-8');
  expect(text).not.toContain('SECRETVALUE');
  expect(text).toContain('api_key=<secret>api_key</secret>');
  const entry = JSON.parse(text).log.entries[0];
  expect(entry.request.queryString[0].value).toBe('<secret>api_key</secret>');
  expect(entry.request.queryString[1].value).toBe('en');
  expect(entry.request.headers[0].value).toBe('Bearer <secret>api_key</secret>');
  expect(entry.response.content.text).toBe('{"api_key":"<secret>api_key</secret>","lang":"en"}');
});

test('redactHar redacts a response body kept in a file beside the HAR', async ({}, testInfo) => {
  const harPath = testInfo.outputPath('attached.har');
  const bodyPath = path.join(path.dirname(harPath), 'body.json');
  fs.writeFileSync(bodyPath, '{"api_key":"SECRETVALUE","lang":"en"}');
  fs.writeFileSync(harPath, JSON.stringify({ log: { entries: [{ request: { url: 'https://api.example.com/x' }, response: { content: { size: 38, _file: 'body.json' } } }] } }));
  expect(redactHar(harPath, { api_key: 'SECRETVALUE' })).toBe(true);
  expect(fs.readFileSync(bodyPath, 'utf-8')).toBe('{"api_key":"<secret>api_key</secret>","lang":"en"}');
});

test('redactHar keeps a HAR readable and untouched when it has nothing to redact', async ({}, testInfo) => {
  const missing = testInfo.outputPath('missing.har');
  expect(redactHar(missing, { api_key: 'SECRETVALUE' })).toBe(false);
  expect(fs.existsSync(missing)).toBe(false);

  const noSecrets = testInfo.outputPath('plain.har');
  fs.writeFileSync(noSecrets, '{"log":{"entries":[]}}');
  expect(redactHar(noSecrets, {})).toBe(false);
  expect(fs.readFileSync(noSecrets, 'utf-8')).toBe('{"log":{"entries":[]}}');

  // A secret that reads as JSON syntax would break the file; it is left whole and readable.
  const quoted = testInfo.outputPath('quoted.har');
  fs.writeFileSync(quoted, '{"a":"b"}');
  expect(redactHar(quoted, { q: '"' })).toBe(false);
  expect(fs.readFileSync(quoted, 'utf-8')).toBe('{"a":"b"}');
});

test('prepareHarArgs keeps --secrets for upstream and collects the same values for HAR redaction', async ({}, testInfo) => {
  const secretsFile = testInfo.outputPath('secrets.env');
  fs.writeFileSync(secretsFile, '# kept out of the HAR\nexport api_key="SEC ret"\ntoken=\'abc\'\n');
  const { args, configDir, secrets } = prepareHarArgs(['--run-id', 'r', '--save-har-path', testInfo.outputPath('s'), '--secrets', secretsFile, '--headless'], {});
  expect(secrets).toEqual({ api_key: 'SEC ret', token: 'abc' });
  expect(args).toContain('--secrets');
  expect(args).toContain(secretsFile);
  fs.rmSync(configDir, { recursive: true });
});

test('prepareHarArgs collects secrets from the environment file and the user config', async ({}, testInfo) => {
  const envFile = testInfo.outputPath('env-secrets.env');
  fs.writeFileSync(envFile, 'api_key=from-env-file\n');
  const fromEnv = prepareHarArgs(['--save-har-path', testInfo.outputPath('e')], { PLAYWRIGHT_MCP_SECRETS_FILE: envFile });
  expect(fromEnv.secrets).toEqual({ api_key: 'from-env-file' });
  fs.rmSync(fromEnv.configDir, { recursive: true });

  const userConfig = testInfo.outputPath('cfg.json');
  fs.writeFileSync(userConfig, JSON.stringify({ secrets: { token: 'from-config' } }));
  const fromConfig = prepareHarArgs(['--config', userConfig, '--save-har-path', testInfo.outputPath('c')], {});
  expect(fromConfig.secrets).toEqual({ token: 'from-config' });
  fs.rmSync(fromConfig.configDir, { recursive: true });
});

test('recording.har is redacted as soon as the run writes it', async ({ startClient, server }, testInfo) => {
  const harBase = testInfo.outputPath('secret-runs');
  const secretsFile = testInfo.outputPath('run-secrets.env');
  fs.writeFileSync(secretsFile, 'api_key=TOPSECRETVALUE\n');
  const pathWithSecret = `/echo?api_key=TOPSECRETVALUE`;
  server.route(pathWithSecret, (request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ api_key: 'TOPSECRETVALUE', lang: 'en' }));
  });
  const { client } = await startClient({ args: ['run-mcp-server', '--run-id', 'sec1', '--save-har-path', harBase, '--secrets', secretsFile, '--no-sandbox'] });
  await client.callTool({ name: 'browser_navigate', arguments: { url: server.PREFIX + pathWithSecret.slice(1) } });
  await client.callTool({ name: 'browser_close', arguments: {} });

  const harPath = path.join(harBase, 'sec1', 'recording.har');
  await expect.poll(() => fs.existsSync(harPath) && !fs.readFileSync(harPath, 'utf-8').includes('TOPSECRETVALUE'), { timeout: 15000 }).toBe(true);
  const text = fs.readFileSync(harPath, 'utf-8');
  expect(text).toContain('<secret>api_key</secret>');
  const entry = JSON.parse(text).log.entries[0];
  expect(entry.request.url).toContain('api_key=<secret>api_key</secret>');
  // `content: "attach"` keeps the response body in a file beside the HAR; that is redacted too.
  const attachment = path.join(path.dirname(harPath), entry.response.content._file);
  await expect.poll(() => fs.existsSync(attachment) ? fs.readFileSync(attachment, 'utf-8') : '', { timeout: 15000 }).toBe('{"api_key":"<secret>api_key</secret>","lang":"en"}');
});
