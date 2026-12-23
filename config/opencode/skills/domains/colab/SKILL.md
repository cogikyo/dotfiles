---
name: colab
description: Use when a task needs a GPU for training, fine-tuning, batch inference, or evals, or mentions Colab, compute units, or GPU credits.
---

# Colab

`job.sh` in this directory gets one Colab machine, runs one command under an hours cap, and releases the machine after a grace period.

> [!IMPORTANT] Start GPU jobs without asking, and never leave a machine running
>
> Machines use paid units until released, even when idle.
> Cap `--hours` at the expected time plus margin, fetch before the grace window ends, and always run `stop`.

## Pick a GPU

| `--gpu` | Memory      | Units per hour                |
| ------- | ----------- | ----------------------------- |
| T4      | 16 GB       | 1.3, or 2.2 with `--high-mem` |
| L4      | 24 GB       | 2.7                           |
| G4      | 96 GB       | 12.4                          |
| A100    | 40 or 80 GB | 13.1 with `--high-mem`        |
| H100    | 80 GB       | ~18 (not measured)            |

Ask for the smallest that fits.
Past a T4, the old request route granted us 9 L4s, 4 G4s, and 2 A100s; the current route has too few requests to compare.

- **One GPU at a time for the whole account** (measured); a CPU machine (`--gpu CPU`) can run beside it.
  - Check `job.sh colab sessions` first; `start` also refuses while another GPU or TPU runs.
- **Never stop another session's machine.** `stop NAME` works on any job started here, so use distinct names.

## When Colab refuses

Google promises no GPU on any plan.

- **`refused:` (exit 75):** show the user Colab's reason, and try again later.
  - Leave 10 minutes between GPU requests, T4s included; `job.sh` enforces this across sessions.
  - Meanwhile, keep useful work going on a T4; checkpoint, fetch, and stop it before the next try.
- **`banned:` (exit 77):** Colab sent `outcome: 5` or `DENYLISTED`; stop for good and tell the user.
  - A user reported a block after a 20-second retry loop (`googlecolab/colabtools` issue 6523).
- **`rejected:` (exit 78):** fix the request or setup before asking again.
- **Anything else:** `start` releases its machine; run `stop` if it says the release failed.

- **`start` was killed:** `settle` can't release a machine already granted, so check `job.sh colab sessions`, then `status NAME`.
  - Resume with `wait` if the job is running or exited; if it was not launched, run `stop NAME`.

`job.sh settle` removes machines that past requests produced late.
Never use `colab new` or `colab run`, which skip the spacing and ban checks.

## Run a job

1. Start it; this returns once the command is running:
   `job.sh start NAME --gpu GPU --hours H [--grace MIN] [--ram GB] [--src DIR] [--env NAME]... [--high-mem] -- CMD...`
   - CMD is an argv list; wrap a pipeline in `bash -c '...'`.
   - It runs in `/content/job/src` with `--src`, otherwise in `/content/job`, and logs to `/content/job/log`.
   - The cap kills it with exit 124; then `--grace` (default 15 minutes) begins.
   - `--ram` releases a machine with less memory (exit 76).
2. Run `job.sh wait NAME` as a background shell; it exits with CMD's status.
3. Fetch a file or directory: `job.sh fetch NAME REMOTE_PATH LOCAL_DIR`.
4. Run `job.sh stop NAME` every time, even after self-release or a crash.

**One SSH session per machine** (measured): a second fails with HTTP 429.
`wait`, `status`, `logs`, and `fetch` all use it, so never run them beside each other or a launcher.

- **Long runs:** checkpoint under `/content/job/`, because a release deletes the disk.
  - Instead of `wait`, loop `status`, `timeout SECONDS job.sh fetch` into a new directory, and a sleep in one background shell.
  - Set `--grace` longer than one sleep, two fetch timeouts, and 10 minutes for slow `status` calls.
  - End on the second `status` line: `job: exited N`, `VM: released`, or several `VM: unreachable over ssh` in a row.
  - After `job: exited N`, fetch once more; whatever ended the loop, run `stop NAME`.
  - Google says machines generally last at most 12 hours.
- **Balance:** `job.sh colab usage` lags by many minutes; stop before zero, when free-tier limits return.
- **Data:** keep `--src` to code, because each upload try gets 2 minutes; download the rest in CMD.
- **Tokens:** export them and pass `--env HF_TOKEN`; CMD itself is stored in local state.

## Backup: take over a website machine

The user can start a GPU on the Colab website; get its ENDPOINT from `job.sh colab sessions`.
Run `job.sh adopt NAME ENDPOINT` with `start`'s options except `--high-mem`; `stop` then releases it.
If `adopt` exits 69, the machine keeps running and `stop NAME` does nothing.
Ask the user to release it on the website, then check that `job.sh colab sessions` no longer lists it.
This has only been tested on CPU machines our own tool started, never on one started on the website.

## Setup and checks

If a command asks for sign-in or setup, ask Collab to run `job.sh colab usage` or `job.sh setup` through the terminal tool.
SSH uses `~/.ssh/agent` without a passphrase, or the key in `COLAB_SSH_KEY`.
`job.sh smoke` tests a job from start to self-release on a CPU machine in about 3 minutes; it never asks for a GPU.
