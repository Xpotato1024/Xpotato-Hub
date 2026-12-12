import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  buildHistoryPageQuery,
  buildHistoryTaskBatchQuery,
  HistoryReplayCollisionError,
  HistorySqliteRepository,
  initializeHistorySchema,
} from "./history-sqlite.mjs";

function memoryRepository() {
  const database = new DatabaseSync(":memory:");
  initializeHistorySchema(database);
  return { database, repository: new HistorySqliteRepository(database) };
}

function event(seq, overrides = {}) {
  return {
    projectId: "project-a",
    seq,
    at: seq + 1000,
    kind: "change",
    title: `Change ${seq}`,
    taskIds: ["task-a"],
    ...overrides,
  };
}

function insertUniformTimeline(database, projectId, count, taskId = "task-shared") {
  const insertEvent = database.prepare(
    "INSERT INTO history_events (project_id, seq, at, kind, title) VALUES (?, ?, 42, 'change', ?)",
  );
  const insertTask = database.prepare(
    "INSERT INTO history_event_tasks (project_id, task_id, at, seq) VALUES (?, ?, 42, ?)",
  );
  database.exec("BEGIN");
  try {
    for (let seq = 1; seq <= count; seq += 1) {
      insertEvent.run(projectId, seq, `Event ${seq}`);
      insertTask.run(projectId, taskId, seq);
      if (seq % 2 === 0) insertTask.run(projectId, "task-secondary", seq);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function explain(database, query) {
  return database.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params)
    .map(row => row.detail);
}

function explainOpcodes(database, query) {
  return database.prepare(`EXPLAIN ${query.sql}`).all(...query.params);
}

function assertIndexedPlan(details) {
  assert.ok(details.some(detail => detail.includes("USING") && detail.includes("INDEX")), details.join("\n"));
  assert.ok(details.every(detail => !/\bSCAN\b|TEMP B-TREE/i.test(detail)), details.join("\n"));
}

test("record is idempotent, rejects replay collisions, and preserves append-time order", () => {
  const { database, repository } = memoryRepository();
  try {
    const first = event(1, { at: 1000, taskIds: ["task-z", "task-a", "task-z"] });
    const recorded = repository.record(first);
    assert.equal(recorded.inserted, true);
    assert.deepEqual(recorded.event.taskIds, ["task-a", "task-z"]);

    const replay = repository.record({ ...first, taskIds: ["task-a", "task-z"] });
    assert.equal(replay.inserted, false);
    assert.deepEqual(replay.event, recorded.event);

    assert.throws(() => repository.record({ ...first, title: "changed replay" }),
      HistoryReplayCollisionError);
    assert.throws(() => repository.record(event(2, { at: 999 })), /must not move backwards/);

    // Source time is not publication time: an older source event must be recorded at append time.
    const appended = repository.record(event(2, { at: 1001 }));
    assert.equal(appended.inserted, true);
    assert.equal(appended.event.at, 1001);
    assert.throws(() => database.prepare(
      "UPDATE history_events SET title = 'mutable' WHERE project_id = 'project-a' AND seq = 1",
    ).run(), /immutable/);
  } finally {
    database.close();
  }
});

test("approval target and optional non-approval target round-trip canonically", () => {
  const { database, repository } = memoryRepository();
  try {
    const target = {
      taskId: "task-a",
      repositoryId: "repository-a",
      prNumber: 123,
      head: "feature/head",
      base: "main",
      revision: 4,
    };
    const approval = repository.record(event(1, { kind: "approval", target }));
    assert.deepEqual(approval.event.target, target);

    const review = repository.record(event(2, { kind: "review", target }));
    assert.deepEqual(review.event.target, target);
    assert.deepEqual(repository.list({ projectId: "project-a" }).events.map(item => item.target), [target, target]);
  } finally {
    database.close();
  }
});

test("eight distinct associations are retained and a ninth is rejected by both layers", () => {
  const { database, repository } = memoryRepository();
  try {
    const eight = Array.from({ length: 8 }, (_, index) => `task-${index}`);
    const normalized = repository.record(event(1, { taskIds: [...eight, eight[0]] }));
    assert.equal(normalized.event.taskIds.length, 8);
    assert.deepEqual(normalized.event.taskIds, [...eight].sort());

    assert.throws(() => repository.record(event(2, {
      taskIds: [...eight, "task-ninth"],
    })), /Too many associated tasks/);

    repository.record(event(2, { taskIds: [] }));
    const insertNine = database.prepare(
      `INSERT INTO history_event_tasks (project_id, task_id, at, seq) VALUES ${
        Array.from({ length: 9 }, () => "(?, ?, ?, ?)").join(", ")
      }`,
    );
    const values = [...Array.from({ length: 9 }, (_, index) => [
      "project-a", `task-${index}`, 1002, 2,
    ])].flat();
    assert.throws(() => insertNine.run(...values), /more than eight/);
    assert.equal(database.prepare(
      "SELECT COUNT(*) AS count FROM history_event_tasks WHERE project_id = ? AND seq = ?",
    ).get("project-a", 2).count, 0);
  } finally {
    database.close();
  }
});

test("keyset paging preserves every equal-time event and scopes task associations by project", () => {
  const { database, repository } = memoryRepository();
  try {
    insertUniformTimeline(database, "project-a", 1000);
    insertUniformTimeline(database, "project-b", 2);

    const page = repository.list({ projectId: "project-a", from: 42 });
    assert.deepEqual(page.events.map(row => row.seq), Array.from({ length: 20 }, (_, i) => 1000 - i));
    assert.equal(page.hasMore, true);
    assert.deepEqual(page.next, { projectId: "project-a", taskId: null, at: 42, seq: 981 });
    assert.deepEqual(page.events[0].taskIds, ["task-secondary", "task-shared"]);

    const deep = repository.list({
      projectId: "project-a",
      from: 42,
      before: { projectId: "project-a", taskId: null, at: 42, seq: 501 },
    });
    assert.deepEqual(deep.events.map(row => row.seq), Array.from({ length: 20 }, (_, i) => 500 - i));

    const since = repository.list({
      projectId: "project-a",
      from: 42,
      since: { projectId: "project-a", taskId: null, at: 42, seq: 500 },
    });
    assert.deepEqual(since.events.map(row => row.seq), Array.from({ length: 20 }, (_, i) => 1000 - i));
    assert.ok(since.events.every(row => row.seq > 500));

    const collect = ({ projectId, taskId = null }) => {
      const seqs = [];
      let before = null;
      while (true) {
        const nextPage = repository.list({ projectId, taskId, from: 42, before });
        seqs.push(...nextPage.events.map(row => row.seq));
        if (!nextPage.hasMore) return seqs;
        before = nextPage.next;
      }
    };
    const projectSeqs = collect({ projectId: "project-a" });
    assert.deepEqual(projectSeqs, Array.from({ length: 1000 }, (_, i) => 1000 - i));
    assert.equal(new Set(projectSeqs).size, 1000);

    const taskSeqs = collect({ projectId: "project-a", taskId: "task-shared" });
    assert.deepEqual(taskSeqs, projectSeqs);
    assert.equal(new Set(taskSeqs).size, 1000);
    assert.deepEqual(collect({ projectId: "project-b", taskId: "task-shared" }), [2, 1]);

    const emptyTail = repository.list({
      projectId: "project-a",
      from: 42,
      since: { projectId: "project-a", taskId: null, at: 42, seq: 1000 },
      before: { projectId: "project-a", taskId: null, at: 42, seq: 999 },
    });
    assert.deepEqual(emptyTail.events, []);
    assert.equal(emptyTail.hasMore, false);
  } finally {
    database.close();
  }
});

test("task history keeps its bounded project-scoped pages when an event arrives", () => {
  const { database, repository } = memoryRepository();
  try {
    const scope = { projectId: "project-a", taskId: "task-shared" };
    insertUniformTimeline(database, scope.projectId, 40, scope.taskId);
    insertUniformTimeline(database, "project-b", 42, scope.taskId);
    repository.record(event(41, { at: 42 }));

    const first = repository.list(scope);
    assert.deepEqual(first.events.map(row => row.seq), Array.from({ length: 20 }, (_, i) => 40 - i));
    assert.equal(first.hasMore, true);
    assert.deepEqual(first.next, { ...scope, at: 42, seq: 21 });

    repository.record(event(42, { projectId: scope.projectId, at: 42, taskIds: [scope.taskId] }));

    const second = repository.list({ ...scope, before: first.next });
    assert.deepEqual(second.events.map(row => row.seq), Array.from({ length: 20 }, (_, i) => 20 - i));
    assert.equal(second.hasMore, false);
    assert.equal(second.next, null);

    const refreshed = repository.list(scope);
    assert.deepEqual(refreshed.events.map(row => row.seq),
      [42, ...Array.from({ length: 19 }, (_, i) => 40 - i)]);
    for (const row of [...first.events, ...second.events, ...refreshed.events]) {
      assert.equal(row.projectId, scope.projectId);
      assert.ok(row.taskIds.includes(scope.taskId));
    }
  } finally {
    database.close();
  }
});

test("deep equal-time seeks and task hydration use bounded indexed queries", () => {
  const { database, repository } = memoryRepository();
  try {
    insertUniformTimeline(database, "project-a", 1000);
    const cursor = { projectId: "project-a", taskId: null, at: 42, seq: 1000 };
    const nextCursor = { ...cursor, seq: 999 };
    const projectQuery = buildHistoryPageQuery({
      projectId: "project-a", from: 42, since: cursor, before: nextCursor,
    });
    const projectPlan = explain(database, projectQuery);
    assertIndexedPlan(projectPlan);
    assert.ok(projectPlan.some(detail => detail.includes("history_events_project_page") &&
      detail.includes("(at,seq)>(?,?)") && detail.includes("(at,seq)<(?,?)")), projectPlan.join("\n"));

    const projectOps = explainOpcodes(database, projectQuery);
    const seek = projectOps.find(row => row.opcode === "SeekGE" || row.opcode === "SeekGT");
    const stop = projectOps.find(row => row.opcode === "IdxGT" || row.opcode === "IdxGE");
    assert.equal(seek?.p4, "3", "project seek includes project, at, and seq");
    assert.equal(stop?.p4, "3", "project stop includes project, at, and seq");

    const taskCursor = { projectId: "project-a", taskId: "task-shared", at: 42, seq: 1000 };
    const taskQuery = buildHistoryPageQuery({
      projectId: "project-a", taskId: "task-shared", from: 42,
      since: taskCursor, before: { ...taskCursor, seq: 999 },
    });
    const taskPlan = explain(database, taskQuery);
    assertIndexedPlan(taskPlan);
    assert.ok(taskPlan.some(detail => detail.includes("history_event_tasks_task_page") &&
      detail.includes("(at,seq)>(?,?)") && detail.includes("(at,seq)<(?,?)")), taskPlan.join("\n"));
    const taskOps = explainOpcodes(database, taskQuery);
    const taskSeek = taskOps.find(row => row.opcode === "SeekGE" || row.opcode === "SeekGT");
    const taskStop = taskOps.find(row => row.opcode === "IdxGT" || row.opcode === "IdxGE");
    assert.equal(taskSeek?.p4, "4", "task seek includes project, task, at, and seq");
    assert.equal(taskStop?.p4, "4", "task stop includes project, task, at, and seq");

    const batchQuery = buildHistoryTaskBatchQuery("project-a", Array.from({ length: 20 }, (_, i) => 1000 - i));
    const batchPlan = explain(database, batchQuery);
    assertIndexedPlan(batchPlan);
    assert.ok(batchPlan.some(detail => detail.includes("sqlite_autoindex_history_event_tasks_1")),
      batchPlan.join("\n"));
    assert.throws(() => buildHistoryTaskBatchQuery("project-a", Array(21).fill(1)), /1\.\.20/);

    let selectCalls = 0;
    let batchSql = "";
    const countedDatabase = {
      exec: sql => database.exec(sql),
      prepare(sql) {
        const statement = database.prepare(sql);
        return new Proxy(statement, {
          get(target, property) {
            const value = Reflect.get(target, property, target);
            if (property === "all") return (...params) => {
              if (/^\s*SELECT\b/i.test(sql)) {
                selectCalls += 1;
                if (/FROM history_event_tasks\b/i.test(sql)) batchSql = sql;
              }
              return value.apply(target, params);
            };
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    };
    const countedRepository = new HistorySqliteRepository(countedDatabase);
    const hydratedPage = countedRepository.list({ projectId: "project-a", from: 42 });
    assert.equal(hydratedPage.events.length, 20);
    assert.equal(selectCalls, 2, "one page query and one indexed task batch, independent of page size");
    assert.equal((batchSql.match(/\?/g) ?? []).length, 21,
      "the association batch includes the project id and only the 20 visible page events");
  } finally {
    database.close();
  }
});
