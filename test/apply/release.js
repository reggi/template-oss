const t = require('tap')
const { join } = require('path')
const setup = require('../setup.js')
const yaml = require('yaml')
const vm = require('node:vm')
const { createRequire } = require('node:module')

const assertAppendOnlyComments = (t, workflow) => {
  const steps = Object.values(workflow.jobs).flatMap(job => job.steps || [])
  for (const step of steps.filter(entry => entry.uses?.startsWith('peter-evans/create-or-update-comment@'))) {
    t.type(step.with['issue-number'], 'string', `${step.name} creates a new PR comment`)
    t.notOk(step.with['comment-id'] || step.with['edit-mode'], `${step.name} never edits an existing comment`)
  }
  t.notOk(
    steps.some(step => step.uses?.startsWith('peter-evans/find-comment@')),
    'release reporting does not look up comments to edit',
  )
  const manager = workflow.jobs.update.steps.find(step => step.id === 'create-comment')
  t.match(manager?.with?.body, '## Release Manager')
  t.match(manager?.with?.body, '${{ steps.comment-text.outputs.result }}')
  const hook = workflow.jobs.update.steps.find(step => step.name === 'Run Post Pull Request Actions')
  t.match(hook.run, '--commentId="${{ steps.create-comment.outputs.comment-id }}"')
}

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
  const readinessWorkflow = yaml.parse(await s.readFile('.github/workflows/release-readiness.yml'))
  t.match(readinessWorkflow.on.pull_request_target.types, [
    'opened',
    'reopened',
    'edited',
    'synchronize',
    'ready_for_review',
    'labeled',
    'unlabeled',
  ])
  const readinessSteps = readinessWorkflow.jobs.readiness.steps
  t.match(readinessSteps[0].with, {
    ref: '${{ github.event.pull_request.base.sha }}',
    'persist-credentials': false,
  })
  t.match(readinessSteps[1].with.script, "require('./.github/scripts/release-readiness.js')")
  t.equal(readinessSteps[1].env.PR_SHA, '${{ github.event.pull_request.head.sha }}')
  t.match(readinessSteps[1].with.script, 'headSha: process.env.PR_SHA')
  t.equal(
    workflow.jobs.update.steps.find(step => step.name === 'Check release readiness').env.PR_SHA,
    '${{ steps.commit.outputs.sha }}',
  )
  t.match(
    workflow.jobs.update.steps.find(step => step.name === 'Check release readiness').with.script,
    'headSha: process.env.PR_SHA',
  )
  t.ok(
    workflow.jobs.update.steps.findIndex(step => step.name === 'Check release readiness') >
      workflow.jobs.update.steps.findIndex(step => step.name === 'Commit'),
    'checks the final PR head after the release commit is updated',
  )
  const verifySteps = publishedWorkflow.jobs.verify.steps
  t.ok(
    verifySteps.findIndex(step => step.name === 'Refresh release readiness after finalization') >
      verifySteps.findIndex(step => step.name === 'Create GitHub releases and tags after npm publication'),
    'unblocks the next release only after GitHub finalization',
  )
  assertAppendOnlyComments(t, workflow)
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
  const readinessScript = await s.readFile('.github/scripts/release-readiness.js')
  t.doesNotThrow(() => new vm.Script(readinessScript))
  t.doesNotThrow(() => new vm.Script(stateScript))
  t.doesNotThrow(() => new vm.Script(stageScript))
  for (const job of Object.values(publishedWorkflow.jobs)) {
    for (const step of (job.steps || []).filter(entry => entry.with?.script)) {
      t.doesNotThrow(() => new vm.Script(`(async () => { ${step.with.script}\n})`))
    }
  }
  const commentScript = postRelease.steps.find(step => step.name === 'Create Release PR Comment Text').with.script
  t.equal(postRelease.steps.find(step => step.id === 'conclusion').if, 'always()')
  t.match(
    postRelease.steps.find(step => step.id === 'conclusion').run,
    "contains(steps.*.outcome, 'failure')",
    'reports failures in the reporting job itself',
  )
  t.equal(postRelease.steps.find(step => step.id === 'comment-text').if, 'always()')
  t.equal(
    postRelease.steps.find(step => step.name === 'Create Release PR Comment').if,
    'always() && steps.comment-text.outputs.result',
    'appends the report even after an earlier step fails',
  )
  for (const id of ['staging-record', 'staging']) {
    t.notOk(
      postRelease.steps.find(step => step.id === id)['continue-on-error'],
      'record download and parsing failures still fail the job',
    )
  }
  for (const [state, result] of [
    ['staged', 'white_check_mark'],
    ['none', 'white_check_mark'],
    ['none', 'x'],
  ]) {
    const body = await vm.runInNewContext(`(async () => { ${commentScript}\n})()`, {
      process: {
        env: {
          RESULT: result,
          STAGING_STATE: state,
          STAGING_SUMMARY: 'The package table',
          RECORD_DOWNLOAD: 'success',
          SUMMARY_READ: 'success',
          RUN_ATTEMPT: '2',
        },
      },
      context: { repo: { owner: 'test', repo: 'repo' }, runId: 123 },
    })
    t.match(body, '## Release Workflow')
    t.match(body, `Workflow run: :${result}:`)
    t.match(body, 'https://github.com/test/repo/actions/runs/123')
    t.match(body, '/actions/runs/123/attempts/2')
    t.match(
      body,
      state === 'staged'
        ? 'Publication: staged; awaiting maintainer approval'
        : 'Publication: staging incomplete; reconcile before approval or retry',
    )
    t.match(body, 'The package table')
    if (result === 'x') {
      t.match(body, 'The post-release workflow failed for this release.')
    }
  }
  for (const [download, read] of [
    ['failure', 'skipped'],
    ['success', 'failure'],
    ['skipped', 'skipped'],
  ]) {
    const body = await vm.runInNewContext(`(async () => { ${commentScript}\n})()`, {
      process: {
        env: {
          RESULT: 'x',
          RECORD_DOWNLOAD: download,
          SUMMARY_READ: read,
          RUN_ATTEMPT: '2',
          STAGING_STATE: 'staged',
          STAGING_SUMMARY: 'Untrusted partial summary: npm stage approve unsafe-id',
        },
      },
      context: { repo: { owner: 'test', repo: 'repo' }, runId: 123 },
    })
    t.match(body, 'Publication: staging status unavailable; reconcile before approval or retry')
    t.match(body, 'Expected artifact: `stage-release-123-2`')
    t.match(body, `Artifact download: ${download}`)
    t.match(body, `Summary read: ${read}`)
    t.match(body, 'A missing record does not prove that no packages were staged.')
    t.match(body, 'The post-release workflow failed for this release.')
    t.notMatch(body, 'awaiting maintainer approval')
    t.notMatch(body, 'npm stage approve')
    t.notMatch(body, 'undefined')
  }
  const resultScript = publishedWorkflow.jobs.result.steps[0].with.script
  const originalBody = [
    '## Release Workflow',
    '- Publication: staged; awaiting maintainer approval',
    'stage-release-123-1',
    '### Staged packages',
    '| pkg | 1.0.0 | latest | stage-id | staged |',
    '#### 1. Review the stages',
    'npm stage approve stage-id',
  ].join('\n')
  const comments = [{ id: 1, user: { login: 'github-actions[bot]' }, body: originalBody }]
  const created = []
  const github = {
    paginate: async () => comments,
    rest: {
      issues: {
        listComments: () => {},
        updateComment: async () => {
          throw new Error('Release PR comments must never be edited')
        },
        createComment: async comment => {
          created.push(comment)
        },
      },
    },
  }
  await vm.runInNewContext(`(async () => { ${resultScript}\n})()`, {
    github,
    context: { repo: { owner: 'test', repo: 'repo' }, runId: 456 },
    process: { env: { PR_NUMBER: '6', SHA: 'source-sha', INTEGRATION: 'success' } },
  })
  t.equal(created.length, 1)
  t.match(created[0], {
    owner: 'test',
    repo: 'repo',
    issue_number: 6,
    body: /## Published Release/,
  })
  t.match(created[0].body, 'Source: `source-sha`')
  t.match(created[0].body, 'Integration: success')
  t.match(created[0].body, 'https://github.com/test/repo/actions/runs/456')
  t.notMatch(created[0].body, 'npm stage approve')
  t.equal(comments[0].body, originalBody)
  t.notMatch(publication, 'id-token: write')
  t.ok(await s.exists('.github/scripts/stage-release.js'))
})

