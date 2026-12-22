import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse,
  verifyRegistrationResponse, type AuthenticationResponseJSON, type CredentialDeviceType,
  type RegistrationResponseJSON, type WebAuthnCredential,
} from '@simplewebauthn/server';
import { decodeAttestationObject, decodeClientDataJSON } from '@simplewebauthn/server/helpers';
import { recordAudit } from '../audit.ts';
import type { AuthConfig } from '../config.ts';
import { validPasswordHash } from '../db.ts';
import { assertCurrentAdmin, requireUser } from '../routes/access.ts';
import type { Ctx } from '../routes/context.ts';
import { HttpError, json, objectBody } from '../routes/io.ts';
import {
  assertAdminAccess, atomic, audit, enabled, family, issue, putTx, reauth, requireLocalMethod,
  requireMethod, requireReady, requireRecent, takeTx, version,
} from './common.ts';

type Subject = { handle: string; username: string; displayName: string; userId?: string };
export type VerifiedPasskey = {
  credential: WebAuthnCredential;
  deviceType: CredentialDeviceType;
  backedUp: boolean;
  rpId: string;
};

type Ceremony = {
  purpose: 'login' | 'register' | 'reauth';
  challenge: string;
  version: number;
  rpId: string;
  expires: number;
  userId?: string;
  family?: string;
  handle?: string;
};

const ttl = 5 * 60_000;
const invalid = () => new HttpError(401, 'invalid passkey response');

function relyingParty(ctx: Ctx, purpose: Ceremony['purpose'] | 'invitation' | 'manage') {
  if (purpose === 'register' || purpose === 'reauth' || purpose === 'manage') {
    requireLocalMethod(ctx, 'passkey');
    // A session can survive a role change while WebAuthn verification is in flight.
    if (ctx.user?.role === 'admin') assertCurrentAdmin(ctx, ctx.user);
  } else requireMethod(ctx.db, 'passkey');
  requireReady(ctx, 'passkey');
  return ctx.config.auth!;
}

function keyName(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 100 || /[\x00-\x1f\x7f]/u.test(value)) {
    throw new HttpError(400, 'invalid passkey name');
  }
  return value.trim();
}

// Invitation callers must obey the site policy even when the browser has an admin session.
export async function registrationOptions(ctx: Ctx, subject: Subject) {
  return prepareRegistration(ctx, subject, relyingParty(ctx, 'invitation'));
}

