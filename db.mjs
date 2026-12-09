import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { decide } from './match.mjs';

const derive = promisify(scrypt);
export const hashSecret = value => createHash('sha256').update(value).digest('hex');
export const secret = () => randomBytes(32).toString('base64url');

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + (await derive(password, salt, 64)).toString('hex');
}

export async function checkPassword(password, stored) {
  const [salt, key] = (stored || '00000000000000000000000000000000:' + '00'.repeat(64)).split(':');
  const computed = await derive(password, salt, 64);
  return timingSafeEqual(computed, Buffer.from(key, 'hex')) && Boolean(stored);
}

export function database(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA foreign_keys=ON;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL, login TEXT NOT NULL UNIQUE, password TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS devices (
      hash TEXT PRIMARY KEY, session_hash TEXT NOT NULL REFERENCES sessions(hash) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id), client_id TEXT, created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mobile_sessions (
      hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
      expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS posts (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), platform TEXT NOT NULL,
      external_id TEXT NOT NULL, url TEXT NOT NULL, view_url TEXT, title TEXT NOT NULL,
      kind TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'media',
      state TEXT NOT NULL DEFAULT 'queued', error TEXT, attempts INTEGER NOT NULL DEFAULT 0,
      available INTEGER NOT NULL, lease INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL,
      assets TEXT, extraction TEXT, revision INTEGER NOT NULL DEFAULT 0,
      screening TEXT NOT NULL DEFAULT 'pending', UNIQUE(user_id,platform,external_id)
    );
    CREATE INDEX IF NOT EXISTS post_queue ON posts(state,available,lease);
    CREATE TABLE IF NOT EXISTS authors (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
      platform TEXT NOT NULL, external_id TEXT NOT NULL, name TEXT NOT NULL,
      avatar TEXT NOT NULL, profile_url TEXT NOT NULL,
      UNIQUE(user_id,platform,external_id)
    );
    CREATE TABLE IF NOT EXISTS batches (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), platform TEXT NOT NULL,
      source TEXT NOT NULL, verified TEXT NOT NULL, received INTEGER NOT NULL, count INTEGER NOT NULL,
      client_batch TEXT NOT NULL, deleted_at INTEGER, author_id TEXT REFERENCES authors(id),
      screening_state TEXT NOT NULL DEFAULT 'waiting', UNIQUE(user_id,client_batch)
    );
    CREATE TABLE IF NOT EXISTS batch_posts (
      batch_id TEXT NOT NULL REFERENCES batches(id), post_id TEXT NOT NULL REFERENCES posts(id),
      PRIMARY KEY(batch_id,post_id)
    );
    CREATE INDEX IF NOT EXISTS batch_posts_post ON batch_posts(post_id,batch_id);
    CREATE TABLE IF NOT EXISTS sightings (
      id TEXT PRIMARY KEY, post_id TEXT NOT NULL REFERENCES posts(id),
      source_name TEXT NOT NULL, signals TEXT NOT NULL, state TEXT NOT NULL,
      selected TEXT, options TEXT NOT NULL, agent_pending INTEGER NOT NULL DEFAULT 0,
      agent_lease INTEGER NOT NULL DEFAULT 0, agent_attempts INTEGER NOT NULL DEFAULT 0,
      agent_retry_at INTEGER NOT NULL DEFAULT 0, UNIQUE(post_id,source_name,signals)
    );
    CREATE TABLE IF NOT EXISTS browser_material (
      post_id TEXT PRIMARY KEY REFERENCES posts(id), state TEXT NOT NULL,
      deadline INTEGER NOT NULL, updated INTEGER NOT NULL, lease INTEGER NOT NULL DEFAULT 0,
      snapshot TEXT, assets TEXT, claim_id TEXT
    );
    CREATE INDEX IF NOT EXISTS browser_material_queue ON browser_material(state,lease,updated);
    CREATE TABLE IF NOT EXISTS paid_calls (
      post_id TEXT NOT NULL REFERENCES posts(id), operation TEXT NOT NULL, uuid TEXT NOT NULL UNIQUE,
      reserved INTEGER NOT NULL, billed INTEGER, created INTEGER NOT NULL, outcome TEXT NOT NULL,
      payload TEXT, last_error TEXT, PRIMARY KEY(post_id,operation)
    );
  `);
  transaction(db,()=>{
    if (!db.prepare('PRAGMA table_info(browser_material)').all().some(column=>column.name==='claim_id')) {
      db.exec('ALTER TABLE browser_material ADD COLUMN claim_id TEXT');
    }
    if (!db.prepare('PRAGMA table_info(paid_calls)').all().some(column=>column.name==='last_error')) {
      db.exec('ALTER TABLE paid_calls ADD COLUMN last_error TEXT');
    }
    if (!db.prepare('PRAGMA table_info(posts)').all().some(column=>column.name==='revision')) {
      db.exec('ALTER TABLE posts ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
    }
    if (!db.prepare('PRAGMA table_info(batches)').all().some(column=>column.name==='deleted_at')) {
      db.exec('ALTER TABLE batches ADD COLUMN deleted_at INTEGER');
    }
    if (!db.prepare('PRAGMA table_info(posts)').all().some(column=>column.name==='screening')) {
      db.exec("ALTER TABLE posts ADD COLUMN screening TEXT NOT NULL DEFAULT 'pending'");
    }
    if (!db.prepare('PRAGMA table_info(batches)').all().some(column=>column.name==='screening_state')) {
      db.exec("ALTER TABLE batches ADD COLUMN screening_state TEXT NOT NULL DEFAULT 'waiting'");
    }
    if (!db.prepare('PRAGMA table_info(batches)').all().some(column=>column.name==='author_id')) {
      db.exec('ALTER TABLE batches ADD COLUMN author_id TEXT REFERENCES authors(id)');
    }
    db.exec('CREATE INDEX IF NOT EXISTS batches_author ON batches(author_id) WHERE deleted_at IS NULL');
    const sightingColumns=db.prepare('PRAGMA table_info(sightings)').all().map(column=>column.name);
    if (!sightingColumns.includes('agent_pending')) db.exec('ALTER TABLE sightings ADD COLUMN agent_pending INTEGER NOT NULL DEFAULT 0');
    if (!sightingColumns.includes('agent_lease')) db.exec('ALTER TABLE sightings ADD COLUMN agent_lease INTEGER NOT NULL DEFAULT 0');
    if (!sightingColumns.includes('agent_attempts')) db.exec('ALTER TABLE sightings ADD COLUMN agent_attempts INTEGER NOT NULL DEFAULT 0');
    if (!sightingColumns.includes('agent_retry_at')) db.exec('ALTER TABLE sightings ADD COLUMN agent_retry_at INTEGER NOT NULL DEFAULT 0');
    const apply=db.prepare("UPDATE sightings SET state=?,selected=?,options=? WHERE id=? AND state='review' AND selected IS NULL");
    for (const row of db.prepare("SELECT id,source_name,signals,options FROM sightings WHERE state='review' AND selected IS NULL").all()) {
      const result=decide({name:row.source_name,...JSON.parse(row.signals)},JSON.parse(row.options));
      apply.run(result.selected?'review':'unmatched',result.selected?JSON.stringify(result.selected):null,JSON.stringify(result.options),row.id);
    }
  });
  return db;
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function recoverInterruptedWork(db) {
  return transaction(db,()=>({
    material:db.prepare("UPDATE browser_material SET lease=0,claim_id=NULL WHERE state='received' AND claim_id IS NOT NULL").run().changes,
    analysis:db.prepare("UPDATE posts SET lease=0 WHERE state='queued' AND lease>0").run().changes,
    poi:db.prepare(`UPDATE sightings SET agent_lease=0,agent_pending=CASE WHEN agent_pending=0 THEN 2 ELSE agent_pending END
      WHERE state='unmatched' AND agent_lease>0`).run().changes,
  }));
}

export function beginSession(db, user) {
  const token = secret();
  const expires = Date.now() + 30 * 86400_000;
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(hashSecret(token), user.id, expires);
  return token;
}

export function saveBatch(db, userId, batch) {
  return transaction(db, () => {
    const existing = db.prepare('SELECT id,count,deleted_at FROM batches WHERE user_id=? AND client_batch=?').get(userId,batch.clientBatch);
    if (existing) return { id:existing.id,count:existing.count,duplicate:true,...(existing.deleted_at!==null&&{deleted:true}) };
    const id = randomUUID();
    const now = Date.now();
    const author = batch.author;
    const authorId = author ? db.prepare(`
      INSERT INTO authors(id,user_id,platform,external_id,name,avatar,profile_url)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(user_id,platform,external_id) DO UPDATE SET
        name=coalesce(nullif(excluded.name,''),authors.name),
        avatar=coalesce(nullif(excluded.avatar,''),authors.avatar),
        profile_url=CASE WHEN instr(excluded.profile_url,'?')>0 THEN excluded.profile_url ELSE authors.profile_url END
      RETURNING id
    `).get(randomUUID(),userId,batch.platform,author.id,author.name,author.avatar,author.url).id : null;
    db.prepare(`INSERT INTO batches(id,user_id,platform,source,verified,received,count,client_batch,author_id)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(id,userId,batch.platform,batch.source,JSON.stringify(batch.verification),now,
      batch.items.length,batch.clientBatch,authorId);
    const upsert = db.prepare(`
      INSERT INTO posts(id,user_id,platform,external_id,url,view_url,title,kind,available,updated)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(user_id,platform,external_id) DO UPDATE SET
        view_url=coalesce(excluded.view_url,posts.view_url),
        title=CASE WHEN excluded.title<>'' THEN excluded.title ELSE posts.title END,
        kind=CASE WHEN excluded.kind<>'unknown' THEN excluded.kind ELSE posts.kind END,
        state=CASE WHEN posts.state IN ('failed','cancelled') THEN 'queued' ELSE posts.state END,
        available=CASE WHEN posts.state IN ('queued','failed','cancelled') THEN excluded.available ELSE posts.available END,
        attempts=CASE WHEN posts.state IN ('failed','cancelled') THEN 0 ELSE posts.attempts END,
        error=CASE WHEN posts.state IN ('failed','cancelled') THEN null ELSE posts.error END,
        updated=excluded.updated
      RETURNING id
    `);
    const attach = db.prepare('INSERT INTO batch_posts VALUES (?,?)');
    for (const post of batch.items) {
      const row = upsert.get(randomUUID(), userId, batch.platform, post.id, post.url, post.viewUrl ?? null,
        post.title, post.kind, now, now);
      attach.run(id, row.id);
    }
    return { id, count: batch.items.length, duplicate: false };
  });
}

