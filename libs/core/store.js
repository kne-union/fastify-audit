const crypto = require('node:crypto');
const { segmented, fixed, snake } = require('../schema/tables');
const { safeJson, httpError } = require('../utils/common');

const SQL_TYPES = { s: 'TEXT', n: 'BIGINT', f: 'DOUBLE PRECISION', b: 'INTEGER', j: 'TEXT' };
const DEFINITIONS = Object.assign({}, segmented, fixed);
const META = {};
Object.entries(DEFINITIONS).forEach(([kind, def]) => {
  META[kind] = Object.entries(def.columns).map(([field, type]) => ({ field, type, column: snake(field) }));
});

const col = field => `"${snake(field)}"`;
const tbl = name => `"${name}"`;

const encode = (type, value) => {
  if (value === undefined || value === null) return null;
  if (type === 'j') return JSON.stringify(value);
  if (type === 'b') return value ? 1 : 0;
  if (type === 'n') return Number.isFinite(Number(value)) ? Math.round(Number(value)) : null;
  return String(value);
};

const decode = (kind, row) => {
  if (!row) return null;
  const result = {};
  for (const { field, type, column } of META[kind]) {
    const value = row[column];
    if (value === undefined || value === null) result[field] = null;
    else if (type === 'n' || type === 'f') result[field] = Number(value);
    else if (type === 'b') result[field] = !!Number(value);
    else if (type === 'j') result[field] = safeJson(value);
    else result[field] = value;
  }
  return result;
};

const encodeCursor = (time, id) => `${time}_${id}`;
const decodeCursor = cursor => {
  if (!cursor) return null;
  const match = /^(\d+)_([\w-]+)$/.exec(String(cursor));
  if (!match) throw httpError(400, '无效的分页游标');
  return { time: Number(match[1]), id: match[2] };
};

const shortHash = value => crypto.createHash('md5').update(value).digest('hex').slice(0, 16);

