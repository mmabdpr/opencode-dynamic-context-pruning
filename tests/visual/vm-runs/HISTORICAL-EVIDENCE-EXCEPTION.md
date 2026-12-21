# Historical VM evidence exception

The user granted an explicit exception on 2026-12-21 for T-0140's historical
VM evidence. The original audit records remain unchanged, and this exception
applies only to the historical records named below. It does not alter R-0016
or R-0014 for future runs.

## Affected historical runs

The original Xvfb/Desktop stdout and stderr streams for these runs are
irrecoverable:

- `tests/visual/vm-runs/20261221T161734Z-ubuntu-dcp/`
- `tests/visual/vm-runs/20261221T152559Z-ubuntu-dcp/`
- `tests/visual/vm-runs/20261221T143422Z-ubuntu-dcp/`

Recovery confirmed that the relevant temporary files were absent after
cleanup, not that the streams were empty. Later embedded streams do not replace
the original streams under R-0016.

The historical `20261221T143422Z-ubuntu-dcp` record also contains a
`prlctl list --all` inventory command that listed Windows, macOS, and Fedora
guests. That inventory did not execute anything in those guests or capture
anything from them; those guests were not otherwise used. The original
inventory record remains preserved as history and is covered by this
historical exception only.