export function deleteBatch(db,userId,batchId) {
  return transaction(db,()=>{
    const now=Date.now();
    const batch=db.prepare('UPDATE batches SET deleted_at=? WHERE id=? AND user_id=? AND deleted_at IS NULL')
      .run(now,batchId,userId);
    if (!batch.changes) return false;
    db.prepare(`UPDATE posts SET state='cancelled',lease=0,revision=revision+1,updated=?
      WHERE user_id=? AND state IN ('queued','failed')
        AND id IN (SELECT post_id FROM batch_posts WHERE batch_id=?)
        AND NOT EXISTS (
          SELECT 1 FROM batch_posts other JOIN batches b ON b.id=other.batch_id
          WHERE other.post_id=posts.id AND b.deleted_at IS NULL
        )`).run(now,userId,batchId);
    db.prepare(`UPDATE browser_material SET state='unavailable',snapshot=null,lease=0,claim_id=NULL,updated=?
      WHERE state IN ('pending','received') AND post_id IN (
        SELECT p.id FROM posts p JOIN batch_posts bp ON p.id=bp.post_id
        WHERE bp.batch_id=? AND p.state='cancelled'
      )`).run(now,batchId);
    return true;
  });
}

export function isQueuedRevision(db,post) {
  return Boolean(db.prepare("SELECT 1 FROM posts WHERE id=? AND revision=? AND state='queued'")
    .get(post.id,post.revision));
}

