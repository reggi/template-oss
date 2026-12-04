const t = require('tap')
const assert = require('node:assert/strict')
const RP = require('release-please')
const { PullRequestBody } = require('release-please/build/src/util/pull-request-body.js')
const { Version } = require('release-please/build/src/version.js')
const ChangelogNotes = require('../../lib/release/changelog.js')

t.test('a pending staged release permits a correctly versioned next root/workspace PR', async t => {
  const baseline = 'a'.repeat(40)
  const older = '9'.repeat(40)
  const pending = {
    number: 1,
    title: 'chore: release 0.1.2',
    body: new PullRequestBody([{ version: Version.parse('0.1.2'), notes: 'Already staged' }]).toString(),
    labels: ['autorelease: pending', 'autorelease: staging'],
  }
  const files = {
    'package.json': JSON.stringify({ name: 'pkg', version: '0.1.2' }),
    'packages/child/package.json': JSON.stringify({ name: '@test/child', version: '1.2.0' }),
  }
  const created = []
  const visited = []
  const github = {
    repository: { owner: 'test', repo: 'pkg' },
    octokit: { rest: {} },
    graphql: async () => ({ repository: {} }),
    getFileContentsOnBranch: async path => {
      assert.ok(files[path], `Unexpected file: ${path}`)
      return { parsedContent: files[path], content: files[path], sha: baseline }
    },
    releaseIterator: async function* () {
      yield { tagName: 'v0.1.1', name: 'v0.1.1', sha: older }
    },
    tagIterator: async function* () {},
    mergeCommitIterator: async function* () {
      for (const commit of [
        {
          sha: 'd'.repeat(40),
          message: 'fix: next root change',
          files: ['lib/index.js'],
          pullRequest: { number: 2, body: '' },
        },
        {
          sha: 'c'.repeat(40),
          message: 'fix: next workspace change',
          files: ['packages/child/index.js'],
          pullRequest: { number: 3, body: '' },
        },
        { sha: baseline, message: 'chore: release 0.1.2', files: ['package.json'] },
        { sha: older, message: 'fix: already included in staged release', files: ['lib/index.js'] },
      ]) {
        visited.push(commit.sha)
        yield commit
      }
    },
    pullRequestIterator: async function* (branch, state) {
      assert.equal(branch, 'main')
      if (state === 'MERGED') {
        yield pending
      }
    },
    createPullRequest: async (pr, branch, message, updates) => {
      created.push({ pr, branch, message, updates })
      return { ...pr, number: 10 }
    },
  }
  RP.registerChangelogNotes('readiness-test', ({ github: client }) => new ChangelogNotes(client))
  const changelogSections = require('../../release-please-config.json')['changelog-sections']
  const manifest = new RP.Manifest(
    github,
    'main',
    {
      '.': { releaseType: 'node', includeComponentInTag: false, changelogType: 'readiness-test', changelogSections },
      'packages/child': { releaseType: 'node', component: 'child', changelogType: 'readiness-test', changelogSections },
    },
    {
      '.': Version.parse('0.1.2'),
      'packages/child': Version.parse('1.2.0'),
    },
    {
      labels: ['autorelease: pending', 'autorelease: preparing'],
      lastReleaseSha: baseline,
    },
  )
  const prs = await manifest.createPullRequests()
  t.equal(prs[0].number, 10)
  t.equal(created.length, 1)
  const { pr, updates } = created[0]
  for (const [path, version] of [
    ['package.json', '0.1.3'],
    ['packages/child/package.json', '1.2.1'],
  ]) {
    const update = updates.find(entry => entry.path === path)
    t.equal(JSON.parse(update.updater.updateContent(files[path])).version, version)
  }
  t.match(pr.body, 'next root change')
  t.match(pr.body, 'next workspace change')
  t.notMatch(pr.body, 'already included in staged release')
  t.notOk(visited.includes(older), 'does not scan commits before the pending release source')
  t.same(pending.labels, ['autorelease: pending', 'autorelease: staging'])
})
