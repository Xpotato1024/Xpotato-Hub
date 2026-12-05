import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createApp } from './app.mjs'

async function browser(t) {
  const server = createServer(createApp()).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${server.address().port}`
  const send = (body, from = origin) => fetch(`${origin}/action`, {
    method: 'POST', redirect: 'manual', body,
    headers: { Origin: from, 'Content-Type': 'application/x-www-form-urlencoded' },
  })
  const post = (action, revision, note) => send(new URLSearchParams({
    action, revision, ...(note === undefined ? {} : { note }),
  }))
  const get = (path = '/') => fetch(`${origin}${path}`)
  const page = async () => {
    const response = await get()
    assert.equal(response.status, 200)
    return response.text()
  }
  const follow = async (...args) => {
    const response = await post(...args)
    assert.equal(response.status, 303)
    assert.equal(response.headers.get('location'), '/')
    return page()
  }
  return { send, post, get, page, follow }
}

test('approval records a permit, shadow consumes it, and neither queues delivery', async t => {
  const { page, follow, post } = await browser(t)
  const initial = await page()
  const viewed = initial.match(/name="revision" value="(\d+)"/u)[1]
  assert.equal((await post('shadow', viewed)).status, 409)
  assert.match(await follow('approve', viewed), /shadow ready.*内部キュー 0 件 ／ 許可記録 1 件/u)
  assert.equal((await post('approve', viewed)).status, 409)
  assert.equal((await post('changes', viewed, '修正してください')).status, 409)
  assert.match(await follow('shadow', viewed), /would-allow.*内部キュー 0 件 ／ 許可記録 1 件/u)
  assert.equal((await post('shadow', viewed)).status, 409)
})

test('head and base updates lock stale forms even after approval; latest changes only queue', async t => {
  const { follow, post, page } = await browser(t)
  await follow('approve', '0')
  for (const [update, viewed] of [['head', '0'], ['base', '1']]) {
    if (viewed === '1') await follow('approve', viewed)
    await follow(update, viewed)
    for (const action of ['approve', 'changes', 'shadow']) {
      const response = await post(action, viewed, action === 'changes' ? '修正してください' : undefined)
      assert.equal(response.status, 409)
      assert.match(await response.text(), /表示版が古い/u)
    }
  }
  assert.match(await page(), /内部キュー 0 件 ／ 許可記録 2 件/u)
  assert.match(await follow('changes', '2', '<b>合成メモ</b>'), /内部キュー 1 件 ／ 許可記録 2 件/u)
  assert.doesNotMatch(await page(), /合成メモ/u)
  assert.equal((await post('approve', '2')).status, 409)
  assert.equal((await post('shadow', '2')).status, 409)
  assert.equal((await post('changes', '2', '再送')).status, 409)
  assert.match(await page(), /内部キュー 1 件 ／ 許可記録 2 件/u)
})

test('opposite decisions cannot both commit; invalid HTTP input cannot mutate state', async t => {
  const { get, send, post, page } = await browser(t)
  assert.equal((await get('/unknown')).status, 404)
  assert.equal((await send('action=approve&revision=0', 'http://example.invalid')).status, 403)
  for (const body of ['action=unknown&revision=0', 'action=approve&revision=0&revision=0',
    'action=approve&revision=0&ownerId=other', 'action=changes&revision=0&note=%FF',
    `action=changes&revision=0&note=${'a'.repeat(201)}`]) {
    assert.equal((await send(body)).status, 400)
  }
  assert.equal((await send(`action=changes&revision=0&note=${'a'.repeat(4096)}`)).status, 413)
  assert.match(await page(), /内部キュー 0 件 ／ 許可記録 0 件/u)
  const responses = await Promise.all([post('approve', '0'), post('changes', '0', '修正してください')])
  const [approval, changes] = responses.map(response => response.status)
  assert.deepEqual([approval, changes].sort(), [303, 409])
  assert.match(await page(), approval === 303 ? /内部キュー 0 件 ／ 許可記録 1 件/u :
    /内部キュー 1 件 ／ 許可記録 0 件/u)
})
