const assert = require('node:assert/strict')

const states = ['none', 'staged', 'published']

const setReleaseState = async (github, repository, issueNumber, state) => {
  assert(states.includes(state), `Unknown release state: ${state}`)
  assert(Number.isSafeInteger(issueNumber) && issueNumber > 0, 'Expected a release PR number')
  const label = `release-state:${state}`
  const target = { ...repository, issue_number: issueNumber }
  const { data: labels } = await github.rest.issues.addLabels({
    ...target,
    labels: [label],
  })
  for (const current of labels) {
    if (states.some(value => current.name === `release-state:${value}`) && current.name !== label) {
      await github.rest.issues.removeLabel({ ...target, name: current.name })
    }
  }
}

module.exports = setReleaseState
