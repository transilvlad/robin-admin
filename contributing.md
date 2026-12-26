# Contributing

Bug fixes, documentation improvements, tests, and new features are welcome.

## Reporting bugs

- Search [existing issues][githubissues] before opening a report.
- If no issue covers the problem, [open one][githubnewissue] with a clear title,
  reproduction steps, expected behavior, actual behavior, and relevant logs or
  a minimal test case.

## Submitting a change

- Describe the problem and proposed approach before starting a substantial feature.
- Follow the existing coding style and naming conventions.
- Keep warning suppressions as narrow as possible.
- Run the relevant checks:

```bash
npm run build
npm run lint
npm test
```

- For changes to Robin Agent's SSH gate, also run
  [`agent/test/ssh-gate/run.sh`](agent/test/ssh-gate/README.md), which needs
  Docker and takes about ten minutes.
- Open a pull request with a clear description and link any related issue.

## Dependency updates

Dependabot groups weekly package and GitHub Actions updates and also updates
Docker base images. Security updates come as soon as they are known, not weekly.
Minor and patch updates, security ones included, are eligible for squash auto-merge
after the `CI` workflow succeeds. Major versions come in a pull request of their
own and wait for a person, because pull requests skip the slower integration,
probe, reliability and Compose tests: run `CI` by hand on the branch first. The auto-merge
workflow verifies the pull request still points to the exact commit CI tested;
new commits must pass CI again. Other authors' pull requests are excluded.

The repository's **Allow auto-merge** setting must be enabled. Any required
checks or reviews configured in repository rules still apply. The workflow runs
from the default branch and does not check out pull-request code.
When it completes a merge, it explicitly dispatches the production-image
workflow because merges made with `GITHUB_TOKEN` do not trigger push workflows.
If repository rules leave auto-merge queued for a later approval, run
`Publish production images` on `main` after that merge completes.

## Releases

A version tag runs every `CI` job, including those that pull requests skip.
Nothing is published, Robin Agent and Beacon included, until all have passed,
every image and binary has passed its scan, and the GitHub Release stays a draft
until all its files are attached.
Run `CI` by hand on `main` before you push a tag. A version with a `-` suffix
does not move the `latest` image tags.

## Cosmetic changes

- Changes that are cosmetic in nature and do not add anything substantial to the stability,
functionality, or testability will generally not be accepted.

## New features

- Discuss substantial changes in an issue before writing code. This helps avoid
  duplicated or conflicting work.

## Questions

- Email the [project maintainer][mailinglist]. Responses depend on maintainer availability.

## Documentation

- Start with the [documentation index](doc/README.md).
- Documentation corrections follow the same pull-request process as code changes.

## Thank you

Thank you for contributing to Robin Admin.

[githubissues]: https://github.com/transilvlad/robin-admin/issues
[githubnewissue]: https://github.com/transilvlad/robin-admin/issues/new
[mailinglist]: mailto:transilvlad@gmail.com
