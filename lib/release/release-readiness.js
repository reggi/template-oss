const assert = require('node:assert/strict')

const checkName = 'Release readiness'
const preparingLabel = 'autorelease: preparing'
const stagingLabel = 'autorelease: staging'
const names = pr => pr.labels.map(label => (typeof label === 'string' ? label : label.name))
const isRelease = (pr, labels) => names(pr).includes(preparingLabel) || labels.every(label => names(pr).includes(label))

const getPendingLabels = async (github, repo, branch) => {
  const { data } = await github.rest.repos.getContent({
    ...repo,
    path: 'release-please-config.json',
    ref: branch,
  })
  const config = JSON.parse(Buffer.from(data.content, data.encoding).toString('utf8'))
  const labels = config.label === undefined ? ['autorelease: pending'] : config.label.split(',')
  assert(labels.length && labels.every(label => label && label !== preparingLabel), 'Invalid pending release labels')
  return labels
}

const findBlockers = async (github, repo, branch, pendingLabels) => {
  const candidates = new Map()
  for (const labels of new Set([pendingLabels.join(','), stagingLabel])) {
    const issues = await github.paginate(github.rest.issues.listForRepo, {
      ...repo,
      state: 'closed',
      labels,
      per_page: 100,
    })
    for (const issue of issues) {
      if (issue.pull_request) {
        candidates.set(issue.number, issue)
      }
    }
  }
  const blockers = []
  for (const number of candidates.keys()) {
    const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: number })
    const labels = names(pr)
    if (
      pr.merged_at &&
      pr.base.ref === branch &&
      (pendingLabels.every(label => labels.includes(label)) || labels.includes(stagingLabel))
    ) {
      blockers.push(pr)
    }
  }
  return blockers
}

const update = async (github, repo, prNumber, { pendingLabels, headSha } = {}) => {
  const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: prNumber })
  const sha = headSha ?? pr.head.sha
  const checks = await github.paginate(github.rest.checks.listForRef, {
    ...repo,
    ref: sha,
    check_name: checkName,
    filter: 'all',
    per_page: 100,
  })
  const ownChecks = checks.filter(check => check.app?.slug === 'github-actions')
  const write = async (status, conclusion, title, summary) => {
    const parameters = { ...repo, name: checkName, status, output: { title, summary } }
    if (conclusion) {
      parameters.conclusion = conclusion
    }
    if (ownChecks.length) {
      for (const check of ownChecks) {
        await github.rest.checks.update({ ...parameters, check_run_id: check.id })
      }
    } else {
      const { data } = await github.rest.checks.create({ ...parameters, head_sha: sha })
      ownChecks.push(data)
    }
  }
  await write('in_progress', undefined, 'Checking release readiness', 'Checking for unfinished releases.')
  try {
    const labels = pendingLabels || (await getPendingLabels(github, repo, pr.base.ref))
    const blockers = isRelease(pr, labels) ? await findBlockers(github, repo, pr.base.ref, labels) : []
    const conclusion = blockers.length ? 'failure' : 'success'
    const title = blockers.length ? 'Previous release is not finalized' : 'Ready to merge'
    const summary = blockers.length
      ? 'Finish npm publication and GitHub release/tag creation before merging this release PR:\n\n' +
        blockers.map(blocker => `- [${repo.owner}/${repo.repo}#${blocker.number}](${blocker.html_url})`).join('\n')
      : 'No unfinished release blocks this PR. Other required checks must also pass.'
    await write('completed', conclusion, title, summary)
    return { conclusion, blockers: blockers.map(blocker => blocker.number) }
  } catch (error) {
    await write('completed', 'failure', 'Could not verify release readiness', error.message)
    throw error
  }
}

const refresh = async (github, repo, branch) => {
  const labels = await getPendingLabels(github, repo, branch)
  const pullRequests = await github.paginate(github.rest.pulls.list, {
    ...repo,
    state: 'open',
    base: branch,
    per_page: 100,
  })
  for (const pr of pullRequests.filter(entry => isRelease(entry, labels))) {
    await update(github, repo, pr.number, { pendingLabels: labels })
  }
}

module.exports = { getPendingLabels, preparingLabel, update, refresh }