export function claimPost(db, requireScreening = false, lane = 'all') {
  const now = Date.now();
  return transaction(db, () => db.prepare(`
    UPDATE posts SET lease=?, updated=? WHERE id=(
      SELECT p.id FROM posts p LEFT JOIN browser_material m ON m.post_id=p.id
      WHERE p.state='queued' AND p.available<=? AND p.lease<=?
        AND (?='all' OR (?='extract' AND p.stage IN ('media','extract')) OR (?='match' AND p.stage='match'))
        AND (p.stage<>'media' OR m.state='ready')
        AND EXISTS (SELECT 1 FROM batch_posts bp JOIN batches b ON b.id=bp.batch_id
          WHERE bp.post_id=p.id AND b.deleted_at IS NULL AND (NOT ? OR b.screening_state='ready'))
      ORDER BY p.available,p.updated LIMIT 1
    ) RETURNING *
  `).get(now + 10 * 60_000, now, now, now,lane,lane,lane,Number(requireScreening)));
}

export function userState(db, userId) {
  const now=Date.now();
  const nextBudget=(Math.floor(now/86_400_000)+1)*86_400_000+1000;
  const counts = { total: 0, queued: 0, done: 0, failed: 0, filtered: 0 };
  const hasBatch=`EXISTS (SELECT 1 FROM batch_posts bp JOIN batches b ON b.id=bp.batch_id
    WHERE bp.post_id=p.id AND b.deleted_at IS NULL)`;
  for (const entry of db.prepare(`SELECT state,count(*) AS count FROM posts p
    WHERE user_id=? AND ${hasBatch} GROUP BY state`).all(userId)) {
    counts[entry.state] = entry.count;
    counts.total += entry.count;
  }
  const batches = db.prepare(`
    SELECT b.id,b.platform,b.source,b.author_id AS authorId,b.verified,b.received,b.count,b.screening_state AS screeningState,
      sum(CASE WHEN p.state='done' THEN 1 ELSE 0 END) AS done,
      sum(CASE WHEN p.state='failed' THEN 1 ELSE 0 END) AS failed,
      sum(CASE WHEN p.state='filtered' THEN 1 ELSE 0 END) AS filtered,
      sum(CASE WHEN p.state='queued' THEN 1 ELSE 0 END) AS queued,
      sum(CASE WHEN p.state='queued' AND p.stage='media' AND coalesce(m.state,'')<>'ready'
        AND p.screening='pending' THEN 1 ELSE 0 END) AS screeningPending,
      sum(CASE WHEN p.state='queued' AND p.stage='media' AND
        (m.state IS NULL OR m.state IN ('unavailable','partial') OR (m.state='pending' AND m.deadline<=?))
        THEN 1 ELSE 0 END) AS materialMissing,
      sum(CASE WHEN p.state='queued' AND p.stage='media' AND
        (m.state='received' OR (m.state='pending' AND m.deadline>?)) THEN 1 ELSE 0 END) AS materialPending,
      sum(CASE WHEN p.state='queued' AND p.stage='media' AND m.state='received' AND m.lease=?
        AND json_extract(m.snapshot,'$.resolver')='okdata'
        AND coalesce(json_extract(m.snapshot,'$.retryReason'),'') NOT IN ('okdata_backoff','okdata_settlement') THEN 1 ELSE 0 END) AS materialBudgetWaiting,
      sum(CASE WHEN p.state='queued' AND p.stage='media' AND m.state='received' AND m.lease>?
        AND json_extract(m.snapshot,'$.retryReason')='okdata_backoff' THEN 1 ELSE 0 END) AS materialProviderWaiting,
      sum(CASE WHEN p.state='queued' AND p.stage='media' AND m.state='received' AND m.lease>?
        AND json_extract(m.snapshot,'$.retryReason')='okdata_settlement' THEN 1 ELSE 0 END) AS materialSettlementWaiting,
      sum(CASE WHEN p.state='queued' AND p.stage='media' AND m.state IN ('unavailable','partial')
        AND json_extract(m.assets,'$.backupErrorCode')='fetch_failed' THEN 1 ELSE 0 END) AS materialFetchFailed,
      sum(CASE WHEN p.state='queued' AND (p.stage<>'media' OR m.state='ready') THEN 1 ELSE 0 END) AS analysisPending
    FROM batches b LEFT JOIN batch_posts bp ON b.id=bp.batch_id LEFT JOIN posts p ON p.id=bp.post_id
    LEFT JOIN browser_material m ON m.post_id=p.id
    WHERE b.user_id=? AND b.deleted_at IS NULL GROUP BY b.id ORDER BY b.received DESC,b.rowid DESC LIMIT 20
  `).all(now,now,nextBudget,now,now,userId).map(row => ({ ...row, verified: JSON.parse(row.verified) }));
  const activity = db.prepare(`
    SELECT id,platform,title,url,stage,state,error,updated,lease
    FROM posts p WHERE user_id=? AND (state='failed' OR lease>?) AND ${hasBatch} ORDER BY updated DESC LIMIT 20
  `).all(userId,now);
  const raw = db.prepare(`
    SELECT s.*,p.platform,p.title,p.url,p.view_url,json_extract(p.assets,'$.receipts') AS receipts,
      (SELECT json_group_array(DISTINCT coalesce(b.author_id,'personal'))
        FROM batch_posts bp JOIN batches b ON b.id=bp.batch_id WHERE bp.post_id=p.id) AS origin_ids,
      json_extract(p.assets,'$.browserSource') AS browser_source,
      json_extract(p.assets,'$.analysisMedia') AS analysis_media,
      json_extract(p.assets,'$.replayed') AS replayed,${hasBatch} AS active_import
    FROM sightings s JOIN posts p ON p.id=s.post_id
    WHERE p.user_id=? ORDER BY p.updated DESC,s.id
  `).all(userId);
  const places = new Map();
  const review = [];
  const branchChoices = [];
  const unmatched = [];
  for (const row of raw) {
    const signals = JSON.parse(row.signals);
    const selected = row.selected?JSON.parse(row.selected):null;
    const options = JSON.parse(row.options);
    const tentative=row.state==='review';
    const canAdjust=Boolean(selected&&(tentative||(row.state==='confirmed'&&options.length>1)));
    const source = { platform: row.platform, title: row.title, url: row.view_url || row.url, mention: row.source_name, evidence: signals.evidence,
      originIds:JSON.parse(row.origin_ids),
      receipts: row.receipts ? JSON.parse(row.receipts) : [], replayed: Boolean(row.replayed), browserSource: row.browser_source ? JSON.parse(row.browser_source) : null,
      ...(row.analysis_media&&{analysisMedia:row.analysis_media}),...(canAdjust&&{branchChoice:row.id,tentative}) };
    if (selected && (row.state==='confirmed'||row.state==='review')) {
      if (!places.has(selected.id)) places.set(selected.id, { ...selected, sources: [] });
      places.get(selected.id).sources.push(source);
    }
    if (canAdjust||row.state==='unmatched') {
      const agentBulk=row.agent_pending===2;
      const entry={id:row.id,state:row.state,name:row.source_name,signals,source,selected,options,
        ...(row.state==='unmatched'&&{agentPending:agentBulk||Boolean(row.agent_pending&&row.active_import),
          agentRunning:row.agent_lease>now,agentRetrying:row.agent_retry_at>now,agentBulk})};
      if (row.state==='unmatched') unmatched.push(entry);
      if (tentative) review.push(entry);
      if (row.state==='confirmed') branchChoices.push(entry);
    }
  }
  const spend = db.prepare(`
    SELECT COALESCE(sum(c.billed),0) as micros FROM paid_calls c JOIN posts p ON p.id=c.post_id
    WHERE p.user_id=?
  `).get(userId).micros;
  const material={pending:0,ready:0,partialReady:0,partial:0,unavailable:0,speechReady:0,backfilled:0};
  for (const row of db.prepare(`
    SELECT CASE
      WHEN m.state='received' THEN 'pending'
      WHEN m.state='ready' AND json_extract(m.assets,'$.coverage.usable')=0 THEN 'partialReady'
      WHEN m.state='pending' AND m.deadline<=? THEN 'unavailable'
      ELSE m.state END AS state,count(*) AS count
    FROM browser_material m JOIN posts p ON p.id=m.post_id
    WHERE p.user_id=? AND ${hasBatch} GROUP BY 1
  `).all(now,userId)) material[row.state]=row.count;
  material.unavailable+=db.prepare(`SELECT count(*) AS count FROM posts p
    WHERE p.user_id=? AND p.state='queued' AND p.stage='media' AND ${hasBatch}
      AND NOT EXISTS (SELECT 1 FROM browser_material m WHERE m.post_id=p.id)`).get(userId).count;
  material.speechReady=db.prepare(`SELECT count(*) AS count FROM browser_material m JOIN posts p ON p.id=m.post_id
    WHERE p.user_id=? AND ${hasBatch}
      AND (json_extract(m.assets,'$.speech.state')='ready' OR json_extract(p.assets,'$.speech.state')='ready')`).get(userId).count;
  material.backfilled=db.prepare(`SELECT count(*) AS count FROM browser_material m JOIN posts p ON p.id=m.post_id
    WHERE p.user_id=? AND ${hasBatch} AND m.state='ready' AND json_extract(m.assets,'$.coverage.usable') IS NOT 0
      AND json_array_length(m.assets,'$.receipts')>0`).get(userId).count;
  const mappedAuthors=new Set([...places.values()].flatMap(point=>point.sources.flatMap(source=>source.originIds)));
  const authors=db.prepare(`SELECT id,platform,name,avatar,profile_url AS url,
      EXISTS (SELECT 1 FROM batches b WHERE b.author_id=authors.id AND b.deleted_at IS NULL) AS active
    FROM authors WHERE user_id=? ORDER BY rowid DESC`).all(userId)
    .filter(author=>author.active||mappedAuthors.has(author.id))
    .map(({active,...author})=>author);
  return { counts, batches, authors, activity, places: [...places.values()], review, branchChoices, unmatched, material, mediaCost: spend / 1e6,
    ...(batches.some(batch=>batch.materialBudgetWaiting)&&{nextBudgetAt:nextBudget}) };
}

