const RP = require('release-please')
const { ROOT_PROJECT_PATH } = require('release-please/build/src/manifest.js')
const { CheckpointLogger, logger } = require('release-please/build/src/util/logger.js')
const { DuplicateReleaseError } = RP.Errors
const { readFile } = require('fs/promises')
const assert = require('assert')
const core = require('@actions/core')
const omit = require('just-omit')
const ChangelogNotes = require('./changelog.js')
const NodeWorkspaceFormat = require('./node-workspace-format.js')
const { getPublishTag, noop } = require('./util.js')
const { SemverVersioningStrategy } = require('./semver-versioning-strategy.js')
const setReleaseState = require('./release-state.js')
const { getPendingLabels, preparingLabel } = require('./release-readiness.js')

const stagingLabel = 'autorelease: staging'

/* TODO fix flaky tests and enable coverage */
/* c8 ignore start */
class ReleasePlease {
  #token
  #owner
  #repo
  #branch
  #backport
  #defaultTag
  #overrides
  #silent
  #trace
  #info
  #publishMode
  #releaseFile

  #github
  #octokit
  #manifest
  #pendingReleases = []

  constructor({
    token,
    repo,
    branch,
    backport,
    defaultTag,
    overrides,
    silent,
    trace,
    publishMode = 'direct',
    releaseFile,
  }) {
    assert(token, 'token is required')
    assert(repo, 'repo is required')
    assert(branch, 'branch is required')
    assert(defaultTag, 'defaultTag is required')
    assert(['direct', 'stage'].includes(publishMode), 'Unknown publishMode')
    assert(!releaseFile || publishMode === 'stage', 'releaseFile requires staged publishing')

    this.#token = token
    this.#owner = repo.split('/')[0]
    this.#repo = repo.split('/')[1]
    this.#branch = branch
    this.#backport = backport
    this.#defaultTag = defaultTag
    this.#overrides = overrides
    this.#silent = silent
    this.#trace = trace
    this.#publishMode = publishMode
    this.#releaseFile = releaseFile
  }

  static async run(options) {
    const releasePlease = new ReleasePlease(options)
    await releasePlease.init()
    return releasePlease.run()
  }

