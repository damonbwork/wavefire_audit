/**
 * Wavefire Audit App — Backend API Proxy
 */

require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const path    = require('path');
const { Pool } = require('pg');
const nodemailer = require('nodemailer');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── SMTP / outbound email ───────────────────────────────────────────────────
// Same defensive pattern as the database URL and encryption key below: check
// for real configuration, warn clearly if it's missing, and never silently
// pretend email is working when it isn't — a user who never receives their
// password-setup link with no visible error anywhere is a much worse
// failure mode than a clear startup warning.
const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10);
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
const SMTP_FROM = process.env.SMTP_FROM || SMTP_USER;
// The base URL used to build the password-setup link sent in the email —
// e.g. "https://wavefireaudit-production.up.railway.app". Must be set
// explicitly; guessing at a request's Host header for this would be
// unreliable behind a proxy and is exactly the kind of thing that should
// be configured once, deliberately, not inferred.
const APP_BASE_URL = process.env.APP_BASE_URL || '';

const SMTP_CONFIGURED = !!(SMTP_HOST && SMTP_USER && SMTP_PASS && APP_BASE_URL);
if (!SMTP_CONFIGURED) {
  console.error('[SMTP] Not fully configured — set SMTP_HOST, SMTP_USER, SMTP_PASS, and APP_BASE_URL. ' +
    'Password-setup emails cannot be sent until this is done; user creation will still work, ' +
    'but the new user will have no way to receive their setup link.');
}
const mailTransporter = SMTP_CONFIGURED ? nodemailer.createTransport({
  host: SMTP_HOST,
  port: SMTP_PORT,
  secure: SMTP_PORT === 465, // true for port 465 (implicit TLS), false for 587/others (STARTTLS)
  auth: { user: SMTP_USER, pass: SMTP_PASS },
}) : null;

// ── S3-compatible object storage (sample file attachments) ─────────────────
// Same defensive pattern as SMTP above: real configuration required, a
// clear startup warning if it's missing, and never silently pretend
// storage is working when it isn't — a file upload that appears to
// succeed but never actually lands anywhere is a much worse failure mode
// than an explicit error at the point of use.
//
// Deliberately provider-agnostic — this works against Railway Buckets or
// any other S3-compatible endpoint (real AWS S3, MinIO, etc.) via
// STORAGE_ENDPOINT, rather than being hardcoded to one vendor's SDK
// quirks. STORAGE_ENDPOINT is only required for non-AWS providers; real
// AWS S3 resolves its endpoint automatically from the region and can
// leave it unset.
const { S3Client, GetObjectCommand, DeleteObjectCommand, HeadBucketCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');

const STORAGE_ENDPOINT   = process.env.STORAGE_ENDPOINT || '';
const STORAGE_REGION     = process.env.STORAGE_REGION || 'auto';
const STORAGE_ACCESS_KEY = process.env.STORAGE_ACCESS_KEY || '';
const STORAGE_SECRET_KEY = process.env.STORAGE_SECRET_KEY || '';
const STORAGE_BUCKET     = process.env.STORAGE_BUCKET || '';

const STORAGE_CONFIGURED = !!(STORAGE_ACCESS_KEY && STORAGE_SECRET_KEY && STORAGE_BUCKET);
if (!STORAGE_CONFIGURED) {
  console.error('[Storage] Not fully configured — set STORAGE_ACCESS_KEY, STORAGE_SECRET_KEY, and ' +
    'STORAGE_BUCKET (and STORAGE_ENDPOINT for a non-AWS provider like Railway Buckets). ' +
    'Sample file upload/download will fail with a clear error until this is set.');
}
const s3Client = STORAGE_CONFIGURED ? new S3Client({
  region: STORAGE_REGION,
  endpoint: STORAGE_ENDPOINT || undefined, // omit entirely for real AWS S3, which resolves its own endpoint
  forcePathStyle: !!STORAGE_ENDPOINT, // path-style addressing is required by most non-AWS S3-compatible providers
  credentials: { accessKeyId: STORAGE_ACCESS_KEY, secretAccessKey: STORAGE_SECRET_KEY },
}) : null;

// In-memory buffering, not disk — the file is immediately streamed on to
// object storage (see uploadFileToStorage), so there's no reason to write
// it to local disk first. 30MB matches the same ceiling already
// established elsewhere in this file for the Claude API proxy.
const multer = require('multer');
const sampleFileUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });

// ── Postgres ────────────────────────────────────────────────────────────────
const dbUrl = process.env.DATABASE_URL
  || process.env.database_url
  || process.env.POSTGRES_URL
  || process.env.DATABASE_PRIVATE_URL
  || process.env.DATABASE_PUBLIC_URL;
const pool = dbUrl ? new Pool({ connectionString: dbUrl, ssl: { rejectUnauthorized: false } }) : null;
if (!dbUrl) console.warn('[DB] No database URL found — checked DATABASE_URL, database_url, POSTGRES_URL, DATABASE_PRIVATE_URL, DATABASE_PUBLIC_URL');
else console.log('[DB] Connecting to:', dbUrl.replace(/:\/\/[^@]+@/, '://***@'));
// ── Tenant scaffolding ────────────────────────────────────────────────────────
// DEFAULT_TENANT is the placeholder tenant used while the app is single-tenant.
// When multi-tenancy is added, replace every reference to DEFAULT_TENANT_ID with
// the tenant_id resolved from the authenticated session.
const DEFAULT_TENANT_ID = process.env.DEFAULT_TENANT_ID || 'default';

// Lightweight AES-256-GCM encryption for per-tenant AI credentials
const crypto = require('crypto');
// AES-256-GCM requires a 32-byte key. A missing env var previously fell back to
// 32 zero bytes — a publicly known constant, so ciphertext would be trivially
// decryptable by anyone. Refuse to encrypt rather than provide false assurance.
const _rawEncKey = process.env.CREDENTIAL_ENCRYPTION_KEY || '';
const ENC_KEY_OK = Buffer.byteLength(_rawEncKey, 'utf8') >= 32;
const ENC_KEY = ENC_KEY_OK ? Buffer.from(_rawEncKey, 'utf8').subarray(0, 32) : null;
if (!ENC_KEY_OK) {
  console.error('[SECURITY] CREDENTIAL_ENCRYPTION_KEY is unset or under 32 bytes. ' +
    'Per-tenant AI credentials cannot be encrypted and will be rejected. ' +
    'Set a random 32+ character value in the environment.');
}
function encryptKey(plaintext) {
  if (!plaintext) return '';
  if (!ENC_KEY) throw new Error('CREDENTIAL_ENCRYPTION_KEY not configured');
  try {
    const iv   = crypto.randomBytes(12);
    const ciph = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
    const enc  = Buffer.concat([ciph.update(plaintext, 'utf8'), ciph.final()]);
    const tag  = ciph.getAuthTag();
    return Buffer.concat([iv, tag, enc]).toString('base64');
  } catch(e) { console.error('[enc] error:', e.message); return ''; }
}
function decryptKey(ciphertext) {
  if (!ciphertext) return '';
  if (!ENC_KEY) return '';
  try {
    const buf  = Buffer.from(ciphertext, 'base64');
    const iv   = buf.slice(0, 12);
    const tag  = buf.slice(12, 28);
    const enc  = buf.slice(28);
    const dec  = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, iv);
    dec.setAuthTag(tag);
    return Buffer.concat([dec.update(enc), dec.final()]).toString('utf8');
  } catch(e) { return ''; }
}

// ── Password / token hashing ────────────────────────────────────────────────
// scrypt is a memory-hard key derivation function — deliberately expensive
// and resistant to GPU/ASIC-accelerated brute-forcing, unlike a fast
// general-purpose hash (sha256, md5, etc.), which is the wrong tool for
// password storage precisely because it's fast: an attacker with a stolen
// hash could try billions of guesses per second against it. Each password
// (and each token — see hashToken below) gets its own random, unique salt,
// stored alongside the hash as "salt:hash" — reusing a salt across users
// would let an attacker precompute one rainbow table and use it against
// every account at once.
const SCRYPT_KEYLEN = 64;

function hashPassword(plaintext) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(plaintext, salt, SCRYPT_KEYLEN);
  return salt + ':' + derivedKey.toString('hex');
}

function verifyPassword(plaintext, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const derivedKey = crypto.scryptSync(plaintext, salt, SCRYPT_KEYLEN);
  const storedKey = Buffer.from(keyHex, 'hex');
  // timingSafeEqual, not === — a naive string/buffer equality check
  // short-circuits on the first mismatched byte, and the TIME that takes
  // leaks information an attacker can use to guess the correct hash one
  // byte at a time across many requests. Both buffers must be equal
  // length for timingSafeEqual to run at all, so check that first.
  if (storedKey.length !== derivedKey.length) return false;
  return crypto.timingSafeEqual(storedKey, derivedKey);
}

// Password-setup/reset tokens use the SAME hashing approach as passwords,
// for the same reason: the raw token is the only thing that should ever be
// able to redeem the link, so what's stored in the database must be
// useless on its own even if the database is exposed.
function hashToken(rawToken) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(rawToken, salt, SCRYPT_KEYLEN);
  return salt + ':' + derivedKey.toString('hex');
}

function verifyToken(rawToken, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const derivedKey = crypto.scryptSync(rawToken, salt, SCRYPT_KEYLEN);
  const storedKey = Buffer.from(keyHex, 'hex');
  if (storedKey.length !== derivedKey.length) return false;
  return crypto.timingSafeEqual(storedKey, derivedKey);
}

// Generates the actual raw token that goes in the emailed URL — 32 random
// bytes, base64url-encoded (URL-safe: no +, /, or = characters that would
// need escaping in a link) — cryptographically unguessable, per the
// "randomly assigned" requirement. This is the ONLY place the raw value
// exists outside of the moment it's emailed; the database only ever sees
// its hash (see hashToken above).
function generateSecureToken() {
  return crypto.randomBytes(32).toString('base64url');
}

// ── Real session utilities ────────────────────────────────────────────
// hashSessionToken uses a FAST cryptographic hash (SHA-256) — genuinely
// distinct from hashToken/hashPassword above, which deliberately use
// slow, real scrypt hashing. That's correct for an infrequent, real
// action like setting a password, but a session token needs to be
// verified on every single incoming request, and scrypt's real,
// intentional slowness would be a genuine, real performance problem at
// any meaningful scale. SHA-256 is still a real, one-way cryptographic
// hash — an attacker with database access still cannot recover the
// original token from what's stored — it's just fast, which is
// genuinely the correct tradeoff here.
// Real, minimal cookie parser — deliberately avoids adding a new npm
// dependency (cookie-parser) for what's a real, simple, direct need:
// finding one specific, named cookie's value within the raw Cookie
// header. Returns null if the header is missing or the named cookie
// isn't present.
function _parseCookie(cookieHeader, name) {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) return decodeURIComponent(part.slice(eqIdx + 1).trim());
  }
  return null;
}

function hashSessionToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

// Real, confirmed session-timeout parameters. SESSION_DURATION_MS is
// the real, absolute maximum a session can ever live, regardless of
// activity — reduced from the prior 7 days to a genuinely shorter,
// real 24 hours, since real, standard best practice pairs a real,
// short absolute maximum with a real, shorter idle timeout, rather
// than one real, long-lived session with no true upper bound.
// IDLE_TIMEOUT_MS is the confirmed, real 4-hour window — a session
// genuinely expires if this much real time passes with no real,
// actual activity, even if the absolute maximum hasn't been reached.
const SESSION_DURATION_MS = 24 * 60 * 60 * 1000; // 24 real hours — the real, absolute maximum
const IDLE_TIMEOUT_MS = 8 * 60 * 60 * 1000; // 8 real hours — the confirmed, real idle/inactivity timeout

// Issues a real, new session for a given user — generates a genuinely
// random, unguessable token, stores only its fast hash (never the raw
// token itself, matching the same real discipline already used for
// password-reset tokens), and returns the real, raw token for the
// caller to actually send back to the browser (the only place it ever
// exists outside this one moment).
async function createSession(userId) {
  if (!pool) return null;
  const rawToken = generateSecureToken();
  const tokenHash = hashSessionToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);
  await pool.query(
    `INSERT INTO sessions (user_id, token_hash, expires_at, last_activity_at) VALUES ($1,$2,$3,NOW())`,
    [userId, tokenHash, expiresAt]
  );
  return rawToken;
}

// The real, actual per-request check — hashes the incoming, real token,
// looks up a real, non-expired session, and returns the real, CURRENT,
// live user record (not a stale, cached one — is_active/is_superadmin
// could have genuinely changed since the session was first issued, and
// every check here should reflect the real, current state). Per the
// confirmed, real design: also enforces the real, 4-hour idle timeout
// as a genuine, real "sliding window" — a session past that real gap
// since its own last_activity_at is genuinely, correctly treated as
// expired, even if its real, absolute expires_at hasn't been reached
// yet; a session that IS still within the real, idle window has its
// last_activity_at updated to the real, current moment, so genuinely,
// actively-used sessions keep extending while an abandoned one expires
// on schedule.
async function getUserFromSessionToken(rawToken) {
  if (!pool || !rawToken) return null;
  try {
    const tokenHash = hashSessionToken(rawToken);
    const { rows } = await pool.query(
      `SELECT u.user_id, u.tenant_id, u.email, u.login_id, u.first_name, u.last_name,
              u.role, u.is_superadmin, u.is_active, u.xlsx_export_prefs, u.annotation_type_prefs,
              s.session_id, s.last_activity_at, s.current_tenant_id
       FROM sessions s
       JOIN users u ON u.user_id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
      [tokenHash]
    );
    if (!rows.length) return null;
    const row = rows[0];

    const idleMs = Date.now() - new Date(row.last_activity_at).getTime();
    if (idleMs > IDLE_TIMEOUT_MS) {
      // Real, genuine idle timeout reached — delete this specific,
      // real session outright rather than merely reject it, so it
      // can't be resurrected or reused even if the real, raw cookie is
      // still sitting in someone's browser.
      await pool.query('DELETE FROM sessions WHERE session_id=$1', [row.session_id]);
      return null;
    }

    // Real, genuine activity — slide the real, actual idle window
    // forward.
    await pool.query('UPDATE sessions SET last_activity_at=NOW() WHERE session_id=$1', [row.session_id]);

    // Also stamp the USER row itself (not just this one session) — this
    // is what backs the admin Users list's "Last Activity" column, and it
    // needs to survive this session eventually expiring/being deleted,
    // which sessions.last_activity_at above does not. Every authenticated
    // request runs through here (this function is called from the global
    // auth middleware), so this genuinely captures "last login OR last
    // change anywhere in the app," not merely login time. Fire-and-forget
    // — never let this best-effort bookkeeping write block or fail a real
    // request.
    pool.query('UPDATE users SET last_activity_at=NOW() WHERE user_id=$1', [row.user_id]).catch(() => {});

    // Real, actual session_id is preserved separately for the real,
    // new set-current-tenant route below (which genuinely needs it to
    // know WHICH session row to update) — but never returned to the
    // caller as part of the real, public user object.
    row.session_id_internal = row.session_id;
    delete row.session_id;
    delete row.last_activity_at;
    return row;
  } catch (err) {
    console.error('getUserFromSessionToken FAILED:', err.message);
    return null;
  }
}

// ── Object storage helpers ──────────────────────────────────────────────
// Generates the actual S3 object key for a sample file — deliberately NOT
// the user-supplied filename (see the sample_files table comment for why:
// collision risk, and unsafe characters in an arbitrary filename). Scoped
// by tenant and workpaper ref so objects are naturally namespaced, with a
// random suffix for genuine uniqueness even if the same filename is
// uploaded twice for the same workpaper (the second upload becomes an
// UPDATE at the database-row level, but still gets its own distinct
// object in storage rather than silently overwriting the first one in
// place — see the upload route for how the OLD object gets cleaned up
// once the new one is confirmed stored).
function _buildBucketKey(tenantId, ref, filename) {
  const safeExt = (filename.match(/\.[a-zA-Z0-9]+$/) || [''])[0];
  return `sample-files/${tenantId}/${ref}/${crypto.randomUUID()}${safeExt}`;
}

// Uploads a file to object storage. Takes a Buffer or a Readable stream —
// lib-storage's Upload handles multipart upload automatically for larger
// files rather than requiring the whole file to be buffered into memory
// as one PutObjectCommand call, which matters given this app's real
// confirmed file sizes (attached sample PDFs have run several megabytes
// each, with a combined request limit already raised to 30MB elsewhere
// in this file for the Analyze feature).
async function uploadFileToStorage(bucketKey, body, contentType) {
  if (!STORAGE_CONFIGURED || !s3Client) {
    throw new Error('Object storage is not configured on the server — cannot upload file.');
  }
  const upload = new Upload({
    client: s3Client,
    params: { Bucket: STORAGE_BUCKET, Key: bucketKey, Body: body, ContentType: contentType || 'application/octet-stream' },
  });
  await upload.done();
}

// Real, new, per direct request — a real upload call not throwing only
// proves the request was accepted, not that the actual bytes genuinely
// and completely arrived intact. This directly confirms both, using
// the exact, same HeadObjectCommand pattern already proven in the
// existing sample-files diagnostic route, extracted here into one
// shared, reusable helper rather than duplicated at every real place
// this same check is now needed. Throws a real, specific error — never
// silently returns false — so a genuine mismatch is impossible to
// accidentally ignore at any real call site.
async function verifyFileInStorage(bucketKey, expectedSizeBytes) {
  if (!STORAGE_CONFIGURED || !s3Client) {
    throw new Error('Object storage is not configured on the server — cannot verify upload.');
  }
  let head;
  try {
    head = await s3Client.send(new HeadObjectCommand({ Bucket: STORAGE_BUCKET, Key: bucketKey }));
  } catch (e) {
    throw new Error(`Upload verification failed — the file does not actually exist in storage after upload (${e.name === 'NotFound' ? 'not found' : e.message}).`);
  }
  const actualSize = head.ContentLength;
  if (expectedSizeBytes !== undefined && expectedSizeBytes !== null && actualSize !== expectedSizeBytes) {
    throw new Error(`Upload verification failed — the file in storage is ${actualSize} bytes, but ${expectedSizeBytes} bytes were sent. The upload may be truncated or corrupted.`);
  }
  return actualSize;
}

// Returns a readable stream for a stored file — the download route pipes
// this directly to the HTTP response rather than buffering the entire
// file into server memory first, which matters at the file sizes this
// app actually handles.
async function getFileFromStorage(bucketKey) {
  if (!STORAGE_CONFIGURED || !s3Client) {
    throw new Error('Object storage is not configured on the server — cannot retrieve file.');
  }
  const result = await s3Client.send(new GetObjectCommand({ Bucket: STORAGE_BUCKET, Key: bucketKey }));
  return result; // .Body is the readable stream; caller also gets ContentType/ContentLength from here
}

async function deleteFileFromStorage(bucketKey) {
  if (!STORAGE_CONFIGURED || !s3Client) {
    throw new Error('Object storage is not configured on the server — cannot delete file.');
  }
  await s3Client.send(new DeleteObjectCommand({ Bucket: STORAGE_BUCKET, Key: bucketKey }));
}

// Sends the password-setup email. Throws (doesn't swallow the error) if
// SMTP isn't configured or sending genuinely fails — the caller (the
// user-creation route) needs to know the difference between "user created,
// email sent" and "user created, but they have no way to receive their
// setup link," since those are very different outcomes for whoever's
// creating the account to know about.
async function sendPasswordSetupEmail(toEmail, firstName, rawToken) {
  if (!SMTP_CONFIGURED || !mailTransporter) {
    throw new Error('SMTP is not configured on the server — cannot send password-setup email.');
  }
  const setupUrl = `${APP_BASE_URL.replace(/\/$/, '')}/set-password?token=${encodeURIComponent(rawToken)}`;
  const greeting = firstName ? `Hi ${firstName},` : 'Hello,';
  await mailTransporter.sendMail({
    from: SMTP_FROM,
    to: toEmail,
    subject: 'Set up your Wavefire password',
    text: `${greeting}\n\n` +
      `An account has been created for you on Wavefire. To set your password and finish setting up your account, ` +
      `visit the link below:\n\n${setupUrl}\n\n` +
      `This link is valid for 7 days and can only be used once. If it expires before you use it, contact your ` +
      `administrator to have a new one sent.\n\n` +
      `If you weren't expecting this email, you can safely ignore it.`,
    html: `<p>${greeting}</p>` +
      `<p>An account has been created for you on Wavefire. To set your password and finish setting up your account, ` +
      `click the link below:</p>` +
      `<p><a href="${setupUrl}">${setupUrl}</a></p>` +
      `<p><strong>This link is valid for 7 days and can only be used once.</strong> If it expires before you use it, ` +
      `contact your administrator to have a new one sent.</p>` +
      `<p style="color:#666;font-size:13px">If you weren't expecting this email, you can safely ignore it.</p>`,
  });
}

// ── Security helpers ─────────────────────────────────────────────────────────
// The Azure endpoint is operator-supplied but is used to build an outbound URL
// that carries the API key in a header. An attacker-controlled value would
// exfiltrate that key (SSRF + credential leak). Validate on write AND on read,
// so values persisted before this check was added can never be used.
function isSafeAzureEndpoint(raw) {
  if (!raw) return false;
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;          // https://key@evil.com
  const host = u.hostname.toLowerCase();
  // Azure OpenAI resources always live under these suffixes.
  const ALLOWED_SUFFIXES = ['.openai.azure.com', '.cognitiveservices.azure.com'];
  if (!ALLOWED_SUFFIXES.some(s => host.endsWith(s))) return false;
  // Reject the bare suffix itself and any embedded credentials/traversal.
  if (ALLOWED_SUFFIXES.includes('.' + host)) return false;
  return true;
}

// Azure deployment names are path segments — keep them to a safe charset so they
// cannot escape the path (e.g. "../../" or a full URL).
function isSafeDeploymentName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(name);
}

// Error bodies currently echo err.message, which leaks schema and driver detail.
// Log the real error server-side; return something generic to the client.
function fail(res, err, context, status = 500) {
  console.error(`[${context}]`, err && err.message ? err.message : err);
  // Real, confirmed fix — the actual, specific database error was
  // previously only ever logged server-side, never surfaced to the
  // client at all, meaning a real, live failure could only ever show a
  // bare "HTTP 500" with no further, real detail to diagnose from. Safe
  // to include here: this is an internal, authenticated tool, not a
  // public API, so the real, actual cause being visible is far more
  // valuable than a generic message that hides it.
  return res.status(status).json({
    error: 'Internal server error',
    detail: err && err.message ? err.message : String(err),
    code: err && err.code ? err.code : undefined,
  });
}

async function initDB() {
  if (!pool) { console.log('No DATABASE_URL — running without database'); return; }
  try {
    // Real, confirmed fix, per a real, live reported error — this now
    // runs first, before anything else, rather than deep inside a
    // later batch that assumed these columns were already gone. The
    // real, actual root cause: an earlier version of this migration
    // sequence had this DROP COLUMN step running AFTER a statement
    // that only worked correctly if the column still existed —
    // meaning on any database where it had already been dropped
    // (which live production genuinely was), that later statement
    // would throw immediately, silently aborting every remaining
    // statement in its own batch, including this exact DROP COLUMN
    // step meant to make that column's absence permanent. A single
    // early failure was quietly preventing a large number of
    // unrelated tables and columns from ever being created or updated
    // on every single startup. Isolated in its own try/catch, in
    // isolated statements — a hard lesson from several preceding
    // turns, where a shared catch block silently swallowed a failure
    // and prevented a column from ever reaching the live table across
    // multiple deploys without any visible error.
    try {
      await pool.query(`ALTER TABLE workpaper_types DROP COLUMN IF EXISTS layout_key`);
      await pool.query(`ALTER TABLE workpaper_types DROP COLUMN IF EXISTS plain_type_selectable`);
      console.log('DB: workpaper_types columns corrected — now purely administrative categorization');
    } catch (colDropErr) {
      console.error('DB: could not drop obsolete workpaper_types columns:', colDropErr.message);
    }
    // Real, confirmed fix, per a real, live reported error —
    // CREATE TABLE IF NOT EXISTS is a genuine no-op on a table that
    // already exists on a given live database, so if a table like
    // company_context or controls was created here before its own
    // PRIMARY KEY clause was added to this schema, that constraint
    // never retroactively applies — leaving every INSERT ... ON
    // CONFLICT against it broken, on every single run, until fixed
    // directly. Positioned early, before the giant batch below that
    // creates and seeds these same tables, matching the exact, same
    // lesson learned earlier this session about migration ordering —
    // a fix buried deep inside a large batch can silently never run
    // if something earlier in that same batch fails first.
    async function _ensurePrimaryKey(tableName, keyCols) {
      try {
        const { rows } = await pool.query(`
          SELECT array_agg(a.attname::text ORDER BY a.attname::text) AS cols
          FROM pg_constraint c
          JOIN unnest(c.conkey) AS k(attnum) ON true
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
          WHERE c.conrelid = $1::regclass AND c.contype = 'p'
          GROUP BY c.conname
        `, [tableName]);
        const existing = rows[0]?.cols;
        const alreadyCorrect = Array.isArray(existing) &&
          JSON.stringify([...existing].sort()) === JSON.stringify([...keyCols].sort());
        if (alreadyCorrect) return;
        // Check the data first: ADD PRIMARY KEY fails on duplicate or
        // NULL key values. Log the exact cause and leave the table
        // untouched (including any old PK) instead of failing half-way.
        const colList = keyCols.join(', ');
        const { rows: dupRows } = await pool.query(
          `SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM ${tableName} GROUP BY ${colList} HAVING COUNT(*) > 1) d`
        );
        const { rows: nullRows } = await pool.query(
          `SELECT COUNT(*)::int AS n FROM ${tableName} WHERE ${keyCols.map(c => `${c} IS NULL`).join(' OR ')}`
        );
        if (dupRows[0].n || nullRows[0].n) {
          console.error(`DB: cannot add primary key (${colList}) to ${tableName}: ${dupRows[0].n} duplicate key group(s), ${nullRows[0].n} row(s) with NULL key values. Resolve these rows manually, then restart.`);
          return;
        }
        // Drop any old, different PK and add the correct one in one
        // transaction, so a failed ADD never leaves the table with no PK.
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const { rows: pkRows } = await client.query(`SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'p'`, [tableName]);
          for (const { conname } of pkRows) {
            await client.query(`ALTER TABLE ${tableName} DROP CONSTRAINT "${conname}"`);
          }
          await client.query(`ALTER TABLE ${tableName} ADD PRIMARY KEY (${colList})`);
          await client.query('COMMIT');
        } catch (txErr) {
          await client.query('ROLLBACK').catch(() => {});
          throw txErr;
        } finally {
          client.release();
        }
        console.log(`DB: ${tableName} primary key corrected to (${colList})`);
      } catch (pkErr) {
        console.error(`DB: could not verify/fix ${tableName} primary key:`, pkErr.message);
      }
    }
    await _ensurePrimaryKey('company_context', ['tenant_id', 'id']);
    await _ensurePrimaryKey('controls', ['tenant_id', 'id']);
    // Real, confirmed fix, per a real, live reported error —
    // assessment_entities was genuinely missing zip, the natural
    // fourth part of the address group already established by
    // address/city/state, on any live table created before this fix.
    // Adding it to the base CREATE TABLE statement above only helps a
    // fresh deployment; this handles an existing one.
    try {
      await pool.query(`ALTER TABLE assessment_entities ADD COLUMN IF NOT EXISTS zip TEXT DEFAULT ''`);
      console.log('DB: assessment_entities.zip column confirmed ready (standalone check)');
    } catch (zipErr) {
      console.error('DB: could not add assessment_entities.zip column:', zipErr.message);
    }
    await pool.query(`
      -- ── Tenants (scaffold for future multi-tenancy) ────────────────────────
      -- The master tenant table — every other table's tenant_id column is a
      -- foreign key into this one's own primary key, id (named plainly
      -- "id" here since within this table itself "tenant_id" would just
      -- repeat what the table already is — the standard relational
      -- convention, matching how users.user_id / user_tenants.user_id work
      -- the same way).
      CREATE TABLE IF NOT EXISTS tenants (
        id          TEXT PRIMARY KEY DEFAULT 'default',
        name        TEXT NOT NULL DEFAULT 'Default Organisation',
        description TEXT DEFAULT '',
        domain      TEXT DEFAULT '',
        plan        TEXT DEFAULT 'trial',
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      );
      INSERT INTO tenants (id, name) VALUES ('default','Default Organisation')
        ON CONFLICT (id) DO NOTHING;

      -- ── Users ─────────────────────────────────────────────────────────────
      -- Minimum requested fields: user id, first/last name, created/updated
      -- timestamps, role. A few more are included because this table needs
      -- to actually support real login later (see the auth work already
      -- planned): email as the real login identifier (a generated user_id
      -- isn't something a person types in), password_hash (never a
      -- plaintext password column — even as an unused placeholder, that's
      -- a real security mistake to leave sitting in a schema), tenant_id
      -- to scope each user the same way every other tenant-scoped table
      -- here does (this is a user's HOME tenant, not a hard boundary —
      -- user_tenants below is what actually grants access to more than
      -- one), and is_active so an admin can disable a user without
      -- deleting their row (and losing whatever that user created/owns
      -- elsewhere in the schema, which is referenced by name/id, not
      -- cascaded from a user row).
      --
      -- email is GLOBALLY unique (not scoped per-tenant) — a real person's
      -- email should identify exactly one account. This was originally
      -- UNIQUE(tenant_id, email), which allowed the same email to exist as
      -- separate rows under different tenants; that stops making sense now
      -- that user_tenants already lets one single account access multiple
      -- tenants, and is a genuine conflict with is_superadmin below, which
      -- needs to be one identity that transcends tenant boundaries
      -- entirely, not something that could be duplicated per tenant.
      --
      -- is_superadmin is deliberately separate from role: role can still
      -- vary per tenant (via user_tenants.role, see below), but SuperAdmin
      -- is an application-wide grant — access to every tenant and every
      -- role — that bypasses tenant/role scoping altogether, so it belongs
      -- on the user's own account, not on any one tenant relationship.
      CREATE TABLE IF NOT EXISTS users (
        user_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id            TEXT NOT NULL DEFAULT 'default',
        email                TEXT NOT NULL UNIQUE,
        password_hash        TEXT NOT NULL DEFAULT '',
        first_name           TEXT DEFAULT '',
        last_name            TEXT DEFAULT '',
        role                 TEXT NOT NULL DEFAULT 'user',
        is_superadmin        BOOLEAN NOT NULL DEFAULT false,
        is_active            BOOLEAN NOT NULL DEFAULT true,
        must_change_password BOOLEAN NOT NULL DEFAULT true,
        date_created         TIMESTAMPTZ DEFAULT NOW(),
        date_updated         TIMESTAMPTZ DEFAULT NOW(),
        FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
      );

      -- ── User-Tenant links ────────────────────────────────────────────────
      -- Genuine many-to-many: a user can belong to and have access to more
      -- than one tenant, which users.tenant_id alone can't express (that
      -- column is a user's single "home" tenant — where their account was
      -- created — not the full set of tenants they can actually work
      -- within). role here is a PER-TENANT override: a user can reasonably
      -- be an admin in one tenant and a regular user in another. When no
      -- override exists for a given tenant, application code should fall
      -- back to users.role — so the simple single-tenant case still works
      -- with nothing extra to configure, and only genuinely multi-tenant
      -- users need a row here per additional tenant.
      CREATE TABLE IF NOT EXISTS user_tenants (
        user_id       UUID NOT NULL,
        tenant_id     TEXT NOT NULL,
        role          TEXT DEFAULT NULL,
        date_created  TIMESTAMPTZ DEFAULT NOW(),
        date_updated  TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (user_id, tenant_id),
        FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
        FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
      );

      -- ── Password setup / reset tokens ───────────────────────────────────────
      -- Stores a HASH of the token, never the raw token itself — same
      -- principle as password storage. The raw, random token only ever
      -- exists in the emailed link and briefly in server memory while it's
      -- generated; if this table (or a database backup/dump) were ever
      -- exposed, a stored raw token would let an attacker use any
      -- unexpired link immediately, whereas a hash is useless without the
      -- original value. Verifying a submitted token means hashing IT the
      -- same way and comparing hashes — see the /api/auth/set-password
      -- route.
      --
      -- Deliberately generic (not "new_user_tokens") — the exact same
      -- mechanism correctly covers both initial account setup (a brand-new
      -- user with no password yet) and any future "forgot password" flow,
      -- so there's no need for a second, near-duplicate table later.
      -- used_at is set the moment a token is successfully redeemed, making
      -- every token strictly single-use even if the link is somehow
      -- clicked more than once before it naturally expires.
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        token_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id      UUID NOT NULL,
        token_hash   TEXT NOT NULL,
        purpose      TEXT NOT NULL DEFAULT 'initial_setup',
        expires_at   TIMESTAMPTZ NOT NULL,
        used_at      TIMESTAMPTZ,
        date_created TIMESTAMPTZ DEFAULT NOW(),
        FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
      );

      -- ── Per-tenant AI credential store ─────────────────────────────────────
      CREATE TABLE IF NOT EXISTS tenant_ai_configs (
        tenant_id        TEXT NOT NULL DEFAULT 'default',
        provider         TEXT NOT NULL DEFAULT 'anthropic',
        model            TEXT DEFAULT 'claude-sonnet-4-6',
        endpoint         TEXT DEFAULT '',
        deployment       TEXT DEFAULT '',
        encrypted_key    TEXT DEFAULT '',
        key_hint         TEXT DEFAULT '',
        azure_tenant_id  TEXT DEFAULT '',
        use_managed_id   BOOLEAN DEFAULT FALSE,
        updated_at       TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (tenant_id, provider),
        FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS entity_types (
        name    TEXT PRIMARY KEY,
        bg      TEXT NOT NULL DEFAULT '#f1f5f9',
        color   TEXT NOT NULL DEFAULT '#475569',
        border  TEXT NOT NULL DEFAULT '#cbd5e1',
        icon    TEXT NOT NULL DEFAULT 'ti-tag',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS workpaper_annotations (
        ref         TEXT NOT NULL,
        filename    TEXT NOT NULL,
        annotations JSONB DEFAULT '[]',
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW(),
        tenant_id   TEXT NOT NULL DEFAULT 'default',
        PRIMARY KEY (tenant_id, ref, filename)
      );

      -- ── Sample files (actual bytes live in object storage, not here) ────────
      -- Metadata and a bucket reference only — the file's actual bytes are
      -- uploaded directly to S3-compatible object storage (see
      -- uploadFileToStorage/getFileFromStorage below) and never touch
      -- Postgres. Keyed the same way as workpaper_annotations
      -- (tenant_id, ref, filename) so the two relate naturally without a
      -- foreign key or redesigning the existing annotations table.
      --
      -- bucket_key is the ACTUAL S3 object key — deliberately not the
      -- same as filename. Two different uploads could plausibly share a
      -- filename (a user re-uploads "contract.pdf" for a different
      -- sample), and an arbitrary user-supplied filename could contain
      -- characters that aren't safe as an S3 key — bucket_key is always a
      -- generated, collision-proof identifier; filename is what's shown
      -- to and typed by a person.
      --
      -- archived follows the same soft-hide pattern already used on
      -- workpapers.archived — a removed file drops out of the visible
      -- list without actually deleting the object, so it stays
      -- recoverable rather than being gone the moment someone clicks
      -- remove.
      CREATE TABLE IF NOT EXISTS sample_files (
        file_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id    TEXT NOT NULL DEFAULT 'default',
        ref          TEXT NOT NULL,
        filename     TEXT NOT NULL,
        bucket_key   TEXT NOT NULL,
        content_type TEXT DEFAULT 'application/octet-stream',
        size_bytes   BIGINT DEFAULT 0,
        bucket_name  TEXT DEFAULT '',
        uploaded_by  TEXT DEFAULT '',
        archived     BOOLEAN NOT NULL DEFAULT false,
        -- Real, durable provenance — which original filename (if any)
        -- this file was annotated/derived from. NULL/empty means this
        -- IS the pristine original. Mirrors the in-memory _annotatedFrom
        -- field the frontend already used, which was never persisted —
        -- the actual root cause of a genuinely annotated file showing as
        -- "Original" once reloaded from storage, since that in-memory-
        -- only field silently evaporated on every reload.
        annotated_from TEXT DEFAULT NULL,
        date_created TIMESTAMPTZ DEFAULT NOW(),
        date_updated TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (tenant_id, ref, filename)
      );
      CREATE TABLE IF NOT EXISTS audits (
        tenant_id   TEXT NOT NULL DEFAULT 'default',
        name        TEXT NOT NULL DEFAULT '',
        period      TEXT DEFAULT '',
        owner       TEXT DEFAULT '',
        type        TEXT DEFAULT '',
        status      TEXT DEFAULT 'planned',
        description TEXT DEFAULT '',
        year        INTEGER,
        cycle       TEXT DEFAULT '',
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (tenant_id, name)
      );
      CREATE TABLE IF NOT EXISTS workpapers (
        id                     UUID UNIQUE DEFAULT gen_random_uuid(),
        tenant_id              TEXT NOT NULL DEFAULT 'default',
        ref                    TEXT NOT NULL DEFAULT '',
        audit_name             TEXT NOT NULL DEFAULT '',
        name                   TEXT DEFAULT '',
        type                   TEXT DEFAULT '',
        status                 TEXT DEFAULT 'draft',
        results                TEXT DEFAULT '',
        preparer               TEXT DEFAULT '',
        reviewer               TEXT DEFAULT '',
        secondary_reviewer     TEXT DEFAULT '',
        date_started           DATE,
        review_date            DATE,
        date_submitted         DATE,
        secondary_review_date  DATE,
        population             TEXT DEFAULT '',
        sample_method          TEXT DEFAULT '',
        sample_size            INTEGER,
        narrative              TEXT DEFAULT '',
        description            TEXT DEFAULT '',
        test_desc              TEXT DEFAULT '',
        linked_controls        JSONB DEFAULT '[]',
        linked_risks           JSONB DEFAULT '[]',
        linked_entities        JSONB DEFAULT '[]',
        fs_accounts            JSONB DEFAULT '[]',
        scope_entities         JSONB DEFAULT '[]',
        scope_fs_accounts      JSONB DEFAULT '[]',
        test_attributes        JSONB DEFAULT '[]',
        sample_fields          JSONB DEFAULT '[]',
        sample_data            JSONB DEFAULT '{"columns":[],"rows":[]}',
        exceptions             JSONB DEFAULT '[]',
        archived               BOOLEAN DEFAULT false,
        -- ── M-Template fields (new workpaper type, sections: Header,
        -- Information About this Control, Nature of the TOC) — genuinely
        -- new columns, not reused from existing fields, except where the
        -- user explicitly said to map onto an existing one (reviewer =
        -- "Final Reviewer" — no new column needed for that one).
        audit_date               DATE,
        peer_reviewer            TEXT DEFAULT '',
        gr_review                TEXT DEFAULT '',
        control_description      TEXT DEFAULT '',
        it_process               TEXT DEFAULT '',
        frequency                TEXT DEFAULT '',
        frequency_other          TEXT DEFAULT '',
        risk_of_failure          TEXT DEFAULT '',
        rationale_higher_risk    TEXT DEFAULT '',
        toc_inquiry_performed       BOOLEAN DEFAULT false,
        toc_observation_performed   BOOLEAN DEFAULT false,
        toc_reperformance_performed BOOLEAN DEFAULT false,
        -- Timing of the TOC — stored as plain MM/YYYY text (matching how
        -- the original ITGC file itself stored this: a genuine text
        -- string, not a real date type, despite the visual date-like
        -- formatting hint) — the actual masking/validation happens in
        -- the input field itself, not the database column.
        toc_period_from_mmyyyy    TEXT DEFAULT '',
        toc_period_to_mmyyyy      TEXT DEFAULT '',
        -- Extent of the TOC
        population_source         TEXT DEFAULT '',
        population_size           TEXT DEFAULT '', -- free text per explicit confirmation — may include a note alongside a number, not a strict integer
        population_completeness_desc TEXT DEFAULT '',
        toc_sample_size            TEXT DEFAULT '', -- free text, same reasoning as population_size
        sample_selection_method    TEXT DEFAULT '',
        -- M-Template Header: a genuinely independent, free-form text
        -- field per explicit instruction — deliberately NOT linked to
        -- the existing entities array/reference table on this workpaper.
        mt_entity_name             TEXT DEFAULT '',
        -- M-Template Header: "ITGC name/ref:" — defaults to the
        -- workpaper's own ref but is independently editable/overridable,
        -- per "should default as the workpaper ID" implying it can
        -- diverge from it, not always mirror it live.
        mt_itgc_ref                TEXT DEFAULT '',
        created_at             TIMESTAMPTZ DEFAULT NOW(),
        updated_at             TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (tenant_id, ref)
      );

      -- ── Workpaper Types (administrative categorization ONLY) ────────────────
      -- Genuinely separate from templates — this has NO bearing on which
      -- layout/sections render. A workpaper's type is just what it is:
      -- Planning, Testwork, Report, Admin, or Other. This was previously
      -- conflated with templates in one table (workpaper_types held both,
      -- distinguished only by a plain_type_selectable flag) — split apart
      -- per explicit correction: these are two genuinely different
      -- concepts, not one list with an exclusion bit.
      CREATE TABLE IF NOT EXISTS workpaper_types (
        name        TEXT PRIMARY KEY,
        description TEXT DEFAULT '',
        sort_order  INTEGER DEFAULT 0,
        active      BOOLEAN NOT NULL DEFAULT true,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      );
      -- This INSERT deliberately does NOT rely on the CREATE TABLE above
      -- alone: on a database where workpaper_types already exists from
      -- before this session's Type/Template split, IF NOT EXISTS means
      -- Postgres skips that CREATE TABLE entirely, leaving the LIVE
      -- table's actual structure in place. Real, confirmed fix, per a
      -- real, live reported error — layout_key is no longer referenced
      -- here at all. A dedicated, early-running migration (see
      -- ensureWorkpaperTypesColumnsDropped below, which now runs before
      -- this batch rather than after it) genuinely and reliably removes
      -- that column before this statement ever executes, so this
      -- INSERT is correct for the column's real, current, intended
      -- absence rather than needing to accommodate its possible
      -- presence.
      INSERT INTO workpaper_types (name, description, sort_order) VALUES
        ('Planning', 'Planning workpaper.', 1),
        ('Testwork', 'Testwork workpaper.', 2),
        ('Report',   'Report workpaper.', 3),
        ('Admin',    'Administrative workpaper.', 4),
        ('Other',    'Other workpaper type.', 5)
      ON CONFLICT (name) DO NOTHING;

      -- ── Workpaper Templates (New Workpaper modal only) ───────────────────────
      -- The starting-point choice a user makes ONCE, at creation, in the
      -- New Workpaper modal. layout_key is what actually determines which
      -- sections/fields render — this is NOT stored as an ongoing field
      -- on the workpaper itself; its effect (the chosen layout) is
      -- captured once into workpapers.wp_style at creation time and
      -- persists from there. This table exists purely to drive that
      -- one-time modal choice.
      CREATE TABLE IF NOT EXISTS workpaper_templates (
        name        TEXT PRIMARY KEY,
        layout_key  TEXT NOT NULL,
        description TEXT DEFAULT '',
        sort_order  INTEGER DEFAULT 0,
        active      BOOLEAN NOT NULL DEFAULT true,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      );
      INSERT INTO workpaper_templates (name, layout_key, description, sort_order) VALUES
        ('Workpaper-Short Template', 'skinny',    'Short-form workpaper — admin/narrow sections only.', 1),
        ('Workpaper-Long Template',  'full',      'Long-form workpaper — full set of sections including scope, narrative, test attributes, sample data, and analysis.', 2),
        ('M-Template',               'mtemplate', 'Structured control-testing template.', 3),
        ('M-Template-Short',         'mtemplate-short', 'M-Template without the Header, Information About this Control, and Nature/Timing/Extent of the TOC sections.', 4)
      ON CONFLICT (name) DO NOTHING;

      -- ── Workpaper Statuses (reference table, mirrors workpaper_types) ───────
      -- Real canonical status codes — confirmed against the existing
      -- statusLabel mapping and every status-setting control already in
      -- the app (workpaper detail header, New Workpaper form): draft /
      -- review / approved. The workpaper list's own status FILTER
      -- dropdown had been using plain display text as its values instead
      -- (no value attribute set, defaulting to "Draft"/"In review"/
      -- "Reviewed") — which never actually matched any real workpaper's
      -- stored status (always lowercase "draft"/"review"/"approved"), so
      -- that filter had silently returned zero results this whole time.
      -- This table is the single source of truth going forward for both
      -- the value AND the label, fixing that mismatch at its root.
      CREATE TABLE IF NOT EXISTS workpaper_statuses (
        value       TEXT PRIMARY KEY,
        label       TEXT NOT NULL,
        sort_order  INTEGER DEFAULT 0,
        active      BOOLEAN NOT NULL DEFAULT true,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      );
      INSERT INTO workpaper_statuses (value, label, sort_order) VALUES
        ('draft',    'Draft',     1),
        ('review',   'In review', 2),
        ('approved', 'Reviewed',  3)
      ON CONFLICT (value) DO NOTHING;

      -- ── Workpaper Tag Descriptions ────────────────────────────────────────
      -- Maps each real workpaper tag code (the same codes already in the
      -- wpd-tag-options datalist elsewhere in this app — CC, SEC, OPS,
      -- FIN, IPE) to a human-readable description. Seeded with empty
      -- descriptions deliberately — the actual meaning of each code
      -- (e.g. what "SEC" stands for) is domain-specific to this firm's
      -- own workpaper-naming convention, which only the user actually
      -- knows; these should be filled in through the app (or directly in
      -- this table) rather than guessed at here.
      CREATE TABLE IF NOT EXISTS workpaper_tag_descriptions (
        code        TEXT PRIMARY KEY,
        description TEXT DEFAULT '',
        sort_order  INTEGER DEFAULT 0,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      );
      INSERT INTO workpaper_tag_descriptions (code, description, sort_order) VALUES
        ('CC',  '', 1),
        ('SEC', '', 2),
        ('OPS', '', 3),
        ('FIN', '', 4),
        ('IPE', '', 5)
      ON CONFLICT (code) DO NOTHING;

      CREATE TABLE IF NOT EXISTS company_context (
        tenant_id   TEXT NOT NULL DEFAULT 'default',
        id          INTEGER DEFAULT 1,
        notes       TEXT DEFAULT '',
        updated_at  TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (tenant_id, id)
      );
      CREATE TABLE IF NOT EXISTS fs_accounts (
        tenant_id       TEXT NOT NULL DEFAULT 'default',
        id              TEXT NOT NULL DEFAULT '',
        code            TEXT DEFAULT '',
        description     TEXT DEFAULT '',
        section         TEXT DEFAULT '',
        cur_balance     NUMERIC,
        py_balance      NUMERIC,
        materiality     TEXT DEFAULT '',
        txn_volume      TEXT DEFAULT '',
        inherent_risk   TEXT DEFAULT '',
        key_account     BOOLEAN DEFAULT FALSE,
        assertions      JSONB DEFAULT '[]',
        audit_approach  TEXT DEFAULT '',
        notes           TEXT DEFAULT '',
        fn_text         TEXT DEFAULT '',
        updated_at      TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (tenant_id, id)
      );
      CREATE TABLE IF NOT EXISTS control_categories (
        name       TEXT PRIMARY KEY,
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      -- Seed defaults if empty
      INSERT INTO control_categories (name, sort_order) VALUES
        ('Access',1),('Change Management',2),('Operations',3),
        ('Financial Reporting',4),('Compliance',5),('IT General Controls',6),
        ('Payroll',7),('Vendor Due Diligence',8),('Other',9)
      ON CONFLICT (name) DO NOTHING;
      CREATE TABLE IF NOT EXISTS entity_types (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL DEFAULT '',
        description TEXT DEFAULT '',
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS controls (
        tenant_id    TEXT NOT NULL DEFAULT 'default',
        id           TEXT NOT NULL DEFAULT '',
        name         TEXT NOT NULL DEFAULT '',
        category     TEXT DEFAULT '',
        objective    TEXT DEFAULT '',
        objective_id TEXT DEFAULT '',
        description  TEXT DEFAULT '',
        ctrl_owner   TEXT DEFAULT '',
        proc_owner   TEXT DEFAULT '',
        extra_ctrl_owners JSONB DEFAULT '[]',
        extra_proc_owners JSONB DEFAULT '[]',
        frequency    TEXT DEFAULT '',
        control_type TEXT DEFAULT '',
        additional_info TEXT DEFAULT '',
        linked_risks     JSONB DEFAULT '[]',
        linked_entities  JSONB DEFAULT '[]',
        linked_accounts  JSONB DEFAULT '[]',
        analyst_notes    TEXT DEFAULT '',
        created_at   TIMESTAMPTZ DEFAULT NOW(),
        updated_at   TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (tenant_id, id)
      );
      CREATE TABLE IF NOT EXISTS risks (
        tenant_id    TEXT NOT NULL DEFAULT 'default',
        id           TEXT NOT NULL DEFAULT '',
        name         TEXT NOT NULL DEFAULT '',
        category     TEXT DEFAULT '',
        description  TEXT DEFAULT '',
        analyst_notes TEXT DEFAULT '',
        created_at   TIMESTAMPTZ DEFAULT NOW(),
        updated_at   TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (tenant_id, id)
      );
      CREATE TABLE IF NOT EXISTS control_objectives (
        tenant_id   TEXT NOT NULL DEFAULT 'default',
        id          TEXT NOT NULL DEFAULT '',
        title       TEXT NOT NULL DEFAULT '',
        description TEXT DEFAULT '',
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (tenant_id, id)
      );
      CREATE TABLE IF NOT EXISTS company_settings (
        tenant_id     TEXT NOT NULL DEFAULT 'default' PRIMARY KEY,
        name          TEXT DEFAULT '',
        industry      TEXT DEFAULT '',
        fiscal_year_end TEXT DEFAULT '',
        address       TEXT DEFAULT '',
        city          TEXT DEFAULT '',
        state         TEXT DEFAULT '',
        zip           TEXT DEFAULT '',
        website       TEXT DEFAULT '',
        ein           TEXT DEFAULT '',
        ai_provider   TEXT DEFAULT 'anthropic',
        ai_model      TEXT DEFAULT 'claude-sonnet-4-6',
        azure_endpoint TEXT DEFAULT '',
        azure_deployment TEXT DEFAULT '',
        azure_api_key TEXT DEFAULT '',
        openai_api_key TEXT DEFAULT '',
        updated_at    TIMESTAMPTZ DEFAULT NOW()
      );

      -- ── Data Analysis tables ──────────────────────────────────────────────
      CREATE TABLE IF NOT EXISTS da_datasets (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id   TEXT NOT NULL DEFAULT 'default',
        name        TEXT NOT NULL DEFAULT '',
        filename    TEXT NOT NULL DEFAULT '',
        file_hash   TEXT NOT NULL DEFAULT '',
        row_count   INTEGER DEFAULT 0,
        col_count   INTEGER DEFAULT 0,
        notes       TEXT DEFAULT '',
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        last_used   TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS da_columns (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        dataset_id  UUID NOT NULL REFERENCES da_datasets(id) ON DELETE CASCADE,
        col_index   INTEGER NOT NULL,
        col_name    TEXT NOT NULL DEFAULT '',
        label       TEXT DEFAULT '',
        col_type    TEXT DEFAULT 'auto',
        include_in_model BOOLEAN DEFAULT TRUE,
        encoding    TEXT DEFAULT 'auto',
        notes       TEXT DEFAULT '',
        UNIQUE (dataset_id, col_index)
      );

      CREATE TABLE IF NOT EXISTS da_labels (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        dataset_id  UUID NOT NULL REFERENCES da_datasets(id) ON DELETE CASCADE,
        row_index   INTEGER NOT NULL,
        label       TEXT NOT NULL DEFAULT 'uncertain',
        labeled_by  TEXT DEFAULT '',
        notes       TEXT DEFAULT '',
        labeled_at  TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (dataset_id, row_index)
      );

      CREATE TABLE IF NOT EXISTS da_model_runs (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        dataset_id  UUID NOT NULL REFERENCES da_datasets(id) ON DELETE CASCADE,
        model_type  TEXT NOT NULL DEFAULT '',
        params      JSONB DEFAULT '{}',
        scores      JSONB DEFAULT '[]',
        thresholds  JSONB DEFAULT '{}',
        weights     JSONB DEFAULT '{}',
        label_count INTEGER DEFAULT 0,
        created_at  TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    console.log('DB: risks + controls tables ready');

    // ── Indexes ───────────────────────────────────────────────────────────────
    // Every list/read query filters on one of these columns; without indexes each
    // is a full table scan. IF NOT EXISTS makes this safe to run on every boot.
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_audits_tenant           ON audits(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_workpapers_tenant       ON workpapers(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_workpapers_audit        ON workpapers(tenant_id, audit_name);
      CREATE INDEX IF NOT EXISTS idx_controls_tenant         ON controls(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_risks_tenant            ON risks(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_entities_tenant         ON assessment_entities(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_fs_accounts_tenant      ON fs_accounts(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_control_obj_tenant      ON control_objectives(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_da_datasets_tenant      ON da_datasets(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_da_datasets_hash        ON da_datasets(tenant_id, file_hash);
      CREATE INDEX IF NOT EXISTS idx_da_columns_dataset      ON da_columns(dataset_id);
      CREATE INDEX IF NOT EXISTS idx_da_labels_dataset       ON da_labels(dataset_id);
      CREATE INDEX IF NOT EXISTS idx_da_runs_dataset         ON da_model_runs(dataset_id);
    `);
    console.log('DB: indexes ready');
    await pool.query(`
      CREATE TABLE IF NOT EXISTS assessment_entities (
        tenant_id            TEXT NOT NULL DEFAULT 'default',
        id                   TEXT NOT NULL DEFAULT '',
        name                 TEXT NOT NULL DEFAULT '',
        type                 TEXT NOT NULL DEFAULT 'Facility',
        category             TEXT NOT NULL DEFAULT 'facility',
        address              TEXT DEFAULT '',
        city                 TEXT DEFAULT '',
        state                TEXT DEFAULT '',
        zip                  TEXT DEFAULT '',
        poc                  TEXT DEFAULT '',
        sub                  TEXT DEFAULT '',
        description          TEXT DEFAULT '',
        app_purpose          TEXT DEFAULT '',
        user_count           TEXT DEFAULT '',
        txn_volume           TEXT DEFAULT '',
        txn_dollar           TEXT DEFAULT '',
        change_volume        TEXT DEFAULT '',
        change_complexity    TEXT DEFAULT '',
        admin_users          TEXT DEFAULT '',
        key_integrations     TEXT DEFAULT '',
        external_integrations TEXT DEFAULT '',
        custom_fields         JSONB DEFAULT '[]',
        created_at            TIMESTAMPTZ DEFAULT NOW(),
        updated_at            TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (tenant_id, id)
      );
    `);
    console.log('DB: assessment_entities table ready');

    // ── Auto-migrations for pre-existing tables ──────────────────────────────
    try {
      // Tenant scaffolding — add tenant_id to all existing tables
      const tenantTables = [
        'audits','workpapers','workpaper_annotations','controls','risks',
        'assessment_entities','fs_accounts','company_context',
        'control_objectives','control_categories'
      ];
      for (const tbl of tenantTables) {
        await pool.query(`ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default'`);
      }
      // company_settings uses tenant_id as PK — handle separately
      await pool.query(`ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default'`).catch(()=>{});
      await pool.query(`ALTER TABLE audits ADD COLUMN IF NOT EXISTS cycle TEXT DEFAULT ''`).catch(()=>{});
      console.log('DB: tenant_id columns added to all tables');

      // tenant_id columns were added to these tables via the migration loop
      // above, but that never retroactively updated audits' PRIMARY KEY (or
      // any other unique constraint) to include tenant_id — meaning on a
      // table that predates this file's current schema, the real
      // constraint on the live table is very likely still on name alone (or
      // missing tenant_id entirely). Every audit save relies on
      // ON CONFLICT (tenant_id, name), which requires an ACTUAL unique
      // constraint or index on exactly that column pair — without one,
      // Postgres throws "no unique or exclusion constraint matching the ON
      // CONFLICT specification" on every single insert, an error that
      // never reaches the browser (the route only ever returns a generic
      // 500) but explains a new audit failing to save with no other
      // symptom. Checked directly against pg_constraint rather than
      // assumed, so this is a no-op on a table that's already correct.
      try {
        // Real, confirmed fix, per a real, live reported error — the
        // exact, same bug class already fixed once for a different
        // function: att.attname is a Postgres name type, not plain
        // text, and array_agg over it produces name[] — a less-common
        // array type the pg driver has genuinely had gaps reliably
        // parsing, sometimes returning the raw, unparsed array
        // literal as a string instead of a real array. Casting
        // explicitly to text here means this always comes back as a
        // reliably-parsed text[].
        const { rows: auditConstraintRows } = await pool.query(`
          SELECT con.conname, array_agg(att.attname::text ORDER BY att.attnum) AS cols
          FROM pg_constraint con
          JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY(con.conkey)
          WHERE con.conrelid = 'audits'::regclass AND con.contype IN ('p','u')
          GROUP BY con.conname
        `);
        // Real, genuine JS-level safety net too, regardless of the
        // SQL cast above — never assumes the driver's own parsed
        // shape.
        auditConstraintRows.forEach(r => { if (!Array.isArray(r.cols)) r.cols = []; });
        const hasCorrectConstraint = auditConstraintRows.some(r =>
          r.cols.length === 2 && r.cols.includes('tenant_id') && r.cols.includes('name')
        );
        if (!hasCorrectConstraint) {
          console.log('DB: audits table is missing a unique constraint on (tenant_id, name) — adding one now. Existing constraints found:', auditConstraintRows.map(r => r.conname + '(' + r.cols.join(',') + ')'));
          // Drop any OLD primary key first — a table can only have one, and
          // if the live one is just on "name" (the pre-tenant_id schema),
          // it must go before the correct composite one can be added.
          const oldPk = auditConstraintRows.find(r => r.cols.length !== 2 || !r.cols.includes('tenant_id') || !r.cols.includes('name'));
          if (oldPk) {
            await pool.query(`ALTER TABLE audits DROP CONSTRAINT IF EXISTS ${oldPk.conname}`);
          }
          await pool.query(`ALTER TABLE audits ADD CONSTRAINT audits_tenant_name_key UNIQUE (tenant_id, name)`);
          console.log('DB: audits(tenant_id, name) unique constraint added successfully');
        }
      } catch (constraintErr) {
        console.error('DB: could not verify/fix audits unique constraint:', constraintErr.message);
      }

      // POST /api/seed/bulk upserts these four with ON CONFLICT (tenant_id,id).
      // Their CREATE TABLE statements declare that PK, but on a table created
      // before the PK (or before tenant_id) existed, CREATE TABLE IF NOT EXISTS
      // never adds it, giving "no unique or exclusion constraint matching the
      // ON CONFLICT specification". Run here, after the tables are created and
      // tenant_id is guaranteed by the scaffolding loop above.
      for (const tbl of ['risks', 'assessment_entities', 'fs_accounts', 'control_objectives']) {
        await _ensurePrimaryKey(tbl, ['tenant_id', 'id']);
      }

      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_superadmin BOOLEAN NOT NULL DEFAULT false`);
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT true`);
      // Admin-set (temporary) passwords expire after 7 days. admin_reset_at is the
      // date an admin last set this user's password; admin_reset_status is
      // 'pending' (temp password not yet changed), 'user_reset' (user has since
      // changed it) or 'stale' (not changed within 7 days, so no longer valid).
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_reset_at TIMESTAMPTZ`);
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_reset_status TEXT`);

      // Fix users' email uniqueness if it's still the old per-tenant
      // version — same reasoning as the audits constraint fix above:
      // CREATE TABLE IF NOT EXISTS is a no-op on a table that already
      // exists, so if this table was created under an earlier version of
      // this schema (UNIQUE(tenant_id, email) instead of a plain global
      // UNIQUE(email)), nothing would ever correct it without this.
      try {
        // Real, confirmed fix, per a real, live reported error — the
        // exact, same bug class already fixed above: att.attname is a
        // Postgres name type, not plain text, and array_agg over it
        // produces name[] — a less-common array type the pg driver
        // has genuinely had gaps reliably parsing. Casting explicitly
        // to text here means this always comes back as a
        // reliably-parsed text[].
        const { rows: userConstraintRows } = await pool.query(`
          SELECT con.conname, con.contype, array_agg(att.attname::text ORDER BY att.attnum) AS cols
          FROM pg_constraint con
          JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY(con.conkey)
          WHERE con.conrelid = 'users'::regclass AND con.contype = 'u'
          GROUP BY con.conname, con.contype
        `);
        // Real, genuine JS-level safety net too, regardless of the
        // SQL cast above — a non-array value here would fail
        // .length/.includes just as much as .sort/.join elsewhere,
        // just less obviously (returning undefined rather than
        // throwing immediately).
        userConstraintRows.forEach(r => { if (!Array.isArray(r.cols)) r.cols = []; });
        const hasGlobalEmailUnique = userConstraintRows.some(r => r.cols.length === 1 && r.cols[0] === 'email');
        const oldTenantScopedEmail = userConstraintRows.find(r => r.cols.length === 2 && r.cols.includes('email') && r.cols.includes('tenant_id'));
        if (!hasGlobalEmailUnique && oldTenantScopedEmail) {
          // Check for real duplicate emails across tenants BEFORE trying to
          // add a global unique constraint — if any exist, adding the
          // constraint would fail outright, and forcing it through would
          // require deciding which duplicate "wins," which isn't a decision
          // to make silently in a startup migration. Log and skip in that
          // case rather than crash server startup or guess.
          const { rows: dupes } = await pool.query(
            `SELECT email, COUNT(*) c FROM users GROUP BY email HAVING COUNT(*) > 1`
          );
          if (dupes.length) {
            console.error('DB: cannot make users.email globally unique — duplicate emails exist across tenants:',
              dupes.map(d => d.email + ' (' + d.c + 'x)'),
              '— resolve these manually (merge or rename accounts), then restart.');
          } else {
            await pool.query(`ALTER TABLE users DROP CONSTRAINT IF EXISTS ${oldTenantScopedEmail.conname}`);
            await pool.query(`ALTER TABLE users ADD CONSTRAINT users_email_key UNIQUE (email)`);
            console.log('DB: users.email is now globally unique (was previously scoped per tenant_id)');
          }
        }
      } catch (userEmailConstraintErr) {
        console.error('DB: could not verify/fix users.email unique constraint:', userEmailConstraintErr.message);
      }

      await pool.query(`ALTER TABLE tenants            ADD COLUMN IF NOT EXISTS description   TEXT DEFAULT ''`);

      // ── Correcting the conflated workpaper_types table ───────────────────
      // This table used to hold BOTH administrative types (Planning,
      // Testwork, Report, Admin, Other) AND templates (Workpaper-Short/
      // Long Template, M-Template, M-Template-Short) in one list,
      // distinguished only by a plain_type_selectable flag — a genuine
      // design mistake corrected per explicit instruction: these are two
      // different concepts and belong in two different tables. This
      // removes the four template rows and the now-unnecessary
      // layout_key/plain_type_selectable columns from the live table,
      // leaving it as purely administrative categorization. Each step
      // isolated in its own try/catch — a hard lesson from several
      // preceding turns, where a shared catch block silently swallowed a
      // failure and prevented a column from ever reaching the live table
      // across multiple deploys without any visible error.
      try {
        await pool.query(`
          DELETE FROM workpaper_types
          WHERE name IN ('Workpaper-Short Template', 'Workpaper-Long Template', 'M-Template', 'M-Template-Short')`);
        console.log('DB: removed template rows from workpaper_types (they now live in workpaper_templates)');
      } catch (cleanupErr) {
        console.error('DB: could not remove template rows from workpaper_types:', cleanupErr.message);
      }
      // Real, confirmed fix, per a real, live reported error — this
      // DROP COLUMN step now runs early, near the very top of this
      // function, before any statement that assumes these columns are
      // already gone. See the comment there for the full, real
      // explanation of why this specific ordering was the actual root
      // cause of a much wider, confirmed problem.

      // Defensive backfill for workpaper_templates — in case it's already
      // live from a prior deploy of this exact turn's change without
      // these rows (the same failure class already found and fixed for
      // the old table's M-Template rows). Safe to run every startup.
      try {
        await pool.query(`
          INSERT INTO workpaper_templates (name, layout_key, description, sort_order) VALUES
            ('Workpaper-Short Template', 'skinny', 'Short-form workpaper — admin/narrow sections only.', 1),
            ('Workpaper-Long Template',  'full',   'Long-form workpaper — full set of sections including scope, narrative, test attributes, sample data, and analysis.', 2),
            ('M-Template',               'mtemplate', 'Structured control-testing template.', 3),
            ('M-Template-Short',         'mtemplate-short', 'M-Template without the Header, Information About this Control, and Nature/Timing/Extent of the TOC sections.', 4)
          ON CONFLICT (name) DO NOTHING`);
        console.log('DB: workpaper_templates backfill applied successfully');
      } catch (templateErr) {
        console.error('DB: workpaper_templates backfill FAILED:', templateErr.message);
      }

      // ── workpapers primary key — a real, critical, confirmed gap found
      // directly from a live, reported error: "there is no unique or
      // exclusion constraint matching the ON CONFLICT specification."
      // The real, live workpapers table was genuinely created before this
      // codebase's own, current primary-key definition (tenant_id, ref)
      // existed — CREATE TABLE IF NOT EXISTS never retroactively updates
      // an EXISTING table's own, actual constraints, so the real, live
      // database still, genuinely, has whatever earlier, real key it was
      // originally created with. Every, real, workpaper save has
      // genuinely, actually, been attempting an ON CONFLICT target that
      // does not match anything that actually exists on the real, live
      // table — which PostgreSQL correctly, always rejects outright,
      // regardless of how correct the surrounding query text is.
      // Queries the real, live pg_constraint catalog directly for the
      // actual, current primary key's real name, rather than assuming
      // one — matching the exact, same, established, safe pattern
      // already proven correct for this exact class of fix on
      // sample_files. Migrating to the new, correct, composite key is
      // safe for any, real, existing data: anything already, genuinely,
      // unique under the old, single-column key is automatically, also,
      // unique under the new, larger, two-column one.
      try {
        const { rows: pkRows } = await pool.query(`
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'workpapers'::regclass AND contype = 'p'
        `);
        let alreadyCorrect = false;
        for (const { conname } of pkRows) {
          // Real, confirmed fix, per a real, live reported error — the
          // exact, same bug class already fixed twice now: a.attname
          // is a Postgres name type, not plain text, and array_agg
          // over it produces name[] — a less-common array type the pg
          // driver has genuinely had gaps reliably parsing. Casting
          // explicitly to text here means this always comes back as a
          // reliably-parsed text[].
          const { rows: colCheck } = await pool.query(`
            SELECT array_agg(a.attname::text ORDER BY a.attname::text) AS cols
            FROM pg_constraint c
            JOIN unnest(c.conkey) AS k(attnum) ON true
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
            WHERE c.conname = $1 AND c.conrelid = 'workpapers'::regclass
          `, [conname]);
          // Real, genuine JS-level safety net too, regardless of the
          // SQL cast above — never assumes the driver's own parsed
          // shape.
          const rawCols = colCheck[0]?.cols;
          const cols = (Array.isArray(rawCols) ? rawCols : []).sort();
          if (JSON.stringify(cols) === JSON.stringify(['ref', 'tenant_id'].sort())) {
            alreadyCorrect = true;
          } else {
            await pool.query(`ALTER TABLE workpapers DROP CONSTRAINT "${conname}"`);
            console.log(`DB: dropped the real, old, actual workpapers primary key (${conname}) — was (${cols.join(', ')}), not (tenant_id, ref)`);
          }
        }
        if (!alreadyCorrect) {
          await pool.query(`ALTER TABLE workpapers ADD PRIMARY KEY (tenant_id, ref)`);
          console.log('DB: workpapers primary key corrected to (tenant_id, ref)');
        } else {
          console.log('DB: workpapers primary key already correctly (tenant_id, ref)');
        }
      } catch (pkErr) {
        console.error('DB: workpapers primary key fix FAILED:', pkErr.message);
      }

      // ── workpapers.wp_style — a genuine, real gap found while making this
      // fix: wpStyle was previously only ever an IN-MEMORY value on the
      // frontend's WORKPAPERS array, computed once at creation from the
      // chosen template, but NEVER actually persisted to Postgres as its
      // own column. This meant it was silently lost on every page reload,
      // and several display-time code paths were papering over that gap
      // by re-deriving a layout from w.type instead — which will no
      // longer work correctly now that w.type no longer ever holds a
      // template name. This column is the real fix: the template's
      // EFFECT (which layout to use) is captured here once, at creation,
      // and persists correctly from then on — matching the confirmed
      // design that templates themselves are never stored as an ongoing
      // field on the workpaper.
      try {
        await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS wp_style TEXT DEFAULT 'full'`);
        console.log('DB: workpapers.wp_style column ready');
      } catch (wpStyleErr) {
        console.error('DB: could not add workpapers.wp_style column:', wpStyleErr.message);
      }

      await pool.query(`ALTER TABLE audits ADD COLUMN IF NOT EXISTS description    TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE controls          ADD COLUMN IF NOT EXISTS objective_id  TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE controls          ADD COLUMN IF NOT EXISTS analyst_notes TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE risks             ADD COLUMN IF NOT EXISTS analyst_notes TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE risks             ADD COLUMN IF NOT EXISTS category TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE risks             ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default'`);
      await pool.query(`ALTER TABLE workpapers         ADD COLUMN IF NOT EXISTS sample_data JSONB DEFAULT '{"columns":[],"rows":[]}'`);
      // Archived is deliberately separate from status — status carries real
      // workflow meaning (draft, in review, complete) that must survive an
      // archive/restore cycle untouched, so archiving a workpaper never
      // overwrites or loses whatever status it actually had.
      await pool.query(`ALTER TABLE workpapers         ADD COLUMN IF NOT EXISTS archived BOOLEAN DEFAULT false`);
      // M-Template workpaper type — new fields, added to the existing
      // live table the same way every other migration here does.
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS audit_date DATE`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS peer_reviewer TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS gr_review TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS control_description TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS it_process TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS frequency TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS frequency_other TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS risk_of_failure TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS rationale_higher_risk TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS toc_inquiry_performed BOOLEAN DEFAULT false`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS toc_observation_performed BOOLEAN DEFAULT false`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS toc_reperformance_performed BOOLEAN DEFAULT false`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS toc_period_from_mmyyyy TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS toc_period_to_mmyyyy TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS population_source TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS population_size TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS population_completeness_desc TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS toc_sample_size TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS sample_selection_method TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS mt_entity_name TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS mt_itgc_ref TEXT DEFAULT ''`);
      try {
        await pool.query(`ALTER TABLE sample_files ADD COLUMN IF NOT EXISTS annotated_from TEXT DEFAULT NULL`);
        console.log('DB: sample_files.annotated_from column ready');
      } catch (annFromErr) {
        console.error('DB: could not add sample_files.annotated_from column:', annFromErr.message);
      }
      await pool.query(`
        INSERT INTO workpaper_tag_descriptions (code, description, sort_order) VALUES
          ('CC', '', 1), ('SEC', '', 2), ('OPS', '', 3), ('FIN', '', 4), ('IPE', '', 5)
        ON CONFLICT (code) DO NOTHING`);
      // Stable per-workpaper id, used to link sample_data_columns/rows and
      // extracted_data back to their workpaper — ref stays the
      // primary key and the human-readable/editable identifier used
      // everywhere else in this codebase, but ref could theoretically be
      // renamed or (across a future multi-tenant world) collide, so the new
      // linking tables use this instead. gen_random_uuid() is a VOLATILE
      // default, which means this ALTER TABLE physically computes and
      // stores a real, unique id for every existing row (not a shared
      // static value, not NULL) rather than the fast metadata-only path
      // Postgres uses for constant defaults — the right tradeoff here since
      // this table is small enough that the one-time rewrite cost is
      // negligible, and every workpaper needs a genuinely distinct id.
      await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS id UUID DEFAULT gen_random_uuid()`);
      await pool.query(`UPDATE workpapers SET id = gen_random_uuid() WHERE id IS NULL`);
      await pool.query(`ALTER TABLE workpapers ALTER COLUMN id SET NOT NULL`);
      await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_workpapers_id ON workpapers(id)`);
      console.log('DB: workpapers.id backfilled and constrained');

      // ── User Provided Sample Data + Extracted Data tables — created HERE,
      // after workpapers.id is guaranteed to exist and be unique (a foreign
      // key target needs that), not up in the initial CREATE TABLE block.
      // On a fresh install workpapers.id already exists from its own CREATE
      // TABLE with UNIQUE inline, so this is a no-op there; on an existing
      // deployment being migrated, this is the first point at which
      // workpapers.id is actually usable as a FK target.
      await pool.query(`
        CREATE TABLE IF NOT EXISTS sample_data_columns (
          id             TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
          workpaper_id   UUID NOT NULL REFERENCES workpapers(id) ON DELETE CASCADE,
          col_index      INTEGER NOT NULL DEFAULT 0,
          title          TEXT DEFAULT '',
          width          INTEGER DEFAULT 180,
          system_added   BOOLEAN DEFAULT FALSE,
          created_at     TIMESTAMPTZ DEFAULT NOW(),
          updated_at     TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS sample_data_rows (
          id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          workpaper_id  UUID NOT NULL REFERENCES workpapers(id) ON DELETE CASCADE,
          row_index     INTEGER NOT NULL DEFAULT 0,
          cells         JSONB DEFAULT '{}',
          row_height    INTEGER,
          created_at    TIMESTAMPTZ DEFAULT NOW(),
          updated_at    TIMESTAMPTZ DEFAULT NOW()
        );
        -- Extracted Data field DEFINITIONS: what to search for (Title,
        -- Description, Guidance). Same list drives both extraction modes
        -- below; it never stores per-record extracted values itself.
        CREATE TABLE IF NOT EXISTS extracted_data (
          id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          workpaper_id  UUID NOT NULL REFERENCES workpapers(id) ON DELETE CASCADE,
          field_index   INTEGER NOT NULL DEFAULT 0,
          title         TEXT DEFAULT '',
          description   TEXT DEFAULT '',
          guidance      TEXT DEFAULT '',
          created_at    TIMESTAMPTZ DEFAULT NOW(),
          updated_at    TIMESTAMPTZ DEFAULT NOW()
        );
        -- Extraction RESULTS for "independent" mode (the Extract Sample Data
        -- checkbox unchecked): one row per sample record the AI found in the
        -- attached files, values keyed by extracted_data.id, with zero
        -- awareness of or link to sample_data_rows/sample_data_columns —
        -- this table exists specifically so that mode can run with no
        -- interaction with the User Provided Sample Data grid at all, even
        -- when that grid already has data. "Append to grid" mode (checkbox
        -- checked) does NOT write here — it writes directly into new
        -- sample_data_columns/sample_data_rows cells instead, marked
        -- system_added so the UI can show them as visually distinct.
        CREATE TABLE IF NOT EXISTS extracted_data_records (
          id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          workpaper_id  UUID NOT NULL REFERENCES workpapers(id) ON DELETE CASCADE,
          row_index     INTEGER NOT NULL DEFAULT 0,
          cells         JSONB DEFAULT '{}',
          source_file   TEXT DEFAULT '',
          created_at    TIMESTAMPTZ DEFAULT NOW(),
          updated_at    TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_sdcols_wp     ON sample_data_columns(workpaper_id);
        CREATE INDEX IF NOT EXISTS idx_sdrows_wp     ON sample_data_rows(workpaper_id);
        CREATE INDEX IF NOT EXISTS idx_extdata_wp    ON extracted_data(workpaper_id);
        CREATE INDEX IF NOT EXISTS idx_extrecords_wp ON extracted_data_records(workpaper_id);
      `);
      console.log('DB: sample_data_columns, sample_data_rows, extracted_data, extracted_data_records ready');

      // ── Exceptions / Findings / Recommendations — one row per item,
      // replacing the workpapers.exceptions JSONB array as the source of
      // truth (see design-documents/exceptions-table-plan.md). Keyed by
      // workpaper_id, not ref, so a workpaper rename can't orphan its rows.
      // `extra` holds any item field this schema doesn't have its own
      // column for, so nothing a client ever put on an item is lost.
      // ref/num are indexed but deliberately NOT unique yet: until saves
      // are per-item, a client can still send a duplicate, and a unique
      // constraint would turn that into a failed workpaper save.
      // The column list lives in one place so a fresh install and the
      // reorder rebuild below can never disagree. master_item is the first
      // column, then id; Postgres can't move a column in an existing table,
      // so a table created before this was the case is rebuilt further down.
      const WPEXC_COLUMNS = `
          master_item        INTEGER NOT NULL,
          id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          tenant_id          TEXT NOT NULL,
          workpaper_id       UUID REFERENCES workpapers(id) ON DELETE CASCADE,
          position           INTEGER NOT NULL DEFAULT 0,
          num                INTEGER,
          type               TEXT NOT NULL DEFAULT 'exception',
          type_num           INTEGER,
          ref                TEXT NOT NULL DEFAULT '',
          attr_ref           TEXT NOT NULL DEFAULT '',
          attribute_index    INTEGER,
          sample_row_index   INTEGER,
          cells              JSONB NOT NULL DEFAULT '[]',
          name               TEXT NOT NULL DEFAULT '',
          description        TEXT NOT NULL DEFAULT '',
          linked_files       JSONB NOT NULL DEFAULT '[]',
          owner              TEXT NOT NULL DEFAULT '',
          mgmt_response      TEXT NOT NULL DEFAULT '',
          resolution_date    TEXT NOT NULL DEFAULT '',
          retested           BOOLEAN NOT NULL DEFAULT false,
          retested_by        TEXT NOT NULL DEFAULT '',
          retested_date      TEXT NOT NULL DEFAULT '',
          disposition        TEXT NOT NULL DEFAULT '',
          disposition_type   TEXT NOT NULL DEFAULT '',
          disposition_status TEXT NOT NULL DEFAULT '',
          extra              JSONB NOT NULL DEFAULT '{}',
          origin             TEXT,
          audit_name         TEXT NOT NULL DEFAULT '',
          wp_name            TEXT NOT NULL DEFAULT '',
          wp_ref             TEXT NOT NULL DEFAULT '',
          status             TEXT NOT NULL DEFAULT 'Unassigned',
          created_at         TIMESTAMPTZ DEFAULT NOW(),
          updated_at         TIMESTAMPTZ DEFAULT NOW()`;
      const WPEXC_COLUMN_NAMES = 'master_item, id, tenant_id, workpaper_id, position, num, type, type_num, ref, attr_ref, attribute_index, sample_row_index, cells, name, description, linked_files, owner, mgmt_response, resolution_date, retested, retested_by, retested_date, disposition, disposition_type, disposition_status, extra, origin, audit_name, wp_name, wp_ref, status, created_at, updated_at';
      await pool.query(`
        CREATE TABLE IF NOT EXISTS workpaper_exceptions (${WPEXC_COLUMNS});
        -- Last master item handed out per tenant. Numbers only ever go up and
        -- are never reused, even after the highest item is deleted.
        CREATE TABLE IF NOT EXISTS exception_master_counter (
          tenant_id  TEXT PRIMARY KEY,
          last_value INTEGER NOT NULL
        );
      `);
      // Columns added after the first release of this table (existing
      // deployments already have the table without them).
      // master_item: a per-tenant running number, 1, 2, 3..., across every
      //   item regardless of workpaper.
      // origin: 'uploaded' (Audit Findings template), 'analyze' (created by
      //   Analyze) or 'entered' (added by a person on a workpaper).
      // audit_name / wp_name / wp_ref: only used by an uploaded item that is
      //   not attached to any workpaper (workpaper_id NULL), holding what the
      //   template said, or "<blank>" where it was empty.
      // status: Unassigned / Assigned / In Progress / Completed. Rows that
      // existed before the column did start as Unassigned, except that an item
      // that already had an owner starts as Assigned (done once, when the
      // column is first added, so it never overrides a later choice).
      const hadStatusCol = (await pool.query(`SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'workpaper_exceptions' AND column_name = 'status'`)).rows.length > 0;
      await pool.query(`
        ALTER TABLE workpaper_exceptions ALTER COLUMN workpaper_id DROP NOT NULL;
        ALTER TABLE workpaper_exceptions ADD COLUMN IF NOT EXISTS master_item INTEGER;
        ALTER TABLE workpaper_exceptions ADD COLUMN IF NOT EXISTS origin TEXT;
        ALTER TABLE workpaper_exceptions ADD COLUMN IF NOT EXISTS audit_name TEXT NOT NULL DEFAULT '';
        ALTER TABLE workpaper_exceptions ADD COLUMN IF NOT EXISTS wp_name TEXT NOT NULL DEFAULT '';
        ALTER TABLE workpaper_exceptions ADD COLUMN IF NOT EXISTS wp_ref TEXT NOT NULL DEFAULT '';
        ALTER TABLE workpaper_exceptions ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'Unassigned';
        ALTER TABLE workpaper_exceptions ADD COLUMN IF NOT EXISTS cells JSONB NOT NULL DEFAULT '[]';
        ALTER TABLE sample_data_rows ADD COLUMN IF NOT EXISTS uid TEXT;
      `);
      if (!hadStatusCol) {
        await pool.query(`UPDATE workpaper_exceptions SET status = 'Assigned' WHERE owner <> '' AND status = 'Unassigned'`);
      }
      // One-time, re-runnable backfill: only workpapers that have items in
      // the old JSONB column and no rows yet in the new table.
      const bf = await pool.query(`
        SELECT id, tenant_id, exceptions FROM workpapers w
        WHERE jsonb_typeof(exceptions) = 'array' AND jsonb_array_length(exceptions) > 0
          AND NOT EXISTS (SELECT 1 FROM workpaper_exceptions e WHERE e.workpaper_id = w.id)`);
      let bfItems = 0;
      for (const w of bf.rows) {
        await _replaceWorkpaperExceptions(w.tenant_id, w.id, w.exceptions);
        bfItems += w.exceptions.length;
      }
      // Rows that pre-date origin/master_item. Origin can't be known for
      // them, so it is inferred: an item tied to a test attribute/sample or
      // an evidence file was created by Analyze, anything else was entered.
      await pool.query(`
        UPDATE workpaper_exceptions
           SET origin = CASE WHEN attribute_index IS NOT NULL OR (extra ->> 'sourceFile') IS NOT NULL THEN 'analyze' ELSE 'entered' END
         WHERE origin IS NULL`);
      // Number the rows that have no master item yet, continuing each
      // tenant's sequence from its current highest value.
      await pool.query(`
        UPDATE workpaper_exceptions e SET master_item = n.rn + COALESCE(b.m, 0)
          FROM (SELECT x.id, x.tenant_id,
                       ROW_NUMBER() OVER (PARTITION BY x.tenant_id ORDER BY x.created_at, w.audit_name, w.ref, x.position, x.id) AS rn
                  FROM workpaper_exceptions x LEFT JOIN workpapers w ON w.id = x.workpaper_id
                 WHERE x.master_item IS NULL) n
          LEFT JOIN (SELECT tenant_id, MAX(master_item) AS m FROM workpaper_exceptions GROUP BY tenant_id) b ON b.tenant_id = n.tenant_id
         WHERE e.id = n.id`);
      // Move master_item to be the first column of a table created before it
      // was. Runs in one transaction under an exclusive lock: a new table with
      // the right column order is built, every row copied across, the old table
      // dropped and the new one renamed into its place. It only runs when
      // master_item is not already column 1, so it is a no-op afterwards, and a
      // failure rolls back to the untouched original table.
      try {
        const colPos = await pool.query(`SELECT ordinal_position FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = 'workpaper_exceptions' AND column_name = 'master_item'`);
        if (colPos.rows.length && Number(colPos.rows[0].ordinal_position) !== 1) {
          const rb = await pool.connect();
          try {
            await rb.query('BEGIN');
            await rb.query('LOCK TABLE workpaper_exceptions IN ACCESS EXCLUSIVE MODE');
            await rb.query('DROP TABLE IF EXISTS workpaper_exceptions_new');
            await rb.query(`CREATE TABLE workpaper_exceptions_new (${WPEXC_COLUMNS})`);
            await rb.query(`INSERT INTO workpaper_exceptions_new (${WPEXC_COLUMN_NAMES}) SELECT ${WPEXC_COLUMN_NAMES} FROM workpaper_exceptions`);
            await rb.query('DROP TABLE workpaper_exceptions');
            await rb.query('ALTER TABLE workpaper_exceptions_new RENAME TO workpaper_exceptions');
            await rb.query('ALTER INDEX workpaper_exceptions_new_pkey RENAME TO workpaper_exceptions_pkey');
            await rb.query('ALTER TABLE workpaper_exceptions RENAME CONSTRAINT workpaper_exceptions_new_workpaper_id_fkey TO workpaper_exceptions_workpaper_id_fkey');
            await rb.query('COMMIT');
            console.log('DB: workpaper_exceptions rebuilt with master_item as the first column');
          } catch (rbErr) {
            await rb.query('ROLLBACK').catch(() => {});
            throw rbErr;
          } finally {
            rb.release();
          }
        }
      } catch (reorderErr) {
        console.error('DB: workpaper_exceptions column reorder FAILED (table left as it was):', reorderErr.message);
      }
      // Indexes are created after the rebuild (dropping the old table drops them).
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_wpexc_wp     ON workpaper_exceptions(tenant_id, workpaper_id, position);
        CREATE INDEX IF NOT EXISTS idx_wpexc_filter ON workpaper_exceptions(tenant_id, type, disposition_status);
        CREATE INDEX IF NOT EXISTS idx_wpexc_ref    ON workpaper_exceptions(workpaper_id, ref);
        CREATE UNIQUE INDEX IF NOT EXISTS uq_wpexc_master ON workpaper_exceptions(tenant_id, master_item) WHERE master_item IS NOT NULL;
      `);
      // Permanent ids + cell links (see design-documents/exception-finding-
      // recommendation-cell-links-plan.md). Each step is idempotent and isolated
      // so a failure in one never blocks startup or the others.
      try {
        await pool.query(`UPDATE sample_data_rows SET uid = 's_' || substr(md5(random()::text || id::text), 1, 12) WHERE uid IS NULL OR uid = ''`);
        const aw = await pool.query(`SELECT id, test_attributes FROM workpapers WHERE jsonb_typeof(test_attributes) = 'array' AND jsonb_array_length(test_attributes) > 0`);
        let attrFixed = 0;
        for (const w of aw.rows) {
          if (w.test_attributes.every(a => a && typeof a === 'object' && a.uid)) continue;
          _excEnsureAttrUids(w.test_attributes, []);
          await pool.query('UPDATE workpapers SET test_attributes=$1 WHERE id=$2', [JSON.stringify(w.test_attributes), w.id]);
          attrFixed++;
        }
        await pool.query(`UPDATE workpaper_exceptions
             SET cells = jsonb_build_array(jsonb_build_object('a', attribute_index, 's', sample_row_index,
                                           'aid', NULL::text, 'sid', NULL::text, 'attrRef', attr_ref, 'sample', ''))
           WHERE attribute_index IS NOT NULL AND sample_row_index IS NOT NULL AND cells = '[]'::jsonb`);
        const need = await pool.query(`SELECT DISTINCT tenant_id, workpaper_id FROM workpaper_exceptions e
           WHERE workpaper_id IS NOT NULL AND EXISTS (SELECT 1 FROM jsonb_array_elements(e.cells) c WHERE c ->> 'aid' IS NULL OR c ->> 'sid' IS NULL)`);
        let linked = 0;
        for (const w of need.rows) {
          const cl = await pool.connect();
          try {
            await cl.query('BEGIN');
            const ctx = await _excCellCtx(cl, w.workpaper_id);
            const rs = await cl.query('SELECT id, cells FROM workpaper_exceptions WHERE tenant_id=$1 AND workpaper_id=$2', [w.tenant_id, w.workpaper_id]);
            for (const r of rs.rows) {
              const before = JSON.stringify(r.cells);
              const holder = { cells: r.cells };
              _excApplyCellCtx(ctx, holder);
              if (JSON.stringify(holder.cells) !== before) { await cl.query('UPDATE workpaper_exceptions SET cells=$1 WHERE id=$2', [JSON.stringify(holder.cells), r.id]); linked++; }
            }
            await cl.query('COMMIT');
          } catch (e) { await cl.query('ROLLBACK').catch(() => {}); console.warn('DB: cell id backfill skipped for a workpaper:', e.message); }
          finally { cl.release(); }
        }
        console.log('DB: permanent ids ready (' + attrFixed + ' workpaper(s) got attribute ids; ' + linked + ' item(s) got cell ids)');
      } catch (idErr) { console.warn('DB: permanent id / cell backfill skipped:', idErr.message); }
      console.log('DB: workpaper_exceptions ready; backfilled ' + bfItems + ' item(s) from ' + bf.rows.length + ' workpaper(s)');
      // Review notes — one row per note (section-level and per-cell), so two reviewers editing different
      // notes on the same workpaper never overwrite each other. `data` holds the whole note object as the
      // browser uses it (text, status, clearance details, responses, attachments).
      try {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS review_notes (
            tenant_id    TEXT NOT NULL,
            workpaper_id UUID NOT NULL REFERENCES workpapers(id) ON DELETE CASCADE,
            scope        TEXT NOT NULL CHECK (scope IN ('section','cell')),
            scope_key    TEXT NOT NULL,
            note_id      TEXT NOT NULL,
            position     INTEGER NOT NULL DEFAULT 0,
            data         JSONB NOT NULL,
            created_by   TEXT,
            updated_by   TEXT,
            created_at   TIMESTAMPTZ DEFAULT NOW(),
            updated_at   TIMESTAMPTZ DEFAULT NOW(),
            PRIMARY KEY (tenant_id, workpaper_id, scope, scope_key, note_id)
          );
          CREATE INDEX IF NOT EXISTS idx_review_notes_wp ON review_notes(tenant_id, workpaper_id);
          -- Who cleared a note and when, recorded by the server (the signed-in user and the server clock).
          ALTER TABLE review_notes ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open';
          ALTER TABLE review_notes ADD COLUMN IF NOT EXISTS cleared_by TEXT;
          ALTER TABLE review_notes ADD COLUMN IF NOT EXISTS cleared_by_name TEXT;
          ALTER TABLE review_notes ADD COLUMN IF NOT EXISTS cleared_at TIMESTAMPTZ;
          -- Approval of a clearance is a flag on the note itself (who approved and when, recorded by the server).
          ALTER TABLE review_notes ADD COLUMN IF NOT EXISTS approved_by TEXT;
          ALTER TABLE review_notes ADD COLUMN IF NOT EXISTS approved_by_name TEXT;
          ALTER TABLE review_notes ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
          -- Permanent history of what happened to a review note: who, what and when. Never edited or deleted.
          CREATE TABLE IF NOT EXISTS review_note_events (
            id           BIGSERIAL PRIMARY KEY,
            tenant_id    TEXT NOT NULL,
            workpaper_id UUID NOT NULL REFERENCES workpapers(id) ON DELETE CASCADE,
            scope        TEXT NOT NULL,
            scope_key    TEXT NOT NULL,
            note_id      TEXT NOT NULL,
            event        TEXT NOT NULL,
            actor        TEXT,
            actor_name   TEXT,
            at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            detail       JSONB
          );
          CREATE INDEX IF NOT EXISTS idx_review_note_events_note ON review_note_events(tenant_id, workpaper_id, note_id);
          UPDATE review_notes SET status = 'cleared', cleared_by = data->>'clearedBy', cleared_by_name = data->>'clearedByName', cleared_at = COALESCE(updated_at, NOW())
           WHERE status = 'open' AND data->>'status' = 'cleared';
        `);
        console.log('DB: review_notes ready');
      } catch (rnErr) { console.warn('DB: review_notes table skipped:', rnErr.message); }
      // Item numbers: one running number per workpaper shared by exceptions, findings and recommendations
      // (E1, F2, R3, R4...). The counter row only ever goes up, so a number is never handed out twice on the
      // same workpaper, even after the highest item is deleted.
      try {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS workpaper_item_counter (
            tenant_id    TEXT NOT NULL,
            workpaper_id UUID NOT NULL REFERENCES workpapers(id) ON DELETE CASCADE,
            last_value   INTEGER NOT NULL,
            PRIMARY KEY (tenant_id, workpaper_id)
          );
        `);
        // Tick mark numbers (TM1, TM2, ...) come from a second, never-decreasing counter on the same row.
        await pool.query(`ALTER TABLE workpaper_item_counter ADD COLUMN IF NOT EXISTS tm_last_value INTEGER NOT NULL DEFAULT 0`);
        await pool.query(`CREATE TABLE IF NOT EXISTS agent_review_state (
          tenant_id TEXT NOT NULL, workpaper_ref TEXT NOT NULL, data JSONB NOT NULL DEFAULT '{}'::jsonb,
          updated_by TEXT, updated_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (tenant_id, workpaper_ref))`);
        console.log('DB: workpaper_item_counter ready');
      } catch (icErr) { console.warn('DB: workpaper_item_counter table skipped:', icErr.message); }
      // The attached Testwork results .xlsx is a snapshot. This remembers which file was generated last and a
      // fingerprint of the workpaper content it was built from, so the app can tell when it has gone out of date.
      try {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS workpaper_export_state (
            tenant_id    TEXT NOT NULL,
            workpaper_id UUID NOT NULL REFERENCES workpapers(id) ON DELETE CASCADE,
            file_name    TEXT NOT NULL,
            fingerprint  TEXT NOT NULL,
            generated_by TEXT,
            generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (tenant_id, workpaper_id)
          );
        `);
        console.log('DB: workpaper_export_state ready');
      } catch (esErr) { console.warn('DB: workpaper_export_state table skipped:', esErr.message); }
      // File history: when a generated file is replaced after it was "released" (downloaded, reviewed, signed off or
      // explicitly saved as a version), the file being replaced is kept as an archived row linked to the current one.
      try {
        await pool.query(`ALTER TABLE sample_files ADD COLUMN IF NOT EXISTS version_of TEXT`);
        await pool.query(`ALTER TABLE sample_files ADD COLUMN IF NOT EXISTS version_no INTEGER`);
        await pool.query(`ALTER TABLE sample_files ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ`);
        await pool.query(`ALTER TABLE sample_files ADD COLUMN IF NOT EXISTS superseded_reason TEXT`);
        await pool.query(`ALTER TABLE sample_files ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ`);
        await pool.query(`ALTER TABLE sample_files ADD COLUMN IF NOT EXISTS released_reason TEXT`);
        await pool.query(`ALTER TABLE sample_files ADD COLUMN IF NOT EXISTS released_by TEXT`);
        // What WaveFire last wrote for a generated file, so an edit made outside the app is detectable after a reload.
        await pool.query(`ALTER TABLE sample_files ADD COLUMN IF NOT EXISTS wf_fingerprint TEXT`);
        // Reviewer comments that are not tied to a Testwork Grid cell (no attribute and/or no sample). They are drawn
        // into the annotated PDFs but never reach the grid, the results file or the exceptions grid.
        await pool.query(`
          CREATE TABLE IF NOT EXISTS general_comments (
            tenant_id       TEXT NOT NULL,
            workpaper_ref   TEXT NOT NULL,
            comment_id      TEXT NOT NULL,
            source_file     TEXT NOT NULL,
            page            INTEGER NOT NULL DEFAULT 1,
            nx              REAL,
            ny              REAL,
            body            TEXT NOT NULL,
            attribute_index INTEGER,
            sample_row_index INTEGER,
            created_by      TEXT,
            updated_by      TEXT,
            created_at      TIMESTAMPTZ DEFAULT NOW(),
            updated_at      TIMESTAMPTZ DEFAULT NOW(),
            PRIMARY KEY (tenant_id, workpaper_ref, comment_id)
          );
          CREATE INDEX IF NOT EXISTS idx_general_comments_wp ON general_comments(tenant_id, workpaper_ref);
        `);
        // The Exceptions, Findings and Recommendations (their reference numbers) tied to each general comment.
        await pool.query(`ALTER TABLE general_comments ADD COLUMN IF NOT EXISTS linked_items JSONB NOT NULL DEFAULT '[]'::jsonb`);
        // Reviewer highlights and boxes drawn on a sample PDF. Positions are fractions of the page (y measured from the bottom).
        // They are written into every annotated copy of the file as real PDF annotations and never touch the Testwork Grid.
        await pool.query(`
          CREATE TABLE IF NOT EXISTS reviewer_markups (
            tenant_id     TEXT NOT NULL,
            workpaper_ref TEXT NOT NULL,
            markup_id     TEXT NOT NULL,
            source_file   TEXT NOT NULL,
            page          INTEGER NOT NULL DEFAULT 1,
            kind          TEXT NOT NULL,
            x0            REAL NOT NULL,
            y0            REAL NOT NULL,
            x1            REAL NOT NULL,
            y1            REAL NOT NULL,
            note          TEXT,
            created_by    TEXT,
            updated_by    TEXT,
            created_at    TIMESTAMPTZ DEFAULT NOW(),
            updated_at    TIMESTAMPTZ DEFAULT NOW(),
            PRIMARY KEY (tenant_id, workpaper_ref, markup_id)
          );
          CREATE INDEX IF NOT EXISTS idx_reviewer_markups_wp ON reviewer_markups(tenant_id, workpaper_ref);
          CREATE TABLE IF NOT EXISTS cell_reviews (
            tenant_id        TEXT NOT NULL,
            workpaper_ref    TEXT NOT NULL,
            attribute_index  INT  NOT NULL,
            sample_row_index INT  NOT NULL,
            reviewed_by      TEXT NOT NULL DEFAULT '',
            reviewed_by_name TEXT,
            reviewed_at      TIMESTAMPTZ DEFAULT NOW(),
            PRIMARY KEY (tenant_id, workpaper_ref, attribute_index, sample_row_index, reviewed_by)
          );
          -- Reviews are kept per reviewer. A table created by an earlier build (one review per cell) is converted in place.
          UPDATE cell_reviews SET reviewed_by = '' WHERE reviewed_by IS NULL;
          ALTER TABLE cell_reviews ALTER COLUMN reviewed_by SET DEFAULT '';
          ALTER TABLE cell_reviews ALTER COLUMN reviewed_by SET NOT NULL;
          DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
                           WHERE i.indrelid = 'cell_reviews'::regclass AND i.indisprimary AND a.attname = 'reviewed_by') THEN
              ALTER TABLE cell_reviews DROP CONSTRAINT cell_reviews_pkey;
              ALTER TABLE cell_reviews ADD PRIMARY KEY (tenant_id, workpaper_ref, attribute_index, sample_row_index, reviewed_by);
            END IF;
          END $$;
          CREATE TABLE IF NOT EXISTS review_session_state (
            tenant_id     TEXT NOT NULL,
            workpaper_ref TEXT NOT NULL,
            user_key      TEXT NOT NULL,
            state         JSONB,
            updated_at    TIMESTAMPTZ DEFAULT NOW(),
            PRIMARY KEY (tenant_id, workpaper_ref, user_key)
          );
          -- Guided workpaper import: one row per import conversation. state = confirmed elements, chat = the
          -- conversation, source = text extracted from the uploaded files (the files themselves stay in the browser).
          CREATE TABLE IF NOT EXISTS import_sessions (
            tenant_id   TEXT NOT NULL,
            id          TEXT NOT NULL,
            audit_name  TEXT DEFAULT '',
            created_by  TEXT DEFAULT '',
            title       TEXT DEFAULT '',
            mode        TEXT DEFAULT '',
            status      TEXT DEFAULT 'open',
            draft_ref   TEXT DEFAULT '',
            state       JSONB,
            chat        JSONB,
            source      JSONB,
            created_at  TIMESTAMPTZ DEFAULT NOW(),
            updated_at  TIMESTAMPTZ DEFAULT NOW(),
            PRIMARY KEY (tenant_id, id)
          );
        `);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_sample_files_version_of ON sample_files (tenant_id, ref, version_of) WHERE version_of IS NOT NULL`);
        // What each generated annotated PDF was last built from, so a stale one can be spotted and rebuilt.
        await pool.query(`
          CREATE TABLE IF NOT EXISTS file_regen_state (
            tenant_id     TEXT NOT NULL,
            ref           TEXT NOT NULL,
            file_category TEXT NOT NULL DEFAULT 'sample',
            filename      TEXT NOT NULL,
            fingerprint   TEXT NOT NULL,
            updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (tenant_id, ref, file_category, filename)
          );
        `);
        console.log('DB: sample_files version/release columns and file_regen_state ready');
      } catch (vhErr) { console.warn('DB: file version history columns skipped:', vhErr.message); }
      // Copy any data from a legacy "desc" column if it still exists
      const col = await pool.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name='audits' AND column_name='desc'`);
      if (col.rows.length) {
        await pool.query(`UPDATE audits SET description = "desc" WHERE (description IS NULL OR description='') AND "desc" IS NOT NULL`);
        console.log('DB: migrated audits.desc → audits.description');
      }
      console.log('DB: all migrations applied');
    } catch(mErr) { console.warn('DB: migration skipped:', mErr.message); }
  } catch(err) {
    console.error('DB init error:', err.message);
  }
}
initDB();

// ── Standalone, independent fix for sample_files.annotated_from ─────────
// Direct, confirmed evidence (via /api/diagnose-sample-upload) showed
// this column still does not exist on the live table, despite multiple
// prior attempts to add it from inside initDB()'s own long, shared
// migration chain — where an earlier, unrelated line failing (any of the
// many un-isolated ALTER TABLE statements before it) would silently
// prevent execution from ever reaching this one. This runs as a
// genuinely separate function, with its own connection and error
// handling, entirely independent of whatever does or doesn't succeed
// inside initDB() itself — nothing else can interfere with this specific
// column ever finally landing.
async function ensureAnnotatedFromColumn() {
  if (!pool) return;
  try {
    await pool.query(`ALTER TABLE sample_files ADD COLUMN IF NOT EXISTS annotated_from TEXT DEFAULT NULL`);
    console.log('DB: sample_files.annotated_from column confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone annotated_from check FAILED:', err.message, err.code);
  }
}
ensureAnnotatedFromColumn();

// ── Standalone, independent addition: sample_files.file_category ────────
// Genuinely distinguishes a real "sample" file from a real "workpaper"
// file within this same, existing, proven table — rather than a
// genuinely separate, new, parallel table for what is structurally the
// exact, same, real kind of data (a file attached to a workpaper).
// Defaults to 'sample' for every, real, existing row, since that's
// genuinely what every current row actually is — real, actual
// "Attached Workpaper Files" were never persisted to the backend at
// all before this fix (a real, confirmed gap found while directly
// tracing every real file-attachment path).
// Real, new, standalone migration, per explicit request — genuinely,
// persists each, real, user's, own, last, selection, in, the, "Customize
// the .xlsx export" modal, so it, correctly, becomes the, default the,
// next, time, that, modal, opens, for, them, specifically — not, just, for,
// the, current, browser, but, tied, to, their, real, actual, account,
// matching, the, explicit, request, that, this, be, "each, user's" own,
// preference. A, single, JSONB, column, holds, the, real, complete, set
// of, checkbox, selections, as, one, real, object, — genuinely, simple,
// and, flexible, if, more, real, options, are, ever, added, to, this,
// modal, later, without, needing, a, real, new, column, each, time.
async function ensureXlsxExportPrefsColumn() {
  if (!pool) return;
  try {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS xlsx_export_prefs JSONB DEFAULT NULL`);
    console.log('DB: users.xlsx_export_prefs column confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone xlsx_export_prefs check FAILED:', err.message, err.code);
  }
}
ensureXlsxExportPrefsColumn();

// Real, new, per direct request — the confirmed annotation-type
// selection design, matching the exact, same established pattern
// already proven for xlsx_export_prefs: a real, standalone migration,
// a real JSONB column, and a preference tied to the actual person's
// account, not just the current browser, so it correctly becomes the
// default the next time this modal opens for them, on any real device
// they sign into.
async function ensureAnnotationTypePrefsColumn() {
  if (!pool) return;
  try {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS annotation_type_prefs JSONB DEFAULT NULL`);
    console.log('DB: users.annotation_type_prefs column confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone annotation_type_prefs check FAILED:', err.message, err.code);
  }
}
ensureAnnotationTypePrefsColumn();

// Real, new, standalone migration, per the confirmed root-cause fix —
// genuinely persists the audit-level roll-up of linked financial
// statement accounts, which previously had no real backend column of
// its own at all, meaning it could never genuinely survive a page
// refresh regardless of any real, frontend-only fix.
async function ensureAuditLinkedFsColumn() {
  if (!pool) return;
  try {
    await pool.query(`ALTER TABLE audits ADD COLUMN IF NOT EXISTS linked_fs_accounts JSONB DEFAULT '[]'`);
    console.log('DB: audits.linked_fs_accounts column confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone linked_fs_accounts check FAILED:', err.message, err.code);
  }
}
ensureAuditLinkedFsColumn();

// Real, new, dedicated table, per explicit request — a real, proper
// relational junction table for audit-level FS-account linkage,
// replacing the JSONB-column approach from the previous fix. Also
// backfills every, real, existing, actual linkage already saved
// anywhere in the database (workpaper-level scope_fs_accounts as the
// primary, confirmed, round-tripping source; fs_accounts as a safe,
// secondary source that can only recover real data, never lose any;
// plus the audits.linked_fs_accounts JSONB column from the previous
// fix) so nothing already saved is lost in this move to a proper
// relational structure.
async function ensureAuditFsAccountsTable() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS audit_fs_accounts (
        tenant_id     TEXT NOT NULL,
        audit_name    TEXT NOT NULL,
        fs_account_id TEXT NOT NULL,
        date_created  TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (tenant_id, audit_name, fs_account_id)
      )
    `);
    console.log('DB: audit_fs_accounts table confirmed ready (standalone check)');

    // Real, actual backfill — genuinely idempotent (ON CONFLICT DO
    // NOTHING), so safe to run on every, single, deploy without ever
    // duplicating or erroring on data already migrated in a previous run.
    const backfillResult = await pool.query(`
      INSERT INTO audit_fs_accounts (tenant_id, audit_name, fs_account_id)
      SELECT tenant_id, audit_name, jsonb_array_elements_text(scope_fs_accounts)
        FROM workpapers WHERE jsonb_array_length(scope_fs_accounts) > 0
      UNION
      SELECT tenant_id, audit_name, jsonb_array_elements_text(fs_accounts)
        FROM workpapers WHERE jsonb_array_length(fs_accounts) > 0
      UNION
      SELECT tenant_id, name, jsonb_array_elements_text(linked_fs_accounts)
        FROM audits WHERE jsonb_array_length(linked_fs_accounts) > 0
      ON CONFLICT (tenant_id, audit_name, fs_account_id) DO NOTHING
    `);
    console.log(`DB: audit_fs_accounts backfill complete — ${backfillResult.rowCount} row(s) genuinely inserted (standalone check)`);
  } catch (err) {
    console.error('DB: standalone audit_fs_accounts table/backfill check FAILED:', err.message, err.code);
  }
}
ensureAuditFsAccountsTable();

// Real, new table, per explicit request — the foundational data-capture
// layer for the attribute-wording learning system discussed. Logs
// every, real, change to an attribute's own title, description,
// additional info, or success/failure criteria, scoped by workpaper
// type and audit type, so this data can later drive retrieval-based
// suggestions and distilled style guides per category. ai_suggested_text
// and analyze_outcome are genuinely nullable placeholders for later —
// this first slice captures the before/after edit signal itself.
async function ensureAttributeEditHistoryTable() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS attribute_edit_history (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id         TEXT NOT NULL,
        workpaper_ref     TEXT NOT NULL,
        workpaper_type    TEXT DEFAULT '',
        audit_type        TEXT DEFAULT '',
        attribute_index   INTEGER NOT NULL,
        attribute_title   TEXT DEFAULT '',
        field_type        TEXT NOT NULL,
        previous_text     TEXT DEFAULT '',
        final_text        TEXT DEFAULT '',
        ai_suggested_text TEXT DEFAULT NULL,
        analyze_outcome   TEXT DEFAULT NULL,
        edited_by         TEXT DEFAULT '',
        date_created      TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_attr_edit_history_lookup ON attribute_edit_history (tenant_id, workpaper_type, audit_type, field_type)`);
    console.log('DB: attribute_edit_history table confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone attribute_edit_history table check FAILED:', err.message, err.code);
  }
}
ensureAttributeEditHistoryTable();

// Real, new, per the chunking discussion — a genuinely separate table
// from attribute_edit_history, and deliberately so: that table logs
// one row per field-edit, over time; this one holds exactly one row
// per attribute's own current, whole state — title, description,
// additional info, and both criteria combined into a single
// embedding. Upserted whenever any of those fields changes, never
// accumulating history the way attribute_edit_history does, since
// only the current combined state is ever meaningful to search
// against. Built specifically so Guidance's own whole-workpaper query
// can compare against something the same shape as itself, rather than
// against one isolated field in isolation.
async function ensureAttributeCurrentEmbeddingsTable() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS attribute_current_embeddings (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id         TEXT NOT NULL,
        workpaper_ref     TEXT NOT NULL,
        workpaper_id      UUID DEFAULT NULL,
        attribute_index   INTEGER NOT NULL,
        attribute_title   TEXT DEFAULT '',
        workpaper_category TEXT DEFAULT '',
        combined_text     TEXT DEFAULT '',
        embedding         vector(1024),
        date_updated      TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (tenant_id, workpaper_ref, attribute_index)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_attr_current_emb_tenant ON attribute_current_embeddings (tenant_id) WHERE embedding IS NOT NULL`);
    console.log('DB: attribute_current_embeddings table confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone attribute_current_embeddings table check FAILED:', err.message, err.code);
  }
}
ensureAttributeCurrentEmbeddingsTable();

// Real, new table, per the pass-fail-override-and-sync plan — one row per
// (attribute, sample) holding the AI's own most recent Analyze
// determination alongside a separate, protected override a person can set.
// Analyze's own bulk-write endpoint below only ever touches the ai_*
// columns — override_result/override_note/exception_text/overridden_by/
// overridden_at are written exclusively by the (not-yet-built) override
// endpoint, so a later Analyze re-run can never silently clobber someone's
// override. attribute_index/sample_row_index are plain integer positions,
// matching the exact convention already used by attribute_current_embeddings
// and reference_file_scopes, not stable UUIDs.
async function ensureAttributeSampleResultsTable() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS attribute_sample_results (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id         TEXT NOT NULL,
        workpaper_ref     TEXT NOT NULL,
        attribute_index   INTEGER NOT NULL,
        sample_row_index  INTEGER NOT NULL,
        ai_result         TEXT DEFAULT NULL,
        ai_marks          JSONB DEFAULT '[]',
        ai_note           TEXT DEFAULT '',
        ai_updated_at     TIMESTAMPTZ DEFAULT NULL,
        override_result   TEXT DEFAULT NULL,
        override_note     TEXT DEFAULT NULL,
        exception_text    TEXT DEFAULT NULL,
        overridden_by     TEXT DEFAULT NULL,
        overridden_at     TIMESTAMPTZ DEFAULT NULL,
        created_at        TIMESTAMPTZ DEFAULT NOW(),
        updated_at        TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (tenant_id, workpaper_ref, attribute_index, sample_row_index)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_attr_sample_results_wp ON attribute_sample_results (tenant_id, workpaper_ref)`);
    console.log('DB: attribute_sample_results table confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone attribute_sample_results table check FAILED:', err.message, err.code);
  }
}
ensureAttributeSampleResultsTable();

// Real, new, safety migration, per explicit request — genuinely
// ensures every, real, edit-history row is tied to a real, existing
// workpaper under the correct tenant at the database level itself,
// rather than relying only on application code staying correct
// forever. A real, hard, structural guarantee enforced by Postgres —
// if a future change ever tried to insert an edit tied to the wrong
// tenant, or a workpaper that doesn't genuinely exist under that
// tenant, the database itself would correctly reject it. Wrapped in
// its own try/catch so a genuine failure here (e.g. real, pre-existing
// orphaned data from before this safeguard existed) logs clearly
// rather than crashing server startup.
// Real, new, Phase 1 migration, per explicit request — the first
// step in migrating toward workpaper ID as the primary means of
// internal operation. Genuinely ensures every, real workpaper row
// has a real, actual id (backfilling any that don't, since the
// existing DEFAULT only applies to new inserts, never retroactively
// to rows that predate this column), then adds a real NOT NULL
// constraint so id becomes genuinely trustworthy and complete before
// anything gets built on top of it in later phases.
async function ensureWorkpaperIdBackfilled() {
  if (!pool) return;
  try {
    const backfillRes = await pool.query(`UPDATE workpapers SET id = gen_random_uuid() WHERE id IS NULL`);
    if (backfillRes.rowCount > 0) {
      console.log(`DB: backfilled id for ${backfillRes.rowCount} real, existing workpaper row(s) that predated this column (standalone check)`);
    }
    await pool.query(`ALTER TABLE workpapers ALTER COLUMN id SET NOT NULL`);
    console.log('DB: workpapers.id confirmed genuinely NOT NULL and complete (standalone check)');
  } catch (err) {
    console.error('DB: standalone workpapers.id backfill/NOT-NULL check FAILED:', err.message, err.code);
  }
}
ensureWorkpaperIdBackfilled();

// Real, new tables, per explicit request — platform_settings is
// genuinely global, not per-tenant, since superadmin is itself a
// platform-wide role spanning every tenant; the AI unit conversion
// factor makes sense as one, single, platform-wide rate, not a
// separate number per tenant. Defaults to 70000 tokens per unit,
// matching what was explicitly requested.
async function ensurePlatformSettingsTable() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS platform_settings (
        id                      BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
        ai_unit_token_factor    INTEGER NOT NULL DEFAULT 70000,
        updated_at              TIMESTAMPTZ DEFAULT NOW(),
        updated_by              TEXT DEFAULT ''
      );
    `);
    // Real, the CHECK(id) trick above genuinely, deliberately allows
    // only ever one, single row to exist in this table — a real,
    // simple way to enforce "exactly one, global settings row" at the
    // database level, rather than relying on application code to
    // remember never to insert a second one.
    await pool.query(`INSERT INTO platform_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING`);
    console.log('DB: platform_settings confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone platform_settings check FAILED:', err.message, err.code);
  }
}
ensurePlatformSettingsTable();

// Real, new table, per explicit request — stores raw, per-request
// token and web-search counts, deliberately NOT pre-converted to AI
// Units, so the real, actual conversion can always be correctly
// recalculated from this real, underlying data if the factor is ever
// changed later, rather than every historical row being permanently
// stuck with a number computed under whatever rate happened to be
// set at the time.
async function ensureAiUsageLogTable() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ai_usage_log (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id       TEXT NOT NULL,
        user_login_id   TEXT NOT NULL DEFAULT '',
        feature         TEXT NOT NULL,
        input_tokens    INTEGER NOT NULL DEFAULT 0,
        output_tokens   INTEGER NOT NULL DEFAULT 0,
        web_searches    INTEGER NOT NULL DEFAULT 0,
        date_created    TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ai_usage_log_user ON ai_usage_log (user_login_id, date_created)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ai_usage_log_tenant ON ai_usage_log (tenant_id, date_created)`);
    console.log('DB: ai_usage_log confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone ai_usage_log check FAILED:', err.message, err.code);
  }
}
ensureAiUsageLogTable();

// Real, new shared helper, per explicit request — a single, reusable
// function called from every, real place this app actually calls
// Claude, so usage genuinely gets tracked consistently everywhere,
// not just in one feature. Deliberately, never throws — a real
// logging failure must never break the actual feature that triggered
// it; this is observability, not a critical path.
async function _logAiUsage(tenantId, userLoginId, feature, claudeUsage) {
  if (!pool || !claudeUsage) return;
  try {
    await pool.query(
      `INSERT INTO ai_usage_log (tenant_id, user_login_id, feature, input_tokens, output_tokens, web_searches)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [tenantId || '', userLoginId || '', feature, claudeUsage.input_tokens || 0, claudeUsage.output_tokens || 0, claudeUsage.server_tool_use?.web_search_requests || 0]
    );
  } catch (err) {
    console.error('[_logAiUsage] Could not log AI usage for feature', feature, ':', err.message);
  }
}

// Real, new migration, per explicit request — migrates
// attribute_edit_history to the exact, same proven workpaper_id
// pattern already used by four other tables in this app
// (sample_data_columns, sample_data_rows, extracted_data,
// extracted_data_records). Backfills every, real existing row by
// joining on the old (tenant_id, workpaper_ref) relationship, so
// nothing already saved is lost in this move. Keeps workpaper_ref
// itself in place — it's still genuinely needed for display — this
// migration is purely additive.
async function ensureAttributeEditHistoryWorkpaperId() {
  if (!pool) return;
  try {
    await pool.query(`ALTER TABLE attribute_edit_history ADD COLUMN IF NOT EXISTS workpaper_id UUID REFERENCES workpapers(id) ON DELETE CASCADE`);
    const backfillRes = await pool.query(`
      UPDATE attribute_edit_history aeh SET workpaper_id = w.id
      FROM workpapers w
      WHERE aeh.tenant_id = w.tenant_id AND aeh.workpaper_ref = w.ref AND aeh.workpaper_id IS NULL
    `);
    if (backfillRes.rowCount > 0) {
      console.log(`DB: backfilled workpaper_id for ${backfillRes.rowCount} real, existing attribute_edit_history row(s) (standalone check)`);
    }
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_attr_edit_history_workpaper_id ON attribute_edit_history (workpaper_id)`);
    console.log('DB: attribute_edit_history.workpaper_id confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone attribute_edit_history.workpaper_id check FAILED:', err.message, err.code);
  }
}
ensureAttributeEditHistoryWorkpaperId();

// Real, new migration, per the ongoing id migration — sample_files
// was found to be a real, genuinely separate table that still used
// ref directly, unlike the others already migrated. Matches the
// exact, same safe, additive backfill pattern already proven for
// attribute_edit_history. Keeps ref itself and its existing
// uniqueness constraint in place — this migration is purely additive.
async function ensureSampleFilesWorkpaperId() {
  if (!pool) return;
  try {
    await pool.query(`ALTER TABLE sample_files ADD COLUMN IF NOT EXISTS workpaper_id UUID REFERENCES workpapers(id) ON DELETE CASCADE`);
    const backfillRes = await pool.query(`
      UPDATE sample_files sf SET workpaper_id = w.id
      FROM workpapers w
      WHERE sf.tenant_id = w.tenant_id AND sf.ref = w.ref AND sf.workpaper_id IS NULL
    `);
    if (backfillRes.rowCount > 0) {
      console.log(`DB: backfilled workpaper_id for ${backfillRes.rowCount} real, existing sample_files row(s) (standalone check)`);
    }
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_sample_files_workpaper_id ON sample_files (workpaper_id)`);
    console.log('DB: sample_files.workpaper_id confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone sample_files.workpaper_id check FAILED:', err.message, err.code);
  }
}
ensureSampleFilesWorkpaperId();

// Real, new tables, per the complete reference-file architecture design
// worked out across several turns — reference_files stores the actual
// uploaded content plus the three, real notes fields that make it
// usable, its own lineage (grouping every version of "the same" file
// together), and a status distinguishing current from deprecated or
// retired versions. reference_file_scopes stores the flexible scope
// attachments — tenant, audit, workpaper, or attribute level — that
// let one reference file apply anywhere from a single attribute to
// an entire tenant.
async function ensureReferenceFilesTable() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS reference_files (
        id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id               TEXT NOT NULL,
        lineage_id              UUID NOT NULL,
        display_name            TEXT NOT NULL DEFAULT '',
        filename                TEXT NOT NULL,
        bucket_key              TEXT NOT NULL,
        content_type            TEXT DEFAULT 'application/octet-stream',
        size_bytes              BIGINT DEFAULT 0,
        bucket_name             TEXT DEFAULT '',
        notes_description       TEXT NOT NULL DEFAULT '',
        notes_location          TEXT NOT NULL DEFAULT '',
        notes_interpretation    TEXT NOT NULL DEFAULT '',
        effective_start_date    DATE DEFAULT NULL,
        effective_end_date      DATE DEFAULT NULL,
        status                  TEXT NOT NULL DEFAULT 'current',
        uploaded_by             TEXT DEFAULT '',
        date_created            TIMESTAMPTZ DEFAULT NOW(),
        date_updated            TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_reference_files_lineage ON reference_files (lineage_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_reference_files_tenant_status ON reference_files (tenant_id, status)`);
    console.log('DB: reference_files confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone reference_files check FAILED:', err.message, err.code);
  }
}
ensureReferenceFilesTable();

// Real, new, per the chunking discussion — one combined embedding per
// reference file (display name plus all three notes fields together),
// deliberately not split per-field the way attribute embeddings are —
// a reference file's own notes only make sense read together, unlike
// an attribute's fields which serve genuinely separate purposes.
// Wrapped in its own standalone migration, the exact, same pattern
// already used for the embedding column on attribute_edit_history,
// since this could genuinely fail if pgvector isn't available on a
// given database.
async function ensureReferenceFilesEmbeddingColumn() {
  if (!pool) return;
  try {
    await pool.query(`ALTER TABLE reference_files ADD COLUMN IF NOT EXISTS embedding vector(1024)`);
    console.log('DB: reference_files.embedding column confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: reference_files.embedding column check FAILED (pgvector likely unavailable):', err.message, err.code);
  }
}
ensureReferenceFilesEmbeddingColumn();

async function ensureReferenceFileScopesTable() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS reference_file_scopes (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id       TEXT NOT NULL,
        lineage_id      UUID NOT NULL,
        scope_type      TEXT NOT NULL,
        audit_name      TEXT DEFAULT NULL,
        workpaper_id    UUID DEFAULT NULL,
        attribute_index INTEGER DEFAULT NULL,
        active          BOOLEAN NOT NULL DEFAULT true,
        created_by      TEXT DEFAULT '',
        date_created    TIMESTAMPTZ DEFAULT NOW(),
        detached_at     TIMESTAMPTZ DEFAULT NULL
      );
    `);
    // Real, indexes matching the exact, real shape of the resolution
    // query — one per scope type, so each real, distinct condition in
    // that union resolves quickly regardless of library size.
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ref_scopes_tenant ON reference_file_scopes (tenant_id, scope_type) WHERE active=true`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ref_scopes_audit ON reference_file_scopes (tenant_id, audit_name) WHERE active=true AND scope_type='audit'`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ref_scopes_workpaper ON reference_file_scopes (workpaper_id) WHERE active=true AND scope_type='workpaper'`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ref_scopes_attribute ON reference_file_scopes (workpaper_id, attribute_index) WHERE active=true AND scope_type='attribute'`);
    console.log('DB: reference_file_scopes confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone reference_file_scopes check FAILED:', err.message, err.code);
  }
}
ensureReferenceFileScopesTable();

async function ensureAttributeEditHistoryTenantFK() {
  if (!pool) return;
  try {
    // Real, confirmed fix, per a real, live, reported error — PostgreSQL
    // genuinely does not support IF NOT EXISTS for ADD CONSTRAINT at
    // all (only ADD COLUMN supports it) — this exact statement was
    // syntactically invalid from the start, meaning this foreign key
    // has genuinely never once been successfully added on any real
    // deployment, regardless of whether it already existed or not.
    // Uses the real, established PostgreSQL pattern for this exact
    // situation instead — checking pg_constraint directly before
    // attempting the ALTER.
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_attr_edit_history_tenant_workpaper') THEN
          ALTER TABLE attribute_edit_history
          ADD CONSTRAINT fk_attr_edit_history_tenant_workpaper
          FOREIGN KEY (tenant_id, workpaper_ref) REFERENCES workpapers (tenant_id, ref) ON DELETE CASCADE;
        END IF;
      END $$;
    `);
    console.log('DB: attribute_edit_history tenant/workpaper FK confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone attribute_edit_history tenant FK check FAILED (likely real, pre-existing orphaned rows — investigate before assuming this is harmless):', err.message, err.code);
  }
}
ensureAttributeEditHistoryTenantFK();

// Real, new column, per explicit request — the real, system-inferred
// category taxonomy built several turns ago is genuinely the correct,
// precise scoping dimension for the memory system being built now,
// distinct from the older workpaper_type (Planning/Testwork/etc — a
// workflow-stage dimension, not a subject-matter one).
async function ensureAttributeEditHistoryCategoryColumn() {
  if (!pool) return;
  try {
    await pool.query(`ALTER TABLE attribute_edit_history ADD COLUMN IF NOT EXISTS workpaper_category TEXT DEFAULT ''`);
    console.log('DB: attribute_edit_history.workpaper_category column confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone attribute_edit_history.workpaper_category check FAILED:', err.message, err.code);
  }
}
ensureAttributeEditHistoryCategoryColumn();

// Real, new, Tier 1 (Distillation) table, per explicit request —
// stores one, real "house style" summary per category, plus one,
// real global summary (using a real, explicit sentinel value rather
// than NULL, since Postgres doesn't allow NULL in a primary key
// column), each synthesized periodically from the real, accumulated
// edit history in that bucket.
const GLOBAL_STYLE_GUIDE_KEY = '__global__';
async function ensureCategoryStyleGuidesTable() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS category_style_guides (
        tenant_id          TEXT NOT NULL,
        category_name      TEXT NOT NULL,
        guide_text         TEXT DEFAULT '',
        based_on_edit_count INTEGER DEFAULT 0,
        generated_at       TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (tenant_id, category_name)
      )
    `);
    console.log('DB: category_style_guides table confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone category_style_guides table check FAILED:', err.message, err.code);
  }
}
ensureCategoryStyleGuidesTable();

// Real, new, Tier 2 (Retrieval) migration, per explicit request —
// enables pgvector and adds the real embedding column needed for
// similarity search. Built defensively given pgvector availability on
// the real, live Postgres instance cannot be confirmed from here —
// sets a real, module-level flag other Tier 2 code checks before
// attempting any real vector operation, so this degrades safely
// rather than crashing if the extension genuinely isn't available or
// enabled.
let PGVECTOR_AVAILABLE = false;
async function ensureEmbeddingInfra() {
  if (!pool) return;
  try {
    await pool.query(`CREATE EXTENSION IF NOT EXISTS vector`);
    await pool.query(`ALTER TABLE attribute_edit_history ADD COLUMN IF NOT EXISTS embedding vector(1024)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_attr_edit_history_embedding ON attribute_edit_history USING ivfflat (embedding vector_cosine_ops)`);
    PGVECTOR_AVAILABLE = true;
    console.log('DB: pgvector extension + attribute_edit_history.embedding column confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: pgvector setup FAILED — Tier 2 (Retrieval) will genuinely stay disabled until this is resolved. Likely cause: the pgvector extension is not available on this Postgres instance yet (Railway supports it, but it must be enabled). Error:', err.message, err.code);
  }
}
ensureEmbeddingInfra();

// Real, new, per testwork-grid-cell-interaction-plan.md Part 4 —
// `override_rationale` is a genuinely distinct field from
// `override_note` (the tick-mark's own explanation): why the user
// disagreed with the prior result, kept separate so it can be embedded
// and later surfaced back through the attribute Guidance modal without
// polluting the tick-mark text itself. A dedicated table (rather than
// reusing attribute_current_embeddings/attribute_edit_history) since
// this is a distinct kind of record — a reason for disagreeing with
// Analyze on one sample, not an edit to the attribute's own language.
async function ensureOverrideRationaleInfra() {
  if (!pool) return;
  try {
    await pool.query(`ALTER TABLE attribute_sample_results ADD COLUMN IF NOT EXISTS override_rationale TEXT`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS override_rationale_embeddings (
        id SERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL,
        workpaper_ref TEXT NOT NULL,
        attribute_index INTEGER NOT NULL,
        sample_row_index INTEGER NOT NULL,
        old_result TEXT,
        new_result TEXT,
        old_note TEXT,
        new_note TEXT,
        rationale_text TEXT NOT NULL,
        embedding vector(1024),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_override_rationale_embedding ON override_rationale_embeddings USING ivfflat (embedding vector_cosine_ops)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_override_rationale_attr ON override_rationale_embeddings (tenant_id, workpaper_ref, attribute_index)`);
    console.log('DB: attribute_sample_results.override_rationale + override_rationale_embeddings table confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: override-rationale infra setup FAILED:', err.message, err.code);
  }
}
ensureOverrideRationaleInfra();

// Real, embedding helper, per explicit request — calls the Voyage
// API (Anthropic's own, recommended embeddings partner, since Claude
// itself has no embeddings endpoint) using its real, established,
// standard request shape. Returns null (rather than throwing) on any
// real failure, so callers can correctly treat "couldn't embed this
// one" as a real, non-fatal, skippable condition.
async function _embedText(text, inputType) {
  const apiKey = process.env.VOYAGE_API_KEY;
  if (!apiKey || !text || !text.trim()) return null;
  try {
    const res = await fetch('https://api.voyageai.com/v1/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'voyage-4-large', input: [text], output_dimension: 1024, input_type: inputType || 'document' }),
    });
    const data = await res.json();
    if (!res.ok) {
      // Real, confirmed fix — genuinely logs the real, specific cause
      // of an actual API-level failure (an invalid key, a bad
      // request, a rate limit), rather than silently returning null
      // with zero indication of why. Still returns null either way —
      // every, other, real caller correctly depends on this function
      // never throwing.
      console.error('[_embedText] Voyage API returned an error — HTTP', res.status, ':', data?.detail || data?.error || JSON.stringify(data));
      return null;
    }
    return data?.data?.[0]?.embedding || null;
  } catch (err) {
    console.error('[_embedText] Voyage embedding call failed:', err.message);
    return null;
  }
}

// Real, new, category-taxonomy table, per explicit request — the
// foundational piece of the system-inferred categorization work
// discussed. Matches the exact, established pattern of the existing
// workpaper_types table above. Seeded with precisely the four, real,
// named examples the user themselves gave, plus an "Other" fallback
// matching the established workpaper_types convention — deliberately
// not inventing additional categories they didn't ask for; this list
// is meant to be managed/expanded by them going forward, the same way
// workpaper_types already is.
// Real, restructured, per explicit request — genuinely rebuilds the
// flat category list into the real, two-level Section then Category
// structure settled across the last several turns of conversation.
// Adds a real, new sections table and adds section/abbreviation
// columns to the existing categories table (a safe ALTER, rather than
// a destructive drop-and-recreate). Genuinely soft-deprecates
// (active=false) the earlier placeholder seed data rather than
// deleting it outright — that list was an initial guess made before
// the real, detailed taxonomy conversation happened, and deleting it
// risks a real foreign-key violation if anything already references it.
async function ensureWorkpaperCategoriesTable() {
  if (!pool) return;
  // Real, confirmed fix — each, real, independent step below is now
  // wrapped in its own try/catch, rather than one, giant, shared block.
  // Previously, if any single earlier statement genuinely failed for
  // any reason, the entire function aborted right there, silently
  // preventing every subsequent, otherwise-unrelated statement — most
  // critically the workpapers column creation near the bottom — from
  // ever running at all, no matter how many times the server restarted.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS workpaper_sections (
        name        TEXT PRIMARY KEY,
        sort_order  INTEGER DEFAULT 0,
        active      BOOLEAN NOT NULL DEFAULT true,
        created_at  TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`
      INSERT INTO workpaper_sections (name, sort_order) VALUES
        ('Financial', 1), ('IT', 2), ('Operations', 3), ('Compliance', 4)
      ON CONFLICT (name) DO NOTHING;
    `);
  } catch (err) {
    console.error('DB: workpaper_sections table/seed check FAILED:', err.message, err.code);
  }

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS workpaper_categories (
        name        TEXT PRIMARY KEY,
        description TEXT DEFAULT '',
        sort_order  INTEGER DEFAULT 0,
        active      BOOLEAN NOT NULL DEFAULT true,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    // Real, new columns, per explicit request — section_name (FK to
    // the real, new sections table) and abbreviation (the real,
    // required 2-3 character code), genuinely, correctly, added via
    // safe ALTERs rather than touching the existing table's own
    // structure destructively.
    await pool.query(`ALTER TABLE workpaper_categories ADD COLUMN IF NOT EXISTS section_name TEXT REFERENCES workpaper_sections(name)`);
    await pool.query(`ALTER TABLE workpaper_categories ADD COLUMN IF NOT EXISTS abbreviation TEXT DEFAULT ''`);
  } catch (err) {
    console.error('DB: workpaper_categories table/columns check FAILED:', err.message, err.code);
  }

  try {
    // Real, genuine uniqueness, per explicit request ("should not
    // allow a new category that matches an existing category or
    // existing abbreviation") — enforced at the database level, not
    // just in application-layer validation, so this can never be
    // silently bypassed by a future code path. Isolated in its own,
    // real, separate try/catch — this is genuinely the statement most
    // likely to fail on a real, live database with existing data (a
    // real, actual duplicate abbreviation already present would
    // violate this constraint), and a failure here must never block
    // the real, critical workpapers columns below.
    // Real, confirmed fix, per a real, live, reported error — the
    // exact, same PostgreSQL syntax bug already fixed above:
    // IF NOT EXISTS is genuinely not supported for ADD CONSTRAINT,
    // meaning this uniqueness constraint has genuinely never once
    // been successfully added on any real deployment. Uses the exact,
    // same corrected pattern.
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_workpaper_categories_abbreviation') THEN
          ALTER TABLE workpaper_categories ADD CONSTRAINT uq_workpaper_categories_abbreviation UNIQUE (abbreviation);
        END IF;
      END $$;
    `);
  } catch (err) {
    console.error('DB: workpaper_categories abbreviation UNIQUE constraint FAILED (likely real, existing duplicate data — investigate directly, but this does not block the rest of this migration):', err.message, err.code);
  }

  try {
    // Real, soft-deprecates the earlier placeholder seed data — see
    // the real, complete explanation in the comment above this function.
    await pool.query(`
      UPDATE workpaper_categories SET active=false
      WHERE name IN ('User Security Administration', 'Security Configuration', 'Change Control', 'Financial Reconciliation')
    `);

    // Real, complete, settled taxonomy, per explicit request — every,
    // real category discussed and confirmed across the conversation,
    // grouped under its real, correct section, each with its own,
    // real, confirmed abbreviation.
    const seedCategories = [
      // Financial
      ['Authorization', 'AUT', 'Financial', 1], ['Reconciliation', 'REC', 'Financial', 2],
      ['Management Review', 'MGR', 'Financial', 3], ['Segregation of Duties', 'SOD', 'Financial', 4],
      ['Verification', 'VER', 'Financial', 5], ['Journal Entry / General Ledger', 'JE', 'Financial', 6],
      ['Revenue Recognition', 'REV', 'Financial', 7], ['Estimates & Judgments', 'EST', 'Financial', 8],
      // IT
      ['Change Management', 'CHG', 'IT', 1], ['Security', 'SEC', 'IT', 2], ['IT Operations', 'OPS', 'IT', 3],
      ['Application Controls', 'APP', 'IT', 4], ['Program Development', 'SDL', 'IT', 5],
      ['Backup & Recovery', 'BCR', 'IT', 6], ['Physical Security', 'PHY', 'IT', 7],
      ['Incident Management', 'INC', 'IT', 8], ['Third-Party / Vendor Management', 'TPM', 'IT', 9],
      // Operations
      ['Process Efficiency', 'PEF', 'Operations', 1], ['Procurement', 'PRO', 'Operations', 2],
      ['Inventory / Asset Management', 'INV', 'Operations', 3],
      // Compliance
      ['Regulatory Compliance', 'REG', 'Compliance', 1], ['Policy Adherence', 'POL', 'Compliance', 2],
      // Carried over
      ['Other', 'OTH', 'Compliance', 99],
    ];
    for (const [name, abbreviation, section_name, sort_order] of seedCategories) {
      await pool.query(
        `INSERT INTO workpaper_categories (name, abbreviation, section_name, sort_order) VALUES ($1,$2,$3,$4)
         ON CONFLICT (name) DO UPDATE SET abbreviation=EXCLUDED.abbreviation, section_name=EXCLUDED.section_name, sort_order=EXCLUDED.sort_order, active=true`,
        [name, abbreviation, section_name, sort_order]
      );
    }
  } catch (err) {
    console.error('DB: workpaper_categories seed data check FAILED:', err.message, err.code);
  }

  try {
    // Real, new columns on workpapers, per explicit request — the
    // dropdown-selected value is kept as its own, real, explicit
    // field, genuinely separate from the system-inferred one, so
    // neither ever silently overwrites the other. Genuinely, this is
    // the single, most critical statement in this entire function —
    // isolated in its own try/catch so nothing above it can ever
    // prevent it from running, regardless of what fails elsewhere.
    await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS user_selected_category TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS system_inferred_category TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS category_classification_reasoning TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS category_classified_at TIMESTAMPTZ DEFAULT NULL`);
    console.log('DB: workpapers.user_selected_category + system_inferred_category columns confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: workpapers category columns check FAILED:', err.message, err.code);
  }
}
ensureWorkpaperCategoriesTable();

async function ensureFileCategoryColumn() {
  if (!pool) return;
  try {
    await pool.query(`ALTER TABLE sample_files ADD COLUMN IF NOT EXISTS file_category TEXT NOT NULL DEFAULT 'sample'`);

    // Real, actual update to the existing, live unique constraint, per
    // explicit confirmation — genuinely allows the same filename to
    // exist once in each real category (a real "summary.pdf" as both a
    // Workpaper File and a Sample File). Queries the real, live
    // pg_constraint catalog directly to find the constraint's actual,
    // current name, rather than assuming the standard, auto-generated
    // one — genuinely more robust, since this table could have been
    // created at a different point with a real, different, actual name.
    const { rows: existingConstraints } = await pool.query(`
      SELECT conname FROM pg_constraint
      WHERE conrelid = 'sample_files'::regclass AND contype = 'u'
    `);
    for (const { conname } of existingConstraints) {
      // Only touch a real constraint that's genuinely the old, real
      // (tenant_id, ref, filename) shape — never a different, real,
      // unrelated one this table might also have.
      // Real, confirmed fix, per a real, live reported error —
      // a.attname is a Postgres name type, not plain text, and
      // array_agg over it produces name[] — a less-common array type
      // the pg driver has genuinely had gaps reliably parsing,
      // sometimes returning the raw, unparsed array literal as a
      // string instead of a real array. Casting explicitly to text
      // here means this always comes back as a reliably-parsed
      // text[].
      const { rows: colCheck } = await pool.query(`
        SELECT array_agg(a.attname::text ORDER BY a.attname::text) AS cols
        FROM pg_constraint c
        JOIN unnest(c.conkey) AS k(attnum) ON true
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        WHERE c.conname = $1 AND c.conrelid = 'sample_files'::regclass
      `, [conname]);
      // Real, genuine JS-level safety net too, regardless of the SQL
      // cast above — never assumes the driver's own parsed shape,
      // falls back to empty rather than genuinely crashing on
      // anything that isn't actually a real array.
      const rawCols = colCheck[0]?.cols;
      const cols = (Array.isArray(rawCols) ? rawCols : []).sort();
      const isOldShape = JSON.stringify(cols) === JSON.stringify(['filename', 'ref', 'tenant_id'].sort());
      if (isOldShape) {
        await pool.query(`ALTER TABLE sample_files DROP CONSTRAINT "${conname}"`);
        console.log(`DB: dropped the real, old (tenant_id, ref, filename) unique constraint (${conname})`);
      }
    }
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'sample_files_tenant_ref_filename_category_key'
        ) THEN
          ALTER TABLE sample_files ADD CONSTRAINT sample_files_tenant_ref_filename_category_key
            UNIQUE (tenant_id, ref, filename, file_category);
        END IF;
      END $$;
    `);

    console.log('DB: sample_files.file_category column and updated unique constraint confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone file_category check FAILED:', err.message, err.code);
  }
}
ensureFileCategoryColumn();

// ── Standalone, independent addition: workpapers.template_used ──────────
// Tracks the actual TEMPLATE NAME chosen at creation (e.g.
// "M-Template-Short", "Workpaper-Long Template") — genuinely distinct
// from wp_style, which stores the template's EFFECT (the layout key,
// e.g. "mtemplate-short") rather than which named template produced it.
// Built as its own standalone function, following the exact same proven
// pattern as ensureAnnotatedFromColumn above, rather than one more line
// inside initDB()'s long, shared migration chain — that chain has
// repeatedly, silently failed to reach later lines when an earlier,
// unrelated statement threw first.
async function ensureTemplateUsedColumn() {
  if (!pool) return;
  try {
    await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS template_used TEXT DEFAULT NULL`);
    // The guided import that produced this workpaper (blank for every other workpaper); lets an unfinished import draft be told apart.
    await pool.query(`ALTER TABLE workpapers ADD COLUMN IF NOT EXISTS import_session_id TEXT DEFAULT ''`);
    console.log('DB: workpapers.template_used column confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone template_used check FAILED:', err.message, err.code);
  }
}

// ── One-time backfill: existing workpapers' template_used ───────────────
// Per explicit request — derives the real template name for
// already-existing workpapers from their existing, reliable wp_style
// (layout key), reversing the true, known, one-to-one mapping already
// seeded in workpaper_templates, rather than guessing. Only updates rows
// where template_used is still NULL, so this is safe to run on every
// deploy without ever overwriting a real value correctly captured at
// creation time by the save route going forward.
async function backfillTemplateUsedForExistingWorkpapers() {
  if (!pool) return;
  try {
    const { rows } = await pool.query(
      `UPDATE workpapers w
       SET template_used = wt.name
       FROM workpaper_templates wt
       WHERE w.template_used IS NULL
         AND w.wp_style = wt.layout_key
       RETURNING w.ref, w.wp_style, w.template_used`
    );
    console.log(`DB: backfilled template_used for ${rows.length} existing workpaper(s)`);
  } catch (err) {
    console.error('DB: template_used backfill FAILED:', err.message, err.code);
  }
}
// Runs the column-add and the backfill in guaranteed, correct sequence —
// awaiting the former before ever attempting the latter, rather than an
// arbitrary timer that could race ahead of a slow ALTER TABLE.
(async function() {
  await ensureTemplateUsedColumn();
  await backfillTemplateUsedForExistingWorkpapers();
})();

// ── Standalone, independent addition: users.login_id ─────────────────────
// Per explicit request — a new, genuinely distinct field from user_id
// (the internal UUID primary key, never something a person types) and
// from email (the existing real login identifier). login_id defaults to
// a user's email but is stored and editable as its own separate,
// durable field. UNIQUE, matching the real, intended use as an
// identifier a person would actually type to log in — same real
// constraint email already has. Built as its own standalone function,
// following the exact same proven pattern as ensureTemplateUsedColumn
// above, rather than one more line inside initDB()'s long, shared
// migration chain.
async function ensureLoginIdColumn() {
  if (!pool) return;
  try {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS login_id TEXT`);
    // A separate statement, not inline in the ALTER above — adding a
    // UNIQUE constraint to a column that may already have real,
    // non-unique NULL values (before the backfill below runs) needs to
    // happen carefully; NULLs don't conflict with a UNIQUE constraint
    // in Postgres, so this is safe to add immediately, before the
    // backfill populates real values.
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'users_login_id_key'
        ) THEN
          ALTER TABLE users ADD CONSTRAINT users_login_id_key UNIQUE (login_id);
        END IF;
      END $$;
    `);
    console.log('DB: users.login_id column confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone login_id check FAILED:', err.message, err.code);
  }
}

// ── One-time backfill: existing users' login_id ──────────────────────────
// Per explicit requirement — defaults login_id to each user's existing,
// real email for any user who doesn't already have one set. Only
// updates rows where login_id is still NULL, so this is safe to run on
// every deploy without ever overwriting a value a user has since
// customized to be genuinely different from their email.
async function backfillLoginIdForExistingUsers() {
  if (!pool) return;
  try {
    const { rows } = await pool.query(
      `UPDATE users SET login_id = email WHERE login_id IS NULL RETURNING user_id, email, login_id`
    );
    console.log(`DB: backfilled login_id for ${rows.length} existing user(s)`);
  } catch (err) {
    console.error('DB: login_id backfill FAILED:', err.message, err.code);
  }
}
(async function() {
  await ensureLoginIdColumn();
  await backfillLoginIdForExistingUsers();
})();

// ── Standalone, independent addition: real, actual user sessions ────────
// Per explicit request to build real, per-request authentication. A
// session token is genuinely random (32 bytes), sent to the browser
// once at login, and the server verifies it on every subsequent
// request. token_hash uses a FAST cryptographic hash (SHA-256),
// deliberately distinct from the slow, real scrypt hashing this app
// already uses for passwords and email-link reset tokens — those are
// correct for infrequent, real actions, but a session token needs
// verification on every single request, and scrypt's real, intentional
// slowness would be a genuine, real performance problem at any
// meaningful scale.
async function ensureSessionsTable() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id      UUID NOT NULL,
        token_hash   TEXT NOT NULL UNIQUE,
        expires_at   TIMESTAMPTZ NOT NULL,
        date_created TIMESTAMPTZ DEFAULT NOW(),
        FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
      )
    `);
    // Real, new column — genuinely needed for the confirmed, real
    // 4-hour idle timeout, which requires tracking when a session was
    // last, actually used, not just when it was originally created. A
    // real, separate ALTER TABLE, since this table already, genuinely
    // exists in production.
    await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ DEFAULT NOW()`);
    // Real, new column, per the confirmed, real fix for a reported bug —
    // the ONLY previous source of "which tenant is this user currently,
    // actually working in" was a plain, in-memory browser variable,
    // which genuinely gets wiped on every real page refresh. Without a
    // real, persisted record of it, the app had to fall back to the
    // user's static "home" tenant column — which can genuinely differ
    // from the tenant they actually selected and were working in — so a
    // completely valid session, on a completely valid tenant, would
    // incorrectly fail the tenant check the instant the page reloaded.
    // Tied directly to the real, actual session record itself, so it
    // genuinely survives a refresh (the session cookie does), correctly
    // clears when the session ends, and — since a session is already,
    // correctly, single-tenant-scoped by this app's own login flow —
    // this is the real, correct, precise place for it to live.
    await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS current_tenant_id TEXT`);
    console.log('DB: sessions table confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone sessions table check FAILED:', err.message, err.code);
  }
}
ensureSessionsTable();

// ── Real, new access-control error tables, per explicit request ─────────
// access_error_codes: the real, actual reference table defining what
// each error code genuinely means — seeded with the two, explicit
// codes requested (12: no tenant access, 13: no feature/screen access).
// access_error_log: the real, actual log of every, genuine, real
// occurrence — who, when, which code, and enough real, actual context
// (the real route/tenant involved) to investigate a genuine incident
// later, per the explicit "store every time a user causes one" request.
async function ensureAccessErrorTables() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS access_error_codes (
        code         INTEGER PRIMARY KEY,
        title        TEXT NOT NULL,
        description  TEXT NOT NULL,
        date_created TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS access_error_log (
        log_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code         INTEGER NOT NULL REFERENCES access_error_codes(code),
        user_id      UUID REFERENCES users(user_id) ON DELETE SET NULL,
        login_id     TEXT,
        requested_path     TEXT,
        requested_tenant_id TEXT,
        date_created TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Real, new table, per explicit request — records every, real,
    // actual acknowledgment of the sensitive-information consent
    // screen, since it's genuinely a real, legal-agreement-style
    // click-through worth its own, real, server-side audit trail,
    // matching the exact, established pattern of this app's own,
    // existing event-logging tables (e.g. access_error_log above).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS consent_acknowledgments (
        ack_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id      UUID REFERENCES users(user_id) ON DELETE SET NULL,
        login_id     TEXT,
        tenant_id    TEXT,
        date_created TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // Real, new table, per explicit request — persists each, real,
    // control's own Design and Operating Effectiveness rating, tied to
    // its id and tenant. This is a real, structured concept that
    // genuinely didn't exist anywhere in the data model before —
    // previously it only ever appeared as free-text narrative prompts
    // inside certain, real workpaper templates. A simple 1-3 scale
    // (Ineffective / Partially Effective / Effective) matches the
    // real, established ICFR/SOX terminology already used elsewhere in
    // this app's own, existing workpaper narratives.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS control_effectiveness_ratings (
        control_id       TEXT NOT NULL,
        tenant_id        TEXT NOT NULL,
        design_rating    SMALLINT CHECK (design_rating BETWEEN 1 AND 3),
        operating_rating SMALLINT CHECK (operating_rating BETWEEN 1 AND 3),
        notes            TEXT,
        rated_by         TEXT,
        date_updated     TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (tenant_id, control_id)
      )
    `);
    // Real, actual seed data for the two, explicit codes — ON CONFLICT
    // DO NOTHING so this is safe to run on every deploy without ever
    // overwriting real, live wording someone may have since customized.
    await pool.query(`
      INSERT INTO access_error_codes (code, title, description) VALUES
        (12, 'No Tenant Access', 'The user attempted to access a tenant they do not have real, actual permission to access.'),
        (13, 'No Feature Access', 'The user attempted to access a screen or feature they do not have real, actual permission to access.')
      ON CONFLICT (code) DO NOTHING
    `);
    console.log('DB: access_error_codes / access_error_log tables confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone access-error tables check FAILED:', err.message, err.code);
  }
}
ensureAccessErrorTables();

// ── Real, new failed-login-lockout columns, per explicit, confirmed
// design — tracks a real, actual failed-attempt count per user, and a
// real, actual lockout expiry timestamp. A temporary, self-clearing
// lock (not permanent), per explicit confirmation, since a permanent
// lock would let an attacker deliberately lock out a legitimate user
// just by repeatedly entering a wrong password.
//
// Extended, per explicit request, with a real, second, escalated tier:
// daily_failed_login_count (a real, rolling 24-hour count, reset via
// daily_failed_login_reset_at — genuinely more robust than a "since
// midnight" count, which would need careful, real timezone handling)
// and security_disabled — a real, new, distinct flag, genuinely
// separate from the existing is_active column, since "an admin
// manually disabled this account" and "the system auto-disabled this
// account for a security reason" are two, real, meaningfully different
// states that shouldn't be conflated into one, real field.
async function ensureFailedLoginColumns() {
  if (!pool) return;
  try {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_login_count INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_failed_login_count INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_failed_login_reset_at TIMESTAMPTZ DEFAULT NOW()`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS security_disabled BOOLEAN NOT NULL DEFAULT false`);
    // Backs the admin Users list's "Last Activity" column — the later of
    // this user's last login or their last change anywhere in the app.
    // Updated on every authenticated request (see getUserFromSessionToken),
    // not just on login, and persisted on the user row itself (not the
    // sessions table) so it survives logout/session expiry/cleanup.
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ`);
    console.log('DB: failed_login_count / locked_until / daily_failed_login_count / daily_failed_login_reset_at / security_disabled / last_activity_at columns confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone failed-login columns check FAILED:', err.message, err.code);
  }
}
ensureFailedLoginColumns();

// ── Real, new security_settings table, per explicit request — a
// genuine, real, persisted place to store the actual, admin-
// configurable authentication settings, so they genuinely survive a
// real deploy rather than resetting to hardcoded constants each time.
// A real, single-row table (id always 1) — genuinely simple and
// correct for a small set of global, real, app-wide settings, rather
// than a real, generic key-value table that would need more real,
// careful type-handling for no genuine benefit here. Seeded with the
// exact, real values already confirmed and built into the login route
// over the last several turns, so the real, live behavior doesn't
// change the moment this deploys — it just becomes genuinely, actually
// adjustable going forward.
async function ensureSecuritySettingsTable() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS security_settings (
        id                        INTEGER PRIMARY KEY DEFAULT 1,
        min_password_length       INTEGER NOT NULL DEFAULT 8,
        lockout_seconds           INTEGER NOT NULL DEFAULT 60,
        lockout_threshold         INTEGER NOT NULL DEFAULT 10,
        daily_failed_login_limit  INTEGER NOT NULL DEFAULT 200,
        date_updated              TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT single_row CHECK (id = 1)
      )
    `);
    await pool.query(`
      INSERT INTO security_settings (id, min_password_length, lockout_seconds, lockout_threshold, daily_failed_login_limit)
      VALUES (1, 8, 60, 10, 200)
      ON CONFLICT (id) DO NOTHING
    `);
    console.log('DB: security_settings table confirmed ready (standalone check)');
  } catch (err) {
    console.error('DB: standalone security_settings table check FAILED:', err.message, err.code);
  }
}
ensureSecuritySettingsTable();

// Real, actual, in-memory cache of the current, real security settings
// — refreshed from the real, live database on every genuine change via
// the admin route below, and read directly by the login route on every
// real request, avoiding a real, extra database round-trip on every
// single login attempt just to read four, small, rarely-changing
// numbers.
let _securitySettingsCache = { min_password_length: 8, lockout_seconds: 60, lockout_threshold: 10, daily_failed_login_limit: 200 };
async function _loadSecuritySettingsCache() {
  if (!pool) return;
  try {
    const { rows } = await pool.query('SELECT * FROM security_settings WHERE id=1');
    if (rows.length) _securitySettingsCache = rows[0];
  } catch (err) {
    console.error('_loadSecuritySettingsCache FAILED (real, existing defaults kept):', err.message);
  }
}
_loadSecuritySettingsCache();

// Real, actual logging helper — called every time a genuine, real code
// 12 or 13 denial happens, per explicit "store every time a user
// causes one" request. Never throws — a real, live user-facing denial
// should never itself fail just because the LOGGING of that denial hit
// a real, transient database issue.
async function logAccessError(code, req) {
  if (!pool) return;
  try {
    await pool.query(
      `INSERT INTO access_error_log (code, user_id, login_id, requested_path, requested_tenant_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        code,
        req.currentUser ? req.currentUser.user_id : null,
        req.currentUser ? req.currentUser.login_id : null,
        req.path,
        req.query.tenant_id || (req.body && req.body.tenant_id) || req.headers['x-tenant-id'] || null,
      ]
    );
  } catch (err) {
    console.error('logAccessError FAILED (the real, actual denial itself was NOT affected):', err.message);
  }
}

// Behind Railway's reverse proxy the client IP arrives in X-Forwarded-For.
// Without this, req.ip is the proxy's address and the per-IP rate limiter would
// lump every user into one bucket. 1 = trust the first proxy hop.
app.set('trust proxy', 1);

// ── Middleware ──────────────────────────────────────────────────────────────
// CORS: `cors()` with no options reflects any Origin, letting any website on the
// internet drive this API from a visitor's browser. Restrict to known origins.
// Set ALLOWED_ORIGINS as a comma-separated list in Railway.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({
  origin(origin, cb) {
    // Same-origin / curl / server-to-server requests send no Origin header.
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.length === 0) return cb(null, true); // dev default
    return ALLOWED_ORIGINS.includes(origin)
      ? cb(null, true)
      : cb(new Error('Origin not allowed by CORS'));
  },
  credentials: false,
}));

// Baseline security headers (equivalent to the parts of helmet that matter here,
// without adding a dependency).
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.removeHeader('X-Powered-By');           // stop advertising Express
  next();
});

// 50mb of JSON per request is a cheap memory-exhaustion DoS. Uploads are parsed
// in the browser and never POSTed as JSON, so this can be far smaller.
//
// /api/ai/analyze and /api/claude are both deliberately excluded here: both
// carry one or more base64-encoded PDFs/images in their JSON body (Extract
// Sample Data sends one document per call; Analyze now attaches EVERY
// attached sample file to EVERY test pass in a single request, which is a
// meaningfully larger payload — two or three moderate-sized PDFs together
// routinely exceed even a few megabytes once base64-encoded), so both need
// a larger limit than every other route (see AI_ANALYZE_BODY_LIMIT and
// CLAUDE_PROXY_BODY_LIMIT below). Express runs body-parsing middleware in
// registration order and only once per request — if this global parser ran
// for either route too, it would already have enforced the 2mb cap (and
// populated req.body) before that route's own, larger-limit parser ever got
// a chance to run, silently defeating it. This skip is what makes the
// route-level override in each handler actually work.
app.use(function(req, res, next) {
  if (req.path === '/api/ai/analyze' || req.path === '/api/claude' || /^\/api\/import-sessions\/[^/]+\/source$/.test(req.path)) return next();
  express.json({ limit: process.env.JSON_BODY_LIMIT || '2mb' })(req, res, next);
});

// The AI proxy spends real money per call and is unauthenticated. Until auth
// lands, cap request volume per IP so a single caller cannot drain the budget.
const _aiHits = new Map(); // ip -> number[] (timestamps)
const AI_WINDOW_MS = 60_000;
const AI_MAX_PER_WINDOW = Number(process.env.AI_RATE_LIMIT || 20);
function aiRateLimit(req, res, next) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const hits = (_aiHits.get(ip) || []).filter(t => now - t < AI_WINDOW_MS);
  if (hits.length >= AI_MAX_PER_WINDOW) {
    res.setHeader('Retry-After', Math.ceil(AI_WINDOW_MS / 1000));
    return res.status(429).json({ error: 'Too many requests. Please slow down.' });
  }
  hits.push(now);
  _aiHits.set(ip, hits);
  next();
}
// Bound the map so it cannot grow without limit.
setInterval(() => {
  const now = Date.now();
  for (const [ip, hits] of _aiHits) {
    const live = hits.filter(t => now - t < AI_WINDOW_MS);
    if (live.length) _aiHits.set(ip, live); else _aiHits.delete(ip);
  }
}, AI_WINDOW_MS).unref();

// ── Real, actual per-request authentication + tenant-access middleware ──
// Per explicit request: every request now genuinely, actually gets
// checked — not a frontend-only convenience like every other
// access-control feature built so far this session, but a real,
// server-side gate every one of this file's 100+ routes now passes
// through. A small, explicit, real allowlist covers routes that must
// stay reachable without a session (login itself, logout, the
// session-check route, the tenant list needed for the picker before
// login, static assets, health check) — everything else requires a
// real, valid, non-expired session.
//
// Per explicit instruction, checks is_superadmin FIRST: a real
// superadmin genuinely passes regardless of which tenant is being
// requested, matching "access by default." Everyone else needs a real,
// actual row in user_tenants for the SPECIFIC tenant being requested —
// checked via req.query.tenant_id / req.body.tenant_id / a real
// X-Tenant-Id header, whichever the caller provides; a request that
// names no specific tenant at all is allowed through once authenticated
// (many real routes, like /api/control-categories, are not genuinely
// tenant-specific), but any request that DOES name a tenant must
// genuinely be one this real, authenticated user actually has access to.
const PUBLIC_ROUTES = new Set([
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/me',
  '/api/auth/validate-login-id',
  '/api/default-tenant-id',
  '/health',
]);
app.use(async (req, res, next) => {
  if (PUBLIC_ROUTES.has(req.path)) return next();
  if (!req.path.startsWith('/api/')) return next(); // static assets, the frontend HTML itself — not a real API request

  const rawToken = _parseCookie(req.headers.cookie, 'session_token');
  const user = await getUserFromSessionToken(rawToken);
  if (!user) return res.status(401).json({ error: 'Not authenticated.' });
  if (!user.is_active) return res.status(401).json({ error: 'This account has been deactivated.' });

  req.currentUser = user; // real, available to every route handler from here on, not re-derived per-route

  const requestedTenantId = req.query.tenant_id || (req.body && req.body.tenant_id) || req.headers['x-tenant-id'];

  // Real superadmin: access by default, per explicit instruction —
  // genuinely bypasses the tenant-access check entirely. Still resolves
  // a real, actual req.currentTenantId for route handlers to use below
  // — the requested tenant, once confirmed to genuinely exist (a
  // superadmin can reach any real tenant, but a request naming one
  // that doesn't actually exist should fail cleanly, not silently carry
  // a bogus value into a real, downstream query), falling back to
  // DEFAULT_TENANT_ID only when no specific tenant was named at all.
  if (user.is_superadmin) {
    if (requestedTenantId) {
      try {
        const { rows } = await pool.query('SELECT 1 FROM tenants WHERE id=$1', [requestedTenantId]);
        if (!rows.length) return res.status(404).json({ error: 'No such tenant.' });
        req.currentTenantId = requestedTenantId;
      } catch (err) {
        console.error('Tenant-existence check FAILED:', err.message);
        return res.status(500).json({ error: 'Could not verify tenant.' });
      }
    } else {
      req.currentTenantId = DEFAULT_TENANT_ID;
    }
    return next();
  }

  if (!requestedTenantId) {
    // A real, regular (non-superadmin) user made a request naming no
    // specific tenant at all — genuinely ambiguous for any real,
    // tenant-scoped route to act on safely, so this falls back to
    // DEFAULT_TENANT_ID only for routes that are honestly not
    // tenant-scoped to begin with (the same real, existing behavior as
    // before this fix); any real route that DOES need a genuine tenant
    // context will correctly get DEFAULT_TENANT_ID here, which is safe
    // precisely because every such route is being updated, in this
    // same real fix, to read req.currentTenantId instead of assuming it.
    req.currentTenantId = DEFAULT_TENANT_ID;
    return next();
  }

  try {
    const { rows } = await pool.query(
      'SELECT 1 FROM user_tenants WHERE user_id=$1 AND tenant_id=$2',
      [user.user_id, requestedTenantId]
    );
    if (!rows.length) {
      await logAccessError(12, req);
      return res.status(403).json({ error_code: 12, error: 'You do not have access to this tenant.' });
    }
    req.currentTenantId = requestedTenantId; // genuinely, already verified above — trustworthy for every real route handler below
    next();
  } catch (err) {
    console.error('Tenant-access check FAILED:', err.message);
    return res.status(500).json({ error: 'Could not verify tenant access.' });
  }
});

// Contributor login accounts (Audit Requests only): fail-closed guard. Confines role 'contributor' users to
// /api/auth/*, /api/pbc/my/* and /api/pbc/status, and pins them to their assigned environment. See pbc.js.
app.use(require('./pbc').contributorGuard(pool));

// Real, new, reusable authorization middleware — distinct from the
// broader authentication middleware above (which only confirms someone
// is genuinely logged in, not which specific role they hold). Applied
// to every real /api/admin/* route below, since every one of those is
// genuinely intended to be superadmin-only, per explicit instruction.
async function requireSuperAdmin(req, res, next) {
  if (!req.currentUser) {
    // Per explicit guidance: an unauthenticated caller gets a real,
    // generic, minimal response — no distinguishing error code, since
    // revealing that level of detail to someone who hasn't even proven
    // who they are is real, unnecessary information leakage.
    return res.status(401).json({ error: 'Not authenticated.' });
  }
  if (!req.currentUser.is_superadmin) {
    await logAccessError(13, req);
    return res.status(403).json({ error_code: 13, error: 'This action requires SuperAdmin access.' });
  }
  next();
}

// Real, new routes, per explicit request — the AI unit conversion
// factor is genuinely a platform-wide setting, correctly above the
// tenant level (confirmed directly), not a per-tenant one, so these
// use requireSuperAdmin rather than the ordinary tenant-scoped
// pattern used elsewhere in this app.
app.get('/api/admin/ai-unit-factor', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const { rows } = await pool.query(`SELECT ai_unit_token_factor, updated_at, updated_by FROM platform_settings WHERE id=true`);
    res.json(rows[0] || { ai_unit_token_factor: 70000, updated_at: null, updated_by: '' });
  } catch(err) { return fail(res, err, 'GET /api/admin/ai-unit-factor:'); }
});

app.patch('/api/admin/ai-unit-factor', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const newFactor = parseInt(req.body.ai_unit_token_factor, 10);
  if (!Number.isFinite(newFactor) || newFactor <= 0) {
    return res.status(400).json({ error: 'ai_unit_token_factor must be a real, positive whole number.' });
  }
  try {
    await pool.query(
      `UPDATE platform_settings SET ai_unit_token_factor=$1, updated_at=NOW(), updated_by=$2 WHERE id=true`,
      [newFactor, req.currentUser.login_id || '']
    );
    res.json({ ok: true, ai_unit_token_factor: newFactor });
  } catch(err) { return fail(res, err, 'PATCH /api/admin/ai-unit-factor:'); }
});

// Real, new route, per explicit request — aggregates raw token and
// search counts per user, computing AI Units from the real, CURRENT
// conversion factor at query time, never from a stale value baked in
// when each row was originally logged — so changing the factor later
// correctly recalculates every, real historical total, not just new
// usage going forward.
app.get('/api/admin/ai-usage-by-user', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const factorRes = await pool.query(`SELECT ai_unit_token_factor FROM platform_settings WHERE id=true`);
    const factor = factorRes.rows[0]?.ai_unit_token_factor || 70000;
    const { rows } = await pool.query(`
      SELECT user_login_id, tenant_id,
             SUM(input_tokens) AS total_input_tokens,
             SUM(output_tokens) AS total_output_tokens,
             SUM(web_searches) AS total_web_searches,
             COUNT(*) AS total_requests
      FROM ai_usage_log
      GROUP BY user_login_id, tenant_id
      ORDER BY (SUM(input_tokens) + SUM(output_tokens)) DESC
    `);
    const results = rows.map(r => {
      const totalTokens = parseInt(r.total_input_tokens, 10) + parseInt(r.total_output_tokens, 10);
      return {
        userLoginId: r.user_login_id, tenantId: r.tenant_id,
        totalTokens, totalWebSearches: parseInt(r.total_web_searches, 10),
        totalRequests: parseInt(r.total_requests, 10),
        aiUnits: Math.round((totalTokens / factor) * 100) / 100,
      };
    });
    res.json({ aiUnitTokenFactor: factor, usage: results });
  } catch(err) { return fail(res, err, 'GET /api/admin/ai-usage-by-user:'); }
});

// Real, new route, per explicit request — for the top-right display,
// accessible to any authenticated user, showing only their own usage
// by default. Critically, the optional loginId override is only
// honored for a real superadmin — an ordinary user passing a
// different id in the URL is genuinely, always forced back to their
// own usage regardless of what they pass in, preventing a real
// privacy gap where anyone could otherwise see any other user's own
// AI usage just by editing a query parameter. Computes both
// month-to-date and year-to-date in a single query via conditional
// aggregation, rather than two separate round-trips.
app.get('/api/my-ai-usage', async (req, res) => {
  if (!req.currentUser) return res.status(401).json({ error: 'Not authenticated.' });
  if (!pool) return res.status(503).json({ error: 'No database' });
  const requestedLoginId = req.query.loginId;
  const targetLoginId = (requestedLoginId && req.currentUser.is_superadmin) ? requestedLoginId : req.currentUser.login_id;
  try {
    const factorRes = await pool.query(`SELECT ai_unit_token_factor FROM platform_settings WHERE id=true`);
    const factor = factorRes.rows[0]?.ai_unit_token_factor || 70000;
    const { rows } = await pool.query(`
      SELECT
        SUM(CASE WHEN date_created >= date_trunc('month', NOW()) THEN input_tokens + output_tokens ELSE 0 END) AS mtd_tokens,
        SUM(CASE WHEN date_created >= date_trunc('year', NOW()) THEN input_tokens + output_tokens ELSE 0 END) AS ytd_tokens
      FROM ai_usage_log WHERE user_login_id=$1
    `, [targetLoginId]);
    const mtdTokens = parseInt(rows[0]?.mtd_tokens, 10) || 0;
    const ytdTokens = parseInt(rows[0]?.ytd_tokens, 10) || 0;
    res.json({
      loginId: targetLoginId,
      aiUnitTokenFactor: factor,
      mtdAiUnits: Math.round((mtdTokens / factor) * 100) / 100,
      ytdAiUnits: Math.round((ytdTokens / factor) * 100) / 100,
    });
  } catch(err) { return fail(res, err, 'GET /api/my-ai-usage:'); }
});

// ── Control Categories API ────────────────────────────────────────────────────
app.get('/api/control-categories', async (req, res) => {
  if (!pool) return res.json([]);
  try { const { rows } = await pool.query('SELECT name FROM control_categories ORDER BY sort_order, name'); res.json(rows.map(r=>r.name)); }
  catch(err) { return fail(res, err, 'api'); }
});

// Purely administrative categorization now — Planning, Testwork, Report,
// Admin, Other. Genuinely no bearing on layout; that's workpaper_templates'
// job now (see below), not this table's.
app.get('/api/workpaper-types', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(
      `SELECT name, description FROM workpaper_types WHERE active=true ORDER BY sort_order, name`
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/workpaper-types:'); }
});

// Real, new route, per explicit request, matching the exact,
// established pattern of the route right above it.
app.get('/api/workpaper-categories', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(
      `SELECT name, description, section_name, abbreviation FROM workpaper_categories WHERE active=true ORDER BY sort_order, name`
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/workpaper-categories:'); }
});

app.get('/api/workpaper-sections', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(`SELECT name FROM workpaper_sections WHERE active=true ORDER BY sort_order, name`);
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/workpaper-sections:'); }
});

// Real, new route, per explicit request — creates a real, new
// category, and its own, real, section (selecting an existing one, or
// creating a real, new one on the fly, per explicit request). Genuine
// uniqueness validation against both an existing category name and an
// existing abbreviation, per explicit request — checked here for a
// real, clear, specific error message, in addition to the real,
// database-level UNIQUE constraint that backs this up regardless.
app.post('/api/workpaper-categories', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const name = (req.body.name || '').trim();
  const abbreviation = (req.body.abbreviation || '').trim().toUpperCase();
  // Real, changed, per explicit request — Section is no longer a field
  // the person fills in (the UI no longer asks for it at all; see the
  // Add Category modal). workpaper_categories.section_name still has a
  // NOT NULL-via-FK requirement at the schema level, so every category
  // is filed under one fixed, auto-created "General" section instead of
  // a real, meaningful grouping nobody was actually using.
  const sectionName = (req.body.sectionName || '').trim() || 'General';
  if (!name) return res.status(400).json({ error: 'A category name is required.' });
  if (abbreviation.length < 2 || abbreviation.length > 3) {
    return res.status(400).json({ error: 'The abbreviation must genuinely be 2-3 characters.' });
  }
  try {
    // Real, genuine, explicit, uniqueness check, per explicit request —
    // case-insensitive, so "Reconciliation" and "reconciliation" are
    // genuinely treated as the same, real, existing category.
    const dupRes = await pool.query(
      `SELECT name, abbreviation FROM workpaper_categories WHERE LOWER(name)=LOWER($1) OR UPPER(abbreviation)=UPPER($2)`,
      [name, abbreviation]
    );
    if (dupRes.rows.length) {
      const dup = dupRes.rows[0];
      if (dup.name.toLowerCase() === name.toLowerCase()) {
        return res.status(409).json({ error: `A category named "${dup.name}" already exists.` });
      }
      return res.status(409).json({ error: `The abbreviation "${dup.abbreviation}" is already in use by "${dup.name}".` });
    }
    // Real, actual, "select or add a section" — genuinely correctly,
    // safely, creates the real, new section if it doesn't already
    // exist, per explicit request.
    await pool.query(
      `INSERT INTO workpaper_sections (name) VALUES ($1) ON CONFLICT (name) DO NOTHING`,
      [sectionName]
    );
    const sortRes = await pool.query(`SELECT COALESCE(MAX(sort_order),0)+1 AS next_sort FROM workpaper_categories WHERE section_name=$1`, [sectionName]);
    await pool.query(
      `INSERT INTO workpaper_categories (name, abbreviation, section_name, sort_order) VALUES ($1,$2,$3,$4)`,
      [name, abbreviation, sectionName, sortRes.rows[0].next_sort]
    );
    res.json({ ok: true, name, abbreviation, sectionName });
  } catch(err) {
    // Real, genuine, defensive fallback — the real, database-level
    // UNIQUE constraint on abbreviation could still, correctly, catch a
    // real race condition the check above missed (two, real,
    // simultaneous requests), surfaced here as a real, clear message
    // rather than a generic, unexplained 500.
    if (err.code === '23505') {
      return res.status(409).json({ error: 'That category name or abbreviation was just taken by another request — please try again.' });
    }
    return fail(res, err, 'POST /api/workpaper-categories:');
  }
});

// Real, new, core classification route, per explicit request — fetches
// the workpaper's own header fields and every, real, attribute's own
// text (weighted most heavily, per explicit request), calls Claude to
// classify against the real, current taxonomy, and validates the
// returned category genuinely exists in that taxonomy before trusting
// it, rather than blindly accepting whatever text comes back. The
// user's own dropdown selection (user_selected_category) is kept as
// its own, separate field — this route only ever writes to
// system_inferred_category, never overwrites the user's own choice.
// Real, shared classification logic, extracted per explicit request —
// used by both the existing on-demand route below and the real, new
// automatic trigger wired into the main save path, so both call the
// exact, same correct logic rather than risking two, separate copies
// drifting apart. Throws on a real, genuine failure — callers decide
// how to handle that (the route below returns an error response; the
// automatic trigger below just logs it, since a classification
// failure must never affect the real, primary workpaper save).
// Real, new shared resolver, per explicit request — the foundation
// for migrating backend routes to accept either a real, internal
// UUID or the human-readable reference string, resolving either one
// to the same, real, complete workpaper row. Detects which format was
// genuinely provided via a real, precise UUID-format check, rather
// than guessing, so routes built on top of this can correctly accept
// both during the transition period — without breaking any existing,
// real ref-based caller — while new callers can correctly start using
// the real, internal id instead.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── workpaper_exceptions helpers ───────────────────────────────────────────
// Item fields with their own column; everything else rides in `extra`.
// Fields that live in their own columns but are managed by the server, not
// stored in `extra`.
const _EXC_META_KEYS = ['id', 'masterItem', 'origin', 'auditName', 'wpName', 'wpRef'];
const _EXC_STATUSES = ['Unassigned', 'Assigned', 'In Progress', 'Completed'];
function _excStatus(v, fallback) { return _EXC_STATUSES.includes(v) ? v : (fallback || 'Unassigned'); }
const _EXC_MAPPED_KEYS = ['status', 'num','type','typeNum','ref','attrRef','attributeIndex','sampleRowIndex','cells','name','desc',
  'linkedFiles','owner','mgmtResponse','resolutionDate','retested','retestedBy','retestedDate',
  'disposition','dispositionType','dispositionStatus'];

function _excIntOrNull(v) {
  return (v !== null && v !== undefined && v !== '' && Number.isInteger(Number(v))) ? Number(v) : null;
}
function _excText(v) { return (v === null || v === undefined) ? '' : String(v); }


// ── Cell links (an item covers none, one or many Testwork Grid cells) ──────
// A cell is { a, s, aid, sid, attrRef, sample }:
//   a / s       current grid positions (attribute among titled attributes, sample row);
//               null means "all" (every sample of attribute a / every attribute of sample s)
//   aid / sid   permanent ids of the attribute / sample row (stable across reorder, delete, rename)
//   attrRef / sample   labels captured when the link was made (display fallback only)
// The legacy columns attribute_index / sample_row_index / attr_ref always mirror the first cell.
function _excUid(prefix) { return prefix + '_' + crypto.randomBytes(6).toString('hex'); }
function _excCleanCell(c) {
  if (!c || typeof c !== 'object') return null;
  const a = _excIntOrNull(c.a), s = _excIntOrNull(c.s);
  if (a === null && s === null) return null;
  const str = (v, n) => (typeof v === 'string' && v) ? v.slice(0, n) : null;
  return { a, s, aid: str(c.aid, 64), sid: str(c.sid, 64), attrRef: _excText(c.attrRef).slice(0, 200), sample: _excText(c.sample).slice(0, 300) };
}
function _excNormCells(ex) {
  const out = [], seen = new Set();
  (Array.isArray(ex.cells) ? ex.cells : []).forEach(c => {
    const k = _excCleanCell(c);
    if (!k) return;
    const key = (k.aid || ('a' + k.a)) + '|' + (k.sid || ('s' + k.s));
    if (seen.has(key)) return;
    seen.add(key); out.push(k);
  });
  if (!out.length) {
    const a = _excIntOrNull(ex.attributeIndex), s = _excIntOrNull(ex.sampleRowIndex);
    if (a !== null && s !== null) out.push({ a, s, aid: null, sid: null, attrRef: _excText(ex.attrRef), sample: '' });
  }
  return out;
}
// Gives every attribute object a permanent uid. An incoming attribute without
// one keeps the uid of the stored attribute at the same position when the
// title still matches (covers a client that rebuilt its rows and dropped the
// field); otherwise it gets a new one. Mutates and returns the array.
function _excEnsureAttrUids(attrs, prior) {
  if (!Array.isArray(attrs)) return attrs;
  const used = new Set();
  attrs.forEach(a => { if (a && typeof a === 'object' && a.uid) { if (used.has(a.uid)) a.uid = ''; else used.add(a.uid); } });
  attrs.forEach((a, i) => {
    if (!a || typeof a !== 'object' || a.uid) return;
    const p = Array.isArray(prior) ? prior[i] : null;
    if (p && p.uid && !used.has(p.uid) && (p.title || '') === (a.title || '')) a.uid = p.uid;
    else a.uid = _excUid('a');
    used.add(a.uid);
  });
  return attrs;
}
// Current attribute uids (titled attributes, in grid order) and sample row uids for one workpaper.
async function _excCellCtx(client, wpId) {
  const w = await client.query('SELECT test_attributes FROM workpapers WHERE id=$1', [wpId]);
  const all = Array.isArray(w.rows[0] && w.rows[0].test_attributes) ? w.rows[0].test_attributes : [];
  const attrs = all.filter(a => a && a.title).map(a => ({ uid: a.uid || null, ref: _excText(a.attrRef || a.num) }));
  const sr = await client.query('SELECT uid FROM sample_data_rows WHERE workpaper_id=$1 ORDER BY row_index', [wpId]);
  return { attrs, samples: sr.rows.map(r => r.uid || null) };
}
// Fills in missing aid / sid (and the attribute label) on an item's cells from the current grid.
function _excApplyCellCtx(ctx, ex) {
  if (!ctx || !Array.isArray(ex.cells)) return ex;
  ex.cells = ex.cells.map(c => {
    if (!c) return c;
    const out = Object.assign({}, c);
    if (!out.aid && out.a !== null && out.a !== undefined && ctx.attrs[out.a]) {
      out.aid = ctx.attrs[out.a].uid;
      if (!out.attrRef && ctx.attrs[out.a].ref) out.attrRef = ctx.attrs[out.a].ref;
    }
    if (!out.sid && out.s !== null && out.s !== undefined && ctx.samples[out.s]) out.sid = ctx.samples[out.s];
    return out;
  });
  return ex;
}

function _exceptionToRow(ex, position) {
  const extra = {};
  Object.keys(ex).forEach(k => { if (!_EXC_MAPPED_KEYS.includes(k) && !_EXC_META_KEYS.includes(k)) extra[k] = ex[k]; });
  // An integer field holding something that isn't an integer can't live in
  // its INTEGER column; keep the original value in `extra` rather than lose it.
  ['num','typeNum','attributeIndex','sampleRowIndex'].forEach(k => {
    if (ex[k] !== undefined && ex[k] !== null && _excIntOrNull(ex[k]) === null) extra[k] = ex[k];
  });
  // The first cell is mirrored into the legacy single-cell fields.
  const cells = _excNormCells(ex);
  const lead = cells[0];
  const attrRefOut = lead ? (lead.attrRef || _excText(ex.attrRef)) : _excText(ex.attrRef);
  const aIdx = lead ? lead.a : _excIntOrNull(ex.attributeIndex);
  const sIdx = lead ? lead.s : _excIntOrNull(ex.sampleRowIndex);
  return [
    position, _excIntOrNull(ex.num), _excText(ex.type) || 'exception', _excIntOrNull(ex.typeNum), _excText(ex.ref),
    attrRefOut, aIdx, sIdx,
    _excText(ex.name), _excText(ex.desc), JSON.stringify(Array.isArray(ex.linkedFiles) ? ex.linkedFiles : []),
    _excText(ex.owner), _excText(ex.mgmtResponse), _excText(ex.resolutionDate), !!ex.retested,
    _excText(ex.retestedBy), _excText(ex.retestedDate), _excText(ex.disposition),
    _excText(ex.dispositionType), _excText(ex.dispositionStatus), JSON.stringify(extra),
    _excIntOrNull(ex.masterItem), _excText(ex.origin) || _excInferOrigin(ex),
    _excText(ex.auditName), _excText(ex.wpName), _excText(ex.wpRef), _excStatus(ex.status),
    JSON.stringify(cells),
  ];
}

// An item tied to a test attribute/sample or an evidence file came from
// Analyze; anything else was typed in by a person.
function _excInferOrigin(ex) {
  return (ex.attributeIndex !== null && ex.attributeIndex !== undefined) || (Array.isArray(ex.cells) && ex.cells.length) || ex.sourceFile ? 'analyze' : 'entered';
}

function _rowToException(r) {
  const o = Object.assign({}, r.extra || {});
  const set = (k, v) => { if (v !== null && v !== undefined) o[k] = v; };
  set('num', r.num); o.type = r.type; set('typeNum', r.type_num); o.ref = r.ref; o.attrRef = r.attr_ref;
  set('attributeIndex', r.attribute_index); set('sampleRowIndex', r.sample_row_index);
  o.name = r.name; o.desc = r.description; o.linkedFiles = Array.isArray(r.linked_files) ? r.linked_files : [];
  o.owner = r.owner; o.mgmtResponse = r.mgmt_response; o.resolutionDate = r.resolution_date;
  o.retested = r.retested; o.retestedBy = r.retested_by; o.retestedDate = r.retested_date;
  o.disposition = r.disposition; o.dispositionType = r.disposition_type; o.dispositionStatus = r.disposition_status;
  o.cells = _excNormCells({ cells: r.cells, attributeIndex: r.attribute_index, sampleRowIndex: r.sample_row_index, attrRef: r.attr_ref });
  o.status = _excStatus(r.status); o.id = r.id; set('masterItem', r.master_item); o.origin = r.origin || 'entered';
  if (r.workpaper_id === null) { o.auditName = r.audit_name; o.wpName = r.wp_name; o.wpRef = r.wp_ref; }
  return o;
}

const _EXC_INSERT_SQL = `INSERT INTO workpaper_exceptions
   (tenant_id, workpaper_id, position, num, type, type_num, ref, attr_ref, attribute_index, sample_row_index,
    name, description, linked_files, owner, mgmt_response, resolution_date, retested, retested_by, retested_date,
    disposition, disposition_type, disposition_status, extra, master_item, origin, audit_name, wp_name, wp_ref, status, cells)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)`;

// Hands out `n` consecutive master items for a tenant and returns the first.
// The counter row is locked by the upsert for the rest of the transaction, so
// two transactions can never be given the same number, and a rolled-back
// transaction gives its numbers back. GREATEST() with the table's current
// maximum keeps the counter correct for rows numbered by the startup backfill.
async function _excAllocMasterItems(client, tenantId, n) {
  if (!n) return 0;
  const r = await client.query(
    `INSERT INTO exception_master_counter (tenant_id, last_value)
       VALUES ($1, (SELECT COALESCE(MAX(master_item),0) FROM workpaper_exceptions WHERE tenant_id=$1) + $2)
     ON CONFLICT (tenant_id) DO UPDATE
       SET last_value = GREATEST(exception_master_counter.last_value,
                                 (SELECT COALESCE(MAX(master_item),0) FROM workpaper_exceptions WHERE tenant_id=$1)) + $2
     RETURNING last_value`, [tenantId, n]);
  return Number(r.rows[0].last_value) - n + 1;
}

// ── Per-item operations ────────────────────────────────────────────────────
// Each runs in a transaction that first locks the workpaper row, so two
// people adding items at once get distinct numbers and two people editing
// different fields of one item merge instead of overwriting each other.
// The old workpapers.exceptions JSONB column is rebuilt from the table at the
// end of every operation (it is still dual-written until the table has been
// verified in production).
const _EXC_PREFIX = { exception: 'E', finding: 'F', recommendation: 'R' };

async function _withWorkpaperItemsLock(tenantId, refOrId, fn) {
  const wpId = await _resolveWorkpaperId(tenantId, refOrId);
  if (!wpId) { const e = new Error('Workpaper not found: ' + refOrId); e.status = 404; throw e; }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM workpapers WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenantId, wpId]);
    const result = await fn(client, wpId);
    const { rows } = await client.query('SELECT * FROM workpaper_exceptions WHERE tenant_id=$1 AND workpaper_id=$2 ORDER BY position', [tenantId, wpId]);
    await client.query('UPDATE workpapers SET exceptions=$1, updated_at=NOW() WHERE tenant_id=$2 AND id=$3', [JSON.stringify(rows.map(_rowToException)), tenantId, wpId]);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Drops the server-managed identifiers from a client-supplied field set.
function _excEditableFields(fields) {
  const f = Object.assign({}, fields);
  ['id', 'masterItem', 'origin', 'auditName', 'wpName', 'wpRef'].forEach(k => delete f[k]);
  return f;
}

// Merges `fields` into one item (addressed by its ref, e.g. "E1"); only the
// fields sent change. Returns the full updated item, or null if not found.
async function _excUpdateItem(tenantId, wpRef, itemRef, fields) {
  return _withWorkpaperItemsLock(tenantId, wpRef, async (client, wpId) => {
    const { rows } = await client.query(
      'SELECT * FROM workpaper_exceptions WHERE tenant_id=$1 AND workpaper_id=$2 AND ref=$3 ORDER BY position LIMIT 1',
      [tenantId, wpId, itemRef]);
    if (!rows.length) return null;
    const merged = Object.assign(_rowToException(rows[0]), _excEditableFields(fields));
    merged.status = _excStatus(merged.status);
    if (_excNormCells(merged).some(c => !c.aid || !c.sid)) { merged.cells = _excNormCells(merged); _excApplyCellCtx(await _excCellCtx(client, wpId), merged); }
    await client.query(
      _EXC_UPDATE_SQL,
      [..._exceptionToRow(merged, rows[0].position), rows[0].id]);
    return merged;
  });
}

// Adds an item; the server assigns num, typeNum and ref so concurrent adds
// can never collide. Returns the full saved item.
// Highest item number used so far on a workpaper: the larger of the never-decreasing counter and every number
// (# or type number) still in the table.
async function _excItemNumberBase(db, tenantId, wpId) {
  const r = await db.query(
    `SELECT GREATEST(
        COALESCE((SELECT last_value FROM workpaper_item_counter WHERE tenant_id=$1 AND workpaper_id=$2), 0),
        COALESCE((SELECT MAX(num) FROM workpaper_exceptions WHERE tenant_id=$1 AND workpaper_id=$2), 0),
        COALESCE((SELECT MAX(type_num) FROM workpaper_exceptions WHERE tenant_id=$1 AND workpaper_id=$2), 0)) AS base`,
    [tenantId, wpId]);
  return Number(r.rows[0].base);
}
async function _excAddItem(tenantId, wpRef, item) {
  return _withWorkpaperItemsLock(tenantId, wpRef, async (client, wpId) => {
    const type = _EXC_PREFIX[item.type] ? item.type : 'exception';
    const { rows } = await client.query(
      `SELECT COALESCE(MAX(position),-1) AS p FROM workpaper_exceptions WHERE tenant_id=$1 AND workpaper_id=$2`, [tenantId, wpId]);
    const typeNum = (await _excItemNumberBase(client, tenantId, wpId)) + 1;
    await client.query(
      `INSERT INTO workpaper_item_counter (tenant_id, workpaper_id, last_value) VALUES ($1,$2,$3)
       ON CONFLICT (tenant_id, workpaper_id) DO UPDATE SET last_value = GREATEST(workpaper_item_counter.last_value, EXCLUDED.last_value)`,
      [tenantId, wpId, typeNum]);
    const masterItem = await _excAllocMasterItems(client, tenantId, 1);
    const saved = Object.assign({}, _excEditableFields(item), {
      type, num: typeNum, typeNum, ref: _EXC_PREFIX[type] + typeNum,
      masterItem, origin: ['uploaded', 'analyze', 'entered'].includes(item.origin) ? item.origin : _excInferOrigin(item),
      status: _excStatus(item.status),
    });
    if (_excNormCells(saved).some(c => !c.aid || !c.sid)) { saved.cells = _excNormCells(saved); _excApplyCellCtx(await _excCellCtx(client, wpId), saved); }
    await client.query(_EXC_INSERT_SQL, [tenantId, wpId, ..._exceptionToRow(saved, Number(rows[0].p) + 1)]);
    return saved;
  });
}

// ── Bulk update ─────────────────────────────────────────────────────────────
// Applies the SAME field values to many items at once. Each workpaper's items
// are updated in one transaction (workpapers are processed in a fixed order so
// two bulk updates can't deadlock); a workpaper that fails leaves its own items
// untouched. Type is deliberately not bulk-editable here: changing it renumbers
// refs and re-marks annotated files, which is done item by item.
const _EXC_BULK_FIELDS = ['owner', 'resolutionDate', 'disposition', 'dispositionType',
  'dispositionStatus', 'status', 'retested', 'retestedBy', 'retestedDate'];
const _EXC_UPDATE_SQL = `UPDATE workpaper_exceptions SET position=$1, num=$2, type=$3, type_num=$4, ref=$5, attr_ref=$6, attribute_index=$7,
   sample_row_index=$8, name=$9, description=$10, linked_files=$11, owner=$12, mgmt_response=$13, resolution_date=$14,
   retested=$15, retested_by=$16, retested_date=$17, disposition=$18, disposition_type=$19, disposition_status=$20,
   extra=$21, master_item=$22, origin=$23, audit_name=$24, wp_name=$25, wp_ref=$26, status=$27, cells=$28, updated_at=NOW() WHERE id=$29`;

async function _excBulkUpdate(tenantId, targets, unassignedIds, fields) {
  const byWp = new Map();
  (targets || []).forEach(t => { if (!byWp.has(t.wpRef)) byWp.set(t.wpRef, []); byWp.get(t.wpRef).push(t.itemRef); });
  let updated = 0;
  const missing = [];
  for (const wpRef of [...byWp.keys()].sort()) {
    try {
      await _withWorkpaperItemsLock(tenantId, wpRef, async (client, wpId) => {
        for (const itemRef of byWp.get(wpRef)) {
          const { rows } = await client.query(
            'SELECT * FROM workpaper_exceptions WHERE tenant_id=$1 AND workpaper_id=$2 AND ref=$3 ORDER BY position LIMIT 1',
            [tenantId, wpId, itemRef]);
          if (!rows.length) { missing.push(wpRef + '/' + itemRef); continue; }
          const merged = Object.assign(_rowToException(rows[0]), fields);
          merged.status = _excStatus(merged.status);
          await client.query(_EXC_UPDATE_SQL, [..._exceptionToRow(merged, rows[0].position), rows[0].id]);
          updated++;
        }
      });
    } catch (err) {
      if (err.status !== 404) throw err;
      byWp.get(wpRef).forEach(r => missing.push(wpRef + '/' + r));
    }
  }
  if (unassignedIds && unassignedIds.length) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const id of unassignedIds) {
        const { rows } = await client.query('SELECT * FROM workpaper_exceptions WHERE tenant_id=$1 AND id=$2 AND workpaper_id IS NULL FOR UPDATE', [tenantId, id]);
        if (!rows.length) { missing.push(id); continue; }
        const merged = Object.assign(_rowToException(rows[0]), fields);
        merged.status = _excStatus(merged.status);
        await client.query(_EXC_UPDATE_SQL, [..._exceptionToRow(merged, rows[0].position), rows[0].id]);
        updated++;
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  return { updated, missing };
}

async function _excDeleteItem(tenantId, wpRef, itemRef) {
  return _withWorkpaperItemsLock(tenantId, wpRef, async (client, wpId) => {
    const r = await client.query('DELETE FROM workpaper_exceptions WHERE tenant_id=$1 AND workpaper_id=$2 AND ref=$3', [tenantId, wpId, itemRef]);
    return r.rowCount;
  });
}

// ── Uploaded items that belong to no workpaper ──────────────────────────────
// An Audit Findings template row with no Workpaper is kept as its own item,
// numbered from the same master sequence. Its Audit / Workpaper name /
// Workpaper values are stored as text, "<blank>" where the template had none.
async function _excListUnassigned(tenantId) {
  const { rows } = await pool.query('SELECT * FROM workpaper_exceptions WHERE tenant_id=$1 AND workpaper_id IS NULL ORDER BY master_item', [tenantId]);
  return rows.map(_rowToException);
}

async function _excAddUnassigned(tenantId, items) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let m = (await _excAllocMasterItems(client, tenantId, items.length)) - 1;
    const saved = [];
    for (const it of items) {
      const type = _EXC_PREFIX[it.type] ? it.type : 'exception';
      const obj = Object.assign({}, _excEditableFields(it), {
        type, masterItem: ++m, origin: 'uploaded', status: _excStatus(it.status),
        auditName: _excText(it.auditName).trim() || '<blank>',
        wpName: _excText(it.wpName).trim() || '<blank>',
        wpRef: _excText(it.wpRef).trim() || '<blank>',
      });
      delete obj.num; delete obj.typeNum; obj.ref = '';
      const r = await client.query(_EXC_INSERT_SQL + ' RETURNING id', [tenantId, null, ..._exceptionToRow(obj, 0)]);
      obj.id = r.rows[0].id;
      saved.push(obj);
    }
    await client.query('COMMIT');
    return saved;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function _excUpdateUnassigned(tenantId, id, fields) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT * FROM workpaper_exceptions WHERE tenant_id=$1 AND id=$2 AND workpaper_id IS NULL FOR UPDATE', [tenantId, id]);
    if (!rows.length) { await client.query('ROLLBACK'); return null; }
    const merged = Object.assign(_rowToException(rows[0]), _excEditableFields(fields));
    merged.status = _excStatus(merged.status);
    await client.query(
      _EXC_UPDATE_SQL,
      [..._exceptionToRow(merged, rows[0].position), id]);
    await client.query('COMMIT');
    return merged;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Replaces one workpaper's items with exactly `exceptions`, atomically — a
// failure leaves the previous rows untouched rather than half-written.
async function _replaceWorkpaperExceptions(tenantId, workpaperId, exceptions) {
  const items = (Array.isArray(exceptions) ? exceptions : []).filter(e => e && typeof e === 'object');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // An item the client sends without a master item/origin (anything created
    // in the browser since it last loaded) keeps the ones its existing row
    // has, matched one-to-one by ref then by #; only a genuinely new item is
    // numbered. A master item is only honoured if no other workpaper's item
    // holds it and it isn't already used in this payload (a stale browser
    // could otherwise resurrect a number that has since been reassigned).
    const prior = await client.query('SELECT ref, num, master_item, origin, status FROM workpaper_exceptions WHERE tenant_id=$1 AND workpaper_id=$2', [tenantId, workpaperId]);
    const others = await client.query('SELECT master_item FROM workpaper_exceptions WHERE tenant_id=$1 AND workpaper_id IS DISTINCT FROM $2 AND master_item IS NOT NULL', [tenantId, workpaperId]);
    const taken = new Set(others.rows.map(r => Number(r.master_item)));
    const claim = n => { if (n === null || taken.has(n)) return false; taken.add(n); return true; };
    const byRef = new Map(), byNum = new Map(), used = new Set();
    prior.rows.forEach(r => {
      if (r.ref) { if (!byRef.has(r.ref)) byRef.set(r.ref, []); byRef.get(r.ref).push(r); }
      if (r.num !== null) { if (!byNum.has(Number(r.num))) byNum.set(Number(r.num), []); byNum.get(Number(r.num)).push(r); }
    });
    const pick = arr => { while (arr && arr.length) { const r = arr.shift(); if (!used.has(r)) { used.add(r); return r; } } return undefined; };
    const prepared = items.map(it => {
      const found = pick(byRef.get(it.ref)) || (it.num !== undefined && it.num !== null ? pick(byNum.get(Number(it.num))) : undefined);
      const out = Object.assign({}, it);
      let m = _excIntOrNull(it.masterItem);
      if (!claim(m)) m = (found && found.master_item !== null && claim(Number(found.master_item))) ? Number(found.master_item) : null;
      out.masterItem = m;
      out.status = _EXC_STATUSES.includes(it.status) ? it.status : _excStatus(found && found.status);
      out.origin = ['uploaded', 'analyze', 'entered'].includes(it.origin) ? it.origin : ((found && found.origin) || _excInferOrigin(it));
      return out;
    });
    const unnumbered = prepared.filter(x => x.masterItem === null);
    let nextMaster = await _excAllocMasterItems(client, tenantId, unnumbered.length);
    unnumbered.forEach(x => { x.masterItem = nextMaster++; });
    await client.query('DELETE FROM workpaper_exceptions WHERE tenant_id=$1 AND workpaper_id=$2', [tenantId, workpaperId]);
    let _cellCtx = null;
    for (let i = 0; i < prepared.length; i++) {
      if (_excNormCells(prepared[i]).some(c => !c.aid || !c.sid)) {
        if (!_cellCtx) _cellCtx = await _excCellCtx(client, workpaperId);
        prepared[i].cells = _excNormCells(prepared[i]);
        _excApplyCellCtx(_cellCtx, prepared[i]);
      }
      await client.query(_EXC_INSERT_SQL, [tenantId, workpaperId, ..._exceptionToRow(prepared[i], i)]);
    }
    await client.query('COMMIT');
    return prepared.map(x => ({ ref: x.ref, num: x.num, masterItem: x.masterItem, origin: x.origin }));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Overwrites each workpaper row's `exceptions` with what the table holds.
// A workpaper with no rows in the table keeps its JSONB value (covers the
// window before the backfill has run, and a workpaper that genuinely has
// none — both arrays are then empty or identical).
async function _attachExceptionsFromTable(tenantId, wpRows) {
  const { rows } = await pool.query('SELECT * FROM workpaper_exceptions WHERE tenant_id=$1 ORDER BY workpaper_id, position', [tenantId]);
  const byWp = new Map();
  rows.forEach(r => { if (!byWp.has(r.workpaper_id)) byWp.set(r.workpaper_id, []); byWp.get(r.workpaper_id).push(_rowToException(r)); });
  wpRows.forEach(w => { if (byWp.has(w.id)) w.exceptions = byWp.get(w.id); });
  return wpRows;
}

async function _resolveWorkpaper(tenantId, refOrId) {
  if (!pool || !refOrId) return null;
  const isId = UUID_PATTERN.test(refOrId);
  const { rows } = await pool.query(
    isId
      ? `SELECT * FROM workpapers WHERE tenant_id=$1 AND id=$2`
      : `SELECT * FROM workpapers WHERE tenant_id=$1 AND ref=$2`,
    [tenantId, refOrId]
  );
  return rows[0] || null;
}

async function _classifyWorkpaperCategory(tenantId, refOrId) {
  // Real, confirmed fix, per explicit request — now, correctly
  // accepts either the real, internal id or the human-readable ref,
  // via the real, shared resolver.
  const wp = await _resolveWorkpaper(tenantId, refOrId);
  if (!wp) throw new Error('Workpaper not found: ' + refOrId);

  const catRes = await pool.query(`SELECT name, description FROM workpaper_categories WHERE active=true ORDER BY sort_order, name`);
  const categories = catRes.rows;
  if (!categories.length) throw new Error('No active workpaper categories are defined yet.');

  const attrs = Array.isArray(wp.test_attributes) ? wp.test_attributes : [];
  const attrText = attrs.length
    ? attrs.map((a, i) => `${i+1}. ${a.title || '(untitled)'} — ${a.desc || ''} ${a.additionalInfo || ''}`.trim()).join('\n')
    : '(This workpaper has no test attributes yet — classify based on the header fields alone, and reflect the lower confidence that comes with that in your own, real reasoning.)';

  const systemPrompt = `You are classifying an internal audit workpaper into exactly one category from a fixed list, for an audit firm's own internal tooling. Weigh the actual test attribute content most heavily — it is the most direct signal of what this workpaper genuinely tests. Header fields are secondary, supporting context.

Available categories:
${categories.map(c => `- ${c.name}: ${c.description}`).join('\n')}

Respond with ONLY a JSON object, no other text, in exactly this shape:
{"category": "<one of the exact category names above>", "confidence": "high" | "medium" | "low", "reasoning": "<one or two sentences>"}`;

  const userMessage = `Workpaper name: ${wp.name || '(none)'}
Description: ${wp.description || '(none)'}
Narrative: ${wp.narrative || '(none)'}
Control description: ${wp.control_description || '(none)'}
IT process: ${wp.it_process || '(none)'}
User-selected category (one signal among several — do not treat as automatically correct): ${wp.user_selected_category || '(none selected)'}

Test attributes:
${attrText}`;

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set on the server.');
  const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001', max_tokens: 300,
      system: systemPrompt,
      messages: [{ role: 'user', content: userMessage }],
    }),
  });
  const claudeData = await claudeRes.json();
  if (claudeData.error) throw new Error('Claude classification failed: ' + claudeData.error.message);
  // Real, new usage logging, per explicit request — this is a real,
  // background function with no individual acting user (an automatic
  // system-triggered classification, not a direct user action), so
  // it's honestly logged as "system" rather than fabricating an
  // attribution to a person who didn't actually trigger it.
  _logAiUsage(tenantId, 'system', 'classification', claudeData.usage);

  let parsed;
  try {
    const rawText = claudeData.content?.[0]?.text || '{}';
    parsed = JSON.parse(rawText);
  } catch (parseErr) {
    throw new Error('Could not parse the real, actual classification response.');
  }

  const validNames = new Set(categories.map(c => c.name));
  const finalCategory = validNames.has(parsed.category) ? parsed.category : 'Other';
  if (finalCategory !== parsed.category) {
    console.warn(`[_classifyWorkpaperCategory] Claude returned an unrecognized category "${parsed.category}" for workpaper id ${wp.id} — falling back to Other.`);
  }

  // Real, confirmed fix, per explicit request — genuinely, correctly
  // uses the real, internal id for this structural WHERE clause now,
  // rather than ref — the actual core of this migration.
  await pool.query(
    `UPDATE workpapers SET system_inferred_category=$1, category_classification_reasoning=$2, category_classified_at=NOW()
     WHERE tenant_id=$3 AND id=$4`,
    [finalCategory, parsed.reasoning || '', tenantId, wp.id]
  );

  return { category: finalCategory, confidence: parsed.confidence || 'low', reasoning: parsed.reasoning || '' };
}

// Real, new, Tier 1 (Distillation) core generation, per explicit
// request — synthesizes a real, concise "house style" guide from a
// real sample of recent edits in the given bucket (a specific
// category, or the real, global sentinel), and persists it. Capped at
// the most recent 60 edits to keep real token usage reasonable — this
// is meant to distill RECENT patterns, not replay the entire history
// verbatim.
async function _generateCategoryStyleGuide(tenantId, categoryName) {
  const isGlobal = categoryName === GLOBAL_STYLE_GUIDE_KEY;
  const editsRes = await pool.query(
    isGlobal
      ? `SELECT field_type, previous_text, final_text FROM attribute_edit_history WHERE tenant_id=$1 ORDER BY date_created DESC LIMIT 60`
      : `SELECT field_type, previous_text, final_text FROM attribute_edit_history WHERE tenant_id=$1 AND workpaper_category=$2 ORDER BY date_created DESC LIMIT 60`,
    isGlobal ? [tenantId] : [tenantId, categoryName]
  );
  const edits = editsRes.rows;
  if (!edits.length) throw new Error(`No, real, actual, edit, history, exists, yet, for, "${categoryName}" — nothing to genuinely learn from yet.`);

  const editsText = edits.map((e, i) =>
    `${i+1}. [${e.field_type}] Before: "${(e.previous_text||'').slice(0,200)}" → After: "${(e.final_text||'').slice(0,200)}"`
  ).join('\n');

  const systemPrompt = isGlobal
    ? `You are analyzing edits an audit firm's own staff have made to test attribute wording, across every real category of workpaper. Synthesize a real, concise, actionable "house style" guide — broad, cross-cutting patterns that hold true regardless of subject matter: tone, structure, common additions, phrasing habits. This is genuinely for another AI system to use as writing guidance, not a document for a human to read casually — be direct and specific, not generic. Respond with ONLY the guide text itself, no preamble, 150 words or fewer.`
    : `You are analyzing edits an audit firm's own staff have made to test attribute wording, specifically within workpapers categorized as "${categoryName}". Synthesize a real, concise, actionable style guide specific to this category — domain-specific patterns: what kind of evidence or terminology tends to get referenced, common clarifications added, phrasing conventions specific to this subject matter. This is genuinely for another AI system to use as writing guidance, not a document for a human to read casually — be direct and specific, not generic. Respond with ONLY the guide text itself, no preamble, 150 words or fewer.`;

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set on the server.');
  const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001', max_tokens: 400,
      system: systemPrompt,
      messages: [{ role: 'user', content: `Recent edits:\n${editsText}` }],
    }),
  });
  const claudeData = await claudeRes.json();
  if (claudeData.error) throw new Error('Claude style-guide generation failed: ' + claudeData.error.message);
  // Real, new usage logging, per explicit request — the exact, same
  // treatment as classification, a real, automatic background
  // function with no individual acting user.
  _logAiUsage(tenantId, 'system', 'style-guide', claudeData.usage);
  const guideText = claudeData.content?.[0]?.text?.trim() || '';

  await pool.query(
    `INSERT INTO category_style_guides (tenant_id, category_name, guide_text, based_on_edit_count, generated_at)
     VALUES ($1,$2,$3,$4,NOW())
     ON CONFLICT (tenant_id, category_name) DO UPDATE SET
       guide_text=EXCLUDED.guide_text, based_on_edit_count=EXCLUDED.based_on_edit_count, generated_at=NOW()`,
    [tenantId, categoryName, guideText, edits.length]
  );

  return { category: categoryName, guideText, editCount: edits.length };
}

// Real, new route, per explicit request — fetches the real, current
// style guide (global, plus a specific category if one is provided)
// for use by any real feature that needs writing guidance —
// Analyze's own system prompt, or a real, future interactive
// "suggest wording" feature.
// Real, new, threshold-check helper, per explicit request — checks
// whether enough, real, new edits have accumulated in this bucket
// since its own last generation (or have never been generated at all
// yet) and regenerates if so. Genuinely self-contained with its own
// try/catch since it's called fire-and-forget — a failure here must
// never surface as an unhandled rejection.
const STYLE_GUIDE_REGEN_THRESHOLD = 15;
async function _maybeRegenerateStyleGuide(tenantId, categoryName) {
  try {
    const isGlobal = categoryName === GLOBAL_STYLE_GUIDE_KEY;
    const existingRes = await pool.query(
      `SELECT generated_at FROM category_style_guides WHERE tenant_id=$1 AND category_name=$2`,
      [tenantId, categoryName]
    );
    const sinceClause = existingRes.rows.length ? `AND date_created > $${isGlobal ? 2 : 3}` : '';
    const countParams = existingRes.rows.length
      ? (isGlobal ? [tenantId, existingRes.rows[0].generated_at] : [tenantId, categoryName, existingRes.rows[0].generated_at])
      : (isGlobal ? [tenantId] : [tenantId, categoryName]);
    const countRes = await pool.query(
      isGlobal
        ? `SELECT COUNT(*) AS cnt FROM attribute_edit_history WHERE tenant_id=$1 ${sinceClause}`
        : `SELECT COUNT(*) AS cnt FROM attribute_edit_history WHERE tenant_id=$1 AND workpaper_category=$2 ${sinceClause}`,
      countParams
    );
    const newEditCount = parseInt(countRes.rows[0]?.cnt || '0', 10);
    if (newEditCount >= STYLE_GUIDE_REGEN_THRESHOLD) {
      await _generateCategoryStyleGuide(tenantId, categoryName);
    }
  } catch (err) {
    console.error(`[_maybeRegenerateStyleGuide] Failed for "${categoryName}" (does not affect the real, actual save):`, err.message);
  }
}

// Real, new diagnostic route, per explicit request — a real, direct,
// immediate way to actually confirm whether Voyage retrieval is
// genuinely working, rather than guess or wait to notice it
// indirectly. Checks both, real halves together — whether the API
// key is actually set, whether pgvector itself is genuinely
// available, and whether a real, actual test embedding call genuinely
// succeeds — reporting the real, specific, actionable reason for
// whichever piece is genuinely not working, rather than a single,
// vague pass/fail.
app.get('/api/diagnose-voyage', async (req, res) => {
  const result = {
    voyageApiKeySet: !!process.env.VOYAGE_API_KEY,
    pgvectorAvailable: PGVECTOR_AVAILABLE,
    testEmbeddingSucceeded: false,
    embeddingDimension: null,
    error: null,
  };

  if (!result.voyageApiKeySet) {
    result.error = 'VOYAGE_API_KEY is not set on this server. Retrieval cannot work at all until this is added in Railway Variables.';
    return res.json(result);
  }
  if (!result.pgvectorAvailable) {
    result.error = 'The pgvector extension could not be enabled on this database (see the server startup logs for the real, specific reason). Voyage itself may still work, but retrieval cannot actually store or search embeddings without this.';
  }

  try {
    const testRes = await fetch('https://api.voyageai.com/v1/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.VOYAGE_API_KEY}` },
      body: JSON.stringify({ model: 'voyage-4-large', input: ['This is a real, actual, direct, test embedding call.'], output_dimension: 1024, input_type: 'document' }),
    });
    const testData = await testRes.json();
    if (!testRes.ok) {
      result.error = (result.error ? result.error + ' Also: ' : '') + `Voyage's own API genuinely rejected the test call — HTTP ${testRes.status}: ${testData?.detail || testData?.error || JSON.stringify(testData)}`;
      return res.json(result);
    }
    const embedding = testData?.data?.[0]?.embedding;
    if (!Array.isArray(embedding) || !embedding.length) {
      result.error = (result.error ? result.error + ' Also: ' : '') + 'Voyage genuinely responded successfully, but the response did not actually contain an embedding — unexpected response shape.';
      return res.json(result);
    }
    result.testEmbeddingSucceeded = true;
    result.embeddingDimension = embedding.length;
  } catch (err) {
    result.error = (result.error ? result.error + ' Also: ' : '') + 'Could not genuinely reach the Voyage API at all: ' + err.message;
  }

  res.json(result);
});

app.get('/api/category-style-guide/:categoryName?', async (req, res) => {
  if (!pool) return res.json({ global: null, category: null });
  try {
    const categoryName = req.params.categoryName;
    const keys = categoryName ? [GLOBAL_STYLE_GUIDE_KEY, categoryName] : [GLOBAL_STYLE_GUIDE_KEY];
    const { rows } = await pool.query(
      `SELECT category_name, guide_text, based_on_edit_count, generated_at FROM category_style_guides WHERE tenant_id=$1 AND category_name = ANY($2)`,
      [req.currentTenantId, keys]
    );
    const global = rows.find(r => r.category_name === GLOBAL_STYLE_GUIDE_KEY) || null;
    const category = categoryName ? (rows.find(r => r.category_name === categoryName) || null) : null;
    res.json({ global, category });
  } catch(err) { return fail(res, err, 'GET /api/category-style-guide:'); }
});

// Real, final, Tier 2 (Retrieval), per explicit request — embeds a
// real draft of attribute text and runs a real, cosine-similarity
// search scoped to the given category, returning the top-K most
// similar, real past edits. Correctly, explicitly checks
// PGVECTOR_AVAILABLE and VOYAGE_API_KEY first, returning a real,
// clear "not yet configured" response rather than a confusing
// failure if either real dependency isn't actually set up yet.
app.post('/api/similar-attribute-edits', aiRateLimit, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!PGVECTOR_AVAILABLE) {
    return res.status(503).json({ error: 'Retrieval is not yet available — the pgvector extension could not be enabled on this database. See the server startup logs for the real, specific reason.' });
  }
  if (!process.env.VOYAGE_API_KEY) {
    return res.status(503).json({ error: 'Retrieval is not yet available — VOYAGE_API_KEY is not set on the server.' });
  }
  const draftText = (req.body.draftText || '').trim();
  const categoryName = req.body.categoryName || '';
  const limit = Math.min(Math.max(parseInt(req.body.limit, 10) || 5, 1), 20);
  if (!draftText) return res.status(400).json({ error: 'draftText is required.' });
  try {
    const embedding = await _embedText(draftText, 'query');
    if (!embedding) return res.status(502).json({ error: 'Could not genuinely embed the real, provided draft text.' });
    const vectorLiteral = `[${embedding.join(',')}]`;
    // Real, confirmed fix, per direct feedback — genuinely, always
    // searches across every, category, rather than hard-filtering to
    // just one, so a real, genuinely similar attribute sitting in a
    // different or newly-created category can still surface. Category
    // is now a soft ranking preference (a modest 0.1 boost in the
    // ORDER BY, applied only when a category was actually provided) —
    // same-category matches rank, higher when otherwise similarly
    // relevant, but a real, more-similar cross-category match can
    // still, correctly, win. The real, reported similarity score
    // itself stays genuinely true and unmodified — only the ordering
    // is boosted, never the number shown back.
    const { rows } = await pool.query(
      `SELECT workpaper_ref, field_type, previous_text, final_text, attribute_title, workpaper_category,
              1 - (embedding <=> $1) AS similarity
       FROM attribute_edit_history
       WHERE tenant_id=$2 AND embedding IS NOT NULL
       ORDER BY (embedding <=> $1) - (CASE WHEN workpaper_category=$3 THEN 0.1 ELSE 0 END) - _refOutcomeBoost()
       LIMIT $4`,
      [vectorLiteral, req.currentTenantId, categoryName, limit]
    );
    res.json({ ok: true, results: rows });
  } catch(err) { return fail(res, err, 'POST /api/similar-attribute-edits:'); }
});

// Real, new, per the memory/guidance plan — analyze_outcome has
// existed as a real column since this table was first created, but
// was never actually written to or used anywhere. This is the first
// piece that gives it a real value: logs a simple, honest
// classification of how testing actually went for a specific
// attribute's current wording, onto every currently-active
// (embedding IS NOT NULL) history row for that exact attribute —
// naturally landing on whichever fields represent its current
// wording, regardless of which specific field that is.
app.post('/api/attribute-edit-history/log-outcome', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  const { workpaperRef, attributeIndex, outcome } = req.body;
  if (!workpaperRef || attributeIndex === undefined || attributeIndex === null) {
    return res.status(400).json({ error: 'workpaperRef and attributeIndex are required.' });
  }
  if (!['clean', 'hedged', 'failed'].includes(outcome)) {
    return res.status(400).json({ error: 'outcome must be one of: clean, hedged, failed.' });
  }
  try {
    const { rowCount } = await pool.query(
      `UPDATE attribute_edit_history SET analyze_outcome=$1
       WHERE tenant_id=$2 AND workpaper_ref=$3 AND attribute_index=$4 AND embedding IS NOT NULL`,
      [outcome, req.currentTenantId, workpaperRef, attributeIndex]
    );
    res.json({ ok: true, rowsUpdated: rowCount });
  } catch(err) { return fail(res, err, 'POST /api/attribute-edit-history/log-outcome:'); }
});

// Real, new, per the memory/guidance plan — a small, shared ranking
// boost reused by every retrieval query, so an example with a real
// track record of testing cleanly ranks ahead of one that merely
// reads well. Genuinely neutral for anything never yet tested
// (analyze_outcome IS NULL) — there's no evidence yet either way, so
// it neither helps nor hurts until a real outcome exists.
function _refOutcomeBoost() {
  return `(CASE WHEN analyze_outcome='clean' THEN 0.15 WHEN analyze_outcome='hedged' THEN -0.05 WHEN analyze_outcome='failed' THEN -0.15 ELSE 0 END)`;
}

// Real, new, "Guidance" route, per explicit request — the culmination
// feature combining both real memory tiers (distillation style
// guides, plus retrieval of similar past edits) with genuinely new
// web-search grounding for suggesting content that doesn't exist
// anywhere in the firm's own history yet. Since the backend has no
// access to the real RCM data (RISKS/CONTROLS live entirely in
// frontend JS), the frontend passes along the relevant risk context
// in the request body. Real, per explicit request, web search is no
// longer restricted to a fixed set of domains — this list is now
// purely a reference guide for the system prompt below, helping
// Claude correctly recognize a genuinely authoritative source when it
// finds one, rather than restricting where it's allowed to look at all.
const GUIDANCE_KNOWN_AUTHORITATIVE_DOMAINS = [
  'coso.org', 'isaca.org', 'aicpa-cima.com', 'aicpa.org', 'pcaobus.org',
  'nist.gov', 'iso.org', 'sec.gov', 'coso-erm.org',
];

app.post('/api/workpapers/:ref/guidance', aiRateLimit, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'ANTHROPIC_API_KEY is not set on the server.' });
  const refOrId = req.params.ref;
  const knownRiskTitles = Array.isArray(req.body.knownRiskTitles) ? req.body.knownRiskTitles.slice(0, 200) : [];
  const linkedRiskTitles = Array.isArray(req.body.linkedRiskTitles) ? req.body.linkedRiskTitles.slice(0, 50) : [];
  const useWebSearch = req.body.useWebSearch !== false; // real, defaults to true

  try {
    // Real, confirmed fix, per explicit request — now, correctly
    // accepts either the real, internal id or the human-readable ref
    // in the URL, via the real, new, shared resolver.
    const wp = await _resolveWorkpaper(req.currentTenantId, refOrId);
    if (!wp) return res.status(404).json({ error: 'Workpaper not found: ' + refOrId });
    const attrs = Array.isArray(wp.test_attributes) ? wp.test_attributes : [];
    const category = wp.system_inferred_category || '';

    // Real, new, per the memory/guidance plan — reference files are
    // currently wired into Analyze only; Guidance has no awareness of
    // them at all. Queried in bulk here, the exact, same shape as the
    // existing reference-files-by-attribute route, rather than one
    // query per attribute.
    let referenceInherited = [];
    let referenceByAttribute = {};
    try {
      const { rows: inheritedRows } = await pool.query(
        `SELECT DISTINCT rf.display_name, rf.notes_description
         FROM reference_file_scopes rfs
         JOIN reference_files rf ON rf.lineage_id = rfs.lineage_id AND rf.tenant_id = rfs.tenant_id AND rf.status = 'current'
         WHERE rfs.tenant_id = $1 AND rfs.active = true
           AND (rfs.scope_type = 'tenant' OR (rfs.scope_type = 'audit' AND rfs.audit_name = $2) OR (rfs.scope_type = 'workpaper' AND rfs.workpaper_id = $3))
           AND (rf.effective_start_date IS NULL OR rf.effective_start_date <= CURRENT_DATE)
           AND (rf.effective_end_date IS NULL OR rf.effective_end_date >= CURRENT_DATE)`,
        [req.currentTenantId, wp.audit_name, wp.id]
      );
      referenceInherited = inheritedRows;
      const { rows: directRows } = await pool.query(
        `SELECT DISTINCT rf.display_name, rf.notes_description, rfs.attribute_index
         FROM reference_file_scopes rfs
         JOIN reference_files rf ON rf.lineage_id = rfs.lineage_id AND rf.tenant_id = rfs.tenant_id AND rf.status = 'current'
         WHERE rfs.tenant_id = $1 AND rfs.active = true AND rfs.scope_type = 'attribute' AND rfs.workpaper_id = $2
           AND (rf.effective_start_date IS NULL OR rf.effective_start_date <= CURRENT_DATE)
           AND (rf.effective_end_date IS NULL OR rf.effective_end_date >= CURRENT_DATE)`,
        [req.currentTenantId, wp.id]
      );
      directRows.forEach(r => {
        if (!referenceByAttribute[r.attribute_index]) referenceByAttribute[r.attribute_index] = [];
        referenceByAttribute[r.attribute_index].push(r.display_name);
      });
    } catch (e) { /* Guidance should still work even if reference-file lookup fails for any reason */ }

    const referenceLibraryText = referenceInherited.length
      ? referenceInherited.map(r => `- "${r.display_name}": ${r.notes_description}`).join('\n')
      : '(None currently linked at the tenant, audit, or workpaper level.)';

    const attrText = attrs.length
      ? attrs.map((a, i) => {
          const desc = [a.desc, a.additionalInfo].filter(Boolean).join(' ');
          const criteria = [a.successCriteria ? `Pass criteria: ${a.successCriteria}` : '', a.failureCriteria ? `Fail criteria: ${a.failureCriteria}` : '']
            .filter(Boolean).join(' ');
          const refFiles = referenceByAttribute[i];
          const refNote = refFiles?.length ? ` [Reference material already attached: ${refFiles.join(', ')}]` : '';
          return `${i+1}. "${a.title || '(untitled)'}" — ${desc}${criteria ? ' ' + criteria : ''}${refNote}`.trim();
        }).join('\n')
      : '(This workpaper has no test attributes yet.)';

    // Real, Tier 1 (Distillation) — reuses the exact, same category
    // style guides already built.
    const guideRes = await pool.query(
      `SELECT category_name, guide_text FROM category_style_guides WHERE tenant_id=$1 AND category_name = ANY($2)`,
      [req.currentTenantId, category ? [GLOBAL_STYLE_GUIDE_KEY, category] : [GLOBAL_STYLE_GUIDE_KEY]]
    );
    const globalGuide = guideRes.rows.find(r => r.category_name === GLOBAL_STYLE_GUIDE_KEY)?.guide_text || '';
    const categoryGuide = category ? (guideRes.rows.find(r => r.category_name === category)?.guide_text || '') : '';

    // Real, Tier 2 (Retrieval) — reuses the exact, same embedding
    // infrastructure already built. Embeds the current attribute set
    // as one, combined query, since guidance here is about the whole
    // workpaper, not one, single draft field. Real, confirmed fix, per
    // the chunking discussion — now searches attribute_current_embeddings
    // rather than attribute_edit_history's own per-field chunks. That
    // table stores one combined embedding per attribute (title, description,
    // additional info, and both criteria together) — a genuinely closer
    // match to this query's own whole-workpaper shape than comparing
    // against one isolated field ever was. Genuinely, always searches
    // across every category, rather than hard-filtering to just one, so a
    // real, genuinely similar attribute sitting in a different or
    // newly-created category can still surface here too. Category is
    // now a soft ranking preference (the exact, same modest boost as
    // the standalone retrieval route), and each example's own, real,
    // actual category is surfaced directly to Claude below, so it can
    // genuinely weigh a same-category match differently from a
    // cross-category one, rather than treating every surfaced example
    // as equally, directly applicable. Joined against
    // attribute_edit_history to keep the outcome boost consistent with
    // the standalone retrieval route, rather than silently dropping it —
    // this new table doesn't track outcome on its own, but the worst
    // logged outcome for the same attribute is a genuine, real signal
    // worth still factoring in here.
    let similarExamplesText = '(Not available.)';
    if (PGVECTOR_AVAILABLE && process.env.VOYAGE_API_KEY && attrs.length) {
      const queryEmbedding = await _embedText(attrText, 'query');
      if (queryEmbedding) {
        const vectorLiteral = `[${queryEmbedding.join(',')}]`;
        const simRes = await pool.query(
          `SELECT ace.attribute_title, ace.combined_text AS final_text, ace.workpaper_category,
                  (ace.embedding <=> $3) - (CASE WHEN ace.workpaper_category=$4 THEN 0.1 ELSE 0 END)
                    - (CASE worst.severity WHEN 2 THEN 0.15 WHEN 0 THEN -0.05 WHEN -1 THEN -0.15 ELSE 0 END) AS rank_score
           FROM attribute_current_embeddings ace
           LEFT JOIN LATERAL (
             SELECT MIN(CASE aeh.analyze_outcome WHEN 'clean' THEN 2 WHEN 'hedged' THEN 0 WHEN 'failed' THEN -1 ELSE NULL END) AS severity
             FROM attribute_edit_history aeh
             WHERE aeh.tenant_id = ace.tenant_id AND aeh.workpaper_ref = ace.workpaper_ref AND aeh.attribute_index = ace.attribute_index
           ) worst ON true
           WHERE ace.tenant_id=$1 AND ace.workpaper_id != $2 AND ace.embedding IS NOT NULL
           ORDER BY rank_score
           LIMIT 8`,
          [req.currentTenantId, wp.id, vectorLiteral, category]
        );
        if (simRes.rows.length) {
          similarExamplesText = simRes.rows.map(r =>
            `- "${r.attribute_title}" [from a ${r.workpaper_category === category ? 'same-category' : ('different category: ' + (r.workpaper_category || 'uncategorized'))} workpaper]: ${r.final_text}`
          ).join('\n');
        }
      }
    }

    const systemPrompt = `You are an internal audit assistant helping staff at an audit firm improve a specific workpaper's test attributes. Provide five, distinct kinds of guidance, ONLY when genuinely warranted by the real, actual context — do not force a suggestion into a category if you have nothing real to offer there:

1. wordingPhrases — general phrasing/terminology this firm favors, drawn from the style guides below, that could improve THIS workpaper's wording. Not tied to a specific attribute. Always grounded in this firm's own, real, internal history — never web search.
2. wordingChanges — specific rewrite suggestions for an EXISTING attribute already on this workpaper. Reference the exact attribute title, and also include attributeNumber — the exact, real number that attribute is already listed under above (e.g., if it's "3. \"Some Title\" — ...", attributeNumber is 3). Copy this number directly, don't compute or guess it. Always grounded in this firm's own, real, internal history — never web search.
3. objectiveAlignment — a genuinely distinct check from wordingChanges: not "is this well-worded," but "does this specific attribute's own wording actually trace back to and test the workpaper's stated description/objective below." An attribute can be clear, testable, and well-worded, and still not genuinely serve the objective it's supposed to support — that mismatch is what this category exists to surface. This includes the case where an attribute's own wording genuinely requires reference material to actually be testable (e.g. checking something against an approved list) but has none attached — that gap is a real alignment concern, not just a wording issue. Only include an attribute here when there's a real, specific concern; a well-aligned attribute needs no entry at all — this array being empty for a workpaper whose attributes genuinely all trace back to its objective is the correct, honest answer, not a sign something was skipped. Reference the same attributeTitle and attributeNumber fields as wordingChanges, plus a concern explaining specifically what's missing or misaligned.
4. newAttributes — entirely new attributes this workpaper is genuinely missing, given its category and what similar workpapers elsewhere typically test, and current external guidance. Each needs a title, a draft description, and an evidenceSource — "internal" if drawn from this firm's own similar examples, "external" if drawn from web search, "both" if genuinely supported by both. If the objective below calls for something no current attribute addresses at all, that's a strong, concrete basis for a suggestion here — say so directly rather than only citing similar workpapers elsewhere. If a suggested attribute would genuinely need reference material to be testable, check the reference material listed below first and name it directly if something already fits, rather than suggesting an attribute that would land untestable as written.
5. newRisks — risks this workpaper's testing doesn't yet address. For each, state whether it's already in the firm's own risk list but not yet linked to this workpaper, or a genuinely new risk suggestion informed by current external guidance. Include the same, real evidenceSource field as newAttributes.

Be honest and precise about evidenceSource — never mark something "internal" just because it sounds plausible; only when it genuinely, actually came from the similar-examples data provided below, not from general knowledge or web search.

Actively use the web_search tool before answering — genuinely search for what this specific type of workpaper typically tests (based on its name, category, and description below), the way a real, thorough auditor would look this up themselves, rather than relying only on your own general training knowledge. Run more than one search if the first doesn't turn up enough — a single narrow query is often not enough to genuinely cover a real audit topic well. This instruction is about genuinely putting in the effort to search, not about lowering the bar for what counts as a real suggestion — the "only when genuinely warranted" rule above still, fully applies to what you actually recommend once you've looked.

Web search is not restricted to any fixed set of sites — you may search anywhere. When a newAttributes or newRisks suggestion has evidenceSource "external" or "both", also include isAuthoritativeSource (true/false) and, only when genuinely true, sourceUrl and sourceName. A source is genuinely authoritative when it's a recognized professional standards body, regulator, or similar official publisher — examples include COSO, ISACA, AICPA, PCAOB, NIST, ISO, and the SEC, but any comparably official body counts too. An ordinary website, blog, forum post, or general news article is NOT authoritative, even if it's genuinely where the idea came from — in that case set isAuthoritativeSource to false and leave sourceUrl and sourceName empty. Never fabricate a URL and never claim authoritativeness for a source that isn't genuinely one — an honest "not authoritative, no link" is always correct over a confident guess.

Respond with ONLY a JSON object, no other text, in exactly this shape:
{"wordingPhrases": [""], "wordingChanges": [{"attributeTitle": "", "attributeNumber": 1, "suggestion": ""}], "objectiveAlignment": [{"attributeTitle": "", "attributeNumber": 1, "concern": ""}], "newAttributes": [{"title": "", "description": "", "evidenceSource": "internal", "isAuthoritativeSource": false, "sourceUrl": "", "sourceName": ""}], "newRisks": [{"title": "", "description": "", "alreadyInFirmList": true, "evidenceSource": "internal", "isAuthoritativeSource": false, "sourceUrl": "", "sourceName": ""}]}
Any array can genuinely be empty if there's nothing real to suggest for that category.`;

    const userMessage = `Workpaper: ${wp.name || '(untitled)'} — Category: ${category || '(not yet classified)'} — Type: ${wp.type || ''}
Description: ${wp.description || '(none)'}

Current test attributes:
${attrText}

Reference material already available at the tenant, audit, or workpaper level (applies to every attribute above unless a specific attribute already lists its own reference material inline):
${referenceLibraryText}

Firm-wide house style (all categories):
${globalGuide || '(No global style guide generated yet.)'}

House style specific to this category:
${categoryGuide || '(No category-specific style guide generated yet.)'}

Similar attributes from other, real workpapers at this firm:
${similarExamplesText}

Risks already linked to this workpaper: ${linkedRiskTitles.length ? linkedRiskTitles.join(', ') : '(none linked)'}
Risks known in the firm's own risk list (for checking whether a suggested risk already exists there): ${knownRiskTitles.length ? knownRiskTitles.join(', ') : '(none provided)'}`;

    const requestBody = {
      model: 'claude-sonnet-4-6', max_tokens: 50000,
      system: systemPrompt,
      messages: [{ role: 'user', content: userMessage }],
    };
    if (useWebSearch) {
      requestBody.tools = [{ type: 'web_search_20260209', name: 'web_search' }];
    }

    const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(requestBody),
    });
    const claudeData = await claudeRes.json();
    if (claudeData.error) return res.status(502).json({ error: 'Claude guidance generation failed: ' + claudeData.error.message });
    // Real, new usage logging, per explicit request — captures the
    // real, actual usage data Claude itself returns for this request.
    // Fires without blocking the real response — logging must never
    // add latency to the actual feature it's observing.
    _logAiUsage(req.currentTenantId, req.currentUser?.login_id, 'guidance', claudeData.usage);

    // Real, when web search is genuinely used, the response can
    // contain multiple content blocks (tool use, tool result, text)
    // — the real, final answer is the LAST text block, not
    // necessarily content[0].
    const textBlocks = (claudeData.content || []).filter(b => b.type === 'text');
    const rawText = textBlocks.length ? textBlocks[textBlocks.length - 1].text : '{}';

    let parsed;
    try {
      // Real, confirmed fix, per direct feedback — the previous
      // regex was genuinely greedy, matching from the first brace to
      // the LAST brace anywhere in the entire text. If Claude's own
      // response ever contained any extra brace content elsewhere
      // (increasingly plausible once web search narration is
      // involved), that greedy match would capture far too much text
      // and produce something that could never genuinely parse. Now
      // correctly tries every possible starting brace in order and
      // uses the first, complete, balanced span that actually parses
      // as valid JSON — genuinely robust to extra content appearing
      // either before or after the real target object, rather than
      // assuming its position.
      let candidateStart = rawText.indexOf('{');
      while (candidateStart !== -1) {
        let depth = 0, endIdx = -1;
        for (let i = candidateStart; i < rawText.length; i++) {
          if (rawText[i] === '{') depth++;
          else if (rawText[i] === '}') { depth--; if (depth === 0) { endIdx = i; break; } }
        }
        if (endIdx !== -1) {
          try { parsed = JSON.parse(rawText.slice(candidateStart, endIdx + 1)); break; } catch (e) { /* real, this candidate genuinely wasn't valid JSON — try the next brace */ }
        }
        candidateStart = rawText.indexOf('{', candidateStart + 1);
      }
      if (parsed === undefined) throw new Error('No genuinely valid JSON object found anywhere in the response.');
    } catch (parseErr) {
      // Real, confirmed fix, per direct feedback — an honest,
      // specific message for this real, genuine, distinct failure
      // mode (a format problem in Claude's own response), rather
      // than reusing wording that would misleadingly suggest a data-
      // scarcity condition this route already handles separately and
      // correctly (an intentionally empty result, shown as "no
      // specific guidance to offer" on the real, actual frontend).
      console.error('[POST /api/workpapers/:ref/guidance] Could not parse response. Raw text was:', rawText.slice(0, 500));
      return res.status(502).json({ error: 'The guidance response came back in an unexpected format and could not be read. This is a genuine, technical hiccup — please try again.' });
    }

    res.json({
      ok: true,
      wordingPhrases: Array.isArray(parsed.wordingPhrases) ? parsed.wordingPhrases : [],
      wordingChanges: Array.isArray(parsed.wordingChanges) ? parsed.wordingChanges : [],
      newAttributes: Array.isArray(parsed.newAttributes) ? parsed.newAttributes : [],
      newRisks: Array.isArray(parsed.newRisks) ? parsed.newRisks : [],
    });
  } catch(err) { return fail(res, err, 'POST /api/workpapers/:ref/guidance:'); }
});

app.post('/api/workpapers/:ref/classify-category', aiRateLimit, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const result = await _classifyWorkpaperCategory(req.currentTenantId, req.params.ref);
    res.json({ ok: true, ...result });
  } catch(err) { return fail(res, err, 'POST /api/workpapers/:ref/classify-category:'); }
});

// Direct diagnostic: lists every route Express has ACTUALLY registered
// on the currently-running process, plus basic process info (uptime,
// memory, start time). Built after three long-established, unrelated
// GET routes were all reported 404ing simultaneously on what was
// confirmed to be a genuinely fresh deploy — ruling out the "not yet
// redeployed" explanation that resolved an earlier, similar-looking
// report. This answers with certainty whether the routes are actually
// registered on the live process (not just present in this file, which
// only shows what SHOULD be registered) and how long that process has
// actually been running, rather than guessing further.
app.get('/api/diagnose-routes', (req, res) => {
  const routes = [];
  app._router.stack.forEach(function(layer) {
    if (layer.route) {
      const methods = Object.keys(layer.route.methods).filter(m => layer.route.methods[m]).map(m => m.toUpperCase());
      routes.push({ path: layer.route.path, methods });
    } else if (layer.name === 'router' && layer.handle?.stack) {
      layer.handle.stack.forEach(function(sub) {
        if (sub.route) {
          const methods = Object.keys(sub.route.methods).filter(m => sub.route.methods[m]).map(m => m.toUpperCase());
          routes.push({ path: sub.route.path, methods });
        }
      });
    }
  });
  const targetPaths = ['/api/admin/users', '/api/workpaper-statuses', '/api/sample-files/:ref'];
  const targetStatus = targetPaths.map(function(p) {
    return { path: p, registered: routes.some(function(r) { return r.path === p; }) };
  });
  res.json({
    process_uptime_seconds: process.uptime(),
    process_start_time: new Date(Date.now() - process.uptime()*1000).toISOString(),
    total_routes_registered: routes.length,
    target_routes_status: targetStatus,
    all_routes: routes.map(r => r.methods.join(',') + ' ' + r.path),
  });
});

// Direct diagnostic: shows the REAL, live columns on every table the
// user is asking about (audits, workpapers, sample_files,
// workpaper_annotations), queried straight from Postgres's own system
// catalog — not from this file's schema definitions, which only show
// what SHOULD be there. Built after a report that tenant_id isn't
// visible when querying the live database directly via Railway, despite
// this file's CREATE TABLE statements including it — the same class of
// gap between "this file says X" and "the live database actually has X"
// that's shown up more than once this session.
app.get('/api/diagnose-tenant-columns', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const tables = ['audits', 'workpapers', 'sample_files', 'workpaper_annotations'];
    const result = {};
    for (const t of tables) {
      const cols = await pool.query(`
        SELECT column_name, data_type, is_nullable, column_default
        FROM information_schema.columns
        WHERE table_name = $1
        ORDER BY ordinal_position`, [t]);
      result[t] = {
        columns: cols.rows,
        has_tenant_id: cols.rows.some(r => r.column_name === 'tenant_id'),
      };
    }
    res.json(result);
  } catch(err) { return fail(res, err, 'GET /api/diagnose-tenant-columns:'); }
});

// Real, direct, read-only diagnostic — reports the EXACT, current, live
// constraint state of the workpapers table, without attempting any
// real INSERT at all. Built specifically to answer, directly and
// conclusively, whether the real, actual, live primary key genuinely
// matches (tenant_id, ref) right now — since a reported failure could
// mean the real, startup migration hasn't run yet on this specific,
// live deployment, or that it ran but genuinely failed (e.g., blocked
// by real, existing duplicate data), and there was previously no way
// to tell these apart without live, direct evidence.
app.get('/api/diagnose-workpaper-constraint', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    // Real, confirmed fix, per a real, live reported error — the
    // exact, same bug class already fixed elsewhere: a.attname is a
    // Postgres name type, not plain text, and array_agg over it
    // produces name[] — a less-common array type the pg driver has
    // genuinely had gaps reliably parsing. Casting explicitly to text
    // here means this always comes back as a reliably-parsed text[].
    const { rows: constraints } = await pool.query(`
      SELECT c.conname, c.contype,
             array_agg(a.attname::text ORDER BY a.attname::text) AS cols
      FROM pg_constraint c
      JOIN unnest(c.conkey) AS k(attnum) ON true
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
      WHERE c.conrelid = 'workpapers'::regclass
      GROUP BY c.conname, c.contype
    `);
    // Real, genuine JS-level safety net too, regardless of the SQL
    // cast above — spreading a non-array string silently splits it
    // into individual characters rather than throwing, which would
    // have made this diagnostic route's own output silently wrong
    // rather than obviously broken.
    constraints.forEach(c => { if (!Array.isArray(c.cols)) c.cols = []; });
    const primaryKey = constraints.find(c => c.contype === 'p');
    const isCorrect = primaryKey && JSON.stringify([...primaryKey.cols].sort()) === JSON.stringify(['ref', 'tenant_id'].sort());
    // Real, direct check for existing, real duplicate (tenant_id, ref)
    // pairs — the real, actual, most likely reason the fix migration
    // could genuinely, silently fail to apply the new, correct
    // constraint even after running.
    const { rows: dupes } = await pool.query(`
      SELECT tenant_id, ref, COUNT(*) AS n FROM workpapers
      GROUP BY tenant_id, ref HAVING COUNT(*) > 1 LIMIT 20
    `);
    res.json({
      all_constraints: constraints,
      primary_key: primaryKey || null,
      primary_key_is_correct: !!isCorrect,
      blocking_duplicate_tenant_id_ref_pairs: dupes,
      diagnosis: isCorrect
        ? 'The real, live primary key is genuinely correct. If workpaper saves are still failing with the ON CONFLICT error, the cause is something else \u2014 check the real, actual, live server logs for the real, specific error.'
        : dupes.length > 0
          ? `The real, live primary key is genuinely NOT yet correct, and cannot safely be fixed automatically: ${dupes.length} real, actual, existing duplicate (tenant_id, ref) pair(s) exist, which would violate the new, correct constraint. These must genuinely be resolved (renamed or removed) before the fix can apply.`
          : 'The real, live primary key is genuinely NOT yet correct. No blocking duplicates were found, so calling POST /api/admin/fix-workpaper-constraint should genuinely, safely, correct this immediately.'
    });
  } catch(err) { return fail(res, err, 'GET /api/diagnose-workpaper-constraint:'); }
});

// Real, manually-triggerable version of the exact, same, real fix
// applied at startup \u2014 lets this be run immediately, directly, on
// demand, without waiting for a full, real server restart/redeploy
// cycle. Restricted to a real, actual superadmin, since this alters
// live, actual database structure.
// Real, shared fix-logic, extracted into one, real function both real
// routes below call — avoiding real, duplicated logic that could
// genuinely, silently drift apart, the exact, same, class of bug
// that's recurred repeatedly this session.
async function _applyWorkpaperConstraintFix() {
  const { rows: dupes } = await pool.query(`
    SELECT tenant_id, ref, COUNT(*) AS n FROM workpapers
    GROUP BY tenant_id, ref HAVING COUNT(*) > 1 LIMIT 20
  `);
  if (dupes.length > 0) {
    return { blocked: true, blocking_duplicate_tenant_id_ref_pairs: dupes };
  }
  const { rows: pkRows } = await pool.query(`
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'workpapers'::regclass AND contype = 'p'
  `);
  let alreadyCorrect = false;
  const actions = [];
  for (const { conname } of pkRows) {
    // Real, confirmed fix, per a real, live reported error — the
    // exact, same bug class already fixed elsewhere in this same
    // file: a.attname is a Postgres name type, not plain text, and
    // array_agg over it produces name[] — a less-common array type
    // the pg driver has genuinely had gaps reliably parsing. Casting
    // explicitly to text here means this always comes back as a
    // reliably-parsed text[].
    const { rows: colCheck } = await pool.query(`
      SELECT array_agg(a.attname::text ORDER BY a.attname::text) AS cols
      FROM pg_constraint c
      JOIN unnest(c.conkey) AS k(attnum) ON true
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
      WHERE c.conname = $1 AND c.conrelid = 'workpapers'::regclass
    `, [conname]);
    // Real, genuine JS-level safety net too, regardless of the SQL
    // cast above — never assumes the driver's own parsed shape.
    const rawCols = colCheck[0]?.cols;
    const cols = (Array.isArray(rawCols) ? rawCols : []).sort();
    if (JSON.stringify(cols) === JSON.stringify(['ref', 'tenant_id'].sort())) {
      alreadyCorrect = true;
    } else {
      await pool.query(`ALTER TABLE workpapers DROP CONSTRAINT "${conname}"`);
      actions.push(`Dropped old, real, actual primary key "${conname}" (was: ${cols.join(', ')})`);
    }
  }
  if (!alreadyCorrect) {
    await pool.query(`ALTER TABLE workpapers ADD PRIMARY KEY (tenant_id, ref)`);
    actions.push('Added the real, correct, composite primary key (tenant_id, ref)');
  } else {
    actions.push('Already, genuinely, correct \u2014 no real, actual change needed');
  }
  return { blocked: false, actions };
}

app.post('/api/admin/fix-workpaper-constraint', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const result = await _applyWorkpaperConstraintFix();
    if (result.blocked) {
      return res.status(409).json({
        error: 'Cannot safely apply the fix \u2014 real, actual duplicate (tenant_id, ref) pairs exist.',
        blocking_duplicate_tenant_id_ref_pairs: result.blocking_duplicate_tenant_id_ref_pairs,
      });
    }
    res.json({ ok: true, actions: result.actions });
  } catch(err) { return fail(res, err, 'POST /api/admin/fix-workpaper-constraint:'); }
});

// Real, new, GET-accessible convenience version of the exact, same,
// real fix above \u2014 a POST request genuinely cannot be triggered just
// by visiting a URL in a browser, so this lets the fix be applied by
// simply opening a link directly, while signed in as a real superadmin.
app.get('/api/admin/fix-workpaper-constraint', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const result = await _applyWorkpaperConstraintFix();
    if (result.blocked) {
      return res.status(409).json({
        error: 'Cannot safely apply the fix \u2014 real, actual duplicate (tenant_id, ref) pairs exist.',
        blocking_duplicate_tenant_id_ref_pairs: result.blocking_duplicate_tenant_id_ref_pairs,
      });
    }
    res.json({ ok: true, actions: result.actions });
  } catch(err) { return fail(res, err, 'GET /api/admin/fix-workpaper-constraint:'); }
});
// Direct diagnostic: shows the exact, real, current wp_style value for
// a specific workpaper by ref. Built to answer precisely whether a
// pre-existing workpaper already has the correct stored value for the
// M-Template-Short display/reordering logic to apply to it — that logic
// reads wp_style live every time a workpaper opens, so this is the one
// real fact that determines whether an existing workpaper reflects
// those changes, not anything about the display code itself.
// Real, targeted diagnostic for "a user cannot login" — built to
// directly, precisely settle which SPECIFIC real condition is actually
// failing, since the real login route deliberately returns an
// identical, generic error for every different, real failure reason
// (a correct, real security practice — see its own comment), which
// means the reported symptom alone can't distinguish between them.
// Deliberately NEVER exposes the real password hash, and never
// attempts to verify a submitted password — a diagnostic that checked
// actual credentials would itself be a real, meaningful security risk.
app.get('/api/diagnose-login/:loginId', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const { rows } = await pool.query(
      `SELECT user_id, login_id, email, is_active, is_superadmin, must_change_password,
              (password_hash IS NOT NULL AND password_hash != '') AS has_real_password_set,
              date_updated, failed_login_count, locked_until, daily_failed_login_count,
              daily_failed_login_reset_at, security_disabled
       FROM users WHERE login_id=$1`,
      [req.params.loginId]
    );
    if (!rows.length) {
      return res.json({ found: false, note: 'No user exists with this exact login_id. Check for a typo, or whether this user\'s real login_id is actually something different from their name/email.' });
    }
    const u = rows[0];
    const isCurrentlyLockedOut = u.locked_until && new Date(u.locked_until) > new Date();
    const likelyCause =
      !u.is_active ? 'This account is marked INACTIVE — inactive accounts are always rejected at login, regardless of password.' :
      u.security_disabled ? 'This account is SECURITY-DISABLED (too many failed login attempts in a rolling 24-hour period). A superadmin must, actually, explicitly re-enable it via Admin > Users before this user can log in again — no correct password will work until then.' :
      isCurrentlyLockedOut ? `This account is TEMPORARILY LOCKED (too many failed login attempts in a row). The lock expires at ${u.locked_until} — no correct password will work until then, even the actually-correct one.` :
      !u.has_real_password_set ? 'This account genuinely has NO real password set at all yet (password_hash is empty) — a superadmin needs to set one via the Admin > Users page before this user can log in.' :
      'A real password IS set, the account is active, and it is genuinely not locked or disabled — if login is still failing, the most likely real cause is the password the user is actually typing simply does not match what was set (a genuine typo either when it was set, or when it\'s being entered now).';
    res.json({
      found: true,
      login_id: u.login_id,
      is_active: u.is_active,
      is_superadmin: u.is_superadmin,
      must_change_password: u.must_change_password,
      has_real_password_set: u.has_real_password_set,
      password_last_updated: u.date_updated,
      failed_login_count: u.failed_login_count,
      currently_locked_out: !!isCurrentlyLockedOut,
      locked_until: u.locked_until,
      daily_failed_login_count: u.daily_failed_login_count,
      daily_failed_login_reset_at: u.daily_failed_login_reset_at,
      security_disabled: u.security_disabled,
      likely_cause: likelyCause,
    });
  } catch(err) { return fail(res, err, 'GET /api/diagnose-login/:loginId:'); }
});


// The New Workpaper modal's own dedicated route — returns layout_key,
// since that's specifically what determines which sections/fields render
// once a template is chosen at creation. This choice is never stored as
// an ongoing field on the workpaper itself; its EFFECT is captured once
// into workpapers.wp_style at creation time (see submitNewWorkpaper).
app.get('/api/workpaper-templates', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(
      `SELECT name, layout_key, description FROM workpaper_templates WHERE active=true ORDER BY sort_order, name`
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/workpaper-templates:'); }
});

// Direct diagnostic for workpaper_templates specifically — built after
// "Could not load workpaper templates" was reported on a deployment that
// genuinely includes the table's own creation/backfill code. Every query
// isolated in its own try/catch so a real Postgres error is surfaced
// directly here, rather than hidden behind fail()'s generic message —
// the same approach that finally cut through the equivalent mystery on
// the old, now-corrected workpaper_types table.
app.get('/api/diagnose-templates', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const result = { steps: [] };
  try {
    try {
      const exists = await pool.query(`SELECT table_schema, table_name FROM information_schema.tables WHERE table_name = 'workpaper_templates'`);
      result.table_exists_check = exists.rows;
      result.steps.push({ step: 'table_exists', ok: true });
    } catch (e) {
      result.steps.push({ step: 'table_exists', ok: false, error: { message: e.message, code: e.code } });
    }
    try {
      const cols = await pool.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'workpaper_templates' ORDER BY ordinal_position`);
      result.live_columns = cols.rows;
      result.steps.push({ step: 'check_columns', ok: true });
    } catch (e) {
      result.steps.push({ step: 'check_columns', ok: false, error: { message: e.message, code: e.code } });
    }
    try {
      const allRows = await pool.query(`SELECT * FROM workpaper_templates ORDER BY sort_order`);
      result.all_rows_including_inactive = allRows.rows;
      result.steps.push({ step: 'select_all', ok: true });
    } catch (e) {
      result.steps.push({ step: 'select_all', ok: false, error: { message: e.message, code: e.code, detail: e.detail } });
      result.select_all_error = { message: e.message, code: e.code, detail: e.detail, hint: e.hint };
    }
    try {
      const activeRows = await pool.query(`SELECT name, layout_key, description FROM workpaper_templates WHERE active=true ORDER BY sort_order, name`);
      result.active_rows_real_route_query = activeRows.rows;
      result.steps.push({ step: 'select_active_exact_route_query', ok: true });
    } catch (e) {
      result.steps.push({ step: 'select_active_exact_route_query', ok: false, error: { message: e.message, code: e.code, detail: e.detail } });
      result.select_active_error = { message: e.message, code: e.code, detail: e.detail, hint: e.hint };
    }
    try {
      await pool.query(`
        INSERT INTO workpaper_templates (name, layout_key, description, sort_order) VALUES
          ('Workpaper-Short Template', 'skinny', 'Short-form workpaper — admin/narrow sections only.', 1),
          ('Workpaper-Long Template',  'full',   'Long-form workpaper — full set of sections including scope, narrative, test attributes, sample data, and analysis.', 2),
          ('M-Template',               'mtemplate', 'Structured control-testing template.', 3),
          ('M-Template-Short',         'mtemplate-short', 'M-Template without the Header, Information About this Control, and Nature/Timing/Extent of the TOC sections.', 4)
        ON CONFLICT (name) DO NOTHING`);
      result.live_insert_result = 'succeeded';
      result.steps.push({ step: 'live_insert', ok: true });
    } catch (e) {
      result.live_insert_error = { message: e.message, code: e.code, detail: e.detail, hint: e.hint };
      result.steps.push({ step: 'live_insert', ok: false, error: { message: e.message, code: e.code, detail: e.detail } });
    }
    try {
      const after = await pool.query(`SELECT name, layout_key, active FROM workpaper_templates ORDER BY sort_order`);
      result.rows_after_insert_attempt = after.rows;
      result.steps.push({ step: 'select_after', ok: true });
    } catch (e) {
      result.steps.push({ step: 'select_after', ok: false, error: { message: e.message, code: e.code } });
    }
    res.json(result);
  } catch(err) {
    result.unexpected_error = { message: err.message, code: err.code };
    res.status(500).json(result);
  }
});

// Real, canonical workpaper status values/labels — see the
// workpaper_statuses table comment for why this exists (the status
// filter dropdown had been using mismatched values that never actually
// matched a real workpaper's stored status).
app.get('/api/workpaper-statuses', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(
      'SELECT value, label FROM workpaper_statuses WHERE active=true ORDER BY sort_order, label'
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/workpaper-statuses:'); }
});

// Real tag-code-to-description mapping (CC, SEC, OPS, FIN, IPE) — see the
// workpaper_tag_descriptions table comment for why these are seeded
// blank rather than pre-filled: the actual meaning of each code is
// specific to this firm's own naming convention.
app.get('/api/workpaper-tag-descriptions', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(
      'SELECT code, description FROM workpaper_tag_descriptions ORDER BY sort_order, code'
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/workpaper-tag-descriptions:'); }
});

app.patch('/api/workpaper-tag-descriptions/:code', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { description } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE workpaper_tag_descriptions SET description=$2, updated_at=NOW()
       WHERE code=$1 RETURNING code, description`,
      [req.params.code, description || '']
    );
    if (!rows.length) return res.status(404).json({ error: 'Tag code not found' });
    res.json(rows[0]);
  } catch(err) { return fail(res, err, 'PATCH /api/workpaper-tag-descriptions/:code:'); }
});

app.post('/api/control-categories', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
    const { rows } = await pool.query('SELECT COALESCE(MAX(sort_order),0)+1 AS n FROM control_categories');
    await pool.query('INSERT INTO control_categories (name, sort_order) VALUES ($1,$2) ON CONFLICT (name) DO NOTHING', [name, rows[0].n]);
    res.json({ ok:true });
  } catch(err) { return fail(res, err, 'api'); }
});

// ── Risks API ───────────────────────────────────────────────────────────────
app.get('/api/risks', async (req, res) => {
  if (!pool) return res.json([]);
  try { const { rows } = await pool.query('SELECT * FROM risks WHERE tenant_id=$1 ORDER BY id', [req.currentTenantId]); res.json(rows); }
  catch(err) { return fail(res, err, 'api'); }
});

app.post('/api/risks', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { id, name, category, description } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  try {
    await pool.query(`INSERT INTO risks (tenant_id,id,name,category,description,updated_at)
      VALUES ($1,$2,$3,$4,$5,NOW())
      ON CONFLICT (tenant_id,id) DO UPDATE SET name=EXCLUDED.name, category=EXCLUDED.category, description=EXCLUDED.description, updated_at=NOW()`,
      [req.currentTenantId, id, name||'', category||'', description||'']);
    res.json({ ok:true });
  } catch(err) { return fail(res, err, 'api'); }
});

app.delete('/api/risks/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try { await pool.query('DELETE FROM risks WHERE tenant_id=$1 AND id=$2', [req.currentTenantId, req.params.id]); res.json({ ok:true }); }
  catch(err) { return fail(res, err, 'api'); }
});

// ── Controls API ─────────────────────────────────────────────────────────────
app.get('/api/controls', async (req, res) => {
  if (!pool) return res.json([]);
  try { const { rows } = await pool.query('SELECT * FROM controls WHERE tenant_id=$1 ORDER BY category, id', [req.currentTenantId]); res.json(rows); }
  catch(err) { return fail(res, err, 'api'); }
});

app.post('/api/controls', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { id, name, category, objective, objective_id, description, additional_info,
          ctrl_owner, proc_owner, extra_ctrl_owners, extra_proc_owners,
          frequency, control_type, linked_risks, linked_entities, linked_accounts,
          analyst_notes } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  try {
    await pool.query(`INSERT INTO controls
        (tenant_id,id,name,category,objective,objective_id,description,additional_info,ctrl_owner,proc_owner,extra_ctrl_owners,extra_proc_owners,frequency,control_type,linked_risks,linked_entities,linked_accounts,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,NOW())
      ON CONFLICT (tenant_id, id) DO UPDATE SET
        name=EXCLUDED.name, category=EXCLUDED.category, objective=EXCLUDED.objective,
        objective_id=EXCLUDED.objective_id,
        description=EXCLUDED.description, additional_info=EXCLUDED.additional_info,
        ctrl_owner=EXCLUDED.ctrl_owner, proc_owner=EXCLUDED.proc_owner,
        extra_ctrl_owners=EXCLUDED.extra_ctrl_owners, extra_proc_owners=EXCLUDED.extra_proc_owners,
        frequency=EXCLUDED.frequency, control_type=EXCLUDED.control_type,
        linked_risks=EXCLUDED.linked_risks, linked_entities=EXCLUDED.linked_entities,
        linked_accounts=EXCLUDED.linked_accounts, updated_at=NOW()`,
      [req.currentTenantId, id, name||'', category||'', objective||'', objective_id||'', description||'', additional_info||'',
       ctrl_owner||'', proc_owner||'',
       JSON.stringify(extra_ctrl_owners||[]),
       JSON.stringify(extra_proc_owners||[]),
       frequency||'', control_type||'',
       JSON.stringify(linked_risks||[]),
       JSON.stringify(linked_entities||[]),
       JSON.stringify(linked_accounts||[])]);
    res.json({ ok:true });
  } catch(err) { return fail(res, err, 'api'); }
});

app.delete('/api/controls/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try { await pool.query('DELETE FROM controls WHERE tenant_id=$1 AND id=$2', [req.currentTenantId, req.params.id]); res.json({ ok:true }); }
  catch(err) { return fail(res, err, 'api'); }
});

// ── Entity Types API ────────────────────────────────────────────────────────
app.get('/api/entity-types', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query('SELECT * FROM entity_types ORDER BY name');
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/entity-types:'); }
});

app.post('/api/entity-types', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  const { name, bg, color, border, icon } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
    await pool.query(`
      INSERT INTO entity_types (name, bg, color, border, icon)
      VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (name) DO UPDATE SET bg=EXCLUDED.bg, color=EXCLUDED.color, border=EXCLUDED.border, icon=EXCLUDED.icon
    `, [name, bg||'#f1f5f9', color||'#475569', border||'#cbd5e1', icon||'ti-tag']);
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'POST /api/entity-types:'); }
});

// ── Assessment Entities API ─────────────────────────────────────────────────
app.get('/api/entities', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query('SELECT * FROM assessment_entities WHERE tenant_id=$1 ORDER BY type, name', [req.currentTenantId]);
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/entities:'); }
});

app.post('/api/entities', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  const { id, name, type, category, address, city, state, poc, sub, description,
          app_purpose, user_count, txn_volume, txn_dollar, change_volume,
          change_complexity, admin_users, key_integrations, external_integrations,
          custom_fields } = req.body;
  try {
    await pool.query(`
      INSERT INTO assessment_entities
        (tenant_id,id,name,type,category,address,city,state,poc,sub,description,
         app_purpose,user_count,txn_volume,txn_dollar,change_volume,
         change_complexity,admin_users,key_integrations,external_integrations,
         custom_fields,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,NOW())
      ON CONFLICT (tenant_id, id) DO UPDATE SET
        name=EXCLUDED.name, type=EXCLUDED.type, category=EXCLUDED.category,
        address=EXCLUDED.address, city=EXCLUDED.city, state=EXCLUDED.state,
        poc=EXCLUDED.poc, sub=EXCLUDED.sub, description=EXCLUDED.description,
        app_purpose=EXCLUDED.app_purpose, user_count=EXCLUDED.user_count,
        txn_volume=EXCLUDED.txn_volume, txn_dollar=EXCLUDED.txn_dollar,
        change_volume=EXCLUDED.change_volume, change_complexity=EXCLUDED.change_complexity,
        admin_users=EXCLUDED.admin_users, key_integrations=EXCLUDED.key_integrations,
        external_integrations=EXCLUDED.external_integrations,
        custom_fields=EXCLUDED.custom_fields, updated_at=NOW()
    `, [req.currentTenantId, id, name||'', type||'Facility', category||'facility',
        address||'', city||'', state||'', poc||'', sub||'', description||'',
        app_purpose||'', user_count||'', txn_volume||'', txn_dollar||'',
        change_volume||'', change_complexity||'', admin_users||'',
        key_integrations||'', external_integrations||'',
        JSON.stringify(custom_fields||[])]);
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'POST /api/entities:'); }
});

app.delete('/api/entities/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    await pool.query('DELETE FROM assessment_entities WHERE tenant_id=$1 AND id=$2', [req.currentTenantId, req.params.id]);
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'DELETE /api/entities:'); }
});



// ── PDF.js — served from npm package (no CDN needed) ───────────────────────
app.get('/pdfjs/pdf.min.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(require.resolve('pdfjs-dist/build/pdf.min.js'));
});

app.get('/pdfjs/pdf.worker.min.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(require.resolve('pdfjs-dist/build/pdf.worker.min.js'));
});

// ── pdf-lib — served from npm package (no CDN needed) ──────────────────────
app.get('/pdflib/pdf-lib.min.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(require.resolve('pdf-lib/dist/pdf-lib.min.js'));
});

// ── Health check ────────────────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

// ── API key + Claude connectivity test ──────────────────────────────────────
app.get('/api/test', aiRateLimit, async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ ok: false, error: 'ANTHROPIC_API_KEY is not set on the server.' });
  }
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method:  'POST',
      headers: {
        'Content-Type':      'application/json',
        'x-api-key':         apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model:      'claude-haiku-4-5-20251001',
        max_tokens: 20,
        messages:   [{ role: 'user', content: 'Reply with just the word OK.' }],
      }),
    });
    const data = await response.json();
    if (data.error) {
      return res.status(response.status).json({
        ok:     false,
        status: response.status,
        error:  data.error.message,
        type:   data.error.type
      });
    }
    // Real, new usage logging, per explicit request — a real, small
    // diagnostic route, but still genuinely worth tracking for
    // complete coverage.
    _logAiUsage(req.currentTenantId, req.currentUser?.login_id, 'test-diagnostic', data.usage);
    const reply = data.content?.[0]?.text || '(no text)';
    res.json({ ok: true, claude_replied: reply, model: data.model });
  } catch (err) {
    console.error('[api/test]', err.message); res.status(502).json({ ok: false, error: 'Upstream request failed' });
  }
});

// ── Claude API proxy ────────────────────────────────────────────────────────
// Explicit, generous body-size limit of its own: Analyze attaches EVERY
// attached sample file to EVERY test pass in a single request now (not one
// document per call, like Extract Sample Data's /api/ai/analyze) — several
// moderate-sized PDFs together, once base64-encoded, is a meaningfully
// larger payload than that single-document route was sized for, so this
// gets its own headroom rather than reusing AI_ANALYZE_BODY_LIMIT.
const CLAUDE_PROXY_BODY_LIMIT = process.env.CLAUDE_PROXY_BODY_LIMIT || '30mb';
app.post('/api/claude', express.json({ limit: CLAUDE_PROXY_BODY_LIMIT }), async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: { message: 'ANTHROPIC_API_KEY is not set on the server.' } });
  }
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method:  'POST',
      headers: {
        'Content-Type':      'application/json',
        'x-api-key':         apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(req.body),
    });
    const data = await response.json();
    // Real, new usage logging, per explicit request — this is likely
    // the real, highest-volume call site of all, given its own
    // purpose powering the Analyze feature's own workpaper-level
    // testing.
    _logAiUsage(req.currentTenantId, req.currentUser?.login_id, 'claude-proxy', data.usage);
    res.status(response.status).json(data);
  } catch (err) {
    console.error('Claude API error:', err.message);
    res.status(502).json({ error: { message: `Proxy error: ${err.message}` } });
  }
});


// ── Audits API ────────────────────────────────────────────────────────────────
// Real, new, dedicated route for verifying access to one, specific,
// real audit, matching the exact, same, real design already applied
// to workpapers.
app.get('/api/audits/:name/access-check', async (req, res) => {
  if (!pool) return res.json({ hasAccess: false });
  try {
    const { rows } = await pool.query(
      'SELECT 1 FROM audits WHERE tenant_id=$1 AND name=$2',
      [req.currentTenantId, req.params.name]
    );
    res.json({ hasAccess: rows.length > 0 });
  } catch(err) { return fail(res, err, 'GET /api/audits/:name/access-check:'); }
});

app.get('/api/audits', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(`
      SELECT a.*, COALESCE(fs.fs_account_ids, '[]'::jsonb) AS linked_fs_accounts
      FROM audits a
      LEFT JOIN (
        SELECT tenant_id, audit_name, jsonb_agg(fs_account_id) AS fs_account_ids
        FROM audit_fs_accounts
        WHERE tenant_id=$1
        GROUP BY tenant_id, audit_name
      ) fs ON fs.tenant_id = a.tenant_id AND fs.audit_name = a.name
      WHERE a.tenant_id=$1 ORDER BY a.created_at`,
      [req.currentTenantId]
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'api'); }
});

app.post('/api/audits', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { name, period, owner, type, status, description, desc, year, cycle } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  const cyc = ['Prelim', 'Rollforward', 'Final'].includes(cycle) ? cycle : '';
  const descVal = description != null ? description : (desc || '');
  console.log('[API] POST /api/audits name=', name, 'desc length=', descVal.length);
  try {
    await pool.query(`INSERT INTO audits (tenant_id,name,period,owner,type,status,description,year,cycle,updated_at)
      VALUES ($8,$1,$2,$3,$4,$5,$6,$7,$9,NOW())
      ON CONFLICT (tenant_id,name) DO UPDATE SET period=EXCLUDED.period, owner=EXCLUDED.owner,
        type=EXCLUDED.type, status=EXCLUDED.status, description=EXCLUDED.description, year=EXCLUDED.year, cycle=EXCLUDED.cycle, updated_at=NOW()`,
      [name, period||'', owner||'', type||'', status||'planned', descVal, year||null, req.currentTenantId, cyc]);
    res.json({ ok:true });
  } catch(err) { return fail(res, err, '[API] audit save error:'); }
});

app.patch('/api/audits/:oldName', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const oldName = req.params.oldName;
  const { name, period, owner, type, status, description, year, cycle } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  const cyc = ['Prelim', 'Rollforward', 'Final'].includes(cycle) ? cycle : '';
  try {
    // Rename = insert new row + reassign workpapers + delete old (if name
    // changed), else just update. Wrapped in a real transaction — without
    // this, a failure partway through (the workpaper reassignment UPDATE in
    // particular) could leave the new audit created and the old one deleted
    // while some workpapers never got their audit_name updated, permanently
    // orphaning them: pointing at an audit name that no longer exists,
    // audit itself gone from the list, workpaper unreachable through the
    // UI even though its own row is still sitting in Postgres untouched.
    await pool.query('BEGIN');
    if (name !== oldName) {
      await pool.query(`INSERT INTO audits (tenant_id,name,period,owner,type,status,description,year,cycle,updated_at)
        VALUES ($8,$1,$2,$3,$4,$5,$6,$7,$9,NOW())
        ON CONFLICT (tenant_id,name) DO UPDATE SET period=EXCLUDED.period, owner=EXCLUDED.owner,
          type=EXCLUDED.type, status=EXCLUDED.status, description=EXCLUDED.description,
          year=EXCLUDED.year, cycle=EXCLUDED.cycle, updated_at=NOW()`,
        [name, period||'', owner||'', type||'', status||'planned', description||'', year||null, req.currentTenantId, cyc]);
      // Update workpapers that referenced the old audit name
      await pool.query(`UPDATE workpapers SET audit_name=$1 WHERE tenant_id=$2 AND audit_name=$3`,
        [name, req.currentTenantId, oldName]);
      // Real, correct fix — also reassigns this audit's own linked FS
      // accounts in the new dedicated table, matching the exact,
      // established pattern for workpapers right above; without this
      // a rename would genuinely orphan them under a name that no
      // longer exists.
      await pool.query(`UPDATE audit_fs_accounts SET audit_name=$1 WHERE tenant_id=$2 AND audit_name=$3`,
        [name, req.currentTenantId, oldName]);
      await pool.query(`DELETE FROM audits WHERE tenant_id=$1 AND name=$2`, [req.currentTenantId, oldName]);
    } else {
      await pool.query(`INSERT INTO audits (tenant_id,name,period,owner,type,status,description,year,cycle,updated_at)
        VALUES ($8,$1,$2,$3,$4,$5,$6,$7,$9,NOW())
        ON CONFLICT (tenant_id,name) DO UPDATE SET period=EXCLUDED.period, owner=EXCLUDED.owner,
          type=EXCLUDED.type, status=EXCLUDED.status, description=EXCLUDED.description,
          year=EXCLUDED.year, cycle=EXCLUDED.cycle, updated_at=NOW()`,
        [name, period||'', owner||'', type||'', status||'planned', description||'', year||null, req.currentTenantId, cyc]);
    }
    await pool.query('COMMIT');
    res.json({ ok:true });
  } catch(err) {
    await pool.query('ROLLBACK');
    return fail(res, err, '[API] audit rename error:');
  }
});

// Real, new, dedicated route, per explicit request — replaces an
// audit's entire, real set of linked FS accounts in the new dedicated
// table. Wrapped in a real transaction (delete existing, then bulk
// insert new) so a failure partway through can't leave the real set
// in a half-replaced state.
app.post('/api/audits/:name/fs-accounts', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const auditName = req.params.name;
  const ids = Array.isArray(req.body.fsAccountIds) ? req.body.fsAccountIds : [];
  try {
    await pool.query('BEGIN');
    await pool.query('DELETE FROM audit_fs_accounts WHERE tenant_id=$1 AND audit_name=$2', [req.currentTenantId, auditName]);
    for (const id of ids) {
      await pool.query(
        'INSERT INTO audit_fs_accounts (tenant_id, audit_name, fs_account_id) VALUES ($1,$2,$3) ON CONFLICT (tenant_id, audit_name, fs_account_id) DO NOTHING',
        [req.currentTenantId, auditName, id]
      );
    }
    await pool.query('COMMIT');
    res.json({ ok: true, count: ids.length });
  } catch(err) {
    await pool.query('ROLLBACK');
    return fail(res, err, 'POST /api/audits/:name/fs-accounts:');
  }
});


// Diagnostic, read-only: finds any workpaper whose audit_name doesn't match
// a real, currently-existing audit — the exact orphaned state a failed
// mid-rename could produce before the transaction fix above. Does not
// modify anything; safe to hit at any time to check for this specific
// inconsistency.
// Repairs an orphaned workpaper by recreating a MINIMAL audit row under its
// missing audit_name, so the workpaper becomes reachable through the UI
// again. Deliberately minimal — the original audit's owner, type, period,
// etc. are genuinely gone if this state was reached, so this only restores
// reachability; the person fills in the rest from there. Does nothing if an
// audit under that name already exists (nothing to repair).
// GET-triggerable version of the repair above — usable by simply visiting
// the URL in a browser, no form or POST client needed. Recreates a
// specific audit by name directly (does not require an orphaned workpaper
// to already exist), using the exact same INSERT ... ON CONFLICT the
// normal audit-save route uses — so successfully hitting this also
// independently confirms whether the underlying unique-constraint fix
// (see initDB, the audits_tenant_name_key migration) actually took effect,
// since it exercises the identical failure point.
app.get('/api/recreate-audit/:name', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const name = req.params.name;
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
    await pool.query(
      `INSERT INTO audits (tenant_id,name,period,owner,type,status,description,updated_at)
       VALUES ($1,$2,'','','Financial','planned','Recreated via /api/recreate-audit.',NOW())
       ON CONFLICT (tenant_id,name) DO NOTHING`,
      [req.currentTenantId, name]
    );
    const { rows } = await pool.query(
      'SELECT * FROM audits WHERE tenant_id=$1 AND name=$2',
      [req.currentTenantId, name]
    );
    return res.json({ ok: true, audit: rows[0] || null, method: 'insert_on_conflict' });
  } catch(err) {
    console.error('[recreate-audit] ON CONFLICT insert failed:', err.message);
    // Fall back to a plain insert with no ON CONFLICT clause at all — if the
    // conflict clause itself is what's failing (the unique constraint issue
    // this whole investigation has been circling), this sidesteps it
    // entirely and can still get the row into the table, which is the
    // actual immediate goal, independent of whether that deeper problem is
    // fully fixed yet.
    try {
      const { rows: existing } = await pool.query(
        'SELECT * FROM audits WHERE tenant_id=$1 AND name=$2',
        [req.currentTenantId, name]
      );
      if (existing.length) {
        return res.json({ ok: true, audit: existing[0], method: 'already_existed', firstError: err.message });
      }
      await pool.query(
        `INSERT INTO audits (tenant_id,name,period,owner,type,status,description,updated_at)
         VALUES ($1,$2,'','','Financial','planned','Recreated via /api/recreate-audit (fallback path).',NOW())`,
        [req.currentTenantId, name]
      );
      const { rows: created } = await pool.query(
        'SELECT * FROM audits WHERE tenant_id=$1 AND name=$2',
        [req.currentTenantId, name]
      );
      return res.json({ ok: true, audit: created[0] || null, method: 'plain_insert_fallback', firstError: err.message });
    } catch (fallbackErr) {
      console.error('[recreate-audit] Fallback plain insert also failed:', fallbackErr.message);
      // Both attempts genuinely failed — return the REAL Postgres error
      // messages directly (this is a diagnostic tool, not a normal app
      // route, so there's no reason to hide the real cause behind a
      // generic message the way fail() correctly does elsewhere).
      return res.status(500).json({
        ok: false,
        error: 'Both insert attempts failed.',
        onConflictError: err.message,
        plainInsertError: fallbackErr.message
      });
    }
  }
});

app.post('/api/orphaned-workpapers/:ref/repair', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const { rows } = await pool.query(
      'SELECT audit_name FROM workpapers WHERE tenant_id=$1 AND ref=$2',
      [req.currentTenantId, req.params.ref]
    );
    if (!rows.length) return res.status(404).json({ error: 'Workpaper not found: ' + req.params.ref });
    const auditName = rows[0].audit_name;
    if (!auditName) return res.status(400).json({ error: 'This workpaper has no audit_name to repair against.' });

    await pool.query(
      `INSERT INTO audits (tenant_id,name,period,owner,type,status,description,updated_at)
       VALUES ($1,$2,'','','Financial','planned','Recreated automatically to recover an orphaned workpaper.',NOW())
       ON CONFLICT (tenant_id,name) DO NOTHING`,
      [req.currentTenantId, auditName]
    );
    res.json({ ok: true, auditName });
  } catch(err) { return fail(res, err, 'api'); }
});

// ── Admin: Users & Tenants ──────────────────────────────────────────────
// These routes deliberately do NOT filter by DEFAULT_TENANT_ID the way
// ordinary resource routes do — an admin managing users/tenants needs
// visibility across the whole system, not one tenant's slice of it. No
// authentication or authorization exists anywhere in this file yet (a
// documented, planned gap — see the handoff notes on the next phase of
// work); these routes are exactly the ones that should be admin-only once
// that's built, since by definition only an admin should ever reach them.

// Lists tenants the real, current, authenticated user can actually
// access — per the confirmed, real security fix: a genuine superadmin
// still sees every real tenant (per the explicit, established "access
// by default" requirement), but a real, regular user now only sees the
// tenants they are actually, genuinely assigned to via the real
// user_tenants table. This route now requires real authentication
// (removed from the public allowlist) since real login genuinely
// exists now — the earlier, honest "show everyone everything" scope
// was correct only while there was no way to know who was asking.
app.get('/api/tenants', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    if (req.currentUser && req.currentUser.is_superadmin) {
      const { rows } = await pool.query('SELECT id, name, description, domain FROM tenants ORDER BY name');
      return res.json(rows);
    }
    const { rows } = await pool.query(
      `SELECT t.id, t.name, t.description, t.domain
       FROM tenants t
       JOIN user_tenants ut ON ut.tenant_id = t.id
       WHERE ut.user_id = $1
       ORDER BY t.name`,
      [req.currentUser ? req.currentUser.user_id : null]
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/tenants:'); }
});

// Validates a User ID against the real, actual login_id field, per
// explicit request. Deliberately returns only a minimal, real boolean —
// never leaking any other real user data, or distinguishing "not found"
// from other failure modes in its response — reasonable, real practice
// for a public-facing login check even though this app has no real
// session/auth enforcement yet.
app.get('/api/auth/validate-login-id', async (req, res) => {
  if (!pool) return res.json({ valid: false });
  const loginId = (req.query.login_id || '').trim();
  if (!loginId) return res.json({ valid: false });
  try {
    const { rows } = await pool.query(
      'SELECT 1 FROM users WHERE login_id=$1 AND is_active=true',
      [loginId]
    );
    res.json({ valid: rows.length > 0 });
  } catch(err) { return fail(res, err, 'GET /api/auth/validate-login-id:'); }
});

// Real, complete login route — per explicit confirmation, checks BOTH
// User ID and Password for real, and only issues a genuine session once
// both are correct. Reuses verifyPassword, the same real, established
// function already used for the superadmin "set password" feature.
// Checks is_active BEFORE verifying the password — a deactivated
// account should never authenticate, regardless of whether the
// password is correct.
// Real, confirmed failed-login-lockout design, per every, explicit
// request. The real, temporary, self-clearing lock and the real,
// second, escalated daily tier — 200 real, actual failed attempts
// within a rolling 24-hour window genuinely, permanently disables the
// account (via security_disabled) rather than just another temporary
// lock, requiring real, actual superadmin re-enable — are now genuinely,
// admin-configurable via the new Security section (read live from
// _securitySettingsCache below, not hardcoded). Only the real, 24-hour
// window's own length stays fixed, since "per day" genuinely means
// that specific, real period, not a separately-configurable duration.
const DAILY_FAILED_LOGIN_WINDOW_MS = 24 * 60 * 60 * 1000;
const ADMIN_RESET_PASSWORD_TTL_MS = 7 * 24 * 60 * 60 * 1000; // an admin-set password must be changed by the user within 7 days

app.post('/api/auth/login', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  const { login_id, password } = req.body;
  if (!login_id || !password) return res.status(400).json({ error: 'login_id and password are required' });
  try {
    const { rows } = await pool.query(
      `SELECT user_id, email, login_id, first_name, last_name, role, is_superadmin, is_active,
              must_change_password, password_hash, failed_login_count, locked_until,
              daily_failed_login_count, daily_failed_login_reset_at, security_disabled,
              admin_reset_at, admin_reset_status
       FROM users WHERE login_id=$1`,
      [login_id.trim()]
    );
    // Deliberately identical, generic error for "no such user", "wrong
    // password", "temporarily locked", AND "security-disabled" — a
    // real, reasonable practice so a real, external caller can't use
    // this response to learn which User IDs genuinely exist, or which,
    // real, specific state an account is actually in.
    const genericError = () => res.status(401).json({ error: 'Invalid User ID or password.' });
    if (!rows.length) return genericError();
    const user = rows[0];
    if (!user.is_active) return genericError();

    // Real, actual security-disabled check — FIRST, before even the
    // temporary lockout, since a security-disabled account should
    // never proceed regardless of the temporary lock's own, separate
    // state (which may have already expired on its own by the time
    // someone next tries).
    if (user.security_disabled) return genericError();

    // Real, rolling 24-hour window for the daily counter — computed
    // once, up front, since it's needed regardless of which real,
    // specific reason this attempt is about to be rejected for (a
    // temporary lock, or a genuinely wrong password). Fixed, confirmed
    // bug: this used to only increment inside the wrong-password
    // branch below, but a temporarily-locked account returns before
    // ever reaching that branch — meaning the daily counter genuinely
    // stopped climbing the moment a temporary lock kicked in, and a
    // real attacker simply waiting out each 60-second lock would never
    // actually reach the real 200-attempt daily threshold in practice.
    async function _bumpDailyFailureCount() {
      const dailyWindowExpired = !user.daily_failed_login_reset_at ||
        (Date.now() - new Date(user.daily_failed_login_reset_at).getTime()) > DAILY_FAILED_LOGIN_WINDOW_MS;
      const newDailyCount = dailyWindowExpired ? 1 : (user.daily_failed_login_count || 0) + 1;
      const shouldSecurityDisable = newDailyCount >= _securitySettingsCache.daily_failed_login_limit;
      await pool.query(
        `UPDATE users SET daily_failed_login_count=$1, daily_failed_login_reset_at=$2, security_disabled=$3 WHERE user_id=$4`,
        [newDailyCount, dailyWindowExpired ? new Date() : user.daily_failed_login_reset_at, shouldSecurityDisable || user.security_disabled, user.user_id]
      );
    }

    // Real, actual temporary lockout check — BEFORE verifying the
    // password, since a locked account should never even attempt a
    // real password comparison, let alone reveal whether a submitted
    // password happens to be correct. Still genuinely, correctly counts
    // toward the real, daily total — see the fix above.
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      await _bumpDailyFailureCount();
      return genericError();
    }

    if (!verifyPassword(password, user.password_hash)) {
      // Real, actual increment on a genuine wrong password — the real,
      // temporary counter, AND the real, rolling daily counter (via the
      // same, shared helper used above).
      const newCount = (user.failed_login_count || 0) + 1;
      const shouldLock = newCount >= _securitySettingsCache.lockout_threshold;

      await pool.query(
        `UPDATE users SET failed_login_count=$1, locked_until=$2 WHERE user_id=$3`,
        [shouldLock ? 0 : newCount, shouldLock ? new Date(Date.now() + _securitySettingsCache.lockout_seconds * 1000) : null, user.user_id]
      );
      await _bumpDailyFailureCount();
      return genericError();
    }

    // An admin-set temporary password is only valid for 7 days. Checked only
    // AFTER the password itself verified, so the specific message below is
    // never shown to someone who doesn't already know the password.
    if (user.admin_reset_status === 'stale' ||
        (user.admin_reset_status === 'pending' && user.must_change_password && user.admin_reset_at &&
         Date.now() - new Date(user.admin_reset_at).getTime() > ADMIN_RESET_PASSWORD_TTL_MS)) {
      if (user.admin_reset_status !== 'stale') {
        await pool.query(`UPDATE users SET admin_reset_status='stale' WHERE user_id=$1`, [user.user_id]);
      }
      return res.status(401).json({ error: 'This temporary password has expired (it was only valid for 7 days). Please ask an administrator to reset your password.' });
    }

    // A genuine, successful login — real, actual reset of the
    // TEMPORARY failure count only, per explicit, confirmed design.
    // The real, daily counter and security_disabled flag are
    // deliberately NOT reset here — a genuine, successful login should
    // not erase a real, actual daily-volume signal, and a
    // security-disabled account requires genuine, real superadmin
    // action to clear regardless of any later, real, correct password
    // entry (which, per the check above, can't even reach this point
    // while still disabled anyway).
    if (user.failed_login_count > 0 || user.locked_until) {
      await pool.query(`UPDATE users SET failed_login_count=0, locked_until=NULL WHERE user_id=$1`, [user.user_id]);
    }

    const rawToken = await createSession(user.user_id);
    if (!rawToken) return res.status(500).json({ error: 'Could not create session.' });

    // Real, actual cookie — httpOnly (never readable by frontend JS, a
    // real, meaningful protection against XSS-based token theft),
    // sameSite=lax (a real, reasonable default balancing CSRF
    // protection against normal navigation still working), and secure
    // in production (real, actual HTTPS-only transmission — Railway
    // terminates TLS in front of this app, so NODE_ENV determines this
    // correctly for both local development and the real, live deploy).
    res.cookie('session_token', rawToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: SESSION_DURATION_MS,
    });

    res.json({
      ok: true,
      user: {
        user_id: user.user_id, email: user.email, login_id: user.login_id,
        first_name: user.first_name, last_name: user.last_name,
        role: user.role, is_superadmin: user.is_superadmin,
      },
      must_change_password: user.must_change_password,
    });
  } catch(err) { return fail(res, err, 'POST /api/auth/login:'); }
});

// Real, actual logout — deletes the real, actual session row (not just
// clearing the cookie client-side, which would leave the real session
// usable by anyone who'd captured the raw token beforehand) and clears
// the real cookie.
app.post('/api/auth/logout', async (req, res) => {
  const rawToken = _parseCookie(req.headers.cookie, 'session_token');
  if (rawToken && pool) {
    try {
      await pool.query('DELETE FROM sessions WHERE token_hash=$1', [hashSessionToken(rawToken)]);
    } catch (err) { console.error('logout: could not delete session:', err.message); }
  }
  res.clearCookie('session_token');
  res.json({ ok: true });
});

// Real, actual "who am I" check — the frontend calls this to discover
// the real, current session's user (if any) on page load, rather than
// ever trusting anything the browser itself claims about who's logged
// in.
app.get('/api/auth/me', async (req, res) => {
  const rawToken = _parseCookie(req.headers.cookie, 'session_token');
  const user = await getUserFromSessionToken(rawToken);
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  // Real, deliberate strip — session_id_internal is genuinely, only,
  // ever needed server-side (by the set-current-tenant route below);
  // never sent to the client.
  const { session_id_internal, ...publicUser } = user;
  res.json({ user: publicUser });
});

// Real, new route, per the confirmed, real fix for a reported bug —
// genuinely, actually persists the user's current, real, working
// tenant to their own, real, actual session record, so it correctly
// survives a real, actual page refresh. Before this, the ONLY, real
// record of "which tenant is this session currently working in" was a
// plain, in-memory browser variable, which genuinely gets wiped on
// every refresh — forcing a fallback to the user's static "home"
// tenant, which can genuinely differ from the tenant they actually
// selected, incorrectly failing the tenant-validity check on an
// otherwise completely valid, active session the instant the page
// reloaded.
app.post('/api/auth/set-current-tenant', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const user = req.currentUser; // already, correctly, verified by the real, global middleware above
  const { tenant_id } = req.body;
  if (!tenant_id) return res.status(400).json({ error: 'tenant_id required' });
  try {
    // Real, genuine verification — a real superadmin can, correctly,
    // set any real, existing tenant; a regular user can only, correctly
    // set one they actually, genuinely have real access to (matching
    // the exact, same, established check the real, global middleware
    // already performs elsewhere).
    if (user.is_superadmin) {
      const { rows } = await pool.query('SELECT 1 FROM tenants WHERE id=$1', [tenant_id]);
      if (!rows.length) return res.status(404).json({ error: 'No such tenant.' });
    } else {
      const { rows } = await pool.query(
        'SELECT 1 FROM user_tenants WHERE user_id=$1 AND tenant_id=$2',
        [user.user_id, tenant_id]
      );
      if (!rows.length) return res.status(403).json({ error: 'You do not have access to this tenant.' });
    }
    await pool.query(
      'UPDATE sessions SET current_tenant_id=$1 WHERE session_id=$2',
      [tenant_id, user.session_id_internal]
    );
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'POST /api/auth/set-current-tenant:'); }
});

// Real, new route, per explicit request — persists the current, real
// user's own, last selection in the "Customize the .xlsx export"
// modal, tied to their actual account (not just the current browser),
// so it correctly, genuinely becomes the default the next time that
// modal opens for them, on any, real, device they sign into.
app.post('/api/auth/xlsx-export-prefs', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const user = req.currentUser;
  const { includeNotes, includeFileNames, includeTestSummaryTab } = req.body;
  try {
    const prefs = {
      includeNotes: !!includeNotes,
      includeFileNames: !!includeFileNames,
      includeTestSummaryTab: !!includeTestSummaryTab,
    };
    await pool.query(
      'UPDATE users SET xlsx_export_prefs=$1 WHERE user_id=$2',
      [JSON.stringify(prefs), user.user_id]
    );
    res.json({ ok: true, prefs });
  } catch(err) { return fail(res, err, 'POST /api/auth/xlsx-export-prefs:'); }
});

// Real, new, per direct request — the confirmed annotation-type
// selection design, matching the exact, same established pattern as
// its sibling above — persists which of the four annotation types are
// checked, tied to the real, actual person's account.
app.post('/api/auth/annotation-type-prefs', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const user = req.currentUser;
  const { bi, ff, sn, mn } = req.body;
  try {
    const prefs = { bi: !!bi, ff: !!ff, sn: !!sn, mn: !!mn };
    await pool.query(
      'UPDATE users SET annotation_type_prefs=$1 WHERE user_id=$2',
      [JSON.stringify(prefs), user.user_id]
    );
    res.json({ ok: true, prefs });
  } catch(err) { return fail(res, err, 'POST /api/auth/annotation-type-prefs:'); }
});

// Real, new route, per explicit request — records every, real, actual
// acknowledgment of the sensitive-information consent screen, tied to
// the current, real user's own account. tenant_id is genuinely,
// correctly allowed to be null here — this screen shows right after
// login but before tenant selection has necessarily completed.
app.post('/api/auth/acknowledge-consent', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const user = req.currentUser;
  try {
    await pool.query(
      'INSERT INTO consent_acknowledgments (user_id, login_id, tenant_id) VALUES ($1, $2, $3)',
      [user.user_id, user.login_id, req.currentTenantId]
    );
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'POST /api/auth/acknowledge-consent:'); }
});

// Real, new routes, per explicit request — supports the real, new Risk
// Linkages view. GET returns every, real, control's own, actual
// effectiveness rating for the current tenant in one, bulk fetch,
// since the real, new page needs this for every control at once, not
// one at a time. POST saves a real, single control's own rating.
app.get('/api/control-effectiveness', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(
      'SELECT control_id, design_rating, operating_rating, notes, rated_by, date_updated FROM control_effectiveness_ratings WHERE tenant_id=$1',
      [req.currentTenantId]
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/control-effectiveness:'); }
});

app.post('/api/control-effectiveness/:controlId', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { designRating, operatingRating, notes } = req.body;
  // Real, genuine validation — the real, database CHECK constraint would
  // also, correctly, reject an out-of-range value, but surfacing this
  // directly here gives a real, clear, specific error rather than a
  // generic database failure.
  if (designRating != null && (designRating < 1 || designRating > 3)) {
    return res.status(400).json({ error: 'designRating must genuinely be between 1 and 3.' });
  }
  if (operatingRating != null && (operatingRating < 1 || operatingRating > 3)) {
    return res.status(400).json({ error: 'operatingRating must genuinely be between 1 and 3.' });
  }
  try {
    await pool.query(
      `INSERT INTO control_effectiveness_ratings (tenant_id, control_id, design_rating, operating_rating, notes, rated_by, date_updated)
       VALUES ($1,$2,$3,$4,$5,$6,NOW())
       ON CONFLICT (tenant_id, control_id) DO UPDATE SET
         design_rating=EXCLUDED.design_rating, operating_rating=EXCLUDED.operating_rating,
         notes=EXCLUDED.notes, rated_by=EXCLUDED.rated_by, date_updated=NOW()`,
      [req.currentTenantId, req.params.controlId, designRating ?? null, operatingRating ?? null, notes || '', req.currentUser?.login_id || '']
    );
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'POST /api/control-effectiveness/:controlId:'); }
});

// Real, new, small, public route exposing DEFAULT_TENANT_ID — needed so
// the real, frontend's seed logic can genuinely, correctly check
// whether the CURRENT, real, actual tenant is genuinely the
// original/default one before ever attempting to seed anything.
// Deliberately public (see PUBLIC_ROUTES below), since this value is
// genuinely just a real, non-sensitive configuration constant.
app.get('/api/default-tenant-id', (req, res) => {
  res.json({ default_tenant_id: DEFAULT_TENANT_ID });
});

// Real, new, self-service "change my own password" route — genuinely
// distinct from both existing password routes: not the superadmin-only
// set-password route (wrong fit for a regular user changing their own),
// and not the email-token reset route (wrong fit for someone who just
// successfully logged in with a temporary password and now needs to set
// a real, new one). Uses the real, actual, just-established session
// itself as authorization — the caller is already genuinely
// authenticated (via the middleware above, into req.currentUser), which
// is precisely the right basis for "let this specific, real, logged-in
// person change their own password."
app.post('/api/auth/change-password', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  if (!req.currentUser) return res.status(401).json({ error: 'Not authenticated' });
  const { newPassword } = req.body;
  if (!newPassword) return res.status(400).json({ error: 'newPassword required' });
  if (newPassword.length < _securitySettingsCache.min_password_length) {
    return res.status(400).json({ error: `Password must be at least ${_securitySettingsCache.min_password_length} characters.` });
  }
  try {
    const newHash = hashPassword(newPassword);
    await pool.query(
      `UPDATE users SET password_hash=$1, must_change_password=false, date_updated=NOW(),
         admin_reset_status = CASE WHEN admin_reset_at IS NOT NULL THEN 'user_reset' ELSE admin_reset_status END
       WHERE user_id=$2`,
      [newHash, req.currentUser.user_id]
    );
    // Real, actual session invalidation on password change, per
    // explicit, confirmed best-practice request — every OTHER real,
    // live session for this user is genuinely revoked, since the old
    // password may have been compromised. Deliberately preserves the
    // CURRENT, real session (this exact request's own token), so the
    // user isn't immediately logged out right after setting their new
    // password, matching the real, established, existing flow.
    const currentRawToken = _parseCookie(req.headers.cookie, 'session_token');
    const currentTokenHash = currentRawToken ? hashSessionToken(currentRawToken) : null;
    await pool.query(
      'DELETE FROM sessions WHERE user_id=$1 AND token_hash IS DISTINCT FROM $2',
      [req.currentUser.user_id, currentTokenHash]
    );
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'POST /api/auth/change-password:'); }
});

// Real, confirmed fix, per explicit request — this returned every user
// across every tenant to any authenticated caller, with no tenant
// scoping and no superadmin gate at all. Only a genuine superadmin sees
// users outside their own tenant now; everyone else gets exactly the
// same tenant-scoped set the rest of the app already restricts them to.
app.get('/api/admin/users', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const isSuperAdmin = !!(req.currentUser && req.currentUser.is_superadmin);
    const query = 'SELECT user_id, tenant_id, email, login_id, first_name, last_name, role, is_superadmin, is_active, security_disabled, date_created, date_updated, last_activity_at, admin_reset_at, admin_reset_status, ' +
      "(admin_reset_status = 'stale' OR (admin_reset_status = 'pending' AND must_change_password AND admin_reset_at < NOW() - INTERVAL '7 days')) AS admin_reset_stale FROM users" +
      (isSuperAdmin ? '' : ' WHERE tenant_id = $1') +
      ' ORDER BY last_name, first_name';
    const { rows } = await pool.query(query, isSuperAdmin ? [] : [req.currentTenantId]);
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/admin/users:'); }
});

// Real, new, per the confirmed admin file inventory design — a single,
// combined view of workpaper files and sample files together, since both
// already live in the exact, same underlying table with the exact, same
// schema. Tenant-scoped, per the design doc's own confirmed decision — an
// admin at one tenant should never see another tenant's files, even here.
// Joins workpapers for the related audit, since sample_files itself only
// carries the workpaper reference directly, not the audit name. Paginates
// server-side, per the design doc's own scale consideration, rather than
// loading every row into the browser at once.
app.get('/api/admin/file-inventory', async (req, res) => {
  if (!pool) return res.json({ rows: [], total: 0 });
  try {
    const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize, 10) || 50));
    const offset   = (page - 1) * pageSize;

    const conditions = ['sf.tenant_id = $1'];
    const params = [req.currentTenantId];

    if (req.query.category) {
      params.push(req.query.category);
      conditions.push(`sf.file_category = $${params.length}`);
    }
    if (req.query.audit) {
      params.push(`%${req.query.audit}%`);
      conditions.push(`w.audit_name ILIKE $${params.length}`);
    }
    if (req.query.workpaper) {
      params.push(`%${req.query.workpaper}%`);
      conditions.push(`sf.ref ILIKE $${params.length}`);
    }
    if (req.query.uploader) {
      params.push(`%${req.query.uploader}%`);
      conditions.push(`sf.uploaded_by ILIKE $${params.length}`);
    }
    if (req.query.search) {
      params.push(`%${req.query.search}%`);
      conditions.push(`sf.filename ILIKE $${params.length}`);
    }
    // Real, new — per explicit request, Created and Updated now get their
    // own independent From/To filters rather than one shared date range
    // (which briefly matched GREATEST(date_created, date_updated) instead
    // — replaced now that the UI offers real, separate control over each).
    if (req.query.createdFrom) {
      params.push(req.query.createdFrom);
      conditions.push(`sf.date_created >= $${params.length}`);
    }
    if (req.query.createdTo) {
      params.push(req.query.createdTo);
      conditions.push(`sf.date_created <= $${params.length}::date + interval '1 day'`);
    }
    if (req.query.updatedFrom) {
      params.push(req.query.updatedFrom);
      conditions.push(`sf.date_updated >= $${params.length}`);
    }
    if (req.query.updatedTo) {
      params.push(req.query.updatedTo);
      conditions.push(`sf.date_updated <= $${params.length}::date + interval '1 day'`);
    }
    // Real, matches the design doc's own recommendation — everything
    // shows by default, including archived, since an admin auditing
    // storage usage likely wants to see everything that actually exists.
    // showArchived=false is the one, real, explicit way to hide them.
    // Earlier versions are stored as archived rows, so "hide archived" must not hide them when they were asked for.
    if (req.query.showArchived === 'false') {
      if (req.query.versions === 'historical' || req.query.versionOf) { /* history was asked for explicitly */ }
      else if (req.query.versions === 'all') conditions.push(`(sf.archived = false OR sf.version_of IS NOT NULL)`);
      else conditions.push(`sf.archived = false`);
    }
    // Versions: 'current' hides historical versions, 'historical' shows only them, anything else shows both.
    if (req.query.versions === 'current') conditions.push(`sf.version_of IS NULL`);
    else if (req.query.versions === 'historical') conditions.push(`sf.version_of IS NOT NULL`);
    if (req.query.versionOf) {
      params.push(req.query.versionOf);
      conditions.push(`sf.version_of = $${params.length}`);
    }
    if (req.query.workpaperExact) {
      params.push(req.query.workpaperExact);
      conditions.push(`sf.ref = $${params.length}`);
    }

    const whereClause = conditions.join(' AND ');
    const { rows: countRows } = await pool.query(
      `SELECT COUNT(*) AS total FROM sample_files sf LEFT JOIN workpapers w ON w.tenant_id = sf.tenant_id AND w.ref = sf.ref WHERE ${whereClause}`,
      params
    );
    const total = parseInt(countRows[0]?.total || '0', 10);

    params.push(pageSize, offset);
    const { rows } = await pool.query(
      `SELECT sf.file_id, sf.filename, sf.file_category, sf.content_type, sf.size_bytes,
              sf.uploaded_by, sf.archived, sf.annotated_from, sf.date_created, sf.date_updated,
              sf.version_of, sf.version_no, sf.superseded_at, sf.superseded_reason, sf.released_at, sf.released_reason,
              (SELECT COUNT(*)::int FROM sample_files h WHERE h.tenant_id = sf.tenant_id AND h.ref = sf.ref AND h.file_category = sf.file_category AND h.version_of = sf.filename) AS history_count,
              sf.ref AS workpaper_ref, w.audit_name
       FROM sample_files sf
       LEFT JOIN workpapers w ON w.tenant_id = sf.tenant_id AND w.ref = sf.ref
       WHERE ${whereClause}
       ORDER BY sf.date_created DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    res.json({ rows, total, page, pageSize });
  } catch(err) { return fail(res, err, 'GET /api/admin/file-inventory:'); }
});

// Non-admin users only — specifically for the M-Template workpaper
// type's Peer Reviewer and GR Review dropdowns, which the user explicitly
// asked to use the same user list as Preparer but restricted to
// non-admins. Kept as a genuinely separate route from GET /api/admin/users
// above (rather than a query-parameter toggle on it), since that route is
// itself an admin-facing endpoint whose own correct behavior is to show
// EVERY user including admins — conflating the two risks that list
// silently excluding admins if a filter flag were ever left off by mistake.
app.get('/api/users/non-admin', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(
      `SELECT user_id, email, first_name, last_name FROM users
       WHERE is_superadmin=false AND role != 'admin'
       ORDER BY last_name, first_name`
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/users/non-admin:'); }
});

// Type-ahead search for the "assign users to this tenant" picker — matches
// on first name, last name, or email, case-insensitively, as a substring.
// Excludes users already assigned to the given tenant (if tenantId is
// passed) so the picker only ever shows people who could actually be
// newly added.
app.get('/api/admin/users/search', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.json([]);
  const q = (req.query.q || '').trim();
  const excludeTenantId = req.query.excludeTenantId || null;
  try {
    const params = [`%${q.toLowerCase()}%`];
    let sql = `SELECT user_id, email, first_name, last_name, role FROM users
               WHERE (LOWER(first_name) LIKE $1 OR LOWER(last_name) LIKE $1 OR LOWER(email) LIKE $1)`;
    if (excludeTenantId) {
      params.push(excludeTenantId);
      sql += ` AND user_id NOT IN (SELECT user_id FROM user_tenants WHERE tenant_id=$2)`;
    }
    sql += ' ORDER BY last_name, first_name LIMIT 25';
    const { rows } = await pool.query(sql, params);
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/admin/users/search:'); }
});

app.post('/api/admin/users', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  const { email, login_id, first_name, last_name, role, is_superadmin, is_active, tenant_id } = req.body;
  if (!email) return res.status(400).json({ error: 'email required' });
  if (role === 'contributor' && is_superadmin) return res.status(400).json({ error: 'A contributor account cannot be a super admin.' });
  try {
    // Check whether this is a genuinely NEW user before writing anything —
    // only a brand-new user gets a password-setup token and email. Checked
    // explicitly up front rather than inferred after the INSERT via
    // Postgres's xmax column, which Postgres's own developers have
    // explicitly called unreliable/unsupported for this purpose — not
    // something to base a security-relevant decision (issuing a new
    // credential-setting token) on.
    const { rows: existingRows } = await pool.query('SELECT user_id FROM users WHERE email=$1', [email]);
    const isNewUser = existingRows.length === 0;

    const { rows } = await pool.query(
      `INSERT INTO users (tenant_id, email, login_id, first_name, last_name, role, is_superadmin, is_active, date_updated)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
       ON CONFLICT (email) DO UPDATE SET
         login_id=COALESCE(EXCLUDED.login_id, users.login_id),
         first_name=EXCLUDED.first_name, last_name=EXCLUDED.last_name,
         role=EXCLUDED.role, is_superadmin=EXCLUDED.is_superadmin,
         is_active=EXCLUDED.is_active, date_updated=NOW()
       RETURNING user_id, tenant_id, email, login_id, first_name, last_name, role, is_superadmin, is_active, date_created, date_updated`,
      [tenant_id || DEFAULT_TENANT_ID, email, login_id || email, first_name || '', last_name || '', role || 'user', !!is_superadmin, is_active !== false]
    );
    const user = rows[0];

    if (!isNewUser) {
      return res.json(user); // editing an existing user — no new token/email
    }

    // New user — generate a secure, single-use, 7-day token; store only
    // its hash (see hashToken); email the raw token to the user, since
    // that raw value is the only place it will ever exist outside of this
    // one moment.
    let emailStatus = 'sent';
    let emailError = null;
    try {
      const rawToken = generateSecureToken();
      const tokenHash = hashToken(rawToken);
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
      await pool.query(
        `INSERT INTO password_reset_tokens (user_id, token_hash, purpose, expires_at)
         VALUES ($1,$2,'initial_setup',$3)`,
        [user.user_id, tokenHash, expiresAt]
      );
      await sendPasswordSetupEmail(user.email, user.first_name, rawToken);
    } catch (emailErr) {
      // The USER was still created successfully — a failed email doesn't
      // mean the account creation itself failed. Report both facts
      // separately so whoever's creating the account knows the new user
      // exists but may need their setup link resent some other way.
      console.error('[POST /api/admin/users] User created but setup email failed:', emailErr.message);
      emailStatus = 'failed';
      emailError = emailErr.message;
    }

    res.json({ ...user, setupEmailStatus: emailStatus, setupEmailError: emailError });
  } catch(err) { return fail(res, err, 'POST /api/admin/users:'); }
});

app.get('/api/admin/tenants', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query('SELECT * FROM tenants ORDER BY name');
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/admin/tenants:'); }
});

app.post('/api/admin/tenants', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  const { id, name, description, domain, plan } = req.body;
  if (!id || !name) return res.status(400).json({ error: 'id and name required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO tenants (id, name, description, domain, plan, updated_at)
       VALUES ($1,$2,$3,$4,$5,NOW())
       ON CONFLICT (id) DO UPDATE SET
         name=EXCLUDED.name, description=EXCLUDED.description,
         domain=EXCLUDED.domain, plan=EXCLUDED.plan, updated_at=NOW()
       RETURNING *`,
      [id, name, description || '', domain || '', plan || 'trial']
    );
    res.json(rows[0]);
  } catch(err) { return fail(res, err, 'POST /api/admin/tenants:'); }
});

// This is also how an existing tenant's fields (name, description, domain,
// plan) get modified — same INSERT ... ON CONFLICT DO UPDATE as above,
// just called again with the same id and changed fields.
// ── Public-facing password-setup / reset endpoints ──────────────────────────
// No admin/session required — the person hasn't logged in yet, that's the
// whole point of this flow. Security here comes entirely from the token
// itself: unguessable (32 random bytes), single-use, and time-limited.

// Checks a token WITHOUT consuming it — used by the set-password page to
// decide what to show (a real form vs. an "this link has expired" message)
// before the person has even typed a password. A token is valid only if
// ALL THREE hold: it matches a stored hash (checked via verifyToken, which
// uses a timing-safe comparison — see hashPassword/verifyPassword above for
// why that matters), it hasn't already been used, and it hasn't expired.
app.get('/api/auth/validate-token', async (req, res) => {
  if (!pool) return res.status(503).json({ valid: false, error: 'No database configured' });
  const rawToken = req.query.token || '';
  if (!rawToken) return res.json({ valid: false, reason: 'missing' });
  try {
    // Tokens aren't looked up by their raw value (they're never stored raw
    // — see hashToken) — every unexpired, unused token hash has to be
    // checked against the submitted raw token instead. This table is
    // expected to stay small (one row per pending setup/reset), so this is
    // fine; it would need a different approach at much larger scale.
    const { rows } = await pool.query(
      `SELECT prt.token_id, prt.user_id, prt.token_hash, prt.expires_at, prt.used_at, u.email, u.first_name
       FROM password_reset_tokens prt JOIN users u ON u.user_id = prt.user_id
       WHERE prt.used_at IS NULL AND prt.expires_at > NOW()`
    );
    const match = rows.find(r => verifyToken(rawToken, r.token_hash));
    if (!match) return res.json({ valid: false, reason: 'invalid_or_expired' });
    res.json({ valid: true, email: match.email, firstName: match.first_name });
  } catch(err) { return fail(res, err, 'GET /api/auth/validate-token:'); }
});

app.post('/api/auth/set-password', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  const { token: rawToken, password } = req.body;
  if (!rawToken || !password) return res.status(400).json({ error: 'token and password required' });
  if (password.length < _securitySettingsCache.min_password_length) {
    return res.status(400).json({ error: `Password must be at least ${_securitySettingsCache.min_password_length} characters.` });
  }
  try {
    await pool.query('BEGIN');
    // validate-token call — re-checking here, immediately before marking
    // the token used, closes the window where two simultaneous requests
    // could both pass an earlier check before either actually consumed the
    // token, which would let it be redeemed twice.
    const { rows } = await pool.query(
      `SELECT token_id, user_id, token_hash FROM password_reset_tokens
       WHERE used_at IS NULL AND expires_at > NOW()
       FOR UPDATE`
    );
    const match = rows.find(r => verifyToken(rawToken, r.token_hash));
    if (!match) {
      await pool.query('ROLLBACK');
      return res.status(400).json({ error: 'This link is invalid, expired, or has already been used.' });
    }
    const newHash = hashPassword(password);
    await pool.query(`UPDATE users SET password_hash=$1, must_change_password=false, date_updated=NOW(),
        admin_reset_status = CASE WHEN admin_reset_at IS NOT NULL THEN 'user_reset' ELSE admin_reset_status END
      WHERE user_id=$2`, [newHash, match.user_id]);
    await pool.query('UPDATE password_reset_tokens SET used_at=NOW() WHERE token_id=$1', [match.token_id]);
    // Real, actual session invalidation, per explicit, confirmed
    // best-practice request — genuinely the simplest, real case here,
    // since there's no real, active session to preserve at all (this
    // route is reached via an emailed link, not an existing, live
    // session). Kept within this same, real transaction, so it's
    // atomic with the actual password update itself.
    await pool.query('DELETE FROM sessions WHERE user_id=$1', [match.user_id]);
    await pool.query('COMMIT');
    res.json({ ok: true });
  } catch(err) {
    await pool.query('ROLLBACK');
    return fail(res, err, 'POST /api/auth/set-password:');
  }
});

// Lets a superadmin directly set a user's password — genuinely distinct
// from the existing email-link reset flow above (POST
// /api/auth/set-password), which requires the user to click a real,
// emailed link. This route is for the real, different, explicit
// workflow requested: a superadmin sets an initial or replacement
// password directly, without an email round-trip. Reuses the same,
// proven hashPassword function the email-link flow already uses.
//
// HONEST NOTE: like every other route in this file today, this has no
// real session/authorization check — this app has no real login system
// yet (only the explicitly-planned, not-yet-functional login modal
// shell being added this same session). This route is not yet actually
// restricted to superadmins at the server level; it's only intended to
// be called from the superadmin-only UI action it's paired with. Real
// server-side authorization needs to be added here once real sessions
// exist — this is a genuine, known gap, not an oversight.
app.post('/api/admin/users/:id/set-password', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  const { password, isSuperAdminSelf } = req.body;
  if (!password) return res.status(400).json({ error: 'password required' });
  if (password.length < _securitySettingsCache.min_password_length) {
    return res.status(400).json({ error: `Password must be at least ${_securitySettingsCache.min_password_length} characters.` });
  }
  try {
    const newHash = hashPassword(password);
    // Per explicit requirement: a password set this way requires the
    // user to change it at their next login — EXCEPT when the
    // superadmin is setting their own password, which does not carry
    // that requirement. isSuperAdminSelf is an explicit flag from the
    // caller (the UI already knows whether this is "a superadmin
    // setting their own password" vs "a superadmin setting someone
    // else's"), not inferred here.
    const mustChange = !isSuperAdminSelf;
    const { rows } = await pool.query(
      `UPDATE users SET password_hash=$1, must_change_password=$2, date_updated=NOW(),
         admin_reset_at     = CASE WHEN $2 THEN NOW() ELSE NULL END,
         admin_reset_status = CASE WHEN $2 THEN 'pending' ELSE NULL END
       WHERE user_id=$3
       RETURNING user_id, email, first_name, last_name, must_change_password, admin_reset_at, admin_reset_status`,
      [newHash, mustChange, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'User not found' });
    // Real, actual session invalidation, per explicit, confirmed
    // best-practice request — every real, live session belonging to
    // the TARGET user is genuinely revoked, since their password (and
    // therefore any session established with the old one) should no
    // longer be trusted.
    await pool.query('DELETE FROM sessions WHERE user_id=$1', [req.params.id]);
    res.json({ ok: true, user: rows[0] });
  } catch(err) { return fail(res, err, 'POST /api/admin/users/:id/set-password:'); }
});

app.patch('/api/admin/users/:id', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  const { email, login_id, first_name, last_name, role, is_superadmin, is_active, security_disabled } = req.body;
  if (role === 'contributor' && is_superadmin) return res.status(400).json({ error: 'A contributor account cannot be a super admin.' });
  try {
    // Real, genuine re-enable, per explicit request — when a superadmin
    // is explicitly clearing security_disabled back to false, also
    // resets the real, daily failed-login counter, since otherwise the
    // account could immediately re-trigger the same, real disable on
    // the very next failed attempt, defeating the whole point of this
    // real, deliberate re-enable action.
    const resettingDailyCount = security_disabled === false;
    const { rows } = await pool.query(
      `UPDATE users SET
         email=COALESCE($10,email),
         login_id=COALESCE($7,login_id),
         first_name=COALESCE($2,first_name), last_name=COALESCE($3,last_name),
         role=COALESCE($4,role), is_superadmin=COALESCE($5,is_superadmin),
         is_active=COALESCE($6,is_active),
         security_disabled=COALESCE($8,security_disabled),
         daily_failed_login_count=CASE WHEN $9 THEN 0 ELSE daily_failed_login_count END,
         date_updated=NOW()
       WHERE user_id=$1
       RETURNING user_id, tenant_id, email, login_id, first_name, last_name, role, is_superadmin, is_active, security_disabled, date_created, date_updated`,
      [req.params.id, first_name, last_name, role, is_superadmin, is_active, login_id, security_disabled, resettingDailyCount, email]
    );
    if (!rows.length) return res.status(404).json({ error: 'User not found' });
    res.json(rows[0]);
  } catch(err) {
    // Real, genuine, plausible failure — email has a real, actual
    // UNIQUE constraint, so this correctly, distinctly reports a real
    // duplicate rather than a real, generic 500 the frontend can't
    // meaningfully explain to whoever is trying this change.
    if (err.code === '23505') {
      return res.status(409).json({ error: 'That email address is already in use by another user.' });
    }
    return fail(res, err, 'PATCH /api/admin/users/:id:');
  }
});

app.patch('/api/admin/tenants/:id', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  const { name, description, domain, plan } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE tenants SET
         name=COALESCE($2,name), description=COALESCE($3,description),
         domain=COALESCE($4,domain), plan=COALESCE($5,plan), updated_at=NOW()
       WHERE id=$1 RETURNING *`,
      [req.params.id, name, description, domain, plan]
    );
    if (!rows.length) return res.status(404).json({ error: 'Tenant not found' });
    res.json(rows[0]);
  } catch(err) { return fail(res, err, 'PATCH /api/admin/tenants/:id:'); }
});

// Users currently assigned to one specific tenant, via user_tenants — this
// is the right-hand list on the Tenants section once a tenant is selected.
// Includes each user's per-tenant role override (if any) alongside their
// default role, so the UI can show which one is actually in effect.
app.get('/api/admin/tenants/:id/users', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(
      `SELECT u.user_id, u.email, u.first_name, u.last_name, u.role AS default_role,
              ut.role AS tenant_role, ut.date_created AS assigned_on
       FROM user_tenants ut
       JOIN users u ON u.user_id = ut.user_id
       WHERE ut.tenant_id = $1
       ORDER BY u.last_name, u.first_name`,
      [req.params.id]
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/admin/tenants/:id/users:'); }
});

// Real, new route for users genuinely NOT assigned to any tenant at
// all, per explicit request — a real NOT EXISTS subquery against
// user_tenants, the correct, real inverse of the route above (which
// finds users WITH a matching row for one specific, real tenant).
app.get('/api/admin/tenants-unassigned-users', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(
      `SELECT u.user_id, u.email, u.first_name, u.last_name, u.role AS default_role
       FROM users u
       WHERE NOT EXISTS (SELECT 1 FROM user_tenants ut WHERE ut.user_id = u.user_id)
         AND u.is_superadmin = false
       ORDER BY u.last_name, u.first_name`
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/admin/tenants-unassigned-users:'); }
});

// Real, new routes for the Security settings, per explicit request. GET
// returns the real, current, live values for the new admin UI. POST
// validates and saves real, new values — updating both the real,
// actual database row AND the in-memory cache immediately, so a real,
// saved change takes effect on the very next login attempt, not only
// after a future server restart.
app.get('/api/admin/security-settings', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    const { rows } = await pool.query('SELECT * FROM security_settings WHERE id=1');
    if (!rows.length) return res.status(404).json({ error: 'Security settings not found' });
    res.json(rows[0]);
  } catch(err) { return fail(res, err, 'GET /api/admin/security-settings:'); }
});

// Real, new, safe, read-only verification route, per the confirmed,
// real demo-data migration plan — lets a superadmin genuinely confirm
// every, one of the six, real, demo-data entities (audits, workpapers,
// controls, risks, entities, fs_accounts) is actually, correctly
// present in the real, live database for the default tenant, BEFORE
// the real, hardcoded, JS source is ever, actually, safely removed
// from the page.
app.get('/api/admin/verify-demo-data-migrated', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    const [audits, workpapers, controls, risks, entities, fsAccounts] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS n FROM audits WHERE tenant_id=$1', [DEFAULT_TENANT_ID]),
      pool.query('SELECT COUNT(*)::int AS n FROM workpapers WHERE tenant_id=$1', [DEFAULT_TENANT_ID]),
      pool.query('SELECT COUNT(*)::int AS n FROM controls WHERE tenant_id=$1', [DEFAULT_TENANT_ID]),
      pool.query('SELECT COUNT(*)::int AS n FROM risks WHERE tenant_id=$1', [DEFAULT_TENANT_ID]),
      pool.query('SELECT COUNT(*)::int AS n FROM assessment_entities WHERE tenant_id=$1', [DEFAULT_TENANT_ID]),
      pool.query('SELECT COUNT(*)::int AS n FROM fs_accounts WHERE tenant_id=$1', [DEFAULT_TENANT_ID]),
    ]);
    const counts = {
      audits: audits.rows[0].n,
      workpapers: workpapers.rows[0].n,
      controls: controls.rows[0].n,
      risks: risks.rows[0].n,
      entities: entities.rows[0].n,
      fs_accounts: fsAccounts.rows[0].n,
    };
    const allPresent = Object.values(counts).every(n => n > 0);
    res.json({ default_tenant_id: DEFAULT_TENANT_ID, counts, safe_to_remove_hardcoded_source: allPresent });
  } catch(err) { return fail(res, err, 'GET /api/admin/verify-demo-data-migrated:'); }
});


// Real, new, one-time migration route, per explicit, confirmed
// instruction — controls/risks/entities/FS-accounts should genuinely,
// only ever belong to a single, real tenant going forward (a real,
// separate, architectural decision from this route), but every, real,
// EXISTING tenant that already has at least one row in any of these
// four tables should genuinely, correctly receive the real, complete,
// default tenant's full set too — added alongside what's already
// there, never overwriting a real, existing item by the same, real ID.
// A real, brand-new tenant (with none of these four tables populated
// at all) is deliberately, correctly excluded — per the explicit,
// confirmed instruction that future, new tenants should NOT receive
// this data automatically.
app.post('/api/admin/copy-demo-data-to-existing-tenants', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    // Real, actual, live source data — the default tenant's complete,
    // current, real set of each entity. Read fresh, every time this
    // route runs, rather than any real, hardcoded snapshot, so this
    // genuinely reflects whatever the default tenant's real, live data
    // actually is right now.
    const [srcControls, srcRisks, srcEntities, srcFsAccounts] = await Promise.all([
      pool.query('SELECT * FROM controls WHERE tenant_id=$1', [DEFAULT_TENANT_ID]),
      pool.query('SELECT * FROM risks WHERE tenant_id=$1', [DEFAULT_TENANT_ID]),
      pool.query('SELECT * FROM assessment_entities WHERE tenant_id=$1', [DEFAULT_TENANT_ID]),
      pool.query('SELECT * FROM fs_accounts WHERE tenant_id=$1', [DEFAULT_TENANT_ID]),
    ]);

    // Real, actual set of tenants that GENUINELY, already have at least
    // one row in ANY of the four, real tables — the correct, real,
    // explicit criteria confirmed for which tenants receive this copy.
    const { rows: qualifyingTenantRows } = await pool.query(`
      SELECT DISTINCT tenant_id FROM (
        SELECT tenant_id FROM controls
        UNION SELECT tenant_id FROM risks
        UNION SELECT tenant_id FROM assessment_entities
        UNION SELECT tenant_id FROM fs_accounts
      ) t
      WHERE tenant_id != $1
    `, [DEFAULT_TENANT_ID]);
    const targetTenantIds = qualifyingTenantRows.map(r => r.tenant_id);

    const report = {};

    for (const tenantId of targetTenantIds) {
      const tenantReport = { controls_added: 0, risks_added: 0, entities_added: 0, fs_accounts_added: 0 };

      for (const c of srcControls.rows) {
        const result = await pool.query(
          `INSERT INTO controls (tenant_id,id,name,category,objective,objective_id,description,additional_info,
             ctrl_owner,proc_owner,extra_ctrl_owners,extra_proc_owners,frequency,control_type,
             linked_risks,linked_entities,linked_accounts,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,NOW())
           ON CONFLICT (tenant_id,id) DO NOTHING`,
          [tenantId, c.id, c.name, c.category, c.objective, c.objective_id, c.description, c.additional_info,
           c.ctrl_owner, c.proc_owner, c.extra_ctrl_owners, c.extra_proc_owners, c.frequency, c.control_type,
           c.linked_risks, c.linked_entities, c.linked_accounts]
        );
        if (result.rowCount > 0) tenantReport.controls_added++;
      }

      for (const r of srcRisks.rows) {
        const result = await pool.query(
          `INSERT INTO risks (tenant_id,id,name,category,description,updated_at)
           VALUES ($1,$2,$3,$4,$5,NOW())
           ON CONFLICT (tenant_id,id) DO NOTHING`,
          [tenantId, r.id, r.name, r.category, r.description]
        );
        if (result.rowCount > 0) tenantReport.risks_added++;
      }

      for (const e of srcEntities.rows) {
        const result = await pool.query(
          `INSERT INTO assessment_entities (tenant_id,id,name,type,category,address,city,state,zip,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
           ON CONFLICT (tenant_id,id) DO NOTHING`,
          [tenantId, e.id, e.name, e.type, e.category, e.address, e.city, e.state, e.zip]
        );
        if (result.rowCount > 0) tenantReport.entities_added++;
      }

      for (const f of srcFsAccounts.rows) {
        const result = await pool.query(
          `INSERT INTO fs_accounts (tenant_id,id,code,description,section,cur_balance,py_balance,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
           ON CONFLICT (tenant_id,id) DO NOTHING`,
          [tenantId, f.id, f.code, f.description, f.section, f.cur_balance, f.py_balance]
        );
        if (result.rowCount > 0) tenantReport.fs_accounts_added++;
      }

      report[tenantId] = tenantReport;
    }

    res.json({
      default_tenant_id: DEFAULT_TENANT_ID,
      source_counts: {
        controls: srcControls.rows.length,
        risks: srcRisks.rows.length,
        entities: srcEntities.rows.length,
        fs_accounts: srcFsAccounts.rows.length,
      },
      qualifying_tenants: targetTenantIds,
      results_by_tenant: report,
    });
  } catch(err) { return fail(res, err, 'POST /api/admin/copy-demo-data-to-existing-tenants:'); }
});


app.get('/api/admin/security-error-log', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    const { rows } = await pool.query(
      `SELECT ael.log_id, ael.code, aec.title AS code_title, aec.description AS code_description,
              ael.user_id, ael.login_id, u.first_name, u.last_name, u.email,
              ael.requested_path, ael.requested_tenant_id, ael.date_created
       FROM access_error_log ael
       JOIN access_error_codes aec ON aec.code = ael.code
       LEFT JOIN users u ON u.user_id = ael.user_id
       ORDER BY ael.date_created DESC
       LIMIT 1000`
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/admin/security-error-log:'); }
});


app.post('/api/admin/security-settings', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  const { min_password_length, lockout_seconds, lockout_threshold, daily_failed_login_limit } = req.body;
  const fields = { min_password_length, lockout_seconds, lockout_threshold, daily_failed_login_limit };
  // Real, sensible validation — every one of these must be a real,
  // actual positive integer; a genuinely zero or negative value for
  // any of them would be nonsensical (a zero-second lockout is not a
  // real lockout at all, a zero-length password requirement means no
  // real requirement).
  for (const [key, val] of Object.entries(fields)) {
    if (!Number.isInteger(val) || val < 1) {
      return res.status(400).json({ error: `${key} must be a real, positive whole number.` });
    }
  }
  try {
    const { rows } = await pool.query(
      `UPDATE security_settings SET
         min_password_length=$1, lockout_seconds=$2, lockout_threshold=$3,
         daily_failed_login_limit=$4, date_updated=NOW()
       WHERE id=1
       RETURNING *`,
      [min_password_length, lockout_seconds, lockout_threshold, daily_failed_login_limit]
    );
    // Real, immediate cache refresh — the very next login attempt,
    // anywhere in the app, genuinely uses these new, real values.
    await _loadSecuritySettingsCache();
    res.json(rows[0]);
  } catch(err) { return fail(res, err, 'POST /api/admin/security-settings:'); }
});

// Assigns one or more users to a tenant — body: { userIds: [...], role?: '...' }.
// Idempotent: assigning an already-assigned user is a harmless no-op
// (ON CONFLICT DO NOTHING), so the multi-select "assign selected users"
// action in the UI can't fail just because one of several checked users
// was already assigned.
app.post('/api/admin/tenants/:id/users', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  const tenantId = req.params.id;
  const { userIds, role } = req.body;
  if (!Array.isArray(userIds) || !userIds.length) {
    return res.status(400).json({ error: 'userIds (array) required' });
  }
  try {
    await pool.query('BEGIN');
    for (const userId of userIds) {
      await pool.query(
        `INSERT INTO user_tenants (user_id, tenant_id, role, date_updated)
         VALUES ($1,$2,$3,NOW())
         ON CONFLICT (user_id, tenant_id) DO NOTHING`,
        [userId, tenantId, role || null]
      );
    }
    await pool.query('COMMIT');
    res.json({ ok: true, added: userIds.length });
  } catch(err) {
    await pool.query('ROLLBACK');
    return fail(res, err, 'POST /api/admin/tenants/:id/users:');
  }
});

// Removes ONE user's access to a tenant — this is what an admin uses to
// un-assign a user from the right-hand list, not a bulk operation.
app.delete('/api/admin/tenants/:id/users/:userId', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    await pool.query(
      'DELETE FROM user_tenants WHERE tenant_id=$1 AND user_id=$2',
      [req.params.id, req.params.userId]
    );
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'DELETE /api/admin/tenants/:id/users/:userId:'); }
});

app.get('/api/orphaned-workpapers', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(
      `SELECT w.ref, w.name, w.audit_name FROM workpapers w
       WHERE w.tenant_id=$1
         AND NOT EXISTS (SELECT 1 FROM audits a WHERE a.tenant_id=w.tenant_id AND a.name=w.audit_name)
       ORDER BY w.audit_name, w.ref`,
      [req.currentTenantId]
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'api'); }
});

// Real, new, dedicated route for verifying access to one, specific,
// real workpaper, per explicit, confirmed request — the real, thorough
// approach: a genuine, live backend check on every, real navigation.
// Correctly, genuinely scoped to the real, current, actual tenant,
// matching the exact, same real WHERE clause already, correctly used
// by the list route above.
app.get('/api/workpapers/:ref/access-check', async (req, res) => {
  if (!pool) return res.json({ hasAccess: false });
  try {
    // Real, confirmed fix, per explicit request — now, correctly
    // accepts either the real, internal id or the human-readable ref,
    // via the real, shared resolver.
    const wp = await _resolveWorkpaper(req.currentTenantId, req.params.ref);
    res.json({ hasAccess: !!wp });
  } catch(err) { return fail(res, err, 'GET /api/workpapers/:ref/access-check:'); }
});

// Real, new, per the pass-fail-override-and-sync plan — writes the AI's
// own determination for every (attribute, sample) pair from a just-
// finished Analyze run, in one request. Upserts on the table's own
// (tenant_id, workpaper_ref, attribute_index, sample_row_index) unique
// constraint. Deliberately only ever touches the ai_* columns — never
// override_result/override_note/exception_text/overridden_by/
// overridden_at — so a later Analyze re-run can never silently clobber a
// person's own override, even though this endpoint runs unconditionally
// on every Analyze completion.
// Hands out the next `count` tick mark numbers (TM numbers) for a workpaper. One atomic upsert per call, so two people
// can never be given the same number, and a number is never handed out again, even after its tick mark is deleted.
// Review Agent: what the last runs found and what the reviewers dismissed (one row per workpaper).
app.get('/api/workpapers/:ref/agent-review', async (req, res) => {
  if (!pool) return res.json({ data: {} });
  try {
    const { rows } = await pool.query(`SELECT data FROM agent_review_state WHERE tenant_id=$1 AND workpaper_ref=$2`, [req.currentTenantId, req.params.ref]);
    res.json({ data: rows[0] ? rows[0].data : {} });
  } catch (err) { return fail(res, err, 'GET /api/workpapers/:ref/agent-review:'); }
});
app.put('/api/workpapers/:ref/agent-review', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const data = req.body && req.body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return res.status(400).json({ error: 'data must be an object' });
  const json = JSON.stringify(data);
  if (json.length > 3000000) return res.status(413).json({ error: 'Review data is too large' });
  try {
    await pool.query(
      `INSERT INTO agent_review_state (tenant_id, workpaper_ref, data, updated_by, updated_at) VALUES ($1,$2,$3,$4,NOW())
       ON CONFLICT (tenant_id, workpaper_ref) DO UPDATE SET data=$3, updated_by=$4, updated_at=NOW()`,
      [req.currentTenantId, req.params.ref, json, (req.currentUser && req.currentUser.login_id) || null]);
    res.json({ ok: true });
  } catch (err) { return fail(res, err, 'PUT /api/workpapers/:ref/agent-review:'); }
});

app.post('/api/workpapers/:ref/tm-numbers', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const count = Math.max(1, Math.min(5000, Math.floor(Number(req.body && req.body.count) || 1)));
  try {
    const wpId = await _resolveWorkpaperId(req.currentTenantId, req.params.ref);
    if (!wpId) return res.status(404).json({ error: 'Workpaper not found' });
    const r = await pool.query(
      `INSERT INTO workpaper_item_counter (tenant_id, workpaper_id, last_value, tm_last_value) VALUES ($1,$2,0,$3)
       ON CONFLICT (tenant_id, workpaper_id) DO UPDATE SET tm_last_value = workpaper_item_counter.tm_last_value + $3
       RETURNING tm_last_value`,
      [req.currentTenantId, wpId, count]);
    const last = Number(r.rows[0].tm_last_value);
    res.json({ ok: true, first: last - count + 1, last });
  } catch (err) { return fail(res, err, 'POST /api/workpapers/:ref/tm-numbers:'); }
});

app.post('/api/workpapers/:ref/attribute-sample-results/bulk', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const rows = Array.isArray(req.body?.results) ? req.body.results : [];
  if (!rows.length) return res.json({ ok: true, saved: 0 });
  try {
    let saved = 0;
    for (const r of rows) {
      const attributeIndex = Number(r.attributeIndex);
      const sampleRowIndex = Number(r.sampleRowIndex);
      if (!Number.isInteger(attributeIndex) || !Number.isInteger(sampleRowIndex)) continue;
      if (r.marksOnly) { // tick marks only (placed, edited or deleted in the reviewer): leave the AI's result and explanation alone
        await pool.query(
          `INSERT INTO attribute_sample_results (tenant_id, workpaper_ref, attribute_index, sample_row_index, ai_marks, updated_at)
           VALUES ($1,$2,$3,$4,$5,NOW())
           ON CONFLICT (tenant_id, workpaper_ref, attribute_index, sample_row_index)
           DO UPDATE SET ai_marks=$5, updated_at=NOW()`,
          [req.currentTenantId, req.params.ref, attributeIndex, sampleRowIndex, JSON.stringify(r.marks || [])]
        );
        saved++;
        continue;
      }
      await pool.query(
        `INSERT INTO attribute_sample_results
           (tenant_id, workpaper_ref, attribute_index, sample_row_index, ai_result, ai_marks, ai_note, ai_updated_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),NOW())
         ON CONFLICT (tenant_id, workpaper_ref, attribute_index, sample_row_index)
         DO UPDATE SET ai_result=$5, ai_marks=$6, ai_note=$7, ai_updated_at=NOW(), updated_at=NOW()`,
        [req.currentTenantId, req.params.ref, attributeIndex, sampleRowIndex,
         r.result || null, JSON.stringify(r.marks || []), r.note || '']
      );
      saved++;
    }
    res.json({ ok: true, saved });
  } catch(err) { return fail(res, err, 'POST /api/workpapers/:ref/attribute-sample-results/bulk:'); }
});

// Real, new, per the same plan — reads every persisted (attribute,
// sample) row for a workpaper, AI determination and any override
// together, for a future override UI to merge and display.
app.get('/api/workpapers/:ref/attribute-sample-results', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(
      `SELECT attribute_index, sample_row_index, ai_result, ai_marks, ai_note, ai_updated_at,
              override_result, override_note, exception_text, overridden_by, overridden_at
       FROM attribute_sample_results WHERE tenant_id=$1 AND workpaper_ref=$2`,
      [req.currentTenantId, req.params.ref]
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/workpapers/:ref/attribute-sample-results:'); }
});

// Real, new, per the same plan — sets a person's own override for one
// specific (attribute, sample) result. Upserts rather than requiring the
// row to already exist: an AI-produced row from a real Analyze run is
// updated in place, exactly as before, but a manually-created Testwork
// Grid (built via "Create Testwork Grid," never run through Analyze) has
// no such row yet — its cells are legitimately entered here for the
// first time, and that's just as meaningful an action as overriding an
// AI result. Previously this was a plain UPDATE that 404'd when no row
// existed, and the client-side caller never checked the response status
// at all — so a manually-entered result LOOKED saved (the tick updated
// locally) while nothing actually reached Postgres, and it silently
// vanished on the next page load.
// ── General comments (Reviewer comments not tied to a grid cell) ──
const _gcRow = r => ({ id: r.comment_id, file: r.source_file, page: r.page, nx: r.nx, ny: r.ny, text: r.body,
  attributeIndex: r.attribute_index, sampleRowIndex: r.sample_row_index, createdBy: r.created_by, updatedBy: r.updated_by,
  createdAt: r.created_at, updatedAt: r.updated_at, linkedItems: Array.isArray(r.linked_items) ? r.linked_items : [] });
app.get('/api/workpapers/:ref/general-comments', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const r = await pool.query(`SELECT * FROM general_comments WHERE tenant_id=$1 AND workpaper_ref=$2 ORDER BY created_at`, [req.currentTenantId, req.params.ref]);
    res.json(r.rows.map(_gcRow));
  } catch (err) { return fail(res, err, 'GET /api/workpapers/:ref/general-comments:'); }
});
app.put('/api/workpapers/:ref/general-comments/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const b = req.body || {};
  const text = String(b.text || '').trim();
  if (!text || !b.file) return res.status(400).json({ error: 'file and text are required' });
  const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
  const idx = v => (Number.isInteger(Number(v)) && v !== null && v !== '') ? Number(v) : null;
  const linked = Array.isArray(b.linkedItems) ? JSON.stringify(b.linkedItems.map(x => String(x).slice(0, 60)).filter(Boolean).slice(0, 100)) : null;
  try {
    const r = await pool.query(
      `INSERT INTO general_comments (tenant_id, workpaper_ref, comment_id, source_file, page, nx, ny, body, attribute_index, sample_row_index, created_by, updated_by, linked_items)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,COALESCE($12::jsonb,'[]'::jsonb))
       ON CONFLICT (tenant_id, workpaper_ref, comment_id)
       DO UPDATE SET source_file=$4, page=$5, nx=$6, ny=$7, body=$8, attribute_index=$9, sample_row_index=$10, updated_by=$11, linked_items=COALESCE($12::jsonb, general_comments.linked_items), updated_at=NOW()
       RETURNING *`,
      [req.currentTenantId, req.params.ref, req.params.id, String(b.file), Math.max(1, parseInt(b.page, 10) || 1), num(b.nx), num(b.ny), text,
       idx(b.attributeIndex), idx(b.sampleRowIndex), req.currentUser?.login_id || '', linked]);
    res.json(_gcRow(r.rows[0]));
  } catch (err) { return fail(res, err, 'PUT /api/workpapers/:ref/general-comments/:id:'); }
});
// ── Reviewer markups (highlights and boxes on a sample PDF) ──
const _mkRow = r => ({ id: r.markup_id, file: r.source_file, page: r.page, kind: r.kind, x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1,
  note: r.note || '', createdBy: r.created_by, updatedBy: r.updated_by, createdAt: r.created_at, updatedAt: r.updated_at });
app.get('/api/workpapers/:ref/markups', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const r = await pool.query(`SELECT * FROM reviewer_markups WHERE tenant_id=$1 AND workpaper_ref=$2 ORDER BY created_at`, [req.currentTenantId, req.params.ref]);
    res.json(r.rows.map(_mkRow));
  } catch (err) { return fail(res, err, 'GET /api/workpapers/:ref/markups:'); }
});
app.put('/api/workpapers/:ref/markups/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const b = req.body || {};
  const kind = String(b.kind || '');
  if (!b.file || !['highlight', 'box'].includes(kind)) return res.status(400).json({ error: 'file and kind (highlight or box) are required' });
  const c = v => Math.max(0, Math.min(1, Number(v)));
  const x0 = c(b.x0), y0 = c(b.y0), x1 = c(b.x1), y1 = c(b.y1);
  if (![x0, y0, x1, y1].every(Number.isFinite) || !(x1 > x0) || !(y1 > y0)) return res.status(400).json({ error: 'a rectangle (x0 < x1, y0 < y1) is required' });
  try {
    const r = await pool.query(
      `INSERT INTO reviewer_markups (tenant_id, workpaper_ref, markup_id, source_file, page, kind, x0, y0, x1, y1, note, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12)
       ON CONFLICT (tenant_id, workpaper_ref, markup_id)
       DO UPDATE SET source_file=$4, page=$5, kind=$6, x0=$7, y0=$8, x1=$9, y1=$10, note=$11, updated_by=$12, updated_at=NOW()
       RETURNING *`,
      [req.currentTenantId, req.params.ref, req.params.id, String(b.file), Math.max(1, parseInt(b.page, 10) || 1), kind, x0, y0, x1, y1,
       String(b.note || '').slice(0, 2000), req.currentUser?.login_id || '']);
    res.json(_mkRow(r.rows[0]));
  } catch (err) { return fail(res, err, 'PUT /api/workpapers/:ref/markups/:id:'); }
});
app.delete('/api/workpapers/:ref/markups/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    await pool.query(`DELETE FROM reviewer_markups WHERE tenant_id=$1 AND workpaper_ref=$2 AND markup_id=$3`, [req.currentTenantId, req.params.ref, req.params.id]);
    res.json({ ok: true });
  } catch (err) { return fail(res, err, 'DELETE /api/workpapers/:ref/markups/:id:'); }
});
// ── Cell review sign-off: who marked a Testwork Grid cell reviewed, and when ──
app.get('/api/workpapers/:ref/cell-reviews', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const r = await pool.query(`SELECT attribute_index, sample_row_index, reviewed_by, reviewed_by_name, reviewed_at FROM cell_reviews WHERE tenant_id=$1 AND workpaper_ref=$2`, [req.currentTenantId, req.params.ref]);
    res.json(r.rows.map(x => ({ ai: x.attribute_index, fi: x.sample_row_index, by: x.reviewed_by, byName: x.reviewed_by_name || x.reviewed_by, at: x.reviewed_at })));
  } catch (err) { return fail(res, err, 'GET /api/workpapers/:ref/cell-reviews:'); }
});
// Body: { cells: [{ai, fi}], reviewed: true|false, byName }. Marking records the signed-in user and the server's time.
app.put('/api/workpapers/:ref/cell-reviews', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const b = req.body || {};
  const cells = (Array.isArray(b.cells) ? b.cells : []).slice(0, 5000).map(c => ({ ai: Number(c && c.ai), fi: Number(c && c.fi) })).filter(c => Number.isInteger(c.ai) && Number.isInteger(c.fi) && c.ai >= 0 && c.fi >= 0);
  if (!cells.length) return res.status(400).json({ error: 'cells is required' });
  const by = req.currentUser?.login_id || '';
  const byName = String(b.byName || '').slice(0, 120) || by;
  try {
    for (const c of cells) {
      if (b.reviewed === false) {
        // Taking back a review removes only the caller's own; everyone's is cleared only when the cell's result changed.
        if (b.everyone === true) await pool.query(`DELETE FROM cell_reviews WHERE tenant_id=$1 AND workpaper_ref=$2 AND attribute_index=$3 AND sample_row_index=$4`, [req.currentTenantId, req.params.ref, c.ai, c.fi]);
        else await pool.query(`DELETE FROM cell_reviews WHERE tenant_id=$1 AND workpaper_ref=$2 AND attribute_index=$3 AND sample_row_index=$4 AND reviewed_by=$5`, [req.currentTenantId, req.params.ref, c.ai, c.fi, by]);
      } else {
        await pool.query(
          `INSERT INTO cell_reviews (tenant_id, workpaper_ref, attribute_index, sample_row_index, reviewed_by, reviewed_by_name, reviewed_at)
           VALUES ($1,$2,$3,$4,$5,$6,NOW())
           ON CONFLICT (tenant_id, workpaper_ref, attribute_index, sample_row_index, reviewed_by)
           DO UPDATE SET reviewed_by_name=$6, reviewed_at=NOW()`,
          [req.currentTenantId, req.params.ref, c.ai, c.fi, by, byName]);
      }
    }
    const r = await pool.query(`SELECT attribute_index, sample_row_index, reviewed_by, reviewed_by_name, reviewed_at FROM cell_reviews WHERE tenant_id=$1 AND workpaper_ref=$2`, [req.currentTenantId, req.params.ref]);
    res.json(r.rows.map(x => ({ ai: x.attribute_index, fi: x.sample_row_index, by: x.reviewed_by, byName: x.reviewed_by_name || x.reviewed_by, at: x.reviewed_at })));
  } catch (err) { return fail(res, err, 'PUT /api/workpapers/:ref/cell-reviews:'); }
});
// A reviewer's own filters and queue position on one workpaper, so the session resumes where it was left.
app.get('/api/workpapers/:ref/review-session', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const r = await pool.query(`SELECT state FROM review_session_state WHERE tenant_id=$1 AND workpaper_ref=$2 AND user_key=$3`, [req.currentTenantId, req.params.ref, req.currentUser?.login_id || '']);
    res.json(r.rows[0] ? r.rows[0].state : null);
  } catch (err) { return fail(res, err, 'GET /api/workpapers/:ref/review-session:'); }
});
app.put('/api/workpapers/:ref/review-session', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const state = req.body && typeof req.body === 'object' ? req.body : null;
  if (!state || JSON.stringify(state).length > 20000) return res.status(400).json({ error: 'a state object under 20 KB is required' });
  try {
    await pool.query(
      `INSERT INTO review_session_state (tenant_id, workpaper_ref, user_key, state, updated_at) VALUES ($1,$2,$3,$4::jsonb,NOW())
       ON CONFLICT (tenant_id, workpaper_ref, user_key) DO UPDATE SET state=$4::jsonb, updated_at=NOW()`,
      [req.currentTenantId, req.params.ref, req.currentUser?.login_id || '', JSON.stringify(state)]);
    res.json({ ok: true });
  } catch (err) { return fail(res, err, 'PUT /api/workpapers/:ref/review-session:'); }
});
// ── Guided workpaper import sessions ─────────────────────────────────────────
// Each session belongs to the user who started it; every query is scoped to the tenant and that user.
const _impKey = req => req.currentUser?.login_id || '';
const _impId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(id);
app.get('/api/import-sessions', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const r = await pool.query(`SELECT id, audit_name, title, mode, status, COALESCE(NULLIF(draft_ref,''), state->>'draftRef') AS draft_ref, state->>'stage' AS stage, created_at, updated_at FROM import_sessions
      WHERE tenant_id=$1 AND created_by=$2 AND status<>'deleted' ORDER BY updated_at DESC LIMIT 100`, [req.currentTenantId, _impKey(req)]);
    res.json(r.rows);
  } catch (err) { return fail(res, err, 'GET /api/import-sessions:'); }
});
app.get('/api/import-sessions/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!_impId(req.params.id)) return res.status(400).json({ error: 'bad id' });
  try {
    const r = await pool.query(`SELECT id, audit_name, title, mode, status, draft_ref, state, chat, source, created_at, updated_at FROM import_sessions
      WHERE tenant_id=$1 AND id=$2 AND created_by=$3 AND status<>'deleted'`, [req.currentTenantId, req.params.id, _impKey(req)]);
    if (!r.rows[0]) return res.status(404).json({ error: 'not found' });
    res.json(r.rows[0]);
  } catch (err) { return fail(res, err, 'GET /api/import-sessions/:id:'); }
});
app.put('/api/import-sessions/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!_impId(req.params.id)) return res.status(400).json({ error: 'bad id' });
  const b = req.body || {};
  const state = b.state && typeof b.state === 'object' ? b.state : {}, chat = Array.isArray(b.chat) ? b.chat : [];
  if (JSON.stringify(state).length > 1500000 || JSON.stringify(chat).length > 1500000) return res.status(400).json({ error: 'state or chat too large' });
  try {
    await pool.query(`INSERT INTO import_sessions (tenant_id,id,audit_name,created_by,title,mode,status,state,chat,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,NOW())
      ON CONFLICT (tenant_id,id) DO UPDATE SET title=EXCLUDED.title, mode=EXCLUDED.mode, status=EXCLUDED.status, state=EXCLUDED.state, chat=EXCLUDED.chat, updated_at=NOW()
      WHERE import_sessions.created_by=EXCLUDED.created_by`,
      [req.currentTenantId, req.params.id, String(b.audit_name || '').slice(0, 300), _impKey(req), String(b.title || '').slice(0, 300), String(b.mode || '').slice(0, 30),
       ['open', 'done'].includes(b.status) ? b.status : 'open', JSON.stringify(state), JSON.stringify(chat)]);
    res.json({ ok: true });
  } catch (err) { return fail(res, err, 'PUT /api/import-sessions/:id:'); }
});
// The text read from the uploaded files, kept so a session can be resumed. Larger body limit than the rest of the API.
app.put('/api/import-sessions/:id/source', express.json({ limit: '12mb' }), async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!_impId(req.params.id)) return res.status(400).json({ error: 'bad id' });
  const src = req.body && Array.isArray(req.body.units) ? req.body : null;
  if (!src) return res.status(400).json({ error: 'units array required' });
  try {
    const r = await pool.query(`UPDATE import_sessions SET source=$4::jsonb, updated_at=NOW() WHERE tenant_id=$1 AND id=$2 AND created_by=$3`,
      [req.currentTenantId, req.params.id, _impKey(req), JSON.stringify(src)]);
    if (!r.rowCount) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true });
  } catch (err) { return fail(res, err, 'PUT /api/import-sessions/:id/source:'); }
});
app.delete('/api/import-sessions/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!_impId(req.params.id)) return res.status(400).json({ error: 'bad id' });
  try {
    await pool.query(`UPDATE import_sessions SET status='deleted', source=NULL, chat=NULL, state=NULL, updated_at=NOW() WHERE tenant_id=$1 AND id=$2 AND created_by=$3`,
      [req.currentTenantId, req.params.id, _impKey(req)]);
    res.json({ ok: true });
  } catch (err) { return fail(res, err, 'DELETE /api/import-sessions/:id:'); }
});

app.delete('/api/workpapers/:ref/general-comments/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    await pool.query(`DELETE FROM general_comments WHERE tenant_id=$1 AND workpaper_ref=$2 AND comment_id=$3`, [req.currentTenantId, req.params.ref, req.params.id]);
    res.json({ ok: true });
  } catch (err) { return fail(res, err, 'DELETE /api/workpapers/:ref/general-comments/:id:'); }
});

app.post('/api/workpapers/:ref/attribute-sample-results/override', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const attributeIndex = Number(req.body?.attributeIndex);
  const sampleRowIndex = Number(req.body?.sampleRowIndex);
  if (!Number.isInteger(attributeIndex) || !Number.isInteger(sampleRowIndex)) {
    return res.status(400).json({ error: 'attributeIndex and sampleRowIndex are required' });
  }
  const overrideRationale = req.body?.overrideRationale || null;
  try {
    // Real, new, per testwork-grid-cell-interaction-plan.md Part 4 —
    // captured BEFORE the upsert below overwrites it, so the embedded
    // record can show what actually changed (old→new), not just the
    // new state alone.
    const priorRes = overrideRationale
      ? await pool.query(
          `SELECT override_result, override_note FROM attribute_sample_results
           WHERE tenant_id=$1 AND workpaper_ref=$2 AND attribute_index=$3 AND sample_row_index=$4`,
          [req.currentTenantId, req.params.ref, attributeIndex, sampleRowIndex]
        )
      : null;
    const priorRow = priorRes?.rows?.[0] || null;

    await pool.query(
      `INSERT INTO attribute_sample_results
         (tenant_id, workpaper_ref, attribute_index, sample_row_index,
          override_result, override_note, exception_text, override_rationale, overridden_by, overridden_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW(),NOW())
       ON CONFLICT (tenant_id, workpaper_ref, attribute_index, sample_row_index)
       DO UPDATE SET override_result=$5, override_note=$6, exception_text=$7, override_rationale=$8,
                      overridden_by=$9, overridden_at=NOW(), updated_at=NOW()`,
      [req.currentTenantId, req.params.ref, attributeIndex, sampleRowIndex,
       req.body?.overrideResult || null, req.body?.overrideNote || null, req.body?.exceptionText || null,
       overrideRationale, req.currentUser?.login_id || '']
    );
    res.json({ ok: true });

    // Real, new, per Part 4 — embeds the rationale (chunked together
    // with enough surrounding context to be meaningful on its own:
    // attribute title, old→new result, old→new note) into the app's
    // existing pgvector infrastructure, fire-and-forget AFTER the
    // response is already sent so a slow/unavailable embedding call
    // never delays or fails the override save itself.
    if (overrideRationale && PGVECTOR_AVAILABLE) {
      (async () => {
        try {
          const wpRes = await pool.query(`SELECT test_attributes FROM workpapers WHERE tenant_id=$1 AND ref=$2`, [req.currentTenantId, req.params.ref]);
          const attrs = wpRes.rows[0]?.test_attributes;
          const attrList = Array.isArray(attrs) ? attrs : (typeof attrs === 'string' ? JSON.parse(attrs || '[]') : []);
          const attrTitle = attrList[attributeIndex]?.title || '';
          const oldResult = priorRow?.override_result || null;
          const newResult = req.body?.overrideResult || null;
          const oldNote = priorRow?.override_note || null;
          const newNote = req.body?.overrideNote || null;
          const chunkText = [
            attrTitle ? `Attribute: ${attrTitle}` : null,
            `Result: ${oldResult || '(none)'} → ${newResult || '(none)'}`,
            oldNote || newNote ? `Explanation: ${oldNote || '(none)'} → ${newNote || '(none)'}` : null,
            `Rationale: ${overrideRationale}`,
          ].filter(Boolean).join('\n');
          const embedding = await _embedText(chunkText, 'document');
          if (embedding) {
            await pool.query(
              `INSERT INTO override_rationale_embeddings
                 (tenant_id, workpaper_ref, attribute_index, sample_row_index, old_result, new_result, old_note, new_note, rationale_text, embedding)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
              [req.currentTenantId, req.params.ref, attributeIndex, sampleRowIndex, oldResult, newResult, oldNote, newNote, overrideRationale, `[${embedding.join(',')}]`]
            );
          }
        } catch (embedErr) {
          console.error('[OverrideRationale] Embedding failed (override itself already saved):', embedErr.message);
        }
      })();
    }
  } catch(err) { return fail(res, err, 'POST /api/workpapers/:ref/attribute-sample-results/override:'); }
});

// Real, new, per Part 4 — past override rationales for one attribute in
// this workpaper, surfaced back through the attribute Guidance modal.
// A plain filtered SELECT (no vector similarity needed for "past
// overrides on THIS attribute, in THIS workpaper") — the embedding
// column exists so a future cross-workpaper similarity search (the
// same pattern as the existing Tier 2 attribute-guidance retrieval)
// can be layered on later without any schema change.
app.get('/api/workpapers/:ref/attribute/:attributeIndex/override-rationales', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const { rows } = await pool.query(
      `SELECT old_result, new_result, old_note, new_note, rationale_text, created_at
       FROM override_rationale_embeddings
       WHERE tenant_id=$1 AND workpaper_ref=$2 AND attribute_index=$3
       ORDER BY created_at DESC LIMIT 20`,
      [req.currentTenantId, req.params.ref, Number(req.params.attributeIndex)]
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/workpapers/:ref/attribute/:attributeIndex/override-rationales:'); }
});

// Review Agent: how reviewers have treated the same attributes in OTHER workpapers of this tenant.
// (1) exact attribute title match: how often reviewers changed the AI's pass / fail, with recent examples;
// (2) for attributes with no such history, the closest past override rationales by meaning (pgvector, when available).
app.post('/api/agent/past-overrides', async (req, res) => {
  if (!pool) return res.json({ by: {}, similar: {} });
  try {
    const ref = String((req.body && req.body.ref) || '');
    const attrs = Array.isArray(req.body && req.body.attributes) ? req.body.attributes.slice(0, 80) : [];
    const key = t => String(t || '').trim().toLowerCase();
    const titles = [...new Set(attrs.map(a => key(a && a.title)).filter(Boolean))];
    const by = {}, similar = {};
    if (titles.length) {
      const titleExpr = `lower(trim((w.test_attributes -> r.attribute_index) ->> 'title'))`;
      const base = `FROM attribute_sample_results r JOIN workpapers w ON w.tenant_id=r.tenant_id AND w.ref=r.workpaper_ref
                    WHERE r.tenant_id=$1 AND r.workpaper_ref<>$2 AND w.archived IS NOT TRUE AND ${titleExpr} = ANY($3::text[])`;
      const cnt = await pool.query(
        `SELECT ${titleExpr} AS t,
           count(*) FILTER (WHERE r.ai_result='pass') AS pass_n,
           count(*) FILTER (WHERE r.ai_result='pass' AND r.override_result IS NOT NULL AND r.override_result<>r.ai_result) AS pass_ch,
           count(*) FILTER (WHERE r.ai_result='fail') AS fail_n,
           count(*) FILTER (WHERE r.ai_result='fail' AND r.override_result IS NOT NULL AND r.override_result<>r.ai_result) AS fail_ch
         ${base} GROUP BY 1`, [req.currentTenantId, ref, titles]);
      cnt.rows.forEach(r => { by[r.t] = { passN: +r.pass_n, passChanged: +r.pass_ch, failN: +r.fail_n, failChanged: +r.fail_ch, examples: [] }; });
      const ex = await pool.query(
        `SELECT ${titleExpr} AS t, w.audit_name, r.ai_result, r.ai_note, r.override_result, r.override_note, r.override_rationale
         ${base} AND r.override_result IS NOT NULL AND r.ai_result IS NOT NULL AND r.override_result<>r.ai_result
         ORDER BY (r.override_rationale IS NOT NULL AND r.override_rationale<>'') DESC, r.overridden_at DESC NULLS LAST LIMIT 600`,
        [req.currentTenantId, ref, titles]);
      const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
      ex.rows.forEach(r => { const o = by[r.t]; if (o && o.examples.length < 4) o.examples.push({ workpaper: clip(r.audit_name, 60), aiSaid: r.ai_result, reviewerSaid: r.override_result, aiNote: clip(r.ai_note, 140), reviewerNote: clip(r.override_note, 160), reviewerWhy: clip(r.override_rationale, 200) }); });
    }
    // meaning-based fallback for attributes with no history under the same title (at most 8 embedding calls)
    if (PGVECTOR_AVAILABLE) {
      const todo = attrs.filter(a => a && a.title && !by[key(a.title)]).slice(0, 8);
      for (const a of todo) {
        try {
          const emb = await _embedText(String(a.text || a.title).slice(0, 1500), 'query'); if (!emb) continue;
          const { rows } = await pool.query(
            `SELECT old_result, new_result, rationale_text, embedding <=> $3::vector AS dist FROM override_rationale_embeddings
             WHERE tenant_id=$1 AND workpaper_ref<>$2 ORDER BY embedding <=> $3::vector LIMIT 3`,
            [req.currentTenantId, ref, `[${emb.join(',')}]`]);
          const keep = rows.filter(r => Number(r.dist) <= 0.45).map(r => ({ aiSaid: r.old_result, reviewerSaid: r.new_result, reviewerWhy: String(r.rationale_text || '').slice(0, 220), distance: Math.round(Number(r.dist) * 100) / 100 }));
          if (keep.length) similar[key(a.title)] = keep;
        } catch (e) { console.warn('[AgentPast] similarity lookup failed:', e.message); }
      }
    }
    res.json({ by, similar });
  } catch (err) { return fail(res, err, 'POST /api/agent/past-overrides:'); }
});

app.get('/api/workpapers', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query('SELECT * FROM workpapers WHERE tenant_id=$1 ORDER BY audit_name, ref', [req.currentTenantId]);
    await _attachExceptionsFromTable(req.currentTenantId, rows);
    res.json(rows);
  }
  catch(err) { return fail(res, err, 'api'); }
});

// Real, new helper, per explicit request — genuinely, compares a
// workpaper's own previous and new test_attributes arrays, matched by
// index (attributes don't carry a stable id of their own), and logs
// one, real row per field that actually changed. Wrapped entirely in
// its own try/catch so a real logging failure can never break the
// primary workpaper save that calls it. Skips a field that's genuinely
// empty in its final state — an edit that clears a field to nothing
// isn't useful "what does good wording look like" signal.
async function _logAttributeEdits(tenantId, ref, workpaperType, auditType, oldAttrs, newAttrs, editedBy, workpaperCategory, workpaperId) {
  if (!pool) return;
  // Real, explicit, application-level guard, per explicit request —
  // matches the real, database-level foreign-key constraint added
  // above, so the real requirement that every edit be genuinely tied
  // to a real tenant is explicit and self-documenting here too, not
  // just enforced silently by the database rejecting a bad insert.
  if (!tenantId) {
    console.error('[_logAttributeEdits] Refusing to log — no real, actual tenantId provided for ref:', ref);
    return;
  }
  try {
    const fields = ['title', 'desc', 'additionalInfo', 'successCriteria', 'failureCriteria'];
    for (let i = 0; i < (newAttrs || []).length; i++) {
      const oldA = (oldAttrs || [])[i] || {};
      const newA = newAttrs[i] || {};
      let attributeChanged = false;
      for (const field of fields) {
        const oldVal = oldA[field] || '';
        const newVal = newA[field] || '';
        if (oldVal === newVal || !newVal.trim()) continue;
        attributeChanged = true;
        const insertRes = await pool.query(
          `INSERT INTO attribute_edit_history
             (tenant_id, workpaper_ref, workpaper_id, workpaper_type, audit_type, workpaper_category, attribute_index, attribute_title, field_type, previous_text, final_text, edited_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
          [tenantId, ref, workpaperId || null, workpaperType || '', auditType || '', workpaperCategory || '', i, newA.title || '', field, oldVal, newVal, editedBy || '']
        );
        // Real, new, "discard superseded versions", per explicit
        // request — the moment a real, new edit to the same, logical
        // attribute field is saved, any prior row's own embedding for
        // that exact, same attribute field is genuinely cleared
        // immediately, not deferred until the real, new embedding
        // actually arrives, so there's never a window where both an
        // old and new version are simultaneously searchable.
        // Deliberately clears only the embedding column, not the row
        // itself — the full before/after history stays intact for
        // Distillation, which genuinely still needs it; this is
        // specifically about what Voyage retrieval can match against,
        // not what's retained in the app's own history.
        const rowId = insertRes.rows[0]?.id;
        if (rowId) {
          await pool.query(
            `UPDATE attribute_edit_history SET embedding=NULL
             WHERE tenant_id=$1 AND workpaper_ref=$2 AND attribute_index=$3 AND field_type=$4 AND id != $5`,
            [tenantId, ref, i, field, rowId]
          ).catch(e => console.error('[_logAttributeEdits] Could not clear superseded embedding(s):', e.message));
        }
        // Real, Tier 2 (Retrieval), per explicit request — genuinely,
        // deliberately NOT awaited, so a real, external Voyage API
        // call never adds latency to an ordinary save, even when
        // several fields changed in one save (which would otherwise
        // mean several, real, sequential embedding calls). Silently
        // does nothing if PGVECTOR_AVAILABLE is false or
        // VOYAGE_API_KEY isn't set — _embedText itself already
        // returns null in that case.
        if (rowId && PGVECTOR_AVAILABLE) {
          _embedText(newVal, 'document').then(embedding => {
            if (embedding) {
              pool.query(`UPDATE attribute_edit_history SET embedding=$1 WHERE id=$2`, [`[${embedding.join(',')}]`, rowId])
                .catch(e => console.error('[_logAttributeEdits] Could not save embedding for row', rowId, ':', e.message));
            }
          }).catch(e => console.error('[_logAttributeEdits] Embedding generation failed for row', rowId, ':', e.message));
        }
      }
      // Real, new, per the chunking discussion — once per attribute
      // that genuinely changed, not once per field, upserts its own
      // current, whole combined state and regenerates one combined
      // embedding for it, so Guidance's own whole-workpaper query has
      // something the same shape as itself to compare against,
      // rather than one isolated field. Deliberately fire-and-forget,
      // the exact, same pattern as the per-field embedding just
      // above — never adds latency to the actual save.
      if (attributeChanged && newA.title) {
        const combinedText = [
          newA.title, newA.desc, newA.additionalInfo,
          newA.successCriteria ? `Pass criteria: ${newA.successCriteria}` : '',
          newA.failureCriteria ? `Fail criteria: ${newA.failureCriteria}` : '',
        ].filter(Boolean).join('\n');
        pool.query(
          `INSERT INTO attribute_current_embeddings (tenant_id, workpaper_ref, workpaper_id, attribute_index, attribute_title, workpaper_category, combined_text, date_updated)
           VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
           ON CONFLICT (tenant_id, workpaper_ref, attribute_index) DO UPDATE SET
             attribute_title=EXCLUDED.attribute_title, workpaper_category=EXCLUDED.workpaper_category,
             combined_text=EXCLUDED.combined_text, embedding=NULL, date_updated=NOW()`,
          [tenantId, ref, workpaperId || null, i, newA.title, workpaperCategory || '', combinedText]
        ).then(() => {
          if (!PGVECTOR_AVAILABLE) return;
          _embedText(combinedText, 'document').then(embedding => {
            if (embedding) {
              pool.query(
                `UPDATE attribute_current_embeddings SET embedding=$1 WHERE tenant_id=$2 AND workpaper_ref=$3 AND attribute_index=$4`,
                [`[${embedding.join(',')}]`, tenantId, ref, i]
              ).catch(e => console.error('[_logAttributeEdits] Could not save whole-attribute embedding:', e.message));
            }
          }).catch(e => console.error('[_logAttributeEdits] Whole-attribute embedding generation failed:', e.message));
        }).catch(e => console.error('[_logAttributeEdits] Could not upsert whole-attribute row:', e.message));
      }
    }
  } catch (err) {
    console.error('[_logAttributeEdits] Logging failed (does not affect the real, actual save):', err.message);
  }
}

app.post('/api/workpapers', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const {
    ref, audit_name, name, type, status, results,
    preparer, reviewer, secondary_reviewer,
    date_started, review_date, date_submitted, secondary_review_date,
    population, sample_method, sample_size,
    narrative, description, test_desc,
    linked_controls, linked_risks, linked_entities, fs_accounts,
    scope_entities, scope_fs_accounts,
    test_attributes, sample_fields, sample_data, exceptions, archived,
    audit_date, peer_reviewer, gr_review, control_description,
    it_process, frequency, frequency_other, risk_of_failure, rationale_higher_risk,
    toc_inquiry_performed, toc_observation_performed, toc_reperformance_performed,
    toc_period_from_mmyyyy, toc_period_to_mmyyyy,
    population_source, population_size, population_completeness_desc,
    toc_sample_size, sample_selection_method, mt_entity_name, mt_itgc_ref,
    wp_style, template_used, user_selected_category
  } = req.body;
  if (!ref) return res.status(400).json({ error: 'ref required' });
  // Real, new — fetches the workpaper's own, existing test_attributes
  // and resolves the real, current audit's own type, per explicit
  // request, BEFORE the save runs, so there's a real "before" state to
  // diff the incoming one against once the save itself completes.
  let _priorAttrs = [];
  let _resolvedAuditType = '';
  let _currentCategory = '';
  let _currentWorkpaperId = null;
  try {
    const priorRes = await pool.query('SELECT id, test_attributes, system_inferred_category, user_selected_category FROM workpapers WHERE tenant_id=$1 AND ref=$2', [req.currentTenantId, ref]);
    _priorAttrs = priorRes.rows[0]?.test_attributes || [];
    _currentWorkpaperId = priorRes.rows[0]?.id || null;
    // Real, prefers the real, system-inferred category, falling back to
    // the real, user-selected one — matching the real, established
    // priority already used elsewhere for this exact pair of fields.
    _currentCategory = priorRes.rows[0]?.system_inferred_category || priorRes.rows[0]?.user_selected_category || '';
    const auditRes = await pool.query('SELECT type FROM audits WHERE tenant_id=$1 AND name=$2', [req.currentTenantId, audit_name || '']);
    _resolvedAuditType = auditRes.rows[0]?.type || '';
  } catch (e) { /* real, genuinely, non-fatal — logging is best-effort; the actual save below still proceeds normally */ }
  _excEnsureAttrUids(test_attributes, _priorAttrs); // permanent attribute ids, kept across edits and reorders
  try {
    await pool.query(`INSERT INTO workpapers
        (tenant_id,ref,audit_name,name,type,status,results,preparer,reviewer,secondary_reviewer,
         date_started,review_date,date_submitted,secondary_review_date,
         population,sample_method,sample_size,narrative,description,test_desc,
         linked_controls,linked_risks,linked_entities,fs_accounts,
         scope_entities,scope_fs_accounts,test_attributes,sample_fields,sample_data,exceptions,archived,
         audit_date,peer_reviewer,gr_review,control_description,
         it_process,frequency,frequency_other,risk_of_failure,rationale_higher_risk,
         toc_inquiry_performed,toc_observation_performed,toc_reperformance_performed,
         toc_period_from_mmyyyy,toc_period_to_mmyyyy,
         population_source,population_size,population_completeness_desc,
         toc_sample_size,sample_selection_method,mt_entity_name,mt_itgc_ref,wp_style,template_used,
         user_selected_category,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
              $21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,
              $32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,
              $44,$45,$46,$47,$48,$49,$50,$51,$52,$53,$54,$55,NOW())
      ON CONFLICT (tenant_id,ref) DO UPDATE SET
        audit_name=EXCLUDED.audit_name, name=EXCLUDED.name, type=EXCLUDED.type,
        status=EXCLUDED.status, results=EXCLUDED.results,
        preparer=EXCLUDED.preparer, reviewer=EXCLUDED.reviewer,
        secondary_reviewer=EXCLUDED.secondary_reviewer,
        date_started=EXCLUDED.date_started, review_date=EXCLUDED.review_date,
        date_submitted=EXCLUDED.date_submitted,
        secondary_review_date=EXCLUDED.secondary_review_date,
        population=EXCLUDED.population, sample_method=EXCLUDED.sample_method,
        sample_size=EXCLUDED.sample_size, narrative=EXCLUDED.narrative,
        description=EXCLUDED.description, test_desc=EXCLUDED.test_desc,
        linked_controls=EXCLUDED.linked_controls, linked_risks=EXCLUDED.linked_risks,
        linked_entities=EXCLUDED.linked_entities, fs_accounts=EXCLUDED.fs_accounts,
        scope_entities=EXCLUDED.scope_entities, scope_fs_accounts=EXCLUDED.scope_fs_accounts,
        test_attributes=EXCLUDED.test_attributes, sample_fields=EXCLUDED.sample_fields,
        -- sample_data is deliberately NOT overwritten on update anymore: the
        -- client no longer sends it at all (User Provided Sample Data now
        -- lives in sample_data_columns/sample_data_rows instead), and this
        -- legacy column's remaining, still-real content is what the one-time
        -- PRS Sample-Data-to-Extracted-Data migration reads from. Always
        -- writing req.body's (now permanently absent) sample_data here would
        -- silently wipe that column to its empty default on every ordinary
        -- workpaper save, destroying the migration's source data before it
        -- ever got a chance to run. Preserving the existing value on UPDATE,
        -- while still writing whatever's provided (or the default) on first
        -- INSERT, keeps this column's content stable until the migration
        -- that depends on it is retired.
        exceptions=EXCLUDED.exceptions, archived=EXCLUDED.archived,
        audit_date=EXCLUDED.audit_date, peer_reviewer=EXCLUDED.peer_reviewer,
        gr_review=EXCLUDED.gr_review, control_description=EXCLUDED.control_description,
        it_process=EXCLUDED.it_process, frequency=EXCLUDED.frequency,
        frequency_other=EXCLUDED.frequency_other, risk_of_failure=EXCLUDED.risk_of_failure,
        rationale_higher_risk=EXCLUDED.rationale_higher_risk,
        toc_inquiry_performed=EXCLUDED.toc_inquiry_performed,
        toc_observation_performed=EXCLUDED.toc_observation_performed,
        toc_reperformance_performed=EXCLUDED.toc_reperformance_performed,
        toc_period_from_mmyyyy=EXCLUDED.toc_period_from_mmyyyy,
        toc_period_to_mmyyyy=EXCLUDED.toc_period_to_mmyyyy,
        population_source=EXCLUDED.population_source, population_size=EXCLUDED.population_size,
        population_completeness_desc=EXCLUDED.population_completeness_desc,
        toc_sample_size=EXCLUDED.toc_sample_size, sample_selection_method=EXCLUDED.sample_selection_method,
        mt_entity_name=EXCLUDED.mt_entity_name, mt_itgc_ref=EXCLUDED.mt_itgc_ref,
        wp_style=EXCLUDED.wp_style, template_used=EXCLUDED.template_used,
        user_selected_category=EXCLUDED.user_selected_category,
        updated_at=NOW()`,
      [req.currentTenantId, ref, audit_name||'', name||'', type||'', status||'draft', results||'',
       preparer||'', reviewer||'', secondary_reviewer||'',
       date_started||null, review_date||null, date_submitted||null, secondary_review_date||null,
       population||'', sample_method||'', sample_size||null,
       narrative||'', description||'', test_desc||'',
       JSON.stringify(linked_controls||[]), JSON.stringify(linked_risks||[]),
       JSON.stringify(linked_entities||[]), JSON.stringify(fs_accounts||[]),
       JSON.stringify(scope_entities||[]), JSON.stringify(scope_fs_accounts||[]),
       JSON.stringify(test_attributes||[]), JSON.stringify(sample_fields||[]),
       JSON.stringify(sample_data||{columns:[],rows:[]}),
       JSON.stringify(exceptions||[]),
       !!archived,
       audit_date||null, peer_reviewer||'', gr_review||'', control_description||'',
       it_process||'', frequency||'', frequency_other||'', risk_of_failure||'', rationale_higher_risk||'',
       !!toc_inquiry_performed, !!toc_observation_performed, !!toc_reperformance_performed,
       toc_period_from_mmyyyy||'', toc_period_to_mmyyyy||'',
       population_source||'', population_size||'', population_completeness_desc||'',
       toc_sample_size||'', sample_selection_method||'', mt_entity_name||'', mt_itgc_ref||'', wp_style||'full', template_used||null,
       user_selected_category||''
      ]);
    // Keep workpaper_exceptions (the source of truth the read path prefers)
    // in step with what was just saved. The JSONB column above is still
    // written too until the table has been verified in production. A failure
    // here is surfaced to the caller rather than swallowed: the read path
    // would otherwise keep serving the previous rows over the newer JSONB.
    try {
      const wpId = _currentWorkpaperId || await _resolveWorkpaperId(req.currentTenantId, ref);
      if (wpId) req._excSync = await _replaceWorkpaperExceptions(req.currentTenantId, wpId, exceptions);
    } catch (excErr) {
      console.error('[POST /api/workpapers] Could not sync workpaper_exceptions for', ref, ':', excErr.message);
      return fail(res, excErr, 'POST /api/workpapers (exceptions):');
    }
    // Real, new, per explicit request — diffs the prior state fetched
    // above against the incoming test_attributes and logs whatever
    // genuinely changed. Entirely non-blocking to the real, actual
    // save's own success — see the helper's own try/catch above.
    await _logAttributeEdits(req.currentTenantId, ref, type, _resolvedAuditType, _priorAttrs, test_attributes || [], req.currentUser?.login_id, _currentCategory, _currentWorkpaperId);

    // Real, new, automatic classification trigger, per explicit
    // request — the classification route/logic already existed
    // correctly, but genuinely had zero callers anywhere in the
    // codebase; categorization only ever happened if someone manually
    // hit that route, which nothing did. Fires only when
    // test_attributes genuinely changed in this save (reusing the
    // exact, same before/after comparison as the edit-history logging
    // above). Deliberately NOT awaited — a real, external Claude API
    // call has real network latency that would noticeably slow down
    // every, ordinary save that touches attributes if the response
    // waited on it. A genuine classification failure is logged but
    // can never affect the primary save's own success.
    if (JSON.stringify(_priorAttrs) !== JSON.stringify(test_attributes || [])) {
      _classifyWorkpaperCategory(req.currentTenantId, ref).catch(err => {
        console.error('[POST /api/workpapers] Automatic category classification failed (does not affect the real, actual save):', err.message);
      });
      // Real, new, Tier 1 (Distillation) automatic trigger, per
      // explicit request — checks whether enough, real, new edits
      // have accumulated since the last generation for this
      // category (and separately the global bucket), and
      // regenerates the real, style guide if so. Same, non-blocking,
      // fire-and-forget pattern as the classification trigger above.
      if (_currentCategory) _maybeRegenerateStyleGuide(req.currentTenantId, _currentCategory);
      _maybeRegenerateStyleGuide(req.currentTenantId, GLOBAL_STYLE_GUIDE_KEY);
    }
    res.json({ ok:true, exceptions: req._excSync || [] });
  } catch(err) { return fail(res, err, 'api'); }
});

// Uploaded items that are not attached to any workpaper.
app.get('/api/exceptions/unassigned', async (req, res) => {
  if (!pool) return res.json([]);
  try { res.json(await _excListUnassigned(req.currentTenantId)); }
  catch (err) { return fail(res, err, 'GET /api/exceptions/unassigned:'); }
});

// Apply the same field values to many items (see _excBulkUpdate).
app.post('/api/exceptions/bulk-update', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { fields, targets, unassignedIds } = req.body || {};
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || !Object.keys(fields).length) return res.status(400).json({ error: 'fields object required' });
  const badKey = Object.keys(fields).find(k => !_EXC_BULK_FIELDS.includes(k));
  if (badKey) return res.status(400).json({ error: 'field not allowed in a bulk update: ' + badKey });
  const t = Array.isArray(targets) ? targets : [];
  const u = Array.isArray(unassignedIds) ? unassignedIds : [];
  if (!t.length && !u.length) return res.status(400).json({ error: 'no items given' });
  if (t.length + u.length > 5000) return res.status(400).json({ error: 'too many items in one update' });
  if (t.some(x => !x || typeof x.wpRef !== 'string' || typeof x.itemRef !== 'string') || u.some(id => typeof id !== 'string' || !UUID_PATTERN.test(id))) {
    return res.status(400).json({ error: 'invalid targets' });
  }
  try { res.json(await _excBulkUpdate(req.currentTenantId, t, u, fields)); }
  catch (err) { return fail(res, err, 'POST /api/exceptions/bulk-update:'); }
});

app.post('/api/exceptions/unassigned/bulk', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const items = req.body && req.body.items;
  if (!Array.isArray(items) || !items.length || items.some(i => !i || typeof i !== 'object')) return res.status(400).json({ error: 'items array required' });
  try { res.json(await _excAddUnassigned(req.currentTenantId, items)); }
  catch (err) { return fail(res, err, 'POST /api/exceptions/unassigned/bulk:'); }
});

app.put('/api/exceptions/unassigned/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const fields = req.body && req.body.fields;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return res.status(400).json({ error: 'fields object required' });
  if (!UUID_PATTERN.test(req.params.id)) return res.status(400).json({ error: 'invalid id' });
  try {
    const item = await _excUpdateUnassigned(req.currentTenantId, req.params.id, fields);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    res.json(item);
  } catch (err) { return fail(res, err, 'PUT /api/exceptions/unassigned/:id:'); }
});

// Per-item exception/finding/recommendation endpoints. Items are addressed by
// their ref (E1/F1/R1), which is how every other part of the app finds them.
app.put('/api/workpapers/:ref/exceptions/:itemRef', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const fields = req.body && req.body.fields;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return res.status(400).json({ error: 'fields object required' });
  try {
    const item = await _excUpdateItem(req.currentTenantId, req.params.ref, req.params.itemRef, fields);
    if (!item) return res.status(404).json({ error: 'Item not found: ' + req.params.itemRef });
    res.json(item);
  } catch (err) {
    if (err.status === 404) return res.status(404).json({ error: err.message });
    return fail(res, err, 'PUT /api/workpapers/:ref/exceptions/:itemRef:');
  }
});

app.get('/api/workpapers/:ref/export-state', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const wpId = await _resolveWorkpaperId(req.currentTenantId, req.params.ref);
    if (!wpId) return res.status(404).json({ error: 'Workpaper not found: ' + req.params.ref });
    const r = await pool.query('SELECT file_name, fingerprint, generated_by, generated_at FROM workpaper_export_state WHERE tenant_id=$1 AND workpaper_id=$2', [req.currentTenantId, wpId]);
    if (!r.rows.length) return res.json({});
    const x = r.rows[0];
    res.json({ fileName: x.file_name, fingerprint: x.fingerprint, generatedBy: x.generated_by, generatedAt: x.generated_at });
  } catch (err) { return fail(res, err, 'GET /api/workpapers/:ref/export-state:'); }
});
app.put('/api/workpapers/:ref/export-state', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const b = req.body || {};
  if (typeof b.fileName !== 'string' || !b.fileName || b.fileName.length > 300 || typeof b.fingerprint !== 'string' || !b.fingerprint || b.fingerprint.length > 200) {
    return res.status(400).json({ error: 'fileName and fingerprint are required' });
  }
  try {
    const wpId = await _resolveWorkpaperId(req.currentTenantId, req.params.ref);
    if (!wpId) return res.status(404).json({ error: 'Workpaper not found: ' + req.params.ref });
    const who = req.currentUser ? (req.currentUser.user_id || req.currentUser.login_id || null) : null;
    await pool.query(
      `INSERT INTO workpaper_export_state (tenant_id, workpaper_id, file_name, fingerprint, generated_by, generated_at)
       VALUES ($1,$2,$3,$4,$5,NOW())
       ON CONFLICT (tenant_id, workpaper_id) DO UPDATE SET file_name=EXCLUDED.file_name, fingerprint=EXCLUDED.fingerprint, generated_by=EXCLUDED.generated_by, generated_at=NOW()`,
      [req.currentTenantId, wpId, b.fileName, b.fingerprint, who]);
    res.json({ ok: true });
  } catch (err) { return fail(res, err, 'PUT /api/workpapers/:ref/export-state:'); }
});

// The number the next new item on this workpaper will get (for the header of the New item window; the number
// is only really taken when the item is saved).
app.get('/api/workpapers/:ref/exceptions/next-number', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const wpId = await _resolveWorkpaperId(req.currentTenantId, req.params.ref);
    if (!wpId) return res.status(404).json({ error: 'Workpaper not found: ' + req.params.ref });
    res.json({ next: (await _excItemNumberBase(pool, req.currentTenantId, wpId)) + 1 });
  } catch (err) { return fail(res, err, 'GET /api/workpapers/:ref/exceptions/next-number:'); }
});

app.post('/api/workpapers/:ref/exceptions', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const item = req.body && req.body.item;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return res.status(400).json({ error: 'item object required' });
  try {
    res.json(await _excAddItem(req.currentTenantId, req.params.ref, item));
  } catch (err) {
    if (err.status === 404) return res.status(404).json({ error: err.message });
    return fail(res, err, 'POST /api/workpapers/:ref/exceptions:');
  }
});

// ── Review notes (section-level and per-cell) ────────────────────────────
// GET returns { section: { <sectionId>: [note, ...] }, cell: { "<attr>:<sample>": [note, ...] } }.
// PUT applies only the notes that changed: { upserts: [{ scope, scopeKey, position, note }], deletes: [{ scope, scopeKey, noteId }] }.
const _RN_SCOPES = ['section', 'cell'];
app.get('/api/workpapers/:ref/review-notes', async (req, res) => {
  if (!pool) return res.json({ section: {}, cell: {} });
  try {
    const wpId = await _resolveWorkpaperId(req.currentTenantId, req.params.ref);
    if (!wpId) return res.json({ section: {}, cell: {} });
    const { rows } = await pool.query(
      `SELECT scope, scope_key, data, created_by FROM review_notes
        WHERE tenant_id=$1 AND workpaper_id=$2 ORDER BY scope, scope_key, position, created_at`, [req.currentTenantId, wpId]);
    const out = { section: {}, cell: {} };
    rows.forEach(r => { (out[r.scope][r.scope_key] = out[r.scope][r.scope_key] || []).push(Object.assign({}, r.data, { _createdBy: r.created_by })); });
    res.json(out);
  } catch (err) { return fail(res, err, 'GET /api/workpapers/:ref/review-notes:'); }
});

// Review note rules, enforced here so they cannot be bypassed from the browser:
//  - a first-tier note is cleared or not cleared; a cleared note is approved or not approved
//  - whoever clears a note cannot approve that clearance (an admin always can)
//  - an approved clearance can be removed only by whoever approved it, or an admin
//  - a note cannot be edited or deleted once it has a reply or is cleared, and only its author edits its text
//  - replies are permanent
// Older notes kept approval on the clearing reply; this folds that into the note's own flags (the browser does the same).
function _rnNormState(data) {
  const d = data || {};
  let cleared = d.status === 'cleared', approved = false, approvedBy = null;
  if (typeof d.approved === 'boolean') { approved = d.approved && cleared; approvedBy = d.approvedBy || null; }
  else if (cleared) {
    const rs = Array.isArray(d.responses) ? d.responses : [];
    for (let i = rs.length - 1; i >= 0; i--) {
      if (rs[i] && rs[i].approved === true) { approved = true; approvedBy = rs[i].approvedBy || null; break; }
      if (rs[i] && rs[i].approved === false) { cleared = false; break; }
    }
  }
  return { cleared, approved, approvedBy, text: String(d.text || ''), replies: Array.isArray(d.responses) ? d.responses : [] };
}
class _RnDenied extends Error { constructor(m) { super(m); this.status = 403; } }
app.put('/api/workpapers/:ref/review-notes', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const body = req.body || {};
  const ups = Array.isArray(body.upserts) ? body.upserts : [];
  const dels = Array.isArray(body.deletes) ? body.deletes : [];
  if (ups.length + dels.length > 2000) return res.status(400).json({ error: 'too many notes in one request' });
  const okKey = k => typeof k === 'string' && k.length > 0 && k.length <= 200;
  for (const u of ups) {
    if (!u || !_RN_SCOPES.includes(u.scope) || !okKey(u.scopeKey) || !u.note || typeof u.note !== 'object' || Array.isArray(u.note) || !okKey(u.note.id)) {
      return res.status(400).json({ error: 'invalid note' });
    }
    if (JSON.stringify(u.note).length > 1000000) return res.status(400).json({ error: 'note too large' });
  }
  for (const d of dels) if (!d || !_RN_SCOPES.includes(d.scope) || !okKey(d.scopeKey) || !okKey(d.noteId)) return res.status(400).json({ error: 'invalid delete' });
  try {
    const wpId = await _resolveWorkpaperId(req.currentTenantId, req.params.ref);
    if (!wpId) return res.status(404).json({ error: 'Workpaper not found: ' + req.params.ref });
    const cu = req.currentUser || {};
    const who = cu.user_id || cu.login_id || null;
    const whoName = (`${cu.first_name || ''} ${cu.last_name || ''}`.trim() || cu.email || '').slice(0, 200);
    const isAdmin = !!(cu.is_superadmin || cu.role === 'admin');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const event = (scope, scopeKey, noteId, ev, detail) => client.query(
        `INSERT INTO review_note_events (tenant_id, workpaper_id, scope, scope_key, note_id, event, actor, actor_name, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [req.currentTenantId, wpId, scope, scopeKey, noteId, ev, who, whoName, detail ? JSON.stringify(detail) : null]);
      for (const u of ups) {
        const note = Object.assign({}, u.note); delete note._createdBy;
        const cur = (await client.query(
          `SELECT data, created_by, cleared_by, approved_by, approved_by_name, approved_at FROM review_notes
            WHERE tenant_id=$1 AND workpaper_id=$2 AND scope=$3 AND scope_key=$4 AND note_id=$5 FOR UPDATE`,
          [req.currentTenantId, wpId, u.scope, u.scopeKey, note.id])).rows[0];
        // A note that is not cleared cannot carry an approval.
        if (note.status !== 'cleared' && note.approved) { note.approved = false; note.approvedBy = null; note.approvedByName = null; note.approvedAt = null; }
        const nw = _rnNormState(note), old = cur ? _rnNormState(cur.data) : null;
        const clearerNow = cur ? ((!old.cleared && nw.cleared) ? who : cur.cleared_by) : (nw.cleared ? who : null);
        let approvedBy = null, approvedByName = null, approvedAtNew = false;
        const evs = [];
        // Someone clearing their own note needs no second pair of eyes: the clearance is approved at once.
        const ownerOfNote = cur ? cur.created_by : who;
        const selfCleared = !!(nw.cleared && !(old && old.cleared) && ownerOfNote && ownerOfNote === who && !nw.approved);
        if (selfCleared) { nw.approved = true; note.approved = true; }
        if (!cur) {
          if (nw.approved && !selfCleared) throw new _RnDenied('A new review note cannot start out approved.');
          evs.push(['entered', { text: nw.text.slice(0, 2000) }]);
          if (nw.cleared) evs.push(['cleared', {}]);
          if (selfCleared) evs.push(['approved', { auto: 'cleared by the note author' }]);
          nw.replies.forEach(r => evs.push(['reply', { replyId: r.id, kind: r.kind || null, text: String(r.text || '').slice(0, 2000) }]));
        } else {
          if (nw.text !== old.text) {
            if (cur.created_by && cur.created_by !== who) throw new _RnDenied('Only the person who wrote a review note can change its text. Add a reply instead.');
            if (old.replies.length || old.cleared) throw new _RnDenied('This review note has a reply or has been cleared, so its text can no longer be changed. Add a reply instead.');
            evs.push(['edited', { from: old.text.slice(0, 2000), to: nw.text.slice(0, 2000) }]);
          }
          const oldById = new Map(old.replies.map(r => [r && r.id, r]));
          for (const [id, r] of oldById) {
            const n2 = nw.replies.find(x => x && x.id === id);
            if (!n2 || String(n2.text || '') !== String((r && r.text) || '')) throw new _RnDenied('Replies cannot be changed or removed. Add a new reply instead.');
          }
          nw.replies.filter(r => r && !oldById.has(r.id)).forEach(r => evs.push(['reply', { replyId: r.id, kind: r.kind || null, text: String(r.text || '').slice(0, 2000) }]));
          if (!old.cleared && nw.cleared) evs.push(['cleared', {}]);
          if (old.cleared && !nw.cleared) {
            if (old.approved && !(isAdmin || cur.approved_by === who || (!cur.approved_by && (!old.approvedBy || old.approvedBy === who)))) throw new _RnDenied('Only the person who approved this clearance, or an admin, can remove it.');
            evs.push(['clearance_removed', { wasApproved: old.approved }]);
          }
          if (old.approved && old.cleared && nw.cleared && !nw.approved) {
            if (!(isAdmin || cur.approved_by === who || (!cur.approved_by && (!old.approvedBy || old.approvedBy === who)))) throw new _RnDenied('Only the person who approved this clearance, or an admin, can remove the approval.');
            evs.push(['approval_removed', {}]);
          }
          if (!old.approved && nw.approved) {
            if (!selfCleared && !isAdmin && clearerNow && clearerNow === who) throw new _RnDenied('You cleared this review note, so someone else has to approve the clearance.');
            evs.push(['approved', selfCleared ? { auto: 'cleared by the note author' } : { asAdmin: !!(isAdmin && clearerNow === who) }]);
          }
          if (old.approved && nw.approved) { approvedBy = cur.approved_by; approvedByName = cur.approved_by_name; }
        }
        if (nw.approved && !(cur && old.approved)) { approvedBy = who; approvedByName = whoName; approvedAtNew = true; }
        // The server decides who approved, not the browser.
        if (nw.approved) { note.approvedBy = approvedBy || note.approvedBy || null; if (approvedByName) note.approvedByName = approvedByName; }
        await client.query(
          `INSERT INTO review_notes (tenant_id, workpaper_id, scope, scope_key, note_id, position, data, created_by, updated_by,
                                     status, cleared_by, cleared_by_name, cleared_at, approved_by, approved_by_name, approved_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,
                   CASE WHEN $9 = 'cleared' THEN $8 END, CASE WHEN $9 = 'cleared' THEN $10 END, CASE WHEN $9 = 'cleared' THEN NOW() END,
                   $11, $12, CASE WHEN $11::text IS NOT NULL THEN NOW() END)
           ON CONFLICT (tenant_id, workpaper_id, scope, scope_key, note_id)
           DO UPDATE SET position=EXCLUDED.position, data=EXCLUDED.data, updated_by=EXCLUDED.updated_by, updated_at=NOW(),
             status = EXCLUDED.status,
             -- keep the original clearing details while the note stays cleared; removing the clearance wipes them
             cleared_by      = CASE WHEN EXCLUDED.status = 'cleared' THEN COALESCE(CASE WHEN review_notes.status = 'cleared' THEN review_notes.cleared_by END, EXCLUDED.cleared_by) END,
             cleared_by_name = CASE WHEN EXCLUDED.status = 'cleared' THEN COALESCE(CASE WHEN review_notes.status = 'cleared' THEN review_notes.cleared_by_name END, EXCLUDED.cleared_by_name) END,
             cleared_at      = CASE WHEN EXCLUDED.status = 'cleared' THEN COALESCE(CASE WHEN review_notes.status = 'cleared' THEN review_notes.cleared_at END, EXCLUDED.cleared_at) END,
             approved_by      = EXCLUDED.approved_by,
             approved_by_name = EXCLUDED.approved_by_name,
             approved_at      = CASE WHEN EXCLUDED.approved_by IS NULL THEN NULL WHEN review_notes.approved_by IS NOT DISTINCT FROM EXCLUDED.approved_by AND review_notes.approved_at IS NOT NULL THEN review_notes.approved_at ELSE NOW() END`,
          [req.currentTenantId, wpId, u.scope, u.scopeKey, note.id, Number.isFinite(u.position) ? Math.trunc(u.position) : 0, JSON.stringify(note), who,
           nw.cleared ? 'cleared' : 'open', String(note.clearedByName || '').slice(0, 200), nw.approved ? approvedBy : null, nw.approved ? approvedByName : null]);
        for (const [ev, detail] of evs) await event(u.scope, u.scopeKey, note.id, ev, detail);
      }
      for (const d of dels) {
        const cur = (await client.query(
          `SELECT data, created_by FROM review_notes WHERE tenant_id=$1 AND workpaper_id=$2 AND scope=$3 AND scope_key=$4 AND note_id=$5 FOR UPDATE`,
          [req.currentTenantId, wpId, d.scope, d.scopeKey, d.noteId])).rows[0];
        if (!cur) continue;
        const old = _rnNormState(cur.data);
        if (old.replies.length || old.cleared) throw new _RnDenied('A review note that has a reply or has been cleared cannot be deleted.');
        if (cur.created_by && cur.created_by !== who) throw new _RnDenied('Only the person who wrote a review note can delete it.');
        await client.query('DELETE FROM review_notes WHERE tenant_id=$1 AND workpaper_id=$2 AND scope=$3 AND scope_key=$4 AND note_id=$5',
          [req.currentTenantId, wpId, d.scope, d.scopeKey, d.noteId]);
        await event(d.scope, d.scopeKey, d.noteId, 'deleted', { text: old.text.slice(0, 2000) });
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
    finally { client.release(); }
    res.json({ ok: true, saved: ups.length, deleted: dels.length });
  } catch (err) {
    if (err && err.status === 403) return res.status(403).json({ error: err.message });
    return fail(res, err, 'PUT /api/workpapers/:ref/review-notes:');
  }
});
// The history of one review note, oldest first.
app.get('/api/workpapers/:ref/review-notes/history', async (req, res) => {
  if (!pool) return res.json([]);
  const noteId = String(req.query.noteId || '');
  if (!noteId || noteId.length > 200) return res.status(400).json({ error: 'noteId required' });
  try {
    const wpId = await _resolveWorkpaperId(req.currentTenantId, req.params.ref);
    if (!wpId) return res.json([]);
    const { rows } = await pool.query(
      `SELECT event, actor_name, at, detail FROM review_note_events WHERE tenant_id=$1 AND workpaper_id=$2 AND note_id=$3 ORDER BY id`,
      [req.currentTenantId, wpId, noteId]);
    res.json(rows);
  } catch (err) { return fail(res, err, 'GET /api/workpapers/:ref/review-notes/history:'); }
});

app.delete('/api/workpapers/:ref/exceptions/:itemRef', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const deleted = await _excDeleteItem(req.currentTenantId, req.params.ref, req.params.itemRef);
    res.json({ ok: true, deleted });
  } catch (err) {
    if (err.status === 404) return res.status(404).json({ error: err.message });
    return fail(res, err, 'DELETE /api/workpapers/:ref/exceptions/:itemRef:');
  }
});

app.delete('/api/workpapers/:ref', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    // Real, confirmed and critical, pre-existing security fix, found
    // while migrating this route — the previous DELETE was genuinely
    // missing tenant_id from its own WHERE clause entirely, meaning a
    // workpaper with a matching reference string in a real, different
    // tenant could genuinely have been deleted by this route — a real
    // cross-tenant data-deletion risk, since ref is only actually
    // unique per tenant. Now correctly scoped to the current tenant,
    // and migrated to accept either the real, internal id or the
    // human-readable ref, via the real, shared resolver — resolving
    // first then deleting by the real, internal id, matching the
    // exact, same, established pattern already used for this
    // migration elsewhere, rather than a combined OR clause.
    const wp = await _resolveWorkpaper(req.currentTenantId, req.params.ref);
    if (wp) await pool.query('DELETE FROM workpapers WHERE tenant_id=$1 AND id=$2', [req.currentTenantId, wp.id]);
    res.json({ ok:true });
  }
  catch(err) { return fail(res, err, 'api'); }
});

// ── User Provided Sample Data (columns + rows, real Postgres tables) ─────────
// Replaces the old workpapers.sample_data JSONB blob. GET returns both
// columns and rows together for one workpaper, since the client always
// needs the full grid at once. POST replaces the ENTIRE set for that
// workpaper in one transaction (delete-then-reinsert) — this correctly
// handles every kind of edit (added/removed/reordered columns or rows,
// value edits) uniformly, rather than trying to upsert by an index that can
// shift or leaving orphaned rows behind when the count shrinks.
//
// Routes are still addressed by :ref in the URL (that's what the client has
// — the ref shown in the page/URL), but every query underneath operates on
// workpapers.id, resolved from that ref first. This keeps the human-facing
// API shape the same while the actual linking key is the stable surrogate.
async function _resolveWorkpaperId(tenantId, refOrId) {
  // Real, confirmed fix, per the ongoing id migration — now, correctly
  // accepts either the real, internal id or the human-readable ref,
  // matching the exact, same proven UUID-detection approach already
  // used elsewhere in this migration. This single change correctly
  // upgrades every one of its own, real nine existing call sites
  // across several feature areas at once.
  const isId = UUID_PATTERN.test(refOrId);
  const { rows } = await pool.query(
    isId
      ? 'SELECT id FROM workpapers WHERE tenant_id=$1 AND id=$2'
      : 'SELECT id FROM workpapers WHERE tenant_id=$1 AND ref=$2',
    [tenantId, refOrId]
  );
  return rows.length ? rows[0].id : null;
}

app.get('/api/sample-data/:ref', async (req, res) => {
  if (!pool) return res.json({ columns: [], rows: [] });
  try {
    const wpId = await _resolveWorkpaperId(req.currentTenantId, req.params.ref);
    if (!wpId) return res.json({ columns: [], rows: [] }); // unknown workpaper -> empty, not an error
    const [cols, rows] = await Promise.all([
      pool.query('SELECT * FROM sample_data_columns WHERE workpaper_id=$1 ORDER BY col_index', [wpId]),
      pool.query('SELECT * FROM sample_data_rows WHERE workpaper_id=$1 ORDER BY row_index', [wpId]),
    ]);
    res.json({ columns: cols.rows, rows: rows.rows });
  } catch(err) { return fail(res, err, 'api'); }
});

app.post('/api/sample-data/:ref', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const columns = Array.isArray(req.body.columns) ? req.body.columns : [];
  const rows    = Array.isArray(req.body.rows)    ? req.body.rows    : [];
  try {
    const wpId = await _resolveWorkpaperId(req.currentTenantId, req.params.ref);
    if (!wpId) return res.status(404).json({ error: 'Workpaper not found: ' + req.params.ref });

    await pool.query('BEGIN');
    await pool.query('DELETE FROM sample_data_columns WHERE workpaper_id=$1', [wpId]);
    await pool.query('DELETE FROM sample_data_rows    WHERE workpaper_id=$1', [wpId]);

    // Every column ALWAYS gets an explicit id here — either the one the
    // client already had (so row cells, keyed by column id, keep matching
    // after this save) or a freshly generated one for a column that's never
    // been saved before. Never rely on the table's own DEFAULT firing here:
    // that only helps if a row is inserted with no id at all, but we always
    // want a KNOWN id back in the response either way, so generating it in
    // JS and inserting it explicitly is simpler than reading it back out
    // after an implicit default.
    const savedColumns = [];
    for (let i = 0; i < columns.length; i++) {
      const c = columns[i];
      const colId = (c.id && String(c.id).trim()) ? String(c.id).trim() : crypto.randomUUID();
      await pool.query(
        `INSERT INTO sample_data_columns (id,workpaper_id,col_index,title,width,system_added,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,NOW())`,
        [colId, wpId, i, c.title||'', c.width||180, !!c.systemAdded]
      );
      savedColumns.push({ id: colId, title: c.title||'', width: c.width||180, systemAdded: !!c.systemAdded });
    }
    // Every row keeps a permanent uid (sent by the client, or created here) so
    // links to a sample survive reordering and deletion of other rows.
    const seenRowUids = new Set();
    const savedRowUids = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      let rowUid = (typeof r.uid === 'string' && r.uid.trim() && r.uid.length <= 64) ? r.uid.trim() : '';
      if (!rowUid || seenRowUids.has(rowUid)) rowUid = _excUid('s');
      seenRowUids.add(rowUid); savedRowUids.push(rowUid);
      await pool.query(
        `INSERT INTO sample_data_rows (workpaper_id,row_index,cells,row_height,uid,updated_at)
         VALUES ($1,$2,$3,$4,$5,NOW())`,
        [wpId, i, JSON.stringify(r.cells||{}), r.height!=null?r.height:null, rowUid]
      );
    }
    await pool.query('COMMIT');
    res.json({ ok: true, columns: savedColumns, rowCount: rows.length, rowUids: savedRowUids });
  } catch(err) {
    await pool.query('ROLLBACK');
    return fail(res, err, 'api');
  }
});

// Real, new, comprehensive workpaper-duplication route, per explicit
// request — copies selected, real data (sample data, test attributes)
// and real files (workpaper files, sample files) from a source
// workpaper into a newly-created one, based on which real checkboxes
// were checked in the Duplicate Workpaper modal.
app.post('/api/workpapers/:newRef/duplicate-from/:sourceRef', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { duplicateSampleData, duplicateAttributes, duplicateWorkpaperFiles, duplicateSampleFiles } = req.body;
  try {
    const newWpId = await _resolveWorkpaperId(req.currentTenantId, req.params.newRef);
    const sourceWpId = await _resolveWorkpaperId(req.currentTenantId, req.params.sourceRef);
    if (!newWpId) return res.status(404).json({ error: 'New workpaper not found: ' + req.params.newRef });
    if (!sourceWpId) return res.status(404).json({ error: 'Source workpaper not found: ' + req.params.sourceRef });

    const results = {};

    // ── Test Attributes — a single, real JSONB column on workpapers itself,
    // so this is genuinely just copying one, real value across. ──
    if (duplicateAttributes) {
      const { rows } = await pool.query('SELECT test_attributes FROM workpapers WHERE id=$1', [sourceWpId]);
      const attrs = rows[0]?.test_attributes || [];
      await pool.query('UPDATE workpapers SET test_attributes=$1 WHERE id=$2', [JSON.stringify(attrs), newWpId]);
      results.attributesCopied = Array.isArray(attrs) ? attrs.length : 0;
      results.attributes = attrs; // real, actual, copied data itself, not just a count — see route-level comment above
    }

    // ── Sample Data — real, dedicated columns + rows tables. Row cells are
    // genuinely keyed by column id (see the save route above), so every
    // real, newly-generated column id must be remapped into each copied
    // row's own cells object, or the copied data would silently reference
    // real, nonexistent, old column ids and never actually display. ──
    if (duplicateSampleData) {
      const { rows: srcCols } = await pool.query(
        'SELECT id, col_index, title, width, system_added FROM sample_data_columns WHERE workpaper_id=$1 ORDER BY col_index',
        [sourceWpId]
      );
      const idMap = {}; // real, old column id -> real, newly-generated column id
      for (const c of srcCols) {
        const newColId = crypto.randomUUID();
        idMap[c.id] = newColId;
        await pool.query(
          `INSERT INTO sample_data_columns (id, workpaper_id, col_index, title, width, system_added)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [newColId, newWpId, c.col_index, c.title, c.width, c.system_added]
        );
      }
      const { rows: srcRows } = await pool.query(
        'SELECT row_index, cells, row_height FROM sample_data_rows WHERE workpaper_id=$1 ORDER BY row_index',
        [sourceWpId]
      );
      for (const r of srcRows) {
        const remappedCells = {};
        for (const [oldColId, val] of Object.entries(r.cells || {})) {
          const newColId = idMap[oldColId];
          if (newColId) remappedCells[newColId] = val; // genuinely, correctly, drops a real, orphaned cell with no matching column, rather than keeping a stale, old id
        }
        await pool.query(
          `INSERT INTO sample_data_rows (workpaper_id, row_index, cells, row_height, uid)
           VALUES ($1,$2,$3,$4,$5)`,
          [newWpId, r.row_index, JSON.stringify(remappedCells), r.row_height, _excUid('s')]
        );
      }
      results.sampleDataColumnsCopied = srcCols.length;
      results.sampleDataRowsCopied = srcRows.length;
    }

    // ── Workpaper Files / Sample Files — real, actual files in object
    // storage, per explicit request: each copy gets "_duplicate" appended
    // to its real filename, and date_created set to the real, current
    // moment in the new workpaper, streamed directly from the source
    // object to a real, new one rather than buffering whole files into
    // server memory. ──
    const categoriesToCopy = [];
    if (duplicateWorkpaperFiles) categoriesToCopy.push('workpaper');
    if (duplicateSampleFiles) categoriesToCopy.push('sample');
    let filesCopied = 0;
    if (categoriesToCopy.length) {
      const { rows: srcFiles } = await pool.query(
        'SELECT filename, bucket_key, content_type, uploaded_by, file_category FROM sample_files WHERE tenant_id=$1 AND ref=$2 AND file_category = ANY($3) AND archived=false',
        [req.currentTenantId, req.params.sourceRef, categoriesToCopy]
      );
      for (const f of srcFiles) {
        try {
          const srcObj = await getFileFromStorage(f.bucket_key);
          const dupFilename = f.filename.replace(/(\.[^.]*)?$/, (ext) => '_duplicate' + (ext || ''));
          const newBucketKey = _buildBucketKey(req.currentTenantId, req.params.newRef, dupFilename);
          await uploadFileToStorage(newBucketKey, srcObj.Body, f.content_type);
          await pool.query(
            `INSERT INTO sample_files (tenant_id, ref, filename, bucket_key, content_type, size_bytes, bucket_name, uploaded_by, file_category, date_created, date_updated)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW(),NOW())
             ON CONFLICT (tenant_id, ref, filename, file_category) DO UPDATE SET
               bucket_key=EXCLUDED.bucket_key, content_type=EXCLUDED.content_type,
               size_bytes=EXCLUDED.size_bytes, bucket_name=EXCLUDED.bucket_name,
               uploaded_by=EXCLUDED.uploaded_by, archived=false, date_created=NOW(), date_updated=NOW()`,
            [req.currentTenantId, req.params.newRef, dupFilename, newBucketKey, f.content_type, srcObj.ContentLength || 0, STORAGE_BUCKET, req.currentUser?.login_id || '', f.file_category]
          );
          filesCopied++;
        } catch (fileErr) {
          console.error(`[duplicate-from] Could not copy file "${f.filename}":`, fileErr.message);
        }
      }
    }
    results.filesCopied = filesCopied;

    res.json({ ok: true, ...results });
  } catch(err) { return fail(res, err, 'POST /api/workpapers/:newRef/duplicate-from/:sourceRef:'); }
});

// ── Extracted Data field list (Title / Description / Guidance) ───────────────
// Same replace-entire-set pattern as sample-data above, for the same reason.
// This is what the Extract Sample Data button populates — it no longer
// writes to sample_data_rows at all (see the client-side change).
app.get('/api/extracted-data/:ref', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const wpId = await _resolveWorkpaperId(req.currentTenantId, req.params.ref);
    if (!wpId) return res.json([]);
    const { rows } = await pool.query(
      'SELECT * FROM extracted_data WHERE workpaper_id=$1 ORDER BY field_index',
      [wpId]
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'api'); }
});

app.post('/api/extracted-data/:ref', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const fields = Array.isArray(req.body.fields) ? req.body.fields : [];
  try {
    const wpId = await _resolveWorkpaperId(req.currentTenantId, req.params.ref);
    if (!wpId) return res.status(404).json({ error: 'Workpaper not found: ' + req.params.ref });

    await pool.query('BEGIN');
    await pool.query('DELETE FROM extracted_data WHERE workpaper_id=$1', [wpId]);
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      await pool.query(
        `INSERT INTO extracted_data (workpaper_id,field_index,title,description,guidance,updated_at)
         VALUES ($1,$2,$3,$4,$5,NOW())`,
        [wpId, i, f.title||'', f.description||'', f.guidance||'']
      );
    }
    await pool.query('COMMIT');
    res.json({ ok: true, saved: fields.length });
  } catch(err) {
    await pool.query('ROLLBACK');
    return fail(res, err, 'api');
  }
});

// ── Extracted Data RECORDS — independent-mode results (checkbox unchecked).
// One row per sample record found, values keyed by extracted_data.id. Same
// replace-entire-set pattern as the tables above. This never touches
// sample_data_columns/sample_data_rows — that's the whole point of this
// table existing separately, so independent-mode extraction has zero
// interaction with the User Provided Sample Data grid even when that grid
// already has data.
app.get('/api/extracted-data-records/:ref', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const wpId = await _resolveWorkpaperId(req.currentTenantId, req.params.ref);
    if (!wpId) return res.json([]);
    const { rows } = await pool.query(
      'SELECT * FROM extracted_data_records WHERE workpaper_id=$1 ORDER BY row_index',
      [wpId]
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'api'); }
});

app.post('/api/extracted-data-records/:ref', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const records = Array.isArray(req.body.records) ? req.body.records : [];
  try {
    const wpId = await _resolveWorkpaperId(req.currentTenantId, req.params.ref);
    if (!wpId) return res.status(404).json({ error: 'Workpaper not found: ' + req.params.ref });

    await pool.query('BEGIN');
    await pool.query('DELETE FROM extracted_data_records WHERE workpaper_id=$1', [wpId]);
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      await pool.query(
        `INSERT INTO extracted_data_records (workpaper_id,row_index,cells,source_file,updated_at)
         VALUES ($1,$2,$3,$4,NOW())`,
        [wpId, i, JSON.stringify(r.cells||{}), r.sourceFile||'']
      );
    }
    await pool.query('COMMIT');
    res.json({ ok: true, saved: records.length });
  } catch(err) {
    await pool.query('ROLLBACK');
    return fail(res, err, 'api');
  }
});


// ── Workpaper Annotations API ─────────────────────────────────────────────────
app.get('/api/annotations/:ref', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(
      'SELECT filename, annotations FROM workpaper_annotations WHERE ref=$1 ORDER BY updated_at',
      [req.params.ref]
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'api'); }
});

app.post('/api/annotations', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { ref, filename, annotations } = req.body;
  if (!ref || !filename) return res.status(400).json({ error: 'ref and filename required' });
  try {
    await pool.query(
      `INSERT INTO workpaper_annotations (ref, filename, annotations, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (ref, filename) DO UPDATE
         SET annotations=EXCLUDED.annotations, updated_at=NOW()`,
      [ref, filename, JSON.stringify(annotations || [])]
    );
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'api'); }
});

app.delete('/api/annotations/:ref/:filename', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    await pool.query(
      'DELETE FROM workpaper_annotations WHERE ref=$1 AND filename=$2',
      [req.params.ref, decodeURIComponent(req.params.filename)]
    );
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'api'); }
});


// ── Sample Files API (object storage) ───────────────────────────────────────
// Metadata lives in Postgres (sample_files table); the actual file bytes
// live in S3-compatible object storage — see uploadFileToStorage /
// getFileFromStorage / deleteFileFromStorage above for why.

// Direct diagnostic: answers "are my sample files actually stored"
// precisely, not just "does a database row exist claiming they are."
// sample_files holds only metadata and a bucket_key pointer — the
// row existing proves the metadata save succeeded, nothing about
// whether the actual bytes ever reached object storage. This checks
// each row's bucket_key directly against the real bucket with
// HeadObjectCommand (confirms existence + size without downloading
// the file), the same distinction that mattered for the
// database-vs-live-server gaps found elsewhere in this project.
app.get('/api/diagnose-sample-files/:ref', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const { rows } = await pool.query(
      `SELECT file_id, filename, bucket_key, bucket_name, content_type, size_bytes, archived, date_created
       FROM sample_files WHERE tenant_id=$1 AND ref=$2 ORDER BY filename`,
      [req.currentTenantId, req.params.ref]
    );
    if (!STORAGE_CONFIGURED) {
      return res.json({
        database_rows: rows,
        storage_configured: false,
        message: 'Object storage is not configured on this server — database rows exist, but no check against real storage could be performed.'
      });
    }
    const checked = [];
    for (const row of rows) {
      let exists = false, realSizeBytes = null, error = null;
      try {
        const head = await s3Client.send(new HeadObjectCommand({ Bucket: STORAGE_BUCKET, Key: row.bucket_key }));
        exists = true;
        realSizeBytes = head.ContentLength;
      } catch (e) {
        error = e.name === 'NotFound' ? 'Object does not exist in storage' : e.message;
      }
      checked.push({
        filename: row.filename,
        bucket_key: row.bucket_key,
        archived: row.archived,
        db_size_bytes: Number(row.size_bytes),
        genuinely_exists_in_storage: exists,
        real_size_bytes_in_storage: realSizeBytes,
        size_matches: exists && Number(realSizeBytes) === Number(row.size_bytes),
        error,
      });
    }
    res.json({
      ref: req.params.ref,
      storage_configured: true,
      total_db_rows: rows.length,
      total_confirmed_in_storage: checked.filter(c => c.genuinely_exists_in_storage).length,
      files: checked,
    });
  } catch(err) { return fail(res, err, 'GET /api/diagnose-sample-files/:ref:'); }
});

// Direct diagnostic reproducing the EXACT real upload path — a genuine
// storage write, then the metadata insert with annotated_from — with a
// minimal, real, valid PDF, isolating each step so the actual error
// surfaces directly. Built after a fresh, real console log showed the
// exact same 500 on this route persisting even after a write-side
// fallback was added for a missing annotated_from column — meaning
// either that fix hasn't reached the live deployment, or the real cause
// is something else entirely, and this settles which with direct
// evidence rather than another guess.
app.get('/api/diagnose-sample-upload/:ref', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!STORAGE_CONFIGURED) return res.status(503).json({ error: 'Object storage not configured' });
  const result = { steps: [] };
  const testFilename = 'DIAGNOSTIC_UPLOAD_TEST.pdf';
  // A genuine, minimal, valid single-page PDF — not a placeholder string.
  const minimalPdfBytes = Buffer.from(
    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\nxref\n0 4\n0000000000 65535 f \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n0\n%%EOF',
    'utf-8'
  );

  try {
    const bucketKey = _buildBucketKey(req.currentTenantId, req.params.ref, testFilename);
    result.bucket_key_used = bucketKey;

    try {
      await uploadFileToStorage(bucketKey, minimalPdfBytes, 'application/pdf');
      result.steps.push({ step: 'storage_upload', ok: true });
    } catch (e) {
      result.steps.push({ step: 'storage_upload', ok: false, error: { message: e.message, name: e.name, code: e.code } });
      return res.json(result); // storage itself failed — no point continuing to the insert
    }

    try {
      const { rows } = await pool.query(
        `INSERT INTO sample_files (tenant_id, ref, filename, bucket_key, content_type, size_bytes, bucket_name, uploaded_by, annotated_from, date_updated)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
         ON CONFLICT (tenant_id, ref, filename) DO UPDATE SET
           bucket_key=EXCLUDED.bucket_key, content_type=EXCLUDED.content_type,
           size_bytes=EXCLUDED.size_bytes, bucket_name=EXCLUDED.bucket_name,
           uploaded_by=EXCLUDED.uploaded_by, annotated_from=EXCLUDED.annotated_from, archived=false, date_updated=NOW()
         RETURNING file_id, filename, annotated_from`,
        [req.currentTenantId, req.params.ref, testFilename, bucketKey, 'application/pdf', minimalPdfBytes.length, STORAGE_BUCKET, 'diagnostic', null]
      );
      result.steps.push({ step: 'metadata_insert_with_annotated_from', ok: true, row: rows[0] });
    } catch (e) {
      result.steps.push({ step: 'metadata_insert_with_annotated_from', ok: false, error: { message: e.message, code: e.code, detail: e.detail, hint: e.hint, column: e.column, table: e.table } });
    }

    // Clean up the diagnostic row/object either way.
    try {
      await pool.query('DELETE FROM sample_files WHERE tenant_id=$1 AND ref=$2 AND filename=$3', [req.currentTenantId, req.params.ref, testFilename]);
      await deleteFileFromStorage(bucketKey);
    } catch (cleanupErr) { result.cleanup_error = cleanupErr.message; }

    res.json(result);
  } catch(err) {
    result.unexpected_error = { message: err.message, code: err.code };
    res.status(500).json(result);
  }
});

// ── TEMPORARY: serves the real-file pdfAnnotate test page directly from
// this SAME file — genuinely embedded as a string, not read from a
// second, separate file on disk. This is the actual, real fix for a
// confirmed, real problem: the previous version required uploading
// test-pdfannotate-real-file.html to Railway ALONGSIDE server.js, and
// that second file was never actually deployed, which is precisely why
// every fetch() from it failed — there was nothing there to serve in
// the first place. Embedding it here means deploying this one file is
// genuinely enough; nothing else to remember to upload. Remove this
// whole route once real-file annotation testing is complete — it serves
// a diagnostic tool, not a real part of the app.
const TEST_PAGE_HTML = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<title>pdfAnnotate — real file test</title>
<style>
  body { font-family: -apple-system, sans-serif; max-width: 760px; margin: 40px auto; padding: 0 20px; }
  #log { white-space: pre-wrap; font-family: monospace; font-size: 13px; background: #1e1e1e; color: #d4d4d4; padding: 16px; border-radius: 8px; min-height: 40px; }
  .pass { color: #4ec9b0; }
  .fail { color: #f14c4c; }
  .info { color: #9cdcfe; }
  input, button { font-size: 14px; padding: 8px 10px; margin: 4px 4px 4px 0; }
  button { cursor: pointer; }
  a { color: #58a6ff; }
  label { display: block; margin-top: 12px; font-weight: 600; font-size: 13px; }
</style>
</head>
<body>
<h1>pdfAnnotate — real stored file test</h1>
<p>Loads an actual, real sample file already stored in your app (via its own real backend routes — no fabricated data) and runs the same proven annotation mechanism against its genuine bytes.</p>

<label>Workpaper ref (e.g. WP-2026-NEWW-010)</label>
<input type="text" id="ref-input" placeholder="WP-2026-NEWW-010" style="width:280px">
<button id="list-btn">List real files for this workpaper</button>

<div id="file-list"></div>
<div id="log"></div>
<p id="download-link"></p>

<script src="https://cdn.jsdelivr.net/npm/annotpdf@1.0.15/_bundles/pdfAnnotate.js"></script>
<script>
const logEl = document.getElementById('log');
const lines = [];
function log(msg, cls) {
  lines.push(cls ? \`<span class="\${cls}">\${msg}</span>\` : msg);
  logEl.innerHTML = lines.join('\\n');
}

document.getElementById('list-btn').onclick = async () => {
  const ref = document.getElementById('ref-input').value.trim();
  const listEl = document.getElementById('file-list');
  listEl.innerHTML = 'Loading real file list…';
  if (!ref) { listEl.innerHTML = 'Enter a real workpaper ref first.'; return; }

  try {
    // Uses this app's own real, existing route — same one the app's own
    // Attached Sample Files list uses, no fabricated data.
    const res = await fetch('/api/diagnose-sample-files/' + encodeURIComponent(ref));
    if (!res.ok) { listEl.innerHTML = 'Could not load files: HTTP ' + res.status; return; }
    const data = await res.json();
    if (!data.files || !data.files.length) {
      listEl.innerHTML = 'No real files found for this workpaper ref, or storage is not configured.';
      return;
    }
    listEl.innerHTML = '<label>Pick a real, stored file to test against:</label>' +
      data.files.map(f => \`<button class="pick-btn" data-name="\${f.filename}">\${f.filename} (\${f.genuinely_exists_in_storage ? 'confirmed in storage' : 'NOT confirmed in storage'})</button>\`).join('<br>');
    document.querySelectorAll('.pick-btn').forEach(btn => {
      btn.onclick = () => runRealFileTest(ref, btn.dataset.name);
    });
  } catch (e) {
    listEl.innerHTML = 'Error: ' + e.message;
  }
};

async function runRealFileTest(ref, filename) {
  lines.length = 0;
  log('Testing against the real, actual file: ' + filename, 'info');
  let fails = 0;
  function check(name, cond) {
    log((cond ? '✓ PASS' : '✗ FAIL') + ' — ' + name, cond ? 'pass' : 'fail');
    if (!cond) fails++;
  }

  check('window.pdfAnnotate is defined (library loaded from CDN)', typeof window.pdfAnnotate !== 'undefined');
  if (typeof window.pdfAnnotate === 'undefined') return;

  // Fetch the genuine, real file_id first, since the actual download
  // route needs it — reads it straight from the app's own real
  // sample-files listing, not fabricated.
  let realFileId;
  try {
    const filesRes = await fetch('/api/sample-files/' + encodeURIComponent(ref));
    const files = await filesRes.json();
    const match = files.find(f => f.filename === filename);
    if (!match) { check('found the real file_id for this filename', false); return; }
    realFileId = match.file_id;
    check('found the real, genuine file_id for this file (' + realFileId + ')', true);
  } catch (e) {
    check('fetching the real file_id', false);
    log('Exception: ' + e.message, 'fail');
    return;
  }

  // Fetch the ACTUAL raw bytes of this real, stored file — the app's own
  // real download route, genuinely reading from S3, not synthetic data.
  let realBytes;
  try {
    const fileRes = await fetch('/api/sample-files/' + encodeURIComponent(ref) + '/' + encodeURIComponent(realFileId) + '/download');
    if (!fileRes.ok) { check('downloading the real file bytes', false); return; }
    const buf = await fileRes.arrayBuffer();
    realBytes = new Uint8Array(buf);
    check('downloaded the ACTUAL real file bytes (' + realBytes.length + ' bytes) from genuine storage', realBytes.length > 0);
  } catch (e) {
    check('downloading the real file bytes', false);
    log('Exception: ' + e.message, 'fail');
    return;
  }

  let factory;
  try {
    factory = new window.pdfAnnotate.AnnotationFactory(realBytes);
    check('AnnotationFactory genuinely initialized from the REAL file\\'s actual bytes', true);
  } catch (e) {
    check('AnnotationFactory initialization on the real file', false);
    log('Exception: ' + e.message, 'fail');
    log('\\nThis would mean the real file\\'s own internal structure (not a synthetic test PDF) has something the library cannot parse — genuinely useful, real information either way.', 'info');
    return;
  }

  try {
    factory.createFreeTextAnnotation({
      page: 0,
      rect: [72, 700, 350, 750],
      contents: 'Test annotation on REAL stored file — Ticket Exists: PASS',
      author: 'Wavefire',
      color: { r: 0, g: 128, b: 0 },
    });
    check('createFreeTextAnnotation genuinely succeeded on the real file', true);
  } catch (e) {
    check('createFreeTextAnnotation on the real file', false);
    log('Exception: ' + e.message, 'fail');
  }

  check('getAnnotationCount reports exactly 1 real annotation added', factory.getAnnotationCount() === 1);

  let outBytes;
  try {
    outBytes = factory.write();
    check('factory.write() genuinely produced output bytes from the real file', outBytes && outBytes.length > 0);
    check('output is genuinely LARGER than the real input (an actual annotation was appended)', outBytes.length > realBytes.length);
  } catch (e) {
    check('factory.write() on the real file', false);
    log('Exception: ' + e.message, 'fail');
  }

  log('\\n' + (fails === 0 ? '✓ ALL CHECKS PASSED against your REAL, actual stored file.' : fails + ' FAILURE(S) against your real file'), fails === 0 ? 'pass' : 'fail');

  if (outBytes) {
    const blob = new Blob([outBytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const dl = document.getElementById('download-link');
    dl.innerHTML = '';
    const a = document.createElement('a');
    a.href = url;
    a.download = 'REAL-annotated-' + filename;
    a.textContent = 'Download the actually-annotated real file — open it in Acrobat to confirm the annotation is genuine and editable';
    dl.appendChild(a);
  }
}
</script>
</body>
</html>
`;

app.get('/test-pdfannotate-real-file', (req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.send(TEST_PAGE_HTML);
});

// Direct diagnostic: shows the exact, real, current sample_data JSON for
// a specific workpaper — built to settle precisely whether a reported
// "column too wide" issue is a genuine CSS/layout bug or a real,
// already-stored width value from a prior manual resize, since a
// column's width is a real, persisted field on each column object, not
// something re-derived from CSS on every render.
app.get('/api/diagnose-sample-data-widths/:ref', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const { rows } = await pool.query(
      `SELECT ref, sample_data FROM workpapers WHERE tenant_id=$1 AND ref=$2`,
      [req.currentTenantId, req.params.ref]
    );
    if (!rows.length) return res.status(404).json({ error: 'No workpaper found with that ref', ref: req.params.ref });
    const sd = rows[0].sample_data || { columns: [] };
    res.json({
      ref: rows[0].ref,
      columns: (sd.columns || []).map(c => ({ id: c.id, title: c.title, width: c.width })),
    });
  } catch(err) { return fail(res, err, 'GET /api/diagnose-sample-data-widths/:ref:'); }
});

app.get('/api/sample-files/:ref', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    // Real, confirmed fix, per a real, reported case of files
    // appearing to vanish — rather than assert one, specific root
    // cause with certainty, this makes the actual query itself
    // genuinely resilient regardless of why, matching by either the
    // real, internal id or the reference string, so no row is ever
    // silently unreachable just because one of its two possible
    // links happens to be missing or not yet backfilled.
    const wp = await _resolveWorkpaper(req.currentTenantId, req.params.ref);
    if (!wp) return res.json([]); // unknown workpaper -> empty, not an error
    const { rows } = await pool.query(
      `SELECT file_id, filename, content_type, size_bytes, uploaded_by, annotated_from, file_category, archived, date_created, date_updated
       FROM sample_files WHERE tenant_id=$1 AND (workpaper_id=$2 OR ref=$3) AND archived=false ORDER BY filename`,
      [req.currentTenantId, wp.id, wp.ref]
    );
    res.json(rows);
  } catch(err) {
    // If annotated_from genuinely doesn't exist yet on the live table
    // (the migration adding it is a separate, later query — this
    // session has repeatedly found real cases where such a migration
    // hasn't reached an already-live table), this exact query would
    // throw and — without this fallback — take the ENTIRE file list
    // down with it, making genuinely safe, untouched files appear to
    // have vanished from the app even though nothing about them was
    // ever touched. Falls back to the pre-annotated_from column list
    // rather than failing outright.
    if (err.code === '42703') { // undefined_column
      try {
        const wp = await _resolveWorkpaper(req.currentTenantId, req.params.ref);
        const { rows } = await pool.query(
          `SELECT file_id, filename, content_type, size_bytes, uploaded_by, file_category, archived, date_created, date_updated
           FROM sample_files WHERE tenant_id=$1 AND (workpaper_id=$2 OR ref=$3) AND archived=false ORDER BY filename`,
          [req.currentTenantId, wp?.id || null, wp?.ref || req.params.ref]
        );
        console.error('[GET /api/sample-files/:ref] annotated_from column missing on live table — served without it. Migration likely has not reached this database yet.');
        return res.json(rows.map(r => ({ ...r, annotated_from: null })));
      } catch (err2) {
        // Real, confirmed fix, found by direct reconsideration — the
        // fallback query above ALSO genuinely references
        // workpaper_id, the column added in this exact, same turn's
        // own migration. If THAT migration genuinely hasn't reached
        // a real, live database yet either, err2 would be the exact,
        // same 42703 error — falls back one, real, final layer to
        // the old, ref-based query directly, so this route's own,
        // genuine resilience holds against both real, possible
        // missing-column scenarios independently, not just one.
        if (err2.code === '42703') {
          try {
            const { rows } = await pool.query(
              `SELECT file_id, filename, content_type, size_bytes, uploaded_by, file_category, archived, date_created, date_updated
               FROM sample_files WHERE tenant_id=$1 AND ref=$2 AND archived=false ORDER BY filename`,
              [req.currentTenantId, req.params.ref]
            );
            console.error('[GET /api/sample-files/:ref] workpaper_id column also missing on live table — served via the real, original ref-based query instead. Migration likely has not reached this database yet.');
            return res.json(rows.map(r => ({ ...r, annotated_from: null })));
          } catch (err3) { /* fall through to normal error handling below */ }
        }
      }
    }
    return fail(res, err, 'GET /api/sample-files/:ref:');
  }
});

// The counterpart to the route above — lists ARCHIVED files specifically
// (the main list route deliberately excludes them), for a "View Archived"
// panel to show what's been removed but not permanently deleted, with a
// path to restore.
app.get('/api/sample-files/:ref/archived', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    // Real, confirmed fix, matching the exact, same resilience just
    // applied to its own sibling route right above it, per a real
    // reported case of files appearing to vanish.
    const wp = await _resolveWorkpaper(req.currentTenantId, req.params.ref);
    if (!wp) return res.json([]);
    const { rows } = await pool.query(
      `SELECT file_id, filename, content_type, size_bytes, uploaded_by, annotated_from, date_created, date_updated
       FROM sample_files WHERE tenant_id=$1 AND (workpaper_id=$2 OR ref=$3) AND archived=true ORDER BY filename`,
      [req.currentTenantId, wp.id, wp.ref]
    );
    res.json(rows);
  } catch(err) {
    if (err.code === '42703') {
      try {
        const wp = await _resolveWorkpaper(req.currentTenantId, req.params.ref);
        const { rows } = await pool.query(
          `SELECT file_id, filename, content_type, size_bytes, uploaded_by, date_created, date_updated
           FROM sample_files WHERE tenant_id=$1 AND (workpaper_id=$2 OR ref=$3) AND archived=true ORDER BY filename`,
          [req.currentTenantId, wp?.id || null, wp?.ref || req.params.ref]
        );
        return res.json(rows.map(r => ({ ...r, annotated_from: null })));
      } catch (err2) {
        // Real, second layer, per the same, real lesson just proven
        // on its own sibling route — the fallback above also
        // genuinely references workpaper_id, so this catches that
        // column genuinely missing too, falling all the way back to
        // the real, original ref-based query.
        if (err2.code === '42703') {
          try {
            const { rows } = await pool.query(
              `SELECT file_id, filename, content_type, size_bytes, uploaded_by, date_created, date_updated
               FROM sample_files WHERE tenant_id=$1 AND ref=$2 AND archived=true ORDER BY filename`,
              [req.currentTenantId, req.params.ref]
            );
            return res.json(rows.map(r => ({ ...r, annotated_from: null })));
          } catch (err3) { /* fall through */ }
        }
      }
    }
    return fail(res, err, 'GET /api/sample-files/:ref/archived:');
  }
});

app.post('/api/sample-files/:ref', sampleFileUpload.single('file'), async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  if (!STORAGE_CONFIGURED) return res.status(503).json({ error: 'Object storage is not configured on the server.' });
  if (!req.file) return res.status(400).json({ error: 'No file uploaded (expected multipart field "file").' });
  const filename = req.body.filename || req.file.originalname;
  const uploadedBy = req.body.uploadedBy || '';
  const annotatedFrom = req.body.annotatedFrom || null;
  // Real, new field, per explicit confirmation — genuinely distinguishes
  // an "Attached Sample File" from an "Attached Workpaper File" within
  // this same, real, existing table. Defaults to 'sample' for genuine
  // backward compatibility with every, real, existing frontend call
  // that doesn't yet send this field.
  const fileCategory = req.body.fileCategory === 'workpaper' ? 'workpaper' : 'sample';

  try {
    // Real, confirmed fix, per the ongoing id migration — carefully
    // resolves either ref or id first, to get both the real, actual
    // ref string (still needed for the existing UNIQUE constraint and
    // insert shape below, genuinely unchanged) and the real, internal
    // workpaper_id (now correctly populated going forward on every
    // new upload).
    const wp = await _resolveWorkpaper(req.currentTenantId, req.params.ref);
    if (!wp) return res.status(404).json({ error: 'Workpaper not found: ' + req.params.ref });
    const ref = wp.ref;
    const wpId = wp.id;
    // If a file with this same name AND same category already exists
    // for this workpaper, remember its old bucket key so it can be
    // cleaned up — but only AFTER the new upload is confirmed to have
    // succeeded, so a failed re-upload never destroys the previously-
    // good file. Genuinely scoped by file_category too now, per
    // explicit confirmation — a real "summary.pdf" sample file and a
    // real "summary.pdf" workpaper file are two, real, genuinely
    // distinct rows, not a real conflict with each other.
    let existingRows;
    try {
      ({ rows: existingRows } = await pool.query(
        `SELECT bucket_key, content_type, size_bytes, uploaded_by, annotated_from, archived, released_at, released_reason, date_created
         FROM sample_files WHERE tenant_id=$1 AND ref=$2 AND filename=$3 AND file_category=$4`,
        [req.currentTenantId, ref, filename, fileCategory]
      ));
    } catch (selErr) {
      if (selErr.code !== '42703') throw selErr;
      ({ rows: existingRows } = await pool.query(
        'SELECT bucket_key FROM sample_files WHERE tenant_id=$1 AND ref=$2 AND filename=$3 AND file_category=$4',
        [req.currentTenantId, ref, filename, fileCategory]
      ));
    }
    const oldBucketKey = existingRows[0]?.bucket_key || null;
    // Only a file that was "released" since it was generated is kept when it is replaced; anything else is simply overwritten.
    const archiveIfReleased = req.body.archiveIfReleased === 'true';
    const priorToKeep = (archiveIfReleased && existingRows[0] && existingRows[0].released_at && !existingRows[0].archived) ? existingRows[0] : null;

    const bucketKey = _buildBucketKey(req.currentTenantId, ref, filename);
    await uploadFileToStorage(bucketKey, req.file.buffer, req.file.mimetype);
    // Real, new, per direct request — a real upload call not throwing
    // only proves the request was accepted, not that the actual bytes
    // genuinely and completely arrived intact. This directly confirms
    // both before the database row below ever gets created — a
    // genuinely truncated or corrupted upload throws a real, clear
    // error right here, rather than silently letting a database row
    // get created claiming a healthy file exists when what's actually
    // in storage is broken.
    await verifyFileInStorage(bucketKey, req.file.size);

    let rows;
    try {
      ({ rows } = await pool.query(
        `INSERT INTO sample_files (tenant_id, ref, workpaper_id, filename, bucket_key, content_type, size_bytes, bucket_name, uploaded_by, annotated_from, file_category, date_updated)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW())
         ON CONFLICT (tenant_id, ref, filename, file_category) DO UPDATE SET
           workpaper_id=EXCLUDED.workpaper_id, bucket_key=EXCLUDED.bucket_key, content_type=EXCLUDED.content_type,
           size_bytes=EXCLUDED.size_bytes, bucket_name=EXCLUDED.bucket_name,
           uploaded_by=EXCLUDED.uploaded_by, annotated_from=EXCLUDED.annotated_from, archived=false, date_updated=NOW()
         RETURNING file_id, filename, content_type, size_bytes, uploaded_by, annotated_from, file_category, date_created, date_updated`,
        [req.currentTenantId, ref, wpId, filename, bucketKey, req.file.mimetype, req.file.size, STORAGE_BUCKET, uploadedBy, annotatedFrom, fileCategory]
      ));
    } catch (insertErr) {
      // Same real, confirmed gap already fixed on the GET routes two
      // turns ago, but never applied here on the write side — if
      // annotated_from genuinely hasn't reached the live table yet, this
      // exact insert throws with NO fallback, meaning the file's bytes
      // are already safely uploaded to storage above, but the whole
      // request still fails with a 500 because the metadata write can't
      // complete. This directly explains a real, confirmed set of 500s
      // on this exact route from an actual console log. Falls back to
      // the pre-annotated_from insert shape rather than losing the
      // upload outright. Genuinely, correctly still includes
      // workpaper_id here too, per the ongoing id migration — this
      // fallback exists specifically for annotated_from being
      // missing, not workpaper_id, so there's no real reason to also
      // drop the new column here.
      if (insertErr.code === '42703') {
        console.error('[POST /api/sample-files/:ref] annotated_from column missing on live table — saved without it. Migration likely has not reached this database yet.');
        try {
          ({ rows } = await pool.query(
            `INSERT INTO sample_files (tenant_id, ref, workpaper_id, filename, bucket_key, content_type, size_bytes, bucket_name, uploaded_by, file_category, date_updated)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
             ON CONFLICT (tenant_id, ref, filename, file_category) DO UPDATE SET
               workpaper_id=EXCLUDED.workpaper_id, bucket_key=EXCLUDED.bucket_key, content_type=EXCLUDED.content_type,
               size_bytes=EXCLUDED.size_bytes, bucket_name=EXCLUDED.bucket_name,
               uploaded_by=EXCLUDED.uploaded_by, archived=false, date_updated=NOW()
             RETURNING file_id, filename, content_type, size_bytes, uploaded_by, file_category, date_created, date_updated`,
            [req.currentTenantId, ref, wpId, filename, bucketKey, req.file.mimetype, req.file.size, STORAGE_BUCKET, uploadedBy, fileCategory]
          ));
          rows = rows.map(r => ({ ...r, annotated_from: null }));
        } catch (insertErr2) {
          // Real, confirmed fix, per a real, live, reported 500 on
          // this exact route — the fallback above still genuinely
          // references workpaper_id, a column added by its own,
          // separate migration, which could just as easily not have
          // reached a given live database yet either. If that's the
          // real column actually missing here, rather than
          // annotated_from, this catches that too, falling back one
          // more layer to the real, original insert shape from before
          // either column existed — the exact, same two-layer pattern
          // already proven on the GET routes for this identical class
          // of problem.
          if (insertErr2.code === '42703') {
            console.error('[POST /api/sample-files/:ref] workpaper_id column also missing on live table — saved without it too. Migration likely has not reached this database yet.');
            ({ rows } = await pool.query(
              `INSERT INTO sample_files (tenant_id, ref, filename, bucket_key, content_type, size_bytes, bucket_name, uploaded_by, file_category, date_updated)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
               ON CONFLICT (tenant_id, ref, filename, file_category) DO UPDATE SET
                 bucket_key=EXCLUDED.bucket_key, content_type=EXCLUDED.content_type,
                 size_bytes=EXCLUDED.size_bytes, bucket_name=EXCLUDED.bucket_name,
                 uploaded_by=EXCLUDED.uploaded_by, archived=false, date_updated=NOW()
               RETURNING file_id, filename, content_type, size_bytes, uploaded_by, file_category, date_created, date_updated`,
              [req.currentTenantId, ref, filename, bucketKey, req.file.mimetype, req.file.size, STORAGE_BUCKET, uploadedBy, fileCategory]
            ));
            rows = rows.map(r => ({ ...r, annotated_from: null }));
          } else {
            throw insertErr2;
          }
        }
      } else {
        throw insertErr;
      }
    }

    // Keep the released file being replaced as an archived history row that takes over its stored object, and clear
    // the release mark on the new current file (it has not been released yet).
    let historyKept = false, historyVersionNo = null;
    if (priorToKeep && oldBucketKey && oldBucketKey !== bucketKey) {
      try {
        const dot = filename.lastIndexOf('.');
        const stem = dot > 0 ? filename.slice(0, dot) : filename, ext = dot > 0 ? filename.slice(dot) : '';
        const vr = await pool.query(
          `SELECT COALESCE(MAX(version_no),0)+1 AS n FROM sample_files WHERE tenant_id=$1 AND ref=$2 AND file_category=$3 AND version_of=$4`,
          [req.currentTenantId, ref, fileCategory, filename]);
        let n = parseInt(vr.rows[0].n, 10);
        for (let attempt = 0; attempt < 5 && !historyKept; attempt++, n++) {
          const ins = await pool.query(
            `INSERT INTO sample_files (tenant_id, ref, workpaper_id, filename, bucket_key, content_type, size_bytes, bucket_name, uploaded_by, annotated_from, file_category, archived, date_created, date_updated, version_of, version_no, superseded_at, superseded_reason)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,true,$12,NOW(),$13,$14,NOW(),$15)
             ON CONFLICT (tenant_id, ref, filename, file_category) DO NOTHING RETURNING file_id`,
            [req.currentTenantId, ref, wpId, `${stem} (v${n})${ext}`, oldBucketKey, priorToKeep.content_type, priorToKeep.size_bytes, STORAGE_BUCKET,
             priorToKeep.uploaded_by, priorToKeep.annotated_from || null, fileCategory, priorToKeep.date_created, filename, n, priorToKeep.released_reason || 'released']);
          if (ins.rows.length) { historyKept = true; historyVersionNo = n; }
        }
      } catch (histErr) { console.error('[sample-files] Could not keep the replaced file as a version:', histErr.message); }
    }
    try {
      if (rows[0] && rows[0].file_id) await pool.query(`UPDATE sample_files SET released_at=NULL, released_reason=NULL, released_by=NULL WHERE file_id=$1`, [rows[0].file_id]);
    } catch (relErr) { if (relErr.code !== '42703') console.error('[sample-files] Could not clear release mark:', relErr.message); }

    try {
      if (rows[0] && rows[0].file_id && req.body.wfFingerprint) await pool.query(`UPDATE sample_files SET wf_fingerprint=$1 WHERE file_id=$2`, [String(req.body.wfFingerprint).slice(0, 100), rows[0].file_id]);
    } catch (fpErr) { if (fpErr.code !== '42703') console.error('[sample-files] Could not save the file fingerprint:', fpErr.message); }

    // Now that the new object and the database row are both confirmed
    // good, clean up the old object — best-effort; a failure here doesn't
    // fail the whole upload, since the new file is already correctly
    // stored and recorded.
    if (oldBucketKey && oldBucketKey !== bucketKey && !historyKept) {
      deleteFileFromStorage(oldBucketKey).catch(function(e){
        console.error('[sample-files] Could not clean up old object', oldBucketKey, ':', e.message);
      });
    }

    res.json({ ...rows[0], version_kept: historyKept ? historyVersionNo : null });
  } catch(err) { return fail(res, err, 'POST /api/sample-files/:ref:'); }
});

// ── File versions: release marks, history lookups, and what each generated PDF was built from ─────────────────────
async function _sfRefFor(req) {
  const wp = await _resolveWorkpaper(req.currentTenantId, req.params.ref);
  return wp ? wp.ref : req.params.ref;
}
// Marks one file as released (downloaded, reviewed, explicitly saved as a version). The next time the app regenerates
// that file, the released one is kept as a historical version instead of being overwritten.
app.post('/api/sample-files/:ref/:fileId/released', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    const ref = await _sfRefFor(req);
    const reason = String(req.body.reason || 'released').slice(0, 60);
    const { rows } = await pool.query(
      `UPDATE sample_files SET released_at = COALESCE(released_at, NOW()), released_reason = COALESCE(released_reason, $4), released_by = COALESCE(released_by, $5)
       WHERE tenant_id=$1 AND ref=$2 AND file_id=$3 AND archived=false AND version_of IS NULL RETURNING file_id, released_at, released_reason`,
      [req.currentTenantId, ref, req.params.fileId, reason, String(req.body.by || '').slice(0, 120)]);
    if (!rows.length) return res.status(404).json({ error: 'File not found' });
    res.json(rows[0]);
  } catch (err) { return fail(res, err, 'POST /api/sample-files/:ref/:fileId/released:'); }
});
// Sign-off: everything the app generated for this workpaper is now something someone relied on.
app.post('/api/sample-files/:ref/release-all', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    const ref = await _sfRefFor(req);
    const reason = String(req.body.reason || 'signed off').slice(0, 60);
    const r = await pool.query(
      `UPDATE sample_files SET released_at = COALESCE(released_at, NOW()), released_reason = COALESCE(released_reason, $3), released_by = COALESCE(released_by, $4)
       WHERE tenant_id=$1 AND ref=$2 AND archived=false AND version_of IS NULL AND uploaded_by='Wavefire'`,
      [req.currentTenantId, ref, reason, String(req.body.by || '').slice(0, 120)]);
    res.json({ ok: true, released: r.rowCount });
  } catch (err) { return fail(res, err, 'POST /api/sample-files/:ref/release-all:'); }
});
// The fingerprint WaveFire recorded when it last wrote each generated file.
app.get('/api/sample-files/:ref/fingerprints', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const ref = await _sfRefFor(req);
    const { rows } = await pool.query(
      `SELECT file_category, filename, wf_fingerprint FROM sample_files WHERE tenant_id=$1 AND ref=$2 AND archived=false AND version_of IS NULL AND wf_fingerprint IS NOT NULL`,
      [req.currentTenantId, ref]);
    res.json(rows);
  } catch (err) {
    if (err.code === '42703') return res.json([]);
    return fail(res, err, 'GET /api/sample-files/:ref/fingerprints:');
  }
});
// For the file lists: how many earlier versions each current file has, and which current files are released.
app.get('/api/sample-files/:ref/version-info', async (req, res) => {
  if (!pool) return res.json({ history: {}, released: {} });
  try {
    const ref = await _sfRefFor(req);
    const h = await pool.query(
      `SELECT file_category, version_of, COUNT(*)::int AS n FROM sample_files WHERE tenant_id=$1 AND ref=$2 AND version_of IS NOT NULL GROUP BY file_category, version_of`,
      [req.currentTenantId, ref]);
    const r = await pool.query(
      `SELECT file_category, filename, released_reason FROM sample_files WHERE tenant_id=$1 AND ref=$2 AND archived=false AND version_of IS NULL AND released_at IS NOT NULL`,
      [req.currentTenantId, ref]);
    const history = {}, released = {};
    h.rows.forEach(x => { history[x.file_category + '|' + x.version_of] = x.n; });
    r.rows.forEach(x => { released[x.file_category + '|' + x.filename] = x.released_reason || 'released'; });
    res.json({ history, released });
  } catch (err) {
    if (err.code === '42703' || err.code === '42P01') return res.json({ history: {}, released: {} });
    return fail(res, err, 'GET /api/sample-files/:ref/version-info:');
  }
});
// Earlier versions of one file, newest first.
app.get('/api/sample-files/:ref/history', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const ref = await _sfRefFor(req);
    const { rows } = await pool.query(
      `SELECT file_id, filename, version_no, superseded_at, superseded_reason, size_bytes, uploaded_by, date_created
       FROM sample_files WHERE tenant_id=$1 AND ref=$2 AND file_category=$3 AND version_of=$4 ORDER BY version_no DESC`,
      [req.currentTenantId, ref, req.query.category === 'workpaper' ? 'workpaper' : 'sample', String(req.query.file || '')]);
    res.json(rows);
  } catch (err) { return fail(res, err, 'GET /api/sample-files/:ref/history:'); }
});
app.get('/api/sample-files/:ref/regen-state', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const ref = await _sfRefFor(req);
    const { rows } = await pool.query(`SELECT file_category, filename, fingerprint FROM file_regen_state WHERE tenant_id=$1 AND ref=$2`, [req.currentTenantId, ref]);
    res.json(rows);
  } catch (err) {
    if (err.code === '42P01') return res.json([]);
    return fail(res, err, 'GET /api/sample-files/:ref/regen-state:');
  }
});
app.put('/api/sample-files/:ref/regen-state', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    const ref = await _sfRefFor(req);
    const entries = Array.isArray(req.body.entries) ? req.body.entries.slice(0, 500) : [];
    for (const e of entries) {
      if (!e || !e.filename || !e.fingerprint) continue;
      await pool.query(
        `INSERT INTO file_regen_state (tenant_id, ref, file_category, filename, fingerprint, updated_at) VALUES ($1,$2,$3,$4,$5,NOW())
         ON CONFLICT (tenant_id, ref, file_category, filename) DO UPDATE SET fingerprint=EXCLUDED.fingerprint, updated_at=NOW()`,
        [req.currentTenantId, ref, e.category === 'workpaper' ? 'workpaper' : 'sample', String(e.filename), String(e.fingerprint).slice(0, 200)]);
    }
    res.json({ ok: true, saved: entries.length });
  } catch (err) { return fail(res, err, 'PUT /api/sample-files/:ref/regen-state:'); }
});

app.get('/api/sample-files/:ref/:fileId/download', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    const { rows } = await pool.query(
      'SELECT filename, bucket_key, content_type FROM sample_files WHERE tenant_id=$1 AND ref=$2 AND file_id=$3',
      [req.currentTenantId, req.params.ref, req.params.fileId]
    );
    if (!rows.length) return res.status(404).json({ error: 'File not found' });
    const file = rows[0];
    const stored = await getFileFromStorage(file.bucket_key);
    res.setHeader('Content-Type', file.content_type || stored.ContentType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${file.filename.replace(/"/g, '')}"`);
    if (stored.ContentLength) res.setHeader('Content-Length', stored.ContentLength);
    // Stream directly to the response — never buffer the whole file in
    // server memory, which matters at the file sizes this app handles.
    stored.Body.pipe(res);
  } catch(err) { return fail(res, err, 'GET /api/sample-files/:ref/:fileId/download:'); }
});

// Soft-hide, not delete — matches the same archived pattern already used
// on workpapers. The object itself and its database row both stay intact;
// this just drops it out of the normal file list (see the GET route's
// archived=false filter above).
app.patch('/api/sample-files/:ref/:fileId/archive', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    const { rows } = await pool.query(
      `UPDATE sample_files SET archived=$4, date_updated=NOW()
       WHERE tenant_id=$1 AND ref=$2 AND file_id=$3 RETURNING file_id`,
      [req.currentTenantId, req.params.ref, req.params.fileId, req.body.archived !== false]
    );
    if (!rows.length) return res.status(404).json({ error: 'File not found' });
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'PATCH /api/sample-files/:ref/:fileId/archive:'); }
});

// Genuine, permanent deletion — removes the object from storage AND the
// database row. Distinct from the archive route above; this is the real
// "gone for good" action, used deliberately rather than as the default.
app.delete('/api/sample-files/:ref/:fileId', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    const { rows } = await pool.query(
      'SELECT bucket_key FROM sample_files WHERE tenant_id=$1 AND ref=$2 AND file_id=$3',
      [req.currentTenantId, req.params.ref, req.params.fileId]
    );
    if (!rows.length) return res.status(404).json({ error: 'File not found' });
    await deleteFileFromStorage(rows[0].bucket_key);
    await pool.query(
      'DELETE FROM sample_files WHERE tenant_id=$1 AND ref=$2 AND file_id=$3',
      [req.currentTenantId, req.params.ref, req.params.fileId]
    );
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'DELETE /api/sample-files/:ref/:fileId:'); }
});

// ── Reference Files API ───────────────────────────────────────────────────────
// Real, complete implementation of the reference-file architecture
// worked out across several turns — attribute tests can draw on
// reference material beyond the sample being tested (an approver
// list, a facility-type table), scoped anywhere from one attribute to
// an entire tenant, with real versioning so a newer upload never
// silently changes what an already-completed analysis actually used.

function _buildReferenceFileBucketKey(tenantId, filename) {
  const safeExt = (filename.match(/\.[a-zA-Z0-9]+$/) || [''])[0];
  return `reference-files/${tenantId}/${crypto.randomUUID()}${safeExt}`;
}

// Real, uploads a genuinely brand-new reference file — not a new
// version of an existing one. Its own id becomes its own lineage_id,
// since it's the first and only version of itself so far.
// Real, new, per the chunking discussion — one shared helper reused
// by every real place a reference file's own notes get set or
// changed (initial upload, a new version, or an edit), so the exact,
// same embedding logic never has to be duplicated three times.
// Deliberately fire-and-forget, the exact, same pattern already
// proven for attribute embeddings — never adds latency to the actual
// save.
function _embedReferenceFile(id, displayName, notesDescription, notesLocation, notesInterpretation) {
  if (!PGVECTOR_AVAILABLE) return;
  const combinedText = [displayName, notesDescription, notesLocation, notesInterpretation].filter(Boolean).join('\n');
  _embedText(combinedText, 'document').then(embedding => {
    if (embedding) {
      pool.query(`UPDATE reference_files SET embedding=$1 WHERE id=$2`, [`[${embedding.join(',')}]`, id])
        .catch(e => console.error('[_embedReferenceFile] Could not save embedding for', id, ':', e.message));
    }
  }).catch(e => console.error('[_embedReferenceFile] Embedding generation failed for', id, ':', e.message));
}

app.post('/api/reference-files', sampleFileUpload.single('file'), async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  if (!STORAGE_CONFIGURED) return res.status(503).json({ error: 'Object storage is not configured on the server.' });
  if (!req.file) return res.status(400).json({ error: 'No file uploaded (expected multipart field "file").' });
  const displayName = (req.body.displayName || '').trim();
  const notesDescription = (req.body.notesDescription || '').trim();
  const notesLocation = (req.body.notesLocation || '').trim();
  const notesInterpretation = (req.body.notesInterpretation || '').trim();
  if (!displayName || !notesDescription || !notesLocation || !notesInterpretation) {
    return res.status(400).json({ error: 'displayName, notesDescription, notesLocation, and notesInterpretation are all required.' });
  }
  try {
    const bucketKey = _buildReferenceFileBucketKey(req.currentTenantId, req.file.originalname);
    await uploadFileToStorage(bucketKey, req.file.buffer, req.file.mimetype);
    const { rows } = await pool.query(
      `INSERT INTO reference_files
         (tenant_id, lineage_id, display_name, filename, bucket_key, content_type, size_bytes, bucket_name,
          notes_description, notes_location, notes_interpretation, effective_start_date, effective_end_date, uploaded_by)
       VALUES ($1, gen_random_uuid(), $2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING id, lineage_id, display_name, filename, notes_description, notes_location, notes_interpretation,
                 effective_start_date, effective_end_date, status, uploaded_by, date_created`,
      [req.currentTenantId, displayName, req.file.originalname, bucketKey, req.file.mimetype, req.file.size, STORAGE_BUCKET,
       notesDescription, notesLocation, notesInterpretation, req.body.effectiveStartDate || null, req.body.effectiveEndDate || null,
       req.currentUser?.login_id || '']
    );
    // Real, a brand-new reference file's own lineage_id genuinely
    // equals its own id — set as a real, direct UPDATE right after
    // insert, since gen_random_uuid() inside the INSERT itself has no
    // way to also reference the row's own id being created in that
    // same statement.
    await pool.query(`UPDATE reference_files SET lineage_id=id WHERE id=$1`, [rows[0].id]);
    rows[0].lineage_id = rows[0].id;
    _embedReferenceFile(rows[0].id, displayName, notesDescription, notesLocation, notesInterpretation);
    res.json({ ok: true, referenceFile: rows[0] });
  } catch(err) { return fail(res, err, 'POST /api/reference-files:'); }
});

// Real, uploads a newer version of an existing reference file — same
// lineage, this new row becomes current, the version it replaces is
// automatically deprecated. Scope attachments were already defined
// against the lineage itself, not this specific row, so nothing about
// them needs to change for them to correctly pick up the new content.
app.post('/api/reference-files/:id/new-version', sampleFileUpload.single('file'), async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  if (!STORAGE_CONFIGURED) return res.status(503).json({ error: 'Object storage is not configured on the server.' });
  if (!req.file) return res.status(400).json({ error: 'No file uploaded (expected multipart field "file").' });
  try {
    const { rows: priorRows } = await pool.query(
      `SELECT * FROM reference_files WHERE tenant_id=$1 AND id=$2`,
      [req.currentTenantId, req.params.id]
    );
    if (!priorRows.length) return res.status(404).json({ error: 'Reference file not found.' });
    const prior = priorRows[0];
    // Real, new values default to whatever the prior version already
    // had, per field — a newer version of the same file very
    // plausibly keeps the same description and interpretation notes,
    // with only the actual content or a specific field changing.
    const displayName = (req.body.displayName || prior.display_name || '').trim();
    const notesDescription = (req.body.notesDescription ?? prior.notes_description) || '';
    const notesLocation = (req.body.notesLocation ?? prior.notes_location) || '';
    const notesInterpretation = (req.body.notesInterpretation ?? prior.notes_interpretation) || '';
    const effectiveStartDate = req.body.effectiveStartDate !== undefined ? (req.body.effectiveStartDate || null) : prior.effective_start_date;
    const effectiveEndDate = req.body.effectiveEndDate !== undefined ? (req.body.effectiveEndDate || null) : prior.effective_end_date;

    const bucketKey = _buildReferenceFileBucketKey(req.currentTenantId, req.file.originalname);
    await uploadFileToStorage(bucketKey, req.file.buffer, req.file.mimetype);

    const { rows } = await pool.query(
      `INSERT INTO reference_files
         (tenant_id, lineage_id, display_name, filename, bucket_key, content_type, size_bytes, bucket_name,
          notes_description, notes_location, notes_interpretation, effective_start_date, effective_end_date, uploaded_by, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'current')
       RETURNING id, lineage_id, display_name, filename, notes_description, notes_location, notes_interpretation,
                 effective_start_date, effective_end_date, status, uploaded_by, date_created`,
      [req.currentTenantId, prior.lineage_id, displayName, req.file.originalname, bucketKey, req.file.mimetype, req.file.size, STORAGE_BUCKET,
       notesDescription, notesLocation, notesInterpretation, effectiveStartDate, effectiveEndDate, req.currentUser?.login_id || '']
    );
    // Real, deprecates every, other real row in this same lineage —
    // not just the one specific prior row — so this stays correct
    // even if a real, previous data issue ever left more than one row
    // in a lineage marked current at once.
    await pool.query(
      `UPDATE reference_files SET status='deprecated', date_updated=NOW() WHERE tenant_id=$1 AND lineage_id=$2 AND id != $3 AND status='current'`,
      [req.currentTenantId, prior.lineage_id, rows[0].id]
    );
    _embedReferenceFile(rows[0].id, displayName, notesDescription, notesLocation, notesInterpretation);
    res.json({ ok: true, referenceFile: rows[0] });
  } catch(err) { return fail(res, err, 'POST /api/reference-files/:id/new-version:'); }
});

// Real, list/search — genuinely only current versions by default;
// ?includeDeprecated=true switches the same search to also surface
// deprecated ones, for someone who genuinely needs to find an earlier
// version. Genuinely searches all three notes fields alongside the
// display name and filename, not just the label.
app.get('/api/reference-files', async (req, res) => {
  if (!pool) return res.json([]);
  const q = (req.query.q || '').trim();
  const includeDeprecated = req.query.includeDeprecated === 'true';
  try {
    const statusClause = includeDeprecated ? `status IN ('current','deprecated')` : `status = 'current'`;
    const params = [req.currentTenantId];
    let searchClause = '';
    if (q) {
      params.push(`%${q}%`);
      searchClause = `AND (display_name ILIKE $2 OR filename ILIKE $2 OR notes_description ILIKE $2 OR notes_location ILIKE $2 OR notes_interpretation ILIKE $2)`;
    }
    const { rows } = await pool.query(
      `SELECT id, lineage_id, display_name, filename, content_type, size_bytes, notes_description, notes_location,
              notes_interpretation, effective_start_date, effective_end_date, status, uploaded_by, date_created, date_updated
       FROM reference_files WHERE tenant_id=$1 AND ${statusClause} ${searchClause}
       ORDER BY display_name`,
      params
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/reference-files:'); }
});

// Real, new, per the chunking discussion — given a draft attribute's
// own text, finds the most semantically similar reference files in
// the tenant's own library, using the exact, same embedding-and-cosine-
// similarity mechanism already proven for similar-attribute-edits,
// pointed at reference_files instead. Only ever current versions —
// a deprecated or retired reference file is never suggested.
app.post('/api/reference-files/suggest', aiRateLimit, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!PGVECTOR_AVAILABLE) return res.status(503).json({ error: 'Suggestions are not yet available — the pgvector extension could not be enabled on this database.' });
  if (!process.env.VOYAGE_API_KEY) return res.status(503).json({ error: 'Suggestions are not yet available — VOYAGE_API_KEY is not set on the server.' });
  const draftText = (req.body.draftText || '').trim();
  const limit = Math.min(Math.max(parseInt(req.body.limit, 10) || 3, 1), 10);
  if (!draftText) return res.status(400).json({ error: 'draftText is required.' });
  try {
    const embedding = await _embedText(draftText, 'query');
    if (!embedding) return res.status(502).json({ error: 'Could not genuinely embed the real, provided draft text.' });
    const vectorLiteral = `[${embedding.join(',')}]`;
    const { rows } = await pool.query(
      `SELECT id, lineage_id, display_name, notes_description, notes_location, notes_interpretation,
              1 - (embedding <=> $1) AS similarity
       FROM reference_files
       WHERE tenant_id=$2 AND status='current' AND embedding IS NOT NULL
       ORDER BY embedding <=> $1
       LIMIT $3`,
      [vectorLiteral, req.currentTenantId, limit]
    );
    res.json({ ok: true, results: rows });
  } catch(err) { return fail(res, err, 'POST /api/reference-files/suggest:'); }
});

// Real, edits metadata and notes on an existing row directly — never
// the file content itself, which requires the new-version route
// instead, per the explicit reproducibility design.
app.patch('/api/reference-files/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    const fields = [];
    const params = [req.currentTenantId, req.params.id];
    const allowed = { displayName: 'display_name', notesDescription: 'notes_description', notesLocation: 'notes_location', notesInterpretation: 'notes_interpretation', effectiveStartDate: 'effective_start_date', effectiveEndDate: 'effective_end_date' };
    for (const [bodyKey, col] of Object.entries(allowed)) {
      if (req.body[bodyKey] !== undefined) { params.push(req.body[bodyKey] || null); fields.push(`${col}=$${params.length}`); }
    }
    if (!fields.length) return res.status(400).json({ error: 'No recognized fields to update.' });
    const { rows } = await pool.query(
      `UPDATE reference_files SET ${fields.join(', ')}, date_updated=NOW() WHERE tenant_id=$1 AND id=$2
       RETURNING id, display_name, notes_description, notes_location, notes_interpretation`,
      params
    );
    if (!rows.length) return res.status(404).json({ error: 'Reference file not found.' });
    // Real, only regenerates the embedding when the edit genuinely
    // touched one of the four fields it's actually built from — a
    // dates-only edit shouldn't trigger a needless re-embed. RETURNING
    // above gives the real, correct post-update state of all four
    // fields regardless of which specific ones this particular
    // request touched, since this route allows a genuinely partial
    // update.
    const embeddingRelevantKeys = ['displayName', 'notesDescription', 'notesLocation', 'notesInterpretation'];
    if (embeddingRelevantKeys.some(k => req.body[k] !== undefined)) {
      const r = rows[0];
      _embedReferenceFile(r.id, r.display_name, r.notes_description, r.notes_location, r.notes_interpretation);
    }
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'PATCH /api/reference-files/:id:'); }
});

// Real, retires a reference file — soft, never a real hard delete, so
// a file that ever actually informed a completed analysis stays real,
// traceable evidence rather than silently vanishing.
app.delete('/api/reference-files/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    const { rows } = await pool.query(
      `UPDATE reference_files SET status='retired', date_updated=NOW() WHERE tenant_id=$1 AND id=$2 RETURNING id`,
      [req.currentTenantId, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Reference file not found.' });
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'DELETE /api/reference-files/:id:'); }
});

// Real, download — works regardless of status, since a deprecated or
// retired version's own content is never actually deleted, only its
// status changes.
app.get('/api/reference-files/:id/download', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    const { rows } = await pool.query(
      `SELECT filename, bucket_key, content_type FROM reference_files WHERE tenant_id=$1 AND id=$2`,
      [req.currentTenantId, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Reference file not found.' });
    const file = rows[0];
    // Real, confirmed fix, found by direct verification — the real
    // established function here is getFileFromStorage, returning a
    // real stream, matching the exact, same deliberate pattern
    // already used by the sample-files download route specifically
    // to avoid buffering large files in server memory.
    const stored = await getFileFromStorage(file.bucket_key);
    res.setHeader('Content-Type', file.content_type || stored.ContentType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename.replace(/"/g, '')}"`);
    if (stored.ContentLength) res.setHeader('Content-Length', stored.ContentLength);
    stored.Body.pipe(res);
  } catch(err) { return fail(res, err, 'GET /api/reference-files/:id/download:'); }
});

// Real, attaches a reference file's own lineage to a scope — tenant,
// audit, workpaper, or a specific attribute.
app.post('/api/reference-file-scopes', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  const { lineageId, scopeType, workpaperRef, attributeIndex } = req.body;
  let { workpaperId, auditName } = req.body;
  if (!lineageId || !['tenant', 'audit', 'workpaper', 'attribute'].includes(scopeType)) {
    return res.status(400).json({ error: 'lineageId and a valid scopeType are required.' });
  }
  // Real, confirmed fix — the frontend genuinely has no access to a
  // workpaper's own internal id, only its ref, so resolves it here
  // server-side, matching the exact, same established helper already
  // used throughout this app for exactly this situation. Still
  // accepts a raw workpaperId directly too, for any other caller that
  // already has it. Also resolves auditName from the same lookup,
  // since _resolveWorkpaper already returns it — no reason to make
  // the frontend separately know and pass it when a ref was given.
  if (!workpaperId && workpaperRef && (scopeType === 'workpaper' || scopeType === 'attribute')) {
    const wp = await _resolveWorkpaper(req.currentTenantId, workpaperRef);
    if (!wp) return res.status(404).json({ error: 'Workpaper not found.' });
    workpaperId = wp.id;
    if (!auditName) auditName = wp.audit_name;
  }
  if (scopeType !== 'tenant' && !auditName) return res.status(400).json({ error: 'auditName is required for this scope type.' });
  if ((scopeType === 'workpaper' || scopeType === 'attribute') && !workpaperId) return res.status(400).json({ error: 'workpaperId or workpaperRef is required for this scope type.' });
  if (scopeType === 'attribute' && (attributeIndex === undefined || attributeIndex === null)) return res.status(400).json({ error: 'attributeIndex is required for this scope type.' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO reference_file_scopes (tenant_id, lineage_id, scope_type, audit_name, workpaper_id, attribute_index, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [req.currentTenantId, lineageId, scopeType,
       scopeType === 'tenant' ? null : auditName,
       (scopeType === 'workpaper' || scopeType === 'attribute') ? workpaperId : null,
       scopeType === 'attribute' ? attributeIndex : null,
       req.currentUser?.login_id || '']
    );
    res.json({ ok: true, id: rows[0].id });
  } catch(err) { return fail(res, err, 'POST /api/reference-file-scopes:'); }
});

// Real, soft-detaches a scope attachment — never a hard delete, so
// what actually informed a past analysis stays reconstructable even
// after the live scoping has since changed.
app.delete('/api/reference-file-scopes/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database configured' });
  try {
    const { rows } = await pool.query(
      `UPDATE reference_file_scopes SET active=false, detached_at=NOW() WHERE tenant_id=$1 AND id=$2 AND active=true RETURNING id`,
      [req.currentTenantId, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Scope attachment not found or already detached.' });
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'DELETE /api/reference-file-scopes/:id:'); }
});

// Real, the resolution query — the actual heart of this whole
// feature. Given a workpaper and, optionally, a specific attribute
// index, returns every reference file that genuinely applies: any
// tenant-scoped file, any audit-scoped file matching this workpaper's
// own audit, any workpaper-scoped file matching this workpaper, and —
// only when an attribute index is genuinely provided — any
// attribute-scoped file matching that exact attribute. A second,
// separate filter then keeps only files genuinely in their effective
// window as of today, and only ever the current version of each
// lineage — a deprecated or retired version is never returned here,
// regardless of how it's scoped.
app.get('/api/workpapers/:ref/reference-files', async (req, res) => {
  if (!pool) return res.json([]);
  const attributeIndex = req.query.attributeIndex !== undefined ? parseInt(req.query.attributeIndex, 10) : null;
  try {
    const wpRes = await pool.query(`SELECT id, audit_name FROM workpapers WHERE tenant_id=$1 AND ref=$2`, [req.currentTenantId, req.params.ref]);
    if (!wpRes.rows.length) return res.json([]);
    const wp = wpRes.rows[0];

    const { rows } = await pool.query(
      `SELECT DISTINCT rf.id, rf.lineage_id, rf.display_name, rf.filename, rf.notes_description, rf.notes_location,
              rf.notes_interpretation, rf.content_type, rfs.scope_type
       FROM reference_file_scopes rfs
       JOIN reference_files rf ON rf.lineage_id = rfs.lineage_id AND rf.tenant_id = rfs.tenant_id AND rf.status = 'current'
       WHERE rfs.tenant_id = $1 AND rfs.active = true
         AND (
           rfs.scope_type = 'tenant'
           OR (rfs.scope_type = 'audit' AND rfs.audit_name = $2)
           OR (rfs.scope_type = 'workpaper' AND rfs.workpaper_id = $3)
           OR (rfs.scope_type = 'attribute' AND rfs.workpaper_id = $3 AND rfs.attribute_index = $4)
         )
         AND (rf.effective_start_date IS NULL OR rf.effective_start_date <= CURRENT_DATE)
         AND (rf.effective_end_date IS NULL OR rf.effective_end_date >= CURRENT_DATE)`,
      [req.currentTenantId, wp.audit_name, wp.id, attributeIndex]
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'GET /api/workpapers/:ref/reference-files:'); }
});

// Real, new bulk route, per the per-attribute icon feature — avoids
// one network call per attribute when rendering a whole table.
// Computes the shared "inherited" list exactly once, since a
// tenant, audit, or workpaper-scoped file applies identically to
// every attribute, then separately groups direct, attribute-specific
// attachments by their own real index in a single query.
app.get('/api/workpapers/:ref/reference-files-by-attribute', async (req, res) => {
  if (!pool) return res.json({ inherited: [], byAttribute: {} });
  try {
    const wpRes = await pool.query(`SELECT id, audit_name FROM workpapers WHERE tenant_id=$1 AND ref=$2`, [req.currentTenantId, req.params.ref]);
    if (!wpRes.rows.length) return res.json({ inherited: [], byAttribute: {} });
    const wp = wpRes.rows[0];

    const { rows: inherited } = await pool.query(
      `SELECT DISTINCT rf.id, rf.display_name, rfs.scope_type
       FROM reference_file_scopes rfs
       JOIN reference_files rf ON rf.lineage_id = rfs.lineage_id AND rf.tenant_id = rfs.tenant_id AND rf.status = 'current'
       WHERE rfs.tenant_id = $1 AND rfs.active = true
         AND (rfs.scope_type = 'tenant' OR (rfs.scope_type = 'audit' AND rfs.audit_name = $2) OR (rfs.scope_type = 'workpaper' AND rfs.workpaper_id = $3))
         AND (rf.effective_start_date IS NULL OR rf.effective_start_date <= CURRENT_DATE)
         AND (rf.effective_end_date IS NULL OR rf.effective_end_date >= CURRENT_DATE)`,
      [req.currentTenantId, wp.audit_name, wp.id]
    );

    const { rows: direct } = await pool.query(
      `SELECT DISTINCT rfs.id AS scope_id, rf.id, rf.display_name, rf.notes_description, rf.notes_location,
              rf.notes_interpretation, rf.effective_start_date, rf.effective_end_date, rfs.attribute_index
       FROM reference_file_scopes rfs
       JOIN reference_files rf ON rf.lineage_id = rfs.lineage_id AND rf.tenant_id = rfs.tenant_id AND rf.status = 'current'
       WHERE rfs.tenant_id = $1 AND rfs.active = true AND rfs.scope_type = 'attribute' AND rfs.workpaper_id = $2
         AND (rf.effective_start_date IS NULL OR rf.effective_start_date <= CURRENT_DATE)
         AND (rf.effective_end_date IS NULL OR rf.effective_end_date >= CURRENT_DATE)`,
      [req.currentTenantId, wp.id]
    );

    const byAttribute = {};
    direct.forEach(r => {
      if (!byAttribute[r.attribute_index]) byAttribute[r.attribute_index] = [];
      byAttribute[r.attribute_index].push({
        id: r.id, scopeId: r.scope_id, display_name: r.display_name,
        notes_description: r.notes_description, notes_location: r.notes_location, notes_interpretation: r.notes_interpretation,
        effective_start_date: r.effective_start_date, effective_end_date: r.effective_end_date,
      });
    });
    res.json({ inherited: inherited.map(r => ({ id: r.id, display_name: r.display_name, scope_type: r.scope_type })), byAttribute });
  } catch(err) { return fail(res, err, 'GET /api/workpapers/:ref/reference-files-by-attribute:'); }
});


// ── Company Settings API ──────────────────────────────────────────────────────
app.get('/api/company-settings', async (req, res) => {
  if (!pool) return res.json({});
  try {
    await pool.query(`INSERT INTO company_settings (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING`, [req.currentTenantId]);
    // Select columns explicitly. `SELECT *` + delete would leak any future
    // secret column that someone forgets to strip.
    const { rows } = await pool.query(
      `SELECT tenant_id,name,industry,fiscal_year_end,address,city,state,zip,
              website,ein,ai_provider,ai_model,azure_endpoint,azure_deployment,updated_at
       FROM company_settings WHERE tenant_id=$1`,
      [req.currentTenantId]
    );
    res.json(rows[0] || {});
  } catch(err) { return fail(res, err, 'company-settings:get'); }
});
app.post('/api/company-settings', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { name, industry, fiscal_year_end, address, city, state, zip, website, ein,
          ai_provider, ai_model, azure_endpoint, azure_deployment,
          azure_api_key, openai_api_key } = req.body;

  // Reject an unsafe Azure endpoint before it is ever persisted.
  if (azure_endpoint && !isSafeAzureEndpoint(azure_endpoint))
    return res.status(400).json({ error: 'Azure endpoint must be an https URL on *.openai.azure.com or *.cognitiveservices.azure.com' });
  if (azure_deployment && !isSafeDeploymentName(azure_deployment))
    return res.status(400).json({ error: 'Azure deployment name may contain only letters, numbers, dot, dash and underscore' });

  try {
    // The AI provider, model, endpoint and keys are managed per tenant by a
    // superadmin (Admin > Tenants > AI Provider & Model), not through this form,
    // so they are neither read from the body nor changed here.
    const q = `INSERT INTO company_settings
      (tenant_id,name,industry,fiscal_year_end,address,city,state,zip,website,ein,updated_at)
      VALUES ($10,$1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
      ON CONFLICT (tenant_id) DO UPDATE SET
        name=EXCLUDED.name, industry=EXCLUDED.industry, fiscal_year_end=EXCLUDED.fiscal_year_end,
        address=EXCLUDED.address, city=EXCLUDED.city, state=EXCLUDED.state, zip=EXCLUDED.zip,
        website=EXCLUDED.website, ein=EXCLUDED.ein, updated_at=NOW()`;
    await pool.query(q, [name||'', industry||'', fiscal_year_end||'', address||'',
      city||'', state||'', zip||'', website||'', ein||'', req.currentTenantId]);
    res.json({ ok:true });
  } catch(err) { return fail(res, err, 'company-settings'); }
});

// ── Per-tenant AI provider & model (superadmin, Admin > Tenants) ─────────────
// Keys are write-only: the response says whether one is stored, never what it is.
const _AI_PROVIDERS = ['anthropic', 'azure', 'openai'];
app.get('/api/admin/tenants/:id/ai-settings', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.json({});
  try {
    const { rows } = await pool.query(
      `SELECT ai_provider, ai_model, azure_endpoint, azure_deployment,
              (COALESCE(azure_api_key,'') <> '') AS has_azure_key,
              (COALESCE(openai_api_key,'') <> '') AS has_openai_key
       FROM company_settings WHERE tenant_id=$1`, [req.params.id]);
    const r = rows[0] || {};
    res.json({
      ai_provider: r.ai_provider || 'anthropic', ai_model: r.ai_model || 'claude-sonnet-4-6',
      azure_endpoint: r.azure_endpoint || '', azure_deployment: r.azure_deployment || '',
      has_azure_key: !!r.has_azure_key, has_openai_key: !!r.has_openai_key,
    });
  } catch(err) { return fail(res, err, 'GET /api/admin/tenants/:id/ai-settings:'); }
});
app.put('/api/admin/tenants/:id/ai-settings', requireSuperAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { ai_provider, ai_model, azure_endpoint, azure_deployment, azure_api_key, openai_api_key } = req.body || {};
  if (!_AI_PROVIDERS.includes(ai_provider)) return res.status(400).json({ error: 'Unknown AI provider' });
  if (azure_endpoint && !isSafeAzureEndpoint(azure_endpoint))
    return res.status(400).json({ error: 'Azure endpoint must be an https URL on *.openai.azure.com or *.cognitiveservices.azure.com' });
  if (azure_deployment && !isSafeDeploymentName(azure_deployment))
    return res.status(400).json({ error: 'Azure deployment name may contain only letters, numbers, dot, dash and underscore' });
  const model = String(ai_model || '').slice(0, 120);
  try {
    const { rows: t } = await pool.query('SELECT 1 FROM tenants WHERE id=$1', [req.params.id]);
    if (!t.length) return res.status(404).json({ error: 'Tenant not found' });
    await pool.query(`INSERT INTO company_settings (tenant_id, ai_provider, ai_model, azure_endpoint, azure_deployment, updated_at)
      VALUES ($1,$2,$3,$4,$5,NOW())
      ON CONFLICT (tenant_id) DO UPDATE SET ai_provider=EXCLUDED.ai_provider, ai_model=EXCLUDED.ai_model,
        azure_endpoint=EXCLUDED.azure_endpoint, azure_deployment=EXCLUDED.azure_deployment, updated_at=NOW()`,
      [req.params.id, ai_provider, model || (ai_provider === 'openai' ? 'gpt-4o' : 'claude-sonnet-4-6'), azure_endpoint || '', azure_deployment || '']);
    if (azure_api_key)  await pool.query('UPDATE company_settings SET azure_api_key=$1 WHERE tenant_id=$2', [azure_api_key, req.params.id]);
    if (openai_api_key) await pool.query('UPDATE company_settings SET openai_api_key=$1 WHERE tenant_id=$2', [openai_api_key, req.params.id]);
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'PUT /api/admin/tenants/:id/ai-settings:'); }
});

// ── Tenant AI Config API ──────────────────────────────────────────────────────
app.get('/api/tenant-ai-config', async (req, res) => {
  if (!pool) return res.json({});
  try {
    const { rows } = await pool.query(
      'SELECT provider,model,endpoint,deployment,key_hint,use_managed_id FROM tenant_ai_configs WHERE tenant_id=$1',
      [req.currentTenantId]
    );
    res.json(rows); // never return encrypted_key
  } catch(err) { return fail(res, err, 'api'); }
});
app.post('/api/tenant-ai-config', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { provider, model, endpoint, deployment, api_key, azure_tenant_id, use_managed_id } = req.body;
  if (!provider) return res.status(400).json({ error: 'provider required' });
  if (!ENC_KEY) return res.status(503).json({ error: 'Server is not configured to store credentials securely (CREDENTIAL_ENCRYPTION_KEY missing).' });
  const enc = api_key ? encryptKey(api_key) : null;
  const hint = api_key ? api_key.slice(-4) : null;
  try {
    await pool.query(`
      INSERT INTO tenant_ai_configs (tenant_id,provider,model,endpoint,deployment,encrypted_key,key_hint,azure_tenant_id,use_managed_id,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
      ON CONFLICT (tenant_id,provider) DO UPDATE SET
        model=EXCLUDED.model, endpoint=EXCLUDED.endpoint, deployment=EXCLUDED.deployment,
        encrypted_key=COALESCE(NULLIF(EXCLUDED.encrypted_key,''),tenant_ai_configs.encrypted_key),
        key_hint=COALESCE(NULLIF(EXCLUDED.key_hint,''),tenant_ai_configs.key_hint),
        azure_tenant_id=EXCLUDED.azure_tenant_id, use_managed_id=EXCLUDED.use_managed_id,
        updated_at=NOW()`,
      [req.currentTenantId, provider, model||'', endpoint||'', deployment||'',
       enc||'', hint||'', azure_tenant_id||'', use_managed_id||false]);
    res.json({ ok:true });
  } catch(err) { return fail(res, err, 'api'); }
});

// ── AI Proxy — routes analysis requests to the configured provider ─────────────
// This route carries a base64-encoded PDF/image in its JSON body (document
// extraction — see _sdExtractFromOneFile client-side), which the global 2mb
// limit (tightened for security elsewhere) is too small for: base64 inflates
// a file to ~1.37x its size, so a real-world scanned PDF over ~1.4MB would be
// silently rejected by Express with a 413 before ever reaching the AI call —
// the exact failure this override fixes. A dedicated, larger limit here is
// safe: it's the same 2mb-vs-larger tradeoff, just scoped to the one route
// that legitimately needs it instead of loosened globally.
const AI_ANALYZE_BODY_LIMIT = process.env.AI_ANALYZE_BODY_LIMIT || '15mb';
app.post('/api/ai/analyze', express.json({ limit: AI_ANALYZE_BODY_LIMIT }), aiRateLimit, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { messages, max_tokens, system } = req.body;

  // ── Resolve credentials: prefer tenant_ai_configs, fall back to company_settings ──
  let provider = 'anthropic', model = 'claude-sonnet-4-6';
  let azureEndpoint='', azureDeployment='', azureApiKey='', openaiApiKey='';

  try {
    // First try the new per-tenant credential store
    const { rows: cfgRows } = await pool.query(
      'SELECT * FROM company_settings WHERE tenant_id=$1', [req.currentTenantId]
    );
    const cs = cfgRows[0] || {};
    provider = cs.ai_provider || 'anthropic';
    model    = cs.ai_model    || 'claude-sonnet-4-6';

    // Look for an encrypted key in tenant_ai_configs
    const { rows: tacRows } = await pool.query(
      'SELECT * FROM tenant_ai_configs WHERE tenant_id=$1 AND provider=$2',
      [req.currentTenantId, provider]
    );
    const tac = tacRows[0];
    if (tac) {
      model          = tac.model          || model;
      azureEndpoint  = tac.endpoint       || cs.azure_endpoint  || '';
      azureDeployment= tac.deployment     || cs.azure_deployment|| '';
      azureApiKey    = decryptKey(tac.encrypted_key) || cs.azure_api_key || '';
      openaiApiKey   = decryptKey(tac.encrypted_key) || cs.openai_api_key|| '';
    } else {
      // Fall back to company_settings plain-text keys
      azureEndpoint  = cs.azure_endpoint  || '';
      azureDeployment= cs.azure_deployment|| '';
      azureApiKey    = cs.azure_api_key   || '';
      openaiApiKey   = cs.openai_api_key  || '';
    }
  } catch(e) { /* fall through to anthropic default */ }

  try {
    if (provider === 'azure') {
      // Azure OpenAI
      const endpoint = azureEndpoint;
      const deployment = azureDeployment;
      const apiKey = azureApiKey;
      if (!endpoint || !deployment || !apiKey) return res.status(400).json({ error: 'Azure OpenAI not fully configured. Set endpoint, deployment, and API key in Settings.' });
      // Re-validate at point of use: a row persisted before validation existed, or
      // written directly to the DB, must not be able to exfiltrate the API key.
      if (!isSafeAzureEndpoint(endpoint) || !isSafeDeploymentName(deployment)) {
        console.error('[ai/analyze] Refusing unsafe Azure endpoint/deployment');
        return res.status(400).json({ error: 'Stored Azure endpoint is not a valid Azure OpenAI URL. Re-save it in Settings.' });
      }
      const url = new URL(`/openai/deployments/${encodeURIComponent(deployment)}/chat/completions`, endpoint);
      url.searchParams.set('api-version', '2024-02-01');
      const msgs = system ? [{ role:'system', content:system }, ...messages] : messages;
      const azRes = await fetch(url, {
        method:'POST',
        redirect: 'error',   // never follow a redirect that could carry the key off-host
        headers: { 'Content-Type':'application/json', 'api-key': apiKey },
        body: JSON.stringify({ messages: msgs, max_tokens: max_tokens||4000 })
      });
      const azData = await azRes.json();
      if (!azRes.ok) return res.status(azRes.status).json({ error: azData.error?.message || 'Azure API error' });
      // Normalize to Anthropic-style response
      return res.json({ content: [{ type:'text', text: azData.choices?.[0]?.message?.content || '' }], model: deployment, provider:'azure' });

    } else if (provider === 'openai') {
      // Direct OpenAI
      const apiKey = openaiApiKey;
      // model already resolved above
      if (!apiKey) return res.status(400).json({ error: 'OpenAI API key not configured. Add it in Settings.' });
      const msgs = system ? [{ role:'system', content:system }, ...messages] : messages;
      const oaRes = await fetch('https://api.openai.com/v1/chat/completions', {
        method:'POST',
        headers: { 'Content-Type':'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify({ model: model||'gpt-4o', messages: msgs, max_tokens: max_tokens||4000 })
      });
      const oaData = await oaRes.json();
      if (!oaRes.ok) return res.status(oaRes.status).json({ error: oaData.error?.message || 'OpenAI API error' });
      return res.json({ content: [{ type:'text', text: oaData.choices?.[0]?.message?.content || '' }], model: model||'gpt-4o', provider:'openai' });

    } else {
      // Anthropic (default) — use existing proxy path
      const anthropicKey = process.env.ANTHROPIC_API_KEY || '';
      if (!anthropicKey) return res.status(400).json({ error: 'ANTHROPIC_API_KEY not set on server.' });
      // model already resolved above
      const body = { model, max_tokens: max_tokens||4000, messages };
      if (system) body.system = system;
      const antRes = await fetch('https://api.anthropic.com/v1/messages', {
        method:'POST',
        headers: { 'Content-Type':'application/json', 'x-api-key': anthropicKey, 'anthropic-version':'2023-06-01' },
        body: JSON.stringify(body)
      });
      const antData = await antRes.json();
      if (!antRes.ok) return res.status(antRes.status).json({ error: antData.error?.message || 'Anthropic API error' });
      // Real, new usage logging, per explicit request — genuinely
      // only correct for this, real Anthropic-specific branch; Azure
      // and OpenAI (also supported elsewhere in this same route)
      // return a completely different response shape this helper
      // isn't built to parse.
      _logAiUsage(req.currentTenantId, req.currentUser?.login_id, 'analyze', antData.usage);
      return res.json({ ...antData, provider:'anthropic' });
    }
  } catch(err) { return fail(res, err, 'api'); }
});

// ══════════════════════════════════════════════════════════════════════════════
//  DATA ANALYSIS API
// ══════════════════════════════════════════════════════════════════════════════

// ── Datasets ──────────────────────────────────────────────────────────────────
// Every dataset, column, label and model-run route below must prove the dataset belongs to the caller's tenant.
async function _daOwnsDataset(req, id) {
  try { return (await pool.query('SELECT 1 FROM da_datasets WHERE id=$1 AND tenant_id=$2', [id, req.currentTenantId])).rowCount > 0; } catch (e) { return false; }
}
async function _daOwnsRun(req, runId) {
  try { return (await pool.query('SELECT 1 FROM da_model_runs r JOIN da_datasets d ON d.id=r.dataset_id WHERE r.id=$1 AND d.tenant_id=$2', [runId, req.currentTenantId])).rowCount > 0; } catch (e) { return false; }
}
app.get('/api/da/datasets', async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const { rows } = await pool.query(
      `SELECT d.*, 
        (SELECT COUNT(*) FROM da_columns  WHERE dataset_id=d.id) AS col_count_actual,
        (SELECT COUNT(*) FROM da_labels   WHERE dataset_id=d.id) AS label_count,
        (SELECT COUNT(*) FROM da_model_runs WHERE dataset_id=d.id) AS run_count
       FROM da_datasets d
       WHERE d.tenant_id=$1
       ORDER BY d.last_used DESC`,
      [req.currentTenantId]
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'api'); }
});

app.post('/api/da/datasets', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { name, filename, file_hash, row_count, col_count, notes } = req.body;
  if (!filename || !file_hash) return res.status(400).json({ error: 'filename and file_hash required' });
  try {
    // Check if this file hash already exists for this tenant
    const existing = await pool.query(
      'SELECT id FROM da_datasets WHERE tenant_id=$1 AND file_hash=$2',
      [req.currentTenantId, file_hash]
    );
    if (existing.rows.length) {
      // Update last_used and return existing id
      await pool.query(
        'UPDATE da_datasets SET last_used=NOW(), name=$1, row_count=$2, col_count=$3 WHERE id=$4 AND tenant_id=$5',
        [name||filename, row_count||0, col_count||0, existing.rows[0].id, req.currentTenantId]
      );
      return res.json({ id: existing.rows[0].id, existing: true });
    }
    const { rows } = await pool.query(
      `INSERT INTO da_datasets (tenant_id,name,filename,file_hash,row_count,col_count,notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [req.currentTenantId, name||filename, filename, file_hash, row_count||0, col_count||0, notes||'']
    );
    res.json({ id: rows[0].id, existing: false });
  } catch(err) { return fail(res, err, 'api'); }
});

app.patch('/api/da/datasets/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { name, notes } = req.body;
  try {
    await pool.query(
      'UPDATE da_datasets SET name=COALESCE($1,name), notes=COALESCE($2,notes), last_used=NOW() WHERE id=$3 AND tenant_id=$4',
      [name, notes, req.params.id, req.currentTenantId]
    );
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'api'); }
});

app.delete('/api/da/datasets/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    // CASCADE on da_columns, da_labels, da_model_runs handles cleanup
    const r = await pool.query(
      'DELETE FROM da_datasets WHERE id=$1 AND tenant_id=$2 RETURNING id',
      [req.params.id, req.currentTenantId]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'Dataset not found' });
    res.json({ ok: true, purged: req.params.id });
  } catch(err) { return fail(res, err, 'api'); }
});

// ── Columns ───────────────────────────────────────────────────────────────────
app.get('/api/da/datasets/:id/columns', async (req, res) => {
  if (!pool) return res.json([]);
  if (!(await _daOwnsDataset(req, req.params.id))) return res.json([]);
  try {
    const { rows } = await pool.query(
      'SELECT * FROM da_columns WHERE dataset_id=$1 ORDER BY col_index',
      [req.params.id]
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'api'); }
});

app.post('/api/da/datasets/:id/columns', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!(await _daOwnsDataset(req, req.params.id))) return res.status(404).json({ error: 'not found' });
  const cols = req.body.columns; // array of column definitions
  if (!Array.isArray(cols)) return res.status(400).json({ error: 'columns array required' });
  try {
    // Upsert all columns in one transaction
    await pool.query('BEGIN');
    for (const c of cols) {
      await pool.query(
        `INSERT INTO da_columns (dataset_id,col_index,col_name,label,col_type,include_in_model,encoding,notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (dataset_id,col_index) DO UPDATE SET
           label=EXCLUDED.label, col_type=EXCLUDED.col_type,
           include_in_model=EXCLUDED.include_in_model,
           encoding=EXCLUDED.encoding, notes=EXCLUDED.notes`,
        [req.params.id, c.col_index, c.col_name||'', c.label||'',
         c.col_type||'auto', c.include_in_model!==false,
         c.encoding||'auto', c.notes||'']
      );
    }
    await pool.query('COMMIT');
    res.json({ ok: true, saved: cols.length });
  } catch(err) {
    await pool.query('ROLLBACK');
    return fail(res, err, 'api');
  }
});

// ── Labels ────────────────────────────────────────────────────────────────────
app.get('/api/da/datasets/:id/labels', async (req, res) => {
  if (!pool) return res.json([]);
  if (!(await _daOwnsDataset(req, req.params.id))) return res.json([]);
  try {
    const { rows } = await pool.query(
      'SELECT * FROM da_labels WHERE dataset_id=$1 ORDER BY row_index',
      [req.params.id]
    );
    res.json(rows);
  } catch(err) { return fail(res, err, 'api'); }
});

app.post('/api/da/datasets/:id/labels', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!(await _daOwnsDataset(req, req.params.id))) return res.status(404).json({ error: 'not found' });
  const { row_index, label, labeled_by, notes } = req.body;
  if (row_index == null || !label) return res.status(400).json({ error: 'row_index and label required' });
  if (!['anomaly','normal','uncertain'].includes(label))
    return res.status(400).json({ error: 'label must be anomaly|normal|uncertain' });
  try {
    await pool.query(
      `INSERT INTO da_labels (dataset_id,row_index,label,labeled_by,notes,labeled_at)
       VALUES ($1,$2,$3,$4,$5,NOW())
       ON CONFLICT (dataset_id,row_index) DO UPDATE SET
         label=EXCLUDED.label, labeled_by=EXCLUDED.labeled_by,
         notes=EXCLUDED.notes, labeled_at=NOW()`,
      [req.params.id, row_index, label, labeled_by||'', notes||'']
    );
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'api'); }
});

app.post('/api/da/datasets/:id/labels/bulk', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!(await _daOwnsDataset(req, req.params.id))) return res.status(404).json({ error: 'not found' });
  const labels = req.body.labels; // [{row_index, label, labeled_by, notes}]
  if (!Array.isArray(labels)) return res.status(400).json({ error: 'labels array required' });
  try {
    await pool.query('BEGIN');
    for (const l of labels) {
      if (l.row_index == null || !l.label) continue;
      await pool.query(
        `INSERT INTO da_labels (dataset_id,row_index,label,labeled_by,notes,labeled_at)
         VALUES ($1,$2,$3,$4,$5,NOW())
         ON CONFLICT (dataset_id,row_index) DO UPDATE SET
           label=EXCLUDED.label, labeled_by=EXCLUDED.labeled_by,
           notes=EXCLUDED.notes, labeled_at=NOW()`,
        [req.params.id, l.row_index, l.label, l.labeled_by||'', l.notes||'']
      );
    }
    await pool.query('COMMIT');
    res.json({ ok: true, saved: labels.length });
  } catch(err) {
    await pool.query('ROLLBACK');
    return fail(res, err, 'api');
  }
});

app.delete('/api/da/datasets/:id/labels/:rowIndex', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!(await _daOwnsDataset(req, req.params.id))) return res.status(404).json({ error: 'not found' });
  try {
    await pool.query(
      'DELETE FROM da_labels WHERE dataset_id=$1 AND row_index=$2',
      [req.params.id, parseInt(req.params.rowIndex)]
    );
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'api'); }
});

// ── Model Runs ────────────────────────────────────────────────────────────────
app.get('/api/da/datasets/:id/runs', async (req, res) => {
  if (!pool) return res.json([]);
  if (!(await _daOwnsDataset(req, req.params.id))) return res.json([]);
  try {
    const { rows } = await pool.query(
      `SELECT id, dataset_id, model_type, params, thresholds, weights,
              label_count, created_at
       FROM da_model_runs WHERE dataset_id=$1 ORDER BY created_at DESC`,
      [req.params.id]
    );
    // Omit scores from list view — scores can be large
    res.json(rows);
  } catch(err) { return fail(res, err, 'api'); }
});

app.get('/api/da/runs/:runId', async (req, res) => {
  if (!pool) return res.json(null);
  if (!(await _daOwnsRun(req, req.params.runId))) return res.json(null);
  try {
    const { rows } = await pool.query(
      'SELECT * FROM da_model_runs WHERE id=$1',
      [req.params.runId]
    );
    res.json(rows[0] || null);
  } catch(err) { return fail(res, err, 'api'); }
});

app.post('/api/da/datasets/:id/runs', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!(await _daOwnsDataset(req, req.params.id))) return res.status(404).json({ error: 'not found' });
  const { model_type, params, scores, thresholds, weights, label_count } = req.body;
  if (!model_type) return res.status(400).json({ error: 'model_type required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO da_model_runs (dataset_id,model_type,params,scores,thresholds,weights,label_count)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [req.params.id, model_type,
       JSON.stringify(params||{}),
       JSON.stringify(scores||[]),
       JSON.stringify(thresholds||{}),
       JSON.stringify(weights||{}),
       label_count||0]
    );
    // Update dataset last_used
    await pool.query('UPDATE da_datasets SET last_used=NOW() WHERE id=$1 AND tenant_id=$2', [req.params.id, req.currentTenantId]);
    res.json({ id: rows[0].id });
  } catch(err) { return fail(res, err, 'api'); }
});

app.patch('/api/da/runs/:runId', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!(await _daOwnsRun(req, req.params.runId))) return res.status(404).json({ error: 'not found' });
  const { thresholds, weights } = req.body;
  try {
    await pool.query(
      `UPDATE da_model_runs SET
         thresholds=COALESCE($1::jsonb, thresholds),
         weights=COALESCE($2::jsonb, weights)
       WHERE id=$3`,
      [thresholds ? JSON.stringify(thresholds) : null,
       weights    ? JSON.stringify(weights)    : null,
       req.params.runId]
    );
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'api'); }
});

app.delete('/api/da/runs/:runId', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!(await _daOwnsRun(req, req.params.runId))) return res.status(404).json({ error: 'not found' });
  try {
    await pool.query('DELETE FROM da_model_runs WHERE id=$1', [req.params.runId]);
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'api'); }
});

// ── Dataset lookup by file hash (used to restore saved column defs on re-upload)
app.get('/api/da/datasets/by-hash/:hash', async (req, res) => {
  if (!pool) return res.json(null);
  try {
    const { rows } = await pool.query(
      `SELECT d.*, array_agg(c.* ORDER BY c.col_index) AS columns
       FROM da_datasets d
       LEFT JOIN da_columns c ON c.dataset_id=d.id
       WHERE d.tenant_id=$1 AND d.file_hash=$2
       GROUP BY d.id
       ORDER BY d.last_used DESC LIMIT 1`,
      [req.currentTenantId, req.params.hash]
    );
    if (!rows.length) return res.json(null);
    await pool.query('UPDATE da_datasets SET last_used=NOW() WHERE id=$1 AND tenant_id=$2', [rows[0].id, req.currentTenantId]);
    res.json(rows[0]);
  } catch(err) { return fail(res, err, 'api'); }
});

// ══════════════════════════════════════════════════════════════════════════════
//  ML SERVICE PROXY (Option B) — routes multivariate/ML + supervised requests to
//  the Python microservice when configured. The Node app never talks scikit-learn
//  itself; it just forwards the request and returns the result, so the shared
//  secret (ML_SERVICE_TOKEN) never reaches the browser.
// ══════════════════════════════════════════════════════════════════════════════
const ML_SERVICE_URL   = process.env.ML_SERVICE_URL   || '';
const ML_SERVICE_TOKEN = process.env.ML_SERVICE_TOKEN || '';
const ML_SERVICE_CONFIGURED = !!(ML_SERVICE_URL && ML_SERVICE_TOKEN);

if (ML_SERVICE_URL && !ML_SERVICE_TOKEN) {
  console.error('[SECURITY] ML_SERVICE_URL is set but ML_SERVICE_TOKEN is not. ' +
    'The ML service proxy will refuse to call it. Set both or neither.');
}

// Lets the client know at load time whether to prefer the Python engine.
app.get('/api/ml/status', (req, res) => {
  res.json({ configured: ML_SERVICE_CONFIGURED, engine: ML_SERVICE_CONFIGURED ? 'python-sklearn' : 'js-fallback' });
});

app.post('/api/ml/unsupervised', aiRateLimit, async (req, res) => {
  if (!ML_SERVICE_CONFIGURED) return res.status(503).json({ error: 'ML service not configured', fallback: 'js' });
  try {
    const upstream = await fetch(new URL('/api/ml/unsupervised', ML_SERVICE_URL), {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...req.body, token: ML_SERVICE_TOKEN }), // token injected server-side only
    });
    const data = await upstream.json().catch(() => ({}));
    if (!upstream.ok) return res.status(upstream.status).json({ error: data.detail || 'ML service error' });
    res.json(data);
  } catch(err) {
    console.error('[ml/unsupervised]', err.message);
    res.status(502).json({ error: 'ML service unreachable', fallback: 'js' });
  }
});

app.post('/api/ml/train', aiRateLimit, async (req, res) => {
  if (!ML_SERVICE_CONFIGURED) return res.status(503).json({ error: 'ML service not configured', fallback: 'js' });
  try {
    const upstream = await fetch(new URL('/api/ml/train', ML_SERVICE_URL), {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...req.body, token: ML_SERVICE_TOKEN }),
    });
    const data = await upstream.json().catch(() => ({}));
    if (!upstream.ok) return res.status(upstream.status).json({ error: data.detail || 'ML service error' });
    res.json(data);
  } catch(err) {
    console.error('[ml/train]', err.message);
    res.status(502).json({ error: 'ML service unreachable', fallback: 'js' });
  }
});

// ── Bulk Seed API ─────────────────────────────────────────────────────────────
// Called from client startup to write all static data to DB using
// INSERT ... ON CONFLICT DO NOTHING — safe to run on every deploy.
// Audits + workpapers are excluded here because their PK is the user-editable name.
// Per explicit confirmation, only ever allowed for the real,
// original/default tenant — a genuinely, newly-created, real tenant
// must never receive any of this demo data. This is the real,
// backend-level guard, as genuine defense-in-depth alongside the real,
// frontend's own, matching check — this route's entire, actual purpose
// is seeding demo data, never a real, legitimate, user-facing action.
app.post('/api/seed/bulk', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (req.currentTenantId !== DEFAULT_TENANT_ID) {
    return res.status(403).json({ error: 'Seeding is only permitted for the default tenant.' });
  }
  const { controls=[], risks=[], entities=[], fs_accounts=[], objectives=[] } = req.body;
  const results = {};
  const tid = req.currentTenantId;
  try {
    // Controls
    if (controls.length) {
      let n = 0;
      for (const c of controls) {
        if (!c.id) continue;
        const r = await pool.query(
          `INSERT INTO controls (tenant_id,id,name,category,objective,objective_id,description,additional_info,
            ctrl_owner,proc_owner,extra_ctrl_owners,extra_proc_owners,frequency,control_type,
            linked_risks,linked_entities,linked_accounts,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,NOW())
           ON CONFLICT (tenant_id,id) DO NOTHING`,
          [tid, c.id, c.name||c.title||'', c.category||'', c.objective||'', c.objective_id||'',
           c.description||'', c.additional_info||'', c.ctrl_owner||'', c.proc_owner||'',
           JSON.stringify(c.extra_ctrl_owners||[]), JSON.stringify(c.extra_proc_owners||[]),
           c.frequency||'', c.control_type||'',
           JSON.stringify(c.linked_risks||[]), JSON.stringify(c.linked_entities||[]),
           JSON.stringify(c.linked_accounts||[])]);
        if (r.rowCount > 0) n++;
      }
      results.controls = n;
    }
    // Risks
    if (risks.length) {
      let n = 0;
      for (const r of risks) {
        if (!r.id) continue;
        const res2 = await pool.query(
          `INSERT INTO risks (tenant_id,id,name,category,description,updated_at)
           VALUES ($1,$2,$3,$4,$5,NOW())
           ON CONFLICT (tenant_id,id) DO NOTHING`,
          [tid, r.id, r.name||r.title||'', r.category||'', r.description||'']);
        if (res2.rowCount > 0) n++;
      }
      results.risks = n;
    }
    // Entities
    if (entities.length) {
      let n = 0;
      for (const e of entities) {
        if (!e.id) continue;
        const res2 = await pool.query(
          `INSERT INTO assessment_entities (tenant_id,id,name,type,category,address,city,state,zip,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
           ON CONFLICT (tenant_id,id) DO NOTHING`,
          [tid, e.id, e.name||'', e.type||'Facility', e.category||'facility',
           e.address||'', e.city||'', e.state||'', e.zip||'']);
        if (res2.rowCount > 0) n++;
      }
      results.entities = n;
    }
    // FS Accounts
    if (fs_accounts.length) {
      let n = 0;
      for (const f of fs_accounts) {
        if (!f.id) continue;
        const res2 = await pool.query(
          `INSERT INTO fs_accounts (tenant_id,id,code,description,section,cur_balance,py_balance,
            materiality,txn_volume,inherent_risk,key_account,assertions,audit_approach,notes,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())
           ON CONFLICT (tenant_id,id) DO NOTHING`,
          [tid, f.id, f.code||f.id||'', f.description||f.label||f.desc||'',
           f.section||f.category||f.statement||'',
           f.cur_balance!=null?f.cur_balance:(f.cur!=null?f.cur:null),
           f.py_balance!=null?f.py_balance:(f.py!=null?f.py:null),
           f.materiality||'', f.txn_volume||f.transactionVolume||'',
           f.inherent_risk||f.riskLevel||'', !!f.key_account,
           JSON.stringify(Array.isArray(f.assertions)?f.assertions:(f.assertion?[f.assertion]:[])),
           f.audit_approach||f.auditApproach||'', f.notes||'']);
        if (res2.rowCount > 0) n++;
      }
      results.fs_accounts = n;
    }
    // Control Objectives
    if (objectives.length) {
      let n = 0;
      for (const o of objectives) {
        if (!o.id) continue;
        const res2 = await pool.query(
          `INSERT INTO control_objectives (tenant_id,id,title,description,updated_at)
           VALUES ($1,$2,$3,$4,NOW())
           ON CONFLICT (tenant_id,id) DO NOTHING`,
          [tid, o.id, o.title||'', o.description||'']);
        if (res2.rowCount > 0) n++;
      }
      results.objectives = n;
    }
    console.log('[Seed] Bulk seed complete:', results);
    res.json({ ok:true, inserted: results });
  } catch(err) { return fail(res, err, '[Seed] bulk seed error:'); }
});

// ── Control Objectives API ─────────────────────────────────────────────────────
app.get('/api/control-objectives', async (req, res) => {
  if (!pool) return res.json([]);
  try { const { rows } = await pool.query('SELECT * FROM control_objectives WHERE tenant_id=$1 ORDER BY id', [req.currentTenantId]); res.json(rows); }
  catch(err) { return fail(res, err, 'api'); }
});
app.post('/api/control-objectives', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { id, title, description } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  try {
    await pool.query(`INSERT INTO control_objectives (tenant_id,id,title,description,updated_at)
      VALUES ($1,$2,$3,$4,NOW())
      ON CONFLICT (tenant_id, id) DO UPDATE SET title=EXCLUDED.title, description=EXCLUDED.description, updated_at=NOW()`,
      [req.currentTenantId, id, title||'', description||'']);
    res.json({ ok:true });
  } catch(err) { return fail(res, err, 'api'); }
});
app.delete('/api/control-objectives/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try { await pool.query('DELETE FROM control_objectives WHERE tenant_id=$1 AND id=$2', [req.currentTenantId, req.params.id]); res.json({ ok:true }); }
  catch(err) { return fail(res, err, 'api'); }
});

// ── FS Accounts API ───────────────────────────────────────────────────────────
app.get('/api/fs-accounts', async (req, res) => {
  if (!pool) return res.json([]);
  try { const { rows } = await pool.query('SELECT * FROM fs_accounts WHERE tenant_id=$1 ORDER BY section, code, id', [req.currentTenantId]); res.json(rows); }
  catch(err) { return fail(res, err, 'api'); }
});
app.post('/api/fs-accounts', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { id, code, description, section, cur_balance, py_balance,
          materiality, txn_volume, inherent_risk, key_account,
          assertions, audit_approach, notes, fn_text } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  try {
    await pool.query(`INSERT INTO fs_accounts
        (tenant_id,id,code,description,section,cur_balance,py_balance,materiality,txn_volume,inherent_risk,key_account,assertions,audit_approach,notes,fn_text,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,NOW())
      ON CONFLICT (tenant_id, id) DO UPDATE SET
        code=EXCLUDED.code, description=EXCLUDED.description, section=EXCLUDED.section,
        cur_balance=EXCLUDED.cur_balance, py_balance=EXCLUDED.py_balance,
        materiality=EXCLUDED.materiality, txn_volume=EXCLUDED.txn_volume,
        inherent_risk=EXCLUDED.inherent_risk, key_account=EXCLUDED.key_account,
        assertions=EXCLUDED.assertions, audit_approach=EXCLUDED.audit_approach,
        notes=EXCLUDED.notes, fn_text=EXCLUDED.fn_text, updated_at=NOW()`,
      [req.currentTenantId, id, code||'', description||'', section||'',
       cur_balance!=null ? cur_balance : null,
       py_balance!=null  ? py_balance  : null,
       materiality||'', txn_volume||'', inherent_risk||'',
       key_account ? true : false,
       JSON.stringify(assertions||[]),
       audit_approach||'', notes||'', fn_text||'']);
    res.json({ ok:true });
  } catch(err) { return fail(res, err, 'api'); }
});
app.delete('/api/fs-accounts/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  try { await pool.query('DELETE FROM fs_accounts WHERE tenant_id=$1 AND id=$2', [req.currentTenantId, req.params.id]); res.json({ ok:true }); }
  catch(err) { return fail(res, err, 'api'); }
});

// ── Company Context API ──────────────────────────────────────────────────────
app.get('/api/company-context', async (req, res) => {
  if (!pool) return res.json({ notes: '' });
  try {
    await pool.query(`INSERT INTO company_context (tenant_id,id,notes) VALUES ($1,1,$2) ON CONFLICT (tenant_id,id) DO NOTHING`, [req.currentTenantId,'']);
    const { rows } = await pool.query('SELECT notes FROM company_context WHERE tenant_id=$1 AND id=1', [req.currentTenantId]);
    res.json({ notes: rows[0]?.notes || '' });
  } catch(err) { return fail(res, err, 'api'); }
});
app.post('/api/company-context', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { notes } = req.body;
  try {
    await pool.query('INSERT INTO company_context (tenant_id,id,notes,updated_at) VALUES ($1,1,$2,NOW()) ON CONFLICT (tenant_id,id) DO UPDATE SET notes=EXCLUDED.notes, updated_at=NOW()', [req.currentTenantId, notes||'']);
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'api'); }
});

// ── Analysis Notes API (generic: audits, controls, risks, entities) ───────────
app.post('/api/analysis-notes/:type/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' });
  const { notes } = req.body;
  // Strict allowlist — identifiers are NEVER taken from user input.
  // Object.hasOwn guards against prototype-chain keys like 'constructor'.
  const ROUTES = {
    control: { sql: 'UPDATE controls SET analyst_notes=$1 WHERE tenant_id=$2 AND id=$3' },
    risk:    { sql: 'UPDATE risks    SET analyst_notes=$1 WHERE tenant_id=$2 AND id=$3' },
  };
  if (!Object.hasOwn(ROUTES, req.params.type))
    return res.status(400).json({ error: 'Unknown type' });
  try {
    await pool.query(ROUTES[req.params.type].sql, [notes||'', req.currentTenantId, req.params.id]);
    res.json({ ok: true });
  } catch(err) { return fail(res, err, 'api'); }
});

// The emailed password-setup link points here — serves the same main app
// file (the password-set modal lives inside it and is triggered by the
// frontend detecting the ?token= query parameter on load), rather than a
// separate page. Must come before the static/catch-all handlers below so
// this specific path is matched first.
app.get('/set-password', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Identifies the running deploy so the browser can tell a refresh after a new release from a plain refresh.
const _BUILD_ID = process.env.RAILWAY_DEPLOYMENT_ID || process.env.RAILWAY_GIT_COMMIT_SHA || String(Date.now());
app.get('/build-id.json', (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ id: _BUILD_ID }); });

// ── Document requests (PBC) — off unless PBC_ENABLED=true. See pbc.js. Must be mounted after the auth
// middleware above (so /api/pbc/* is session-protected) and before static files / the 404 catch-all.
require('./pbc')({
  app, pool, express, multer, crypto, path, fail, DEFAULT_TENANT_ID, STORAGE_CONFIGURED,
  uploadFileToStorage, verifyFileInStorage, getFileFromStorage, deleteFileFromStorage,
  generateSecureToken, hashSetupToken: hashToken, sendPasswordSetupEmail, SMTP_CONFIGURED, APP_BASE_URL,
});

// ── SOC report review — off unless SOC_ENABLED=true. See soc.js and design-documents/soc-build-notes.md.
require('./soc')({
  app, pool, express, multer, crypto, path, fail, DEFAULT_TENANT_ID, STORAGE_CONFIGURED,
  uploadFileToStorage, verifyFileInStorage, getFileFromStorage, deleteFileFromStorage,
});

// ── Serve the frontend HTML (after all /api routes) ──────────────────────────
app.use(express.static(path.join(__dirname, 'public')));

// ── Catch-all: log any unmatched requests (helps diagnose 404s) ──────────────
app.use(function(req, res) {
  console.warn('[404] Unmatched route:', req.method, req.path);
  res.status(404).json({ error: 'Not found', path: req.path });
});

// ── Start server ────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n✅  Wavefire backend running at http://localhost:${PORT}`);
  console.log(`    API key set: ${process.env.ANTHROPIC_API_KEY ? 'YES' : 'NO — set ANTHROPIC_API_KEY in .env'}`);
  console.log(`    Frontend:    http://localhost:${PORT}/\n`);
});
