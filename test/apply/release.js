const t = require('tap')
const { join } = require('path')
const setup = require('../setup.js')
const yaml = require('yaml')
const vm = require('node:vm')
const { createRequire } = require('node:module')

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
  t.match(release, 'Publication: staging in progress')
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
  const workflow = yaml.parse(release)
  const publishedWorkflow = yaml.parse(publication)
  const postRelease = workflow.jobs['post-release-integration']
  t.match(
    postRelease.steps.find(step => step.name === 'Mark release PR staged').if,
    "needs.release-integration.result == 'success' && steps.staging.outputs.state == 'staged'",
  )
  for (const step of postRelease.steps.filter(entry => entry.with?.script)) {
    t.doesNotThrow(() => new vm.Script(`(async () => { ${step.with.script}\n})`))
  }
  const stateScript = await s.readFile('.github/scripts/release-state.js')
  const stageScript = await s.readFile('.github/scripts/stage-release.js')
  t.doesNotThrow(() => new vm.Script(stateScript))
  t.doesNotThrow(() => new vm.Script(stageScript))
  for (const job of Object.values(publishedWorkflow.jobs)) {
    for (const step of (job.steps || []).filter(entry => entry.with?.script)) {
      t.doesNotThrow(() => new vm.Script(`(async () => { ${step.with.script}\n})`))
    }
  }
  const commentScript = postRelease.steps.find(step => step.name === 'Create Release PR Comment Text').with.script
  for (const state of ['staged', 'none']) {
    const body = await vm.runInNewContext(`(async () => { ${commentScript}\n})()`, {
      process: {
        env: {
          RESULT: 'white_check_mark',
          BODY: '## Release Workflow\n- Publication: staging in progress',
          STAGING_STATE: state,
          STAGING_SUMMARY: 'The package table',
        },
      },
    })
    t.match(
      body,
      state === 'staged'
        ? 'Publication: staged; awaiting maintainer approval'
        : 'Publication: staging incomplete; reconcile before approval or retry',
    )
    t.match(body, 'The package table')
  }
  const resultScript = publishedWorkflow.jobs.result.steps[0].with.script
  let publishedComment
  const github = {
    paginate: async () => [
      {
        id: 1,
        user: { login: 'github-actions[bot]' },
        body: [
          '## Release Workflow',
          '- Publication: staged; awaiting maintainer approval',
          'stage-release-123-1',
          '### Staged packages',
          '| pkg | 1.0.0 | latest | stage-id | staged |',
          '#### 1. Review the stages',
          'npm stage approve stage-id',
        ].join('\n'),
      },
    ],
    rest: {
      issues: {
        listComments: () => {},
        updateComment: async ({ body }) => {
          publishedComment = body
        },
        createComment: async () => {},
      },
    },
  }
  await vm.runInNewContext(`(async () => { ${resultScript}\n})()`, {
    github,
    context: { repo: { owner: 'test', repo: 'repo' }, runId: 456 },
    process: { env: { PR_NUMBER: '6', STAGING_RUN_ID: '123', STAGING_ATTEMPT: '1' } },
  })
  t.match(publishedComment, '### Published packages')
  t.match(publishedComment, '| published |')
  t.notMatch(publishedComment, 'npm stage approve')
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
  t.notOk(await s.exists('.github/scripts/release-state.js'))
})

t.test('an ESM repository can run the generated staged-label step', async t => {
  const s = await setup(t, {
    package: { type: 'module', templateOSS: { publish: true, publishMode: 'stage' } },
  })
  await s.apply()
  const workflow = yaml.parse(await s.readFile('.github/workflows/release.yml'))
  const script = workflow.jobs['post-release-integration'].steps.find(step => step.name === 'Mark release PR staged')
    .with.script
  let labels = ['release-state:none', 'other-label']
  await vm.runInNewContext(`(async () => { ${script}\n})()`, {
    require: createRequire(s.join('package.json')),
    github: {
      rest: {
        issues: {
          addLabels: async ({ labels: added }) => {
            labels.push(...added)
            return { data: labels.map(name => ({ name })) }
          },
          removeLabel: async ({ name }) => {
            labels = labels.filter(label => label !== name)
          },
        },
      },
    },
    context: { repo: { owner: 'test', repo: 'repo' } },
    process: { env: { PR_NUMBER: '6' } },
  })
  t.same(labels, ['other-label', 'release-state:staged'])
})