export function unmatchedMention(db,userId,id) {
  const row=db.prepare(`SELECT s.source_name,s.signals FROM sightings s JOIN posts p ON p.id=s.post_id
    WHERE s.id=? AND p.user_id=? AND s.state='unmatched'`).get(id,userId);
  return row?{name:row.source_name,...JSON.parse(row.signals)}:null;
}

export function queueUnmatchedForRetry(db,userId) {
  return transaction(db,()=>{
    const running=db.prepare(`SELECT 1 FROM sightings s JOIN posts p ON p.id=s.post_id
      WHERE p.user_id=? AND s.state='unmatched' AND s.agent_pending=2 LIMIT 1`).get(userId);
    if (running) return {count:0,alreadyQueued:true};
    // Value 2 denotes an explicit request from the user's unmatched list.
    const count=db.prepare(`UPDATE sightings AS s SET agent_pending=2,agent_attempts=0,agent_retry_at=0
      WHERE s.state='unmatched' AND s.agent_lease<=? AND s.post_id IN (SELECT id FROM posts WHERE user_id=?)
        AND (s.agent_pending=0 OR NOT EXISTS (SELECT 1 FROM batch_posts bp JOIN batches b ON b.id=bp.batch_id
          WHERE bp.post_id=s.post_id AND b.deleted_at IS NULL))`).run(Date.now(),userId).changes;
    return {count,alreadyQueued:false};
  });
}

