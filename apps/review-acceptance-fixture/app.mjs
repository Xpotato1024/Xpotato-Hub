import { enqueue } from '../../packages/hub-delivery/delivery.mjs'
import { evaluateShadow, recordApproval, SHADOW_SCOPE } from '../../packages/hub-review-permit/permit.mjs'

const target = Object.freeze({ repositoryId: 'fixture-repo', pullRequestId: 'fixture-pr' })
const principal = Object.freeze({ ...target, ownerId: 'fixture-owner', scope: SHADOW_SCOPE })
const heads = Object.freeze(['a'.repeat(40), 'b'.repeat(40)])
const bases = Object.freeze(['c'.repeat(40), 'd'.repeat(40)])
const testedShas = Object.freeze(['1', '2', '3', '4'].map(digit => digit.repeat(40)))
const actions = new Set(['approve', 'shadow', 'changes', 'head', 'base'])
const maxBody = 4096

function snapshotFor(baseIndex, headIndex) {
  const baseSha = bases[baseIndex]
  const headSha = heads[headIndex]
  return {
    ownerId: principal.ownerId,
    binding: {
      ...target, baseRef: 'main', baseSha, headSha,
      policyId: 'fixture-policy', evidenceId: `fixture-evidence-${baseIndex}-${headIndex}`,
      dependenciesId: 'fixture-dependencies',
    },
    policy: {
      ciScope: { kind: 'verified-required', baseSha, verified: true },
      requiredChecks: [{ id: 'fixture-check', ciType: 'fixture-ci' }],
      requiredApprovalIds: ['fixture-prerequisite'], requiredDependencyIds: [],
    },
    ciTypeProofs: [{ kind: 'checked-in-ci-type', ciType: 'fixture-ci', baseSha, path: 'fixture-ci.yml', verified: true }],
    checks: [{
      id: 'fixture-check', ciType: 'fixture-ci', headSha, conclusion: 'success', verified: true,
      testedEvidence: {
        kind: 'tested-merge', repositoryId: target.repositoryId, baseSha, headSha,
        testedSha: testedShas[baseIndex * heads.length + headIndex], verified: true,
      },
    }],
    approvals: [{ id: 'fixture-prerequisite', decision: 'approve', actionable: true, verified: true, headSha }],
    dependencies: [],
  }
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

async function readForm(req) {
  if (!/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/iu.test(req.headers['content-type'] ?? '')) {
    return { status: 415 }
  }
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBody) return { status: 413 }
    chunks.push(chunk)
  }
  const fields = new Map()
  const decode = value => decodeURIComponent(value.replaceAll('+', ' '))
  const body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks))
  for (const pair of body.split('&')) {
    const split = pair.indexOf('=')
    if (split < 1) return { status: 400 }
    const name = decode(pair.slice(0, split))
    if (fields.has(name)) return { status: 400 }
    fields.set(name, decode(pair.slice(split + 1)))
  }
  const action = fields.get('action')
  const revision = fields.get('revision')
  const note = fields.get('note')
  if (!actions.has(action) || !/^[0-2]$/u.test(revision ?? '') ||
      fields.size !== (action === 'changes' ? 3 : 2) ||
      (action === 'changes' && (!note?.trim() || note.length > 200))) return { status: 400 }
  return { action, revision, note: note?.trim() }
}

