const t = require('tap')
const { join } = require('path')
const RP = require('release-please')

const setup = (
  t,
  {
    verified = true,
    version = '1.0.0',
    tagSha,
    completed = false,
    open = false,
    staging = false,
    preparing = false,
    createError,
  } = {},
) => {
  const sha = 'a'.repeat(40)
  const calls = { planned: 0, created: 0, claimed: 0, finished: 0, states: [], manifests: [] }
  let labels = ['autorelease: pending', 'release-state:staged', 'other-label']
  let created = completed
  const release = {
    path: '.',
    sha,
    tagName: 'v1.0.0',
    version: '1.0.0',
    pkgName: 'test-pkg',
    prNumber: 1,
    publishTag: 'latest',
    state: 'published',
  }
  const candidate = {
    path: '.',
    sha,
    tag: {
      toString: () => 'v1.0.0',
      version: { toString: () => version },
    },
    pullRequest: {
      number: 1,
      labels: [
        'autorelease: pending',
        ...(staging ? ['autorelease: staging'] : []),
        ...(preparing ? ['autorelease: preparing'] : []),
      ],
    },
  }
  const record = {
    repository: 'test/pkg',
    branch: 'main',
    registry: 'https://registry.npmjs.org/',
    sha,
    verified,
    releases: [release],
  }
  const releaseFile = join(t.testdir({ 'record.json': JSON.stringify(record) }), 'record.json')
  const github = {
    pullRequestIterator: async function* () {
      if (open) {
        yield { number: 1, labels: [...labels] }
      }
    },
    addIssueLabels: async added => {
      calls.claimed++
      candidate.pullRequest.labels.push(...added)
      labels = [...new Set([...labels, ...added])]
    },
    removeIssueLabels: async removed => {
      calls.finished++
      candidate.pullRequest.labels = candidate.pullRequest.labels.filter(label => !removed.includes(label))
      labels = labels.filter(label => !removed.includes(label))
    },
    octokit: {
      paginate: async () => [{ sha }],
      rest: {
        issues: {
          addLabels: async ({ labels: added }) => {
            calls.states.push(...added)
            labels = [...new Set([...labels, ...added])]
            return { data: labels.map(name => ({ name })) }
          },
          removeLabel: async ({ name }) => {
            labels = labels.filter(label => label !== name)
          },
        },
        pulls: {
          get: async () => ({
            data: {
              merged_at: '2026-01-01',
              base: { ref: 'main' },
              merge_commit_sha: sha,
              labels: [{ name: completed ? 'autorelease: tagged' : 'autorelease: staging' }],
            },
          }),
        },
        repos: {
          getContent: async () => ({
            data: {
              content: Buffer.from(JSON.stringify({ name: 'test-pkg' })).toString('base64'),
              encoding: 'base64',
            },
          }),
          getReleaseByTag: async () => {
            if (!created) {
              throw new Error('GitHub release has not been created')
            }
            return { data: { html_url: 'https://github.com/test/pkg/releases/tag/v1.0.0' } }
          },
        },
        git: {
          getRef: async () => {
            if (!created && !tagSha) {
              throw Object.assign(new Error('Tag not found'), { status: 404 })
            }
            return { data: { object: { type: 'commit', sha: tagSha || sha } } }
          },
        },
      },
    },
  }
  const manifest = {
    createPullRequests: async () => (open ? [{ number: 1 }] : []),
    buildReleases: async () => {
      calls.planned++
      return completed || open ? [] : [candidate]
    },
    createReleases: async () => {
      calls.created++
      if (createError) {
        throw createError
      }
      created = true
      return [{ ...release }]
    },
  }
  const ReleasePlease = t.mockRequire('../../lib/release/release-please.js', {
    'release-please': {
      ...RP,
      GitHub: { create: async () => github },
      Manifest: {
        fromManifest: async (...args) => {
          calls.manifests.push(args[4])
          return manifest
        },
      },
      registerChangelogNotes: () => undefined,
      registerVersioningStrategy: () => undefined,
      registerPlugin: () => undefined,
      setLogger: () => undefined,
    },
  })
  return {
    calls,
    labels: () => labels,
    releaseFile,
    run: options =>
      ReleasePlease.run({
        token: 'test',
        repo: 'test/pkg',
        branch: 'main',
        defaultTag: 'latest',
        silent: true,
        publishMode: 'stage',
        ...options,
      }),
  }
}

