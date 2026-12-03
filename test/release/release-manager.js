const t = require('tap')
const { execSync } = require('child_process')
const ReleaseManager = require('../../lib/release/release-manager.js')
const { releaseManager } = require('../fixtures/mock-release.js')
const nock = require('nock')

t.test('init', async t => {
  t.rejects(ReleaseManager.run())
  t.rejects(ReleaseManager.run({}))
  t.rejects(ReleaseManager.run({ token: 'ok' }))
  t.rejects(ReleaseManager.run({ token: 'ok', repo: 'ok' }))
  t.doesNotThrow(
    () =>
      new ReleaseManager({
        token: 'ok',
        repo: 'ok',
        pr: 'ok',
        silent: false,
        defaultTag: 'latest',
      }),
  )
})

t.test('mock release manager', async t => {
  const res = await releaseManager(t, { pr: 207 })
  t.matchSnapshot(res)
})

t.test('npm/cli', async t => {
  const res = await releaseManager(t, { pr: 7009, repo: 'npm/cli' })
  t.matchSnapshot(res)
})

t.test('prerelease', async t => {
  const res = await releaseManager(t, { pr: 6673, repo: 'npm/cli' })
  t.matchSnapshot(res)
})

t.test('publish and lockfile', async t => {
  const res = await releaseManager(t, {
    pr: 586,
    repo: 'npm/node-semver',
    publish: true,
    lockfile: true,
    backport: 7,
  })
  t.matchSnapshot(res)
})

t.test('single release', async t => {
  const res = await releaseManager(t, { pr: 586, repo: 'npm/node-semver' })
  t.matchSnapshot(res)
})

t.test('repo doesnt exist', async t => {
  t.rejects(releaseManager(t, { pr: 7009, repo: 'npm/cliiiiiiiii' }))
})

t.test('workspace names', async t => {
  const cwd = t.testdir()
  execSync('npm init -y', { cwd })
  execSync('npm init -y --workspace ws1', { cwd })
  execSync('npm pkg set name="@npmcli/arborist" --workspace ws1', { cwd })
  execSync('npm init -y --workspace libnpmdiff', { cwd })
  t.resolveMatchSnapshot(releaseManager(t, { cwd, pr: 6923, repo: 'npm/cli' }))
})

t.test('wiki 500 error', async t => {
  await t.rejects(releaseManager(t, { pr: 1, repo: 'test/repo' }), /Release process fetch failed with status: 500/)
})

t.test('prerelease filtering', async t => {
  const result = await releaseManager(t, { pr: 207 })
  t.matchSnapshot(result)
})

t.test('backport filtering', async t => {
  const result = await releaseManager(t, { pr: 207 })
  t.matchSnapshot(result)
})

t.test('wiki with headers', async t => {
  const result = await releaseManager(t, { pr: 207 })
  t.matchSnapshot(result)
})

t.test('stage-mode instructions contain only the merge handoff', async t => {
  nock.disableNetConnect()
  t.teardown(() => {
    nock.cleanAll()
    nock.enableNetConnect()
  })
  nock('https://api.github.com')
    .get('/repos/test/repo/pulls/6')
    .reply(200, {
      number: 6,
      body: '\n## [0.1.1]\n',
      base: { ref: 'main', repo: { full_name: 'test/repo' } },
      head: { ref: 'release-please--branches--main' },
    })
  const result = await ReleaseManager.run({
    token: 'test',
    repo: 'test/repo',
    pr: 6,
    defaultTag: 'latest',
    publish: true,
    publishMode: 'stage',
    silent: true,
  })
  t.match(result, '### Release v0.1.1')
  t.match(
    result,
    [
      'gh pr checks 6 -R test/repo --watch',
      'gh pr review 6 -R test/repo --approve',
      'gh pr merge 6 -R test/repo --squash',
    ].join('\n'),
  )
  t.notMatch(result, '- [ ]')
  t.notMatch(result, 'npm stage approve')
  t.notMatch(result, 'workflow run')
  t.ok(nock.isDone(), 'does not fetch a wiki for the default staged process')
})