t.test('direct publishing retains its token workflow and does not add staging files', async t => {
  const s = await setup(t, { package: { templateOSS: { publish: true } } })
  await s.apply()
  const integration = await s.readFile('.github/workflows/release-integration.yml')
  const workflow = yaml.parse(await s.readFile('.github/workflows/release.yml'))
  assertAppendOnlyComments(t, workflow)
  const commentScript = workflow.jobs['post-release-integration'].steps.find(
    step => step.name === 'Create Release PR Comment Text',
  ).with.script
  for (const result of ['white_check_mark', 'x']) {
    const body = await vm.runInNewContext(`(async () => { ${commentScript}\n})()`, {
      context: { repo: { owner: 'test', repo: 'repo' }, runId: 123 },
      process: {
        env: {
          RESULT: result,
          RELEASES: JSON.stringify([
            { pkgName: 'pkg', version: '1.0.0', url: 'https://github.com/test/repo/releases/tag/v1.0.0' },
          ]),
        },
      },
    })
    t.match(body, '`pkg@1.0.0` https://github.com/test/repo/releases/tag/v1.0.0')
    t.match(body, `Workflow run: :${result}: https://github.com/test/repo/actions/runs/123`)
    if (result === 'x') {
      t.match(body, 'The post-release workflow failed for this release.')
    }
  }
  t.match(integration, 'PUBLISH_TOKEN')
  t.match(integration, 'npm publish --provenance')
  t.notOk(await s.exists('.github/workflows/release-published.yml'))
  t.notOk(await s.exists('.github/scripts/stage-release.js'))
  t.notOk(await s.exists('.github/scripts/release-state.js'))
  t.notOk(await s.exists('.github/scripts/release-readiness.js'))
  t.notOk(await s.exists('.github/workflows/release-readiness.yml'))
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
