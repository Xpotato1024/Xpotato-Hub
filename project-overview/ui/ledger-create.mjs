const DATABASE_NAME = "hub-task-create";
const STORE_NAME = "outbox";
const STALE_REVISION = "HUB_TASK_STALE_REVISION";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

class TaskCreateError extends Error {}

function openOutbox(win) {
  return new Promise((resolve, reject) => {
    const request = win.indexedDB.open(DATABASE_NAME, 1);

    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME, { keyPath: "commandId" });
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new TaskCreateError("起票データベースを開けません。"));
    request.onsuccess = () => resolve(request.result);
  });
}

function accessOutbox(database, update) {
  return new Promise((resolve, reject) => {
    const transaction = update
      ? database.transaction(STORE_NAME, "readwrite", { durability: "strict" })
      : database.transaction(STORE_NAME, "readonly");

    let result = null;
    let failure;

    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => reject(failure ?? transaction.error);

    if (update && transaction.durability !== "strict") {
      failure = new TaskCreateError("このブラウザーでは起票データを確実に保存できません。");
      transaction.abort();
      return;
    }

    const store = transaction.objectStore(STORE_NAME);
    const request = store.getAll();

    request.onsuccess = () => {
      try {
        const rows = request.result;
        if (rows.length > 1) {
          throw new TaskCreateError("保存済みの起票データが重複しています。");
        }

        const current = rows[0] ?? null;
        result = current;
        if (update) {
          const replacement = update(current);
          if (current && current.commandId !== replacement?.commandId) {
            store.delete(current.commandId);
          }
          if (replacement) {
            store.put(replacement);
          }
          result = replacement;
        }
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
  });
}

function sameRow(first, second) {
  return first?.commandId === second?.commandId && first?.state === second?.state;
}

function readLedger(value) {
  const revision = value?.revision;
  if (!Number.isSafeInteger(revision) || revision < 1 || !Array.isArray(value.tasks) ||
      (value.workflow !== undefined && !Array.isArray(value.workflow.commands))) {
    throw new TaskCreateError("台帳の応答を確認できません。");
  }

  return value;
}

function creationReceipt(ledger, row) {
  const taskId = row.body.task.id;
  if (!ledger.tasks.some(task => task.id === taskId)) return undefined;
  return (ledger.workflow?.commands ?? []).find(command =>
    command?.actorId === "local-owner" &&
    command.taskId === taskId &&
    command.operation === "task.create");
}

export function mountTaskCreate(doc, win, { onCreated }) {
  const panel = doc.getElementById("task-create-panel");
  const form = doc.getElementById("task-create-form");
  const title = doc.getElementById("task-create-title");
  const project = doc.getElementById("task-create-project");
  const projectOptions = doc.getElementById("task-create-project-options");
  const owner = doc.getElementById("task-create-owner");
  const nextAction = doc.getElementById("task-create-next");
  const submit = doc.getElementById("task-create-submit");
  const recover = doc.getElementById("task-create-recover");
  const message = doc.getElementById("task-create-message");
  const fields = [title, project, owner, nextAction];
  const controller = new win.AbortController();

  let database;
  let row = null;
  let projects = new Set();
  let ready = false;
  let busy = false;
  let disposed = false;
  let activation;

  panel.hidden = true;
  renderControls();

  function renderControls() {
    const pending = row?.state === "pending";
    const editingDisabled = !ready || busy || pending;
    for (const field of fields) field.disabled = editingDisabled;
    submit.disabled = editingDisabled;
    recover.hidden = !pending;
    recover.disabled = !ready || busy || !pending;
  }

  function setMessage(text) {
    if (!disposed) message.textContent = text;
  }

  function setLedger(value) {
    projects = new Set(
      value.tasks.map((task) => task?.project).filter(
        (label) => typeof label === "string" && label.length > 0
      )
    );
    projectOptions.replaceChildren(...Array.from(projects, (label) => {
      const option = doc.createElement("option");
      option.value = label;
      return option;
    }));
    project.setCustomValidity("");
  }

  function showRow(value) {
    row = value;
    if (row) {
      const task = row.body.task;
      title.value = task.title;
      project.value = task.project;
      owner.value = task.owner;
      nextAction.value = task.nextAction;
      project.setCustomValidity("");
      panel.open = true;
    }
    renderControls();
  }

  function requestLedger(options = {}) {
    return win.fetch("/api/tasks", {
      mode: "same-origin",
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
      ...options
    });
  }

  async function loadLedger() {
    const response = await requestLedger();
    if (response.status !== 200 ||
        response.headers.get("X-Hub-Local-Management")?.trim() !== "available") {
      throw new TaskCreateError("この接続では手動起票を利用できません。");
    }
    return readLedger(await response.json());
  }

  async function replaceRow(expected, replacement) {
    return accessOutbox(database, (current) => {
      if (!sameRow(current, expected)) {
        throw new TaskCreateError("保存済みの起票データが別の画面で更新されました。");
      }
      return replacement;
    });
  }

  async function finishCreated(record, confirmedLedger) {
    const receipt = creationReceipt(confirmedLedger, record);
    if (!receipt) {
      throw new TaskCreateError("起票の記録を確認できません。同じ内容で登録を再試行できます。");
    }

    await accessOutbox(database, current => sameRow(current, record) ? null : current);
    if (disposed) return;

    form.reset();
    setLedger(confirmedLedger);
    showRow(null);
    setMessage(receipt.commandId === record.commandId
      ? "タスクを起票しました。" : "別の画面で登録されたタスクを開きます。");
    try {
      await onCreated(record.body.task.id);
    } catch {
      setMessage("タスクを起票しました。画面の更新に失敗しました。");
    }
  }

  async function sendPending(record) {
    if (disposed) return;

    const response = await requestLedger({
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(record.body)
    });

    if (response.status === 200) {
      const confirmedLedger = readLedger(await response.json());
      if (creationReceipt(confirmedLedger, record)?.commandId !== record.commandId) {
        throw new TaskCreateError("元の登録操作を確認できません。同じ内容で登録を再試行できます。");
      }
      await finishCreated(record, confirmedLedger);
      return;
    }

    if (response.status === 409) {
      const problem = await response.json().catch(() => null);
      const code = problem?.code;
      if (code === STALE_REVISION) {
        const draft = await replaceRow(record, { ...record, state: "draft" });
        if (disposed) return;
        showRow(draft);
        setMessage("台帳が更新されました。入力内容を確認して、もう一度起票してください。");
        return;
      }
    }

    throw new TaskCreateError("起票の結果を確認できません。同じ内容で登録を再試行できます。");
  }

  async function run(action) {
    if (!ready || busy || disposed) return;

    busy = true;
    renderControls();
    try {
      await action();
    } catch (error) {
      if (disposed) return;

      try {
        const saved = await accessOutbox(database);
        if (disposed) return;
        if (row?.commandId === saved?.commandId && saved && !sameRow(row, saved)) {
          // 同じ操作の保存状態だけを引き継ぐ。他画面の入力とは混ぜない。
          showRow(saved);
        } else if (row?.state === "draft" && !sameRow(row, saved)) {
          // 確実に未受理だった下書きだけ解除し、現在の入力は消さない。
          showRow(null);
        }
        // 保存結果が不明な送信は、別画面が保存データを片付けても
        // 元の操作IDのままにする。新規登録へ戻すと二重登録になり得る。
      } catch {
        if (disposed) return;
        ready = false;
        activation = undefined;
        database?.close();
        database = undefined;
        setMessage("保存済みの起票データを確認できません。");
        return;
      }

      setMessage(error instanceof TaskCreateError
        ? error.message
        : row?.state === "pending"
          ? "起票の結果を確認できません。同じ内容で登録を再試行できます。"
          : "起票を開始できませんでした。入力内容を確認して再度お試しください。");
    } finally {
      busy = false;
      if (!disposed) renderControls();
    }
  }

  function validateProject(labels, label) {
    const valid = labels.size === 0 || labels.has(label);
    project.setCustomValidity(valid ? "" : "候補に表示されるプロジェクト名を入力してください。");
    return valid;
  }

  function handleSubmit(event) {
    event.preventDefault();
    if (!ready || busy || disposed || row?.state === "pending") return;

    title.setCustomValidity(title.value.trim() ? "" : "タイトルを入力してください。");
    validateProject(projects, project.value);
    if (!form.reportValidity()) return;

    const values = {
      title: title.value.trim(),
      project: project.value,
      owner: owner.value.trim(),
      nextAction: nextAction.value.trim()
    };
    if (Object.values(values).some(value => !value.trim())) {
      setMessage("すべての項目を入力してください。");
      return;
    }
    const previous = row;

    void run(async () => {
      const currentLedger = await loadLedger();
      if (disposed) return;

      if (previous && creationReceipt(currentLedger, previous)?.commandId === previous.commandId) {
        await finishCreated(previous, currentLedger);
        return;
      }

      setLedger(currentLedger);
      if (!validateProject(projects, values.project)) {
        setMessage("候補に表示されるプロジェクト名を入力してください。");
        return;
      }

      const task = Object.freeze({
        id: previous?.body.task.id ?? win.crypto.randomUUID(),
        project: projects.size ? values.project : values.project.trim(),
        title: values.title,
        status: "未確認",
        nextAction: values.nextAction,
        owner: values.owner,
        deadline: null,
        updatedAt: new Date().toISOString(),
        verifiedAt: null,
        sourceUrl: null,
        progressThread: null,
        progressRef: null,
        notes: "",
        completionNote: ""
      });
      const commandId = win.crypto.randomUUID();
      const body = Object.freeze({
        revision: currentLedger.revision,
        task,
        create: true,
        reason: "手動起票",
        commandId
      });

      const pending = await replaceRow(previous, { commandId, state: "pending", body });
      if (disposed) return;
      showRow(pending);
      setMessage("タスクを起票しています。");
      await sendPending(pending);
    });
  }

  function handleRecover(event) {
    event.preventDefault();
    if (row?.state !== "pending") return;
    const pending = row;

    void run(async () => {
      setMessage("起票の記録を確認しています。");
      const currentLedger = await loadLedger();
      if (disposed) return;
      setLedger(currentLedger);

      if (creationReceipt(currentLedger, pending)) {
        await finishCreated(pending, currentLedger);
        return;
      }

      const saved = await accessOutbox(database);
      if (!sameRow(saved, pending)) {
        throw new TaskCreateError("保存済みの起票データが別の画面で更新されました。");
      }
      await sendPending(pending);
    });
  }

  async function activatePanel() {
    try {
      const currentLedger = await loadLedger();
      if (disposed) return;

      setLedger(currentLedger);
      panel.hidden = false;
      database = await openOutbox(win);
      if (disposed) {
        database.close();
        return;
      }

      const saved = await accessOutbox(database);
      if (disposed) return;
      showRow(saved);

      if (saved?.state === "pending") {
        setMessage("前回の起票結果を確認できていません。同じ内容で登録を再試行できます。");
      } else if (saved?.state === "draft") {
        setMessage("保存済みの入力内容を確認して、もう一度起票してください。");
      } else {
        setMessage("");
      }

      if (!disposed) ready = true;
    } catch (error) {
      database?.close();
      database = undefined;
      activation = undefined;
      setMessage(error instanceof TaskCreateError
        ? error.message
        : "台帳または保存済みの起票データを読み込めません。");
    } finally {
      if (!disposed) renderControls();
    }
  }

  function activate() {
    if (disposed || !LOCAL_HOSTS.has(win.location.hostname)) return Promise.resolve();
    activation ??= activatePanel();
    return activation;
  }

  function clearProjectValidity() {
    project.setCustomValidity("");
  }

  function clearTitleValidity() {
    title.setCustomValidity("");
  }

  form.addEventListener("submit", handleSubmit);
  recover.addEventListener("click", handleRecover);
  project.addEventListener("input", clearProjectValidity);
  title.addEventListener("input", clearTitleValidity);

  function dispose() {
    if (disposed) return;
    disposed = true;
    controller.abort();
    database?.close();
    form.removeEventListener("submit", handleSubmit);
    recover.removeEventListener("click", handleRecover);
    project.removeEventListener("input", clearProjectValidity);
    title.removeEventListener("input", clearTitleValidity);
    panel.hidden = true;
  }

  return { activate, dispose };
}
