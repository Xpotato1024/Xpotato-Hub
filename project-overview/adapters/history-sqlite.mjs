import { readFileSync } from "node:fs";
import {
  HISTORY_PAGE_SIZE,
  historyPage,
  historyRequest,
  normalizeHistoryEvent,
} from "../domain/history.mjs";

const HISTORY_FETCH_SIZE = HISTORY_PAGE_SIZE + 1;

const schema = readFileSync(new URL("./history-schema.sql", import.meta.url), "utf8");

export function initializeHistorySchema(database) {
  database.exec(schema);
}

export function buildHistoryPageQuery(input) {
  const request = historyRequest(input);
  const isTaskQuery = request.taskId !== null;
  const source = isTaskQuery ? "q" : "e";
  const joins = isTaskQuery
    ? "FROM history_event_tasks AS q JOIN history_events AS e " +
      "ON e.project_id = q.project_id AND e.seq = q.seq"
    : "FROM history_events AS e";
  const where = isTaskQuery
    ? ["q.project_id = ?", "q.task_id = ?"]
    : ["e.project_id = ?"];
  const params = isTaskQuery
    ? [request.projectId, request.taskId]
    : [request.projectId];

  // Merge the inclusive timestamp floor and exclusive cursor floor. Keeping one tuple
  // bound lets SQLite seek on both indexed columns even when many events share a time.
  const lower = request.since?.at >= request.from
    ? { comparison: ">", at: request.since.at, seq: request.since.seq }
    : { comparison: ">=", at: request.from, seq: 0 };
  where.push(`(${source}.at, ${source}.seq) ${lower.comparison} (?, ?)`);
  params.push(lower.at, lower.seq);
  if (request.before) {
    where.push(`(${source}.at, ${source}.seq) < (?, ?)`);
    params.push(request.before.at, request.before.seq);
  }

  const orderBy = isTaskQuery ? "q.at DESC, q.seq DESC" : "e.at DESC, e.seq DESC";
  return {
    request,
    sql: `SELECT e.project_id, e.seq, e.at, e.kind, e.title, e.target_json\n${joins}\n` +
      `WHERE ${where.join("\n  AND ")}\nORDER BY ${orderBy}\nLIMIT ${HISTORY_FETCH_SIZE}`,
    params,
  };
}

export function buildHistoryTaskBatchQuery(projectId, seqs) {
  if (!Array.isArray(seqs) || seqs.length === 0 || seqs.length > HISTORY_PAGE_SIZE) {
    throw new RangeError(`history task batch must contain 1..${HISTORY_PAGE_SIZE} event sequences`);
  }
  return {
    sql: `SELECT seq, task_id FROM history_event_tasks\nWHERE project_id = ? ` +
      `AND seq IN (${seqs.map(() => "?").join(", ")})`,
    params: [projectId, ...seqs],
  };
}

function canonicalSignature(event) {
  return JSON.stringify(event);
}

function eventFromRow(row, taskIds) {
  return normalizeHistoryEvent({
    projectId: row.project_id,
    seq: row.seq,
    at: row.at,
    kind: row.kind,
    title: row.title,
    taskIds,
    ...(row.target_json === null ? {} : { target: JSON.parse(row.target_json) }),
  });
}

function readTaskIds(database, projectId, seqs) {
  if (seqs.length === 0) return new Map();
  const query = buildHistoryTaskBatchQuery(projectId, seqs);
  const taskIds = new Map(seqs.map(seq => [seq, []]));
  for (const row of database.prepare(query.sql).all(...query.params)) {
    taskIds.get(row.seq)?.push(row.task_id);
  }
  return taskIds;
}

export class HistoryReplayCollisionError extends Error {
  constructor(projectId, seq) {
    super(`history replay changed immutable event ${projectId}/${seq}`);
    this.name = "HistoryReplayCollisionError";
    this.projectId = projectId;
    this.seq = seq;
  }
}

export class HistorySqliteRepository {
  #database;

  constructor(database) {
    this.#database = database;
  }

  record(input) {
    // `at` is publication time. Backdated source events get the append time, not the source time.
    const event = normalizeHistoryEvent(input);

    const database = this.#database;
    database.exec("BEGIN IMMEDIATE");
    try {
      const existingRow = database.prepare(
        `SELECT project_id, seq, at, kind, title, target_json FROM history_events\n` +
        "WHERE project_id = ? AND seq = ?",
      ).get(event.projectId, event.seq);
      if (existingRow) {
        const existingTasks = readTaskIds(database, event.projectId, [event.seq]).get(event.seq) ?? [];
        const existing = eventFromRow(existingRow, existingTasks);
        if (canonicalSignature(existing) !== canonicalSignature(event)) {
          throw new HistoryReplayCollisionError(event.projectId, event.seq);
        }
        database.exec("COMMIT");
        return { event: existing, inserted: false };
      }

      const latest = database.prepare(
        "SELECT seq, at FROM history_events WHERE project_id = ? ORDER BY seq DESC LIMIT 1",
      ).get(event.projectId);
      if (latest && event.seq <= latest.seq) {
        throw new RangeError(`history sequence must increase within project ${event.projectId}`);
      }
      if (latest && event.at < latest.at) {
        throw new RangeError(`history at must not move backwards within project ${event.projectId}`);
      }

      database.prepare(
        `INSERT INTO history_events (project_id, seq, at, kind, title, target_json)\n` +
        "VALUES (?, ?, ?, ?, ?, ?)",
      ).run(event.projectId, event.seq, event.at, event.kind, event.title,
        event.target === undefined ? null : JSON.stringify(event.target));

      if (event.taskIds.length > 0) {
        const values = event.taskIds.map(() => "(?, ?, ?, ?)").join(", ");
        const params = event.taskIds.flatMap(taskId =>
          [event.projectId, taskId, event.at, event.seq]);
        database.prepare(
          `INSERT INTO history_event_tasks (project_id, task_id, at, seq) VALUES ${values}`,
        ).run(...params);
      }

      database.exec("COMMIT");
      return { event, inserted: true };
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  list(input) {
    const query = buildHistoryPageQuery(input);
    const rows = this.#database.prepare(query.sql).all(...query.params);
    const page = historyPage(query.request, rows);
    const taskIds = readTaskIds(this.#database, query.request.projectId,
      page.events.map(row => row.seq));
    return {
      ...page,
      events: page.events.map(row => eventFromRow(row, taskIds.get(row.seq) ?? [])),
    };
  }
}