async function prepareRegistration(ctx: Ctx, subject: Subject, { rpId, rpName }: AuthConfig) {
  const userID = Buffer.from(subject.handle, 'base64url');
  if (!userID.length || userID.length > 64 || userID.toString('base64url') !== subject.handle) throw invalid();
  const excludeCredentials = subject.userId ? ctx.db.prepare(
    'SELECT id FROM user_passkeys WHERE user_id=? AND rp_id=?',
  ).all(subject.userId, rpId) as { id: string }[] : [];
  const options = await generateRegistrationOptions({
    rpID: rpId, rpName, userID, userName: subject.username,
    userDisplayName: subject.displayName || subject.username, excludeCredentials,
    attestationType: 'none', authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  return { options, challenge: options.challenge };
}

function checkClientData(data: string) {
  // The bookshelf never embeds a ceremony in a cross-origin frame, even on clients without topOrigin.
  if (typeof data !== 'string' || decodeClientDataJSON(data).crossOrigin) throw invalid();
}

export async function verifyRegistration(ctx: Ctx, challenge: string, response: unknown): Promise<VerifiedPasskey> {
  return checkRegistration(ctx, challenge, response, relyingParty(ctx, 'invitation'));
}

async function checkRegistration(ctx: Ctx, challenge: string, response: unknown, { rpId, origins }: AuthConfig) {
  const input = response as RegistrationResponseJSON;
  let verified: VerifiedPasskey;
  try {
    checkClientData(input.response.clientDataJSON);
    if (typeof input.response.attestationObject !== 'string' || input.clientExtensionResults?.credProps?.rk === false) {
      throw invalid();
    }
    // No device trust chain is requested. Avoid processing unsolicited certificate chains.
    const attestation = decodeAttestationObject(Buffer.from(input.response.attestationObject, 'base64url'));
    if (attestation.get('fmt') !== 'none' &&
        !(attestation.get('fmt') === 'packed' && !attestation.get('attStmt').get('x5c'))) throw invalid();
    const result = await verifyRegistrationResponse({
      response: input, expectedChallenge: challenge, expectedOrigin: origins, expectedRPID: rpId,
      requireUserVerification: true, requireUserPresence: true,
    });
    if (!result.verified) throw invalid();
    const { credential, credentialDeviceType, credentialBackedUp } = result.registrationInfo;
    // WebAuthn limits credential IDs to 1023 bytes (1364 unpadded base64url characters).
    if (credential.id !== input.id || credential.id.length > 1364) throw invalid();
    if (credential.transports !== undefined && (!Array.isArray(credential.transports) ||
        credential.transports.length > 16 || credential.transports.some(t => typeof t !== 'string' || t.length > 32))) {
      throw invalid();
    }
    verified = { credential, deviceType: credentialDeviceType, backedUp: credentialBackedUp, rpId };
  } catch {
    throw invalid();
  }
  // Recovery deletes the old credentials before calling storePasskey. Reject reuse before that deletion.
  if (ctx.db.prepare('SELECT 1 FROM user_passkeys WHERE id=?').get(verified.credential.id)) {
    throw new HttpError(409, 'passkey already registered');
  }
  return verified;
}

export function storePasskey(db: DatabaseSync, userId: string, verified: VerifiedPasskey, name: string): string {
  requireMethod(db, 'passkey');
  return insertPasskey(db, userId, verified, name);
}

function insertPasskey(db: DatabaseSync, userId: string, verified: VerifiedPasskey, name: string): string {
  const { credential, deviceType, backedUp, rpId } = verified;
  const inserted = db.prepare(`INSERT INTO user_passkeys
    (id,user_id,public_key,counter,transports,device_type,backed_up,name,created_at,last_used_at,rp_id)
    VALUES (?,?,?,?,?,?,?,?,?,NULL,?) ON CONFLICT(id) DO NOTHING`).run(
    credential.id, userId, credential.publicKey, credential.counter, JSON.stringify(credential.transports ?? []),
    deviceType, Number(backedUp), keyName(name), Date.now(), rpId,
  );
  if (!inserted.changes) throw new HttpError(409, 'passkey already registered');
  return credential.id;
}

function registrationSubject(ctx: Ctx): Subject {
  const user = requireUser(ctx);
  requireRecent(ctx);
  const row = ctx.db.prepare(`UPDATE users SET webauthn_handle=COALESCE(webauthn_handle,?)
    WHERE id=? AND disabled=0 AND pending=0 RETURNING webauthn_handle AS handle,username,display_name AS displayName`)
    .get(randomBytes(32).toString('base64url'), user.id) as Subject | undefined;
  if (!row) throw invalid();
  return { ...row, userId: user.id };
}

// Re-check after async verification under the same write lock as the credential/session mutation.
function checkCeremony(ctx: Ctx, tx: Ceremony) {
  const rp = relyingParty(ctx, tx.purpose);
  if (tx.rpId !== rp.rpId || tx.version !== version(ctx.db) || tx.expires <= Date.now()) throw invalid();
  if (tx.purpose === 'login') return rp;
  if (requireUser(ctx).id !== tx.userId || family(ctx) !== tx.family) throw invalid();
  if (tx.purpose === 'register') {
    requireRecent(ctx);
    if (!ctx.db.prepare('SELECT 1 FROM users WHERE id=? AND webauthn_handle=? AND disabled=0 AND pending=0')
      .get(tx.userId!, tx.handle!)) throw invalid();
  }
  return rp;
}

async function start(ctx: Ctx, purpose: unknown) {
  if (purpose !== 'login' && purpose !== 'register' && purpose !== 'reauth') throw new HttpError(400, 'invalid purpose');
  const rp = relyingParty(ctx, purpose);
  const { rpId } = rp;
  const binding = purpose === 'login' ? {} : { userId: requireUser(ctx).id, family: family(ctx) };
  const subject = purpose === 'register' ? registrationSubject(ctx) : undefined;
  const policyVersion = version(ctx.db);
  // Both assertion flows use discoverable credentials, so the authenticator must return a user handle.
  const options = subject ? (await prepareRegistration(ctx, subject, rp)).options :
    await generateAuthenticationOptions({ rpID: rpId, userVerification: 'required' });
  const tx: Ceremony = { ...binding, purpose, handle: subject?.handle, rpId, challenge: options.challenge,
    version: policyVersion, expires: Date.now() + ttl };
  checkCeremony(ctx, tx);
  return { transaction: putTx(ctx.db, 'passkey', tx, ttl), options };
}

type StoredKey = {
  id: string; user_id: string; public_key: Uint8Array; counter: number; device_type: string;
  created_at: number; webauthn_handle: string;
};

async function authenticate(ctx: Ctx, tx: Ceremony, input: AuthenticationResponseJSON) {
  if (typeof input?.id !== 'string' || !input.response?.userHandle) throw invalid();
  const key = ctx.db.prepare(`SELECT k.*,u.webauthn_handle FROM user_passkeys k JOIN users u ON k.user_id=u.id
    WHERE k.id=? AND k.rp_id=? AND u.disabled=0 AND u.pending=0`).get(input.id, tx.rpId) as StoredKey | undefined;
  if (!key || key.webauthn_handle !== input.response.userHandle ||
      (tx.purpose === 'reauth' && key.user_id !== tx.userId)) throw invalid();
  let result;
  try {
    checkClientData(input.response.clientDataJSON);
    result = await verifyAuthenticationResponse({
      response: input, expectedChallenge: tx.challenge, expectedOrigin: ctx.config.auth!.origins,
      expectedRPID: tx.rpId, requireUserVerification: true,
      credential: { id: key.id, publicKey: new Uint8Array(key.public_key), counter: key.counter },
    });
  } catch {
    throw invalid();
  }
  const info = result.authenticationInfo;
  if (!result.verified || info.credentialDeviceType !== key.device_type) throw invalid();
  return atomic(ctx.db, () => {
    checkCeremony(ctx, tx);
    // Compare the snapshot that was actually verified. Zero-to-zero is valid for synced keys.
    const changed = ctx.db.prepare(`UPDATE user_passkeys SET counter=?,backed_up=?,last_used_at=?
      WHERE id=? AND user_id=? AND rp_id=? AND counter=? AND public_key=? AND created_at=?
      AND EXISTS (SELECT 1 FROM users WHERE id=? AND webauthn_handle=? AND disabled=0 AND pending=0)`)
      .run(info.newCounter, Number(info.credentialBackedUp), Date.now(), key.id, key.user_id, tx.rpId,
        key.counter, key.public_key, key.created_at, key.user_id, key.webauthn_handle);
    if (!changed.changes) throw invalid();
    return tx.purpose === 'reauth' ? reauth(ctx, 'passkey', key.id) : issue(ctx, key.user_id, 'passkey', key.id);
  });
}

async function verify(ctx: Ctx, body: Record<string, unknown>) {
  if (typeof body.transaction !== 'string') throw invalid();
  // Consume before any await, including failed attempts. A failed write must never revive a challenge.
  const tx = takeTx<Ceremony>(ctx.db, 'passkey', body.transaction);
  const rp = checkCeremony(ctx, tx);
  if (tx.purpose !== 'register') {
    try {
      return await authenticate(ctx, tx, body.response as AuthenticationResponseJSON);
    } catch (error) {
      if (error instanceof HttpError) recordAudit(ctx.db, {
        action: `auth.${tx.purpose}`, actor_id: tx.userId, outcome: 'failure', detail: 'passkey',
      });
      throw error;
    }
  }
  const name = body.name === undefined ? 'Passkey' : keyName(body.name);
  const verified = await checkRegistration(ctx, tx.challenge, body.response, rp);
  return atomic(ctx.db, () => {
    checkCeremony(ctx, tx);
    insertPasskey(ctx.db, tx.userId!, verified, name);
    audit(ctx, 'auth.passkey.register');
    return { ok: true };
  });
}

function hasAlternative(ctx: Ctx, userId: string) {
  const { db } = ctx;
  const config = ctx.config.auth!;
  if (enabled(db, 'passkey') && db.prepare('SELECT 1 FROM user_passkeys WHERE user_id=? AND rp_id=?')
    .get(userId, config.rpId)) return true;
  if (enabled(db, 'password') && validPasswordHash(db.prepare('SELECT password_hash FROM users WHERE id=?')
    .get(userId)?.password_hash)) return true;
  if (!enabled(db, 'oidc') || !db.prepare('SELECT 1 FROM user_oidc_identities WHERE user_id=? AND issuer=?')
    .get(userId, config.issuer)) return false;
  requireReady(ctx, 'oidc');
  return true;
}

function manage(ctx: Ctx, action: 'rename' | 'delete', body: Record<string, unknown>) {
  const { db } = ctx;
  const { id } = body;
  if (typeof id !== 'string' || !id) throw new HttpError(400, 'invalid passkey id');
  return atomic(db, () => {
    const userId = requireUser(ctx).id;
    const { rpId } = relyingParty(ctx, 'manage');
    if (action === 'delete') requireRecent(ctx);
    const changed = action === 'rename' ? db.prepare('UPDATE user_passkeys SET name=? WHERE id=? AND user_id=? AND rp_id=?')
      .run(keyName(body.name), id, userId, rpId) :
      db.prepare('DELETE FROM user_passkeys WHERE id=? AND user_id=? AND rp_id=?').run(id, userId, rpId);
    if (!changed.changes) throw new HttpError(404, 'passkey not found');
    if (action === 'delete') {
      if (!hasAlternative(ctx, userId)) throw new HttpError(409, 'cannot remove last login method');
      assertAdminAccess(db, ctx.config);
      // A proof made with this key can belong to a family established by another method.
      db.prepare("DELETE FROM auth_proofs WHERE method='passkey' AND credential_id=?").run(id);
      ctx.sessions.revokeMatching({ userId, method: 'passkey', credentialId: id });
    }
    audit(ctx, `auth.passkey.${action}`);
    return { ok: true };
  });
}

export async function passkeyRoute(ctx: Ctx, action: string) {
  const body = objectBody(ctx);
  if (action === 'options') return json(ctx.res, 200, await start(ctx, body.purpose));
  if (action === 'verify') {
    requireLocalMethod(ctx, 'passkey');
    return json(ctx.res, 200, await verify(ctx, body));
  }
  if (action === 'rename' || action === 'delete') return json(ctx.res, 200, manage(ctx, action, body));
  throw new HttpError(404, 'not found');
}
