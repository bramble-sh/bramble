# Governance

This document describes who makes decisions about Bramble, how they are made, and what the
project commits to. It covers the code in this repository and the apps built from it.

## Roles

- **Lead maintainer:** [@flythenimbus](https://github.com/flythenimbus). Sets the [roadmap](https://github.com/orgs/bramble-sh/projects/1/views/2),
  reviews and merges changes, approves every release, and handles security reports. The lead
  maintainer is the only person with merge rights and access to the release signing keys.
- **Contributors:** anyone who opens an issue, reviews a change, translates, or sends a pull
  request. Contributors keep their copyright and license their work under the project's licenses
  by signing [CLA.md](CLA.md). Everyone taking part follows the
  [code of conduct](CODE_OF_CONDUCT.md).
- **Security reporters:** anyone who reports a vulnerability privately, as described in
  [SECURITY.md](SECURITY.md).

## How decisions are made

- **In the open.** Features, bugs and design questions are discussed in
  [GitHub issues](https://github.com/bramble-sh/bramble/issues). Anything large, such as a new
  feature, a new dependency, or a change to the vault format or crypto, starts as an issue before
  any code is written.
- **Written down.** Significant design decisions are recorded in [docs/](docs/README.md), so the
  reasoning stays available to everyone after the discussion ends.
- **Final say.** The lead maintainer makes the final call, after hearing from contributors and
  users, and explains the reasoning in the issue or pull request.
- **Higher bar for security code.** Changes to key derivation, encryption, the vault format, sync
  and autofill origin matching need tests and closer review before they are merged.

## Releases

Every change goes through the checks described in [CONTRIBUTING.md](CONTRIBUTING.md) before it
is merged. Releases are built from this repository by GitHub Actions, in protected release
environments that wait for the lead maintainer's approval before any signing key is used. Signing
keys are never stored in the repository. See [docs/release-signing.md](docs/release-signing.md)
and the [code signing policy](https://bramble.sh/code-signing).

## Security

Vulnerabilities are reported privately and handled as described in [SECURITY.md](SECURITY.md).
Once a fix is released, a security advisory is published on GitHub.

## Values

Privacy is a human right, and it belongs to everyone. Bramble is built for
the people who need it most: journalists and their sources, activists, people leaving abusive
relationships, people whose faith, sexuality or politics is punished where they live, and anyone a
more powerful person, company or government could target. Anyone may use Bramble, as free software requires, but its community spaces are
open only to people who treat others with respect, as the
[code of conduct](CODE_OF_CONDUCT.md) sets out. See also the
[ethos page](https://bramble.sh/ethos).

## Commitments

These hold regardless of who maintains Bramble or how it is funded:

- **Free software.** Bramble's source code stays available to everyone under the GPLv3 (the
  AGPLv3 for the server components), as [CLA.md](CLA.md) commits.
- **Your data stays yours.** No telemetry, no analytics, no ads, and no selling or sharing of user
  data. Bramble runs no server that stores anyone's vault. See the
  [privacy policy](https://bramble.sh/privacy).
- **No lock-in.** Users can always export their vault to an open format and leave.
- **No bossware.** Bramble never gives employers, or anyone else, a way to monitor the people using
  it or to reach anyone's personal vault.

## Funding

Bramble is independent and takes no venture capital. It is funded by donations and grants, which
pay for maintainer time and independent security audits. Funding sources and plans are published
in [funding.json](https://bramble.sh/funding.json). No funder gets a say over the commitments
above.

Bramble does not accept funding from, partner with, or promote organizations that advocate hatred
or violence against people for their race, religion, origin, gender or sexuality.

## Paying people

Anyone Bramble pays is paid at least a living wage for where they live, and on time. Job postings
state their pay, and there are no unpaid internships. When a grant pays for work that outside
contributors build, they are paid from it. Once Bramble earns enough, a share of its revenue goes
to the open source projects it depends on.

## Becoming a maintainer

Contributors who make sustained, high-quality contributions and show good judgment in review may
be invited to become maintainers with merge rights. Release approval and the signing keys stay
with the lead maintainer unless this document is updated to say otherwise.

## Changes to this document

Changes to this document are made by pull request, like any other change, so the history of how
Bramble is governed stays public.
