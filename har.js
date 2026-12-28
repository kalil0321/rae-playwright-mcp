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

// Per-run HAR recording for reverse-api-engineer, layered on upstream Playwright MCP
// through its config file (browser.contextOptions.recordHar).

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RUN_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const REDACTED = '<redacted>';

function defaultHarBaseDir() {
  return path.join(os.homedir(), '.reverse-api', 'runs', 'har');
}

// Removes `--name value` / `--name=value` from args and returns the value.
function takeOption(args, name) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--'))
        throw new Error(`${name} requires a value`);
      args.splice(i, 2);
      return value;
    }
    if (args[i].startsWith(name + '=')) {
      const value = args[i].slice(name.length + 1);
      args.splice(i, 1);
      return value;
    }
  }
  return undefined;
}

// The merged config is written to a temp directory, so paths that upstream resolves
// against the config file's directory are made absolute first.
function loadUserConfig(configPath) {
  const raw = fs.readFileSync(configPath, 'utf-8');
  const data = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
  let config;
  try {
    config = JSON.parse(data);
  } catch (error) {
    throw new Error(`--config must be a JSON file when HAR recording is enabled: ${configPath} (${error.message})`);
  }
  const baseDir = path.dirname(path.resolve(configPath));
  for (const key of ['initScript', 'initPage']) {
    if (Array.isArray(config.browser?.[key]))
      config.browser[key] = config.browser[key].map(entry => path.resolve(baseDir, entry));
  }
  return config;
}

// `run-mcp-server` is the subcommand older reverse-api-engineer releases pass.
// The same word can also be the value of an option, which must be kept.
function stripLegacySubcommand(args, optionTakesValue) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== 'run-mcp-server')
      continue;
    const previous = args[i - 1];
    const isOptionValue = previous !== undefined && previous.startsWith('-') && !previous.includes('=') && optionTakesValue(previous);
    if (!isOptionValue) {
      args.splice(i, 1);
      return;
    }
  }
}

// Upstream --redact-url-params only masks tool responses, so the names are
// read here (without removing the flag) to scrub the recorded HAR as well.
function redactUrlParamNames(args, env, config) {
  const names = new Set();
  const add = value => {
    for (const name of [].concat(value || []))
      for (const part of String(name).split(','))
        if (part.trim())
          names.add(part.trim());
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--redact-url-params')
      add(args[i + 1]);
    else if (args[i].startsWith('--redact-url-params='))
      add(args[i].slice('--redact-url-params='.length));
  }
  add(env.PLAYWRIGHT_MCP_REDACT_URL_PARAMS);
  add(config?.redactUrlParams);
  return [...names];
}

function scrubUrl(url, names) {
  if (typeof url !== 'string')
    return url;
  const scrubParams = params => params.split('&').map(pair => {
    const eq = pair.indexOf('=');
    if (eq === -1)
      return pair;
    let name = pair.slice(0, eq);
    try {
      name = decodeURIComponent(name.replace(/\+/g, ' '));
    } catch {}
    return names.has(name) ? pair.slice(0, eq + 1) + REDACTED : pair;
  }).join('&');
  const hash = url.indexOf('#');
  const fragment = hash === -1 ? '' : '#' + scrubParams(url.slice(hash + 1));
  const beforeFragment = hash === -1 ? url : url.slice(0, hash);
  const query = beforeFragment.indexOf('?');
  if (query === -1)
    return beforeFragment + fragment;
  return beforeFragment.slice(0, query + 1) + scrubParams(beforeFragment.slice(query + 1)) + fragment;
}

/**
 * Replaces the values of the named query/fragment params in a recorded HAR
 * with `<redacted>`. Best effort: a missing or corrupt HAR is left alone so
 * shutdown never fails on it. Returns whether the file was rewritten.
 */
function scrubHarFile(harPath, names) {
  if (!names?.length)
    return false;
  const wanted = new Set(names);
  let har;
  let mode;
  try {
    mode = fs.statSync(harPath).mode;
    har = JSON.parse(fs.readFileSync(harPath, 'utf-8'));
  } catch {
    return false;
  }
  const before = JSON.stringify(har);
  for (const entry of har.log?.entries || []) {
    const { request, response } = entry;
    if (request) {
      request.url = scrubUrl(request.url, wanted);
      for (const param of request.queryString || [])
        if (wanted.has(param.name))
          param.value = REDACTED;
    }
    if (response)
      response.redirectURL = scrubUrl(response.redirectURL, wanted);
    for (const headers of [request?.headers, response?.headers])
      for (const header of headers || [])
        if (header.name?.toLowerCase() === 'location')
          header.value = scrubUrl(header.value, wanted);
  }
  const after = JSON.stringify(har);
  if (after === before)
    return false;
  const tempPath = harPath + '.tmp';
  try {
    fs.writeFileSync(tempPath, after, { mode });
    fs.renameSync(tempPath, harPath);
  } catch {
    fs.rmSync(tempPath, { force: true });
    return false;
  }
  return true;
}

/**
 * Rewrites MCP server arguments so the browser context records a HAR to
 * `{saveHarPath}/{runId}/recording.har`.
 *
 * `optionTakesValue(flag)` tells whether an upstream flag consumes the next argument.
 * Returns the args to hand to upstream Playwright MCP and the HAR path.
 */
function prepareHarArgs(rawArgs, env = process.env, optionTakesValue = () => false) {
  const args = [...rawArgs];
  const runIdArg = takeOption(args, '--run-id');
  const baseDirArg = takeOption(args, '--save-har-path');
  const userConfigArg = takeOption(args, '--config');
  stripLegacySubcommand(args, optionTakesValue);

  const runId = runIdArg || env.PLAYWRIGHT_MCP_RUN_ID || crypto.randomUUID();
  if (!RUN_ID_PATTERN.test(runId))
    throw new Error(`--run-id may only contain letters, digits, "-" and "_": ${runId}`);
  const baseDir = baseDirArg || env.PLAYWRIGHT_MCP_SAVE_HAR_PATH || defaultHarBaseDir();

  const harDir = path.join(path.resolve(baseDir), runId);
  fs.mkdirSync(harDir, { recursive: true });
  const harPath = path.join(harDir, 'recording.har');

  const userConfigPath = userConfigArg || env.PLAYWRIGHT_MCP_CONFIG;
  const config = userConfigPath ? loadUserConfig(userConfigPath) : {};
  config.browser = config.browser || {};
  config.browser.contextOptions = config.browser.contextOptions || {};
  config.browser.contextOptions.recordHar = config.browser.contextOptions.recordHar || {
    path: harPath,
    content: 'attach',
    mode: 'full',
  };

  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rae-playwright-mcp-'));
  const configPath = path.join(configDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  args.push('--config', configPath);

  return {
    args,
    harPath: config.browser.contextOptions.recordHar.path,
    configDir,
    redactUrlParams: redactUrlParamNames(args, env, config),
  };
}

module.exports = { prepareHarArgs, defaultHarBaseDir, scrubHarFile };