const createStore = ({ sequelize, tables, prefix, queryTimeout }) => {
  const dialect = sequelize.getDialect();
  if (dialect !== 'postgres' && dialect !== 'sqlite') throw new Error(`[audit] 不支持的数据库类型: ${dialect}`);
  const isPg = dialect === 'postgres';
  const QueryTypes = sequelize.QueryTypes;
  let segments = [];

  const select = (sql, replacements = [], options = {}) => sequelize.query(sql, Object.assign({ replacements, type: QueryTypes.SELECT }, options));

  // PostgreSQL 在事务内限制语句时长
  const guarded = async (run, useTimeout) => {
    if (!useTimeout || !isPg) return run({});
    return sequelize.transaction(async transaction => {
      await sequelize.query(`SET LOCAL statement_timeout = ${Math.round(queryTimeout)}`, { transaction });
      return run({ transaction });
    });
  };

  const execute = async (sql, replacements = [], options = {}) => {
    const result = await sequelize.query(sql, Object.assign({ replacements, type: options.type }, options));
    return result;
  };
  const remove = async (sql, replacements = []) => {
    const affected = await sequelize.query(sql, { replacements, type: QueryTypes.BULKDELETE });
    return Array.isArray(affected) ? Number(affected[1] || 0) : Number((affected && affected.changes) || affected || 0);
  };
  const update = async (kind, table, values, where, replacements = []) => {
    const def = DEFINITIONS[kind].columns;
    const fields = Object.keys(values);
    const params = fields.map(field => encode(def[field], values[field]));
    const affected = await sequelize.query(`UPDATE ${tbl(table)} SET ${fields.map(f => `${col(f)} = ?`).join(', ')} WHERE ${where}`, { replacements: params.concat(replacements), type: QueryTypes.BULKUPDATE });
    return Array.isArray(affected) ? Number(affected[1] || 0) : Number(affected || 0);
  };

  const buildWhere = (kind, filters = {}) => {
    const def = DEFINITIONS[kind].columns;
    const clauses = [];
    const params = [];
    const { eq = {}, from, to, timeField = 'occurredAt', cursor, keyword, keywordFields = [], extra = [] } = filters;
    Object.entries(eq).forEach(([field, value]) => {
      if (value === undefined || value === null || value === '' || !def[field]) return;
      if (Array.isArray(value)) {
        if (!value.length) return clauses.push('1 = 0');
        clauses.push(`${col(field)} IN (${value.map(() => '?').join(',')})`);
        value.forEach(v => params.push(encode(def[field], v)));
      } else {
        clauses.push(`${col(field)} = ?`);
        params.push(encode(def[field], value));
      }
    });
    if (from != null) {
      clauses.push(`${col(timeField)} >= ?`);
      params.push(from);
    }
    if (to != null) {
      clauses.push(`${col(timeField)} < ?`);
      params.push(to);
    }
    if (cursor) {
      clauses.push(`(${col(timeField)} < ? OR (${col(timeField)} = ? AND "id" < ?))`);
      params.push(cursor.time, cursor.time, cursor.id);
    }
    if (keyword && keywordFields.length) {
      const like = `%${String(keyword)
        .toLowerCase()
        .replace(/[!%_]/g, c => `!${c}`)}%`;
      clauses.push(`(${keywordFields.map(f => `LOWER(${col(f)}) LIKE ? ESCAPE '!'`).join(' OR ')})`);
      keywordFields.forEach(() => params.push(like));
    }
    extra.forEach(([clause, ...values]) => {
      clauses.push(clause);
      params.push(...values);
    });
    return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
  };

  const columnsOf = kind =>
    segmented[kind] && segmented[kind].fullText
      ? META[kind]
          .filter(m => m.field !== 'tokens')
          .map(m => `"${m.column}"`)
          .join(',')
      : '*';

  // ---------- 全文索引 ----------
  let fts = !isPg;
  const ftsName = id => tbl(`fts_${shortHash(id)}`);
  const pgVector = `to_tsvector('simple', "tokens")`;
  const createFullText = async id => {
    if (isPg) return execute(`CREATE INDEX IF NOT EXISTS ${tbl(`ix_${shortHash(id)}_fts`)} ON ${tbl(id)} USING GIN (${pgVector})`);
    if (!fts) return;
    const name = ftsName(id);
    await execute(`CREATE VIRTUAL TABLE IF NOT EXISTS ${name} USING fts5(tokens, content='${id}', tokenize="unicode61 tokenchars ''")`);
    await execute(`CREATE TRIGGER IF NOT EXISTS ${tbl(`fts_${shortHash(id)}_i`)} AFTER INSERT ON ${tbl(id)} BEGIN INSERT INTO ${name}(rowid, tokens) VALUES (new.rowid, new.tokens); END`);
    await execute(`CREATE TRIGGER IF NOT EXISTS ${tbl(`fts_${shortHash(id)}_d`)} AFTER DELETE ON ${tbl(id)} BEGIN INSERT INTO ${name}(${name}, rowid, tokens) VALUES ('delete', old.rowid, old.tokens); END`);
  };
  const detectFullText = async () => {
    if (isPg) return;
    try {
      await execute(`CREATE VIRTUAL TABLE temp.kne_audit_fts_probe USING fts5(x)`);
      await execute(`DROP TABLE temp.kne_audit_fts_probe`);
    } catch (e) {
      fts = false;
    }
  };
  // 词元只含字母和数字；缺少 FTS5 时退化为匹配词元列
  const matchTokens = tokens => {
    if (isPg) return [`${pgVector} @@ to_tsquery('simple', ?)`, tokens.map(t => `'${t}'`).join(' & ')];
    if (fts) return ['rowid IN (SELECT rowid FROM {fts} WHERE tokens MATCH ?)', tokens.map(t => `"${t}"`).join(' AND ')];
    return [tokens.map(() => `(' ' || "tokens" || ' ') LIKE ?`).join(' AND '), ...tokens.map(t => `% ${t} %`)];
  };

  const insert = async (kind, table, rows) => {
    if (!rows.length) return;
    const meta = META[kind];
    const chunkSize = Math.max(1, Math.floor(20000 / meta.length / 2));
    const size = Math.min(chunkSize, 200);
    const columns = meta.map(m => `"${m.column}"`).join(', ');
    const holder = `(${meta.map(() => '?').join(',')})`;
    for (let i = 0; i < rows.length; i += size) {
      const chunk = rows.slice(i, i + size);
      const params = [];
      chunk.forEach(row => meta.forEach(m => params.push(encode(m.type, row[m.field]))));
      await sequelize.query(`INSERT INTO ${tbl(table)} (${columns}) VALUES ${chunk.map(() => holder).join(',')} ON CONFLICT ("id") DO NOTHING`, { replacements: params });
    }
  };

  // ---------- 分段 ----------
  const loadSegments = async () => {
    segments = (await select(`SELECT * FROM ${tbl(tables.segment)} ORDER BY "start_at" DESC`)).map(row => decode('segment', row));
    return segments;
  };

  const tableNameOf = (kind, category, startAt) => {
    const stamp = new Date(startAt).toISOString().slice(0, 13).replace(/[-T]/g, '');
    const name = `${prefix}${segmented[kind].code}_${category}_${stamp}`;
    return name.length <= 50 ? name : `${prefix.slice(0, 30)}${shortHash(name)}`;
  };

  const creating = new Map();
  const ensureSegment = async (kind, category, startAt, endAt) => {
    const id = tableNameOf(kind, category, startAt);
    const found = segments.find(s => s.id === id);
    if (found) return found;
    if (creating.has(id)) return creating.get(id);
    const task = (async () => {
      const meta = META[kind];
      try {
        await execute(`CREATE TABLE IF NOT EXISTS ${tbl(id)} (${meta.map(m => `"${m.column}" ${SQL_TYPES[m.type]}${m.field === 'id' ? ' PRIMARY KEY' : ''}`).join(', ')})`);
        for (const [i, field] of segmented[kind].indexes.entries()) {
          await execute(`CREATE INDEX IF NOT EXISTS ${tbl(`ix_${shortHash(id)}_${i}`)} ON ${tbl(id)} (${col(field)})`);
        }
        if (segmented[kind].fullText) await createFullText(id);
      } catch (err) {
        // 多实例并发建表时 PostgreSQL 可能报重复
        if (!/already exists|duplicate key|pg_type_typname/i.test(err.message)) throw err;
      }
      await insert('segment', tables.segment, [{ id, kind, category, startAt, endAt, bytes: 0 }]);
      await loadSegments();
      return segments.find(s => s.id === id);
    })().finally(() => creating.delete(id));
    creating.set(id, task);
    return task;
  };

  const columnNames = async table => (isPg ? await select(`SELECT attname AS name FROM pg_attribute WHERE attrelid = CAST(? AS regclass) AND attnum > 0`, [tbl(table)]) : await select(`PRAGMA table_info(${tbl(table)})`)).map(r => r.name);

  // 升级前创建的固定表缺少新增列
  const upgradeFixed = async () => {
    for (const [kind, def] of Object.entries(fixed)) {
      if (!def.added || !tables[kind]) continue;
      try {
        const present = await columnNames(tables[kind]);
        for (const field of def.added) {
          if (!present.includes(snake(field))) await execute(`ALTER TABLE ${tbl(tables[kind])} ADD COLUMN ${isPg ? 'IF NOT EXISTS ' : ''}${col(field)} ${SQL_TYPES[def.columns[field]]}`);
        }
      } catch (err) {
        if (!/already exists|duplicate/i.test(err.message) && !isMissingTable(err)) throw err;
      }
    }
  };

  // 升级前创建的分段缺少新增列
  const upgradeSegments = async () => {
    await detectFullText();
    for (const segment of segments) {
      const def = segmented[segment.kind];
      if (segment.droppedAt || !def || !def.added) continue;
      try {
        const present = await columnNames(segment.id);
        for (const field of def.added) {
          if (!present.includes(snake(field))) await execute(`ALTER TABLE ${tbl(segment.id)} ADD COLUMN ${isPg ? 'IF NOT EXISTS ' : ''}${col(field)} ${SQL_TYPES[def.columns[field]]}`);
          const i = def.indexes.indexOf(field);
          if (i >= 0) await execute(`CREATE INDEX IF NOT EXISTS ${tbl(`ix_${shortHash(segment.id)}_${i}`)} ON ${tbl(segment.id)} (${col(field)})`);
        }
      } catch (err) {
        if (!/already exists|duplicate/i.test(err.message) && !isMissingTable(err)) throw err;
      }
    }
  };

  const findSegments = (kind, from = 0, to = Infinity) => segments.filter(s => s.kind === kind && !s.droppedAt && s.endAt > from && s.startAt < to);

  const dropSegment = async (segment, reason) => {
    await execute(`DROP TABLE IF EXISTS ${tbl(segment.id)}`);
    if (!isPg && fts && segmented[segment.kind] && segmented[segment.kind].fullText) await execute(`DROP TABLE IF EXISTS ${ftsName(segment.id)}`);
    if (tables.segment_usage) await remove(`DELETE FROM ${tbl(tables.segment_usage)} WHERE "segment_id" = ?`, [segment.id]);
    const droppedAt = Date.now();
    await update('segment', tables.segment, { droppedAt, dropReason: reason, bytes: 0 }, '"id" = ?', [segment.id]);
    Object.assign(segment, { droppedAt, dropReason: reason, bytes: 0 });
  };

  const isMissingTable = err => /no such table|does not exist/i.test(err.message || '');

  // 跨分段合并的游标查询
  const list = async (kind, filters, limit) => {
    const timeField = filters.timeField || 'occurredAt';
    const { where, params } = buildWhere(kind, filters);
    const dir = filters.asc ? 'ASC' : 'DESC';
    const sign = filters.asc ? -1 : 1;
    const order = `ORDER BY ${col(timeField)} ${dir}, "id" ${dir} LIMIT ${Math.floor(limit)}`;
    return guarded(async opts => {
      if (fixed[kind]) {
        const rows = await select(`SELECT * FROM ${tbl(tables[kind])} ${where} ${order}`, params, opts);
        return rows.map(row => decode(kind, row));
      }
      const upper = filters.cursor ? Math.min(filters.to ?? Infinity, filters.cursor.time + 1) : (filters.to ?? Infinity);
      const candidates = findSegments(kind, filters.from ?? 0, upper).sort((a, b) => (filters.asc ? a.startAt - b.startAt : b.endAt - a.endAt));
      let rows = [];
      for (const segment of candidates) {
        if (rows.length >= limit && (filters.asc ? segment.startAt > rows[limit - 1][timeField] : segment.endAt <= rows[limit - 1][timeField])) break;
        try {
          const part = await select(`SELECT ${columnsOf(kind)} FROM ${tbl(segment.id)} ${where.split('{fts}').join(tbl(`fts_${shortHash(segment.id)}`))} ${order}`, params, opts);
          rows = rows.concat(part.map(row => decode(kind, row)));
          rows.sort((a, b) => sign * (b[timeField] - a[timeField] || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)));
          rows = rows.slice(0, limit);
        } catch (err) {
          if (isMissingTable(err)) {
            loadSegments().catch(() => {});
            if (!isPg) continue;
          }
          throw err;
        }
      }
      return rows;
    }, true);
  };

  const findById = async (kind, id, time) => {
    if (fixed[kind]) {
      const [row] = await select(`SELECT * FROM ${tbl(tables[kind])} WHERE "id" = ?`, [id]);
      return decode(kind, row);
    }
    for (const segment of findSegments(kind, time, time + 1)) {
      try {
        const [row] = await select(`SELECT * FROM ${tbl(segment.id)} WHERE "id" = ?`, [id]);
        if (row) return Object.assign(decode(kind, row), { _segment: segment });
      } catch (err) {
        if (!isMissingTable(err)) throw err;
      }
    }
    return null;
  };

  // ---------- 容量 ----------
  let dbstat = !isPg;
  const measure = async (table, estimateSql) => {
    if (isPg) {
      const [row] = await select(`SELECT pg_total_relation_size(CAST(? AS regclass)) AS bytes`, [tbl(table)]);
      return Number(row.bytes) || 0;
    }
    if (dbstat) {
      try {
        const [row] = await select(`SELECT SUM(pgsize) AS bytes FROM dbstat WHERE name = ? OR name LIKE ? OR name IN (SELECT name FROM sqlite_master WHERE tbl_name = ?)`, [table, `fts_${shortHash(table)}_%`, table]);
        return Number(row && row.bytes) || 0;
      } catch (e) {
        dbstat = false;
      }
    }
    const [row] = await select(estimateSql, []);
    return Number(row && row.bytes) || 0;
  };

  const measureTable = (kind, table) =>
    measure(table, kind === 'api_body' ? `SELECT SUM(CASE WHEN "data" IS NULL THEN 64 ELSE "bytes" END) AS bytes FROM ${tbl(table)}` : `SELECT COUNT(*) * ${kind === 'rollup' ? 160 : 800} AS bytes FROM ${tbl(table)}`);

  const incrementRollups = async (rows, kind = 'rollup') => {
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      const params = [];
      chunk.forEach(r => params.push(r.id, r.app, r.env, r.metric, r.dim, r.bucket, r.value));
      await sequelize.query(
        `INSERT INTO ${tbl(tables[kind])} ("id","app","env","metric","dim","bucket","value") VALUES ${chunk.map(() => '(?,?,?,?,?,?,?)').join(',')} ON CONFLICT ("id") DO UPDATE SET "value" = ${tbl(tables[kind])}."value" + excluded."value"`,
        { replacements: params }
      );
    }
  };

  const incrementUsage = async rows => {
    for (const r of rows) {
      await sequelize.query(`INSERT INTO ${tbl(tables.segment_usage)} ("id","segment_id","app","bytes") VALUES (?,?,?,?) ON CONFLICT ("id") DO UPDATE SET "bytes" = ${tbl(tables.segment_usage)}."bytes" + excluded."bytes"`, {
        replacements: [shortHash(`${r.segmentId}|${r.app}`), r.segmentId, r.app, Math.round(r.bytes)]
      });
    }
  };

  const upsert = async (kind, rows, updateFields, options = {}) => {
    if (!rows.length) return;
    const meta = META[kind];
    for (let i = 0; i < rows.length; i += 100) {
      const chunk = rows.slice(i, i + 100);
      const params = [];
      chunk.forEach(row => meta.forEach(m => params.push(encode(m.type, row[m.field]))));
      await sequelize.query(
        `INSERT INTO ${tbl(tables[kind])} (${meta.map(m => `"${m.column}"`).join(',')}) VALUES ${chunk.map(() => `(${meta.map(() => '?').join(',')})`).join(',')} ON CONFLICT ("id") DO UPDATE SET ${updateFields.map(f => `${col(f)} = excluded.${col(f)}`).join(', ')}`,
        { replacements: params }
      );
    }
  };

  // 累加写入，冲突时 fields 相加，refresh 覆盖
  const accumulate = async (kind, rows, fields, refresh = []) => {
    const meta = META[kind];
    const table = tbl(tables[kind]);
    const sets = [...fields.map(f => `${col(f)} = ${table}.${col(f)} + excluded.${col(f)}`), ...refresh.map(f => `${col(f)} = excluded.${col(f)}`)];
    const sorted = rows.slice().sort((a, b) => (a.id < b.id ? -1 : 1));
    for (let i = 0; i < sorted.length; i += 200) {
      const chunk = sorted.slice(i, i + 200);
      const params = [];
      chunk.forEach(row => meta.forEach(m => params.push(encode(m.type, row[m.field]))));
      await sequelize.query(`INSERT INTO ${table} (${meta.map(m => `"${m.column}"`).join(',')}) VALUES ${chunk.map(() => `(${meta.map(() => '?').join(',')})`).join(',')} ON CONFLICT ("id") DO UPDATE SET ${sets.join(', ')}`, {
        replacements: params
      });
    }
  };

  // 跨分段聚合：build(unionSql) => sql
  const aggregate = (kind, filters, fields, build) => {
    const { where, params } = buildWhere(kind, filters);
    const list = findSegments(kind, filters.from ?? 0, filters.to ?? Infinity);
    if (!list.length) return Promise.resolve([]);
    const args = [];
    const union = list.map(s => {
      args.push(...params);
      return `SELECT ${fields} FROM ${tbl(s.id)} ${where.split('{fts}').join(ftsName(s.id))}`;
    });
    return guarded(opts => select(build(`(${union.join(' UNION ALL ')}) AS "u"`), args, opts), true).catch(err => {
      if (isMissingTable(err)) return [];
      throw err;
    });
  };

  return {
    isPg,
    tables,
    sequelize,
    select,
    execute,
    remove,
    update,
    insert,
    upsert,
    list,
    findById,
    buildWhere,
    guarded,
    loadSegments,
    ensureSegment,
    findSegments,
    dropSegment,
    measureTable,
    incrementRollups,
    accumulate,
    aggregate,
    matchTokens,
    upgradeFixed,
    upgradeSegments,
    incrementUsage,
    isMissingTable,
    getSegments: () => segments,
    // 跨实例串行化同类合并写入
    exclusive: (name, run) =>
      isPg
        ? sequelize.transaction(async transaction => {
            await sequelize.query(`SELECT pg_advisory_xact_lock(?, ?)`, { replacements: [parseInt(shortHash(`${tables.session}${name}`).slice(0, 7), 16), 1], transaction });
            return run({ transaction });
          })
        : run({}),
    rawList: async (kind, sql, params, options) => (await select(`SELECT * FROM ${tbl(tables[kind])} ${sql}`, params, options)).map(row => decode(kind, row))
  };
};

module.exports = { createStore, col, tbl, decode, encodeCursor, decodeCursor, shortHash };
