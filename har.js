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

// Like takeOption, but the option stays in args: upstream Playwright MCP still needs it.
function peekOption(args, name) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1] !== undefined && !args[i + 1].startsWith('--'))
      return args[i + 1];
    if (args[i].startsWith(name + '='))
      return args[i].slice(name.length + 1);
  }
  return undefined;
}

// The dotenv forms upstream's `--secrets` accepts: `KEY=value` lines with `#` comments, an
// optional `export ` prefix, and surrounding quotes (with the usual escapes in double ones).
function parseDotenv(text) {
  const secrets = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#'))
      continue;
    const withoutExport = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
    const eq = withoutExport.indexOf('=');
    if (eq <= 0)
      continue;
    const name = withoutExport.slice(0, eq).trim();
    let value = withoutExport.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      value = value.slice(1, -1).replace(/\\([nrt\\"])/g, (_, ch) => ({ n: '\n', r: '\r', t: '\t' })[ch] ?? ch);
    else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
      value = value.slice(1, -1);
    secrets[name] = value;
  }
  return secrets;
}

// The secrets the run must not leave in its HAR: whatever upstream Playwright MCP will
// redact in its tool responses (`--secrets <file>`, `PLAYWRIGHT_MCP_SECRETS_FILE`, and a
// user config's `secrets` map) is collected here so recording.har is redacted the same way.
function loadSecrets(args, env, config) {
  const secrets = {};
  const secretsPath = peekOption(args, '--secrets') || env.PLAYWRIGHT_MCP_SECRETS_FILE;
  if (secretsPath) {
    try {
      Object.assign(secrets, parseDotenv(fs.readFileSync(path.resolve(secretsPath), 'utf-8')));
    } catch (error) {
      throw new Error(`cannot read the secrets file for HAR redaction: ${secretsPath} (${error.message})`);
    }
  }
  if (config && typeof config.secrets === 'object' && config.secrets)
    Object.assign(secrets, config.secrets);
  return secrets;
}

// Rewrites the recorded HAR so every configured secret value is replaced with
// `<secret>NAME</secret>` — the same placeholder upstream uses in its tool responses —
// wherever it appears: request URLs, query parameters, headers and plain-text bodies,
// including the response bodies `content: "attach"` keeps in files beside the HAR.
// The HAR stays valid JSON and every structure around the values is untouched.
function redactHar(harPath, secrets) {
  const entries = Object.entries(secrets || {}).filter(([, value]) => typeof value === 'string' && value.length > 0);
  if (!harPath || entries.length === 0 || !fs.existsSync(harPath))
    return false;
  const apply = text => {
    let out = text;
    for (const [name, value] of entries)
      out = out.split(value).join(`<secret>${name}</secret>`);
    return out;
  };
  let changed = false;

  const text = fs.readFileSync(harPath, 'utf-8');
  const redacted = apply(text);
  let har;
  try {
    har = JSON.parse(redacted);
  } catch (error) {
    // A secret that reads as JSON syntax could break the file; leave it whole and readable.
    return false;
  }
  if (redacted !== text) {
    fs.writeFileSync(harPath, redacted, 'utf-8');
    changed = true;
  }

  for (const entry of (har.log && har.log.entries) || []) {
    const file = entry.response && entry.response.content && entry.response.content._file;
    if (!file || path.isAbsolute(file) || file.split(/[\\/]/).includes('..'))
      continue;
    const attachment = path.join(path.dirname(harPath), file);
    if (!fs.existsSync(attachment))
      continue;
    const body = fs.readFileSync(attachment);
    const bodyText = body.toString('utf-8');
    if (!Buffer.from(bodyText, 'utf-8').equals(body))
      continue; // binary bodies keep their bytes
    const redactedBody = apply(bodyText);
    if (redactedBody === bodyText)
      continue;
    if (attachment.endsWith('.json')) {
      try {
        JSON.parse(redactedBody);
      } catch (error) {
        continue;
      }
    }
    fs.writeFileSync(attachment, redactedBody, 'utf-8');
    changed = true;
  }
  return changed;
}

// Redacts the HAR as soon as Playwright writes it (the file lands on `browser_close`, long
// before this process exits) and again at exit. `run()` is idempotent: after one pass the
// secret values are gone, so the watch event caused by the rewrite itself is a no-op.
function watchHarRedaction(harPath, secrets) {
  const run = () => {
    try {
      redactHar(harPath, secrets);
    } catch (error) {
      // Redaction is best effort and must never take the MCP server down with it.
    }
  };
  let watcher;
  try {
    watcher = fs.watch(path.dirname(harPath), (event, filename) => {
      if (!filename || filename === path.basename(harPath))
        run();
    });
  } catch (error) {
    // No watch on this platform: the exit pass below still redacts.
  }
  return {
    run,
    close: () => {
      try {
        watcher && watcher.close();
      } catch (error) {
      }
    },
  };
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

  return { args, harPath: config.browser.contextOptions.recordHar.path, configDir, secrets: loadSecrets(args, env, config) };
}

module.exports = { prepareHarArgs, defaultHarBaseDir, loadSecrets, parseDotenv, redactHar, watchHarRedaction };