  async init() {
    RP.registerChangelogNotes(
      'default',
      ({ github, ...o }) => new ChangelogNotes(github, { ...o, pendingReleases: this.#pendingReleases }),
    )
    RP.registerVersioningStrategy('default', o => new SemverVersioningStrategy(o))
    RP.registerPlugin(
      'node-workspace-format',
      ({ github, targetBranch, repositoryConfig, ...o }) =>
        new NodeWorkspaceFormat(github, targetBranch, repositoryConfig, o),
    )

    if (this.#silent) {
      this.#info = noop
      RP.setLogger(
        Object.entries(logger).reduce((acc, [k, v]) => {
          if (typeof v === 'function') {
            acc[k] = noop
          }
          return acc
        }, {}),
      )
    } else {
      this.#info = core.info
      RP.setLogger(new CheckpointLogger(true, !!this.#trace))
    }

    this.#github = await RP.GitHub.create({
      owner: this.#owner,
      repo: this.#repo,
      token: this.#token,
    })
    this.#octokit = this.#github.octokit
    this.#manifest = await RP.Manifest.fromManifest(this.#github, this.#branch, undefined, undefined, this.#overrides)
  }

  async run() {
    if (this.#releaseFile) {
      return { pr: null, releases: await this.#finalizeReleases() }
    }

    const rootPr = await this.#getRootPullRequest()
    const releases = await this.#getReleases()

    if (rootPr) {
      this.#info(`root pr: ${JSON.stringify(omit(rootPr, 'body'))}`)

      // release please does not guarantee that the release PR will have the latest sha,
      // but we always need it so we can attach the relevant checks to the sha.
      rootPr.sha = await this.#octokit
        .paginate(this.#octokit.rest.pulls.listCommits, {
          owner: this.#owner,
          repo: this.#repo,
          pull_number: rootPr.number,
        })
        .then(r => r[r.length - 1].sha)
    }

    if (releases) {
      this.#info(`found releases: ${releases.length}`)

      for (const release of releases) {
        this.#info(`release: ${JSON.stringify(omit(release, 'notes'))}`)

        release.publishTag = getPublishTag(release.version, {
          backport: this.#backport,
          defaultTag: this.#defaultTag,
        })

        release.prNumber ??= await this.#octokit.rest.repos
          .listPullRequestsAssociatedWithCommit({
            owner: this.#owner,
            repo: this.#repo,
            commit_sha: release.sha,
            per_page: 1,
          })
          .then(r => r.data[0]?.number)

        release.pkgName = await this.#octokit.rest.repos
          .getContent({
            owner: this.#owner,
            repo: this.#repo,
            ref: release.sha,
            path: `${release.path === '.' ? '' : release.path}/package.json`,
          })
          .then(r => JSON.parse(Buffer.from(r.data.content, r.data.encoding)).name)
      }

      if (this.#publishMode === 'stage') {
        // Keep the pending label until verified GitHub release creation.
        await this.#github.addIssueLabels([stagingLabel], releases[0].prNumber)
      }
    }

    return {
      pr: rootPr,
      releases: releases,
    }
  }

  async #getRootPullRequest() {
    let manifest = this.#manifest
    if (this.#publishMode === 'stage') {
      const labels =
        this.#overrides?.labels ||
        (await getPendingLabels(this.#octokit, { owner: this.#owner, repo: this.#repo }, this.#branch))
      const pending = await this.#getStageCandidates()
      this.#pendingReleases = pending
      for (const { pullRequest } of pending.slice(0, 1)) {
        if (pullRequest.labels.includes(preparingLabel)) {
          await this.#github.removeIssueLabels([preparingLabel], pullRequest.number)
        }
      }
      for await (const pr of this.#github.pullRequestIterator(this.#branch, 'OPEN', Number.MAX_SAFE_INTEGER, false)) {
        if (labels.every(label => pr.labels.includes(label)) && !pr.labels.includes(preparingLabel)) {
          await this.#github.addIssueLabels([preparingLabel], pr.number)
        }
      }
      // Only unmerged PRs carry the planning label; pending still tracks finalization.
      manifest = await RP.Manifest.fromManifest(this.#github, this.#branch, undefined, undefined, {
        ...this.#overrides,
        labels: [...labels, preparingLabel],
        ...(pending.length ? { lastReleaseSha: pending[0].sha } : {}),
      })
    }
    // We only ever get a single pull request with our current release-please settings
    // Update this if we start creating individual PRs per workspace release
    const pullRequests = await manifest.createPullRequests()
    const pullRequest = pullRequests.filter(Boolean)[0] ?? null
    if (pullRequest && this.#publishMode === 'stage') {
      await this.#setReleaseState(pullRequest.number, 'none')
    }
    return pullRequest
  }

  async #getReleases() {
    // if we have a root release, always put it as the first item in the array
    const rawReleases =
      this.#publishMode === 'stage'
        ? await this.#getStageReleases()
        : await this.#manifest.createReleases().then(r => r.filter(Boolean))
    let rootRelease = null
    const workspaceReleases = []

    for (const release of rawReleases) {
      if (release.path === ROOT_PROJECT_PATH) {
        assert(!rootRelease, 'Multiple root releases detected. This should never happen.')
        rootRelease = release
      } else {
        workspaceReleases.push(release)
      }
    }

    const releases = [rootRelease, ...workspaceReleases].filter(Boolean)
    return releases.length ? releases : null
  }

  async #getStageCandidates() {
    const candidates = await this.#manifest.buildReleases()
    assert(
      new Set(candidates.map(r => r.pullRequest.number)).size <= 1 && new Set(candidates.map(r => r.sha)).size <= 1,
      'Reconcile outstanding release PRs before staging',
    )
    return candidates
  }

