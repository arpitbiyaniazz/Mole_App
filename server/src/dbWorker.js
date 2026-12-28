import { parentPort, workerData } from 'node:worker_threads';
import pg from 'pg';

const { connectionString, schema, usePostgis, signal, replyPort } = workerData;
const { Client, Pool, types } = pg;

// BIGINT/NUMERIC come back as strings by default. Our timestamps are ms integers and counts are small.
types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));

let pool = null;

function reply(payload) {
  replyPort.postMessage(payload);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
}

async function init() {
  if (schema && !/^[a-z0-9_]+$/.test(schema)) throw new Error('Invalid schema name.');
  const admin = new Client({ connectionString });
  await admin.connect();
  let postgis = false;
  try {
    if (usePostgis) {
      await admin.query('CREATE EXTENSION IF NOT EXISTS postgis');
      postgis = true;
    }
  } catch (err) {
    console.error(`[db] PostGIS is not available (${err.message}). Locations are stored without the spatial column.`);
    postgis = false;
  }
  if (schema) {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.query(`CREATE SCHEMA ${schema}`);
  }
  await admin.end();
  pool = new Pool({
    connectionString,
    max: 4,
    ...(schema ? { options: `-c search_path=${schema},public` } : {}),
  });
  await pool.query('SELECT 1');
  return { ready: true, postgis, schema: schema || null };
}

parentPort.on('message', async (msg) => {
  try {
    if (msg.method === 'init') {
      const result = await init();
      reply({ id: msg.id, ok: true, result });
      return;
    }
    if (msg.method === 'close') {
      try {
        if (pool) await pool.end();
        pool = null;
        if (schema) {
          const admin = new Client({ connectionString });
          await admin.connect();
          await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
          await admin.end();
        }
      } catch {
        // The process is shutting down; cleanup is best effort.
      }
      reply({ id: msg.id, ok: true, result: null });
      return;
    }
    const res = await pool.query(msg.text, msg.values || []);
    reply({
      id: msg.id,
      ok: true,
      result: {
        rows: res.rows || [],
        rowCount: res.rowCount ?? 0,
        command: res.command || null,
      },
    });
  } catch (err) {
    reply({ id: msg.id, ok: false, error: err.message || 'Database error.' });
  }
});
