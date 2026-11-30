import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID, createHash} from 'node:crypto';
import {mkdtempSync, rmSync, readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {poolFor, migrate} from '../src/db.mjs';
import {createApp} from '../src/app.mjs';
import {bootstrapProduct} from '../../../plugins/access-management/service.mjs';
import {PrivateObjects} from '../../../plugins/knowledge/objects.mjs';
import {parsePdf} from '../../../plugins/knowledge/import-parsers.mjs';
import {pdfBuffer} from './pdf-fixture.mjs';

const databaseURL = process.env.TEST_DATABASE_URL;
assert.ok(databaseURL, 'TEST_DATABASE_URL must point to an isolated real PostgreSQL database.');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

const withTimeout = (promise, ms, label) => Promise.race([
  promise,
  new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
    timer.unref?.();
  }),
]);

test('007 PDF data upgrades through 008 and submits same source fragment', {timeout: 120000}, async (t) => {
  const schema = 'oa_up_' + randomUUID().replaceAll('-', '');
  const pool = poolFor(databaseURL, schema);
  const root = mkdtempSync(join(tmpdir(), 'oa-up-'));
  let app;
  let cleaned = false;

  const stage = async (name, fn) => {
    const started = performance.now();
    console.log(`[007-upgrade] START ${name}`);
    try {
      const result = await fn();
      console.log(`[007-upgrade] PASS ${name} ${(performance.now() - started).toFixed(0)}ms`);
      return result;
    } catch (error) {
      console.error(`[007-upgrade] FAIL ${name} ${(performance.now() - started).toFixed(0)}ms`);
      console.error(error?.stack ?? error);
      throw error;
    }
  };

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    const started = performance.now();
    console.log('[007-upgrade] START cleanup');
    const failures = [];
    try {
      if (app?.app) {
        await withTimeout(app.app.close(), 15000, 'app.close');
        console.log('[007-upgrade] cleanup app.close ok');
      }
    } catch (error) {
      failures.push(error);
      console.error('[007-upgrade] cleanup app.close failed', error?.message ?? error);
    }
    try {
      await withTimeout(pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`), 10000, 'drop schema');
      console.log('[007-upgrade] cleanup drop schema ok');
    } catch (error) {
      failures.push(error);
      console.error('[007-upgrade] cleanup drop schema failed', error?.message ?? error);
    }
    try {
      await withTimeout(pool.end(), 10000, 'pool.end');
      console.log('[007-upgrade] cleanup pool.end ok');
    } catch (error) {
      failures.push(error);
      console.error('[007-upgrade] cleanup pool.end failed', error?.message ?? error);
    }
    try {
      rmSync(root, {recursive: true, force: true});
    } catch (error) {
      failures.push(error);
      console.error('[007-upgrade] cleanup rm failed', error?.message ?? error);
    }
    if (failures.length) {
      console.error(`[007-upgrade] FAIL cleanup ${(performance.now() - started).toFixed(0)}ms`);
      throw failures[0];
    }
    console.log(`[007-upgrade] PASS cleanup ${(performance.now() - started).toFixed(0)}ms`);
  };
  t.after(cleanup);

  const sourceCount = async () => (await pool.query(
    'SELECT count(*)::int AS n FROM knowledge_sources WHERE space_id=$1',
    [spaceId],
  )).rows[0].n;
  const pageTexts = async () => (await pool.query(
    'SELECT page_texts FROM knowledge_sources WHERE id=$1',
    [sourceId],
  )).rows[0].page_texts;

  let spaceId;
  let sourceId;
  let fragmentId;

  await stage('007 schema built', async () => {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query('CREATE TABLE schema_versions(version integer PRIMARY KEY,sha256 text NOT NULL)');
    const files = [
      {version: 1, path: '../src/schema.sql'},
      ...readdirSync(new URL('../src/migrations/', import.meta.url))
        .filter((name) => /^00[2-7]-/.test(name))
        .sort()
        .map((name) => ({version: Number(name.slice(0, 3)), path: '../src/migrations/' + name})),
    ];
    for (const file of files) {
      const source = readFileSync(new URL(file.path, import.meta.url), 'utf8');
      await pool.query(source);
      await pool.query('INSERT INTO schema_versions(version,sha256) VALUES($1,$2)', [file.version, sha(source)]);
    }
    assert.equal((await pool.query('SELECT max(version)::int AS v FROM schema_versions')).rows[0].v, 7);
    assert.equal((await pool.query(
      "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema=$1 AND table_name='knowledge_sources' AND column_name='page_texts'",
      [schema],
    )).rows[0].n, 0);
  });

  await stage('legacy data seeded', async () => {
    const objects = new PrivateObjects(root);
    const pdf = pdfBuffer(['', 'Upgrade page two']);
    const original = await objects.put(pool, pdf);
    const parsed = parsePdf(pdf);
    const extracted = await objects.put(pool, parsed.text);
    const fragment = parsed.fragments.find((item) => item.locator.page === 2);
    assert.ok(fragment, 'page 2 fragment must exist');
    assert.equal(fragment.excerpt, 'Upgrade page two');
    assert.equal(fragment.locator.lineStart, 1);

    spaceId = 'space-' + randomUUID();
    const documentId = 'doc-' + randomUUID();
    sourceId = 'source-' + randomUUID();
    const batchId = 'batch-' + randomUUID();
    const fileId = 'file-' + randomUUID();
    fragmentId = 'frag-' + randomUUID();

    await pool.query("INSERT INTO knowledge_spaces(id,title,department_ids,code) VALUES($1,'Upgrade space',ARRAY[]::text[],$2)", [spaceId, 'UP-' + randomUUID().slice(0, 8)]);
    await pool.query('INSERT INTO knowledge_documents(id,space_id,policy_code) VALUES($1,$2,$3)', [documentId, spaceId, 'UPGRADE-PDF']);
    await pool.query(
      "INSERT INTO knowledge_sources(id,document_id,space_id,title,ordinal,version,filename,object_hash,status,valid_from,media_type) VALUES($1,$2,$3,'Upgrade PDF',1,'1','upgrade.pdf',$4,'active','2020-01-01T00:00:00Z','application/pdf')",
      [sourceId, documentId, spaceId, extracted],
    );
    await pool.query('UPDATE knowledge_documents SET current_source_id=$1 WHERE id=$2', [sourceId, documentId]);
    await pool.query("INSERT INTO knowledge_import_batches(id,space_id,status) VALUES($1,$2,'completed')", [batchId, spaceId]);
    await pool.query(
      "INSERT INTO knowledge_import_files(id,batch_id,space_id,object_ref,filename,status,title,policy_code,version,media_type,extracted_object_hash) VALUES($1,$2,$3,$4,'upgrade.pdf','parsed','Upgrade PDF','UPGRADE-PDF','1','application/pdf',$5)",
      [fileId, batchId, spaceId, original, extracted],
    );
    await pool.query(
      "INSERT INTO knowledge_fragments(id,space_id,source_id,source_revision,locator,locator_key,excerpt,text_hash,status) VALUES($1,$2,$3,1,$4,$5,$6,$7,'pending')",
      [fragmentId, spaceId, sourceId, JSON.stringify(fragment.locator), fragment.locatorKey, fragment.excerpt, sha(Buffer.from(fragment.excerpt))],
    );
    assert.equal(await sourceCount(), 1);
    const row = (await pool.query('SELECT locator,excerpt FROM knowledge_fragments WHERE id=$1', [fragmentId])).rows[0];
    assert.equal(row.locator.page, 2);
    assert.equal(row.excerpt, 'Upgrade page two');
  });

  await stage('008 migrated', async () => {
    await migrate(pool, schema);
    assert.equal((await pool.query('SELECT max(version)::int AS v FROM schema_versions')).rows[0].v, 8);
    assert.equal((await pool.query(
      "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema=$1 AND table_name='knowledge_sources' AND column_name='page_texts'",
      [schema],
    )).rows[0].n, 1);
    assert.equal(await sourceCount(), 1);
    assert.equal(await pageTexts(), null);
  });

  let admin;
  await stage('app ready and admin bootstrapped', async () => {
    app = createApp(pool, {product: {objectRoot: root}});
    await withTimeout(app.app.ready(), 15000, 'app.ready');
    admin = await bootstrapProduct(pool, app.identity, {username: 'upgrade-admin', password: 'upgrade-admin-pass'});
    assert.ok(admin.token);
  });

  const call = async (id, input = {}) => {
    const response = await app.app.inject({
      method: 'POST',
      url: '/product/api/commands/' + id,
      headers: {authorization: 'Bearer ' + admin.token, 'content-type': 'application/json'},
      payload: input,
    });
    return {status: response.statusCode, data: response.json()};
  };

  await stage('API validation', async () => {
    assert.equal(await sourceCount(), 1);
    assert.equal(await pageTexts(), null);

    const accepted = await call('knowledge.fragments.review.v1', {
      spaceId,
      idempotencyKey: randomUUID(),
      fragmentId,
      expectedRevision: 1,
      decision: 'accept',
      reason: 'upgrade accept',
      relatedFragmentIds: [],
      splitRanges: [],
    });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.data));

    const drafted = await call('knowledge.entries.draft.v1', {
      spaceId,
      idempotencyKey: randomUUID(),
      entryId: '',
      expectedRevision: 0,
      title: 'Upgrade entry',
      entryType: 'policy',
      body: '[1]',
      fragmentIds: [fragmentId],
      conceptRevisionIds: [],
      relationRevisionIds: [],
    });
    assert.equal(drafted.status, 200, JSON.stringify(drafted.data));

    const submitted = await call('knowledge.entries.submit.v1', {
      spaceId,
      idempotencyKey: randomUUID(),
      entryId: drafted.data.entry.entryId,
      expectedRevision: drafted.data.entry.revision,
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
    assert.match(submitted.data.reviewTargetHash, /^[a-f0-9]{64}$/);

    const readEntry = await call('knowledge.entries.get.v1', {
      spaceId,
      entryId: drafted.data.entry.entryId,
      view: 'manage',
    });
    assert.equal(readEntry.status, 200, JSON.stringify(readEntry.data));

    const target = await call('knowledge.entries.review-target.get.v1', {
      spaceId,
      entryRevisionId: drafted.data.entry.revisionId,
    });
    assert.equal(target.status, 200, JSON.stringify(target.data));
    assert.equal(target.data.reviewTargetHash, submitted.data.reviewTargetHash);

    assert.equal(await sourceCount(), 1);
    assert.equal(await pageTexts(), null);

    const row = (await pool.query('SELECT locator,excerpt FROM knowledge_fragments WHERE id=$1', [fragmentId])).rows[0];
    assert.equal(row.locator.page, 2);
    assert.equal(row.locator.lineStart, 1);
    assert.equal(row.excerpt, 'Upgrade page two');
  });

  await cleanup();
});