  async #getStageReleases() {
    const candidates = await this.#getStageCandidates()
    if (candidates.some(r => r.pullRequest.labels.includes(stagingLabel))) {
      this.#info('Release already selected for staging; finish or reconcile its recorded run')
      return []
    }
    return candidates.map(release => ({
      path: release.path,
      sha: release.sha,
      tagName: release.tag.toString(),
      version: release.tag.version.toString(),
      prNumber: release.pullRequest.number,
    }))
  }

  async #finalizeReleases() {
    const record = JSON.parse(await readFile(this.#releaseFile, 'utf8'))
    assert(
      record.repository === `${this.#owner}/${this.#repo}` &&
        record.branch === this.#branch &&
        record.registry === 'https://registry.npmjs.org/' &&
        record.verified === true &&
        Array.isArray(record.releases) &&
        record.releases.length,
      'Expected a verified staging record for this repository and branch',
    )
    const { prNumber } = record.releases[0]
    assert(
      Number.isSafeInteger(prNumber) &&
        prNumber > 0 &&
        record.releases.every(
          r =>
            r.state === 'published' && r.sha === record.sha && r.prNumber === prNumber && typeof r.tagName === 'string',
        ),
      'All recorded packages must be verified public releases from one release PR',
    )
    assert(
      new Set(record.releases.map(r => r.path)).size === record.releases.length &&
        new Set(record.releases.map(r => r.tagName)).size === record.releases.length,
      'Duplicate packages or tags in staging record',
    )

    const { data: pullRequest } = await this.#octokit.rest.pulls.get({
      owner: this.#owner,
      repo: this.#repo,
      pull_number: prNumber,
    })
    assert(
      pullRequest.merged_at && pullRequest.base.ref === this.#branch && pullRequest.merge_commit_sha === record.sha,
      'Staging record does not match the merged release PR',
    )

    const candidates = await this.#manifest.buildReleases()
    if (candidates.length) {
      assert(
        candidates.length === record.releases.length &&
          candidates.every(candidate =>
            record.releases.some(
              release =>
                candidate.path === release.path &&
                candidate.sha === release.sha &&
                candidate.tag.toString() === release.tagName &&
                candidate.tag.version.toString() === release.version &&
                candidate.pullRequest.number === release.prNumber,
            ),
          ),
        'Pending GitHub releases do not match the verified staging record',
      )
      for (const release of record.releases) {
        const sha = await this.#getTagSha(release.tagName)
        assert(!sha || sha === record.sha, `Existing tag points to another commit: ${release.tagName}`)
      }
      try {
        await this.#manifest.createReleases()
      } catch (error) {
        if (!(error instanceof DuplicateReleaseError)) {
          throw error
        }
        this.#info('GitHub releases already exist; checking them against the staging record')
      }
    }

    const releases = []
    for (const release of record.releases) {
      const { data } = await this.#octokit.rest.repos.getReleaseByTag({
        owner: this.#owner,
        repo: this.#repo,
        tag: release.tagName,
      })
      assert(
        (await this.#getTagSha(release.tagName)) === record.sha,
        `GitHub release tag does not match the staged commit: ${release.tagName}`,
      )
      releases.push({ ...release, url: data.html_url })
    }
    if (pullRequest.labels.some(label => (typeof label === 'string' ? label : label.name) === stagingLabel)) {
      await this.#github.removeIssueLabels([stagingLabel], prNumber)
    }
    await this.#setReleaseState(prNumber, 'published')
    return releases
  }

  #setReleaseState(prNumber, state) {
    return setReleaseState(this.#octokit, { owner: this.#owner, repo: this.#repo }, prNumber, state)
  }

  async #getTagSha(tag) {
    let ref
    try {
      const { data } = await this.#octokit.rest.git.getRef({
        owner: this.#owner,
        repo: this.#repo,
        ref: `tags/${tag}`,
      })
      ref = data.object
    } catch (error) {
      if (error.status !== 404) {
        throw error
      }
      return null
    }
    while (ref.type === 'tag') {
      const { data } = await this.#octokit.rest.git.getTag({
        owner: this.#owner,
        repo: this.#repo,
        tag_sha: ref.sha,
      })
      ref = data.object
    }
    assert(ref.type === 'commit', `Release tag does not identify a commit: ${tag}`)
    return ref.sha
  }
}
/* c8 ignore end */

module.exports = ReleasePlease
