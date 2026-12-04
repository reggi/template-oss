const t = require('tap')
const assert = require('node:assert/strict')
const readiness = require('../../lib/release/release-readiness.js')

const setup = ({ finished = false, ordinary = false, previousBranch = 'main', merged = true, error } = {}) => {
  const repo = { owner: 'test', repo: 'pkg' }
  const current = {
    number: 10,
    state: 'open',
    base: { ref: 'main' },
    head: { sha: 'b'.repeat(40) },
    labels: ordinary ? [] : ['autorelease: pending', readiness.preparingLabel],
  }
  const previous = {
    number: 1,
    state: 'closed',
    base: { ref: previousBranch },
    merged_at: merged ? '2026-01-01' : null,
    labels: finished
      ? ['autorelease: tagged', 'release-state:published']
      : ['autorelease: pending', 'autorelease: staging'],
    html_url: 'https://github.com/test/pkg/pull/1',
    pull_request: {},
  }
  const checks = []
  const writes = []
  const queries = []
  const github = {
    rest: {
      repos: {
        getContent: async () => ({ data: { content: Buffer.from('{}').toString('base64'), encoding: 'base64' } }),
      },
      issues: { listForRepo: () => {} },
      pulls: {
        list: () => {},
        get: async ({ pull_number: number }) => {
          assert.ok([1, 10].includes(number))
          return { data: number === 1 ? previous : current }
        },
      },
      checks: {
        listForRef: () => {},
        create: async parameters => {
          const check = { id: checks.length + 1, app: { slug: 'github-actions' }, ...parameters }
          checks.push(check)
          writes.push({ ...parameters })
          return { data: check }
        },
        update: async parameters => {
          const check = checks.find(value => value.id === parameters.check_run_id)
          assert.ok(check)
          Object.assign(check, parameters)
          writes.push({ ...parameters })
          return { data: check }
        },
      },
    },
  }
  github.paginate = async (method, parameters) => {
    if (method === github.rest.checks.listForRef) {
      return checks.filter(check => check.head_sha === parameters.ref)
    }
    if (method === github.rest.pulls.list) {
      return [current].filter(pr => pr.base.ref === parameters.base)
    }
    assert.equal(method, github.rest.issues.listForRepo)
    queries.push(parameters)
    if (error) {
      throw error
    }
    return parameters.labels.split(',').every(label => previous.labels.includes(label)) ? [previous] : []
  }
  return { github, repo, current, previous, checks, writes, queries }
}

t.test('a previous unfinished merged release blocks the next release PR', async t => {
  const s = setup()
  const result = await readiness.update(s.github, s.repo, 10)
  t.same(result, { conclusion: 'failure', blockers: [1] })
  t.equal(s.checks.length, 1)
  t.match(s.checks[0], {
    name: 'Release readiness',
    head_sha: s.current.head.sha,
    status: 'completed',
    conclusion: 'failure',
  })
  t.match(s.checks[0].output.summary, '[test/pkg#1](https://github.com/test/pkg/pull/1)')
})

t.test('ordinary PRs remain mergeable while a release is unfinished', async t => {
  const s = setup({ ordinary: true })
  await readiness.update(s.github, s.repo, 10)
  t.equal(s.checks[0].conclusion, 'success')
  t.same(s.queries, [])
})

t.test('a release planning marker cannot bypass the gate by losing its pending label', async t => {
  const s = setup()
  s.current.labels = [readiness.preparingLabel]
  await readiness.update(s.github, s.repo, 10)
  t.equal(s.checks[0].conclusion, 'failure')
})

t.test('a release finalized during lookup no longer blocks the next merge', async t => {
  const s = setup()
  const paginate = s.github.paginate
  s.github.paginate = async (method, parameters) => {
    const result = await paginate(method, parameters)
    if (method === s.github.rest.issues.listForRepo && result.length) {
      s.previous.labels = ['autorelease: tagged', 'release-state:published']
    }
    return result
  }
  await readiness.update(s.github, s.repo, 10)
  t.equal(s.checks[0].conclusion, 'success')
})

t.test('finished, unmerged, and other-branch releases do not block merging', async t => {
  for (const options of [{ finished: true }, { merged: false }, { previousBranch: 'release/v1' }]) {
    const s = setup(options)
    await readiness.update(s.github, s.repo, 10)
    t.equal(s.checks[0].conclusion, 'success')
  }
})

t.test('the staging marker still blocks during partial finalization after pending labels are removed', async t => {
  const s = setup()
  s.previous.labels = ['autorelease: tagged', 'autorelease: staging']
  await readiness.update(s.github, s.repo, 10)
  t.equal(s.checks[0].conclusion, 'failure')
})

t.test('finalization refreshes the same check on the current release PR head', async t => {
  const s = setup()
  await readiness.update(s.github, s.repo, 10)
  s.previous.labels = ['autorelease: tagged', 'release-state:published']
  await readiness.refresh(s.github, s.repo, 'main')
  t.equal(s.checks.length, 1, 'updates the blocking check instead of leaving a stale failure')
  t.equal(s.checks[0].conclusion, 'success')
  s.current.head.sha = 'c'.repeat(40)
  await readiness.refresh(s.github, s.repo, 'main')
  t.equal(s.checks.length, 2)
  t.equal(s.checks[1].head_sha, s.current.head.sha)
  t.equal(s.checks[1].conclusion, 'success')
})

t.test('the known amended SHA is checked even when the PR API still returns its old head', async t => {
  const s = setup()
  await readiness.update(s.github, s.repo, 10)
  const headSha = 'c'.repeat(40)
  await readiness.update(s.github, s.repo, 10, { headSha })
  t.equal(s.checks.length, 2)
  t.match(s.checks[1], { head_sha: headSha, conclusion: 'failure' })
})

t.test('GitHub lookup failures leave a failed check and propagate the error', async t => {
  const s = setup({ error: new Error('GitHub unavailable') })
  await t.rejects(readiness.update(s.github, s.repo, 10), /GitHub unavailable/)
  t.equal(s.checks[0].conclusion, 'failure')
  t.match(s.checks[0].output.summary, 'GitHub unavailable')
  t.notOk(s.writes.some(write => write.conclusion === 'success'))
})

t.test('refresh clears duplicate failures created by concurrent readiness events', async t => {
  const s = setup()
  await readiness.update(s.github, s.repo, 10)
  s.checks.push({ ...s.checks[0], id: 2 })
  s.previous.labels = ['autorelease: tagged', 'release-state:published']
  await readiness.refresh(s.github, s.repo, 'main')
  t.same(
    s.checks.map(check => check.conclusion),
    ['success', 'success'],
  )
})
