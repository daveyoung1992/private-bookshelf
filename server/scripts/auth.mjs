#!/usr/bin/env node
/** Local emergency maintenance for an existing PBS_DB_PATH. No web server or seed data. */
import { statSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { recordAudit } from '../src/audit.ts';
import { revokeUserSessions } from '../src/auth.ts';
import { atomic, ensureCommon, methods, passwordHash, requireReady, version } from '../src/auth/common.ts';
import { ensureInvitations, inviteAdministrator } from '../src/auth/invitations.ts';
import { loadOidcSettings } from '../src/auth/oidc-settings.ts';
import { checkOidc } from '../src/auth/oidc.ts';
import { loadConfig } from '../src/config.ts';
import { withReadTransaction } from '../src/db.ts';
import { HttpError } from '../src/routes/io.ts';

const usage = `使用站点环境变量和已初始化的 PBS_DB_PATH 运行
  node server/scripts/auth.mjs status
  node server/scripts/auth.mjs recover-admin <用户名> <password|passkey>
  node server/scripts/auth.mjs set-methods <目标方式，逗号分隔，必须保留全部现有方式>`;
const choices = ['password', 'passkey', 'oidc'];
class MaintenanceError extends Error {}
const fail = message => { throw new MaintenanceError(message); };

function available(ctx, method) {
  try { requireReady(ctx, method); return true; }
  catch (error) { if (error instanceof HttpError) return false; throw error; }
}

function status(ctx) {
  const { db, config } = ctx;
  const current = methods(db);
  const row = db.prepare('SELECT version,target,started_at,started_by FROM auth_settings WHERE id=1').get();
  const admins = db.prepare(`SELECT id,username,disabled,pending,password_hash IS NOT NULL AS password,
    EXISTS (SELECT 1 FROM user_passkeys WHERE user_id=u.id AND rp_id=?) AS passkey,
    EXISTS (SELECT 1 FROM user_oidc_identities WHERE user_id=u.id AND issuer=?) AS oidc
    FROM users u WHERE role='admin' ORDER BY username`).all(config.auth.rpId, config.auth.issuer);
  return { ...row, methods: current, target: row.target ? JSON.parse(row.target) : null,
    administrators: admins.map(({ id, username, disabled, pending, ...credentials }) => ({
      id, username, disabled: !!disabled, pending: !!pending,
      methods: disabled || pending ? [] : current.filter(m => credentials[m] && available(ctx, m)),
    })) };
}

// Keep credential references private. A changed membership or replacement credential requires a new preview.
function affected(ctx, added) {
  const { db, config } = ctx;
  const rows = db.prepare(`SELECT id AS user_id, 'password' AS method, password_hash AS ref FROM users WHERE password_hash IS NOT NULL
    UNION ALL SELECT user_id,'passkey',id FROM user_passkeys WHERE rp_id=?
    UNION ALL SELECT user_id,'oidc',id FROM user_oidc_identities WHERE issuer=?
    ORDER BY user_id, method, ref`).all(config.auth.rpId, config.auth.issuer);
  return rows.filter(row => added.includes(row.method));
}

async function confirm(io, message, required) {
  if (await io.ask(`${message}，输入 ${required} 确认 > `) !== required) fail('已取消，未作更改');
}

function commit(db, expected, work) {
  return atomic(db, () => {
    if (version(db) !== expected) fail('认证策略已更改，请重新核对');
    ensureCommon(db);
    ensureInvitations(db);
    return work();
  });
}

async function extend(ctx, desired, io) {
  const { db } = ctx;
  const expected = version(db);
  const current = methods(db);
  const requested = desired.split(',');
  const target = choices.filter(m => requested.includes(m));
  const added = target.filter(m => !current.includes(m));
  if (target.length !== requested.length || !added.length || current.some(m => !target.includes(m))) {
    fail('应急操作只能增加登录方式，必须保留全部现有方式');
  }
  for (const method of added) requireReady(ctx, method);
  if (added.includes('oidc')) await checkOidc(ctx);
  const before = affected(ctx, added);
  io.print(`当前方式 ${current.join(',')} → 目标方式 ${target.join(',')}，策略版本 ${expected}`);
  for (const method of added) {
    const rows = before.filter(row => row.method === method);
    io.print(`重新启用 ${method} 的历史凭据 ${rows.length} 条，涉及 ${new Set(rows.map(row => row.user_id)).size} 个账号`);
  }
  io.print(`共涉及 ${new Set(before.map(row => row.user_id)).size} 个账号，停用和待审批状态仍有效`);
  await confirm(io, '确认无法进入后台，需要应急增加登录方式', 'ADD');
  await confirm(io, '再次核对目标方式及历史凭据', target.join(','));
  commit(db, expected, () => {
    if (JSON.stringify(affected(ctx, added)) !== JSON.stringify(before)) fail('历史凭据已更改，请重新核对');
    db.prepare('UPDATE auth_settings SET methods=?, version=version+1, auto_redirect=0 WHERE id=1')
      .run(JSON.stringify(target));
    recordAudit(db, { action: 'auth.cli.set-methods', outcome: 'success', detail: `${current.join(',')} -> ${target.join(',')}` });
  });
  io.print('已增加登录方式。恢复管理访问后请在后台核对成员和收紧策略。');
}

async function recover(ctx, name, method, io) {
  const { db, config } = ctx;
  const expected = version(db);
  const current = methods(db);
  if (current.length === 1 && current[0] === 'oidc') fail('当前仅启用 OIDC，无法单独恢复管理员。可另行使用 set-methods 显式增加 Passkey。');
  if (!current.includes(method)) fail('该登录方式尚未开启');
  requireReady(ctx, method);
  const lookup = db.prepare(`SELECT id,password_hash FROM users WHERE username=? AND role='admin' AND disabled=0 AND pending=0`);
  const account = lookup.get(name);
  if (!account) fail('找不到已启用且已审批的指定管理员');
  io.print(`管理员 ${JSON.stringify(name)} (${account.id})，恢复方式 ${method}。恢复完成将撤销此管理员的所有旧会话。`);
  let hash;
  if (method === 'password') {
    const value = await io.ask('新密码 > ', true);
    if (await io.ask('再输入一次 > ', true) !== value) fail('两次输入不一致');
    hash = passwordHash(value);
  } else {
    io.print('链接仅展示一次，15 分钟内有效。登记成功将替换该管理员已有的通行密钥。');
  }
  await confirm(io, '确认恢复此管理员', 'RECOVER');
  const link = commit(db, expected, () => {
    const latest = lookup.get(name);
    if (latest?.id !== account.id || latest.password_hash !== account.password_hash) fail('管理员信息已更改，请重新核对');
    if (method === 'passkey') return inviteAdministrator(db, config, account.id);
    db.prepare('UPDATE users SET password_hash=?, password_verified_at=NULL WHERE id=?').run(hash, account.id);
    db.prepare(`UPDATE auth_invitations SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL AND used_at IS NULL`)
      .run(Date.now(), account.id);
    revokeUserSessions(db, account.id);
    recordAudit(db, { action: 'auth.cli.recover-admin', target: account.id, outcome: 'success', detail: method });
  });
  io.print(link ? link.url : '已重设管理员密码并撤销旧会话。');
}

export async function runMaintenance(config, args, io) {
  const [command, value, method] = args;
  const valid = (command === 'status' && args.length === 1) || (command === 'set-methods' && args.length === 2) ||
    (command === 'recover-admin' && args.length === 3 && ['password', 'passkey'].includes(method));
  if (!valid) fail(usage);
  if (!config.dbPath || config.dbPath === ':memory:' || !statSync(config.dbPath, { throwIfNoEntry: false })?.isFile()) {
    fail('需要指定已初始化的 PBS_DB_PATH');
  }
  const db = new DatabaseSync(config.dbPath, { readOnly: command === 'status' });
  try {
    // Local recovery must remain usable when the OIDC key file is unavailable.
    if (command === 'status') loadOidcSettings(db, config, false);
    if (command === 'set-methods' && value.split(',').includes('oidc') && !methods(db).includes('oidc')) {
      loadOidcSettings(db, config);
    }
    const ctx = { db, config };
    if (command === 'status') return io.print(JSON.stringify(withReadTransaction(db, () => status(ctx)), null, 2));
    if (command === 'set-methods') return await extend(ctx, value, io);
    return await recover(ctx, value, method, io);
  } finally { db.close(); }
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || args[0] === '--help') return console.log(usage);
  if (args[0] !== 'status' && (!process.stdin.isTTY || !process.stdout.isTTY)) fail('写操作需要本机交互终端');
  let muted = false;
  const output = new Writable({ write(chunk, encoding, done) {
    if (!muted) process.stdout.write(chunk);
    done();
  } });
  const terminal = args[0] === 'status' ? null : createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const abort = new AbortController();
  terminal?.on('SIGINT', () => abort.abort());
  try {
    await runMaintenance(loadConfig(), args, {
      print: line => console.log(line),
      async ask(prompt, secret = false) {
        if (secret) process.stdout.write(prompt);
        muted = secret;
        try { return await terminal.question(secret ? '' : prompt, { signal: abort.signal }); }
        finally { muted = false; if (secret) process.stdout.write('\n'); }
      },
    });
  } finally { terminal?.close(); }
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    console.error(error instanceof MaintenanceError || error instanceof HttpError ? error.message : '操作中止，请检查本机数据库及认证配置');
    process.exitCode = 1;
  }
}
