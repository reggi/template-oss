## @npmcli/template-oss

This module bundles the npm CLI team's basics for package development into a
single devDependency.

> [!WARNING]  
> THESE CHANGES WILL OVERWRITE LOCAL FILES AND SETTINGS

> [!IMPORTANT]  
> This package does not follow semantic versioning for its API. This package is designed to be installed with `--save-exact` and therefore will make breaking API changes outside of major versions, including `engines` narrowing. Major versions are reserved for breaking changes to files written to a repo by this package.

### Configuration

Configure the use of `@npmcli/template-oss` in your `package.json` using the
`templateOSS` property.


```js
{
  name: 'my-package',
  templateOSS: {
    // copy repo specific files for the root pkg
    rootRepo: true,
    // modify package.json and copy module specific files for the root pkg
    rootModule: true,
    // copy repo files for all workspaces
    workspaceRepo: true,
    // copy module files for all workspaces
    workspaceModule: true,
    // filter allowed workspaces by package name
    // defaults to all workspaces
    workspaces: ['workspace-package-name'],
    // The rest of the config is passed in as variables
    // that can be used to template files in the content
    // directory. Some common ones are:
    // Turns off ci in windows
    windowsCI: false,
    // Change the versions tested in CI and engines
    ciVersions: ['10', '12', '14']
  }
}
```

#### Staged publishing

Set `publish: true` and `publishMode: 'stage'` to stage released packages after the release PR merges. Existing consumers default to direct publishing. Configure stage-only OIDC trust for every public package, including each released workspace.

The staging workflow does not use `PUBLISH_TOKEN`. It uploads a release record with package versions, tags, tarball integrity, and stage IDs. A maintainer inspects and approves the stages with npm 2FA, then runs `release-published.yml` with the staging run ID and attempt to verify public packages. Never rerun a staging upload without reconciling its recorded results.

`publishCommand` selects the publishing executable as an argument array (default: `['npm']`). It must support `npm stage publish`. Packing and staging run with lifecycle scripts disabled. Required builds must be explicit steps in the repository's workflow templates; the shared publisher does not accept a preparation command.

Staging mode plans releases without creating GitHub releases or tags. It keeps the release PR pending and adds `autorelease: staging` to prevent another upload on subsequent pushes. After a maintainer approves all stages, `release-published.yml` verifies public npm versions, tags, and tarballs before release-please creates the GitHub releases and tags at the recorded commit. Do not remove the staging label to retry an incomplete release without first reconciling its uploads.

Run release validation in `ci-release.yml`, before merging. The aggregate `Release` check reports failure when release CI fails, is cancelled, or does not complete successfully. To block merging, a repository administrator must make `Release` a required GitHub status check. Generating workflows does not change live branch protection.

`releaseProcessFile` selects a repository-local Markdown checklist, using numbered steps after its last heading. Without this file, staging uses the built-in staged checklist instead of a wiki that might still instruct maintainers to publish directly. Direct publishing retains the existing wiki behavior.

#### Workspaces

Individual workspaces can also supply their own config, if they are included by
the root package's `templateOSS.workspaces` array. These settings will override
any of the same settings in the root.

```js
{
  name: 'my-workspace',
  templateOSS: {
    // copy repo files for this workspace
    workspaceRepo: true,
    // copy module files for this workspace
    moduleRepo: true,
    // Changes windowsCI setting for this workspace
    windowsCI: false,
  }
}
```

### Content

All the templated content for this repo lives in
[`lib/content/`](./lib/content/). The [`index.js`](./lib/content/index.js) file
controls how and where this content is written.

Content files can be overwritten or merged with the existing target file.
Merging is only supported for some types of files (ini, yaml, json, package.json)

Each content file goes through the following pipeline:

1. It is read from its source location
2. It is compiled using [Handlebars](https://handlebarsjs.com/) with the variables from each packages's
   config (with some derived values generated in [`config.js`](./lib/config.js))
3. It is parsed based on its file extension in
   [`parser.js`](./lib/util/parser.js)
4. Additional logic is applied by the parser
5. It is written to its target location

### Usage

This package provides two bin scripts:

#### `template-oss-check`

This will check if any of the applied files differ from the target content,
or if any of the other associated checks fail. The diffs of each file or check
will be reported with instructions on how to fix it.

#### `template-oss-apply [--force]`

This will write all source files to their target locations in the cwd. It will
do nothing if `package.json#templateOSS.version` is the same as the version
being run. This can be overridden by `--force`.

This is the script that is run on `postinstall`.

### Extending

#### `lib/apply`

This directory is where all the logic for applying files lives. It should be
possible to add new files without modifying anything in this directory. To add a
file, add the templated file to `lib/content/$FILENAME` and an entry for it in
`lib/content/index.js` depending on where and when it should be written (root vs
workspace, repo vs module, add vs remove, etc).

#### `lib/check`

All checks live in this directory and have the same signature. A check must be
added to `lib/check/index.js` for it to be run.

#### Generic vs specific extensions

This repo is designed so that all (fine, most) of the logic in `lib/` is generic
and could be applied across projects of many different types.

The files in `lib/content` are extremely specific to the npm CLI. It would be
trivial to swap out this content directory for a different one as it is only
referenced in a single place in `lib/config.js`. However, it's not currently
possible to change this value at runtime, but that might become possible in
future versions of this package.

### Testing

The files `test/release/release-manager.js` and `test/release/release-please.js`
use recorded `nock` fixtures to generate snapshots. To update these fixtures run:

```sh
GITHUB_TOKEN=$(gh auth token) npm run test:record --- test/release/release-{please,manager}.js
```

If you only need to update fixtures for one, it's best to only run that single
test file.

#### `test/release/release-please.js`

This test file uses the repo `npm/npm-cli-release-please` to record its
fixtures. It expects `https://github.com/npm/npm-cli-release-please` to be
checked out in a sibling directory to this repo. It also needs the current
branch set to `template-oss-mock-testing-branch-do-not-delete` before the tests
are run.
