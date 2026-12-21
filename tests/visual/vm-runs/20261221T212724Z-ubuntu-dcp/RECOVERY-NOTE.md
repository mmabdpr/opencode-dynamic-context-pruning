# Superseded first-run evidence gap

The first T-0142 real-host run, `tests/visual/vm-runs/20261221T183357Z-ubuntu-dcp/`,
recorded only the outer `prlctl`/`scp`/`ssh` commands and lacks the uploaded
guest script body and the guest command trace with cwd/exit/stdout/stderr. The
repository's historical-evidence exception covers only the earlier
`161734Z`, `152559Z`, and `143422Z` runs, not this one.

As part of the complete `20261221T212724Z-ubuntu-dcp` run, the VM executed and
logged `find /home/parallels -maxdepth 3 -name '*183357*'` (guest record seq
15). It returned no files, so the missing first-run script and trace could not
be recovered from the VM. No records were fabricated and the prior run
directory was not modified, truncated, or overwritten. This exact gap remains
documented for the orchestrator; the complete current evidence is this run
directory paired with capture commit
`4dbb6b478082473d69f53f66b03eb3e5cb9a2d4f`.