t.test('staging plans and claims releases without creating GitHub releases or tags', async t => {
  const s = setup(t)
  const result = await s.run()
  t.equal(result.releases[0].tagName, 'v1.0.0')
  t.equal(s.calls.created, 0)
  t.equal(s.calls.claimed, 1)

  const repeat = await s.run()
  t.equal(repeat.releases, null, 'subsequent pushes do not stage the same release again')
  t.equal(s.calls.claimed, 1)
  t.equal(s.calls.created, 0)
})

t.test('open stage-mode release PRs have only release-state:none', async t => {
  const s = setup(t, { open: true })
  await s.run()
  t.same(s.labels(), ['autorelease: pending', 'other-label', 'autorelease: preparing', 'release-state:none'])
})

t.test('pending releases anchor next PR planning without clearing their pending state or restaging', async t => {
  const s = setup(t, { staging: true, preparing: true })
  const result = await s.run()
  t.equal(result.releases, null)
  t.match(s.calls.manifests[1], {
    labels: ['autorelease: pending', 'autorelease: preparing'],
    lastReleaseSha: 'a'.repeat(40),
  })
  t.ok(s.labels().includes('autorelease: pending'))
  t.equal(s.calls.claimed, 0)
  t.equal(s.calls.created, 0)
})

t.test('verified npm publication permits GitHub release creation', async t => {
  const s = setup(t)
  const result = await s.run({ releaseFile: s.releaseFile })
  t.equal(result.pr, null)
  t.equal(s.calls.created, 1)
  t.equal(s.calls.finished, 1)
  t.equal(result.releases[0].url, 'https://github.com/test/pkg/releases/tag/v1.0.0')
  t.same(s.labels(), ['autorelease: pending', 'other-label', 'release-state:published'])
})

t.test('unverified npm publication prevents GitHub release creation', async t => {
  const s = setup(t, { verified: false })
  await t.rejects(s.run({ releaseFile: s.releaseFile }), /Expected a verified staging record/)
  t.equal(s.calls.created, 0)
  t.equal(s.calls.planned, 0)
  t.same(s.calls.states, [])
})

t.test('failed GitHub finalization leaves the staged state unchanged', async t => {
  const s = setup(t, { createError: new Error('GitHub unavailable') })
  await t.rejects(s.run({ releaseFile: s.releaseFile }), /GitHub unavailable/)
  t.ok(s.labels().includes('release-state:staged'))
  t.same(s.calls.states, [])
})

t.test('a changed release plan prevents GitHub release creation', async t => {
  const s = setup(t, { version: '2.0.0' })
  await t.rejects(s.run({ releaseFile: s.releaseFile }), /do not match the verified staging record/)
  t.equal(s.calls.created, 0)
  t.same(s.calls.states, [])
})

t.test('an existing tag at another commit prevents GitHub release creation', async t => {
  const s = setup(t, { tagSha: 'b'.repeat(40) })
  await t.rejects(s.run({ releaseFile: s.releaseFile }), /Existing tag points to another commit/)
  t.equal(s.calls.created, 0)
  t.same(s.calls.states, [])
})

t.test('verification can be repeated after GitHub release creation', async t => {
  const s = setup(t, { completed: true })
  const result = await s.run({ releaseFile: s.releaseFile })
  t.equal(s.calls.created, 0)
  t.equal(s.calls.finished, 0, 'does not try to remove an already removed staging label')
  t.equal(result.releases.length, 1)
  t.ok(s.labels().includes('release-state:published'))
})

t.test('direct publishing still creates GitHub releases immediately', async t => {
  const s = setup(t)
  await s.run({ publishMode: 'direct' })
  t.equal(s.calls.created, 1)
  t.equal(s.calls.planned, 0)
  t.equal(s.calls.claimed, 0)
  t.same(s.calls.states, [])
})
