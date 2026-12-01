const t = require('tap')
const { join } = require('path')
const setup = require('../setup.js')

t.test('no workspace flags in commands', async t => {
  const s = await setup(t, {
    package: {
      templateOSS: {
        publish: true,
      },
    },
  })
  await s.apply()

  const ciRelease = await s.readFile(join('.github', 'workflows', 'ci-release.yml'))

  t.match(ciRelease, '--ignore-scripts\n')
  t.notMatch(ciRelease, '--ignore-scripts --workspaces --include-workspace-root --if-present\n')

  const release = await s.readFile(join('.github', 'workflows', 'release.yml'))
  t.match(release, '--publish')
  t.match(release, '--backport=""')
  t.match(release, 'needs.update.result')
  t.match(release, 'needs.ci.result')
})

t.test('uses workspace flags in commands', async t => {
  const s = await setup(t, {
    workspaces: {
      a: 'a',
    },
  })
  await s.apply()

  const ciRelease = await s.readFile(join('.github', 'workflows', 'ci-release.yml'))

  t.notMatch(ciRelease, '--ignore-scripts\n')
  t.match(ciRelease, '--ignore-scripts --workspaces --include-workspace-root --if-present\n')
})

t.test('backport', async t => {
  const s = await setup(t, {
    package: {
      templateOSS: {
        backport: 8,
        publish: true,
      },
    },
  })
  await s.apply()

  const ciRelease = await s.readFile(join('.github', 'workflows', 'ci-release.yml'))

  t.match(ciRelease, 'default: release/v8\n')

  const release = await s.readFile(join('.github', 'workflows', 'release.yml'))
  t.match(release, '--publish')
  t.match(release, '--backport="8"')
})

t.test('staging uses OIDC without a publishing token and records the approval handoff', async t => {
  const s = await setup(t, {
    package: {
      templateOSS: {
        publish: true,
        publishMode: 'stage',
        publishCommand: ['node', '.'],
        releaseProcessFile: 'scripts/release-process.md',
      },
    },
  })
  await s.apply()
  const release = await s.readFile('.github/workflows/release.yml')
  const integration = await s.readFile('.github/workflows/release-integration.yml')
  const publication = await s.readFile('.github/workflows/release-published.yml')
  t.match(release, '--publishMode=stage')
  t.match(release, '--releaseProcessFile="scripts/release-process.md"')
  t.match(release, 'Publication: awaiting OIDC staging and maintainer approval')
  t.match(release, 'steps.staging.outputs.summary')
  t.notMatch(release, 'PUBLISH_TOKEN')
  t.notMatch(integration, 'PUBLISH_TOKEN')
  t.match(integration, 'id-token: write')
  t.match(integration, 'PUBLISH_COMMAND: \'["node","."]\'')
  t.notMatch(integration, 'PREPARE_COMMAND')
  t.match(integration, 'node .github/scripts/stage-release.js stage')
  t.match(integration, 'if: always()')
  t.match(publication, 'node .github/scripts/stage-release.js verify')
  t.match(publication, 'Create GitHub releases and tags after npm publication')
  t.match(publication, '--publishMode=stage --releaseFile=')
  t.match(release, '--defaultTag="latest" --publishMode=stage')
  t.match(release, '(GitHub release pending npm publication)')
  t.notMatch(publication, 'id-token: write')
  t.ok(await s.exists('.github/scripts/stage-release.js'))
})

t.test('direct publishing retains its token workflow and does not add staging files', async t => {
  const s = await setup(t, { package: { templateOSS: { publish: true } } })
  await s.apply()
  const integration = await s.readFile('.github/workflows/release-integration.yml')
  t.match(integration, 'PUBLISH_TOKEN')
  t.match(integration, 'npm publish --provenance')
  t.notOk(await s.exists('.github/workflows/release-published.yml'))
  t.notOk(await s.exists('.github/scripts/stage-release.js'))
})
