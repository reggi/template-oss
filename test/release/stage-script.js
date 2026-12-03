const t = require('tap')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const assert = require('node:assert/strict')

const source = fs.readFileSync(path.join(__dirname, '../../lib/content/stage-release-js.hbs'), 'utf8')
const tarball = Buffer.from('staged package tarball')
const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64')
const release = (name = 'pkg', index = 1) => ({
  pkgName: name,
  path: index === 1 ? '.' : `packages/${name}`,
  version: '1.0.0',
  publishTag: 'latest',
  stageId: `${index}0000000-0000-0000-0000-000000000000`,
  state: 'staged',
  integrity,
  prNumber: 6,
  dependencies: [],
})
const registryError = code =>
  Object.assign(new Error(code), {
    stdout: JSON.stringify({ error: { code } }),
  })

const setup = ({ releases = [release()], npm, fetch } = {}) => {
  const env = {
    RUNNER_TEMP: '/runner-temp',
    GITHUB_REPOSITORY: 'test/repo',
    GITHUB_REF_NAME: 'main',
    STAGING_RUN_ID: '123',
    STAGING_ATTEMPT: '1',
    GITHUB_OUTPUT: '/outputs',
  }
  const recordFile = '/runner-temp/stage-release/record.json'
  let record = {
    repository: env.GITHUB_REPOSITORY,
    branch: env.GITHUB_REF_NAME,
    runId: env.STAGING_RUN_ID,
    attempt: env.STAGING_ATTEMPT,
    registry: 'https://registry.npmjs.org/',
    sha: 'a'.repeat(40),
    verified: false,
    releases,
  }
  let now = 0
  let summary = ''
  let outputs = ''
  const waits = []
  class Clock extends Date {
    static now() {
      return now
    }
  }
  const publicPackage = value => ({
    name: value.pkgName,
    version: value.version,
    dist: {
      integrity,
      tarball: 'https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz',
    },
  })
  const npmView = args => {
    if (args[0] !== 'view') {
      throw new Error('Tests must not stage, publish, or approve packages')
    }
    const value = releases.find(r => args[1] === `${r.pkgName}@${r.version}`)
    if (value) {
      return publicPackage(value)
    }
    return { latest: '1.0.0' }
  }
  const mocks = {
    'node:child_process': {
      execFileSync: (command, args) => JSON.stringify(npm ? npm(args, npmView) : npmView(args)),
    },
    'node:fs': {
      readFileSync: file => {
        if (file === recordFile) {
          return JSON.stringify(record)
        }
        throw new Error(`Unexpected file read: ${file}`)
      },
      writeFileSync: (file, value) => {
        assert.equal(file, recordFile)
        record = JSON.parse(value)
      },
      appendFileSync: (file, value) => {
        assert.equal(file, env.GITHUB_OUTPUT)
        outputs += value
      },
    },
    'node:timers/promises': {
      setTimeout: async milliseconds => {
        waits.push(milliseconds)
        now += milliseconds
      },
    },
  }
  const module = { exports: {} }
  vm.runInNewContext(source, {
    module,
    require: name => mocks[name] || require(name),
    Buffer,
    URL,
    AbortSignal,
    Date: Clock,
    console: { log: () => {} },
    fetch: fetch || (async () => ({ ok: true, arrayBuffer: async () => tarball })),
    process: {
      env,
      argv: [],
      stdout: {
        write: value => {
          summary += value
        },
      },
    },
  })
  return {
    ...module.exports,
    waits,
    record: () => record,
    summary: () => summary,
    outputs: () => outputs,
  }
}

t.test('verification waits for the version, tag, and tarball to become public', async t => {
  let lookups = 0
  let downloads = 0
  const s = setup({
    npm: (args, view) => {
      if (!args.includes('dist-tags') && ++lookups < 3) {
        throw registryError('E404')
      }
      if (args.includes('dist-tags') && lookups === 3) {
        return { latest: '0.9.0' }
      }
      return view(args)
    },
    fetch: async () =>
      ++downloads === 1 ? { ok: false, status: 404 } : { ok: true, arrayBuffer: async () => tarball },
  })
  await s.verify()
  t.same(s.waits, [60000, 60000, 60000, 60000])
  t.equal(s.record().verified, true)
  t.equal(s.record().releases[0].state, 'published')
})

t.test('verification accepts single-result arrays for package manifests and dist-tags', async t => {
  const s = setup({
    npm: (args, view) => [view(args)],
  })
  await s.verify()
  t.same(s.waits, [])
  t.equal(s.record().verified, true)
  t.equal(s.record().releases[0].state, 'published')
})

t.test('verification rejects empty or ambiguous npm view arrays without retrying', async t => {
  for (const field of ['manifest', 'dist-tags']) {
    for (const count of [0, 2]) {
      await t.test(`${field}: ${count} results`, async t => {
        const s = setup({
          npm: (args, view) => {
            const value = view(args)
            return args.includes('dist-tags') === (field === 'dist-tags') ? Array(count).fill(value) : value
          },
        })
        await t.rejects(s.verify(), /Expected exactly one npm view result/)
        t.same(s.waits, [])
        t.equal(s.record().verified, false)
      })
    }
  }
})