export function saveAgentMatch(db,userId,id,match) {
  if (!match?.selected) {
    if (match?.options?.length&&match.options.every(option=>option.landmark)) {
      db.prepare(`UPDATE sightings SET options=? WHERE id=? AND state='unmatched'
        AND post_id IN (SELECT id FROM posts WHERE user_id=?)`).run(JSON.stringify(match.options),id,userId);
    }
    return false;
  }
  return Boolean(db.prepare(`UPDATE sightings SET state='review',selected=?,options=?,agent_pending=0,agent_lease=0,
    agent_attempts=0,agent_retry_at=0
    WHERE id=? AND state='unmatched' AND post_id IN (SELECT id FROM posts WHERE user_id=?)`)
    .run(JSON.stringify(match.selected),JSON.stringify(match.options),id,userId).changes);
}

export function updateReview(db, userId, id, optionId) {
  const row = db.prepare(`
    SELECT s.* FROM sightings s JOIN posts p ON s.post_id=p.id
    WHERE s.id=? AND p.user_id=? AND (s.state IN ('review','unmatched') OR (s.state='confirmed' AND ? IS NOT NULL))
  `).get(id, userId, optionId);
  if (!row) return false;
  const option = optionId ? JSON.parse(row.options).find(item => item.id === optionId && !item.addressCandidate && !item.landmark) : null;
  if (optionId && !option) return false;
  db.prepare("UPDATE sightings SET state=?, selected=? WHERE id=?").run(
    option ? 'confirmed' : 'dismissed', option ? JSON.stringify(option) : null, id);
  return true;
}