export function createApp() {
  let headIndex = 0
  let baseIndex = 0
  let queue = []
  let pending = Promise.resolve()
  const decisions = new Map()
  const permits = new Map()
  const revision = () => String(headIndex + baseIndex)
  const repository = {
    transact({ decisionId }, transition) {
      const { result, write } = transition({
        nowMs: Date.now(), snapshot: snapshotFor(baseIndex, headIndex), permit: permits.get(decisionId),
      })
      if (write) permits.set(decisionId, write)
      return result
    },
  }

  function page(message = '') {
    const state = decisions.get(revision())
    const status = state === 'shadow' ? 'would-allow' : state === 'approve' ? 'shadow ready' :
      state === 'changes' ? '修正依頼を内部キューに登録済み' : '未決定'
    const viewed = `<input type="hidden" name="revision" value="${revision()}">`
    return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Hub 合成レビュー</title>
<style>body { font-family: system-ui, sans-serif; overflow-wrap: anywhere; }</style>
<h1>Hub 合成レビュー</h1><p>ローカルの合成データです。外部送信はありません。</p>
<p>表示版 ${revision()} ／ head ${heads[headIndex]} ／ base ${bases[baseIndex]}</p>
<p id="status">${status}</p><p>内部キュー ${queue.length} 件 ／ 許可記録 ${permits.size} 件</p>
<p>承認と修正依頼は表示版が古い場合、または同じ版で決定済みの場合に拒否されます。</p>
<p role="status">${message}</p>
<form method="post" action="/action">${viewed}
<button name="action" value="approve">合成承認を記録</button>
<button name="action" value="shadow">合成 shadow を検証</button>
<button name="action" value="head">合成 head を更新</button>
<button name="action" value="base">合成 base を更新</button></form>
<form method="post" action="/action">${viewed}
<label>合成修正メモ <textarea name="note" required maxlength="200"></textarea></label>
<button name="action" value="changes">表示版の合成修正を依頼</button></form></html>`
  }

  async function act({ action, revision: viewed, note }, res) {
    const conflict = message => send(res, 409, page(message))
    if (viewed !== revision()) return conflict('表示版が古いため拒否しました。')
    const state = decisions.get(viewed)
    const decisionId = `fixture-decision-${viewed}`
    const { binding } = snapshotFor(baseIndex, headIndex)
    if (action === 'head' || action === 'base') {
      if (action === 'head' && headIndex + 1 < heads.length) headIndex++
      else if (action === 'base' && baseIndex + 1 < bases.length) baseIndex++
      else return conflict('この合成更新は実施済みです。')
    } else if (action === 'shadow') {
      if (state !== 'approve') return conflict('検証できる未使用の承認がありません。')
      const result = await evaluateShadow(repository, principal, { target, decisionId })
      if (result.kind !== 'would-allow') return conflict('shadow 検証を拒否しました。')
      decisions.set(viewed, 'shadow')
    } else {
      if (state) return conflict('この表示版は決定済みです。')
      if (action === 'approve') {
        const result = await recordApproval(repository, principal, { kind: 'human-approval', id: decisionId, binding })
        if (result.kind !== 'approval-recorded') return conflict('承認を拒否しました。')
      } else {
        const queued = enqueue(queue, {
          requestId: decisionId, repoId: target.repositoryId, base: binding.baseSha, head: binding.headSha,
          scope: 'AGENT', sender: principal.ownerId, provider: 'codex', idempotencyKey: decisionId, request: note,
        })
        if (queued.outcome !== 'queued') return conflict('修正依頼を登録できませんでした。')
        queue = queued.records
      }
      decisions.set(viewed, action)
    }
    res.writeHead(303, { Location: '/', 'Cache-Control': 'no-store' }).end()
  }

  function serialize(operation) {
    const next = pending.then(operation)
    pending = next.catch(() => {})
    return next
  }

  return async (req, res) => {
    try {
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
      if (req.method === 'GET' && req.url === '/') return await serialize(() => send(res, 200, page()))
      if (req.method !== 'POST' || req.url !== '/action') return send(res, 404, 'ページがありません。')
      const expectedHost = `127.0.0.1:${req.socket.localPort}`
      if (req.headers.host !== expectedHost || req.headers.origin !== `http://${expectedHost}`) {
        return send(res, 403, '送信元を拒否しました。')
      }
      let form
      try {
        form = await readForm(req)
      } catch {
        return send(res, 400, 'フォームが不正です。')
      }
      if (form.status === 413) res.setHeader('Connection', 'close')
      if (form.status) return send(res, form.status, 'フォームを受け付けられません。')
      await serialize(() => act(form, res))
    } catch {
      if (!res.headersSent) send(res, 500, '操作を完了できませんでした。')
      else res.destroy()
    }
  }
}