t.test('array-wrapped manifests must still match the staged identity and integrity', async t => {
  for (const field of ['name', 'version', 'integrity']) {
    await t.test(field, async t => {
      const s = setup({
        npm: (args, view) => {
          const value = view(args)
          if (value.dist) {
            if (field === 'integrity') {
              value.dist.integrity = 'wrong'
            } else {
              value[field] = 'wrong'
            }
          }
          return [value]
        },
      })
      await t.rejects(s.verify(), /Published package does not match the stage/)
      t.same(s.waits, [])
      t.equal(s.record().verified, false)
    })
  }
})

t.test('the publication timeout is shared by all packages and leaves the record unverified', async t => {
  let lookups = 0
  const s = setup({
    releases: [release(), release('other', 2)],
    npm: (args, view) => {
      if (args[1] === 'other@1.0.0' || (args[1] === 'pkg@1.0.0' && ++lookups < 10)) {
        throw registryError('E404')
      }
      return view(args)
    },
  })
  await t.rejects(s.verify(), /Timed out after 15 minutes/)
  t.equal(s.waits.length, 15)
  t.equal(
    s.waits.reduce((sum, value) => sum + value, 0),
    15 * 60000,
  )
  t.equal(s.record().verified, false)
  t.equal(s.record().releases[1].state, 'staged')
  t.notMatch(s.outputs(), 'pr-number')
})

t.test('verification does not retry authentication or integrity failures', async t => {
  for (const failure of ['auth', 'manifest', 'tarball']) {
    await t.test(failure, async t => {
      const s = setup({
        npm: (args, view) => {
          if (failure === 'auth') {
            throw registryError('E401')
          }
          const value = view(args)
          return failure === 'manifest' && value.dist
            ? { ...value, dist: { ...value.dist, integrity: 'wrong' } }
            : value
        },
        fetch: async () => ({
          ok: true,
          arrayBuffer: async () => Buffer.from('different tarball'),
        }),
      })
      await t.rejects(s.verify(), /E401|does not match|differs/)
      t.same(s.waits, [])
      t.equal(s.record().verified, false)
    })
  }
})

t.test('the staging comment has a table and executable, dependency-ordered Bash commands', t => {
  const root = release('root')
  const dependent = release('dependent', 2)
  const dependency = release('dependency', 3)
  root.dependencies = ['dependent']
  dependent.dependencies = ['dependency']
  const s = setup({
    releases: [root, dependent, dependency],
  })
  s.report()
  const summary = s.summary()
  t.match(summary, '| Package | Version | Tag | Stage ID | State |')
  t.match(summary, `| root | 1.0.0 | latest | ${root.stageId} | staged |`)
  const scripts = [...summary.matchAll(/```bash\n([\s\S]*?)\n```/g)].map(match => match[1])
  t.equal(scripts.length, 4)
  for (const [index, command] of ['view', 'download', 'approve'].entries()) {
    const result = execFileSync('bash', ['-c', ['npm() { printf "%s\\n" "$*"; }', scripts[index]].join('\n')], {
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
    const order = command === 'approve' ? [dependency, dependent, root] : [root, dependent, dependency]
    t.same(
      result,
      order.map(value => `stage ${command} ${value.stageId}${command === 'view' ? ' --json' : ''}`),
    )
  }
  t.match(scripts[3], 'gh workflow run release-published.yml')
  t.match(scripts[3], "--repo 'test/repo' --ref 'main'")
  t.match(scripts[3], "-f run-id='123' -f attempt='1'")
  t.throws(
    () => execFileSync('bash', ['-c', [`npm() { [ "$3" != '${dependency.stageId}' ]; }`, scripts[2]].join('\n')]),
    'batch approval stops when an approval fails',
  )
  t.end()
})

t.test('incomplete staging never offers approval or dispatch commands', t => {
  const value = { ...release(), state: 'unknown', stageId: undefined }
  const s = setup({ releases: [value] })
  s.report()
  t.match(s.summary(), '| pkg | 1.0.0 | latest | - | unknown |')
  t.match(s.summary(), 'Staging is incomplete.')
  t.notMatch(s.summary(), 'npm stage approve')
  t.notMatch(s.summary(), 'gh workflow run')
  t.end()
})

t.test('cyclic dependencies retain the stage table but require manual approval ordering', t => {
  const s = setup({
    releases: [
      { ...release('root'), dependencies: ['workspace'] },
      { ...release('workspace', 2), dependencies: ['root'] },
    ],
  })
  t.doesNotThrow(() => s.report())
  t.match(s.summary(), '| root | 1.0.0 | latest |')
  t.match(s.summary(), 'Review the approval order manually; do not use batch approval.')
  t.notMatch(s.summary(), 'npm stage approve')
  t.match(s.outputs(), /\nstaged\n/)
  t.end()
})
